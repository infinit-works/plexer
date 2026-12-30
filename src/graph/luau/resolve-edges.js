import { posix } from "node:path";
import { moduleStem } from "../../context/symbol-query.js";
import { ensureMapSet } from "../../util/id.js";
import { compareUtf16, isDependencyPath, isTestPath, pathUnderPrefix, pushMap } from "../../util/paths.js";
import { getRobloxLoaderFallbacks } from "../adapters.js";
import { discoverManifestMounts } from "../manifest-mounts.js";
import { buildResolutionIndex } from "../resolve/index.js";
import { linkUses } from "../types/links.js";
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

const isTestLuauPath = (p) => isTestPath(String(p || "").replace(/\\/g, "/"));
const isDepLuauPath = (p, depPrefixes = []) => {
    const n = String(p || "").replace(/\\/g, "/");
    return isDependencyPath(n) || depPrefixes.some((pf) => pathUnderPrefix(n, pf));
};
const isLuauNodePath = (p, set) => Boolean(p && (p.endsWith(".luau") || set?.has(p)));

function pickUniqueLuauCandidate(cands, preferFirstParty = true) {
    if (cands.length === 1) return cands[0];
    if (cands.length === 0) return null;
    if (preferFirstParty) {
        const fp = cands.filter((n) => !n.dependency);
        if (fp.length === 1) return fp[0];
        if (fp.length > 1) {
            const ef = fp.filter((n) => n.exported);
            if (ef.length === 1) return ef[0];
        }
    }
    const exp = cands.filter((n) => n.exported);
    return exp.length === 1 ? exp[0] : null;
}

const barrelRootOf = (filePath) => {
    const dir = posix.dirname(filePath);
    return dir === "." ? "" : dir.split("/")[0];
};

function indexLuauSymbolNodes(nodes, hasProd, barrelFileSet) {
    const perFileName = new Map(),
        globalName = new Map(),
        methodsByLeaf = new Map(),
        barrelSymbols = new Map(),
        barrelSymbolsByRoot = new Map();
    for (const n of nodes) {
        if (n.kind === "file") continue;
        if (!hasProd || !isTestLuauPath(n.path)) {
            pushMap(globalName, n.name, n);
            if (n.kind === "method" || (n.kind === "function" && (n.owner || n.name.includes(".")))) {
                const leaf = n.name.includes(".") ? n.name.slice(n.name.lastIndexOf(".") + 1) : n.name;
                if (leaf) pushMap(methodsByLeaf, leaf, n);
            }
        }
        let fm = perFileName.get(n.path);
        if (!fm) perFileName.set(n.path, (fm = new Map()));
        pushMap(fm, n.name, n);
        if (n.name.includes(".")) pushMap(fm, n.name.slice(n.name.lastIndexOf(".") + 1), n);
    }
    for (const bf of barrelFileSet) {
        const rootKey = barrelRootOf(bf);
        let rootMap = barrelSymbolsByRoot.get(rootKey);
        if (!rootMap) barrelSymbolsByRoot.set(rootKey, (rootMap = new Map()));
        for (const [sym, list] of perFileName.get(bf) ?? []) {
            for (const sn of list) {
                if (!sn.exported || sn.inNestedFn) continue;
                pushMap(barrelSymbols, sym, sn);
                pushMap(rootMap, sym, sn);
            }
        }
    }
    return { perFileName, globalName, methodsByLeaf, barrelSymbols, barrelSymbolsByRoot };
}

function buildLuauResolutionIndex(nodes, opts, luauFileSet) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const depPrefixes = opts?.dependencyPrefixes ?? discoverManifestMounts(opts?.root)?.dependencyPrefixes ?? [];
    const hasProd = nodes.some(
        (n) =>
            n.kind === "file" &&
            isLuauNodePath(n.path, luauFileSet) &&
            !isTestLuauPath(n.path) &&
            !isDepLuauPath(n.path, depPrefixes),
    );
    const allDirs = new Set(),
        luauFiles = [],
        luauFilesByParentDir = new Map();
    const barrelRoutes = new Map(),
        barrelInstancePaths = new Map(),
        barrelFileSet = new Set(),
        barrelTableNames = new Set();
    const fileNodes = nodes
        .filter((n) => n.kind === "file")
        .sort((a, b) => {
            const ar = isInitLuau(a.path) && a.path.split("/").length <= 2 ? 0 : 1,
                br = isInitLuau(b.path) && b.path.split("/").length <= 2 ? 0 : 1;
            return ar - br || a.path.length - b.path.length || compareUtf16(a.path, b.path);
        });
    for (const n of fileNodes) {
        const isLuau = n.path.endsWith(".luau") || n.luauMode;
        if (isLuau) {
            luauFiles.push(n);
            const pDir = posix.dirname(n.path);
            allDirs.add(pDir);
            pushMap(luauFilesByParentDir, isInitLuau(n.path) ? (pDir === "." ? "" : posix.dirname(pDir)) : pDir, n);
        }
        if (hasProd && (isTestLuauPath(n.path) || isDepLuauPath(n.path, depPrefixes))) continue;
        const isRootInit = Boolean(isLuau && isInitLuau(n.path) && n.path.split("/").length <= 2);
        if (isRootInit || n.isBarrelContributor) barrelFileSet.add(n.path);
        if (n.barrelTable) barrelTableNames.add(n.barrelTable);
        for (const [k, t] of Object.entries(n.barrelExports ?? {}))
            if (!barrelRoutes.has(k)) barrelRoutes.set(k, { fromFile: n.path, ...t });
        if (n.instanceExports && (n.isBarrelContributor || isRootInit)) {
            for (const [k, spec] of Object.entries(n.instanceExports))
                if (!barrelInstancePaths.has(k)) barrelInstancePaths.set(k, { fromFile: n.path, spec });
        }
    }
    const symIdx = indexLuauSymbolNodes(nodes, hasProd, barrelFileSet);
    const configFiles = Array.isArray(opts?.configFiles) ? opts.configFiles : null;
    const { aliases, luaurcByDir } = opts?.root
        ? readLuaurcAliases(opts.root, allDirs, configFiles)
        : { aliases: new Map(), luaurcByDir: new Map() };
    const rojoMounts = opts?.root ? readRojoMounts(opts.root, allDirs, configFiles) : new Map();
    if (opts?.root) {
        readPackageManagerAliases(opts.root, allDirs, aliases, rojoMounts, configFiles);
        if (rojoMounts.primary) readPackageManagerAliases(opts.root, allDirs, aliases, rojoMounts.primary, configFiles);
    }
    return {
        byId,
        luauFileSet,
        adapters: opts?.adapters ?? null,
        ...symIdx,
        directImportsByFile: new Map(),
        importedByFile: new Map(),
        specCache: new Map(),
        allDirs,
        luauFiles,
        luauFilesByParentDir,
        barrelRoutes,
        barrelInstancePaths,
        barrelFileSet,
        barrelTableNames,
        aliases,
        luaurcByDir,
        rojoMounts,
    };
}

const resolveSpec = (spec, fromFile, idx, useBarrels = true) =>
    resolveLuauSpecifier(
        spec,
        fromFile,
        idx.byId,
        idx.aliases,
        idx.rojoMounts,
        useBarrels ? idx.barrelInstancePaths : null,
        idx.luaurcByDir,
        idx.specCache,
    );

function matchLuauBarrelRoute(rem, barrelRoutes) {
    for (let len = rem.length; len >= 1; len--) {
        const route = barrelRoutes.get(rem.slice(0, len).join("."));
        if (route) return { matchedLen: len, route };
    }
    return null;
}

function advanceDelegateFile(fnode, cur, idx) {
    if (fnode.delegateSpec) return resolveSpec(fnode.delegateSpec, cur, idx);
    const dt = fnode.delegateTarget;
    if (!dt) return null;
    if (dt.spec) {
        return (
            resolveLuauChainTarget(dt.spec, dt.barrel, cur, dt.chain ?? [], ["file"], true, null, idx)?.moduleFile ??
            resolveSpec(dt.spec, cur, idx)
        );
    }
    if (dt.barrel && dt.chain?.length) {
        const rem = idx.barrelTableNames.has(dt.chain[0]) ? dt.chain.slice(1) : dt.chain;
        const routeHit = matchLuauBarrelRoute(rem, idx.barrelRoutes);
        if (routeHit?.route?.spec) return resolveSpec(routeHit.route.spec, routeHit.route.fromFile, idx);
    }
    return null;
}

function resolveLuauInstanceRefs(luauRaw, idx, direct, emit) {
    if (!idx.rojoMounts.size) return;
    const stripInst = (spec, from) =>
        spec.startsWith("@root/")
            ? spec.slice(6)
            : spec.startsWith("@self/")
              ? posix.dirname(from) !== "."
                  ? posix.join(posix.dirname(from), spec.slice(6))
                  : spec.slice(6)
              : null;
    for (const e of luauRaw) {
        if (e.relation !== "instance_ref" || !e.specifier) continue;
        const rel = stripInst(e.specifier, e.file);
        if (!rel) continue;
        const sites = e.line,
            mapped = matchBarrelInstanceRoute(rel, idx.barrelInstancePaths);
        let candRel = rel;
        if (mapped) {
            candRel = stripInst(mapped.spec, mapped.fromFile) ?? rel;
            const dt = resolveSpec(mapped.spec, mapped.fromFile, idx, false);
            if (idx.byId.has(dt)) {
                if (!direct.get(e.file)?.has(dt)) emit(e.source, dt, "references", "extracted", false, sites);
                continue;
            }
        }
        const cleanRel = candRel.replace(/^src\//, "");
        const mountKey = [candRel, `src/${cleanRel}`, cleanRel, posix.basename(candRel)].find((k) =>
            idx.rojoMounts.has(k),
        );
        if (!mountKey) continue;
        const phys = idx.rojoMounts.get(mountKey);
        const coreFallbacks = idx.adapters?.roblox ? [`${phys}/Core/init.lua`, `${phys}/Core/init.luau`] : [];
        const target =
            checkDirectLuauCandidates(phys, idx.byId) ??
            [
                ...getRobloxLoaderFallbacks(phys, idx.adapters),
                ...coreFallbacks,
                `${phys}/src/init.luau`,
                `${phys}/src/init.lua`,
            ].find((c) => idx.byId.has(c)) ??
            idx.luauFiles.find((n) => pathUnderPrefix(n.path, phys) && isInitLuau(n.path))?.path ??
            idx.luauFiles.find((n) => pathUnderPrefix(n.path, phys))?.path;
        if (target && !direct.get(e.file)?.has(target)) emit(e.source, target, "references", "extracted", false, sites);
    }
}

function resolveLuauImportsPass(luauRaw, idx, factoryClasses, emit, resIdx = null) {
    const direct = new Map(),
        reexportsByFile = new Map();
    const recImp = (from, to) => {
        if (!from || !to || from === to) return;
        ensureMapSet(direct, from).add(to);
        if (resIdx) ensureMapSet((resIdx.luauImportedByFile ??= new Map()), from).add(to);
    };
    for (const e of luauRaw) {
        const sites = e.line;
        if (e.relation === "imports" && e.specifier) {
            const target = resolveSpec(e.specifier, e.file, idx);
            if (idx.byId.has(target)) {
                emit(e.source, target, "imports", "extracted", Boolean(e.typeOnly), sites);
                recImp(e.file, target);
            }
        } else if (e.relation === "reexports" && e.specifier) {
            const target = resolveSpec(e.specifier, e.file, idx);
            if (idx.byId.has(target)) {
                emit(e.source, target, "reexports", "extracted", Boolean(e.typeOnly), sites);
                recImp(e.file, target);
                ensureMapSet(reexportsByFile, e.file).add(target);
            }
        } else if (e.relation === "imports_children" && e.specifier) {
            const dir = resolveLuauDirSpecifier(
                e.specifier,
                e.file,
                idx.allDirs,
                idx.rojoMounts,
                idx.barrelInstancePaths,
                idx.aliases,
                idx.luaurcByDir,
            );
            for (const n of dir ? (idx.luauFilesByParentDir.get(dir) ?? []) : []) {
                emit(e.file, n.path, "imports", "inferred", false, sites);
                recImp(e.file, n.path);
                const stem = moduleStem(n.path),
                    fm = idx.perFileName.get(n.path);
                if (fm?.has("new")) factoryClasses.set(stem, n.path);
                const initFn = pickUniqueLuauCandidate((fm?.get(stem) ?? []).filter((s) => s.kind === "function"));
                if (initFn) emit(e.callerId || e.file, initFn.id, "calls", "extracted", false, sites);
            }
        }
    }
    resolveLuauInstanceRefs(luauRaw, idx, direct, emit);
    for (const [f, set] of direct) {
        idx.directImportsByFile.set(f, new Set(set));
        const closure = new Set(set);
        for (const imp of set) for (const hop of direct.get(imp) ?? []) closure.add(hop);
        idx.importedByFile.set(f, closure);
        if (resIdx) {
            const sg = resIdx.scopeGraph;
            const barrel = sg.barrel1HopByFile.get(f) ?? { all: new Set(), byName: new Map() };
            for (const imp of set) {
                ensureMapSet(sg.directByFile, f).add(imp);
                for (const re of reexportsByFile.get(imp) ?? []) barrel.all.add(re);
            }
            if (barrel.all.size) sg.barrel1HopByFile.set(f, barrel);
        }
    }
}

function findLuauSubmoduleTarget(curFile, subKey, idx, preferType = false, hasMore = false) {
    let cur = curFile;
    for (let d = 0; d < 4; d++) {
        const fn = idx.byId.get(cur);
        if (!fn) break;
        if (preferType) {
            if ((idx.perFileName.get(cur)?.get(subKey) ?? []).some((n) => n.kind === "type")) return null;
            if (Object.hasOwn(fn.submodules ?? {}, subKey)) return { fromFile: cur, ...fn.submodules[subKey] };
        } else {
            if (Object.hasOwn(fn.submodules ?? {}, subKey)) return { fromFile: cur, ...fn.submodules[subKey] };
            if (hasMore && Object.hasOwn(fn.typeExports ?? {}, subKey))
                return { fromFile: cur, ...fn.typeExports[subKey] };
        }
        const nxt = advanceDelegateFile(fn, cur, idx);
        if (!nxt || nxt === cur) break;
        cur = nxt;
    }
    return idx.barrelFileSet.has(curFile) ? idx.barrelRoutes.get(subKey) : null;
}

function barrelSymbolsFor(filePath, idx) {
    if (filePath) {
        const scoped = idx.barrelSymbolsByRoot.get(barrelRootOf(filePath));
        if (scoped) return scoped;
    }
    return idx.barrelSymbols;
}

function lookupLuauSymbolInChainFile(
    curFile,
    rem,
    kinds,
    isDirect,
    idx,
    isValueRef = false,
    callerFile = null,
    fromCallArg = false,
) {
    let walkFile = curFile;
    for (let hop = 0; hop < 4; hop++) {
        const fnode = idx.byId.get(walkFile);
        if (!fnode) break;
        const isCrossFile = Boolean(callerFile && walkFile !== callerFile);
        const matchKind = (n) => kinds.includes(n.kind) && (!isCrossFile || (n.exported && !n.inNestedFn));
        const fm = idx.perFileName.get(walkFile),
            symFull = rem.join("."),
            symLeaf = rem[rem.length - 1];
        const fullCands = symFull ? (fm?.get(symFull) ?? []).filter(matchKind) : [];
        let cands = fullCands.length ? fullCands : symLeaf ? (fm?.get(symLeaf) ?? []).filter(matchKind) : [];
        if (!cands.length && idx.barrelFileSet.has(walkFile)) {
            const bSyms = barrelSymbolsFor(walkFile, idx);
            const rawBarrel =
                rem.length > 1 ? (bSyms.get(symFull) ?? []) : (bSyms.get(symFull) ?? bSyms.get(symLeaf) ?? []);
            const pb = pickUniqueLuauCandidate(rawBarrel.filter(matchKind));
            if (pb) return { node: pb, moduleFile: pb.path };
        }
        if (!cands.length && (isDirect || !rem.length)) {
            let fallbackKeys;
            if (fromCallArg && !isValueRef) {
                fallbackKeys = [fnode.returnedSymbol].filter(Boolean);
            } else {
                const hasExportedFn =
                    fnode.returnedValue &&
                    [...(fm?.values() ?? [])].some((list) =>
                        list.some((n) => n.exported && (n.kind === "function" || n.kind === "method")),
                    );
                fallbackKeys = [
                    fnode.returnedSymbol,
                    ...(fnode.returnedValue && !hasExportedFn ? [fnode.returnedValue] : []),
                    moduleStem(walkFile),
                    ...(isValueRef ? [] : ["new"]),
                ].filter(Boolean);
            }
            for (const key of fallbackKeys) {
                const hit = (fm?.get(key) ?? []).filter(matchKind);
                if (hit.length) {
                    cands = hit;
                    break;
                }
            }
        }
        const picked = pickUniqueLuauCandidate(cands);
        if (picked || cands.length > 1) return { node: picked, moduleFile: curFile };
        const nextFile = advanceDelegateFile(fnode, walkFile, idx);
        if (!nextFile || nextFile === walkFile) break;
        walkFile = nextFile;
    }
    return { node: null, moduleFile: curFile };
}

function resolveLuauChainTarget(
    startSpec,
    startBarrel,
    fromFile,
    rawChain,
    kinds,
    directModuleCall,
    recvName,
    idx,
    isValueRef = false,
    fromCallArg = false,
) {
    let curFile = null,
        rem = [...(rawChain ?? [])],
        isDirect = directModuleCall;
    if (startBarrel) {
        let explicit = !recvName || idx.barrelTableNames.has(recvName);
        if (rem.length >= 2 && idx.barrelTableNames.has(rem[0])) {
            rem = rem.slice(1);
            explicit = true;
        }
        const routeHit = matchLuauBarrelRoute(rem, idx.barrelRoutes);
        if (routeHit) {
            if (!routeHit.route.spec) return null;
            curFile = resolveSpec(routeHit.route.spec, routeHit.route.fromFile, idx);
            rem = [...(routeHit.route.chain ?? []), ...rem.slice(routeHit.matchedLen)];
            if (!rem.length) isDirect = true;
        } else {
            if (!explicit) return null;
            const bSyms = barrelSymbolsFor(fromFile, idx);
            const rawBarrel =
                rem.length > 1
                    ? (bSyms.get(rem.join(".")) ?? [])
                    : (bSyms.get(rem.join(".")) ?? bSyms.get(rem[rem.length - 1]) ?? []);
            const picked = pickUniqueLuauCandidate(
                rawBarrel.filter((n) => kinds.includes(n.kind) && n.exported && !n.inNestedFn),
            );
            return picked ? { node: picked, moduleFile: picked.path } : null;
        }
    } else if (startSpec) curFile = resolveSpec(startSpec, fromFile, idx);
    if (!curFile || !idx.byId.has(curFile)) return null;
    const preferType = kinds.length === 1 && kinds[0] === "type";
    for (let hop = 0; hop < 5 && rem.length; hop++) {
        let advanced = false;
        for (let len = rem.length; len >= 1; len--) {
            const subTarget = findLuauSubmoduleTarget(
                curFile,
                rem.slice(0, len).join("."),
                idx,
                preferType,
                len < rem.length,
            );
            const nextFile = subTarget?.spec ? resolveSpec(subTarget.spec, subTarget.fromFile, idx) : null;
            if (!nextFile || !idx.byId.has(nextFile)) continue;
            curFile = nextFile;
            rem = [...(subTarget.chain ?? []), ...rem.slice(len)];
            if (!rem.length) isDirect = true;
            advanced = true;
            break;
        }
        if (!advanced) break;
    }
    return lookupLuauSymbolInChainFile(curFile, rem, kinds, isDirect, idx, isValueRef, fromFile, fromCallArg);
}

function resolveLuauSpecialCallEdge(e, idx, factoryClasses, emit, aliasTargets = null) {
    if (e.relation !== "calls" || !e.name) return;
    const sites = e.line,
        callKinds = ["function", "method"];
    if (e.factoryClass) {
        const fm = idx.perFileName.get(factoryClasses.get(e.factoryClass));
        const fn =
            fm &&
            pickUniqueLuauCandidate((fm.get(e.name) ?? fm.get("new") ?? []).filter((n) => callKinds.includes(n.kind)));
        if (fn) emit(e.source, fn.id, "calls", "extracted", false, sites);
        return;
    }
    if (!e.isAliasCall) return;
    if (e.sameFileOnly) {
        const fm = idx.perFileName.get(e.file);
        const local = pickUniqueLuauCandidate((fm?.get(e.name) ?? []).filter((n) => callKinds.includes(n.kind)));
        if (local) {
            emit(e.source, local.id, "calls", "extracted", false, sites);
            if (e.source !== local.id) aliasTargets?.set(e.source, { target: local.id, direct: true });
        }
        return;
    }
    if (e.specifier) {
        const chain = e.chain ?? [e.name];
        const res = resolveLuauChainTarget(e.specifier, false, e.file, chain, callKinds, false, null, idx);
        if (res?.node) {
            emit(e.source, res.node.id, "calls", "extracted", false, sites);
            if (e.source !== res.node.id) {
                const directFile = resolveSpec(e.specifier, e.file, idx);
                const direct = Boolean(directFile && res.node.path === directFile && res.node.name === chain.join("."));
                aliasTargets?.set(e.source, { target: res.node.id, direct });
            }
        }
    }
}

function emitStandaloneLuauTypeLinks(nodes, rawEdges, luauRaw, idx, opts, aliasTargets, emit) {
    const typeRecords = luauRaw.filter((e) => e.types);
    if (!typeRecords.length) return;
    const localResIdx = buildResolutionIndex(nodes, rawEdges, opts);
    localResIdx.luauImportedByFile = idx.directImportsByFile;
    const forward = (source, target, relation, confidence, isType, line) => {
        emit(source, target, relation, confidence, isType, line);
        if (relation !== "calls") return;
        const srcFile = source.split("#")[0];
        let cur = target;
        const seen = new Set([cur]);
        for (let hop = 0; hop < 4; hop++) {
            const entry = aliasTargets.get(cur);
            if (!entry || seen.has(entry.target)) break;
            seen.add(entry.target);
            const hopConf = hop === 0 && entry.direct ? confidence : "interface_dispatch";
            if (srcFile !== entry.target.split("#")[0]) emit(source, entry.target, relation, hopConf, isType, line);
            cur = entry.target;
        }
    };
    linkUses(typeRecords, localResIdx, opts, {
        emit: forward,
        guess: (name, file) => {
            const cands = (idx.methodsByLeaf.get(name) ?? []).filter((n) => n.path === file || n.exported);
            return pickUniqueLuauCandidate(cands);
        },
    });
}

export function resolveLuauEdges(nodes, rawEdges, addEdge, opts = {}, resIdx = null) {
    const luauFileSet = new Set(
        nodes.filter((n) => n.kind === "file" && (n.path.endsWith(".luau") || n.luauMode)).map((n) => n.path),
    );
    const luauRaw = rawEdges.filter((e) => e.file && (e.file.endsWith(".luau") || luauFileSet.has(e.file)));
    if (!luauRaw.length) return;
    const idx = buildLuauResolutionIndex(nodes, opts, luauFileSet),
        factoryClasses = new Map();
    const emit = (source, target, relation, confidence, typeOnly, line) => {
        if (source && target && source !== target)
            addEdge(source, target, relation, confidence, Boolean(typeOnly), line);
    };
    resolveLuauImportsPass(luauRaw, idx, factoryClasses, emit, resIdx);
    const emitsByCh = new Map(),
        listensByCh = new Map();
    for (const e of luauRaw) {
        if (e.relation === "roblox_remote_emit" && e.channel) pushMap(emitsByCh, e.channel, e);
        else if (e.relation === "roblox_remote_listen" && e.channel) pushMap(listensByCh, e.channel, e);
    }
    for (const [ch, emitters] of emitsByCh) {
        const listeners = listensByCh.get(ch);
        if (!listeners?.length) continue;
        const conf = ch.startsWith("@root/") ? "extracted" : "inferred";
        for (const em of emitters) {
            const sites = em.line;
            for (const ls of listeners)
                if (em.file !== ls.file || em.source !== ls.source)
                    emit(em.source, ls.source, "references", conf, false, sites);
        }
    }
    for (const fn of idx.luauFiles) {
        if (!fn?.delegateSpec && !fn?.delegateTarget) continue;
        const base = advanceDelegateFile(fn, fn.path, idx);
        if (base && idx.byId.has(base) && base !== fn.path)
            emit(fn.path, base, "extends", "extracted", false, fn.delegateLine);
    }
    const aliasTargets = new Map();
    for (const e of luauRaw) resolveLuauSpecialCallEdge(e, idx, factoryClasses, emit, aliasTargets);
    if (resIdx) resIdx.luauAliasTargets = aliasTargets;
    else emitStandaloneLuauTypeLinks(nodes, rawEdges, luauRaw, idx, opts, aliasTargets, emit);
}
