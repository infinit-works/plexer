import { join, resolve } from "node:path";
import { isFileLikeNode, readJson, registerGraphCacheClearer, runGraphCacheClearers, statOf, tryStatSync } from "../util/fs.js";
import { stripNodeOrdinals } from "../util/id.js";
import { contextDirFor } from "../util/paths.js";
import { readGraphFromSqlite, sameWalRevision, sqliteHasGraph, sqliteWalRevision } from "../storage/sqlite-store.js";
import { LARGE_REPO_HYDRATION_THRESHOLD, shouldUseZeroHydration } from "../storage/sqlite-query.js";
import { readGraph, wiringPath } from "./node-file.js";

const MAX_GRAPH_CACHE = 12;
const graphCache = new Map();
let graphLoadListeners = null;
let externalNodesLookup = null;

export const registerExternalNodesLookup = (fn) => { externalNodesLookup = typeof fn === "function" ? fn : null; };
export function registerGraphLoadedHook(fn) {
    if (typeof fn !== "function") return;
    if (!graphLoadListeners) graphLoadListeners = new Set();
    graphLoadListeners.add(fn);
}
export { registerGraphCacheClearer, statOf };

const sqliteCacheKey = (absDir) => `sqlite:${absDir}`;

function lruSet(cache, key, entry, maxEntries) {
    if (maxEntries > 0 && !cache.has(key)) {
        while (cache.size >= maxEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
        }
    }
    cache.delete(key);
    cache.set(key, entry);
}

export function peekGraphCache(outDir) {
    const absDir = resolve(outDir);
    const rev = sqliteWalRevision(absDir);
    if (!rev) return null;
    const cached = graphCache.get(sqliteCacheKey(absDir));
    return cached && sameWalRevision(cached.rev, rev) ? cached : null;
}

export function getWarmGraphIfCached(outDir) {
    const absDir = resolve(outDir);
    const rev = sqliteWalRevision(absDir);
    if (rev) {
        const sKey = sqliteCacheKey(absDir);
        const cached = graphCache.get(sKey);
        if (!cached) return null;
        const sameVer = !rev.graphVersion || Number(rev.graphVersion) === cached.graphVersion;
        const sameData = cached.rev && cached.rev.dev === rev.dev && cached.rev.ino === rev.ino
            && (cached.rev.dataVersion ?? 0) === (rev.dataVersion ?? 0)
            && Boolean(rev.graphVersion) && Number(rev.graphVersion) === cached.graphVersion;
        if ((sameWalRevision(cached.rev, rev) && sameVer) || sameData) {
            cached.rev = rev;
            lruSet(graphCache, sKey, cached, 0);
            return cached.value;
        }
        return null;
    }
    const wPath = wiringPath(absDir);
    const st = statOf(wPath);
    if (!st) return null;
    const cached = graphCache.get(wPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.dev === st.dev && cached.ino === st.ino) {
        lruSet(graphCache, wPath, cached, 0);
        return cached.value;
    }
    return null;
}

export function resolveFastQueryMode(outDir, opts = {}) {
    const absDir = resolve(outDir);
    const threshold = Number.isFinite(Number(opts.threshold)) ? Number(opts.threshold) : LARGE_REPO_HYDRATION_THRESHOLD;
    const warmGraph = getWarmGraphIfCached(absDir);
    if (shouldUseZeroHydration(absDir, { hasWarmGraph: Boolean(warmGraph), threshold })) {
        return { mode: "sqlite", outDir: absDir };
    }
    if (warmGraph) return { mode: "ram", graph: warmGraph };
    return { mode: "ram", graph: loadGraphCached(absDir) };
}

export function loadFileCached(cache, path, parse, maxEntries = 0) {
    const st = statOf(path);
    if (!st) { cache.delete(path); return null; }
    const cached = cache.get(path);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.dev === st.dev && cached.ino === st.ino) {
        lruSet(cache, path, cached, 0);
        return cached.value;
    }
    const value = parse();
    lruSet(cache, path, { ...st, value }, maxEntries);
    return value;
}

function pushBucket(map, key, item) {
    if (!key) return;
    let list = map.get(key);
    if (!list) { list = []; map.set(key, list); }
    list.push(item);
}

const defineLazy = (obj, prop, build) => ({
    configurable: true,
    enumerable: false,
    get() {
        const value = build();
        Object.defineProperty(obj, prop, { value, enumerable: false, configurable: true });
        return value;
    },
});

function buildIndexMap(g, kind) {
    const map = new Map();
    if (kind === "id") {
        for (const n of g.nodes) map.set(n.id, n);
    } else if (kind === "path") {
        for (const n of g.nodes) if (n.path) pushBucket(map, n.path, n);
    } else if (kind === "in" || kind === "out") {
        for (const e of g.edges ?? []) pushBucket(map, kind === "in" ? e.target : e.source, e);
    } else if (kind === "name") {
        for (const n of g.nodes) if (!isFileLikeNode(n) && n.name) pushBucket(map, n.name.toLowerCase(), n);
    } else {
        for (const n of g.nodes) {
            if (isFileLikeNode(n) || !n.name) continue;
            const lower = n.name.toLowerCase();
            const nIdx = Math.max(lower.lastIndexOf("."), lower.lastIndexOf(":"), lower.lastIndexOf("#"));
            const nameBare = nIdx >= 0 ? lower.slice(nIdx + 1) : lower;
            pushBucket(map, nameBare, n);
            const stripped = stripNodeOrdinals(n);
            const iIdx = Math.max(stripped.lastIndexOf("."), stripped.lastIndexOf("#"));
            const idBare = iIdx >= 0 ? stripped.slice(iIdx + 1) : "";
            if (idBare && idBare !== nameBare) pushBucket(map, idBare, n);
        }
    }
    return map;
}

function attachGraphIndices(g) {
    if (!g || !Array.isArray(g.nodes) || Object.prototype.hasOwnProperty.call(g, "_byId")) return g;
    Object.defineProperties(g, {
        _byId: defineLazy(g, "_byId", () => buildIndexMap(g, "id")),
        _nodesByPath: defineLazy(g, "_nodesByPath", () => buildIndexMap(g, "path")),
        _inEdges: defineLazy(g, "_inEdges", () => buildIndexMap(g, "in")),
        _outEdges: defineLazy(g, "_outEdges", () => buildIndexMap(g, "out")),
        byName: defineLazy(g, "byName", () => buildIndexMap(g, "name")),
        byBareName: defineLazy(g, "byBareName", () => buildIndexMap(g, "bare")),
    });
    return g;
}

export function loadGraphCached(outDir) {
    const absDir = resolve(outDir);
    const rev = sqliteWalRevision(absDir);
    if (rev) {
        const sKey = sqliteCacheKey(absDir);
        const cached = graphCache.get(sKey);
        const sameVer = !rev.graphVersion || Number(rev.graphVersion) === cached?.graphVersion;
        if (cached && sameWalRevision(cached.rev, rev) && sameVer) {
            lruSet(graphCache, sKey, cached, 0);
            return cached.value;
        }
        const loaded = readGraphFromSqlite(absDir, {
            ifVersionNot: cached?.graphVersion,
            nodesLookup: externalNodesLookup ? (ver) => externalNodesLookup(absDir, ver) : undefined,
        });
        if (loaded?.unchangedVersion && cached) {
            cached.rev = rev;
            lruSet(graphCache, sKey, cached, 0);
            return cached.value;
        }
        if (loaded?.graph) {
            const g = attachGraphIndices(loaded.graph);
            lruSet(graphCache, sKey, { rev, graphVersion: loaded.version, value: g }, MAX_GRAPH_CACHE);
            if (graphLoadListeners) {
                for (const onLoaded of graphLoadListeners) {
                    try { onLoaded(absDir, loaded.version, g); } catch { /* ignore listener failure */ }
                }
            }
            return g;
        }
        graphCache.delete(sKey);
    }
    const path = wiringPath(absDir);
    return loadFileCached(graphCache, path, () => attachGraphIndices(readGraph(path)), MAX_GRAPH_CACHE);
}

export function invalidateGraphCaches(outDir, opts = {}) {
    if (outDir !== undefined && outDir !== null) {
        const absDir = resolve(outDir);
        graphCache.delete(wiringPath(absDir));
        graphCache.delete(sqliteCacheKey(absDir));
    } else {
        graphCache.clear();
    }
    runGraphCacheClearers(outDir, opts);
}

export function readWiring(projectDir) {
    const ctxDir = contextDirFor(projectDir);
    if (sqliteHasGraph(ctxDir)) {
        const loaded = readGraphFromSqlite(ctxDir);
        if (loaded?.graph) return loaded.graph;
    }
    return readJson(join(ctxDir, ".graph", "wiring.json"));
}

export function readGraphRevision(projectDir) {
    const ctxDir = contextDirFor(projectDir);
    if (sqliteHasGraph(ctxDir)) {
        const rev = sqliteWalRevision(ctxDir);
        if (rev) {
            return {
                source: "sqlite",
                graphVersion: Number(rev.graphVersion ?? 0) || 0,
                dataVersion: Number(rev.dataVersion ?? 0) || 0,
                stamp: `sql:v${rev.graphVersion || 0}:d${rev.dataVersion ?? 0}`,
            };
        }
    }
    const legacy = tryStatSync(join(ctxDir, ".graph", "wiring.json"));
    return legacy ? { source: "wiring_json", graphVersion: 0, dataVersion: 0, stamp: `json:${legacy.ino}:${legacy.size}:${Math.round(legacy.mtimeMs)}` } : null;
}
