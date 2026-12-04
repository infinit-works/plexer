/**
 * Resolve {@link RawEdge} intents into concrete {@link EdgeV1} edges by matching
 * names/specifiers against the whole-repo node index.
 *
 * Confidence is a two-tier provenance model:
 *   - `extracted`: the target is certain — a match within the same file, an
 *     import specifier, or a structural containment.
 *   - `inferred`: a bare function target was resolved by a unique name match
 *     across files, which name-shadowing could in principle fool.
 * Ambiguous cross-file matches (a name defined in several files) are dropped
 * rather than guessed. Member calls are stricter: they require a receiver type
 * and owner-qualified method match because a unique bare method name says
 * nothing about the receiver.
 */
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { GENERIC_MEMBER_NAMES, isCompoundIdentifierName } from "../util/id.js";
import { toPosixPath } from "../util/paths.js";
import { reachable } from "./languages.js";
import { resolveLuauEdges } from "./luau/resolve-edges.js";
import {
    C_EXT,
    isLuauModeEdge,
    preferConcreteDefs,
    PY_EXT,
    resolveExportedSymbolInFile,
    resolveImportTargetForFile,
    resolveRustUse,
    SWIFT_EXT,
} from "./resolve/imports.js";
import {
    buildResolutionIndex,
    cachedIsTestPath,
    cachedReachable,
    detectRawEdgeLanguages,
    lookupPerFileNodes,
} from "./resolve/index.js";
import { emitUnambiguousSchemaLinks } from "./resolve/schema.js";

export { reachable, resolveRustUse };

const MAX_CHA_DISPATCH_TARGETS = 24;
const JVM_CTOR_KINDS = ["class", "struct", "enum", "interface"];
const CPP_CTOR_KINDS = ["class", "struct"];
const SFC_EXT_RE = /\.(?:vue|svelte|astro)$/i;
const CPP_EXT_RE = /\.(?:cc|cpp|cxx|hpp|hh|hxx|h\+\+|c\+\+|cu|cuh)$/i;
const STRICT_NOMINAL_METHOD_EXT = /\.(?:go|java|cs|swift|kt|scala|rs|c|h|cc|cpp|cxx|hpp|hh)$/i;
const PACKAGE_DIR_SCOPED_EXT = /\.(?:go|java|kt|kts|php|cs|swift)$/i;
const PY_CTOR_KINDS = ["class"];
const SWIFT_CTOR_KINDS = ["class", "struct", "enum"];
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
    "settimeout", "cleartimeout", "setinterval", "clearinterval",
    "json", "text", "blob", "arraybuffer",
]);

function fastPosix(p) {
    return p && p.indexOf("\\") !== -1 ? toPosixPath(p) : p;
}

function fileDirPrefix(p) {
    return posix.dirname(fastPosix(p));
}

function extractRawSites(e) {
    const hasLine = Number.isInteger(e.line) && e.line > 0;
    const rawSites = e.sites;
    const hasArr = Array.isArray(rawSites) && rawSites.length > 0;
    if (!hasLine && !hasArr)
        return undefined;
    if (!hasLine && rawSites.length === 1) {
        const s0 = rawSites[0];
        return Number.isInteger(s0) && s0 > 0 ? rawSites : undefined;
    }
    if (hasLine && !hasArr)
        return e.line;
    if (hasLine && rawSites.length === 1 && rawSites[0] === e.line)
        return e.line;
    const out = hasLine ? [e.line] : [];
    for (let i = 0; i < rawSites.length; i++) {
        const ln = rawSites[i];
        if (Number.isInteger(ln) && ln > 0)
            out.push(ln);
    }
    return out.length > 0 ? out : undefined;
}

function normalizeSitesInput(sites) {
    if (sites === undefined || sites === null)
        return undefined;
    if (typeof sites === "number")
        return Number.isInteger(sites) && sites > 0 ? [sites] : undefined;
    if (!Array.isArray(sites) || sites.length === 0)
        return undefined;
    if (sites.length === 1) {
        const s0 = sites[0];
        return Number.isInteger(s0) && s0 > 0 ? [s0] : undefined;
    }
    const uniq = [];
    for (let i = 0; i < sites.length; i++) {
        const ln = sites[i];
        if (Number.isInteger(ln) && ln > 0 && !uniq.includes(ln))
            uniq.push(ln);
    }
    if (uniq.length === 0)
        return undefined;
    if (uniq.length > 1)
        uniq.sort((a, b) => a - b);
    return uniq;
}

function mergeSitesInto(existing, sites) {
    if (sites === undefined || sites === null)
        return;
    const add = typeof sites === "number"
        ? (Number.isInteger(sites) && sites > 0 ? [sites] : null)
        : (Array.isArray(sites) && sites.length > 0 ? sites : null);
    if (!add)
        return;
    if (!existing.sites) {
        const norm = normalizeSitesInput(add);
        if (norm)
            existing.sites = norm;
        return;
    }
    const target = existing.sites;
    let changed = false;
    for (let i = 0; i < add.length; i++) {
        const ln = add[i];
        if (Number.isInteger(ln) && ln > 0 && !target.includes(ln)) {
            target.push(ln);
            changed = true;
        }
    }
    if (changed && target.length > 1)
        target.sort((a, b) => a - b);
}

function mergeEdgeMeta(existing, meta) {
    if (!meta || typeof meta !== "object")
        return;
    if (meta.rawRef !== undefined && existing.rawRef === undefined)
        existing.rawRef = meta.rawRef;
    if (meta.refKind !== undefined && existing.refKind === undefined)
        existing.refKind = meta.refKind;
    if (meta.broken === true) {
        existing.broken = true;
        if (meta.reason !== undefined)
            existing.reason = meta.reason;
    }
    else if (meta.broken === false && existing.broken === undefined) {
        existing.broken = false;
    }
}

function mergeUniqueEdgeEntry(existing, typeOnly, sites, meta = null) {
    if (!typeOnly && existing.typeOnly)
        delete existing.typeOnly;
    if (sites !== undefined)
        mergeSitesInto(existing, sites);
    if (meta)
        mergeEdgeMeta(existing, meta);
}

function createMonomorphicEdge(source, target, relation, confidence, typeOnly, normSites, meta = null) {
    const edge = { source, target, relation, confidence };
    if (typeOnly)
        edge.typeOnly = true;
    if (normSites)
        edge.sites = normSites;
    if (meta)
        mergeEdgeMeta(edge, meta);
    return edge;
}

function promoteEdgeListToTargetMap(list) {
    const byTarget = new Map();
    for (let i = 0; i < list.length; i++) {
        const cur = list[i];
        const prev = byTarget.get(cur.target);
        if (!prev) byTarget.set(cur.target, cur);
        else if (Array.isArray(prev)) prev.push(cur);
        else byTarget.set(cur.target, [prev, cur]);
    }
    return byTarget;
}

function recordUniqueInTargetMap(out, byTarget, source, target, relation, confidence, typeOnly, sites, meta = null) {
    const existing = byTarget.get(target);
    if (!existing) {
        const edge = createMonomorphicEdge(source, target, relation, confidence, typeOnly, sites !== undefined ? normalizeSitesInput(sites) : undefined, meta);
        byTarget.set(target, edge);
        out.push(edge);
        return;
    }
    if (!Array.isArray(existing)) {
        if (existing.relation === relation) {
            mergeUniqueEdgeEntry(existing, typeOnly, sites, meta);
            return;
        }
        const edge = createMonomorphicEdge(source, target, relation, confidence, typeOnly, sites !== undefined ? normalizeSitesInput(sites) : undefined, meta);
        byTarget.set(target, [existing, edge]);
        out.push(edge);
        return;
    }
    for (let i = 0; i < existing.length; i++) {
        if (existing[i].relation === relation) {
            mergeUniqueEdgeEntry(existing[i], typeOnly, sites, meta);
            return;
        }
    }
    const edge = createMonomorphicEdge(source, target, relation, confidence, typeOnly, sites !== undefined ? normalizeSitesInput(sites) : undefined, meta);
    existing.push(edge);
    out.push(edge);
}

function recordUniqueResolvedEdge(out, seen, source, target, relation, confidence, typeOnly = false, sites = undefined, meta = null) {
    const slot = seen.get(source);
    if (!slot) {
        const edge = createMonomorphicEdge(source, target, relation, confidence, typeOnly, sites !== undefined ? normalizeSitesInput(sites) : undefined, meta);
        seen.set(source, edge);
        out.push(edge);
        return;
    }
    if (slot instanceof Map) {
        recordUniqueInTargetMap(out, slot, source, target, relation, confidence, typeOnly, sites, meta);
        return;
    }
    if (!Array.isArray(slot)) {
        if (slot.target === target && slot.relation === relation) {
            mergeUniqueEdgeEntry(slot, typeOnly, sites, meta);
            return;
        }
        const edge = createMonomorphicEdge(source, target, relation, confidence, typeOnly, sites !== undefined ? normalizeSitesInput(sites) : undefined, meta);
        seen.set(source, [slot, edge]);
        out.push(edge);
        return;
    }
    for (let i = 0; i < slot.length; i++) {
        const cur = slot[i];
        if (cur.target === target && cur.relation === relation) {
            mergeUniqueEdgeEntry(cur, typeOnly, sites, meta);
            return;
        }
    }
    const edge = createMonomorphicEdge(source, target, relation, confidence, typeOnly, sites !== undefined ? normalizeSitesInput(sites) : undefined, meta);
    slot.push(edge);
    out.push(edge);
    if (slot.length > 8) seen.set(source, promoteEdgeListToTargetMap(slot));
}

function applyReturnTypeSubstitution(fnNode, ownerType, ownerTypeArgs, resIdx) {
    const rt = fnNode?.returnType;
    if (!rt)
        return { type: null, typeArgs: undefined };
    if (rt === "this" || rt === "self" || rt === "Self" || rt === "static")
        return { type: ownerType, typeArgs: ownerTypeArgs };
    const tParams = (ownerType ? resIdx.typeParamsByName?.get(ownerType) : null) ?? fnNode.typeParams;
    if (tParams && ownerTypeArgs?.length) {
        const idx = tParams.indexOf(rt);
        if (idx >= 0 && idx < ownerTypeArgs.length)
            return { type: ownerTypeArgs[idx], typeArgs: undefined };
    }
    let nextArgs = fnNode.returnTypeArgs;
    if (nextArgs && tParams && ownerTypeArgs?.length) {
        nextArgs = nextArgs.map((arg) => {
            const idx = tParams.indexOf(arg);
            return idx >= 0 && idx < ownerTypeArgs.length ? ownerTypeArgs[idx] : arg;
        });
    }
    return { type: rt, typeArgs: nextArgs };
}

function findUniqueGoPkgFactory(file, factoryName, resIdx) {
    const pkgDir = posix.dirname(fastPosix(file));
    const pkgFiles = (resIdx.goFilesByDir.get(pkgDir) ?? [file]).filter((f) => !f.endsWith("_test.go"));
    const matches = [];
    for (const pf of pkgFiles)
        matches.push(...(lookupPerFileNodes(resIdx.perFileName, pf, factoryName) ?? []).filter((n) => n.returnType));
    return matches.length === 1 ? matches[0] : null;
}

function findOwnedFactoryNode(e, resIdx) {
    const cands = (resIdx.ownerMethod.get(`${e.factoryOwner}.${e.factoryName}`) ?? [])
        .filter((c) => cachedReachable(e.file, c.path, resIdx) && c.returnType);
    if (cands.length === 1)
        return cands[0];
    if (cands.length <= 1)
        return null;
    const sameFile = cands.find((c) => c.path === e.file);
    if (sameFile)
        return sameFile;
    const scoped = scopeCandidatesToSamePackage(cands, e.file, resIdx);
    return scoped.length === 1 ? scoped[0] : null;
}

function resolveFactoryNode(e, resIdx, opts) {
    if (!e.factoryName)
        return null;
    const kinds = ["function", "method", "class"];
    if (e.factorySpecifier) {
        const targetFile = resolveImportTargetForFile(e.factorySpecifier, e.file, resIdx, opts);
        if (e.file.endsWith(".go") && resIdx.byId.has(targetFile)) {
            const goHit = findUniqueGoPkgFactory(targetFile, e.factoryName, resIdx);
            if (goHit)
                return goHit;
        }
        const found = resolveExportedSymbolInFile(targetFile, e.factoryName, kinds, resIdx, opts, new Set(), Boolean(e.factoryIsDefault));
        return found?.node ?? null;
    }
    if (e.factoryOwner) {
        const owned = findOwnedFactoryNode(e, resIdx);
        if (owned)
            return owned;
    }
    if (e.file.endsWith(".go") && resIdx.goFilesByDir.size > 0) {
        const goHit = findUniqueGoPkgFactory(e.file, e.factoryName, resIdx);
        if (goHit)
            return goHit;
    }
    const hit = resolveName(e.factoryName, e.file, kinds, resIdx.perFileName, resIdx.globalName, false, resIdx);
    return hit ? (resIdx.byId.get(hit.id) ?? null) : null;
}

function resolveDefaultImportRecvType(specifier, file, resIdx, opts) {
    const targetFile = resolveImportTargetForFile(specifier, file, resIdx, opts);
    const defCls = resolveExportedSymbolInFile(targetFile, "default", ["class", "interface", "struct"], resIdx, opts, new Set(), true);
    return defCls?.node?.name ?? null;
}

function initArrayRecvChain(rc, e, resIdx, opts) {
    if (rc.length === 0)
        return null;
    const first = rc[0];
    if (first.recvType || first.recvSpecifier) {
        const curType = first.recvIsDefault && first.recvSpecifier
            ? (resolveDefaultImportRecvType(first.recvSpecifier, e.file, resIdx, opts) ?? first.recvType)
            : first.recvType;
        const curTypeArgs = first.typeArgs ?? first.recvTypeArgs ?? e.recvTypeArgs;
        const tail = rc.slice(1).map((s) => s.name).filter(Boolean);
        return { curType, curTypeArgs, steps: first.name ? [first.name, ...tail] : tail };
    }
    if (!first.name)
        return null;
    const fNode = resolveFactoryNode({
        file: e.file,
        factoryName: first.name,
        factorySpecifier: first.specifier,
        factoryOwner: first.owner,
        factoryIsDefault: first.isDefault,
    }, resIdx, opts);
    return {
        curType: fNode?.returnType ?? null,
        curTypeArgs: fNode?.returnTypeArgs,
        steps: rc.slice(1).map((s) => s.name).filter(Boolean),
    };
}

function initObjectRecvChain(rc, e, resIdx, opts) {
    let curType = null;
    let curTypeArgs = e.recvTypeArgs;
    if (rc.factoryName) {
        const fNode = resolveFactoryNode({
            file: e.file,
            factoryName: rc.factoryName,
            factorySpecifier: rc.factorySpecifier,
            factoryOwner: rc.factoryOwner,
            factoryIsDefault: rc.factoryIsDefault,
        }, resIdx, opts);
        if (fNode) {
            const sub = applyReturnTypeSubstitution(fNode, rc.factoryOwner ?? fNode.owner ?? null, rc.typeArgs, resIdx);
            curType = sub.type;
            curTypeArgs = sub.typeArgs;
        }
    }
    else {
        curType = rc.recvIsDefault && rc.recvSpecifier
            ? (resolveDefaultImportRecvType(rc.recvSpecifier, e.file, resIdx, opts) ?? rc.recvType)
            : (rc.recvType ?? null);
        curTypeArgs = rc.typeArgs ?? curTypeArgs;
    }
    return { curType, curTypeArgs, steps: Array.isArray(rc.chain) ? rc.chain : [] };
}

function resolveRecvChain(e, resIdx, opts) {
    const rc = e.recvChain;
    if (!rc)
        return null;
    const init = Array.isArray(rc) ? initArrayRecvChain(rc, e, resIdx, opts) : initObjectRecvChain(rc, e, resIdx, opts);
    if (!init?.curType || !init.steps)
        return null;
    let { curType, curTypeArgs } = init;
    for (let i = 0; i < init.steps.length; i++) {
        const mName = init.steps[i];
        if (!curType || !mName)
            return null;
        const hit = resolveTypedMember(curType, mName, e.file, resIdx.ownerMethod, resIdx.classParents, resIdx.classTraits, undefined, resIdx.typeHierarchy?.parents, resIdx);
        if (!hit || hit === "ambiguous")
            return null;
        const sub = applyReturnTypeSubstitution(resIdx.byId.get(hit.id), curType, curTypeArgs, resIdx);
        curType = sub.type;
        curTypeArgs = sub.typeArgs;
    }
    return curType ? { type: curType, typeArgs: curTypeArgs } : null;
}

function resolveEffectiveRecvType(e, resIdx, opts) {
    if (e.recvChain) {
        const chained = resolveRecvChain(e, resIdx, opts);
        if (chained?.type)
            return chained.type;
    }
    let effectiveRecvType = e.recvType;
    if (e.recvIsDefault && e.recvSpecifier) {
        const defName = resolveDefaultImportRecvType(e.recvSpecifier, e.file, resIdx, opts);
        if (defName)
            effectiveRecvType = defName;
    }
    const fNode = resolveFactoryNode(e, resIdx, opts);
    if (fNode?.returnType)
        effectiveRecvType = fNode.returnType;
    return effectiveRecvType;
}

function resolveMemberReferenceEdge(e, resIdx, emitResolvedEdge, opts, rawSites) {
    const { ownerField, ownerMethod, classParents, classTraits } = resIdx;
    const effectiveRecvType = resolveEffectiveRecvType(e, resIdx, opts);
    if (effectiveRecvType) {
        const hit =
            resolveTypedMember(effectiveRecvType, e.name, e.file, ownerField, classParents, classTraits, undefined, resIdx.typeHierarchy?.parents, resIdx) ??
            resolveTypedMember(effectiveRecvType, e.name, e.file, ownerMethod, classParents, classTraits, undefined, resIdx.typeHierarchy?.parents, resIdx);
        if (hit && hit !== "ambiguous" && hit.id !== e.source)
            emitResolvedEdge(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
        return;
    }
    if (e.specifier) {
        let targetFile = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
        if (!resIdx.byId.has(targetFile) && e.fallbackSpecifier)
            targetFile = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
        if (!resIdx.byId.has(targetFile))
            return;
        if (e.subModule) {
            const subReexport = (resIdx.reexportsByFile?.get(targetFile) ?? []).find((r) => r.exportedName === e.subModule);
            const nextFile = subReexport
                ? resolveImportTargetForFile(subReexport.specifier, targetFile, resIdx, opts)
                : resolveImportTargetForFile(`./${e.subModule}`, targetFile, resIdx, opts);
            if (resIdx.byId.has(nextFile))
                targetFile = nextFile;
        }
        const found = resolveExportedSymbolInFile(targetFile, e.name, ["field", "function", "method", "class"], resIdx, opts);
        if (found && found.node.id !== e.source)
            emitResolvedEdge(e.source, found.node.id, "references", "extracted", Boolean(e.typeOnly || found.typeOnly), rawSites);
    }
}

function resolveImportedReferenceEdge(e, resIdx, emitResolvedEdge, opts, rawSites) {
    const { byId } = resIdx;
    let targetFile = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
    if (!byId.has(targetFile) && e.fallbackSpecifier)
        targetFile = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
    if (!byId.has(targetFile))
        return;
    let found = resolveExportedSymbolInFile(targetFile, e.name, null, resIdx, opts, new Set(), Boolean(e.isDefault));
    if (!found && e.fallbackSpecifier) {
        const fbFile = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
        if (fbFile !== targetFile && byId.has(fbFile))
            found = resolveExportedSymbolInFile(fbFile, e.name, null, resIdx, opts, new Set(), Boolean(e.isDefault));
    }
    if (found) {
        if (found.node.kind !== "file" || SFC_EXT_RE.test(found.node.id)) {
            emitResolvedEdge(e.source, found.node.id, "references", "extracted", Boolean(e.typeOnly || found.typeOnly), rawSites);
        }
        return;
    }
    if (e.isDefault && SFC_EXT_RE.test(targetFile)) {
        const sfcFile = byId.get(targetFile);
        if (sfcFile)
            emitResolvedEdge(e.source, sfcFile.id, "references", "extracted", Boolean(e.typeOnly), rawSites);
    }
}

function resolveAstAnnotationRefEdge(e, resIdx, emitResolvedEdge, rawSites) {
    const { byId, perFileName, globalName } = resIdx;
    if (e.file.endsWith(".java")) {
        if (JDK_BUILTIN_ANNOTATIONS.has(e.name))
            return;
        const hit = resolveName(e.name, e.file, ["interface"], perFileName, globalName, false, resIdx);
        const anno = hit ? byId.get(hit.id) : undefined;
        if (hit && hit.id !== e.source && anno?.signature?.includes("@interface"))
            emitResolvedEdge(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
        else
            emitResolvedEdge(e.source, e.name, "references", "inferred", Boolean(e.typeOnly), rawSites);
        return;
    }
    const kinds = e.file.endsWith(".php") ? ["class", "interface", "trait", "enum"] : ["interface", "class"];
    const hit = resolveName(e.name, e.file, kinds, perFileName, globalName, false, resIdx);
    if (hit && hit.id !== e.source)
        emitResolvedEdge(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
}

function resolveAstOrGenericReferenceEdge(e, resIdx, emitResolvedEdge, rawSites) {
    const { byId, perFileName, globalName } = resIdx;
    const srcOrigin = byId.get(e.source)?.origin;
    if (srcOrigin === "ast" && (e.file.endsWith(".php") || e.file.endsWith(".java") || e.isAnnotation || e.file.endsWith(".kt") || e.file.endsWith(".kts"))) {
        resolveAstAnnotationRefEdge(e, resIdx, emitResolvedEdge, rawSites);
        return;
    }
    if (e.isAnnotation) {
        const hit = resolveName(e.name, e.file, ["interface", "class"], perFileName, globalName, false, resIdx);
        if (hit && hit.id !== e.source)
            emitResolvedEdge(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
        return;
    }
    if (srcOrigin === "generic") {
        const refKinds = e.kinds ?? ["class", "interface", "struct", "enum", "type", "module", "function"];
        const hit = resolveName(e.name, e.file, refKinds, perFileName, globalName, false, resIdx)
            ?? (e.altName ? resolveName(e.altName, e.file, refKinds, perFileName, globalName, false, resIdx) : null);
        if (hit && hit.id !== e.source)
            emitResolvedEdge(e.source, hit.id, "references", hit.confidence, Boolean(e.typeOnly), rawSites);
    }
}

function resolveReferenceEdge(e, resIdx, emitResolvedEdge, opts, rawSites) {
    if (e.viaMember) {
        resolveMemberReferenceEdge(e, resIdx, emitResolvedEdge, opts, rawSites);
        return;
    }
    if (e.sameFileOnly) {
        const refKinds = e.kinds ?? ["function", "method", "class", "struct", "interface", "enum", "type", "variable", "constant"];
        const local = preferConcreteDefs((lookupPerFileNodes(resIdx.perFileName, e.file, e.name) ?? []).filter((n) => refKinds.includes(n.kind) && n.id !== e.source));
        if (local.length === 1)
            emitResolvedEdge(e.source, local[0].id, "references", "extracted", Boolean(e.typeOnly), rawSites);
        return;
    }
    if (e.specifier) {
        resolveImportedReferenceEdge(e, resIdx, emitResolvedEdge, opts, rawSites);
        return;
    }
    resolveAstOrGenericReferenceEdge(e, resIdx, emitResolvedEdge, rawSites);
}

function resolveImportedMemberCall(e, resIdx, emitResolvedEdge, opts, rawSites) {
    const { byId, perFileName, goFilesByDir } = resIdx;
    let targetFile = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
    if (!byId.has(targetFile) && e.fallbackSpecifier)
        targetFile = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
    if (!byId.has(targetFile))
        return false;
    if (e.file.endsWith(".go")) {
        const pkgDir = posix.dirname(fastPosix(targetFile));
        const pkgFiles = (goFilesByDir.get(pkgDir) ?? [targetFile]).filter((f) => !f.endsWith("_test.go"));
        const matches = [];
        for (const pf of pkgFiles) {
            const inFile = (lookupPerFileNodes(perFileName, pf, e.name) ?? []).filter((n) => n.kind === "function" || n.kind === "struct" || n.kind === "interface" || n.kind === "type");
            matches.push(...inFile);
        }
        if (matches.length === 1) {
            emitResolvedEdge(e.source, matches[0].id, "calls", "extracted", Boolean(e.typeOnly), rawSites);
            return true;
        }
        return matches.length > 1;
    }
    let searchFile = targetFile;
    if (e.subModule) {
        const subReexport = (resIdx.reexportsByFile?.get(targetFile) ?? []).find((r) => r.exportedName === e.subModule);
        const nextFile = subReexport
            ? resolveImportTargetForFile(subReexport.specifier, targetFile, resIdx, opts)
            : resolveImportTargetForFile(`./${e.subModule}`, targetFile, resIdx, opts);
        if (byId.has(nextFile))
            searchFile = nextFile;
    }
    const found = resolveExportedSymbolInFile(searchFile, e.name, e.kinds ?? ["function", "method", "class"], resIdx, opts);
    if (found) {
        emitResolvedEdge(e.source, found.node.id, "calls", "extracted", Boolean(e.typeOnly || found.typeOnly), rawSites);
        return true;
    }
    return false;
}

function collectReachableUntypedCands(e, resIdx) {
    const raw = resIdx.callableByName?.get(e.name);
    if (!raw || raw.length === 0)
        return [];
    const strictMethodsOnly = STRICT_NOMINAL_METHOD_EXT.test(e.file);
    const callerIsTest = cachedIsTestPath(e.file, resIdx);
    const reachable = [];
    for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (c.id === e.source || !cachedReachable(e.file, c.path, resIdx))
            continue;
        if (!callerIsTest && cachedIsTestPath(c.path, resIdx))
            continue;
        if (strictMethodsOnly && c.kind !== "method")
            continue;
        if (c.path === e.file && c.kind === "function" && !c.owner)
            continue;
        reachable.push(c);
    }
    return reachable;
}

function resolveUniqueUntypedMember(e, resIdx) {
    if (!e.name || e.name.length < 4 || GENERIC_MEMBER_NAMES.has(e.name.toLowerCase()))
        return null;
    const reachableCands = collectReachableUntypedCands(e, resIdx);
    if (reachableCands.length === 0)
        return null;
    const impSet = resIdx.importedFilesByFile?.get(e.file);
    let sameGoPkgSet = null;
    if (e.file.endsWith(".go") && resIdx.goFilesByDir.size > 0) {
        const pkgFiles = resIdx.goFilesByDir.get(posix.dirname(fastPosix(e.file)));
        if (pkgFiles)
            sameGoPkgSet = new Set(pkgFiles.filter((f) => !f.endsWith("_test.go")));
    }
    const closureCands = narrowByArity(
        reachableCands.filter((c) => c.path === e.file || impSet?.has(c.path) || sameGoPkgSet?.has(c.path)),
        e.argCount,
    );
    if (closureCands.length === 1)
        return { id: closureCands[0].id, confidence: "inferred" };
    if (closureCands.length > 1)
        return null;
    if (!isCompoundIdentifierName(e.name) || ALL_GENERIC_MEMBER_NAMES.has(e.name.toLowerCase()))
        return null;
    const repoCands = narrowByArity(
        reachableCands.filter((c) => c.kind === "method" || Boolean(c.owner) || Boolean(c.exported)),
        e.argCount,
    );
    return repoCands.length === 1 ? { id: repoCands[0].id, confidence: "inferred" } : null;
}

function appendSubtypeTargetsForType(sub, methodName, file, resIdx, argCount, excludeId, seenIds, rawTargets) {
    const rawCands = resIdx.ownerMethod.get(`${sub}.${methodName}`);
    if (!rawCands || rawCands.length === 0)
        return;
    const cands = preferConcreteDefs(rawCands.filter((c) => c.id !== excludeId && cachedReachable(file, c.path, resIdx)));
    if (cands.length === 0)
        return;
    for (const c of narrowByArity(cands, argCount)) {
        if (!seenIds.has(c.id)) {
            seenIds.add(c.id);
            rawTargets.push(c);
        }
    }
}

function collectSubtypeMethodTargets(baseType, methodName, file, resIdx, argCount, excludeId = null) {
    const childrenMap = resIdx.typeHierarchy?.children;
    if (!childrenMap || !childrenMap.has(baseType))
        return [];
    const visited = new Set([baseType]);
    const queue = [baseType];
    const rawTargets = [];
    const seenIds = new Set();
    for (let head = 0; head < queue.length && visited.size <= 64; head++) {
        for (const sub of childrenMap.get(queue[head]) ?? []) {
            if (visited.has(sub))
                continue;
            visited.add(sub);
            queue.push(sub);
            appendSubtypeTargetsForType(sub, methodName, file, resIdx, argCount, excludeId, seenIds, rawTargets);
        }
    }
    if (rawTargets.length === 0)
        return [];
    const nonTest = cachedIsTestPath(file, resIdx) ? rawTargets : rawTargets.filter((c) => !cachedIsTestPath(c.path, resIdx));
    const finalTargets = nonTest.length > 0 ? nonTest : rawTargets;
    return finalTargets.slice(0, MAX_CHA_DISPATCH_TARGETS);
}

function resolveViaMemberCall(e, resIdx, emitResolvedEdge, opts, rawSites) {
    const { ownerMethod, classParents, classTraits } = resIdx;
    const effectiveRecvType = resolveEffectiveRecvType(e, resIdx, opts);
    if (!effectiveRecvType) {
        if (e.specifier && resolveImportedMemberCall(e, resIdx, emitResolvedEdge, opts, rawSites))
            return true;
        const inferred = resolveUniqueUntypedMember(e, resIdx);
        if (inferred)
            emitResolvedEdge(e.source, inferred.id, "calls", inferred.confidence, Boolean(e.typeOnly), rawSites);
        return true;
    }
    if (e.isCtor && e.file.endsWith(".rb")) {
        const clsHit = resolveName(effectiveRecvType, e.file, ["class"], resIdx.perFileName, resIdx.globalName, false, resIdx);
        if (clsHit) {
            emitResolvedEdge(e.source, clsHit.id, "calls", clsHit.confidence, Boolean(e.typeOnly), rawSites);
            return true;
        }
    }
    const hit = resolveTypedMember(effectiveRecvType, e.name, e.file, ownerMethod, classParents, classTraits, e.argCount, resIdx.typeHierarchy?.parents, resIdx);
    if (hit && hit !== "ambiguous")
        emitResolvedEdge(e.source, hit.id, "calls", hit.confidence, Boolean(e.typeOnly), rawSites);
    if (!e.isSuper) {
        const subtypeTargets = collectSubtypeMethodTargets(
            effectiveRecvType,
            e.name,
            e.file,
            resIdx,
            e.argCount,
            hit && hit !== "ambiguous" ? hit.id : null,
        );
        for (const subTarget of subtypeTargets)
            emitResolvedEdge(e.source, subTarget.id, "calls", "interface_dispatch", Boolean(e.typeOnly), rawSites);
        return Boolean(hit || subtypeTargets.length > 0 || !e.implicitSelf);
    }
    return Boolean(hit || !e.implicitSelf);
}

function resolveAliasCallEdge(e, resIdx, emitResolvedEdge, opts, rawSites) {
    if (!e.viaAlias || !e.file)
        return false;
    const aliasTarget = resolveImportTargetForFile(e.viaAlias, e.file, resIdx, opts);
    if (!resIdx.byId.has(aliasTarget))
        return false;
    const aliasFound = resolveExportedSymbolInFile(aliasTarget, e.name, e.kinds ?? ["function", "method", "class", "module"], resIdx, opts);
    if (!aliasFound)
        return false;
    emitResolvedEdge(e.source, aliasFound.node.id, "calls", "extracted", Boolean(e.typeOnly || aliasFound.typeOnly), rawSites);
    return true;
}

function resolveImportedNonMemberCall(e, callKinds, isKt, resIdx, emitResolvedEdge, opts, rawSites) {
    const { byId } = resIdx;
    let targetFile = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
    if (!byId.has(targetFile) && e.fallbackSpecifier)
        targetFile = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
    if (!byId.has(targetFile))
        return e.file.endsWith(".php") || PY_EXT.test(e.file);
    let found = resolveExportedSymbolInFile(targetFile, e.name, callKinds, resIdx, opts, new Set(), Boolean(e.isDefault));
    if (!found && e.fallbackSpecifier) {
        const fbFile = resolveImportTargetForFile(e.fallbackSpecifier, e.file, resIdx, opts);
        if (byId.has(fbFile))
            found = resolveExportedSymbolInFile(fbFile, e.name, callKinds, resIdx, opts, new Set(), Boolean(e.isDefault));
    }
    if (!found && PY_EXT.test(e.file))
        found = resolveExportedSymbolInFile(targetFile, e.name, PY_CTOR_KINDS, resIdx, opts);
    if (!found && isKt)
        found = resolveExportedSymbolInFile(targetFile, e.name, JVM_CTOR_KINDS, resIdx, opts);
    if (found)
        emitResolvedEdge(e.source, found.node.id, "calls", "extracted", Boolean(e.typeOnly || found.typeOnly), rawSites);
    return false;
}

function resolveCtorFallbackCall(e, callKinds, isKt, resIdx) {
    const skipSameFile = !e.viaMember && Boolean(e.specifier);
    const globalPool = e.sameFileOnly ? null : resIdx.globalName;
    const { perFileName } = resIdx;
    const hit = resolveName(e.name, e.file, callKinds, perFileName, globalPool, skipSameFile, resIdx);
    if (hit)
        return hit;
    if (PY_EXT.test(e.file))
        return resolveName(e.name, e.file, PY_CTOR_KINDS, perFileName, globalPool, skipSameFile, resIdx);
    if (SWIFT_EXT.test(e.file))
        return resolveName(e.name, e.file, SWIFT_CTOR_KINDS, perFileName, globalPool, skipSameFile, resIdx);
    if (isKt)
        return resolveName(e.name, e.file, JVM_CTOR_KINDS, perFileName, globalPool, skipSameFile, resIdx);
    if (CPP_EXT_RE.test(e.file) && /^[A-Z]/.test(e.name))
        return resolveName(e.name, e.file, CPP_CTOR_KINDS, perFileName, globalPool, skipSameFile, resIdx);
    return null;
}

function resolveCallEdge(e, resIdx, emitResolvedEdge, opts, rawSites) {
    if (resolveAliasCallEdge(e, resIdx, emitResolvedEdge, opts, rawSites))
        return;
    if (e.qualifier && !e.viaMember) {
        const qHit = resolveTypedMember(e.qualifier, e.name, e.file, resIdx.ownerMethod, resIdx.classParents, resIdx.classTraits, e.argCount, resIdx.typeHierarchy?.parents, resIdx);
        if (qHit && qHit !== "ambiguous") {
            emitResolvedEdge(e.source, qHit.id, "calls", qHit.confidence, Boolean(e.typeOnly), rawSites);
            return;
        }
    }
    if (e.viaMember && resolveViaMemberCall(e, resIdx, emitResolvedEdge, opts, rawSites))
        return;
    const srcOrigin = resIdx.byId.get(e.source)?.origin;
    const isKt = e.file.endsWith(".kt") || e.file.endsWith(".kts");
    const callKinds = e.kinds ??
        (srcOrigin === "generic" ? ["function", "method"] : e.file.endsWith(".java") ? JVM_CTOR_KINDS : ["function"]);
    if (!e.viaMember && e.specifier && !resolveImportedNonMemberCall(e, callKinds, isKt, resIdx, emitResolvedEdge, opts, rawSites))
        return;
    const hit = resolveCtorFallbackCall(e, callKinds, isKt, resIdx);
    if (hit)
        emitResolvedEdge(e.source, hit.id, "calls", hit.confidence, Boolean(e.typeOnly), rawSites);
}

function resolveHeritageRawEdge(e, resIdx, emitResolvedEdge, opts, rawSites) {
    const kinds = e.relation === "implements" ? ["interface", "trait", "class", "module"] : ["class", "interface", "struct"];
    let hit = null;
    if (e.specifier) {
        const targetFile = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts);
        if (resIdx.byId.has(targetFile)) {
            const exp = resolveExportedSymbolInFile(targetFile, e.name, kinds, resIdx, opts);
            if (exp?.node)
                hit = { id: exp.node.id, confidence: "extracted" };
        }
    }
    if (!hit)
        hit = resolveName(e.name, e.file, kinds, resIdx.perFileName, resIdx.globalName, false, resIdx);
    let sourceId = e.source;
    if (e.ownerName) {
        const ownerHit = resolveName(e.ownerName, e.file, ["struct", "class", "enum", "type"], resIdx.perFileName, resIdx.globalName, false, resIdx);
        if (ownerHit)
            sourceId = ownerHit.id;
    }
    emitResolvedEdge(sourceId, hit?.id ?? e.name, e.relation, hit?.confidence ?? "inferred", Boolean(e.typeOnly), rawSites);
}

function buildAssetPathCandidates(clean, file) {
    if (clean.startsWith("/")) {
        const stripped = posix.normalize(clean.replace(/^\/+/, "")).replace(/^\.\//, "");
        if (!stripped || stripped === "." || stripped.startsWith(".."))
            return [];
        return [stripped, `public/${stripped}`, `static/${stripped}`, `src/${stripped}`];
    }
    const baseDir = posix.dirname(fastPosix(file));
    const joined = baseDir === "." ? clean : `${baseDir}/${clean}`;
    const normalized = posix.normalize(joined).replace(/^\.\//, "");
    if (!normalized || normalized === "." || normalized.startsWith(".."))
        return [];
    return [normalized];
}

function tryEmitPreferredCodeImportAsset(e, clean, resIdx, emitResolvedEdge, opts, rawSites) {
    const directTarget = resolveImportTargetForFile(clean, e.file, resIdx, opts);
    if (resIdx.byId.has(directTarget)) {
        emitResolvedEdge(e.source, directTarget, "imports", "extracted", false, rawSites);
        return true;
    }
    if (!clean.startsWith("/"))
        return false;
    const stripped = clean.replace(/^\/+/, "");
    for (const cand of [stripped, `src/${stripped}`]) {
        if (resIdx.byId.has(cand)) {
            emitResolvedEdge(e.source, cand, "imports", "extracted", false, rawSites);
            return true;
        }
    }
    return false;
}

function findMatchingAssetCandidate(candidates, opts) {
    for (const cand of candidates) {
        if (opts.repoFileSet?.has(cand) || (opts.root && existsSync(join(opts.root, cand))))
            return cand;
    }
    return null;
}

function resolveAssetLinkRawEdge(e, resIdx, emitResolvedEdge, opts, rawSites) {
    const clean = String(e.specifier ?? "").split(/[?#]/)[0].trim().replace(/\\/g, "/");
    if (!clean)
        return;
    const rawRef = e.rawRef ?? e.specifier;
    const refKind = e.refKind ?? "asset";
    if (e.preferCodeImport && tryEmitPreferredCodeImportAsset(e, clean, resIdx, emitResolvedEdge, opts, rawSites))
        return;
    const candidates = buildAssetPathCandidates(clean, e.file);
    if (candidates.length === 0)
        return;
    const graphHit = candidates.find((cand) => resIdx.byId.has(cand));
    if (graphHit) {
        if (e.preferCodeImport)
            emitResolvedEdge(e.source, graphHit, "imports", "extracted", false, rawSites);
        else
            emitResolvedEdge(e.source, graphHit, "asset_link", "extracted", false, rawSites, { rawRef, refKind, broken: false });
        return;
    }
    if (opts?.root) {
        const diskHit = findMatchingAssetCandidate(candidates, opts);
        if (diskHit) {
            emitResolvedEdge(e.source, diskHit, "asset_link", "extracted", false, rawSites, { rawRef, refKind, broken: false });
            return;
        }
        if (!e.optionalAsset)
            emitResolvedEdge(e.source, candidates[0], "asset_link", "extracted", false, rawSites, { rawRef, refKind, broken: true, reason: "missing_target" });
        return;
    }
    if (!e.optionalAsset)
        emitResolvedEdge(e.source, candidates[0], "asset_link", "extracted", false, rawSites, { rawRef, refKind, broken: false });
}

const NON_CODE_MANIFEST_IMPORT_EXT_RE = /\.(?:json|jsonc|toml|ya?ml)$/i;
const NON_CODE_DOC_IMPORT_EXT_RE = /\.(?:md|mdx)$/i;
const NON_CODE_ASSET_IMPORT_EXT_RE = /\.(?:css|scss|sass|less|styl|pcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|wasm|pdf|html?|txt)$/i;

function classifyNonCodeImportRelation(clean) {
    if (NON_CODE_MANIFEST_IMPORT_EXT_RE.test(clean)) return "manifest_link";
    if (NON_CODE_DOC_IMPORT_EXT_RE.test(clean)) return "doc_link";
    if (NON_CODE_ASSET_IMPORT_EXT_RE.test(clean)) return "asset_link";
    return null;
}

function tryRouteNonCodeImportEdge(e, opts, emitResolvedEdge, rawSites) {
    if (e.relation !== "imports" || typeof e.specifier !== "string")
        return false;
    const clean = e.specifier.split(/[?#]/)[0].trim().replace(/\\/g, "/");
    if (!clean || (!clean.startsWith("./") && !clean.startsWith("../") && !clean.startsWith("/")))
        return false;
    const rel = classifyNonCodeImportRelation(clean);
    if (!rel)
        return false;
    const hit = findMatchingAssetCandidate(buildAssetPathCandidates(clean, e.file), opts ?? {});
    if (!hit)
        return false;
    emitResolvedEdge(e.source, hit, rel, "extracted", Boolean(e.typeOnly), rawSites, {
        rawRef: e.specifier,
        refKind: "code_import",
        broken: false,
    });
    return true;
}

function resolveNonLuauRawEdge(e, resIdx, emitResolvedEdge, opts) {
    const rawSites = extractRawSites(e);
    if (e.relation === "contains" && e.targetId) {
        emitResolvedEdge(e.source, e.targetId, "contains", "extracted", false, rawSites);
        return;
    }
    if (e.relation === "asset_link" && e.specifier) {
        resolveAssetLinkRawEdge(e, resIdx, emitResolvedEdge, opts, rawSites);
        return;
    }
    if ((e.relation === "imports" || e.relation === "reexports") && e.specifier) {
        const target = resolveImportTargetForFile(e.specifier, e.file, resIdx, opts, e.isRustMod, e.isRustInclude);
        if (e.relation === "imports" && !resIdx.byId.has(target)) {
            if (tryRouteNonCodeImportEdge(e, opts, emitResolvedEdge, rawSites))
                return;
            if (e.optionalSubmodule)
                return;
        }
        emitResolvedEdge(e.source, target, e.relation, "extracted", Boolean(e.typeOnly), rawSites);
        return;
    }
    if (e.relation === "extends" || e.relation === "implements") {
        resolveHeritageRawEdge(e, resIdx, emitResolvedEdge, opts, rawSites);
        return;
    }
    if (e.relation === "references" && e.name) {
        resolveReferenceEdge(e, resIdx, emitResolvedEdge, opts, rawSites);
        return;
    }
    if (e.relation === "calls")
        resolveCallEdge(e, resIdx, emitResolvedEdge, opts, rawSites);
}

export function resolveEdges(nodes, rawEdges, opts = {}) {
    const edgeLangs = detectRawEdgeLanguages(rawEdges);
    const resIdx = buildResolutionIndex(nodes, rawEdges, opts, edgeLangs);
    const out = [];
    const seen = new Map();
    const emitResolvedEdge = (source, target, relation, confidence, typeOnly = false, sites = undefined, meta = null) =>
        recordUniqueResolvedEdge(out, seen, source, target, relation, confidence, typeOnly, sites, meta);
    const hasLua = edgeLangs.hasLua || resIdx.hasLuaNode;
    if (!opts?.skipLuau && hasLua) {
        resolveLuauEdges(nodes, rawEdges, emitResolvedEdge, opts);
    }
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        if (!hasLua || !isLuauModeEdge(e, resIdx.byId))
            resolveNonLuauRawEdge(e, resIdx, emitResolvedEdge, opts);
    }
    if (resIdx.schemaNodes.length > 0) {
        const scopePaths = opts?.coneOnly ? (opts.conePaths ?? opts.contextPaths) : null;
        const targetSchemaNodes = scopePaths
            ? resIdx.schemaNodes.filter((sn) => scopePaths.has(sn.path))
            : resIdx.schemaNodes;
        if (targetSchemaNodes.length > 0) {
            emitUnambiguousSchemaLinks(nodes, targetSchemaNodes, emitResolvedEdge);
        }
    }
    return out;
}

function scopeCandidatesToSamePackage(candidates, file, resIdx) {
    if (!candidates || candidates.length <= 1)
        return [];
    const pf = fastPosix(file);
    const dir = fileDirPrefix(pf);
    const impSet = resIdx?.importedFilesByFile?.get(file);
    if (impSet) {
        const impHits = candidates.filter((c) => impSet.has(c.path));
        if (impHits.length === 1)
            return impHits;
    }
    if (PACKAGE_DIR_SCOPED_EXT.test(pf)) {
        const sameDir = candidates.filter((c) => fileDirPrefix(c.path) === dir);
        if (sameDir.length === 1)
            return sameDir;
    }
    if (C_EXT.test(pf)) {
        const stem = posix.basename(pf, posix.extname(pf));
        const paired = candidates.filter((c) => posix.basename(c.path, posix.extname(c.path)) === stem && C_EXT.test(c.path));
        if (paired.length === 1)
            return paired;
    }
    return [];
}

function filterByKinds(list, kinds, extraFilter = null) {
    if (!list || list.length === 0)
        return [];
    if (list.length === 1) {
        const n = list[0];
        if (kinds.includes(n.kind) && (!extraFilter || extraFilter(n)))
            return list;
        return [];
    }
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (kinds.includes(n.kind) && (!extraFilter || extraFilter(n)))
            out.push(n);
    }
    return out;
}

function pickDisambiguatedGlobalMatch(global, file, resIdx) {
    if (global.length === 1) {
        const c = global[0];
        const confidence = resIdx?.importedFilesByFile?.get(file)?.has(c.path) ? "extracted" : "inferred";
        return { id: c.id, confidence };
    }
    if (global.length <= 1)
        return null;
    const callerIsTest = cachedIsTestPath(file, resIdx);
    const nonTest = callerIsTest ? global : global.filter((n) => !cachedIsTestPath(n.path, resIdx));
    const pool = nonTest.length >= 1 ? nonTest : global;
    if (pool.length === 1)
        return { id: pool[0].id, confidence: "inferred" };
    const scoped = scopeCandidatesToSamePackage(pool, file, resIdx);
    if (scoped.length !== 1)
        return null;
    const confidence = resIdx?.importedFilesByFile?.get(file)?.has(scoped[0].path) ? "extracted" : "inferred";
    return { id: scoped[0].id, confidence };
}

function tryResolveLocalFileName(name, file, kinds, perFileName) {
    const localRaw = lookupPerFileNodes(perFileName, file, name);
    if (!localRaw?.length)
        return null;
    const local = preferConcreteDefs(filterByKinds(localRaw, kinds));
    return local.length === 1 ? { id: local[0].id, confidence: "extracted" } : null;
}

function collectReachableGlobalNameMatches(rawList, file, kinds, skipSameFile, resIdx) {
    let single = null;
    let multiple = null;
    for (let i = 0; i < rawList.length; i++) {
        const n = rawList[i];
        if (!kinds.includes(n.kind)) continue;
        if (skipSameFile && n.path === file) continue;
        if (!cachedReachable(file, n.path, resIdx)) continue;
        if (multiple) multiple.push(n);
        else if (single) multiple = [single, n];
        else single = n;
    }
    return { single, multiple };
}

function resolveName(name, file, kinds, perFileName, globalName, skipSameFile = false, resIdx = null) {
    if (!skipSameFile) {
        const localHit = tryResolveLocalFileName(name, file, kinds, perFileName);
        if (localHit)
            return localHit;
    }
    const rawList = globalName?.get(name);
    if (!rawList || rawList.length === 0)
        return null;
    const { single, multiple } = collectReachableGlobalNameMatches(rawList, file, kinds, skipSameFile, resIdx);
    if (!multiple) {
        if (!single) return null;
        const confidence = resIdx?.importedFilesByFile?.get(file)?.has(single.path) ? "extracted" : "inferred";
        return { id: single.id, confidence };
    }
    return pickDisambiguatedGlobalMatch(preferConcreteDefs(multiple), file, resIdx);
}

function narrowByArity(candidates, argCount) {
    if (argCount === undefined || candidates.length < 2)
        return candidates;
    const fits = candidates.filter((c) => {
        if (c.arity === undefined)
            return true;
        return c.variadic ? argCount >= c.arity - 1 : c.arity === argCount;
    });
    return fits.length > 0 ? fits : candidates;
}

function pickCompanionCandidate(type, name, file, ownerMethod, argCount, resIdx) {
    const companions = resIdx?.companionByOwner?.get(type);
    if (!companions || companions.length === 0)
        return null;
    const ownerTypeNodes = (resIdx.globalName.get(type) ?? []).filter((n) => cachedReachable(file, n.path, resIdx));
    const allowedPaths = new Set(ownerTypeNodes.map((n) => n.path));
    const matches = [];
    for (let i = 0; i < companions.length; i++) {
        const comp = companions[i];
        if (allowedPaths.size > 0 && !allowedPaths.has(comp.path))
            continue;
        const raw = ownerMethod.get(`${comp.name}.${name}`);
        if (!raw)
            continue;
        for (const c of raw) {
            if (c.path === comp.path && cachedReachable(file, c.path, resIdx))
                matches.push(c);
        }
    }
    if (matches.length === 0)
        return null;
    const narrowed = narrowByArity(preferConcreteDefs(matches), argCount);
    if (narrowed.length === 1) {
        const c = narrowed[0];
        return { id: c.id, confidence: c.path === file ? "extracted" : "inferred" };
    }
    const sameFile = narrowed.find((c) => c.path === file);
    if (sameFile)
        return { id: sameFile.id, confidence: "extracted" };
    const scoped = scopeCandidatesToSamePackage(narrowed, file, resIdx);
    if (scoped.length === 1)
        return { id: scoped[0].id, confidence: "inferred" };
    return "ambiguous";
}

function pickOwnerMethodCandidate(type, name, file, ownerMethod, argCount, resIdx = null) {
    const list = ownerMethod.get(`${type}.${name}`);
    if (!list || list.length === 0)
        return pickCompanionCandidate(type, name, file, ownerMethod, argCount, resIdx);
    const raw = [];
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (cachedReachable(file, c.path, resIdx))
            raw.push(c);
    }
    if (raw.length === 0)
        return pickCompanionCandidate(type, name, file, ownerMethod, argCount, resIdx);
    const candidates = narrowByArity(preferConcreteDefs(raw), argCount);
    if (candidates.length === 1) {
        const c = candidates[0];
        return { id: c.id, confidence: c.path === file ? "extracted" : "inferred" };
    }
    if (SWIFT_EXT.test(file))
        return "ambiguous";
    const sameFile = candidates.find((c) => c.path === file);
    if (sameFile)
        return { id: sameFile.id, confidence: "extracted" };
    const scoped = scopeCandidatesToSamePackage(candidates, file, resIdx);
    if (scoped.length === 1)
        return { id: scoped[0].id, confidence: "inferred" };
    return "ambiguous";
}

function advanceTypeHierarchyFrontier(frontier, visited, hierarchyParents, classParents) {
    const next = [];
    for (let i = 0; i < frontier.length; i++) {
        const type = frontier[i];
        const parentNames = hierarchyParents?.get(type) ?? classParents.get(type);
        if (!parentNames)
            continue;
        for (const parent of parentNames) {
            if (visited.has(parent))
                continue;
            visited.add(parent);
            next.push(parent);
        }
    }
    return next;
}

function resolveTypedMember(recvType, name, file, ownerMethod, classParents, classTraits, argCount, hierarchyParents = null, resIdx = null) {
    const owner0 = pickOwnerMethodCandidate(recvType, name, file, ownerMethod, argCount, resIdx);
    if (owner0)
        return owner0;
    const trait0 = resolveTraitMember(recvType, name, file, ownerMethod, classTraits, argCount, resIdx);
    if (trait0)
        return trait0;
    const directParents = hierarchyParents?.get(recvType) ?? classParents.get(recvType);
    if (!directParents)
        return null;
    const MAX_DEPTH = 3;
    const visited = new Set([recvType]);
    let frontier = [];
    for (const parent of directParents) {
        if (!visited.has(parent)) {
            visited.add(parent);
            frontier.push(parent);
        }
    }
    for (let depth = 1; depth <= MAX_DEPTH && frontier.length; depth++) {
        for (let i = 0; i < frontier.length; i++) {
            const type = frontier[i];
            const ownerHit = pickOwnerMethodCandidate(type, name, file, ownerMethod, argCount, resIdx);
            if (ownerHit)
                return ownerHit;
            const traitHit = resolveTraitMember(type, name, file, ownerMethod, classTraits, argCount, resIdx);
            if (traitHit)
                return traitHit;
        }
        frontier = advanceTypeHierarchyFrontier(frontier, visited, hierarchyParents, classParents);
    }
    return null;
}

function resolveTraitMember(type, name, file, ownerMethod, classTraits, argCount, resIdx = null) {
    const traits = classTraits.get(type);
    if (!traits?.length)
        return null;
    const matches = [];
    for (let i = 0; i < traits.length; i++) {
        const trait = traits[i];
        const all = ownerMethod.get(`${trait}.${name}`)?.filter((c) => cachedReachable(file, c.path, resIdx));
        if (!all?.length)
            continue;
        matches.push(...narrowByArity(all, argCount));
    }
    if (matches.length === 0)
        return null;
    if (matches.length === 1) {
        const c = matches[0];
        return { id: c.id, confidence: c.path === file ? "extracted" : "inferred" };
    }
    return "ambiguous";
}
