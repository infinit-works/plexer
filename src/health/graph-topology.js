/**
 * Shared graph normalization, topology construction, entrypoint/dynamic-loader
 * classification, Tarjan SCC, and cross-repo identifier indexing for health checks.
 */
import { basename, extname, posix } from "node:path";
import { WALK_RELATIONS } from "../context/symbol-query.js";
import { spanRange } from "../util/span.js";
import { classifyZone, hasWordToken, SCORED_ZONES, stripCodeLines } from "./zones.js";

export function resolveZone(zoneMap, filePath) {
    if (zoneMap && typeof zoneMap.get === "function" && zoneMap.has(filePath)) {
        return zoneMap.get(filePath);
    }
    if (zoneMap && typeof zoneMap === "object" && !(zoneMap instanceof Map) && zoneMap[filePath]) {
        return zoneMap[filePath];
    }
    return classifyZone(filePath);
}

export function matchesFileFilter(fileFilter, filePath) {
    if (!fileFilter) return true;
    if (typeof fileFilter === "function") return Boolean(fileFilter(filePath));
    if (fileFilter instanceof Set) return fileFilter.has(filePath);
    if (Array.isArray(fileFilter)) return fileFilter.includes(filePath);
    return true;
}

export function escapeRegExp(str) {
    return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const ENTRYPOINT_BASENAME_RE =
    /^(index|main|cli|server|app|mod|lib|init|plugin|setup|__init__|__main__)\.[a-z0-9]+$/i;

export const LIFECYCLE_METHOD_NAMES = new Set([
    "constructor",
    "__init__",
    "__new__",
    "__del__",
    "__repr__",
    "__str__",
    "__len__",
    "__iter__",
    "__enter__",
    "__exit__",
    "__getitem__",
    "__setitem__",
    "__contains__",
    "init",
    "start",
    "stop",
    "destroy",
    "cleanup",
    "dispose",
    "render",
    "mount",
    "unmount",
    "main",
    "setup",
    "teardown",
]);

export const TEST_HOOK_NAMES = new Set([
    "beforeall",
    "afterall",
    "beforeeach",
    "aftereach",
    "before",
    "after",
    "suitesetup",
    "suiteteardown",
    "setupmodule",
    "teardownmodule",
    "setupclass",
    "teardownclass",
    "pytest_configure",
    "pytest_collection_modifyitems",
    "pytest_generate_tests",
    "pytest_runtest_makereport",
    "testmain",
]);

export function isEntrypointPath(relPath, fileSymbols = [], packageEntrypoints = null) {
    const norm = relPath.replace(/\\/g, "/");
    const base = basename(norm);
    if (ENTRYPOINT_BASENAME_RE.test(base)) return true;
    if (norm.startsWith("bin/") || norm.startsWith("cmd/") || norm.startsWith("pages/")) return true;
    if (/^(?:src\/)?cli\//i.test(norm) || /-cli\.[a-z0-9]+$/i.test(base)) return true;
    // Roblox Script / LocalScript entrypoints (`*.server.luau`, `*.client.luau`, `*.plugin.luau`)
    if (/\.(server|client|plugin)\.(luau|lua)$/i.test(base)) return true;
    if (packageEntrypoints && packageEntrypoints.has(norm)) return true;
    if (fileSymbols.some((s) => s.exported && s.name === "main" && s.kind === "function")) return true;
    return false;
}

function posixDirname(relPath) {
    const norm = String(relPath || "").replace(/\\/g, "/");
    const idx = norm.lastIndexOf("/");
    return idx === -1 ? "" : norm.slice(0, idx);
}

function resolvePosixSubdir(baseDir, relSpec) {
    const parts = baseDir ? baseDir.split("/").filter(Boolean) : [];
    for (const seg of String(relSpec || "").split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") parts.pop();
        else parts.push(seg);
    }
    return parts.join("/");
}

function recordDynamicLoaderDir(dirs, loaderFiles, d, mode, loaderNorm) {
    const clean = String(d || "").replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (!clean || clean === ".") return false;
    if (dirs.get(clean) !== "descendants") dirs.set(clean, mode);
    loaderFiles.add(loaderNorm);
    return true;
}

function recordDirectLoaderMatches(activeText, pattern, resolveDir, norm, dirs, loaderFiles) {
    for (const m of activeText.matchAll(pattern)) {
        const targetDir = resolveDir(m);
        if (targetDir === null) continue;
        recordDynamicLoaderDir(dirs, loaderFiles, targetDir, m[m.length - 1] === "GetDescendants" ? "descendants" : "children", norm);
    }
}

function collectAliasedAndChildLoaderDirs(activeText, dir, parentDir, norm, dirs, loaderFiles) {
    for (const m of activeText.matchAll(/\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*script(\.Parent)?\.([A-Za-z0-9_]+)/g)) {
        if (!m[2] && m[3] === "Parent") continue;
        const useMatch = new RegExp(`\\b${escapeRegExp(m[1])}\\s*:\\s*(GetChildren|GetDescendants)\\s*\\(`).exec(activeText);
        if (useMatch) {
            const base = m[2] ? parentDir : dir;
            recordDynamicLoaderDir(dirs, loaderFiles, base ? `${base}/${m[3]}` : m[3], useMatch[1] === "GetDescendants" ? "descendants" : "children", norm);
        }
    }
    const mode = /:GetDescendants\s*\(/.test(activeText) ? "descendants" : "children";
    for (const m of activeText.matchAll(/\bscript(\.Parent)?\s*[:.]\s*(?:FindFirstChild|WaitForChild)\s*\(\s*["']([A-Za-z0-9_]+)["']\s*\)/g)) {
        const base = m[1] ? parentDir : dir;
        recordDynamicLoaderDir(dirs, loaderFiles, base ? `${base}/${m[2]}` : m[2], mode, norm);
    }
}

function collectLuauDynamicLoaderDirs(activeText, dir, parentDir, norm, dirs, loaderFiles) {
    if (!/:\s*(?:GetChildren|GetDescendants)\s*\(/.test(activeText) || !/\brequire\s*\(|\bModuleScript\b/.test(activeText)) {
        return;
    }
    recordDirectLoaderMatches(activeText, /\bscript\.Parent\.([A-Za-z0-9_]+)\s*:\s*(GetChildren|GetDescendants)\s*\(/g, (m) => (parentDir ? `${parentDir}/${m[1]}` : m[1]), norm, dirs, loaderFiles);
    recordDirectLoaderMatches(activeText, /\bscript\.([A-Za-z0-9_]+)\s*:\s*(GetChildren|GetDescendants)\s*\(/g, (m) => (m[1] === "Parent" ? null : dir ? `${dir}/${m[1]}` : m[1]), norm, dirs, loaderFiles);
    recordDirectLoaderMatches(activeText, /\bscript\.Parent\s*:\s*(GetChildren|GetDescendants)\s*\(/g, () => parentDir, norm, dirs, loaderFiles);
    recordDirectLoaderMatches(activeText, /\bscript\s*:\s*(GetChildren|GetDescendants)\s*\(/g, () => dir, norm, dirs, loaderFiles);
    collectAliasedAndChildLoaderDirs(activeText, dir, parentDir, norm, dirs, loaderFiles);
}

function collectJsOrPyDynamicLoaderDirs(activeText, ext, dir, norm, dirs, loaderFiles) {
    if (/\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i.test(ext)) {
        for (const m of activeText.matchAll(/(?:import\.meta\.glob|require\.context)\s*\(\s*["']([^"']+)["']/g)) {
            const prefix = m[1].split("*")[0];
            recordDynamicLoaderDir(dirs, loaderFiles, resolvePosixSubdir(dir, prefix), m[1].includes("**") ? "descendants" : "children", norm);
        }
        if (/\breaddir(?:Sync)?\b/.test(activeText) && /(?:\brequire\s*\(|\bimport\s*\()/.test(activeText)) {
            recordDynamicLoaderDir(dirs, loaderFiles, dir, activeText.includes("recursive") ? "descendants" : "children", norm);
        }
        return;
    }
    if ((ext === ".py" || ext === ".pyw") && /\bimportlib\.import_module\b/.test(activeText) && /(?:\bos\.listdir\b|\bpkgutil\.iter_modules\b|\.r?glob\s*\(|\bos\.walk\b)/.test(activeText)) {
        recordDynamicLoaderDir(dirs, loaderFiles, dir, activeText.includes("rglob") || activeText.includes("os.walk") ? "descendants" : "children", norm);
    }
}

const DYNAMIC_LOADER_HINTS = ["GetChildren", "GetDescendants", "import.meta.glob", "require.context", "readdir", "import_module"];

export function collectDynamicLoaderDirs(fileNodes, readLines) {
    const dirs = new Map();
    const loaderFiles = new Set();
    for (const fNode of fileNodes) {
        const norm = String(fNode.path || "").replace(/\\/g, "/");
        const lines = readLines(fNode.path);
        if (!lines || lines.length === 0) continue;
        const activeText = lines.filter((l) => !/^\s*(?:--|\/\/|#)/.test(l)).join("\n");
        if (!DYNAMIC_LOADER_HINTS.some((h) => activeText.includes(h))) continue;
        const ext = extname(norm).toLowerCase();
        const dir = posixDirname(norm);
        if (ext === ".luau" || ext === ".lua") collectLuauDynamicLoaderDirs(activeText, dir, posixDirname(dir), norm, dirs, loaderFiles);
        else collectJsOrPyDynamicLoaderDirs(activeText, ext, dir, norm, dirs, loaderFiles);
    }
    return { dirs, loaderFiles };
}

export function isDynamicLoaderChild(relPath, loaderInfo) {
    if (!loaderInfo || loaderInfo.dirs.size === 0) return false;
    const norm = String(relPath || "").replace(/\\/g, "/");
    if (loaderInfo.loaderFiles.has(norm)) return false;
    const base = basename(norm);
    const fileDir = posixDirname(norm);
    const grandDir = posixDirname(fileDir);
    for (const [loaderDir, mode] of loaderInfo.dirs.entries()) {
        if (!loaderDir) continue;
        if (mode === "descendants" && norm.startsWith(`${loaderDir}/`)) return true;
        if (fileDir === loaderDir) return true;
        if (/^(?:init|index)\./i.test(base) && grandDir === loaderDir) return true;
    }
    return false;
}

export function isLikelyTestSpecFile(relPath) {
    const norm = relPath.replace(/\\/g, "/");
    const base = basename(norm);
    if (
        /(?:^|\/)(?:run[_-]?tests?|test[_-]?runner|jest\.setup|vitest\.setup|setup[_-]?tests?|conftest|test_?helper|test_?utils?|spec_?helper)(?:\.[a-z0-9]+)+$/i.test(
            norm,
        )
    ) {
        return false;
    }
    return (
        /\.(?:spec|test)\.[a-z0-9]+$/i.test(base) ||
        /^test_[^/]+\.py$/i.test(base) ||
        /_test\.(?:go|py|rs)$/i.test(base) ||
        /(?:Test|Tests|Spec)\.[a-z0-9]+$/.test(base)
    );
}

export function extLangFamily(relPath) {
    const ext = extname(relPath).toLowerCase();
    if (ext === ".luau" || ext === ".lua") return "luau";
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".jsx" || ext === ".ts" || ext === ".mts" || ext === ".cts" || ext === ".tsx") {
        return "js";
    }
    if (ext === ".py" || ext === ".pyw") return "py";
    return ext.replace(/^\./, "") || "other";
}

function popTarjanSccComponent(v, tarjanStack, onStack, sccs) {
    const comp = [];
    while (tarjanStack.length > 0) {
        const w = tarjanStack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
    }
    if (comp.length >= 2) sccs.push(comp.sort());
}

function runTarjanFromRoot(root, adj, state) {
    const { indices, lowlink, onStack, tarjanStack, sccs } = state;
    const callStack = [{ v: root, neighbors: adj.get(root) || [], ni: 0 }];
    indices.set(root, state.index);
    lowlink.set(root, state.index);
    state.index += 1;
    tarjanStack.push(root);
    onStack.add(root);

    while (callStack.length > 0) {
        const frame = callStack[callStack.length - 1];
        const { v, neighbors } = frame;
        if (frame.ni < neighbors.length) {
            const w = neighbors[frame.ni++];
            if (!indices.has(w)) {
                indices.set(w, state.index);
                lowlink.set(w, state.index);
                state.index += 1;
                tarjanStack.push(w);
                onStack.add(w);
                callStack.push({ v: w, neighbors: adj.get(w) || [], ni: 0 });
            } else if (onStack.has(w)) {
                lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
            }
            continue;
        }
        if (lowlink.get(v) === indices.get(v)) popTarjanSccComponent(v, tarjanStack, onStack, sccs);
        callStack.pop();
        if (callStack.length > 0) {
            const parent = callStack[callStack.length - 1].v;
            lowlink.set(parent, Math.min(lowlink.get(parent), lowlink.get(v)));
        }
    }
}

/**
 * Iterative Tarjan's Strongly Connected Components algorithm for finding multi-hop file/dir cycles.
 */
export function findStronglyConnectedComponents(adj) {
    const state = {
        index: 0,
        indices: new Map(),
        lowlink: new Map(),
        onStack: new Set(),
        tarjanStack: [],
        sccs: [],
    };
    for (const root of adj.keys()) {
        if (!state.indices.has(root)) runTarjanFromRoot(root, adj, state);
    }
    return state.sccs;
}

function normalizeGraphEdge(e) {
    return {
        ...e,
        source: e.source ?? e.from ?? e.fromFile,
        target: e.target ?? e.to ?? e.toFile,
        relation: e.relation || "imports",
    };
}

function flattenGraphFileNodes(files) {
    const nodes = [];
    for (const f of files || []) {
        nodes.push({
            id: f.id ?? f.path,
            kind: "file",
            path: f.path,
            name: basename(f.path || ""),
            lineCount: f.lineCount,
        });
        for (const sym of f.symbols || []) {
            nodes.push({
                ...sym,
                id: sym.id ?? `${f.path}::${sym.name}`,
                kind: sym.kind || "function",
                path: sym.path || f.path,
                exported: Boolean(sym.exported ?? sym.isExported),
            });
        }
    }
    return nodes;
}

export function normalizeGraphShape(graph) {
    if (!graph) return { nodes: [], edges: [] };
    if (graph._normalizedForHealth && Array.isArray(graph.nodes) && Array.isArray(graph.edges)) {
        return graph;
    }
    const edges = (graph.edges || []).map(normalizeGraphEdge);
    const nodes = Array.isArray(graph.nodes) ? graph.nodes : flattenGraphFileNodes(graph.files);
    const out = { ...graph, nodes, edges };
    Object.defineProperty(out, "_normalizedForHealth", { value: true, enumerable: false });
    return out;
}

function addTopologySetEntry(map, k, v) {
    let s = map.get(k);
    if (!s) {
        s = new Set();
        map.set(k, s);
    }
    s.add(v);
}

function recordTopologyImportEdge(edge, nodeById, fileImportIn, fileImportOut, runtimeFileImportOut) {
    const srcNode = nodeById.get(edge.source);
    const tgtNode = nodeById.get(edge.target);
    if (!srcNode || !tgtNode || srcNode.path === tgtNode.path) return;
    addTopologySetEntry(fileImportIn, tgtNode.path, srcNode.path);
    if (edge.confidence === "inferred") return;
    addTopologySetEntry(fileImportOut, srcNode.path, tgtNode.path);
    if (edge.typeOnly !== true) addTopologySetEntry(runtimeFileImportOut, srcNode.path, tgtNode.path);
}

export function buildGraphCheckTopology(rawGraph) {
    const graph = normalizeGraphShape(rawGraph);
    const nodeById = new Map();
    const symbolsByFile = new Map();
    const fileNodes = [];
    for (const node of graph.nodes) {
        nodeById.set(node.id, node);
        if (node.kind === "file") {
            fileNodes.push(node);
        } else {
            let list = symbolsByFile.get(node.path);
            if (!list) {
                list = [];
                symbolsByFile.set(node.path, list);
            }
            list.push(node);
        }
    }
    const incomingByTarget = new Map();
    const outgoingBySource = new Map();
    const fileImportOut = new Map();
    const runtimeFileImportOut = new Map();
    const fileImportIn = new Map();
    for (const edge of graph.edges) {
        if (!WALK_RELATIONS.has(edge.relation)) continue;
        addTopologySetEntry(incomingByTarget, edge.target, edge.source);
        addTopologySetEntry(outgoingBySource, edge.source, edge.target);
        if (edge.relation === "imports") {
            recordTopologyImportEdge(edge, nodeById, fileImportIn, fileImportOut, runtimeFileImportOut);
        }
    }
    return {
        nodeById,
        symbolsByFile,
        fileNodes,
        incomingByTarget,
        outgoingBySource,
        fileImportOut,
        runtimeFileImportOut,
        fileImportIn,
        fileComplexity: new Map(),
    };
}

/**
 * Build an undirected file adjacency map (`Map<filePath, Set<filePath>>`) across scored files.
 * Used by `computeWorkLanes` to partition open findings into non-overlapping parallel subagent lanes.
 */
export function buildUndirectedFileAdjacency(rawGraph, zoneMap = null) {
    const graph = normalizeGraphShape(rawGraph);
    const nodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));
    const adj = new Map();
    for (const n of graph.nodes || []) {
        if (n.kind !== "file" || !n.path) continue;
        const z = resolveZone(zoneMap, n.path);
        if (!SCORED_ZONES.has(z)) continue;
        adj.set(n.path, new Set());
    }
    for (const e of graph.edges || []) {
        if (!WALK_RELATIONS.has(e.relation)) continue;
        const sNode = nodeById.get(e.source);
        const tNode = nodeById.get(e.target);
        const sPath = sNode?.path || (adj.has(e.source) ? e.source : null);
        const tPath = tNode?.path || (adj.has(e.target) ? e.target : null);
        if (!sPath || !tPath || sPath === tPath) continue;
        if (!adj.has(sPath) || !adj.has(tPath)) continue;
        adj.get(sPath).add(tPath);
        adj.get(tPath).add(sPath);
    }
    return adj;
}

const PURE_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const IDENT_TOKEN_SCAN_RE = /(?<![A-Za-z0-9_$])[A-Za-z_$][A-Za-z0-9_$]*/g;

export function getStrippedLinesForFile(filePath, readLines, repoState = null) {
    if (repoState?.strippedByFile?.has(filePath)) {
        return repoState.strippedByFile.get(filePath);
    }
    const raw = readLines(filePath) || [];
    const stripped = stripCodeLines(raw, { relPath: filePath });
    if (repoState) {
        if (!repoState.strippedByFile) repoState.strippedByFile = new Map();
        repoState.strippedByFile.set(filePath, stripped);
    }
    return stripped;
}

function buildRepoIdentifierIndex(allFileNodes, readLines, repoState = null) {
    const index = new Map();
    for (const fNode of allFileNodes || []) {
        if (!fNode.path) continue;
        const fLines = getStrippedLinesForFile(fNode.path, readLines, repoState);
        const fileTokens = new Set();
        for (const strippedLine of fLines) {
            if (!strippedLine) continue;
            const matches = strippedLine.match(IDENT_TOKEN_SCAN_RE);
            if (!matches) continue;
            for (let i = 0; i < matches.length; i++) {
                fileTokens.add(matches[i]);
            }
        }
        for (const tok of fileTokens) {
            let paths = index.get(tok);
            if (!paths) {
                paths = new Set();
                index.set(tok, paths);
            }
            paths.add(fNode.path);
        }
    }
    return index;
}

function stripExtForModuleMatch(p) {
    return String(p || "").replace(/\\/g, "/").replace(/\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|luau|lua|py|pyi)$/i, "");
}

function specifierMatchesTargetFile(impPath, spec, selfPath) {
    if (!selfPath || !spec) return true;
    const normSelf = stripExtForModuleMatch(selfPath);
    if (spec.startsWith(".")) {
        const resolved = stripExtForModuleMatch(posix.normalize(posix.join(posix.dirname(impPath.replace(/\\/g, "/")), spec)));
        return (
            resolved === normSelf ||
            `${resolved}/index` === normSelf ||
            `${resolved}/init` === normSelf ||
            `${resolved}/__init__` === normSelf
        );
    }
    return normSelf === stripExtForModuleMatch(spec);
}

function lineHasStarReexportOrUsedNamespace(rawLine, strippedLines, lineIdx, impPath, selfPath) {
    if (!rawLine.includes("*")) return false;
    const reexportMatch = /\bexport\s+\*\s+from\s+["']([^"']+)["']/.exec(rawLine);
    if (reexportMatch && specifierMatchesTargetFile(impPath, reexportMatch[1], selfPath)) return true;
    const nsMatch = /\bimport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["']([^"']+)["']/.exec(rawLine);
    if (!nsMatch || !specifierMatchesTargetFile(impPath, nsMatch[2], selfPath)) return false;
    const nsIdent = nsMatch[1];
    return strippedLines.some((l, idx) => idx !== lineIdx && l && hasWordToken(l, nsIdent));
}

function hasImporterReferenceOrStarReexport(shortName, importers, readLines, selfPath = null, repoState = null) {
    if (!importers || importers.size === 0) return false;
    for (const impPath of importers) {
        const rawLines = readLines(impPath) || [];
        const strippedLines = getStrippedLinesForFile(impPath, readLines, repoState);
        for (let i = 0; i < strippedLines.length; i++) {
            const stripped = strippedLines[i];
            if (!stripped) continue;
            if (stripped.includes(shortName) && hasWordToken(stripped, shortName)) return true;
            if (lineHasStarReexportOrUsedNamespace(rawLines[i] || "", strippedLines, i, impPath, selfPath)) {
                return true;
            }
        }
    }
    return false;
}

function fileContainsWordToken(filePath, shortName, readLines, repoState = null) {
    const fLines = getStrippedLinesForFile(filePath, readLines, repoState);
    for (const strippedLine of fLines) {
        if (strippedLine && strippedLine.includes(shortName) && hasWordToken(strippedLine, shortName)) return true;
    }
    return false;
}

export function isSymbolReferencedAcrossRepo(shortName, importers, repoState, selfPath) {
    const { allFileNodes, readLines } = repoState;
    if (!readLines || !shortName) return false;
    if (hasImporterReferenceOrStarReexport(shortName, importers, readLines, selfPath, repoState)) return true;
    if (PURE_IDENT_RE.test(shortName)) {
        if (!repoState.tokenIndex) {
            repoState.tokenIndex = buildRepoIdentifierIndex(allFileNodes, readLines, repoState);
        }
        const candidatePaths = repoState.tokenIndex.get(shortName);
        if (!candidatePaths || candidatePaths.size === 0) return false;
        for (const filePath of candidatePaths) {
            if (filePath !== selfPath && !(importers && importers.has(filePath)) && fileContainsWordToken(filePath, shortName, readLines, repoState)) {
                return true;
            }
        }
        return false;
    }
    for (const fNode of allFileNodes || []) {
        if (fNode.path && fNode.path !== selfPath && !(importers && importers.has(fNode.path)) && fileContainsWordToken(fNode.path, shortName, readLines, repoState)) {
            return true;
        }
    }
    return false;
}

/**
 * Helper to validate `spanRange` safely without repeating null checks.
 */
export function safeSpanRange(span) {
    return spanRange(span);
}

/** Extract the top-level parameter string inside the first balanced `(...)` of a function signature. */
export function extractBalancedSignatureParams(lines, startLine, fallbackSig = "") {
    if (!startLine || startLine < 1 || startLine > lines.length) {
        const m = /\(([\s\S]*?)\)/.exec(fallbackSig);
        return m ? m[1] : null;
    }
    const maxEnd = Math.min(lines.length, startLine + 7);
    const joined = lines.slice(startLine - 1, maxEnd).join(" ");
    const openIdx = joined.indexOf("(");
    if (openIdx === -1) return null;
    let depth = 0;
    for (let i = openIdx; i < joined.length; i++) {
        const ch = joined[i];
        if (ch === "(") depth += 1;
        else if (ch === ")") {
            depth -= 1;
            if (depth === 0) return joined.slice(openIdx + 1, i);
        }
    }
    return null;
}
