import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { GENERIC_MEMBER_NAMES, isCompoundIdentifierName } from "../util/id.js";
import { toPosixPath } from "../util/paths.js";
import { reachable } from "./languages.js";
import { resolveLuauEdges } from "./luau/resolve-edges.js";
import {
    C_EXT, isLuauModeEdge, preferConcreteDefs, PY_EXT,
    resolveExportedSymbolInFile, resolveImportTargetForFile, resolveRustUse, SWIFT_EXT,
} from "./resolve/imports.js";
import {
    buildResolutionIndex, cachedIsTestPath, cachedReachable, cachedScopePrefix,
    crossesBoundaryOrFixture, crossesFixtureOrBenchBoundary, detectRawEdgeLanguages,
    emitUnambiguousSchemaLinks, lookupPerFileNodes,
} from "./resolve/index.js";

export { reachable, resolveRustUse };

const MAX_CHA_DISPATCH_TARGETS = 24;
const MAX_DYNAMIC_LOAD_EXPANSION = 48;
const JVM_CTOR_KINDS = ["class", "struct", "enum", "interface"];
const CPP_CTOR_KINDS = ["class", "struct"];
const PY_CTOR_KINDS = ["class"];
const SWIFT_CTOR_KINDS = ["class", "struct", "enum"];
const SFC_EXT_RE = /\.(?:vue|svelte|astro)$/i;
const CPP_EXT_RE = /\.(?:cc|cpp|cxx|hpp|hh|hxx|h\+\+|c\+\+|cu|cuh)$/i;
const STRICT_NOMINAL_METHOD_EXT = /\.(?:go|java|cs|swift|kt|scala|rs|c|h|cc|cpp|cxx|hpp|hh)$/i;
const PACKAGE_DIR_SCOPED_EXT = /\.(?:go|java|kt|kts|php|cs|swift)$/i;
const NON_CODE_MANIFEST_IMPORT_EXT_RE = /\.(?:json|jsonc|toml|ya?ml)$/i;
const NON_CODE_DOC_IMPORT_EXT_RE = /\.(?:md|mdx)$/i;
const NON_CODE_ASSET_IMPORT_EXT_RE = /\.(?:css|scss|sass|less|styl|pcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|wasm|pdf|html?|txt)$/i;
const JDK_BUILTIN_ANNOTATIONS = new Set([
    "Override", "Deprecated", "SuppressWarnings", "FunctionalInterface", "SafeVarargs",
    "java.lang.Override", "java.lang.Deprecated", "java.lang.SuppressWarnings",
    "java.lang.FunctionalInterface", "java.lang.SafeVarargs",
]);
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

// ── Shared Specifier / SubModule / Receiver-Type Helpers ─────────────────────

function resolveSpecFile(e, resIdx, opts) {
    let tf = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
    if (!resIdx.byId.has(tf) && e.fallbackSpecifier) tf = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
    return resIdx.byId.has(tf) ? tf : null;
}

function followSubModule(targetFile, subModule, resIdx, opts) {
    if (!subModule) return targetFile;
    const subReexp = (resIdx.reexportsByFile?.get(targetFile) ?? []).find((r) => r.exportedName === subModule);
    const nextFile = resolveImportTargetForFile(subReexp ? subReexp.specifier : `./${subModule}`, targetFile, resIdx, opts);
    return resIdx.byId.has(nextFile) ? nextFile : targetFile;
}

function applyReturnTypeSubstitution(fnNode, ownerType, ownerTypeArgs, resIdx) {
    const rt = fnNode?.returnType;
    if (!rt) return { type: null, typeArgs: undefined };
    if (rt === "this" || rt === "self" || rt === "Self" || rt === "static") return { type: ownerType, typeArgs: ownerTypeArgs };
    const tParams = (ownerType ? resIdx.typeParamsByName?.get(ownerType) : null) ?? fnNode.typeParams;
    if (tParams && ownerTypeArgs?.length) {
        const idx = tParams.indexOf(rt);
        if (idx >= 0 && idx < ownerTypeArgs.length) return { type: ownerTypeArgs[idx], typeArgs: undefined };
    }
    const nextArgs = fnNode.returnTypeArgs && tParams && ownerTypeArgs?.length
        ? fnNode.returnTypeArgs.map((a) => { const idx = tParams.indexOf(a); return idx >= 0 && idx < ownerTypeArgs.length ? ownerTypeArgs[idx] : a; })
        : fnNode.returnTypeArgs;
    return { type: rt, typeArgs: nextArgs };
}

function findUniqueGoPkgFactory(file, factoryName, resIdx) {
    const pkgFiles = (resIdx.goFilesByDir.get(fileDirPrefix(file)) ?? [file]).filter((f) => !f.endsWith("_test.go"));
    const matches = [];
    for (const pf of pkgFiles) matches.push(...(lookupPerFileNodes(resIdx.perFileName, pf, factoryName) ?? []).filter((n) => n.returnType));
    return matches.length === 1 ? matches[0] : null;
}

function resolveFactoryNode(e, resIdx, opts) {
    if (!e.factoryName) return null;
    const kinds = ["function", "method", "class"];
    if (e.factorySpecifier) {
        const tf = resolveImportTargetForFile(e.factorySpecifier, e.file, resIdx, opts);
        if (e.file.endsWith(".go") && resIdx.byId.has(tf)) { const g = findUniqueGoPkgFactory(tf, e.factoryName, resIdx); if (g) return g; }
        return resolveExportedSymbolInFile(tf, e.factoryName, kinds, resIdx, opts, new Set(), Boolean(e.factoryIsDefault))?.node ?? null;
    }
    if (e.factoryOwner) {
        const callerIsTest = cachedIsTestPath(e.file, resIdx);
        const cands = (resIdx.ownerMethod.get(`${e.factoryOwner}.${e.factoryName}`) ?? []).filter((c) =>
            cachedReachable(e.file, c.path, resIdx) && c.returnType &&
            (callerIsTest || !cachedIsTestPath(c.path, resIdx)) &&
            (c.path === e.file || !crossesBoundaryOrFixture(e.file, c.path, resIdx, true)),
        );
        if (cands.length === 1) return cands[0];
        if (cands.length > 1) {
            const sameFile = cands.find((c) => c.path === e.file);
            if (sameFile) return sameFile;
            const scoped = scopeCandidatesToSamePackage(cands, e.file, resIdx);
            if (scoped.length === 1) return scoped[0];
        }
    }
    if (e.file.endsWith(".go") && resIdx.goFilesByDir.size) { const g = findUniqueGoPkgFactory(e.file, e.factoryName, resIdx); if (g) return g; }
    const hit = resolveName(e.factoryName, e.file, kinds, resIdx.perFileName, resIdx.globalName, false, resIdx);
    return hit ? (resIdx.byId.get(hit.id) ?? null) : null;
}

function resolveDefaultImportRecvType(specifier, file, resIdx, opts) {
    const tf = resolveImportTargetForFile(specifier, file, resIdx, opts);
    return resolveExportedSymbolInFile(tf, "default", ["class", "interface", "struct"], resIdx, opts, new Set(), true)?.node?.name ?? null;
}

function initRecvChain(rc, e, resIdx, opts) {
    if (Array.isArray(rc)) {
        if (!rc.length) return null;
        const f = rc[0], tail = rc.slice(1).map((s) => s.name).filter(Boolean);
        if (f.recvType || f.recvSpecifier) {
            const curType = f.recvIsDefault && f.recvSpecifier ? (resolveDefaultImportRecvType(f.recvSpecifier, e.file, resIdx, opts) ?? f.recvType) : f.recvType;
            return { curType, curTypeArgs: f.typeArgs ?? f.recvTypeArgs ?? e.recvTypeArgs, steps: f.name ? [f.name, ...tail] : tail };
        }
        if (!f.name) return null;
        const fn = resolveFactoryNode({ file: e.file, factoryName: f.name, factorySpecifier: f.specifier, factoryOwner: f.owner, factoryIsDefault: f.isDefault }, resIdx, opts);
        if (!fn) return { curType: null, curTypeArgs: undefined, steps: tail };
        const sub = applyReturnTypeSubstitution(fn, f.owner ?? fn.owner ?? null, f.typeArgs ?? e.recvTypeArgs, resIdx);
        return { curType: sub.type, curTypeArgs: sub.typeArgs, steps: tail };
    }
    let curType = null, curTypeArgs = e.recvTypeArgs;
    if (rc.factoryName) {
        const fn = resolveFactoryNode({ file: e.file, factoryName: rc.factoryName, factorySpecifier: rc.factorySpecifier, factoryOwner: rc.factoryOwner, factoryIsDefault: rc.factoryIsDefault }, resIdx, opts);
        if (fn) ({ type: curType, typeArgs: curTypeArgs } = applyReturnTypeSubstitution(fn, rc.factoryOwner ?? fn.owner ?? null, rc.typeArgs, resIdx));
    } else {
        curType = rc.recvIsDefault && rc.recvSpecifier ? (resolveDefaultImportRecvType(rc.recvSpecifier, e.file, resIdx, opts) ?? rc.recvType) : (rc.recvType ?? null);
        curTypeArgs = rc.typeArgs ?? curTypeArgs;
    }
    return { curType, curTypeArgs, steps: Array.isArray(rc.chain) ? rc.chain : [] };
}

function resolveEffectiveRecvType(e, resIdx, opts) {
    if (e.recvChain) {
        const init = initRecvChain(e.recvChain, e, resIdx, opts);
        if (init?.curType) {
            let { curType, curTypeArgs } = init;
            for (const mName of init.steps) {
                if (!curType || !mName) { curType = null; break; }
                const hit = resolveTypedMember(curType, mName, e.file, resIdx.ownerMethod, undefined, resIdx);
                if (!hit || hit === "ambiguous") { curType = null; break; }
                ({ type: curType, typeArgs: curTypeArgs } = applyReturnTypeSubstitution(resIdx.byId.get(hit.id), curType, curTypeArgs, resIdx));
            }
            if (curType) return curType;
        }
    }
    let recv = e.recvType;
    if (e.recvIsDefault && e.recvSpecifier) recv = resolveDefaultImportRecvType(e.recvSpecifier, e.file, resIdx, opts) ?? recv;
    const fNode = resolveFactoryNode(e, resIdx, opts);
    if (!fNode) return recv;
    return applyReturnTypeSubstitution(fNode, e.factoryOwner ?? fNode.owner ?? null, e.recvTypeArgs, resIdx).type ?? recv;
}

// ── Reference & Call Resolution ──────────────────────────────────────────────

function resolveReferenceEdge(e, resIdx, emit, opts, rawSites) {
    if (e.viaMember) {
        const recv = resolveEffectiveRecvType(e, resIdx, opts);
        if (recv) {
            const hit = resolveTypedMember(recv, e.name, e.file, resIdx.ownerField, undefined, resIdx)
                ?? resolveTypedMember(recv, e.name, e.file, resIdx.ownerMethod, undefined, resIdx);
            if (hit && hit !== "ambiguous" && hit.id !== e.source) emit(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
            return;
        }
        const tf = e.specifier ? resolveSpecFile(e, resIdx, opts) : null;
        if (!tf) return;
        const found = resolveExportedSymbolInFile(followSubModule(tf, e.subModule, resIdx, opts), e.name, ["field", "function", "method", "class"], resIdx, opts);
        if (found && found.node.id !== e.source) emit(e.source, found.node.id, "references", "extracted", Boolean(e.typeOnly || found.typeOnly), rawSites);
        return;
    }
    if (e.sameFileOnly) {
        const kinds = e.kinds ?? ["function", "method", "class", "struct", "interface", "enum", "type", "variable", "constant"];
        const local = preferConcreteDefs((lookupPerFileNodes(resIdx.perFileName, e.file, e.name) ?? []).filter((n) => kinds.includes(n.kind) && n.id !== e.source));
        if (local.length === 1) emit(e.source, local[0].id, "references", "extracted", Boolean(e.typeOnly), rawSites);
        return;
    }
    if (e.specifier) {
        const tf = resolveSpecFile(e, resIdx, opts);
        if (!tf) return;
        let found = resolveExportedSymbolInFile(tf, e.name, null, resIdx, opts, new Set(), Boolean(e.isDefault));
        if (!found && e.fallbackSpecifier) {
            const fb = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
            if (fb !== tf && resIdx.byId.has(fb)) found = resolveExportedSymbolInFile(fb, e.name, null, resIdx, opts, new Set(), Boolean(e.isDefault));
        }
        if (found) {
            if (found.node.kind !== "file" || SFC_EXT_RE.test(found.node.id)) emit(e.source, found.node.id, "references", "extracted", Boolean(e.typeOnly || found.typeOnly), rawSites);
        } else if (e.isDefault && SFC_EXT_RE.test(tf) && resIdx.byId.get(tf)) {
            emit(e.source, resIdx.byId.get(tf).id, "references", "extracted", Boolean(e.typeOnly), rawSites);
        }
        return;
    }
    resolveAstOrGenericReferenceEdge(e, resIdx, emit, rawSites);
}

function resolveAstOrGenericReferenceEdge(e, resIdx, emit, rawSites) {
    const { byId, perFileName, globalName } = resIdx, origin = byId.get(e.source)?.origin;
    if (origin === "ast" && (e.file.endsWith(".php") || e.file.endsWith(".java") || e.isAnnotation || e.file.endsWith(".kt") || e.file.endsWith(".kts"))) {
        if (e.file.endsWith(".java")) {
            if (JDK_BUILTIN_ANNOTATIONS.has(e.name)) return;
            const hit = resolveName(e.name, e.file, ["interface"], perFileName, globalName, false, resIdx);
            const target = hit ? byId.get(hit.id) : null;
            const ok = hit && hit.id !== e.source && Boolean(target?.isAnnotationType || target?.signature?.includes("@interface"));
            if (ok) emit(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
            return;
        }
        const hit = resolveName(e.name, e.file, e.file.endsWith(".php") ? ["class", "interface", "trait", "enum"] : ["interface", "class"], perFileName, globalName, false, resIdx);
        if (hit && hit.id !== e.source) emit(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
        return;
    }
    const kinds = e.isAnnotation ? ["interface", "class"] : origin === "generic" ? (e.kinds ?? ["class", "interface", "struct", "enum", "type", "module", "function"]) : null;
    if (!kinds) return;
    const hit = resolveName(e.name, e.file, kinds, perFileName, globalName, false, resIdx)
        ?? (e.altName ? resolveName(e.altName, e.file, kinds, perFileName, globalName, false, resIdx) : null);
    if (hit && hit.id !== e.source) emit(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
}

const isNestedInnerFn = (n) => Boolean(n && n.kind === "function" && typeof n.id === "string" && n.id.includes("#") && n.id.indexOf(".", n.id.indexOf("#") + 1) >= 0);

function isSubtypeReachableFromCaller(baseType, file, candPath, resIdx) {
    if (crossesFixtureOrBenchBoundary(file, candPath)) return false;
    if (!crossesBoundaryOrFixture(file, candPath, resIdx, false)) return true;
    if (!resIdx?.hasMultiScopes) return false;
    const impSet = resIdx.importedFilesByFile?.get(file);
    if (!impSet) return false;
    if (impSet.has(candPath)) return true;
    const candScope = cachedScopePrefix(candPath, resIdx);
    for (const bp of resIdx.repoTypePathsByName?.get(baseType) ?? []) {
        if (impSet.has(bp) && cachedScopePrefix(bp, resIdx) === candScope) return true;
    }
    return false;
}

function resolveUniqueUntypedMember(e, resIdx) {
    if (!e.name || e.name.length < 4 || GENERIC_MEMBER_NAMES.has(e.name.toLowerCase())) return null;
    const exact = resIdx.globalName.get(e.name);
    const aliases = resIdx.callableBySuffix.get(e.name);
    const raw = exact && aliases ? exact.concat(aliases) : exact ?? aliases;
    if (!raw?.length) return null;
    const strictMethods = STRICT_NOMINAL_METHOD_EXT.test(e.file), callerIsTest = cachedIsTestPath(e.file, resIdx);
    const reachableCands = raw.filter((c) =>
        (c.kind === "method" || c.kind === "function") &&
        c.id !== e.source && cachedReachable(e.file, c.path, resIdx) &&
        (callerIsTest || !cachedIsTestPath(c.path, resIdx)) &&
        (c.path === e.file || (!crossesBoundaryOrFixture(e.file, c.path, resIdx, true) && !isNestedInnerFn(c))) &&
        (!strictMethods || c.kind === "method") &&
        !(c.path === e.file && c.kind === "function" && !c.owner),
    );
    if (!reachableCands.length) return null;
    const impSet = resIdx.importedFilesByFile?.get(e.file);
    const goPkg = e.file.endsWith(".go") ? resIdx.goFilesByDir.get(fileDirPrefix(e.file)) : null;
    const sameGoPkg = goPkg ? new Set(goPkg.filter((f) => !f.endsWith("_test.go"))) : null;
    const closureCands = narrowByArity(reachableCands.filter((c) => c.path === e.file || impSet?.has(c.path) || sameGoPkg?.has(c.path)), e.argCount);
    if (closureCands.length === 1) return { id: closureCands[0].id, confidence: "inferred" };
    if (closureCands.length > 1 || !isCompoundIdentifierName(e.name) || ALL_GENERIC_MEMBER_NAMES.has(e.name.toLowerCase())) return null;
    const repoCands = narrowByArity(reachableCands.filter((c) => c.kind === "method" || Boolean(c.owner) || Boolean(c.exported)), e.argCount);
    return repoCands.length === 1 ? { id: repoCands[0].id, confidence: "inferred" } : null;
}

function collectSubtypeMethodTargets(baseType, methodName, file, resIdx, argCount, excludeId = null) {
    const childrenMap = resIdx.typeHierarchy?.children;
    if (!baseType || !resIdx.repoTypeNames?.has(baseType) || !childrenMap?.has(baseType)) return [];
    const visited = new Set([baseType]), queue = [baseType], rawTargets = [], seenIds = new Set();
    for (let head = 0; head < queue.length && visited.size <= 64; head++) {
        for (const sub of childrenMap.get(queue[head]) ?? []) {
            if (visited.has(sub)) continue;
            visited.add(sub); queue.push(sub);
            const rawCands = resIdx.ownerMethod.get(`${sub}.${methodName}`);
            if (!rawCands?.length) continue;
            const cands = preferConcreteDefs(rawCands.filter((c) => c.id !== excludeId && cachedReachable(file, c.path, resIdx) && isSubtypeReachableFromCaller(baseType, file, c.path, resIdx)));
            for (const c of narrowByArity(cands, argCount)) if (!seenIds.has(c.id)) { seenIds.add(c.id); rawTargets.push(c); }
        }
    }
    if (!rawTargets.length) return [];
    const nonTest = cachedIsTestPath(file, resIdx) ? rawTargets : rawTargets.filter((c) => !cachedIsTestPath(c.path, resIdx));
    const chosen = (nonTest.length ? nonTest : rawTargets).slice().sort((a, b) => cmpUtf16(a.id, b.id));
    return chosen.slice(0, MAX_CHA_DISPATCH_TARGETS);
}

function resolveImportedMemberCall(e, resIdx, emit, opts, rawSites) {
    const tf = resolveSpecFile(e, resIdx, opts);
    if (!tf) return false;
    if (e.file.endsWith(".go")) {
        const pkgFiles = (resIdx.goFilesByDir.get(fileDirPrefix(tf)) ?? [tf]).filter((f) => !f.endsWith("_test.go"));
        const matches = [];
        for (const pf of pkgFiles) {
            matches.push(...(lookupPerFileNodes(resIdx.perFileName, pf, e.name) ?? []).filter((n) => n.kind === "function" || n.kind === "struct" || n.kind === "interface" || n.kind === "type"));
        }
        if (matches.length === 1) emit(e.source, matches[0].id, "calls", "extracted", Boolean(e.typeOnly), rawSites);
        return matches.length >= 1;
    }
    const found = resolveExportedSymbolInFile(followSubModule(tf, e.subModule, resIdx, opts), e.name, e.kinds ?? ["function", "method", "class"], resIdx, opts);
    if (found) { emit(e.source, found.node.id, "calls", "extracted", Boolean(e.typeOnly || found.typeOnly), rawSites); return true; }
    return false;
}

function resolveViaMemberCall(e, resIdx, emit, opts, rawSites) {
    const recv = resolveEffectiveRecvType(e, resIdx, opts);
    if (!recv) {
        if (e.specifier) {
            if (resolveImportedMemberCall(e, resIdx, emit, opts, rawSites)) return true;
            if (resolveSpecFile(e, resIdx, opts)) return true;
        }
        const inf = resolveUniqueUntypedMember(e, resIdx);
        if (inf) emit(e.source, inf.id, "calls", inf.confidence, Boolean(e.typeOnly), rawSites);
        return true;
    }
    if (e.isCtor && e.file.endsWith(".rb")) {
        const clsHit = resolveName(recv, e.file, ["class"], resIdx.perFileName, resIdx.globalName, false, resIdx);
        if (clsHit) { emit(e.source, clsHit.id, "calls", clsHit.confidence, Boolean(e.typeOnly), rawSites); return true; }
    }
    const hit = resolveTypedMember(recv, e.name, e.file, resIdx.ownerMethod, e.argCount, resIdx);
    if (hit && hit !== "ambiguous") emit(e.source, hit.id, "calls", hit.confidence, Boolean(e.typeOnly), rawSites);
    if (e.isSuper || e.concreteCtor || e.recvChain?.concreteCtor) return Boolean(hit || !e.implicitSelf);
    const subs = collectSubtypeMethodTargets(recv, e.name, e.file, resIdx, e.argCount, hit && hit !== "ambiguous" ? hit.id : null);
    for (const s of subs) emit(e.source, s.id, "calls", "interface_dispatch", Boolean(e.typeOnly), rawSites);
    return Boolean(hit || subs.length > 0 || !e.implicitSelf);
}

function resolveImportedNonMemberCall(e, callKinds, isKt, resIdx, emit, opts, rawSites) {
    const tf = resolveSpecFile(e, resIdx, opts);
    if (!tf) return e.file.endsWith(".php") || PY_EXT.test(e.file);
    let found = resolveExportedSymbolInFile(tf, e.name, callKinds, resIdx, opts, new Set(), Boolean(e.isDefault));
    if (!found && e.fallbackSpecifier) {
        const fb = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
        if (resIdx.byId.has(fb)) found = resolveExportedSymbolInFile(fb, e.name, callKinds, resIdx, opts, new Set(), Boolean(e.isDefault));
    }
    if (!found && PY_EXT.test(e.file)) found = resolveExportedSymbolInFile(tf, e.name, PY_CTOR_KINDS, resIdx, opts);
    if (!found && isKt) found = resolveExportedSymbolInFile(tf, e.name, JVM_CTOR_KINDS, resIdx, opts);
    if (found) emit(e.source, found.node.id, "calls", "extracted", Boolean(e.typeOnly || found.typeOnly), rawSites);
    return false;
}

function resolveCallEdge(e, resIdx, emit, opts, rawSites) {
    if (e.viaAlias && e.file) {
        const aliasTarget = resolveImportTargetForFile(e.viaAlias, e.file, resIdx, opts);
        const aliasFound = resIdx.byId.has(aliasTarget) && resolveExportedSymbolInFile(aliasTarget, e.name, e.kinds ?? ["function", "method", "class", "module"], resIdx, opts);
        if (aliasFound) { emit(e.source, aliasFound.node.id, "calls", "extracted", Boolean(e.typeOnly || aliasFound.typeOnly), rawSites); return; }
    }
    if (e.qualifier && !e.viaMember) {
        const qHit = resolveTypedMember(e.qualifier, e.name, e.file, resIdx.ownerMethod, e.argCount, resIdx);
        if (qHit === "ambiguous") return;
        if (qHit) { emit(e.source, qHit.id, "calls", qHit.confidence, Boolean(e.typeOnly), rawSites); return; }
    }
    if (e.viaMember && resolveViaMemberCall(e, resIdx, emit, opts, rawSites)) return;
    const origin = resIdx.byId.get(e.source)?.origin, isKt = e.file.endsWith(".kt") || e.file.endsWith(".kts");
    const callKinds = e.kinds ?? (origin === "generic" ? ["function", "method"] : e.file.endsWith(".java") ? JVM_CTOR_KINDS : ["function"]);
    if (!e.viaMember && e.specifier && !resolveImportedNonMemberCall(e, callKinds, isKt, resIdx, emit, opts, rawSites)) return;
    const skipSameFile = !e.viaMember && Boolean(e.specifier), pool = e.sameFileOnly ? null : resIdx.globalName;
    const ctorKinds = PY_EXT.test(e.file) ? PY_CTOR_KINDS : SWIFT_EXT.test(e.file) ? SWIFT_CTOR_KINDS
        : isKt ? JVM_CTOR_KINDS : (CPP_EXT_RE.test(e.file) && /^[A-Z]/.test(e.name)) ? CPP_CTOR_KINDS : null;
    const hit = resolveName(e.name, e.file, callKinds, resIdx.perFileName, pool, skipSameFile, resIdx)
        ?? (ctorKinds ? resolveName(e.name, e.file, ctorKinds, resIdx.perFileName, pool, skipSameFile, resIdx) : null);
    if (hit) emit(e.source, hit.id, "calls", hit.confidence, Boolean(e.typeOnly), rawSites);
}

// ── Heritage, Asset Links & Dynamic Loads ────────────────────────────────────

function resolveHeritageRawEdge(e, resIdx, emit, opts, rawSites) {
    const kinds = e.relation === "implements" ? ["interface", "trait", "class", "module"] : ["class", "interface", "struct"];
    let hit = null;
    if (e.specifier) {
        const tf = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
        const exp = resIdx.byId.has(tf) && resolveExportedSymbolInFile(tf, e.name, kinds, resIdx, opts);
        if (exp?.node) hit = { id: exp.node.id, confidence: "extracted" };
    }
    hit ??= resolveName(e.name, e.file, kinds, resIdx.perFileName, resIdx.globalName, false, resIdx);
    const ownerHit = e.ownerName ? resolveName(e.ownerName, e.file, ["struct", "class", "enum", "type"], resIdx.perFileName, resIdx.globalName, false, resIdx) : null;
    emit(ownerHit?.id ?? e.source, hit?.id ?? e.name, e.relation, hit?.confidence ?? "inferred", Boolean(e.typeOnly), rawSites);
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
    if (e.relation === "extends" || e.relation === "implements") resolveHeritageRawEdge(e, resIdx, emit, opts, rawSites);
    else if (e.relation === "references" && e.name) resolveReferenceEdge(e, resIdx, emit, opts, rawSites);
    else if (e.relation === "calls") resolveCallEdge(e, resIdx, emit, opts, rawSites);
}

export function resolveEdges(nodes, rawEdges, opts = {}) {
    const edgeLangs = detectRawEdgeLanguages(rawEdges);
    const resIdx = buildResolutionIndex(nodes, rawEdges, opts, edgeLangs);
    const out = [], seen = new Map();
    const emit = (source, target, relation, confidence, typeOnly = false, sites = undefined, meta = null) =>
        recordUniqueResolvedEdge(out, seen, source, target, relation, confidence, typeOnly, sites, meta);
    const hasLua = edgeLangs.hasLua || resIdx.hasLuaNode;
    const conePathSet = opts?.coneOnly && opts?.conePaths ? opts.conePaths : null;
    const ranLuau = !opts?.skipLuau && hasLua;
    if (ranLuau) resolveLuauEdges(nodes, rawEdges, emit, conePathSet ? { ...opts, conePaths: conePathSet } : opts);
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        if (conePathSet) { const ef = e.file ?? resIdx.byId.get(e.source)?.path; if (ef && !conePathSet.has(ef)) continue; }
        if (!ranLuau || !isLuauModeEdge(e, resIdx.byId)) resolveNonLuauRawEdge(e, resIdx, emit, opts);
    }
    if (resIdx.schemaNodes.length) {
        const scopePaths = opts?.coneOnly ? (opts.conePaths ?? opts.contextPaths) : null;
        const targets = scopePaths ? resIdx.schemaNodes.filter((sn) => scopePaths.has(sn.path)) : resIdx.schemaNodes;
        if (targets.length) emitUnambiguousSchemaLinks(nodes, targets, emit);
    }
    return out;
}

// ── Name & Member Disambiguation ─────────────────────────────────────────────

function scopeCandidatesToSamePackage(candidates, file, resIdx) {
    if (!candidates || candidates.length <= 1) return [];
    const pf = fastPosix(file), dir = fileDirPrefix(pf), impSet = resIdx?.importedFilesByFile?.get(file);
    if (impSet) { const h = candidates.filter((c) => impSet.has(c.path)); if (h.length === 1) return h; }
    if (PACKAGE_DIR_SCOPED_EXT.test(pf)) { const h = candidates.filter((c) => fileDirPrefix(c.path) === dir); if (h.length === 1) return h; }
    if (C_EXT.test(pf)) {
        const stem = posix.basename(pf, posix.extname(pf));
        const h = candidates.filter((c) => posix.basename(c.path, posix.extname(c.path)) === stem && C_EXT.test(c.path));
        if (h.length === 1) return h;
    }
    return [];
}

function isSamePackagePrivateAllowed(callerFile, cand, resIdx = null) {
    if (!callerFile || !cand?.path || isNestedInnerFn(cand)) return false;
    const pf = fastPosix(callerFile), cf = fastPosix(cand.path);
    if (PACKAGE_DIR_SCOPED_EXT.test(pf) && fileDirPrefix(pf) === fileDirPrefix(cf)) return true;
    if (C_EXT.test(pf) && C_EXT.test(cf)) {
        return fileDirPrefix(pf) === fileDirPrefix(cf) || Boolean(resIdx?.importedFilesByFile?.get(callerFile)?.has(cand.path));
    }
    return false;
}

function resolveName(name, file, kinds, perFileName, globalName, skipSameFile = false, resIdx = null) {
    if (!skipSameFile) {
        const localRaw = lookupPerFileNodes(perFileName, file, name);
        if (localRaw?.length) {
            const local = preferConcreteDefs(localRaw.filter((n) => kinds.includes(n.kind)));
            if (local.length === 1) return { id: local[0].id, confidence: "extracted" };
        }
    }
    const rawList = globalName?.get(name);
    if (!rawList?.length) return null;
    const callerIsTest = cachedIsTestPath(file, resIdx), impSet = resIdx?.importedFilesByFile?.get(file);
    let single = null, multiple = null;
    for (const n of rawList) {
        if (!kinds.includes(n.kind) || (skipSameFile && n.path === file) || !cachedReachable(file, n.path, resIdx)) continue;
        if (n.path !== file) {
            if ((!callerIsTest && cachedIsTestPath(n.path, resIdx)) || crossesBoundaryOrFixture(file, n.path, resIdx, true) || isNestedInnerFn(n)) continue;
            if (!n.exported && !impSet?.has(n.path) && !isSamePackagePrivateAllowed(file, n, resIdx)) continue;
        }
        if (multiple) multiple.push(n); else if (single) multiple = [single, n]; else single = n;
    }
    if (!multiple) return single ? { id: single.id, confidence: impSet?.has(single.path) ? "extracted" : "inferred" } : null;
    const concrete = preferConcreteDefs(multiple);
    if (concrete.length === 1) return { id: concrete[0].id, confidence: impSet?.has(concrete[0].path) ? "extracted" : "inferred" };
    const nonTest = callerIsTest ? concrete : concrete.filter((n) => !cachedIsTestPath(n.path, resIdx));
    const pool = nonTest.length ? nonTest : concrete;
    if (pool.length === 1) return { id: pool[0].id, confidence: "inferred" };
    const scoped = scopeCandidatesToSamePackage(pool, file, resIdx);
    return scoped.length === 1 ? { id: scoped[0].id, confidence: impSet?.has(scoped[0].path) ? "extracted" : "inferred" } : null;
}

function narrowByArity(candidates, argCount) {
    if (argCount === undefined || candidates.length < 2) return candidates;
    const fits = candidates.filter((c) => {
        if (c.arity === undefined) return true;
        if (typeof c.minArity === "number") return argCount >= c.minArity && (c.variadic || argCount <= c.arity);
        return c.variadic ? argCount >= c.arity - 1 : c.arity === argCount;
    });
    return fits.length ? fits : candidates;
}

function disambiguateMemberCandidates(raw, file, argCount, resIdx, swiftStrict = false) {
    const cands = narrowByArity(preferConcreteDefs(raw), argCount);
    if (cands.length === 1) return { id: cands[0].id, confidence: cands[0].path === file ? "extracted" : "inferred" };
    if (swiftStrict && SWIFT_EXT.test(file)) return "ambiguous";
    const sameFile = cands.find((c) => c.path === file);
    if (sameFile) return { id: sameFile.id, confidence: "extracted" };
    const scoped = scopeCandidatesToSamePackage(cands, file, resIdx);
    return scoped.length === 1 ? { id: scoped[0].id, confidence: "inferred" } : "ambiguous";
}

function isMemberCandidateAllowed(file, cand, resIdx) {
    if (!cachedReachable(file, cand.path, resIdx)) return false;
    if (cand.path === file) return true;
    const callerIsTest = cachedIsTestPath(file, resIdx);
    if (!callerIsTest && cachedIsTestPath(cand.path, resIdx)) return false;
    return !crossesBoundaryOrFixture(file, cand.path, resIdx, true);
}

function pickOwnerOrCompanionMember(type, name, file, ownerMethod, argCount, resIdx) {
    const list = ownerMethod.get(`${type}.${name}`);
    const raw = list?.length ? list.filter((c) => isMemberCandidateAllowed(file, c, resIdx)) : [];
    if (raw.length) return disambiguateMemberCandidates(raw, file, argCount, resIdx, true);
    const companions = resIdx?.companionByOwner?.get(type);
    if (!companions?.length) return null;
    const allowedPaths = new Set((resIdx.globalName.get(type) ?? []).filter((n) => cachedReachable(file, n.path, resIdx)).map((n) => n.path));
    const matches = [];
    for (const comp of companions) {
        if (allowedPaths.size && !allowedPaths.has(comp.path)) continue;
        for (const c of ownerMethod.get(`${comp.name}.${name}`) ?? []) {
            if (c.path === comp.path && isMemberCandidateAllowed(file, c, resIdx)) matches.push(c);
        }
    }
    return matches.length ? disambiguateMemberCandidates(matches, file, argCount, resIdx, false) : null;
}

function resolveTraitMember(type, name, file, ownerMethod, argCount, resIdx) {
    const traits = resIdx.classTraits.get(type);
    if (!traits?.length) return null;
    const matches = [];
    for (const trait of traits) {
        const all = ownerMethod.get(`${trait}.${name}`)?.filter((c) => isMemberCandidateAllowed(file, c, resIdx));
        if (all?.length) matches.push(...narrowByArity(all, argCount));
    }
    if (!matches.length) return null;
    return matches.length === 1 ? { id: matches[0].id, confidence: matches[0].path === file ? "extracted" : "inferred" } : "ambiguous";
}

function resolveTypedMember(recvType, name, file, ownerMethod, argCount, resIdx) {
    const hierarchyParents = resIdx?.typeHierarchy?.parents, classParents = resIdx.classParents;
    const visited = new Set([recvType]);
    let frontier = [recvType];
    for (let depth = 0; depth <= 3 && frontier.length; depth++) {
        for (const type of frontier) {
            const hit = pickOwnerOrCompanionMember(type, name, file, ownerMethod, argCount, resIdx)
                ?? resolveTraitMember(type, name, file, ownerMethod, argCount, resIdx);
            if (hit) return hit;
        }
        const next = [];
        for (const type of frontier) {
            for (const p of hierarchyParents?.get(type) ?? classParents.get(type) ?? []) {
                if (!visited.has(p)) { visited.add(p); next.push(p); }
            }
        }
        frontier = next;
    }
    return null;
}
