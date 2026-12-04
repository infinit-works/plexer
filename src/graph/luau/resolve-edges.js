/**
 * Luau cross-file edge resolution: barrel routes, submodules, `__index` delegates,
 * fluent chains, Roblox remote links, false-positive guard, and exact 1-based `sites` emission.
 */
import { posix } from "node:path";
import { getRobloxLoaderFallbacks } from "../adapters.js";
import { moduleStem } from "../../context/symbol-query.js";
import { GENERIC_MEMBER_NAMES, isCompoundIdentifierName } from "../../util/id.js";
import { isDependencyPath, pathUnderPrefix, pushMap } from "../../util/paths.js";
import { discoverManifestMounts } from "../manifest-mounts.js";
import { isInitLuau } from "./ast-utils.js";
import {
    checkDirectLuauCandidates,
    matchBarrelInstanceRoute,
    readLuaurcAliases,
    readPackageManagerAliases,
    readRojoMounts,
    resolveLuauDirSpecifier,
    resolveLuauSpecifier,
} from "./config.js";
import { LUAU_STDLIB_TABLES } from "./normalize.js";

const PRIMITIVE_RETURN_TYPES = new Set([
    "boolean", "number", "string", "nil", "void", "thread", "buffer", "vector", "never",
]);

function edgeSitesOf(e) {
    const out = [];
    if (Array.isArray(e?.sites)) {
        for (const ln of e.sites) {
            if (typeof ln === "number" && Number.isInteger(ln) && ln > 0)
                out.push(ln);
        }
    }
    if (typeof e?.line === "number" && Number.isInteger(e.line) && e.line > 0)
        out.push(e.line);
    return out;
}

function appendSitesToSet(targetSet, sites) {
    if (typeof sites === "number") {
        if (Number.isInteger(sites) && sites > 0)
            targetSet.add(sites);
        return;
    }
    if (!Array.isArray(sites) && !(sites instanceof Set))
        return;
    for (const ln of sites) {
        if (typeof ln === "number" && Number.isInteger(ln) && ln > 0)
            targetSet.add(ln);
    }
}

function pickUniqueLuauCandidate(cands, preferFirstParty = true) {
    if (cands.length === 1)
        return cands[0];
    if (cands.length > 1) {
        if (preferFirstParty) {
            const firstParty = cands.filter((n) => !n.dependency);
            if (firstParty.length === 1)
                return firstParty[0];
            if (firstParty.length > 1) {
                const expFirst = firstParty.filter((n) => n.exported);
                if (expFirst.length === 1)
                    return expFirst[0];
            }
        }
        const exp = cands.filter((n) => n.exported);
        if (exp.length === 1)
            return exp[0];
    }
    return null;
}

function isTestLuauPath(relPath) {
    const norm = String(relPath || "").replace(/\\/g, "/");
    return (
        /(?:^|\/)(?:test|tests|spec|specs|__tests__|bench|benchmarks|fixtures|\.sert)\//i.test(norm) ||
        /\.(?:spec|test)\.(?:luau|lua)$/i.test(norm)
    );
}

function isDependencyLuauPath(relPath, depPrefixes = []) {
    const norm = String(relPath || "").replace(/\\/g, "/");
    if (isDependencyPath(norm))
        return true;
    return depPrefixes.some((p) => pathUnderPrefix(norm, p));
}

function isLuauNodePath(path, luauFileSet = null) {
    return Boolean(path && (path.endsWith(".luau") || luauFileSet?.has(path)));
}

function compareLuauFileOrder(a, b) {
    const aRoot = isInitLuau(a.path) && a.path.split("/").length <= 2 ? 0 : 1;
    const bRoot = isInitLuau(b.path) && b.path.split("/").length <= 2 ? 0 : 1;
    if (aRoot !== bRoot)
        return aRoot - bRoot;
    return a.path.length - b.path.length || a.path.localeCompare(b.path);
}

function registerLuauBarrelRoutes(n, isRootInit, state) {
    if (isRootInit || n.isBarrelContributor)
        state.barrelFileSet.add(n.path);
    if (n.barrelTable)
        state.barrelTableNames.add(n.barrelTable);
    for (const [k, target] of Object.entries(n.barrelExports ?? {})) {
        if (!state.barrelRoutes.has(k))
            state.barrelRoutes.set(k, { fromFile: n.path, ...target });
    }
    if (!n.instanceExports || (!n.isBarrelContributor && !isRootInit))
        return;
    for (const [k, spec] of Object.entries(n.instanceExports)) {
        if (!state.barrelInstancePaths.has(k))
            state.barrelInstancePaths.set(k, { fromFile: n.path, spec });
    }
}

function registerLuauBarrelFile(n, hasProdLuauFiles, depPrefixes, state) {
    const isLuau = n.path.endsWith(".luau") || n.luauMode;
    if (isLuau) {
        state.luauFiles.push(n);
        const pDir = posix.dirname(n.path);
        state.allDirs.add(pDir);
        const parentKey = isInitLuau(n.path) ? (pDir === "." ? "" : posix.dirname(pDir)) : pDir;
        pushMap(state.luauFilesByParentDir, parentKey, n);
    }
    if (hasProdLuauFiles && (isTestLuauPath(n.path) || isDependencyLuauPath(n.path, depPrefixes)))
        return;
    const isRootInit = Boolean(isLuau && isInitLuau(n.path) && n.path.split("/").length <= 2);
    registerLuauBarrelRoutes(n, isRootInit, state);
}

function collectLuauBarrelState(nodes, hasProdLuauFiles, depPrefixes) {
    const state = {
        allDirs: new Set(),
        luauFiles: [],
        luauFilesByParentDir: new Map(),
        barrelRoutes: new Map(),
        barrelInstancePaths: new Map(),
        barrelFileSet: new Set(),
        barrelTableNames: new Set(),
    };
    const fileNodesSorted = nodes.filter((n) => n.kind === "file").sort(compareLuauFileOrder);
    for (const n of fileNodesSorted)
        registerLuauBarrelFile(n, hasProdLuauFiles, depPrefixes, state);
    return state;
}

function indexLuauSymbols(nodes, hasProdLuauFiles) {
    const perFileName = new Map();
    const globalName = new Map();
    const methodsByLeaf = new Map();
    for (const n of nodes) {
        if (n.kind === "file")
            continue;
        if (!hasProdLuauFiles || !isTestLuauPath(n.path)) {
            pushMap(globalName, n.name, n);
            if (n.kind === "method" || (n.kind === "function" && (n.owner || n.name.includes(".")))) {
                const leaf = n.name.includes(".") ? n.name.slice(n.name.lastIndexOf(".") + 1) : n.name;
                if (leaf)
                    pushMap(methodsByLeaf, leaf, n);
            }
        }
        let fm = perFileName.get(n.path);
        if (!fm)
            perFileName.set(n.path, (fm = new Map()));
        pushMap(fm, n.name, n);
        if (n.name.includes("."))
            pushMap(fm, n.name.slice(n.name.lastIndexOf(".") + 1), n);
    }
    return { perFileName, globalName, methodsByLeaf };
}

function collectBarrelSymbolExports(barrelFileSet, perFileName) {
    const barrelSymbols = new Map();
    for (const barrelFile of barrelFileSet) {
        const fm = perFileName.get(barrelFile);
        if (!fm)
            continue;
        for (const [sym, list] of fm.entries()) {
            for (const sNode of list)
                pushMap(barrelSymbols, sym, sNode);
        }
    }
    return barrelSymbols;
}

function buildLuauResolutionIndex(nodes, opts, luauFileSet) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const depPrefixes = opts?.dependencyPrefixes ?? discoverManifestMounts(opts?.root)?.dependencyPrefixes ?? [];
    const hasProdLuauFiles = nodes.some(
        (n) => n.kind === "file" && isLuauNodePath(n.path, luauFileSet) && !isTestLuauPath(n.path) && !isDependencyLuauPath(n.path, depPrefixes),
    );
    const barrelState = collectLuauBarrelState(nodes, hasProdLuauFiles, depPrefixes);
    const { perFileName, globalName, methodsByLeaf } = indexLuauSymbols(nodes, hasProdLuauFiles);
    const configFiles = Array.isArray(opts?.configFiles) ? opts.configFiles : null;
    const { aliases, luaurcByDir } = readLuaurcAliases(opts?.root, barrelState.allDirs, configFiles);
    const rojoMounts = readRojoMounts(opts?.root, barrelState.allDirs, configFiles);
    readPackageManagerAliases(opts?.root, barrelState.allDirs, aliases, rojoMounts, configFiles);
    const barrelSymbols = collectBarrelSymbolExports(barrelState.barrelFileSet, perFileName);
    return {
        byId,
        luauFileSet,
        perFileName,
        globalName,
        methodsByLeaf,
        importedByFile: new Map(),
        specCache: new Map(),
        ...barrelState,
        barrelSymbols,
        aliases,
        luaurcByDir,
        rojoMounts,
    };
}

function emitLuauChildrenImports(e, dir, luauIdx, factoryClasses, emitLuauEdge) {
    const { luauFilesByParentDir, perFileName } = luauIdx;
    const sites = edgeSitesOf(e);
    for (const n of luauFilesByParentDir.get(dir) ?? []) {
        emitLuauEdge(e.file, n.path, "imports", "inferred", false, sites);
        const stem = moduleStem(n.path);
        const fm = perFileName.get(n.path);
        if (fm?.has("new"))
            factoryClasses.set(stem, n.path);
        const initFn = pickUniqueLuauCandidate((fm?.get(stem) ?? []).filter((s) => s.kind === "function"));
        if (initFn)
            emitLuauEdge(e.callerId || e.file, initFn.id, "calls", "extracted", false, sites);
    }
}

function recordDirectLuauImport(direct, from, to) {
    if (!from || !to || from === to)
        return;
    let s = direct.get(from);
    if (!s) {
        s = new Set();
        direct.set(from, s);
    }
    s.add(to);
}

function resolveSingleLuauImportEdge(e, direct, luauIdx, factoryClasses, emitLuauEdge) {
    const { byId, aliases, luaurcByDir, specCache, rojoMounts, barrelInstancePaths, allDirs } = luauIdx;
    const sites = edgeSitesOf(e);
    if (e.relation === "imports" && e.specifier) {
        const target = resolveLuauSpecifier(e.specifier, e.file, byId, aliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache);
        if (byId.has(target)) {
            emitLuauEdge(e.source, target, "imports", "extracted", Boolean(e.typeOnly), sites);
            recordDirectLuauImport(direct, e.file, target);
        }
        return;
    }
    if (e.relation !== "imports_children" || !e.specifier)
        return;
    const dir = resolveLuauDirSpecifier(e.specifier, e.file, allDirs, rojoMounts, barrelInstancePaths);
    if (!dir)
        return;
    emitLuauChildrenImports(e, dir, luauIdx, factoryClasses, (s, t, r, c, ty, st) => {
        emitLuauEdge(s, t, r, c, ty, st);
        if (r === "imports")
            recordDirectLuauImport(direct, e.file, t);
    });
}

function findRojoMountEntryTarget(mountPhys, byId, luauIdx) {
    const direct = checkDirectLuauCandidates(mountPhys, byId);
    if (direct)
        return direct;
    const loaderCands = getRobloxLoaderFallbacks(mountPhys, luauIdx.adapters ?? { roblox: luauIdx.rojoMounts?.length > 0 });
    for (const cand of [
        ...loaderCands,
        `${mountPhys}/Core/init.lua`,
        `${mountPhys}/Core/init.luau`,
        `${mountPhys}/src/init.luau`,
        `${mountPhys}/src/init.lua`,
    ]) {
        if (byId.has(cand))
            return cand;
    }
    const entryFile = luauIdx.luauFiles.find((n) => pathUnderPrefix(n.path, mountPhys) && isInitLuau(n.path));
    if (entryFile)
        return entryFile.path;
    const anyFile = luauIdx.luauFiles.find((n) => pathUnderPrefix(n.path, mountPhys));
    return anyFile ? anyFile.path : null;
}

function stripInstanceSpecPrefix(spec, fromFile) {
    if (spec.startsWith("@root/"))
        return spec.slice(6);
    if (spec.startsWith("@self/")) {
        const baseDir = posix.dirname(fromFile);
        const sub = spec.slice(6);
        return baseDir && baseDir !== "." ? posix.join(baseDir, sub) : sub;
    }
    return null;
}

function resolveLuauInstanceRefEdge(e, direct, luauIdx, emitLuauEdge) {
    const { byId, rojoMounts, barrelInstancePaths, aliases, luaurcByDir, specCache } = luauIdx;
    if (!e.specifier || !rojoMounts || rojoMounts.size === 0)
        return;
    const rel = stripInstanceSpecPrefix(e.specifier, e.file);
    if (!rel)
        return;
    const sites = edgeSitesOf(e);
    const mapped = matchBarrelInstanceRoute(rel, barrelInstancePaths);
    let candidateRel = rel;
    if (mapped) {
        candidateRel = stripInstanceSpecPrefix(mapped.spec, mapped.fromFile) ?? rel;
        const directTarget = resolveLuauSpecifier(mapped.spec, mapped.fromFile, byId, aliases, rojoMounts, null, luaurcByDir, specCache);
        if (byId.has(directTarget)) {
            if (!direct.get(e.file)?.has(directTarget))
                emitLuauEdge(e.source, directTarget, "references", "extracted", false, sites);
            return;
        }
    }
    const cleanRel = candidateRel.replace(/^src\//, "");
    for (const key of [candidateRel, `src/${cleanRel}`, cleanRel, posix.basename(candidateRel)]) {
        if (!rojoMounts.has(key))
            continue;
        const target = findRojoMountEntryTarget(rojoMounts.get(key), byId, luauIdx);
        if (target && !direct.get(e.file)?.has(target))
            emitLuauEdge(e.source, target, "references", "extracted", false, sites);
        return;
    }
}

function resolveLuauImportsPass(luauRaw, luauIdx, factoryClasses, emitLuauEdge) {
    const direct = new Map();
    for (const e of luauRaw)
        resolveSingleLuauImportEdge(e, direct, luauIdx, factoryClasses, emitLuauEdge);
    for (const e of luauRaw) {
        if (e.relation === "instance_ref")
            resolveLuauInstanceRefEdge(e, direct, luauIdx, emitLuauEdge);
    }
    for (const [f, set] of direct) {
        const closure = new Set(set);
        for (const imp of set) {
            for (const hop of direct.get(imp) ?? [])
                closure.add(hop);
        }
        luauIdx.importedByFile.set(f, closure);
    }
}

function resolveLuauRemoteLinks(luauRaw, emitLuauEdge) {
    const emitsByChannel = new Map();
    const listensByChannel = new Map();
    for (const e of luauRaw) {
        if (e.relation === "roblox_remote_emit" && e.channel)
            pushMap(emitsByChannel, e.channel, e);
        else if (e.relation === "roblox_remote_listen" && e.channel)
            pushMap(listensByChannel, e.channel, e);
    }
    for (const [channel, emitters] of emitsByChannel) {
        const listeners = listensByChannel.get(channel);
        if (!listeners || listeners.length === 0)
            continue;
        const confidence = channel.startsWith("@root/") ? "extracted" : "inferred";
        for (const em of emitters) {
            const sites = edgeSitesOf(em);
            for (const ls of listeners) {
                if (em.file === ls.file && em.source === ls.source)
                    continue;
                emitLuauEdge(em.source, ls.source, "references", confidence, false, sites);
            }
        }
    }
}

function advanceDelegateFile(fnode, cur, luauIdx) {
    const { byId, aliases, luaurcByDir, specCache, rojoMounts, barrelInstancePaths, barrelRoutes, barrelTableNames } = luauIdx;
    if (fnode.delegateSpec) {
        return resolveLuauSpecifier(fnode.delegateSpec, cur, byId, aliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache);
    }
    const dt = fnode.delegateTarget;
    if (!dt)
        return null;
    if (dt.spec) {
        const res = resolveLuauChainTarget(dt.spec, dt.barrel, cur, dt.chain ?? [], ["file"], true, null, luauIdx);
        if (res?.moduleFile)
            return res.moduleFile;
        return resolveLuauSpecifier(dt.spec, cur, byId, aliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache);
    }
    if (dt.barrel && dt.chain?.length) {
        const rem = barrelTableNames.has(dt.chain[0]) ? dt.chain.slice(1) : dt.chain;
        const routeHit = matchLuauBarrelRoute(rem, barrelRoutes);
        if (routeHit?.route?.spec) {
            return resolveLuauSpecifier(routeHit.route.spec, routeHit.route.fromFile, byId, aliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache);
        }
    }
    return null;
}

function lookupLuauSubmoduleTarget(fileId, key, luauIdx) {
    const { byId } = luauIdx;
    let cur = fileId;
    for (let d = 0; d < 4; d++) {
        const fn = byId.get(cur);
        if (!fn)
            break;
        if (fn.submodules && fn.submodules[key]) {
            return { fromFile: cur, ...fn.submodules[key] };
        }
        const nextCur = advanceDelegateFile(fn, cur, luauIdx);
        if (!nextCur || nextCur === cur)
            break;
        cur = nextCur;
    }
    return null;
}

function probeLuauCandidatesAtHop(walkFile, curFile, rem, isDirect, kinds, luauIdx) {
    const { perFileName, barrelFileSet, barrelSymbols } = luauIdx;
    const symFull = rem.join(".");
    const symLeaf = rem[rem.length - 1];
    const fm = perFileName.get(walkFile);
    let cands = symFull && fm?.has(symFull) ? fm.get(symFull).filter((n) => kinds.includes(n.kind)) : [];
    if (cands.length === 0 && symLeaf && fm?.has(symLeaf))
        cands = fm.get(symLeaf).filter((n) => kinds.includes(n.kind));
    if (cands.length === 0 && barrelFileSet.has(walkFile)) {
        cands = (barrelSymbols.get(symFull) ?? barrelSymbols.get(symLeaf) ?? []).filter((n) => kinds.includes(n.kind));
        const pickedBarrel = pickUniqueLuauCandidate(cands);
        if (pickedBarrel)
            return { node: pickedBarrel, moduleFile: pickedBarrel.path };
    }
    if (cands.length === 0 && (isDirect || rem.length === 0)) {
        const stem = moduleStem(walkFile);
        cands = (fm?.get(stem) ?? fm?.get("new") ?? []).filter((n) => kinds.includes(n.kind));
    }
    const picked = pickUniqueLuauCandidate(cands);
    if (picked)
        return { node: picked, moduleFile: curFile };
    if (cands.length > 1)
        return { node: null, moduleFile: curFile };
    return null;
}

function walkLuauDelegateCandidates(curFile, rem, isDirect, kinds, luauIdx) {
    const { byId } = luauIdx;
    let walkFile = curFile;
    for (let hop = 0; hop < 4; hop++) {
        const fnode = byId.get(walkFile);
        if (!fnode)
            break;
        const hit = probeLuauCandidatesAtHop(walkFile, curFile, rem, isDirect, kinds, luauIdx);
        if (hit)
            return hit;
        const nextFile = advanceDelegateFile(fnode, walkFile, luauIdx);
        if (!nextFile || nextFile === walkFile)
            break;
        walkFile = nextFile;
    }
    return { node: null, moduleFile: curFile };
}

function matchLuauBarrelRoute(rem, barrelRoutes) {
    for (let len = rem.length; len >= 1; len--) {
        const prefix = rem.slice(0, len).join(".");
        if (barrelRoutes.has(prefix))
            return { matchedLen: len, route: barrelRoutes.get(prefix) };
    }
    return null;
}

function resolveLuauBarrelChainStart(rawRem, directModuleCall, recvName, kinds, luauIdx) {
    const { byId, barrelTableNames, barrelRoutes, barrelSymbols, aliases, luaurcByDir, specCache, rojoMounts, barrelInstancePaths } = luauIdx;
    let rem = rawRem;
    let explicitBarrel = !recvName || barrelTableNames.has(recvName);
    if (rem.length >= 2 && barrelTableNames.has(rem[0])) {
        rem = rem.slice(1);
        explicitBarrel = true;
    }
    const routeHit = matchLuauBarrelRoute(rem, barrelRoutes);
    if (routeHit) {
        const { matchedLen, route } = routeHit;
        if (!route.spec)
            return { curFile: null, rem, isDirect: directModuleCall };
        const curFile = resolveLuauSpecifier(route.spec, route.fromFile, byId, aliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache);
        const nextRem = [...(route.chain ?? []), ...rem.slice(matchedLen)];
        return { curFile, rem: nextRem, isDirect: nextRem.length === 0 ? true : directModuleCall };
    }
    if (!explicitBarrel)
        return { directResult: null };
    const cands = (barrelSymbols.get(rem.join(".")) ?? barrelSymbols.get(rem[rem.length - 1]) ?? []).filter((n) => kinds.includes(n.kind));
    const picked = pickUniqueLuauCandidate(cands);
    return { directResult: picked ? { node: picked, moduleFile: picked.path } : null };
}

function advanceLuauSubmoduleHops(startFile, startRem, startDirect, luauIdx) {
    const { byId, barrelFileSet, barrelRoutes, aliases, luaurcByDir, specCache, rojoMounts, barrelInstancePaths } = luauIdx;
    let curFile = startFile;
    let rem = startRem;
    let isDirect = startDirect;
    for (let hop = 0; hop < 5 && rem.length >= 1; hop++) {
        let advanced = false;
        for (let len = rem.length; len >= 1; len--) {
            const subKey = rem.slice(0, len).join(".");
            const subTarget = lookupLuauSubmoduleTarget(curFile, subKey, luauIdx) ?? (barrelFileSet.has(curFile) ? barrelRoutes.get(subKey) : null);
            if (!subTarget?.spec)
                continue;
            const nextFile = resolveLuauSpecifier(subTarget.spec, subTarget.fromFile, byId, aliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache);
            if (!byId.has(nextFile))
                continue;
            curFile = nextFile;
            rem = [...(subTarget.chain ?? []), ...rem.slice(len)];
            if (rem.length === 0)
                isDirect = true;
            advanced = true;
            break;
        }
        if (!advanced)
            break;
    }
    return { curFile, rem, isDirect };
}

function resolveLuauChainTarget(startSpec, startBarrel, fromFile, rawChain, kinds, directModuleCall, recvName, luauIdx) {
    const { byId, aliases, luaurcByDir, specCache, rojoMounts, barrelInstancePaths } = luauIdx;
    let curFile = null;
    let rem = [...(rawChain ?? [])];
    let isDirect = directModuleCall;
    if (startBarrel) {
        const started = resolveLuauBarrelChainStart(rem, isDirect, recvName, kinds, luauIdx);
        if ("directResult" in started)
            return started.directResult;
        ({ curFile, rem, isDirect } = started);
    }
    else if (startSpec) {
        curFile = resolveLuauSpecifier(startSpec, fromFile, byId, aliases, rojoMounts, barrelInstancePaths, luaurcByDir, specCache);
    }
    if (!curFile || !byId.has(curFile))
        return null;
    const walked = advanceLuauSubmoduleHops(curFile, rem, isDirect, luauIdx);
    return walkLuauDelegateCandidates(walked.curFile, walked.rem, walked.isDirect, kinds, luauIdx);
}

function resolveCallReturnBase(e, callKinds, luauIdx) {
    if (!e.callReturnOf)
        return null;
    const fnRes = resolveLuauChainTarget(
        e.callReturnOf.spec,
        Boolean(e.callReturnOf.barrel),
        e.file,
        e.callReturnOf.chain ?? [],
        callKinds,
        false,
        null,
        luauIdx,
    );
    const fnNode = fnRes?.node;
    const rt = fnNode?.returnTarget;
    if (!rt)
        return null;
    if (rt.sameFileClass) {
        return { specifier: fnNode.path, barrel: false, fromFile: fnNode.path, baseChain: [] };
    }
    if (rt.spec || rt.barrel) {
        return {
            specifier: rt.spec,
            barrel: Boolean(rt.barrel),
            fromFile: fnNode.path,
            baseChain: rt.chain ?? [],
        };
    }
    return null;
}

/** Verify each intermediate fluent call in `e.chainedVia` preserves `self` (or non-primitive class return). */
function verifyFluentChainMethods(e, specifier, isBarrelCall, fromFile, baseChain, callKinds, luauIdx) {
    if (!Array.isArray(e.chainedVia) || e.chainedVia.length === 0)
        return true;
    const chainPrefix = [...baseChain, ...(e.chain ?? []).slice(0, -1)];
    for (const methodName of e.chainedVia) {
        const stepRes = resolveLuauChainTarget(
            specifier,
            isBarrelCall,
            fromFile,
            [...chainPrefix, methodName],
            callKinds,
            false,
            e.recvName,
            luauIdx,
        );
        const stepNode = stepRes?.node;
        if (!stepNode)
            return false;
        if (stepNode.returnsSelf)
            continue;
        if (stepNode.returnType && PRIMITIVE_RETURN_TYPES.has(stepNode.returnType))
            return false;
        if (!stepNode.returnTypeName)
            return false;
    }
    return true;
}

function resolveLuauReferenceEdge(e, luauIdx, emitLuauEdge) {
    const refTypeOnly = Boolean(e.typeOnly);
    const sites = edgeSitesOf(e);
    if (e.specifier || e.barrel) {
        const res = resolveLuauChainTarget(e.specifier, e.barrel, e.file, e.chain ?? [e.name], ["type"], false, null, luauIdx);
        if (res?.moduleFile && e.specifier)
            emitLuauEdge(e.file, res.moduleFile, "imports", "extracted", refTypeOnly, sites);
        if (res?.node)
            emitLuauEdge(e.source, res.node.id, "references", "extracted", refTypeOnly, sites);
        return;
    }
    const local = pickUniqueLuauCandidate((luauIdx.perFileName.get(e.file)?.get(e.name) ?? []).filter((n) => n.kind === "type"));
    if (local)
        emitLuauEdge(e.source, local.id, "references", "extracted", refTypeOnly, sites);
}

function resolveLuauReceiverFallbackEdge(e, luauIdx, emitLuauEdge) {
    if (e.noFallback)
        return;
    const leafName = e.fallbackName ?? e.name;
    const isReceiverCall = Boolean(e.recvName || e.fallbackName);
    if (!isReceiverCall || !leafName || leafName.length < 4)
        return;
    if ((e.recvName && LUAU_STDLIB_TABLES.has(e.recvName)) || GENERIC_MEMBER_NAMES.has(leafName.toLowerCase()))
        return;
    const cands = (luauIdx.methodsByLeaf.get(leafName) ?? []).filter(
        (n) => n.id !== e.source && n.path !== e.file && isLuauNodePath(n.path, luauIdx.luauFileSet),
    );
    const impSet = luauIdx.importedByFile.get(e.file);
    const impCands = impSet ? cands.filter((n) => impSet.has(n.path)) : [];
    const pickedImp = pickUniqueLuauCandidate(impCands);
    if (pickedImp) {
        emitLuauEdge(e.source, pickedImp.id, "calls", "inferred", false, edgeSitesOf(e));
        return;
    }
    if (impCands.length === 0 && isCompoundIdentifierName(leafName)) {
        const pickedRepo = pickUniqueLuauCandidate(cands);
        if (pickedRepo)
            emitLuauEdge(e.source, pickedRepo.id, "calls", "inferred", false, edgeSitesOf(e));
    }
}

function resolveLuauFactoryOrDirectEdge(e, luauIdx, factoryClasses, callKinds, emitLuauEdge) {
    const { perFileName, barrelTableNames } = luauIdx;
    const sites = edgeSitesOf(e);
    if (e.factoryClass) {
        const classFile = factoryClasses.get(e.factoryClass);
        if (classFile) {
            const newFn = pickUniqueLuauCandidate((perFileName.get(classFile)?.get(e.name) ?? perFileName.get(classFile)?.get("new") ?? []).filter((n) => callKinds.includes(n.kind)));
            if (newFn)
                emitLuauEdge(e.source, newFn.id, "calls", "extracted", false, sites);
        }
        return true;
    }
    const retBase = e.callReturnOf ? resolveCallReturnBase(e, callKinds, luauIdx) : null;
    if (e.callReturnOf && !retBase)
        return true;
    const specifier = retBase ? retBase.specifier : e.specifier;
    const fromFile = retBase ? retBase.fromFile : e.file;
    const baseChain = retBase ? retBase.baseChain : [];
    const isBarrelCall = retBase
        ? retBase.barrel
        : Boolean(e.barrel || (e.recvName && barrelTableNames.has(e.recvName)) || (e.chain?.length >= 2 && barrelTableNames.has(e.chain[0])));
    if (!specifier && !isBarrelCall)
        return false;
    if (!verifyFluentChainMethods(e, specifier, isBarrelCall, fromFile, baseChain, callKinds, luauIdx))
        return true;
    const res = resolveLuauChainTarget(specifier, isBarrelCall, fromFile, [...baseChain, ...(e.chain ?? [e.name])], callKinds, e.directModuleCall, e.recvName, luauIdx);
    if (res?.moduleFile && specifier && !retBase)
        emitLuauEdge(e.file, res.moduleFile, "imports", "extracted", false, sites);
    if (res?.node) {
        emitLuauEdge(e.source, res.node.id, "calls", "extracted", false, sites);
        return true;
    }
    return !e.fallbackSameFile;
}

function resolveLuauCallOrRefEdge(e, luauIdx, factoryClasses, emitLuauEdge) {
    if (e.relation === "references" && e.name) {
        resolveLuauReferenceEdge(e, luauIdx, emitLuauEdge);
        return;
    }
    if (e.relation !== "calls" || !e.name)
        return;
    const callKinds = ["function", "method"];
    if (resolveLuauFactoryOrDirectEdge(e, luauIdx, factoryClasses, callKinds, emitLuauEdge))
        return;
    const sites = edgeSitesOf(e);
    const fileSyms = luauIdx.perFileName.get(e.file);
    let local = pickUniqueLuauCandidate((fileSyms?.get(e.name) ?? []).filter((n) => callKinds.includes(n.kind)));
    if (!local && e.fallbackName)
        local = pickUniqueLuauCandidate((fileSyms?.get(e.fallbackName) ?? []).filter((n) => callKinds.includes(n.kind)));
    if (local) {
        emitLuauEdge(e.source, local.id, "calls", "extracted", false, sites);
        return;
    }
    if (e.sameFileOnly || e.fallbackSameFile) {
        resolveLuauReceiverFallbackEdge(e, luauIdx, emitLuauEdge);
        return;
    }
    const impSet = luauIdx.importedByFile.get(e.file);
    if (!impSet || impSet.size === 0)
        return;
    const global = (luauIdx.globalName.get(e.name) ?? []).filter(
        (n) => callKinds.includes(n.kind) && impSet.has(n.path) && isLuauNodePath(n.path, luauIdx.luauFileSet),
    );
    const pickedGlobal = pickUniqueLuauCandidate(global);
    if (pickedGlobal)
        emitLuauEdge(e.source, pickedGlobal.id, "calls", "inferred", false, sites);
}

function recordPendingLuauEdge(pendingEdges, source, target, relation, confidence, typeOnly = false, sites = null) {
    if (!source || !target || source === target)
        return;
    const key = `${source}\0${target}\0${relation}`;
    const existing = pendingEdges.get(key);
    if (existing) {
        if (!typeOnly)
            existing.typeOnly = false;
        if (confidence === "extracted")
            existing.confidence = "extracted";
        appendSitesToSet(existing.sites, sites);
        return;
    }
    const siteSet = new Set();
    appendSitesToSet(siteSet, sites);
    pendingEdges.set(key, { source, target, relation, confidence, typeOnly: Boolean(typeOnly), sites: siteSet });
}

/** Resolve all Luau/Lua raw edges and emit deduplicated edges with 1-based `sites` via `addEdge`. */
export function resolveLuauEdges(nodes, rawEdges, addEdge, opts = {}) {
    const luauFileSet = new Set(
        nodes.filter((n) => n.kind === "file" && (n.path.endsWith(".luau") || n.luauMode)).map((n) => n.path),
    );
    const luauRaw = rawEdges.filter((e) => e.file && (e.file.endsWith(".luau") || luauFileSet.has(e.file)));
    if (luauRaw.length === 0)
        return;
    const luauIdx = buildLuauResolutionIndex(nodes, opts, luauFileSet);
    const factoryClasses = new Map();
    const pendingEdges = new Map();
    const emitLuauEdge = (source, target, relation, confidence, typeOnly = false, sites = null) =>
        recordPendingLuauEdge(pendingEdges, source, target, relation, confidence, typeOnly, sites);
    resolveLuauImportsPass(luauRaw, luauIdx, factoryClasses, emitLuauEdge);
    resolveLuauRemoteLinks(luauRaw, emitLuauEdge);
    for (const fnode of luauIdx.luauFiles ?? []) {
        if (!fnode?.delegateSpec && !fnode?.delegateTarget)
            continue;
        const baseFile = advanceDelegateFile(fnode, fnode.path, luauIdx);
        if (baseFile && luauIdx.byId.has(baseFile) && baseFile !== fnode.path) {
            emitLuauEdge(fnode.path, baseFile, "extends", "extracted", false, fnode.delegateLine);
        }
    }
    for (const e of luauRaw)
        resolveLuauCallOrRefEdge(e, luauIdx, factoryClasses, emitLuauEdge);
    for (const edge of pendingEdges.values()) {
        const sites = edge.sites.size > 0 ? [...edge.sites].sort((a, b) => a - b) : undefined;
        if (sites)
            addEdge(edge.source, edge.target, edge.relation, edge.confidence, Boolean(edge.typeOnly), sites);
        else if (edge.typeOnly)
            addEdge(edge.source, edge.target, edge.relation, edge.confidence, true);
        else
            addEdge(edge.source, edge.target, edge.relation, edge.confidence);
    }
}
