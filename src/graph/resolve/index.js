import { posix } from "node:path";
import { ensureMapSet, isCompoundIdentifierName } from "../../util/id.js";
import { isTestPath, pushMap, toPosixPath } from "../../util/paths.js";
import { familyOf } from "../languages.js";
import { BREADTH_IMPORT_EXT, buildImportedFilesClosure, C_EXT, isLuauModeEdge, SWIFT_EXT } from "./imports.js";

export { lookupPerFileNodes } from "./imports.js";

const MAX_GO_STRUCTURAL_MATCHES = 24;
const SCHEMA_NODE_EXT_RE = /\.(?:proto|graphql|gql|sql)$/i;
const REPO_TYPE_KINDS = new Set(["class", "interface", "struct", "trait", "enum", "type", "module"]);
const FIXTURE_PATH_RE = /(?:^|\/)(?:__fixtures__|fixtures|testdata|__testdata__|__mocks__)\//i;
const BENCH_PATH_RE = /(?:^|\/)(?:bench|benchmarks)\//i;
const SQL_TYPE_SUFFIXES = ["repository", "repo", "store", "dao", "model", "entity", "table"];

const fastPosix = (p) => (p && p.includes("\\") ? toPosixPath(p) : p);
const isFixturePath = (p) => Boolean(p && FIXTURE_PATH_RE.test(fastPosix(p)));
const isBenchPath = (p) => Boolean(p && BENCH_PATH_RE.test(fastPosix(p)));
const fixtureRootPrefix = (p) => /^((?:.*\/)?(?:__fixtures__|fixtures|testdata|__testdata__|__mocks__)\/[^/]+)\//i.exec(fastPosix(p))?.[1] ?? null;

function memoize(map, key, compute) {
    if (!map) return compute();
    const hit = map.get(key);
    if (hit !== undefined) return hit;
    const val = compute();
    map.set(key, val);
    return val;
}

export function cachedScopePrefix(path, resIdx) {
    if (!path) return "";
    return memoize(resIdx?.scopeByFile, path, () => {
        const p = fastPosix(path);
        for (const pref of resIdx?.sortedScopes ?? []) if (pref && (p === pref || p.startsWith(`${pref}/`))) return pref;
        return "";
    });
}

export function crossesFixtureOrBenchBoundary(file, candidatePath) {
    if (!file || !candidatePath || file === candidatePath) return false;
    const cf = isFixturePath(file), df = isFixturePath(candidatePath);
    if (cf !== df) return true;
    if (cf && df) {
        const rf = fixtureRootPrefix(file), rc = fixtureRootPrefix(candidatePath);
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

const cachedFamilyOf = (path, resIdx) => (path ? memoize(resIdx?.familyByFile, path, () => familyOf(path)) : null);

export function cachedReachable(file, candidatePath, resIdx) {
    const from = cachedFamilyOf(file, resIdx);
    if (from === null) return true;
    const to = cachedFamilyOf(candidatePath, resIdx);
    return to === null ? true : from === to;
}

export const cachedIsTestPath = (path, resIdx) => (path ? memoize(resIdx?.testByFile, path, () => isTestPath(path)) : false);

function indexPathSuffixes(map, path) {
    const parts = fastPosix(path).split("/");
    for (let i = 0; i < parts.length; i++) pushMap(map, parts.slice(i).join("/"), path);
}

function addTypeHierarchyEdge(typeHierarchy, childName, parentName) {
    if (!childName || !parentName || childName === parentName) return;
    ensureMapSet(typeHierarchy.parents, childName).add(parentName);
    ensureMapSet(typeHierarchy.children, parentName).add(childName);
}

// ── Go Structural Interface Satisfaction ─────────────────────────────────────

function matchGoInterfaceCandidates(ifaceName, req, concreteByMethod, goConcreteMethods, goOwnerDir) {
    let rarest = null;
    for (const m of req) {
        const b = concreteByMethod.get(m);
        if (!b?.size) return [];
        if (!rarest || b.size < rarest.size) rarest = b;
    }
    if (!rarest) return [];
    const matches = [...rarest].filter((c) => {
        const has = goConcreteMethods.get(c);
        return has && has.size >= req.size && [...req].every((m) => has.has(m));
    });
    if (matches.length <= MAX_GO_STRUCTURAL_MATCHES) return matches;
    const ifaceDir = goOwnerDir.get(ifaceName);
    const samePkg = matches.filter((m) => goOwnerDir.get(m) === ifaceDir);
    return samePkg.length >= 1 && samePkg.length <= MAX_GO_STRUCTURAL_MATCHES ? samePkg : matches.slice(0, MAX_GO_STRUCTURAL_MATCHES);
}

function buildGoStructuralHierarchy(goNodes, typeHierarchy) {
    const goInterfaces = new Map(), goConcreteMethods = new Map(), goConcreteTypes = new Set(), goOwnerDir = new Map();
    for (const n of goNodes) {
        const dir = posix.dirname(fastPosix(n.path));
        if (n.kind === "interface") {
            if (!goInterfaces.has(n.name)) goInterfaces.set(n.name, new Set());
            goOwnerDir.set(n.name, dir);
        } else if (n.kind === "struct" || n.kind === "type") {
            goConcreteTypes.add(n.name);
            goOwnerDir.set(n.name, dir);
        } else if (n.kind === "method") {
            const owner = n.owner ?? ownerFromMethodId(n.id);
            if (!owner) continue;
            if (!goOwnerDir.has(owner)) goOwnerDir.set(owner, dir);
            (goInterfaces.get(owner) ?? ensureMapSet(goConcreteMethods, owner)).add(n.name);
        }
    }
    if (!goInterfaces.size) return;
    for (const [owner, mset] of goConcreteMethods) {
        const iface = goInterfaces.get(owner);
        if (iface) { for (const m of mset) iface.add(m); goConcreteMethods.delete(owner); }
        else goConcreteTypes.add(owner);
    }
    const concreteByMethod = new Map();
    for (const c of goConcreteTypes) {
        for (const m of goConcreteMethods.get(c) ?? []) ensureMapSet(concreteByMethod, m).add(c);
    }
    for (const [ifaceName, req] of goInterfaces) {
        if (!req.size) continue;
        for (const c of matchGoInterfaceCandidates(ifaceName, req, concreteByMethod, goConcreteMethods, goOwnerDir))
            addTypeHierarchyEdge(typeHierarchy, c, ifaceName);
    }
}

// ── Language Detection & Resolution Index Builder ────────────────────────────

export function detectRawEdgeLanguages(rawEdges) {
    const langs = { hasGo: false, hasJava: false, hasC: false, hasPhp: false, hasSwift: false, hasRust: false, hasBreadth: false, hasLua: false };
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        let p = e.file;
        if (!p && typeof e.source === "string") { const h = e.source.indexOf("#"); p = h >= 0 ? e.source.slice(0, h) : e.source; }
        if (!p) continue;
        if (p.endsWith(".go")) langs.hasGo = true;
        else if (p.endsWith(".java") || p.endsWith(".kt") || p.endsWith(".kts")) langs.hasJava = true;
        else if (C_EXT.test(p)) langs.hasC = true;
        else if (p.endsWith(".php")) langs.hasPhp = true;
        else if (SWIFT_EXT.test(p)) langs.hasSwift = true;
        else if (p.endsWith(".rs")) langs.hasRust = true;
        else if (p.endsWith(".lua") || p.endsWith(".luau")) langs.hasLua = true;
        if (BREADTH_IMPORT_EXT.test(p)) langs.hasBreadth = true;
    }
    return langs;
}

function indexFileNode(n, resIdx, edgeLangs) {
    const p = fastPosix(n.path);
    if (n.luauMode || p.endsWith(".luau") || p.endsWith(".lua")) resIdx.hasLuaNode = true;
    if (p.endsWith(".go")) pushMap(resIdx.goFilesByDir, posix.dirname(p), n.id);
    if (edgeLangs.hasJava && (p.endsWith(".java") || p.endsWith(".kt") || p.endsWith(".kts"))) indexPathSuffixes(resIdx.javaFilesBySuffix, n.id);
    if (edgeLangs.hasC && C_EXT.test(p)) {
        indexPathSuffixes(resIdx.cFilesBySuffix, n.id);
        const incDir = posix.dirname(p);
        if (incDir === "include" || incDir.endsWith("/include") || incDir.includes("/include/")) {
            resIdx.cIncludeDirSet.add(incDir === "include" ? "include" : incDir.slice(0, incDir.indexOf("/include") + 8));
        }
    }
    if (edgeLangs.hasPhp && p.endsWith(".php")) indexPathSuffixes(resIdx.phpFilesBySuffix, n.id);
    if ((edgeLangs.hasBreadth || edgeLangs.hasSwift) && (BREADTH_IMPORT_EXT.test(p) || p.endsWith(".swift"))) {
        indexPathSuffixes(resIdx.breadthFilesBySuffix, n.id);
        pushMap(resIdx.filesByDir, posix.dirname(p), n.id);
    }
    if (edgeLangs.hasRust && p.endsWith(".rs")) {
        if (p === "lib.rs" || p === "main.rs") { resIdx.rustCrateRoots.push(""); resIdx.rustCrateRootFiles.add(p); }
        else if (p.endsWith("/lib.rs") || p.endsWith("/main.rs") || /^(?:.*\/)?(?:src\/bin|examples|tests)\/[^/]+\.rs$/.test(p)) {
            resIdx.rustCrateRootFiles.add(p);
            resIdx.rustCrateRoots.push(posix.dirname(p));
        }
    }
}

function indexSymbolNode(n, resIdx) {
    if (n.kind === "interface" || n.kind === "trait") resIdx.interfaceTypes.add(n.name);
    if (n.defaultExport || n.name === "default") pushMap(resIdx.defaultExportsByFile, n.path, n);
    pushMap(resIdx.globalName, n.name, n);
    const curFile = resIdx.perFileName.get(n.path);
    if (!curFile) resIdx.perFileName.set(n.path, [n]);
    else if (!Array.isArray(curFile)) pushMap(curFile, n.name, n);
    else {
        curFile.push(n);
        if (curFile.length > 24) {
            const fm = new Map();
            for (const x of curFile) pushMap(fm, x.name, x);
            resIdx.perFileName.set(n.path, fm);
        }
    }
    if (n.kind === "method") { const owner = n.owner ?? ownerFromMethodId(n.id); if (owner) pushMap(resIdx.ownerMethod, `${owner}.${n.name}`, n); }
    else if (n.kind === "field" && n.owner) pushMap(resIdx.ownerField, `${n.owner}.${n.name}`, n);
    if (n.kind === "method" || n.kind === "function") {
        pushMap(resIdx.callableByName, n.name, n);
        const dot = n.name.lastIndexOf(".");
        if (dot >= 0 && dot + 1 < n.name.length) pushMap(resIdx.callableByName, n.name.slice(dot + 1), n);
    }
    if (n.typeParams?.length) resIdx.typeParamsByName.set(n.name, n.typeParams);
    if (n.companionName) pushMap(resIdx.companionByOwner, n.name, { name: n.companionName, path: n.path });
    if (n.kind === "module" && n.path.endsWith(".cs")) pushMap(resIdx.csNamespaceFiles, n.name, n.path);
    if (SCHEMA_NODE_EXT_RE.test(n.path)) resIdx.schemaNodes.push(n);
}

function resolveRepoParentTypeName(raw, resIdx) {
    if (!raw || typeof raw !== "string") return null;
    if (resIdx.repoTypeNames?.has(raw)) return raw;
    const sep = Math.max(raw.lastIndexOf("."), raw.lastIndexOf("::"));
    if (sep >= 0) {
        const tail = raw.slice(sep + (raw[sep] === ":" ? 2 : 1));
        if (tail && resIdx.repoTypeNames?.has(tail)) return tail;
    }
    return null;
}

function collectConeSymbolFilter(rawEdges, opts) {
    if (!opts?.coneOnly || rawEdges.length > 256) return null;
    const contextFiles = new Set(opts.contextPaths ?? []), referencedNames = new Set();
    const addIdent = (raw) => {
        if (!raw || typeof raw !== "string") return;
        referencedNames.add(raw);
        const dot = raw.lastIndexOf(".");
        if (dot >= 0 && dot + 1 < raw.length) { referencedNames.add(raw.slice(dot + 1)); referencedNames.add(raw.slice(0, dot)); }
    };
    for (const e of rawEdges) {
        if (e.file) contextFiles.add(e.file);
        if (typeof e.source === "string") { const h = e.source.indexOf("#"); if (h > 0) contextFiles.add(e.source.slice(0, h)); }
        for (const s of [e.name, e.recvType, e.ownerName, e.factoryName]) addIdent(s);
        if (Array.isArray(e.recvChain)) for (const st of e.recvChain) { addIdent(st?.name); addIdent(st?.recvType); }
        else if (e.recvChain) {
            for (const s of [e.recvChain.recvType, e.recvChain.factoryName, e.recvChain.factoryOwner, ...(e.recvChain.chain ?? [])]) addIdent(s);
        }
    }
    return { contextFiles, referencedNames };
}

function indexHierarchyAndReexports(rawEdges, resIdx, hasLua) {
    for (const e of rawEdges) {
        if (hasLua && isLuauModeEdge(e, resIdx.byId)) continue;
        if (e.relation === "extends" && e.name) {
            const own = resIdx.byId.get(e.source)?.name;
            if (!own) continue;
            pushMap(resIdx.classParents, own, e.name);
            const p = resolveRepoParentTypeName(e.name, resIdx);
            if (p) addTypeHierarchyEdge(resIdx.typeHierarchy, own, p);
        } else if (e.relation === "implements" && e.name) {
            const own = e.ownerName ?? resIdx.byId.get(e.source)?.name;
            if (!own) continue;
            const p = resolveRepoParentTypeName(e.name, resIdx);
            if (p) addTypeHierarchyEdge(resIdx.typeHierarchy, own, p);
            if (e.file?.endsWith(".php") || e.file?.endsWith(".rb")) pushMap(resIdx.classTraits, own, e.name);
        } else if (e.relation === "reexports" && e.specifier) {
            pushMap(resIdx.reexportsByFile, e.source, e);
        }
    }
}

export function buildResolutionIndex(nodes, rawEdges, opts, edgeLangs = detectRawEdgeLanguages(rawEdges)) {
    const normScopes = Array.isArray(opts.scopes)
        ? opts.scopes.map((s) => fastPosix(String(typeof s === "string" ? s : s?.prefix ?? "")).replace(/^\/+|\/+$/g, ""))
        : [];
    const sortedScopes = [...new Set(normScopes.filter(Boolean))].sort((a, b) => b.length - a.length);
    const resIdx = {
        byId: new Map(), globalName: new Map(), perFileName: new Map(), ownerMethod: new Map(), ownerField: new Map(),
        callableByName: new Map(), goFilesByDir: new Map(), javaFilesBySuffix: new Map(), cFilesBySuffix: new Map(),
        cIncludeDirSet: new Set(opts.cIncludeDirs ?? []), cIncludeDirs: [],
        rustCrateRoots: [...(opts.cargoCrateRoots ?? [])], rustCrateRootFiles: new Set(opts.cargoCrateRootFiles ?? []),
        phpFilesBySuffix: new Map(), breadthFilesBySuffix: new Map(), filesByDir: new Map(), defaultExportsByFile: new Map(),
        interfaceTypes: new Set(), repoTypeNames: new Set(), repoTypePathsByName: new Map(),
        typeHierarchy: { parents: new Map(), children: new Map() }, classParents: new Map(), classTraits: new Map(),
        reexportsByFile: new Map(), hasGoModules: Boolean(opts.goModules?.length), importedFilesByFile: null,
        importTargetCache: new Map(), rustModTargetCache: new Map(), familyByFile: new Map(), testByFile: new Map(),
        scopeByFile: new Map(), sortedScopes, hasMultiScopes: sortedScopes.length > 1 || (sortedScopes.length === 1 && normScopes.includes("")),
        cHeaderImpls: new Map(), csNamespaceFiles: new Map(), typeParamsByName: new Map(), companionByOwner: new Map(),
        schemaNodes: [], hasLuaNode: false,
    };
    const coneFilter = nodes.length > 512 ? collectConeSymbolFilter(rawEdges, opts) : null;
    const goNodes = edgeLangs.hasGo ? [] : null;
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.kind === "file") { resIdx.byId.set(n.id, n); indexFileNode(n, resIdx, edgeLangs); continue; }
        if (REPO_TYPE_KINDS.has(n.kind) && n.name) {
            resIdx.repoTypeNames.add(n.name);
            if (n.path) ensureMapSet(resIdx.repoTypePathsByName, n.name).add(n.path);
        }
        if (goNodes && n.path?.endsWith(".go")) goNodes.push(n);
        if (!coneFilter || coneFilter.contextFiles.has(n.path) || coneFilter.referencedNames.has(n.name) ||
            (n.owner && coneFilter.referencedNames.has(n.owner)) ||
            (n.name?.includes(".") && coneFilter.referencedNames.has(n.name.slice(n.name.lastIndexOf(".") + 1)))) {
            resIdx.byId.set(n.id, n);
            indexSymbolNode(n, resIdx);
        }
    }
    for (const files of resIdx.goFilesByDir.values()) {
        files.sort((a, b) => (a.endsWith("_test.go") ? 1 : 0) - (b.endsWith("_test.go") ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0));
    }
    if (resIdx.cIncludeDirSet.size) resIdx.cIncludeDirs = [...resIdx.cIncludeDirSet].sort();
    if (resIdx.rustCrateRoots.length) resIdx.rustCrateRoots = [...new Set(resIdx.rustCrateRoots)].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
    const hasLua = edgeLangs.hasLua || resIdx.hasLuaNode;
    indexHierarchyAndReexports(rawEdges, resIdx, hasLua);
    if (goNodes?.length) buildGoStructuralHierarchy(goNodes, resIdx.typeHierarchy);
    resIdx.importedFilesByFile = buildImportedFilesClosure(rawEdges, resIdx, opts, hasLua);
    return resIdx;
}

// ── Unambiguous Schema Links (Proto / GraphQL / SQL) ─────────────────────────

const normIdent = (s) => s.replace(/_/g, "").toLowerCase();

function singularizeSqlName(raw) {
    const c = raw.includes(".") ? raw.slice(raw.lastIndexOf(".") + 1) : raw;
    if (c.endsWith("ies") && c.length > 4) return `${c.slice(0, -3)}y`;
    if (c.endsWith("ses") && c.length > 4) return c.slice(0, -2);
    return c.endsWith("s") && !c.endsWith("ss") && c.length > 3 ? c.slice(0, -1) : c;
}

function resolveSchemaNodeTarget(sn, callablesByNorm, typesByNorm) {
    const p = sn.path.toLowerCase(), norm = normIdent(sn.name);
    if (p.endsWith(".proto") && sn.kind === "method") {
        const cands = callablesByNorm.get(norm);
        if (!cands?.length) return null;
        if (sn.owner) {
            const ns = normIdent(sn.owner);
            const om = cands.filter((c) => {
                if (!c.owner) return false;
                const no = normIdent(c.owner);
                return no === ns || (no.startsWith(ns) && /(?:impl|handler|handlers|server|grpc|service|controller|stub|client)$/.test(no));
            });
            if (om.length === 1) return om[0];
            if (om.length > 1) return null;
        }
        return cands.length === 1 && isCompoundIdentifierName(sn.name) ? cands[0] : null;
    }
    if (p.endsWith(".graphql") || p.endsWith(".gql")) {
        if (sn.kind === "function") {
            for (const k of [norm, `resolve${norm}`, `handle${norm}`]) if (callablesByNorm.get(k)?.length === 1) return callablesByNorm.get(k)[0];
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
    const pl = normIdent(sn.name.includes(".") ? sn.name.split(".").pop() : sn.name), sg = normIdent(singularizeSqlName(sn.name));
    const hits = new Map();
    for (const base of pl === sg ? [pl] : [sg, pl]) {
        for (const sfx of SQL_TYPE_SUFFIXES) for (const c of typesByNorm.get(`${base}${sfx}`) ?? []) hits.set(c.id, c);
    }
    return hits.size === 1 ? [...hits.values()][0] : null;
}

export function emitUnambiguousSchemaLinks(nodes, schemaNodes, emitResolvedEdge) {
    if (!schemaNodes?.length) return;
    const callablesByNorm = new Map(), typesByNorm = new Map();
    for (const n of nodes) {
        if (!n.path || n.kind === "file" || SCHEMA_NODE_EXT_RE.test(n.path)) continue;
        if (n.kind === "function" || n.kind === "method") pushMap(callablesByNorm, normIdent(n.name), n);
        else if (n.kind === "class" || n.kind === "struct" || n.kind === "interface" || n.kind === "module") pushMap(typesByNorm, normIdent(n.name), n);
    }
    if (!callablesByNorm.size && !typesByNorm.size) return;
    for (const sn of schemaNodes) {
        const target = resolveSchemaNodeTarget(sn, callablesByNorm, typesByNorm);
        if (target && target.id !== sn.id) emitResolvedEdge(sn.id, target.id, "schema_link", "inferred", false);
    }
}
