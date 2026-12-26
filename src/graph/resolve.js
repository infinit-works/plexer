import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { compareUtf16 } from "../storage/wiring-io.js";
import { GENERIC_MEMBER_NAMES, isCompoundIdentifierName } from "../util/id.js";
import { toPosixPath } from "../util/paths.js";
import { reachable } from "./languages.js";
import { resolveLuauEdges } from "./luau/resolve-edges.js";
import { linkUses } from "./types/links.js";
import {
    isLuauModeEdge, preferConcreteDefs, PY_EXT,
    resolveExportedSymbolInFile, resolveImportTargetForFile, resolveRustUse,
} from "./resolve/imports.js";
import {
    buildResolutionIndex, cachedIsTestPath, cachedReachable,
    crossesBoundaryOrFixture, detectRawEdgeLanguages,
    emitUnambiguousSchemaLinks, lookupPerFileNodes,
} from "./resolve/index.js";

export { reachable, resolveRustUse };

const MAX_DYNAMIC_LOAD_EXPANSION = 48;
const STRICT_NOMINAL_METHOD_EXT = /\.(?:go|java|cs|swift|kt|scala|rs|c|h|cc|cpp|cxx|hpp|hh)$/i;
const NON_CODE_MANIFEST_IMPORT_EXT_RE = /\.(?:json|jsonc|toml|ya?ml)$/i;
const NON_CODE_DOC_IMPORT_EXT_RE = /\.(?:md|mdx)$/i;
const NON_CODE_ASSET_IMPORT_EXT_RE = /\.(?:css|scss|sass|less|styl|pcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|wasm|pdf|html?|txt)$/i;
const ALL_GENERIC_MEMBER_NAMES = new Set([
    ...GENERIC_MEMBER_NAMES,
    "startswith", "endswith", "tolowercase", "touppercase", "setheader", "getheader",
    "preventdefault", "stoppropagation", "queryselector", "queryselectorall",
    "addeventlistener", "removeeventlistener", "readfilesync", "writefilesync",
    "bytelength", "charcodeat", "codepointat", "padstart", "padend", "repeat",
    "trimstart", "trimend", "flatmap", "findindex", "findlast", "lastindexof",
    "localecompare", "normalize", "substring", "fromcharcode", "isarray",
    "defineproperty", "getownpropertynames", "assign", "freeze", "stringify",
    "createelement", "appendchild", "removechild", "getattribute", "setattribute",
    "getelementbyid", "requestanimationframe", "cancelanimationframe",
    "settimeout", "cleartimeout", "setinterval", "clearinterval", "json", "text", "blob", "arraybuffer",
]);

const fastPosix = (p) => (p && p.includes("\\") ? toPosixPath(p) : p);
const fileDirPrefix = (p) => posix.dirname(fastPosix(p));

// ── Edge Deduplication & Site/Meta Merging ───────────────────────────────────

function extractRawSites(e) {
    const hasLine = Number.isInteger(e.line) && e.line > 0;
    const raw = Array.isArray(e.sites) && e.sites.length > 0 ? e.sites : null;
    if (!hasLine && !raw) return undefined;
    if (hasLine && (!raw || (raw.length === 1 && raw[0] === e.line))) return e.line;
    if (!hasLine && raw.length === 1) return Number.isInteger(raw[0]) && raw[0] > 0 ? raw : undefined;
    const out = hasLine ? [e.line] : [];
    for (const ln of raw) if (Number.isInteger(ln) && ln > 0) out.push(ln);
    return out.length ? out : undefined;
}

function normalizeSites(sites) {
    if (sites == null) return undefined;
    if (typeof sites === "number") return Number.isInteger(sites) && sites > 0 ? [sites] : undefined;
    if (!Array.isArray(sites) || !sites.length) return undefined;
    if (sites.length === 1) return Number.isInteger(sites[0]) && sites[0] > 0 ? [sites[0]] : undefined;
    const uniq = [];
    for (const ln of sites) if (Number.isInteger(ln) && ln > 0 && !uniq.includes(ln)) uniq.push(ln);
    if (!uniq.length) return undefined;
    return uniq.length > 1 ? uniq.sort((a, b) => a - b) : uniq;
}

function mergeEdgeMeta(existing, meta) {
    if (!meta || typeof meta !== "object") return;
    if (meta.rawRef !== undefined && existing.rawRef === undefined) existing.rawRef = meta.rawRef;
    if (meta.refKind !== undefined && existing.refKind === undefined) existing.refKind = meta.refKind;
    if (meta.broken === true) { existing.broken = true; if (meta.reason !== undefined) existing.reason = meta.reason; }
    else if (meta.broken === false && existing.broken === undefined) existing.broken = false;
}

const EDGE_CONFIDENCE_RANK = Object.freeze({ extracted: 3, inferred: 2, interface_dispatch: 1 });
const cmpUtf16 = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function mergeExistingEdge(existing, confidence, typeOnly, sites, meta) {
    if (confidence && (EDGE_CONFIDENCE_RANK[confidence] ?? 0) > (EDGE_CONFIDENCE_RANK[existing.confidence] ?? 0)) {
        existing.confidence = confidence;
    }
    if (!typeOnly && existing.typeOnly) delete existing.typeOnly;
    if (sites !== undefined) {
        const add = typeof sites === "number" ? (Number.isInteger(sites) && sites > 0 ? [sites] : null) : (Array.isArray(sites) && sites.length ? sites : null);
        if (add) {
            if (!existing.sites) { const norm = normalizeSites(add); if (norm) existing.sites = norm; }
            else {
                let changed = false;
                for (const ln of add) if (Number.isInteger(ln) && ln > 0 && !existing.sites.includes(ln)) { existing.sites.push(ln); changed = true; }
                if (changed && existing.sites.length > 1) existing.sites.sort((a, b) => a - b);
            }
        }
    }
    if (meta) mergeEdgeMeta(existing, meta);
}

function makeEdge(source, target, relation, confidence, typeOnly, sites, meta) {
    const edge = { source, target, relation, confidence };
    if (typeOnly) edge.typeOnly = true;
    const norm = sites !== undefined ? normalizeSites(sites) : undefined;
    if (norm) edge.sites = norm;
    if (meta) mergeEdgeMeta(edge, meta);
    return edge;
}

function recordInTargetMap(out, byTarget, spec) {
    const { source, target, relation, confidence, typeOnly, sites, meta } = spec;
    const existing = byTarget.get(target);
    if (!existing) { const e = makeEdge(source, target, relation, confidence, typeOnly, sites, meta); byTarget.set(target, e); out.push(e); return; }
    if (!Array.isArray(existing)) {
        if (existing.relation === relation) { mergeExistingEdge(existing, confidence, typeOnly, sites, meta); return; }
        const e = makeEdge(source, target, relation, confidence, typeOnly, sites, meta);
        byTarget.set(target, [existing, e]); out.push(e); return;
    }
    for (const cur of existing) if (cur.relation === relation) { mergeExistingEdge(cur, confidence, typeOnly, sites, meta); return; }
    const e = makeEdge(source, target, relation, confidence, typeOnly, sites, meta);
    existing.push(e); out.push(e);
}

function recordUniqueResolvedEdge(out, seen, source, target, relation, confidence, typeOnly = false, sites = undefined, meta = null) {
    const slot = seen.get(source);
    if (!slot) { const e = makeEdge(source, target, relation, confidence, typeOnly, sites, meta); seen.set(source, e); out.push(e); return; }
    if (slot instanceof Map) { recordInTargetMap(out, slot, { source, target, relation, confidence, typeOnly, sites, meta }); return; }
    if (!Array.isArray(slot)) {
        if (slot.target === target && slot.relation === relation) { mergeExistingEdge(slot, confidence, typeOnly, sites, meta); return; }
        const e = makeEdge(source, target, relation, confidence, typeOnly, sites, meta);
        seen.set(source, [slot, e]); out.push(e); return;
    }
    for (const cur of slot) if (cur.target === target && cur.relation === relation) { mergeExistingEdge(cur, confidence, typeOnly, sites, meta); return; }
    const e = makeEdge(source, target, relation, confidence, typeOnly, sites, meta);
    slot.push(e); out.push(e);
    if (slot.length > 8) {
        const byTarget = new Map();
        for (const cur of slot) {
            const prev = byTarget.get(cur.target);
            if (!prev) byTarget.set(cur.target, cur);
            else if (Array.isArray(prev)) prev.push(cur);
            else byTarget.set(cur.target, [prev, cur]);
        }
        seen.set(source, byTarget);
    }
}

// ── Links by Name ────────────────────────────────────────────────────────────

const isNestedInnerFn = (n) => Boolean(n && n.kind === "function" && typeof n.id === "string" && n.id.includes("#") && n.id.indexOf(".", n.id.indexOf("#") + 1) >= 0);

/** The only method with a name, for a call on something of an unknown type. */
function resolveUniqueUntypedMember(name, file, source, resIdx) {
    if (!name || name.length < 4 || GENERIC_MEMBER_NAMES.has(name.toLowerCase())) return null;
    const strictMethods = STRICT_NOMINAL_METHOD_EXT.test(file), callerIsTest = cachedIsTestPath(file, resIdx);
    const candidates = [...resIdx.globalName.get(name) ?? [], ...resIdx.callableBySuffix.get(name) ?? []].filter((c) =>
        (c.kind === "method" || (c.kind === "function" && !strictMethods)) &&
        c.id !== source && cachedReachable(file, c.path, resIdx) &&
        (callerIsTest || !cachedIsTestPath(c.path, resIdx)) &&
        (c.path === file ? c.kind === "method" || c.owner : !crossesBoundaryOrFixture(file, c.path, resIdx, true) && !isNestedInnerFn(c)),
    );
    const imported = resIdx.importedFilesByFile.get(file), seen = candidates.filter((c) => c.path === file || imported?.has(c.path));
    if (seen.length === 1) return seen[0];
    if (seen.length || !isCompoundIdentifierName(name) || ALL_GENERIC_MEMBER_NAMES.has(name.toLowerCase())) return null;
    const anywhere = candidates.filter((c) => c.kind === "method" || c.owner || c.exported);
    return anywhere.length === 1 ? anywhere[0] : null;
}

/** `Store.get()`, by the name of the owner. */
function resolveQualified(owner, name, file, resIdx) {
    const callerIsTest = cachedIsTestPath(file, resIdx);
    const members = preferConcreteDefs((resIdx.ownerMethod.get(`${owner}.${name}`) ?? []).filter((c) => cachedReachable(file, c.path, resIdx)
        && (c.path === file || ((callerIsTest || !cachedIsTestPath(c.path, resIdx)) && !crossesBoundaryOrFixture(file, c.path, resIdx, true)))));
    return members.find((c) => c.path === file) ?? (members.length === 1 ? members[0] : null);
}

function resolveReferenceEdge(e, resIdx, emit, rawSites) {
    const kinds = ["class", "interface", "struct", "enum", "type", "module", "function"];
    const hit = resolveName(e.name, e.file, kinds, resIdx);
    if (hit && hit.id !== e.source) emit(e.source, hit.id, "references", hit.confidence, false, rawSites);
}

function resolveCallEdge(e, resIdx, emit, opts, rawSites) {
    if (e.viaAlias) {
        const file = resolveImportTargetForFile(e.viaAlias, e.file, resIdx, opts);
        const found = resIdx.byId.has(file) && resolveExportedSymbolInFile(file, e.name, ["function", "method", "class", "module"], resIdx, opts);
        if (found) { emit(e.source, found.node.id, "calls", "extracted", Boolean(found.typeOnly), rawSites); return; }
    }
    if (e.qualifier) {
        const member = resolveQualified(e.qualifier, e.name, e.file, resIdx);
        if (member) { emit(e.source, member.id, "calls", member.path === e.file ? "extracted" : "inferred", false, rawSites); return; }
    }
    const hit = resolveName(e.name, e.file, ["function", "method"], resIdx);
    if (hit) emit(e.source, hit.id, "calls", hit.confidence, false, rawSites);
}

function resolveName(name, file, kinds, resIdx) {
    const local = preferConcreteDefs((lookupPerFileNodes(resIdx.perFileName, file, name) ?? []).filter((n) => kinds.includes(n.kind)));
    if (local.length === 1) return { id: local[0].id, confidence: "extracted" };
    const callerIsTest = cachedIsTestPath(file, resIdx), imported = resIdx.importedFilesByFile.get(file);
    const all = preferConcreteDefs((resIdx.globalName.get(name) ?? []).filter((n) => kinds.includes(n.kind) && cachedReachable(file, n.path, resIdx)
        && (n.path === file || ((callerIsTest || !cachedIsTestPath(n.path, resIdx)) && !crossesBoundaryOrFixture(file, n.path, resIdx, true)
            && !isNestedInnerFn(n) && (n.exported || imported?.has(n.path))))));
    const seen = all.filter((n) => imported?.has(n.path)), [found] = seen.length === 1 ? seen : all.length === 1 ? all : [];
    return found ? { id: found.id, confidence: imported?.has(found.path) ? "extracted" : "inferred" } : null;
}

// ── Heritage, Asset Links & Dynamic Loads ────────────────────────────────────

function resolveHeritageRawEdge(e, resIdx, emit, rawSites) {
    const hit = resolveName(e.name, e.file, e.relation === "implements" ? ["interface", "trait", "class", "module"] : ["class", "interface", "struct"], resIdx);
    emit(e.source, hit?.id ?? e.name, e.relation, hit?.confidence ?? "inferred", false, rawSites);
}

function buildAssetPathCandidates(clean, file) {
    if (clean.startsWith("/")) {
        const stripped = posix.normalize(clean.replace(/^\/+/, "")).replace(/^\.\//, "");
        return !stripped || stripped === "." || stripped === ".." || stripped.startsWith("../") || stripped.startsWith("..\\") ? [] : [stripped, `public/${stripped}`, `static/${stripped}`, `src/${stripped}`];
    }
    const baseDir = fileDirPrefix(file);
    const norm = posix.normalize(baseDir === "." ? clean : `${baseDir}/${clean}`).replace(/^\.\//, "");
    return !norm || norm === "." || norm === ".." || norm.startsWith("../") || norm.startsWith("..\\") ? [] : [norm];
}

const findAssetOnDisk = (cands, opts) => cands.find((c) => opts?.repoFileSet?.has(c) || (opts?.root && existsSync(join(opts.root, c)))) ?? null;

function resolveAssetLinkRawEdge(e, resIdx, emit, opts, rawSites) {
    const clean = String(e.specifier ?? "").split(/[?#]/)[0].trim().replace(/\\/g, "/");
    if (!clean) return;
    const rawRef = e.rawRef ?? e.specifier, refKind = e.refKind ?? "asset";
    if (e.preferCodeImport) {
        const dt = resolveImportTargetForFile(clean, e.file, resIdx, opts);
        if (resIdx.byId.has(dt)) { emit(e.source, dt, "imports", "extracted", false, rawSites); return; }
        if (clean.startsWith("/")) {
            const s = clean.replace(/^\/+/, ""), hit = [s, `src/${s}`].find((c) => resIdx.byId.has(c));
            if (hit) { emit(e.source, hit, "imports", "extracted", false, rawSites); return; }
        }
    }
    const cands = buildAssetPathCandidates(clean, e.file);
    if (!cands.length) return;
    const graphHit = cands.find((c) => resIdx.byId.has(c));
    if (graphHit) {
        emit(e.source, graphHit, e.preferCodeImport ? "imports" : "asset_link", "extracted", false, rawSites, e.preferCodeImport ? null : { rawRef, refKind, broken: false });
        return;
    }
    if (opts?.root) {
        const diskHit = findAssetOnDisk(cands, opts);
        if (diskHit) emit(e.source, diskHit, "asset_link", "extracted", false, rawSites, { rawRef, refKind, broken: false });
        else if (!e.optionalAsset) emit(e.source, cands[0], "asset_link", "extracted", false, rawSites, { rawRef, refKind, broken: true, reason: "missing_target" });
        return;
    }
    if (!e.optionalAsset) emit(e.source, cands[0], "asset_link", "extracted", false, rawSites, { rawRef, refKind, broken: false });
}

function tryRouteNonCodeImportEdge(e, opts, emit, rawSites) {
    if (e.relation !== "imports" || typeof e.specifier !== "string") return false;
    const clean = e.specifier.split(/[?#]/)[0].trim().replace(/\\/g, "/");
    if (!clean || (!clean.startsWith("./") && !clean.startsWith("../") && !clean.startsWith("/"))) return false;
    const rel = NON_CODE_MANIFEST_IMPORT_EXT_RE.test(clean) ? "manifest_link"
        : NON_CODE_DOC_IMPORT_EXT_RE.test(clean) ? "doc_link"
            : NON_CODE_ASSET_IMPORT_EXT_RE.test(clean) ? "asset_link" : null;
    const hit = rel ? findAssetOnDisk(buildAssetPathCandidates(clean, e.file), opts) : null;
    if (!hit) return false;
    emit(e.source, hit, rel, "extracted", Boolean(e.typeOnly), rawSites, { rawRef: e.specifier, refKind: "code_import", broken: false });
    return true;
}

function resolveDynamicLoadPrefixTargets(e, resIdx) {
    const rawPrefix = String(e.prefixDir ?? "").trim().replace(/\\/g, "/");
    if (!rawPrefix) return [];
    const file = fastPosix(e.file ?? ""), callerIsTest = cachedIsTestPath(file, resIdx);
    const suffix = typeof e.suffix === "string" ? e.suffix : "", isPy = PY_EXT.test(file), dirs = [];
    if (isPy) {
        const cleaned = rawPrefix.replace(/^\.+|\.+$/g, "").replace(/\./g, "/");
        if (rawPrefix.startsWith(".")) {
            const dots = rawPrefix.match(/^\.+/)?.[0].length ?? 1;
            const up = dots > 1 ? "../".repeat(dots - 1) : "";
            const relBase = posix.join(posix.dirname(file), up);
            const joined = cleaned ? posix.normalize(relBase === "." ? cleaned : `${relBase}/${cleaned}`) : posix.normalize(relBase);
            if (joined && joined !== "." && joined !== ".." && !joined.startsWith("../") && !joined.startsWith("..\\")) dirs.push(joined.replace(/\/+$/, ""));
        } else if (cleaned) dirs.push(cleaned, `src/${cleaned}`, `lib/${cleaned}`);
    } else {
        const baseDir = posix.dirname(file);
        const joined = rawPrefix.startsWith("/") ? posix.normalize(rawPrefix.replace(/^\/+/, "")) : posix.normalize(baseDir === "." ? rawPrefix : `${baseDir}/${rawPrefix}`);
        const norm = joined.replace(/^\.\//, "").replace(/\/+$/, "");
        if (norm && norm !== "." && norm !== ".." && !norm.startsWith("../") && !norm.startsWith("..\\")) dirs.push(norm);
    }
    if (!dirs.length) return [];
    const prefixes = [...new Set(dirs.map((d) => `${d}/`))], matched = [];
    const fileList = resIdx.fileIds ?? [];
    for (let i = 0; i < fileList.length; i++) {
        const id = fileList[i];
        if (id === e.source || id === file || crossesBoundaryOrFixture(file, id, resIdx, false)) continue;
        if ((!callerIsTest && cachedIsTestPath(id, resIdx)) || (isPy && !PY_EXT.test(id)) || (suffix && !id.endsWith(suffix))) continue;
        const p = fastPosix(id);
        if (prefixes.some((dp) => p.startsWith(dp) || (isPy && p.includes(`/${dp}`)))) {
            matched.push(id);
        }
    }
    if (matched.length > 1) matched.sort(cmpUtf16);
    return matched.length > MAX_DYNAMIC_LOAD_EXPANSION ? matched.slice(0, MAX_DYNAMIC_LOAD_EXPANSION) : matched;
}

function resolveNonLuauRawEdge(e, resIdx, emit, opts) {
    const rawSites = extractRawSites(e);
    if (e.relation === "contains" && e.targetId) { emit(e.source, e.targetId, "contains", "extracted", false, rawSites); return; }
    if (e.relation === "asset_link" && e.specifier) { resolveAssetLinkRawEdge(e, resIdx, emit, opts, rawSites); return; }
    if (e.relation === "dynamic_load") {
        const rawRef = e.rawRef ?? e.specifier ?? e.prefixDir;
        if (e.specifier) {
            const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
            if (resIdx.byId.has(target) && target !== e.source) emit(e.source, target, "dynamic_load", "extracted", false, rawSites, { rawRef, refKind: e.refKind ?? "dynamic_load", broken: false });
        } else if (e.prefixDir) {
            for (const t of resolveDynamicLoadPrefixTargets(e, resIdx)) emit(e.source, t, "dynamic_load", "inferred", false, rawSites, { rawRef, refKind: e.refKind ?? "dynamic_load_prefix", broken: false });
        }
        return;
    }
    if ((e.relation === "imports" || e.relation === "reexports") && e.specifier) {
        const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts, e.isRustMod, e.isRustInclude);
        if (e.relation === "imports" && !resIdx.byId.has(target)) {
            if (tryRouteNonCodeImportEdge(e, opts, emit, rawSites) || e.optionalSubmodule) return;
        }
        emit(e.source, target, e.relation, "extracted", Boolean(e.typeOnly), rawSites);
        return;
    }
    if (e.relation === "extends" || e.relation === "implements") resolveHeritageRawEdge(e, resIdx, emit, rawSites);
    else if (e.relation === "references" && e.name) resolveReferenceEdge(e, resIdx, emit, rawSites);
    else if (e.relation === "calls") resolveCallEdge(e, resIdx, emit, opts, rawSites);
}

export function resolveEdges(nodes, rawEdges, opts = {}) {
    const edgeLangs = detectRawEdgeLanguages(rawEdges);
    const resIdx = buildResolutionIndex(nodes, rawEdges, opts, edgeLangs);
    const out = [], seen = new Map();
    const emit = (source, target, relation, confidence, typeOnly = false, sites = undefined, meta = null) =>
        recordUniqueResolvedEdge(out, seen, source, target, relation, confidence, typeOnly, sites, meta);
    const hasLua = edgeLangs.hasLua || resIdx.hasLuaNode;
    if (hasLua) resolveLuauEdges(nodes, rawEdges, emit, opts);
    for (const e of rawEdges) if (!hasLua || !isLuauModeEdge(e, resIdx.byId)) resolveNonLuauRawEdge(e, resIdx, emit, opts);
    const uses = rawEdges.filter((e) => e.types).sort((a, b) => compareUtf16(a.file, b.file)); // An update gets the edited files first.
    if (uses.length) linkUses(uses, resIdx, opts, { emit, guess: (name, file, source) => resolveUniqueUntypedMember(name, file, source, resIdx) });
    emitUnambiguousSchemaLinks(nodes, resIdx.schemaNodes, emit);
    return out;
}
