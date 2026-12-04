/**
 * Shared graph normalization, topology construction, entrypoint/dynamic-loader
 * classification, Tarjan SCC, and cross-repo identifier indexing for health checks.
 */
import { basename, extname, posix } from "node:path";
import { WALK_RELATIONS } from "../context/symbol-query.js";
import { NON_CODE_FILE_NODE_KINDS } from "../util/fs.js";
import { getCachedFileEntry, setCachedFileEntry, statRepoFileFast } from "./incremental.js";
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
    if (!fileFilter || !filePath || filePath === "repo") return true;
    const norm = String(filePath).replace(/\\/g, "/").replace(/^\.\//, "");
    if (typeof fileFilter === "function") return Boolean(fileFilter(norm));
    const set =
        fileFilter instanceof Set
            ? fileFilter
            : Array.isArray(fileFilter)
              ? new Set(fileFilter)
              : null;
    if (!set || set.size === 0) return true;
    if (set.has(norm) || set.has(filePath)) return true;
    for (const entry of set) {
        const clean = String(entry).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
        if (clean && (norm === clean || norm.startsWith(`${clean}/`))) return true;
    }
    return false;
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

function hasNearbyPattern(lines, centerIdx, re, windowRadius = 25) {
    const start = Math.max(0, centerIdx - windowRadius);
    const end = Math.min(lines.length, centerIdx + windowRadius + 1);
    for (let k = start; k < end; k++) {
        if (lines[k] && re.test(lines[k])) return true;
    }
    return false;
}

const LUAU_DYNAMIC_REQ_RE = /\brequire\s*\(|\bModuleScript\b/;
const JS_DYNAMIC_LOAD_RE = /\brequire\s*\(|\bimport\s*\(/;
const JS_READDIR_RE = /\breaddir(?:Sync)?\s*\(/;
const PY_DYNAMIC_ITER_RE = /(?:\bos\.listdir\b|\bpkgutil\.iter_modules\b|\.r?glob\s*\(|\bos\.walk\b)/;

function luauLineHasNearbyLoader(codeLines, rawCommentStrippedLines, lineIdx) {
    const start = Math.max(0, lineIdx - 8);
    const end = Math.min(codeLines.length, lineIdx + 25);
    for (let k = start; k < end; k++) {
        const c = codeLines[k] || "";
        const r = rawCommentStrippedLines[k] || "";
        if (/\brequire\s*\(/.test(c) || /:IsA\s*\(\s*["']ModuleScript["']\s*\)/.test(r)) return true;
    }
    return false;
}

function extractLuauAliasOnLine(code, line, dir, parentDir) {
    let m = /\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*script(\.Parent)?\.([A-Za-z0-9_]+)\b/.exec(code);
    if (m && (m[2] || m[3] !== "Parent")) {
        const base = m[2] ? parentDir : dir;
        return [m[1], base ? `${base}/${m[3]}` : m[3]];
    }
    m = /\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*script(\.Parent)?\s*(?:$|;)/.exec(code);
    if (m) return [m[1], m[2] ? parentDir : dir];
    m = /\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*script(\.Parent)?\s*[:.]\s*(?:FindFirstChild|WaitForChild)\s*\(\s*["']([A-Za-z0-9_]+)["']\s*\)/.exec(line);
    if (m) {
        const base = m[2] ? parentDir : dir;
        return [m[1], base ? `${base}/${m[3]}` : m[3]];
    }
    return null;
}

function collectLuauAliasMap(codeLines, commentStrippedLines, dir, parentDir) {
    const aliasToDir = new Map();
    for (let i = 0; i < commentStrippedLines.length; i++) {
        const pair = extractLuauAliasOnLine(codeLines[i] || "", commentStrippedLines[i] || "", dir, parentDir);
        if (pair) aliasToDir.set(pair[0], pair[1]);
    }
    return aliasToDir;
}

function luauLoaderMode(methodName) {
    return methodName === "GetDescendants" ? "descendants" : "children";
}

function recordDirectLuauScriptLoaders(code, line, dir, parentDir, norm, dirs, loaderFiles) {
    let matched = false;
    for (const m of code.matchAll(/\bscript\.Parent\.([A-Za-z0-9_]+)\s*:\s*(GetChildren|GetDescendants)\s*\(/g)) {
        recordDynamicLoaderDir(dirs, loaderFiles, parentDir ? `${parentDir}/${m[1]}` : m[1], luauLoaderMode(m[2]), norm);
        matched = true;
    }
    for (const m of code.matchAll(/\bscript\.([A-Za-z0-9_]+)\s*:\s*(GetChildren|GetDescendants)\s*\(/g)) {
        if (m[1] === "Parent") continue;
        recordDynamicLoaderDir(dirs, loaderFiles, dir ? `${dir}/${m[1]}` : m[1], luauLoaderMode(m[2]), norm);
        matched = true;
    }
    for (const m of code.matchAll(/\bscript\.Parent\s*:\s*(GetChildren|GetDescendants)\s*\(/g)) {
        recordDynamicLoaderDir(dirs, loaderFiles, parentDir, luauLoaderMode(m[1]), norm);
        matched = true;
    }
    for (const m of code.matchAll(/\bscript\s*:\s*(GetChildren|GetDescendants)\s*\(/g)) {
        recordDynamicLoaderDir(dirs, loaderFiles, dir, luauLoaderMode(m[1]), norm);
        matched = true;
    }
    for (const m of line.matchAll(/\bscript(\.Parent)?\s*[:.]\s*(?:FindFirstChild|WaitForChild)\s*\(\s*["']([A-Za-z0-9_]+)["']\s*\)\s*:\s*(GetChildren|GetDescendants)\s*\(/g)) {
        const base = m[1] ? parentDir : dir;
        recordDynamicLoaderDir(dirs, loaderFiles, base ? `${base}/${m[2]}` : m[2], luauLoaderMode(m[3]), norm);
        matched = true;
    }
    return matched;
}

function recordAliasLuauScriptLoaders(code, aliasToDir, norm, dirs, loaderFiles) {
    for (const m of code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(GetChildren|GetDescendants)\s*\(/g)) {
        const targetDir = aliasToDir.get(m[1]);
        if (targetDir) recordDynamicLoaderDir(dirs, loaderFiles, targetDir, luauLoaderMode(m[2]), norm);
    }
}

function collectLuauDynamicLoaderDirs(codeLines, commentStrippedLines, dir, parentDir, norm, dirs, loaderFiles) {
    if (!/:\s*(?:GetChildren|GetDescendants)\s*\(/.test(codeLines.join("\n"))) return;
    if (!LUAU_DYNAMIC_REQ_RE.test(commentStrippedLines.join("\n"))) return;
    const aliasToDir = collectLuauAliasMap(codeLines, commentStrippedLines, dir, parentDir);

    for (let i = 0; i < codeLines.length; i++) {
        const code = codeLines[i] || "";
        if (!/:\s*(?:GetChildren|GetDescendants)\s*\(/.test(code)) continue;
        if (!luauLineHasNearbyLoader(codeLines, commentStrippedLines, i)) continue;
        const matchedDirect = recordDirectLuauScriptLoaders(code, commentStrippedLines[i] || "", dir, parentDir, norm, dirs, loaderFiles);
        if (!matchedDirect) recordAliasLuauScriptLoaders(code, aliasToDir, norm, dirs, loaderFiles);
    }
}

function isRecursiveReaddirFlow(codeLines, readdirIdx) {
    const callSlice = codeLines.slice(readdirIdx, Math.min(codeLines.length, readdirIdx + 3)).join(" ");
    if (/\breaddir(?:Sync)?\s*\([^)]*\{[^}]*\brecursive\s*:\s*true\b/.test(callSlice)) return true;
    // Check if inside a function that recursively invokes itself on subdirectories
    for (let k = Math.max(0, readdirIdx - 12); k <= readdirIdx; k++) {
        const fnM = /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(codeLines[k] || "");
        if (!fnM) continue;
        const fnName = fnM[1];
        const bodyEnd = Math.min(codeLines.length, readdirIdx + 25);
        const bodyText = codeLines.slice(readdirIdx, bodyEnd).join("\n");
        if (/\bisDirectory\s*\(/.test(bodyText) && new RegExp(`\\b${escapeRegExp(fnName)}\\s*\\(`).test(bodyText)) {
            return true;
        }
    }
    return false;
}

function collectJsDynamicLoaderDirs(codeLines, commentStrippedLines, dir, norm, dirs, loaderFiles) {
    const subDirRe = /\breaddir(?:Sync)?\s*\(\s*(?:(?:path\.)?join\s*\(\s*[^,]+,\s*["']([^"']+)["']|["']((?:\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)["'])/;
    for (let i = 0; i < codeLines.length; i++) {
        const code = codeLines[i] || "";
        const line = commentStrippedLines[i] || "";
        if (/\b(?:import\.meta\.glob|require\.context)\s*\(/.test(code)) {
            for (const m of line.matchAll(/(?:import\.meta\.glob|require\.context)\s*\(\s*["']([^"']+)["']/g)) {
                recordDynamicLoaderDir(dirs, loaderFiles, resolvePosixSubdir(dir, m[1].split("*")[0]), m[1].includes("**") ? "descendants" : "children", norm);
            }
        }
        if (!JS_READDIR_RE.test(code) || !hasNearbyPattern(codeLines, i, JS_DYNAMIC_LOAD_RE, 25)) continue;
        const subM = subDirRe.exec(line);
        const targetDir = subM ? resolvePosixSubdir(dir, subM[1] || subM[2]) : dir;
        recordDynamicLoaderDir(dirs, loaderFiles, targetDir, isRecursiveReaddirFlow(codeLines, i) ? "descendants" : "children", norm);
    }
}

function collectPyDynamicLoaderDirs(codeLines, dir, norm, dirs, loaderFiles) {
    for (let i = 0; i < codeLines.length; i++) {
        const code = codeLines[i] || "";
        if (!/\bimport_module\s*\(/.test(code) || !hasNearbyPattern(codeLines, i, PY_DYNAMIC_ITER_RE, 25)) continue;
        const win = codeLines.slice(Math.max(0, i - 25), Math.min(codeLines.length, i + 25)).join("\n");
        recordDynamicLoaderDir(dirs, loaderFiles, dir, /\b(?:rglob|os\.walk)\b/.test(win) ? "descendants" : "children", norm);
    }
}

function collectJsOrPyDynamicLoaderDirs(codeLines, commentStrippedLines, ext, dir, norm, dirs, loaderFiles) {
    if (/\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i.test(ext)) {
        collectJsDynamicLoaderDirs(codeLines, commentStrippedLines, dir, norm, dirs, loaderFiles);
    } else if (ext === ".py" || ext === ".pyw") {
        collectPyDynamicLoaderDirs(codeLines, dir, norm, dirs, loaderFiles);
    }
}

const DYNAMIC_LOADER_HINTS = ["GetChildren", "GetDescendants", "import.meta.glob", "require.context", "readdir", "import_module"];
const GRAPH_LOADER_REF_KINDS = new Set(["dynamic_loader", "dynamic_loader_recursive", "code_dir_io", "go_embed"]);

function consumeGraphDynamicLoaderEdges(repoState, dirs, loaderFiles) {
    const graphEdges = repoState?.artifactEdges ?? repoState?.graph?.edges ?? null;
    if (!Array.isArray(graphEdges)) return;
    for (let i = 0; i < graphEdges.length; i++) {
        const e = graphEdges[i];
        if (!e || e.relation !== "asset_link" || e.broken === true || e.meta?.broken === true) continue;
        const refKind = e.refKind ?? e.meta?.refKind;
        if (!GRAPH_LOADER_REF_KINDS.has(refKind)) continue;
        const tgt = String(e.target || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
        const src = String(e.source || "").replace(/\\/g, "/").replace(/^\.\//, "");
        if (!tgt || !src || extname(tgt)) continue;
        recordDynamicLoaderDir(dirs, loaderFiles, tgt, refKind === "dynamic_loader_recursive" ? "descendants" : "children", src);
    }
}

function linesContainLoaderHint(lines) {
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l && DYNAMIC_LOADER_HINTS.some((h) => l.includes(h))) return true;
    }
    return false;
}

function applyCachedDynamicLoaderEntry(cached, norm, dirs, loaderFiles) {
    if (cached.isLoader) loaderFiles.add(norm);
    for (const [d, mode] of cached.dirs || []) {
        recordDynamicLoaderDir(dirs, loaderFiles, d, mode, norm);
    }
}

function scanFileForDynamicLoaders(fNode, norm, lines, readLines, repoState) {
    const localDirs = new Map();
    const localLoaders = new Set();
    const codeLines = getStrippedLinesForFile(fNode.path, readLines, repoState);
    if (!DYNAMIC_LOADER_HINTS.some((h) => codeLines.join("\n").includes(h))) {
        return { localDirs, localLoaders };
    }
    const commentStrippedLines = stripCodeLines(lines, { relPath: norm, preserveStrings: true });
    const ext = extname(norm).toLowerCase();
    const dir = posixDirname(norm);
    if (ext === ".luau" || ext === ".lua") {
        collectLuauDynamicLoaderDirs(codeLines, commentStrippedLines, dir, posixDirname(dir), norm, localDirs, localLoaders);
    } else {
        collectJsOrPyDynamicLoaderDirs(codeLines, commentStrippedLines, ext, dir, norm, localDirs, localLoaders);
    }
    return { localDirs, localLoaders };
}

function collectDynamicLoaderDirsForFile(fNode, readLines, repoState, scanCache, rootDir, dirs, loaderFiles) {
    const norm = String(fNode.path || "").replace(/\\/g, "/");
    const useCache = Boolean(scanCache && rootDir);
    const fileHash = useCache ? fNode.body_hash || repoState?.fileHashes?.get(fNode.path) || null : null;
    const fileStat = useCache ? statRepoFileFast(rootDir, fNode.path) : null;
    const canCache = useCache && Boolean(fileHash || fileStat);
    const cached = canCache ? getCachedFileEntry(scanCache, fNode.path, "dynloader", fileHash, fileStat) : null;
    if (cached && typeof cached === "object") {
        applyCachedDynamicLoaderEntry(cached, norm, dirs, loaderFiles);
        return;
    }
    const lines = readLines(fNode.path);
    if (!lines || lines.length === 0) return;
    if (!linesContainLoaderHint(lines)) {
        if (canCache) setCachedFileEntry(scanCache, fNode.path, "dynloader", fileHash, fileStat, { dirs: [], isLoader: false });
        return;
    }
    const { localDirs, localLoaders } = scanFileForDynamicLoaders(fNode, norm, lines, readLines, repoState);
    for (const [d, mode] of localDirs.entries()) recordDynamicLoaderDir(dirs, loaderFiles, d, mode, norm);
    if (canCache) {
        setCachedFileEntry(scanCache, fNode.path, "dynloader", fileHash, fileStat, {
            dirs: [...localDirs.entries()],
            isLoader: localLoaders.has(norm),
        });
    }
}

export function collectDynamicLoaderDirs(fileNodes, readLines, repoState = null) {
    const dirs = new Map();
    const loaderFiles = new Set();
    consumeGraphDynamicLoaderEdges(repoState, dirs, loaderFiles);

    const scanCache = repoState?.scanCache || null;
    const rootDir = repoState?.rootDir || null;
    for (const fNode of fileNodes) {
        collectDynamicLoaderDirsForFile(fNode, readLines, repoState, scanCache, rootDir, dirs, loaderFiles);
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

/**
 * Reconstruct an actual directed cycle path inside an SCC `comp` using BFS over `adj`,
 * rather than printing nodes in arbitrary alphabetical order.
 */
export function reconstructDirectedCycle(comp, adj) {
    if (!Array.isArray(comp) || comp.length < 2) return comp || [];
    const compSet = new Set(comp);
    const start = comp[0];
    const startNeighbors = [...(adj.get(start) || [])].filter((n) => n !== start && compSet.has(n)).sort();
    if (startNeighbors.length === 0) return comp;

    // BFS from each out-neighbor of `start` back to `start` inside `compSet`
    const parent = new Map();
    const queue = [];
    for (const nb of startNeighbors) {
        parent.set(nb, start);
        queue.push(nb);
    }
    let head = 0;
    let foundEnd = null;
    while (head < queue.length && foundEnd === null) {
        const cur = queue[head++];
        const nexts = [...(adj.get(cur) || [])].filter((n) => compSet.has(n)).sort();
        for (const nxt of nexts) {
            if (nxt === start) {
                foundEnd = cur;
                break;
            }
            if (!parent.has(nxt)) {
                parent.set(nxt, cur);
                queue.push(nxt);
            }
        }
    }
    if (!foundEnd) return comp;
    const rev = [];
    let cur = foundEnd;
    let guard = comp.length + 2;
    while (cur !== start && guard-- > 0) {
        rev.push(cur);
        cur = parent.get(cur);
        if (!cur) return comp;
    }
    rev.push(start);
    rev.reverse();
    return rev;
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

export const ARTIFACT_NODE_KINDS = NON_CODE_FILE_NODE_KINDS;
export const ARTIFACT_EDGE_RELATIONS = new Set(["doc_link", "manifest_link", "workflow_link", "asset_link"]);
export const LIVE_ARTIFACT_EDGE_RELATIONS = new Set(["manifest_link", "workflow_link", "asset_link"]);

export function isArtifactNode(node) {
    return Boolean(node && (node.artifact === true || ARTIFACT_NODE_KINDS.has(node.kind)));
}

function partitionGraphNodes(nodes) {
    const nodeById = new Map();
    const symbolsByFile = new Map();
    const fileNodes = [];
    const artifactNodes = [];
    for (const node of nodes) {
        nodeById.set(node.id, node);
        if (isArtifactNode(node)) {
            artifactNodes.push(node);
        } else if (node.kind === "file") {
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
    return { nodeById, symbolsByFile, fileNodes, artifactNodes };
}

function recordArtifactEdgeTopology(edge, nodeById, artifactEdges, artifactLiveTargets) {
    artifactEdges.push(edge);
    const isBroken = edge.broken === true || edge.meta?.broken === true;
    if (!LIVE_ARTIFACT_EDGE_RELATIONS.has(edge.relation) || isBroken) return;
    const tgtNode = nodeById.get(edge.target);
    const tgtPath = String(tgtNode?.path || edge.target || "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (tgtPath) artifactLiveTargets.add(tgtPath);
}

export function buildGraphCheckTopology(rawGraph) {
    const graph = normalizeGraphShape(rawGraph);
    const { nodeById, symbolsByFile, fileNodes, artifactNodes } = partitionGraphNodes(graph.nodes);
    const incomingByTarget = new Map();
    const outgoingBySource = new Map();
    const fileImportOut = new Map();
    const runtimeFileImportOut = new Map();
    const fileImportIn = new Map();
    const artifactEdges = [];
    const artifactLiveTargets = new Set();

    for (const edge of graph.edges) {
        if (ARTIFACT_EDGE_RELATIONS.has(edge.relation)) {
            recordArtifactEdgeTopology(edge, nodeById, artifactEdges, artifactLiveTargets);
            continue;
        }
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
        artifactNodes,
        artifactEdges,
        artifactLiveTargets,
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

function scanFileIdentifierTokens(filePath, readLines, repoState) {
    const fLines = getStrippedLinesForFile(filePath, readLines, repoState);
    const tokSet = new Set();
    for (const strippedLine of fLines) {
        if (!strippedLine) continue;
        const matches = strippedLine.match(IDENT_TOKEN_SCAN_RE);
        if (!matches) continue;
        for (let i = 0; i < matches.length; i++) tokSet.add(matches[i]);
    }
    return [...tokSet];
}

function getOrBuildFileIdentifierTokens(fNode, readLines, repoState, scanCache, rootDir) {
    const useCache = Boolean(scanCache && rootDir);
    const fileHash = useCache ? fNode.body_hash || repoState?.fileHashes?.get(fNode.path) || null : null;
    const fileStat = useCache ? statRepoFileFast(rootDir, fNode.path) : null;
    const canCache = useCache && Boolean(fileHash || fileStat);
    if (canCache) {
        const cached = getCachedFileEntry(scanCache, fNode.path, "tokens", fileHash, fileStat);
        if (cached && Array.isArray(cached.items)) return cached.items;
    }
    const tokens = scanFileIdentifierTokens(fNode.path, readLines, repoState);
    if (canCache) setCachedFileEntry(scanCache, fNode.path, "tokens", fileHash, fileStat, { items: tokens });
    return tokens;
}

function buildRepoIdentifierIndex(allFileNodes, readLines, repoState = null) {
    const index = new Map();
    const scanCache = repoState?.scanCache || null;
    const rootDir = repoState?.rootDir || null;
    for (const fNode of allFileNodes || []) {
        if (!fNode.path) continue;
        const fileTokens = getOrBuildFileIdentifierTokens(fNode, readLines, repoState, scanCache, rootDir);
        for (let i = 0; i < fileTokens.length; i++) {
            addTopologySetEntry(index, fileTokens[i], fNode.path);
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

function rawLinesHaveStarBinding(rawLines) {
    for (let i = 0; i < rawLines.length; i++) {
        const raw = rawLines[i];
        if (raw && raw.includes("*") && /\b(?:export|import)\s+\*/.test(raw)) return true;
    }
    return false;
}

function importerFileReferencesSymbol(impPath, shortName, isPure, hasStar, rawLines, readLines, selfPath, repoState) {
    const strippedLines = getStrippedLinesForFile(impPath, readLines, repoState);
    for (let i = 0; i < strippedLines.length; i++) {
        const stripped = strippedLines[i];
        if (!stripped) continue;
        if (!isPure && stripped.includes(shortName) && hasWordToken(stripped, shortName)) return true;
        if (hasStar && lineHasStarReexportOrUsedNamespace(rawLines[i] || "", strippedLines, i, impPath, selfPath)) {
            return true;
        }
    }
    return false;
}

function hasImporterReferenceOrStarReexport(shortName, importers, readLines, selfPath = null, repoState = null) {
    if (!importers || importers.size === 0) return false;
    const isPure = PURE_IDENT_RE.test(shortName);
    let tokenPaths = null;
    if (isPure && repoState?.allFileNodes) {
        if (!repoState.tokenIndex) {
            repoState.tokenIndex = buildRepoIdentifierIndex(repoState.allFileNodes, readLines, repoState);
        }
        tokenPaths = repoState.tokenIndex.get(shortName) || null;
    }
    for (const impPath of importers) {
        if (tokenPaths && tokenPaths.has(impPath)) return true;
        const rawLines = readLines(impPath) || [];
        const hasStar = rawLinesHaveStarBinding(rawLines);
        if (isPure && repoState?.tokenIndex && !hasStar) continue;
        if (importerFileReferencesSymbol(impPath, shortName, isPure, hasStar, rawLines, readLines, selfPath, repoState)) {
            return true;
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

export function isSymbolReferencedAcrossRepo(shortName, importers, repoState, selfPath, opts = {}) {
    const { allFileNodes, readLines } = repoState;
    if (!readLines || !shortName) return false;
    if (hasImporterReferenceOrStarReexport(shortName, importers, readLines, selfPath, repoState)) return true;
    // When a file has 0 importers across the entire repo (and the caller requests strict checking),
    // do not let coincidental bare-token occurrences (`format`, `parse`, `run`) in unrelated files hide dead exports.
    if (opts.skipGlobalFallback && (!importers || importers.size === 0)) return false;
    if (PURE_IDENT_RE.test(shortName)) {
        if (!repoState.tokenIndex) {
            repoState.tokenIndex = buildRepoIdentifierIndex(allFileNodes, readLines, repoState);
        }
        const candidatePaths = repoState.tokenIndex.get(shortName);
        if (!candidatePaths || candidatePaths.size === 0) return false;
        for (const filePath of candidatePaths) {
            if (filePath !== selfPath && !(importers && importers.has(filePath))) {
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
