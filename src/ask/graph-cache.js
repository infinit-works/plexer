/** Small caches kept on a loaded graph, and the stamps that tell when they are stale. */
import { registerGraphCacheClearer } from "../context/graph-store.js";

export const MAX_CACHED_SOURCE_FILES = 256;
export const askSourceLinesCache = new Map();
registerGraphCacheClearer((outDir) => { if (outDir == null) askSourceLinesCache.clear(); });

export function setHiddenProps(obj, props) {
    for (const [k, value] of Object.entries(props)) {
        Object.defineProperty(obj, k, { value, enumerable: false, configurable: true, writable: true });
    }
}

/** What tells one state of a graph from another. */
export function graphCacheStamp(graph) {
    return { nodeCount: graph.nodes.length, firstId: graph.nodes[0]?.id, edges: graph.edges, edgeCount: graph.edges?.length };
}

export function graphCacheMatches(stamp, graph) {
    return Boolean(stamp) && Object.entries(graphCacheStamp(graph)).every(([key, value]) => stamp[key] === value);
}
