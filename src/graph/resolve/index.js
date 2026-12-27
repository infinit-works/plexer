import { posix } from "node:path";
import { isCompoundIdentifierName } from "../../util/id.js";
import { isTestPath, pushMap } from "../../util/paths.js";
import { buildImportedFilesClosure, C_EXT, isLuauModeEdge, packageOf } from "./imports.js";

const LUA_EXT = /\.luau?$/;
/** The languages that find a file by the end of its path. */
const SUFFIX_EXT = /\.(?!(?:[cm]?[jt]sx?|pyi?|r|vue|svelte|astro|go|rs|luau)$)\w+(?:\+\+)?$/i;
export const SCHEMA_NODE_EXT_RE = /\.(?:proto|graphql|gql|sql)$/i;
const FIXTURE_PATH_RE = /(?:^|\/)(?:__fixtures__|fixtures|testdata|__testdata__|__mocks__)\//i;
const BENCH_PATH_RE = /(?:^|\/)(?:bench|benchmarks)\//i;
const SQL_TYPE_SUFFIXES = ["repository", "repo", "store", "dao", "model", "entity", "table"];

const isFixturePath = (p) => Boolean(p && FIXTURE_PATH_RE.test(p));
const isBenchPath = (p) => Boolean(p && BENCH_PATH_RE.test(p));
const fixtureRootPrefix = (p) =>
    /^((?:.*\/)?(?:__fixtures__|fixtures|testdata|__testdata__|__mocks__)\/[^/]+)\//i.exec(p)?.[1] ?? null;

function memoize(map, key, compute) {
    if (!map) return compute();
    const hit = map.get(key);
    if (hit !== undefined) return hit;
    const val = compute();
    map.set(key, val);
    return val;
}

function cachedScopePrefix(path, resIdx) {
    if (!path) return "";
    return memoize(resIdx?.scopeByFile, path, () => {
        const p = path;
        for (const pref of resIdx?.sortedScopes ?? [])
            if (pref && (p === pref || p.startsWith(`${pref}/`))) return pref;
        return "";
    });
}

function crossesFixtureOrBenchBoundary(file, candidatePath) {
    if (!file || !candidatePath || file === candidatePath) return false;
    const cf = isFixturePath(file),
        df = isFixturePath(candidatePath);
    if (cf !== df) return true;
    if (cf && df) {
        const rf = fixtureRootPrefix(file),
            rc = fixtureRootPrefix(candidatePath);
        if (rf && rc && rf !== rc) return true;
    }
    return !isBenchPath(file) && isBenchPath(candidatePath);
}

export function crossesBoundaryOrFixture(file, candidatePath, resIdx, allowImportedScope = false) {
    if (!file || !candidatePath || file === candidatePath) return false;
    if (crossesFixtureOrBenchBoundary(file, candidatePath)) return true;
    if (resIdx?.hasMultiScopes && cachedScopePrefix(file, resIdx) !== cachedScopePrefix(candidatePath, resIdx)) {
        return !allowImportedScope || !resIdx.importedFilesByFile?.get(file)?.has(candidatePath);
    }
    return false;
}

function ownerFromMethodId(id) {
    const segs = (id.includes("#") ? id.split("#")[1] : id).split(".");
    return segs.length >= 2 ? segs[segs.length - 2] : undefined;
}

export const cachedIsTestPath = (path, resIdx) =>
    path ? memoize(resIdx?.testByFile, path, () => isTestPath(path)) : false;

function indexPathSuffixes(map, path) {
    const parts = path.split("/");
    for (let i = 0; i < parts.length; i++) pushMap(map, parts.slice(i).join("/"), path);
}

// ── Language Detection & Resolution Index Builder ────────────────────────────

function indexFileNode({ id, path, luauMode }, resIdx) {
    const dir = posix.dirname(path);
    if (luauMode || LUA_EXT.test(path)) resIdx.hasLua = true;
    if (packageOf(path) !== path) pushMap(resIdx.filesByPackage, packageOf(path), id);
    if (SUFFIX_EXT.test(path)) indexPathSuffixes(resIdx.filesBySuffix, id);
    pushMap(resIdx.filesByDir, dir, id);
    if (C_EXT.test(path) && `/${dir}/`.includes("/include/"))
        resIdx.cIncludeDirSet.add(dir.slice(0, `/${dir}/`.indexOf("/include/") + 7));
    if (/^(?:.*\/)?(?:lib|main|(?:src\/bin|examples|tests)\/[^/]+)\.rs$/.test(path)) {
        resIdx.rustCrateRootFiles.add(path);
        resIdx.rustCrateRoots.push(dir === "." ? "" : dir);
    }
}

function indexSymbolNode(n, resIdx) {
    pushMap(resIdx.globalName, n.name, n);
    if (n.kind === "method") {
        const owner = n.owner ?? ownerFromMethodId(n.id);
        if (owner) pushMap(resIdx.ownerMethod, `${owner}.${n.name}`, n);
    }
    if (n.kind === "method" || n.kind === "function") {
        // Exact names already live in globalName. Only dotted aliases need another index.
        const dot = n.name.lastIndexOf(".");
        if (dot >= 0 && dot + 1 < n.name.length) pushMap(resIdx.callableBySuffix, n.name.slice(dot + 1), n);
    }
    if (n.kind === "module" && n.path.endsWith(".cs")) pushMap(resIdx.csNamespaceFiles, n.name, n.path);
    if (SCHEMA_NODE_EXT_RE.test(n.path)) resIdx.schemaNodes.push(n);
}

export function buildResolutionIndex(nodes, rawEdges, opts) {
    const normScopes = Array.isArray(opts.scopes)
        ? opts.scopes.map((s) => String(typeof s === "string" ? s : (s?.prefix ?? "")).replace(/^\/+|\/+$/g, ""))
        : [];
    const sortedScopes = [...new Set(normScopes.filter(Boolean))].sort((a, b) => b.length - a.length);
    const resIdx = {
        byId: new Map(),
        globalName: new Map(),
        ownerMethod: new Map(),
        callableBySuffix: new Map(),
        filesByPackage: new Map(),
        filesBySuffix: new Map(),
        filesByDir: new Map(),
        cIncludeDirSet: new Set(opts.cIncludeDirs ?? []),
        cIncludeDirs: [],
        rustCrateRoots: [...(opts.cargoCrateRoots ?? [])],
        rustCrateRootFiles: new Set(opts.cargoCrateRootFiles ?? []),
        reexportsByFile: new Map(),
        hasGoModules: Boolean(opts.goModules?.length),
        importTargetCache: new Map(),
        rustModTargetCache: new Map(),
        testByFile: new Map(),
        scopeByFile: new Map(),
        sortedScopes,
        hasMultiScopes: sortedScopes.length > 1 || (sortedScopes.length === 1 && normScopes.includes("")),
        csNamespaceFiles: new Map(),
        schemaNodes: [],
        fileIds: [],
        hasLua: false,
        /** Only the links by name need this, and it takes a while. */
        get importedFilesByFile() {
            return (this.closure ??= buildImportedFilesClosure(rawEdges, this, opts, this.hasLua));
        },
    };
    for (const n of nodes) {
        resIdx.byId.set(n.id, n);
        if (n.kind === "file") {
            resIdx.fileIds.push(n.id);
            indexFileNode(n, resIdx);
            continue;
        }
        indexSymbolNode(n, resIdx);
    }
    for (const files of resIdx.filesByPackage.values()) {
        files.sort(
            (a, b) =>
                (a.endsWith("_test.go") ? 1 : 0) - (b.endsWith("_test.go") ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0),
        );
    }
    if (resIdx.cIncludeDirSet.size) resIdx.cIncludeDirs = [...resIdx.cIncludeDirSet].sort();
    if (resIdx.rustCrateRoots.length)
        resIdx.rustCrateRoots = [...new Set(resIdx.rustCrateRoots)].sort(
            (a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0),
        );
    const { hasLua } = resIdx;
    for (const e of rawEdges)
        if (e.relation === "reexports" && e.specifier && !(hasLua && isLuauModeEdge(e, resIdx.byId)))
            pushMap(resIdx.reexportsByFile, e.source, e);
    return resIdx;
}

// ── Unambiguous Schema Links (Proto / GraphQL / SQL) ─────────────────────────

export const normIdent = (s) =>
    String(s || "")
        .replace(/_/g, "")
        .toLowerCase();

/** Whether a class can be what implements a service of a schema: `UsersServer` for `Users`. */
export function isForService(owner, service) {
    const name = normIdent(owner),
        of = normIdent(service);
    return (
        Boolean(owner) &&
        (name === of ||
            (name.startsWith(of) && /(?:impl|handlers?|server|grpc|service|controller|stub|client)$/.test(name)))
    );
}

function singularizeSqlName(raw) {
    const c = raw.includes(".") ? raw.slice(raw.lastIndexOf(".") + 1) : raw;
    if (c.endsWith("ies") && c.length > 4) return `${c.slice(0, -3)}y`;
    if (c.endsWith("ses") && c.length > 4) return c.slice(0, -2);
    return c.endsWith("s") && !c.endsWith("ss") && c.length > 3 ? c.slice(0, -1) : c;
}

function resolveSchemaNodeTarget(sn, callablesByNorm, typesByNorm) {
    const p = sn.path.toLowerCase(),
        norm = normIdent(sn.name);
    if (p.endsWith(".proto") && sn.kind === "method") {
        const cands = callablesByNorm.get(norm);
        if (!cands?.length) return null;
        if (sn.owner) {
            const om = cands.filter((c) => isForService(c.owner, sn.owner));
            if (om.length === 1) return om[0];
            if (om.length > 1) return null;
        }
        return cands.length === 1 && isCompoundIdentifierName(sn.name) ? cands[0] : null;
    }
    if (p.endsWith(".graphql") || p.endsWith(".gql")) {
        if (sn.kind === "function") {
            for (const k of [norm, `resolve${norm}`, `handle${norm}`])
                if (callablesByNorm.get(k)?.length === 1) return callablesByNorm.get(k)[0];
        } else if (sn.kind === "struct" || sn.kind === "interface") {
            for (const sfx of ["resolver", "resolvers", "handler", "handlers", "type"]) {
                if (typesByNorm.get(`${norm}${sfx}`)?.length === 1) return typesByNorm.get(`${norm}${sfx}`)[0];
            }
        }
        return null;
    }
    if (!p.endsWith(".sql")) return null;
    if (sn.kind === "function") {
        const cands = callablesByNorm.get(norm);
        return cands?.length === 1 && isCompoundIdentifierName(sn.name) ? cands[0] : null;
    }
    if (sn.kind !== "struct" && sn.kind !== "type") return null;
    const pl = normIdent(sn.name.includes(".") ? sn.name.split(".").pop() : sn.name),
        sg = normIdent(singularizeSqlName(sn.name));
    const hits = new Map();
    for (const base of pl === sg ? [pl] : [sg, pl]) {
        for (const sfx of SQL_TYPE_SUFFIXES) for (const c of typesByNorm.get(`${base}${sfx}`) ?? []) hits.set(c.id, c);
    }
    return hits.size === 1 ? [...hits.values()][0] : null;
}

export function emitUnambiguousSchemaLinks(nodes, schemaNodes, emitResolvedEdge) {
    if (!schemaNodes?.length) return;
    const callablesByNorm = new Map(),
        typesByNorm = new Map();
    const prodCallablesByNorm = new Map(),
        prodTypesByNorm = new Map();
    for (const n of nodes) {
        if (!n.path || n.kind === "file" || SCHEMA_NODE_EXT_RE.test(n.path)) continue;
        const isProd = !isTestPath(n.path) && !isFixturePath(n.path) && !isBenchPath(n.path);
        if (n.kind === "function" || n.kind === "method") {
            const key = normIdent(n.name);
            pushMap(callablesByNorm, key, n);
            if (isProd) pushMap(prodCallablesByNorm, key, n);
        } else if (n.kind === "class" || n.kind === "struct" || n.kind === "interface" || n.kind === "module") {
            const key = normIdent(n.name);
            pushMap(typesByNorm, key, n);
            if (isProd) pushMap(prodTypesByNorm, key, n);
        }
    }
    if (!callablesByNorm.size && !typesByNorm.size) return;
    const useProd = prodCallablesByNorm.size > 0 || prodTypesByNorm.size > 0;
    for (const sn of schemaNodes) {
        const target =
            (useProd ? resolveSchemaNodeTarget(sn, prodCallablesByNorm, prodTypesByNorm) : null) ??
            resolveSchemaNodeTarget(sn, callablesByNorm, typesByNorm);
        if (target && target.id !== sn.id) emitResolvedEdge(sn.id, target.id, "schema_link", "inferred", false);
    }
}
