/** Small caches kept on a loaded graph, and the links of one symbol when the graph has not loaded them all. */
import { registerGraphCacheClearer } from "../context/graph-store.js";
import { openSqliteStore, queryIncomingEdgesFromSqlite, queryOutgoingEdgesFromSqlite } from "../storage/sqlite-store.js";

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

export const hasLazyUnloadedEdges = (graph) =>
    Boolean(graph?._sqliteOutDir && typeof Object.getOwnPropertyDescriptor(graph, "edges")?.get === "function");

export const graphEdgeCount = (graph) =>
    !graph ? 0 : hasLazyUnloadedEdges(graph) ? (graph._sqliteEdgeCount ?? graph.meta?.edgeCount ?? 0) : (graph.edges?.length ?? 0);

export function getSqliteEdgeList(graph, nodeId, outgoing) {
    if (!graph?._sqliteOutDir) return [];
    let cache = graph._sqliteEdgeQueryCache;
    const edgeLen = graphEdgeCount(graph);
    if (!cache || cache.edgeLen !== edgeLen) {
        cache = { edgeLen, inMap: new Map(), outMap: new Map() };
        setHiddenProps(graph, { _sqliteEdgeQueryCache: cache });
    }
    const targetMap = outgoing ? cache.outMap : cache.inMap;
    const hit = targetMap.get(nodeId);
    if (hit !== undefined) {
        targetMap.delete(nodeId);
        targetMap.set(nodeId, hit);
        return hit;
    }
    const store = openSqliteStore(graph._sqliteOutDir, { create: false, readOnly: true });
    if (!store) return [];
    const list = outgoing ? queryOutgoingEdgesFromSqlite(store, [nodeId]) : queryIncomingEdgesFromSqlite(store, [nodeId]);
    if (targetMap.size >= 1024) targetMap.delete(targetMap.keys().next().value);
    targetMap.set(nodeId, list);
    return list;
}
