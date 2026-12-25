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

export function graphCacheStamp(graph, edgeLen = 0) {
    const nodes = graph?.nodes;
    const nodeLen = Array.isArray(nodes) ? nodes.length : 0;
    const firstId = nodeLen > 0 ? (nodes[0]?.id ?? null) : null;
    const edges = graph && typeof Object.getOwnPropertyDescriptor(graph, "edges")?.get === "function" ? undefined : graph?.edges;
    return { nodeLen, firstId, edges, edgeLen };
}

export function graphCacheMatches(cached, graph, edgeLen = 0) {
    if (!cached || !graph) return false;
    const nodes = graph.nodes;
    const nodeLen = Array.isArray(nodes) ? nodes.length : 0;
    if (cached.nodeLen !== nodeLen) return false;
    const firstId = nodeLen > 0 ? (nodes[0]?.id ?? null) : null;
    if (cached.firstId !== firstId) return false;
    const edges = typeof Object.getOwnPropertyDescriptor(graph, "edges")?.get === "function" ? undefined : graph.edges;
    return cached.edges === edges && cached.edgeLen === edgeLen;
}

export const graphEdgeCount = (graph) => graph?.edges?.length ?? 0;
