import { posix } from "node:path";
import { isTestPath, pushMap, toPosixPath } from "../../util/paths.js";
import { familyOf } from "../languages.js";
import {
    BREADTH_IMPORT_EXT,
    buildImportedFilesClosure,
    C_EXT,
    isLuauModeEdge,
    SWIFT_EXT,
} from "./imports.js";

const MAX_GO_STRUCTURAL_MATCHES = 24;
const SCHEMA_NODE_EXT_RE = /\.(?:proto|graphql|gql|sql)$/i;

function fastPosix(p) {
    return p && p.indexOf("\\") !== -1 ? toPosixPath(p) : p;
}

export function ownerFromMethodId(id) {
    const post = id.includes("#") ? id.split("#")[1] : id;
    const segs = post.split(".");
    return segs.length >= 2 ? segs[segs.length - 2] : undefined;
}

export function cachedFamilyOf(path, resIdx) {
    if (!path)
        return null;
    const map = resIdx?.familyByFile;
    if (map) {
        const hit = map.get(path);
        if (hit !== undefined)
            return hit;
        const computed = familyOf(path);
        map.set(path, computed);
        return computed;
    }
    return familyOf(path);
}

export function cachedReachable(file, candidatePath, resIdx) {
    const from = cachedFamilyOf(file, resIdx);
    if (from === null)
        return true;
    const to = cachedFamilyOf(candidatePath, resIdx);
    return to === null || from === to;
}

export function cachedIsTestPath(path, resIdx) {
    if (!path)
        return false;
    const map = resIdx?.testByFile;
    if (map) {
        const hit = map.get(path);
        if (hit !== undefined)
            return hit;
        const computed = isTestPath(path);
        map.set(path, computed);
        return computed;
    }
    return isTestPath(path);
}

function indexPathSuffixes(map, path) {
    const parts = fastPosix(path).split("/");
    for (let i = 0; i < parts.length; i++)
        pushMap(map, parts.slice(i).join("/"), path);
}

function addTypeHierarchyEdge(typeHierarchy, childName, parentName) {
    if (!childName || !parentName || childName === parentName)
        return;
    let parents = typeHierarchy.parents.get(childName);
    if (!parents)
        typeHierarchy.parents.set(childName, (parents = new Set()));
    parents.add(parentName);
    let children = typeHierarchy.children.get(parentName);
    if (!children)
        typeHierarchy.children.set(parentName, (children = new Set()));
    children.add(childName);
}

function collectGoTypesAndMethods(goNodes) {
    const goInterfaces = new Map();
    const goConcreteMethods = new Map();
    const goConcreteTypes = new Set();
    const goOwnerDir = new Map();
    for (let i = 0; i < goNodes.length; i++) {
        const n = goNodes[i];
        const dir = posix.dirname(fastPosix(n.path));
        if (n.kind === "interface") {
            if (!goInterfaces.has(n.name))
                goInterfaces.set(n.name, new Set());
            goOwnerDir.set(n.name, dir);
        }
        else if (n.kind === "struct" || n.kind === "type") {
            goConcreteTypes.add(n.name);
            goOwnerDir.set(n.name, dir);
        }
        else if (n.kind === "method") {
            const owner = n.owner ?? ownerFromMethodId(n.id);
            if (!owner)
                continue;
            if (!goOwnerDir.has(owner))
                goOwnerDir.set(owner, dir);
            const ifaceMethods = goInterfaces.get(owner);
            if (ifaceMethods) {
                ifaceMethods.add(n.name);
            }
            else {
                let mset = goConcreteMethods.get(owner);
                if (!mset)
                    goConcreteMethods.set(owner, (mset = new Set()));
                mset.add(n.name);
            }
        }
    }
    return { goInterfaces, goConcreteMethods, goConcreteTypes, goOwnerDir };
}

function reconcileGoInterfacesAndConcrete(goInterfaces, goConcreteMethods, goConcreteTypes) {
    for (const [owner, mset] of goConcreteMethods) {
        const ifaceMethods = goInterfaces.get(owner);
        if (ifaceMethods) {
            for (const m of mset)
                ifaceMethods.add(m);
            goConcreteMethods.delete(owner);
        }
        else {
            goConcreteTypes.add(owner);
        }
    }
}

function goConcreteSatisfiesInterface(hasMethods, reqMethods) {
    if (!hasMethods || hasMethods.size < reqMethods.size)
        return false;
    for (const m of reqMethods) {
        if (!hasMethods.has(m))
            return false;
    }
    return true;
}

function indexGoConcreteTypesByMethod(goConcreteTypes, goConcreteMethods) {
    const concreteByMethod = new Map();
    for (const concreteName of goConcreteTypes) {
        const mset = goConcreteMethods.get(concreteName);
        if (!mset)
            continue;
        for (const m of mset) {
            let bucket = concreteByMethod.get(m);
            if (!bucket)
                concreteByMethod.set(m, (bucket = new Set()));
            bucket.add(concreteName);
        }
    }
    return concreteByMethod;
}

function findRarestMethodBucket(reqMethods, concreteByMethod) {
    let rarestBucket = null;
    for (const m of reqMethods) {
        const bucket = concreteByMethod.get(m);
        if (!bucket || bucket.size === 0)
            return null;
        if (!rarestBucket || bucket.size < rarestBucket.size)
            rarestBucket = bucket;
    }
    return rarestBucket;
}

function pickGoInterfaceImplementors(ifaceName, reqMethods, concreteByMethod, goConcreteMethods, goOwnerDir) {
    const rarestBucket = findRarestMethodBucket(reqMethods, concreteByMethod);
    if (!rarestBucket)
        return [];
    const matches = [];
    for (const concreteName of rarestBucket) {
        if (goConcreteSatisfiesInterface(goConcreteMethods.get(concreteName), reqMethods))
            matches.push(concreteName);
    }
    if (matches.length <= MAX_GO_STRUCTURAL_MATCHES)
        return matches;
    const ifaceDir = goOwnerDir.get(ifaceName);
    const samePkg = matches.filter((m) => goOwnerDir.get(m) === ifaceDir);
    if (samePkg.length >= 1 && samePkg.length <= MAX_GO_STRUCTURAL_MATCHES)
        return samePkg;
    return matches.slice(0, MAX_GO_STRUCTURAL_MATCHES);
}

function buildGoStructuralHierarchy(goNodes, typeHierarchy) {
    if (!goNodes || goNodes.length === 0)
        return;
    const { goInterfaces, goConcreteMethods, goConcreteTypes, goOwnerDir } = collectGoTypesAndMethods(goNodes);
    if (goInterfaces.size === 0)
        return;
    reconcileGoInterfacesAndConcrete(goInterfaces, goConcreteMethods, goConcreteTypes);
    const concreteByMethod = indexGoConcreteTypesByMethod(goConcreteTypes, goConcreteMethods);
    for (const [ifaceName, reqMethods] of goInterfaces) {
        if (reqMethods.size === 0)
            continue;
        const picked = pickGoInterfaceImplementors(ifaceName, reqMethods, concreteByMethod, goConcreteMethods, goOwnerDir);
        for (let i = 0; i < picked.length; i++)
            addTypeHierarchyEdge(typeHierarchy, picked[i], ifaceName);
    }
}

export function detectRawEdgeLanguages(rawEdges) {
    let hasGo = false;
    let hasJava = false;
    let hasC = false;
    let hasPhp = false;
    let hasSwift = false;
    let hasRust = false;
    let hasBreadth = false;
    let hasLua = false;
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        let p = e.file;
        if (!p && typeof e.source === "string") {
            const h = e.source.indexOf("#");
            p = h >= 0 ? e.source.slice(0, h) : e.source;
        }
        if (!p)
            continue;
        if (p.endsWith(".go")) hasGo = true;
        else if (p.endsWith(".java") || p.endsWith(".kt") || p.endsWith(".kts")) hasJava = true;
        else if (C_EXT.test(p)) hasC = true;
        else if (p.endsWith(".php")) hasPhp = true;
        else if (SWIFT_EXT.test(p)) hasSwift = true;
        else if (p.endsWith(".rs")) hasRust = true;
        else if (p.endsWith(".lua") || p.endsWith(".luau")) hasLua = true;
        if (BREADTH_IMPORT_EXT.test(p)) hasBreadth = true;
    }
    return { hasGo, hasJava, hasC, hasPhp, hasSwift, hasRust, hasBreadth, hasLua };
}

function indexCFileIncludeDirs(p, resIdx) {
    const incDir = posix.dirname(p);
    if (incDir !== "include" && !incDir.endsWith("/include") && !incDir.includes("/include/"))
        return;
    const idx = incDir.indexOf("/include");
    const rootInc = incDir === "include" ? "include" : incDir.slice(0, idx + "/include".length);
    resIdx.cIncludeDirSet.add(rootInc);
}

function indexRustCrateRootFile(p, resIdx) {
    if (p === "lib.rs" || p === "main.rs") {
        resIdx.rustCrateRoots.push("");
        resIdx.rustCrateRootFiles.add(p);
        return;
    }
    if (p.endsWith("/lib.rs") || p.endsWith("/main.rs") || /^(?:.*\/)?(?:src\/bin|examples|tests)\/[^/]+\.rs$/.test(p)) {
        resIdx.rustCrateRootFiles.add(p);
        resIdx.rustCrateRoots.push(posix.dirname(p));
    }
}

function indexFileResolutionNode(n, resIdx, edgeLangs) {
    const p = fastPosix(n.path);
    if (n.luauMode || p.endsWith(".luau") || p.endsWith(".lua"))
        resIdx.hasLuaNode = true;
    if (p.endsWith(".go"))
        pushMap(resIdx.goFilesByDir, posix.dirname(p), n.id);
    if (edgeLangs.hasJava && (p.endsWith(".java") || p.endsWith(".kt") || p.endsWith(".kts")))
        indexPathSuffixes(resIdx.javaFilesBySuffix, n.id);
    if (edgeLangs.hasC && C_EXT.test(p)) {
        indexPathSuffixes(resIdx.cFilesBySuffix, n.id);
        indexCFileIncludeDirs(p, resIdx);
    }
    if (edgeLangs.hasPhp && p.endsWith(".php"))
        indexPathSuffixes(resIdx.phpFilesBySuffix, n.id);
    if ((edgeLangs.hasBreadth || edgeLangs.hasSwift) && (BREADTH_IMPORT_EXT.test(p) || p.endsWith(".swift"))) {
        indexPathSuffixes(resIdx.breadthFilesBySuffix, n.id);
        pushMap(resIdx.filesByDir, posix.dirname(p), n.id);
    }
    if (edgeLangs.hasRust && p.endsWith(".rs"))
        indexRustCrateRootFile(p, resIdx);
}

export { lookupPerFileNodes } from "./imports.js";

function appendPerFileSymbolIndex(perFileName, n) {
    const curFile = perFileName.get(n.path);
    if (!curFile) {
        perFileName.set(n.path, [n]);
        return;
    }
    if (!Array.isArray(curFile)) {
        pushMap(curFile, n.name, n);
        return;
    }
    curFile.push(n);
    if (curFile.length <= 24)
        return;
    const fileMap = new Map();
    for (let i = 0; i < curFile.length; i++)
        pushMap(fileMap, curFile[i].name, curFile[i]);
    perFileName.set(n.path, fileMap);
}

function indexSymbolMemberAndCallableMaps(n, resIdx) {
    if (n.kind === "method") {
        const owner = n.owner ?? ownerFromMethodId(n.id);
        if (owner) pushMap(resIdx.ownerMethod, `${owner}.${n.name}`, n);
    }
    else if (n.kind === "field" && n.owner) {
        pushMap(resIdx.ownerField, `${n.owner}.${n.name}`, n);
    }
    if (n.kind !== "method" && n.kind !== "function")
        return;
    pushMap(resIdx.callableByName, n.name, n);
    const dotIdx = n.name.lastIndexOf(".");
    if (dotIdx >= 0 && dotIdx + 1 < n.name.length)
        pushMap(resIdx.callableByName, n.name.slice(dotIdx + 1), n);
}

function indexSymbolResolutionNode(n, resIdx) {
    if (n.kind === "interface" || n.kind === "trait")
        resIdx.interfaceTypes.add(n.name);
    if (n.defaultExport || n.name === "default")
        pushMap(resIdx.defaultExportsByFile, n.path, n);
    pushMap(resIdx.globalName, n.name, n);
    appendPerFileSymbolIndex(resIdx.perFileName, n);
    indexSymbolMemberAndCallableMaps(n, resIdx);
    if (Array.isArray(n.typeParams) && n.typeParams.length > 0)
        resIdx.typeParamsByName.set(n.name, n.typeParams);
    if (n.companionName)
        pushMap(resIdx.companionByOwner, n.name, { name: n.companionName, path: n.path });
    if (n.kind === "module" && n.path.endsWith(".cs"))
        pushMap(resIdx.csNamespaceFiles, n.name, n.path);
    if (SCHEMA_NODE_EXT_RE.test(n.path))
        resIdx.schemaNodes.push(n);
}

function indexHierarchyAndReexports(rawEdges, resIdx, hasLua) {
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        if (hasLua && isLuauModeEdge(e, resIdx.byId))
            continue;
        if (e.relation === "extends" && e.name) {
            const ownName = resIdx.byId.get(e.source)?.name;
            if (ownName) {
                pushMap(resIdx.classParents, ownName, e.name);
                addTypeHierarchyEdge(resIdx.typeHierarchy, ownName, e.name);
            }
        }
        else if (e.relation === "implements" && e.name) {
            const ownName = e.ownerName ?? resIdx.byId.get(e.source)?.name;
            if (ownName) {
                addTypeHierarchyEdge(resIdx.typeHierarchy, ownName, e.name);
                if (e.file?.endsWith(".php") || e.file?.endsWith(".rb"))
                    pushMap(resIdx.classTraits, ownName, e.name);
            }
        }
        else if (e.relation === "reexports" && e.specifier) {
            pushMap(resIdx.reexportsByFile, e.source, e);
        }
    }
}

function addConeIdent(referencedNames, raw) {
    if (!raw || typeof raw !== "string")
        return;
    referencedNames.add(raw);
    const dot = raw.lastIndexOf(".");
    if (dot >= 0 && dot + 1 < raw.length) {
        referencedNames.add(raw.slice(dot + 1));
        referencedNames.add(raw.slice(0, dot));
    }
}

function addConeRecvChainIdents(recvChain, referencedNames) {
    if (Array.isArray(recvChain)) {
        for (const step of recvChain) {
            addConeIdent(referencedNames, step?.name);
            addConeIdent(referencedNames, step?.recvType);
        }
        return;
    }
    addConeIdent(referencedNames, recvChain.recvType);
    addConeIdent(referencedNames, recvChain.factoryName);
    addConeIdent(referencedNames, recvChain.factoryOwner);
    if (Array.isArray(recvChain.chain)) {
        for (const step of recvChain.chain)
            addConeIdent(referencedNames, step);
    }
}

function collectConeSymbolFilter(rawEdges, opts) {
    if (!opts?.coneOnly || rawEdges.length > 256)
        return null;
    const contextFiles = new Set(opts.contextPaths ?? []);
    const referencedNames = new Set();
    for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        if (e.file)
            contextFiles.add(e.file);
        if (typeof e.source === "string") {
            const h = e.source.indexOf("#");
            if (h > 0)
                contextFiles.add(e.source.slice(0, h));
        }
        addConeIdent(referencedNames, e.name);
        addConeIdent(referencedNames, e.recvType);
        addConeIdent(referencedNames, e.ownerName);
        addConeIdent(referencedNames, e.factoryName);
        if (e.recvChain)
            addConeRecvChainIdents(e.recvChain, referencedNames);
    }
    return { contextFiles, referencedNames };
}

function symbolMatchesConeFilter(n, filter) {
    if (filter.contextFiles.has(n.path))
        return true;
    if (filter.referencedNames.has(n.name))
        return true;
    if (n.owner && filter.referencedNames.has(n.owner))
        return true;
    if (n.name && n.name.includes(".")) {
        const dot = n.name.lastIndexOf(".");
        if (filter.referencedNames.has(n.name.slice(dot + 1)))
            return true;
    }
    return false;
}

function createEmptyResolutionIndex(opts) {
    return {
        byId: new Map(),
        globalName: new Map(),
        perFileName: new Map(),
        ownerMethod: new Map(),
        ownerField: new Map(),
        callableByName: new Map(),
        goFilesByDir: new Map(),
        javaFilesBySuffix: new Map(),
        cFilesBySuffix: new Map(),
        cIncludeDirSet: new Set(opts.cIncludeDirs ?? []),
        cIncludeDirs: [],
        rustCrateRoots: [...(opts.cargoCrateRoots ?? [])],
        rustCrateRootFiles: new Set(opts.cargoCrateRootFiles ?? []),
        phpFilesBySuffix: new Map(),
        breadthFilesBySuffix: new Map(),
        filesByDir: new Map(),
        defaultExportsByFile: new Map(),
        interfaceTypes: new Set(),
        typeHierarchy: { parents: new Map(), children: new Map() },
        classParents: new Map(),
        classTraits: new Map(),
        reexportsByFile: new Map(),
        hasGoModules: Boolean(opts.goModules?.length),
        importedFilesByFile: null,
        importTargetCache: new Map(),
        rustModTargetCache: new Map(),
        familyByFile: new Map(),
        testByFile: new Map(),
        cHeaderImpls: new Map(),
        csNamespaceFiles: new Map(),
        typeParamsByName: new Map(),
        companionByOwner: new Map(),
        schemaNodes: [],
        hasLuaNode: false,
    };
}

function sortGoFilesByDir(goFilesByDir) {
    for (const files of goFilesByDir.values()) {
        files.sort((a, b) => {
            const at = a.endsWith("_test.go") ? 1 : 0;
            const bt = b.endsWith("_test.go") ? 1 : 0;
            if (at !== bt)
                return at - bt;
            return a < b ? -1 : a > b ? 1 : 0;
        });
    }
}

export function buildResolutionIndex(nodes, rawEdges, opts, edgeLangs = detectRawEdgeLanguages(rawEdges)) {
    const resIdx = createEmptyResolutionIndex(opts);
    const { byId } = resIdx;
    const coneFilter = nodes.length > 512 ? collectConeSymbolFilter(rawEdges, opts) : null;
    const goNodes = edgeLangs.hasGo ? [] : null;
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.kind === "file") {
            byId.set(n.id, n);
            indexFileResolutionNode(n, resIdx, edgeLangs);
        }
        else {
            if (goNodes && n.path?.endsWith(".go"))
                goNodes.push(n);
            if (!coneFilter || symbolMatchesConeFilter(n, coneFilter)) {
                byId.set(n.id, n);
                indexSymbolResolutionNode(n, resIdx);
            }
        }
    }
    if (resIdx.goFilesByDir.size > 0)
        sortGoFilesByDir(resIdx.goFilesByDir);
    if (resIdx.cIncludeDirSet.size > 0)
        resIdx.cIncludeDirs = [...resIdx.cIncludeDirSet].sort();
    if (resIdx.rustCrateRoots.length > 0)
        resIdx.rustCrateRoots = [...new Set(resIdx.rustCrateRoots)].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
    indexHierarchyAndReexports(rawEdges, resIdx, edgeLangs.hasLua || resIdx.hasLuaNode);
    if (goNodes && goNodes.length > 0)
        buildGoStructuralHierarchy(goNodes, resIdx.typeHierarchy);
    resIdx.importedFilesByFile = buildImportedFilesClosure(rawEdges, resIdx, opts, edgeLangs.hasLua || resIdx.hasLuaNode);
    return resIdx;
}
