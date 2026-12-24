/** Shared cache registry and binary postings/terms codec helpers for `src/ask/*`. */
import { join, resolve } from "node:path";
import { registerGraphCacheClearer } from "../context/graph-store.js";
import { CACHE_DIR } from "../context/node-file.js";
import { padBucketArgs, prepareArrayStmt, prepareStmt } from "../storage/sqlite-store.js";
import { ASK_CHANNELS } from "./worker-encode.js";

export { padBucketArgs };
export const ASK_INDEX_VERSION = 3;
export const EMPTY_PACKED_POSTINGS = new Int32Array(0);
export const MAX_ASK_SNAPSHOT_CACHE = 2;
export const MAX_CACHED_SOURCE_FILES = 256;
export const askSourceLinesCache = new Map();

const IN_BUCKETS = [4, 16, 64, 128, 256, 320, 512];
export const IN_PLACEHOLDERS_BY_SIZE = new Map(
    [4, 5, 16, 64, 128, 256, 320, 512].map((sz) => [sz, Array(sz).fill("?").join(",")]),
);
export const askIndexCache = new Map();
export const askIndexSqliteCache = new Map();
export const askVocabCache = new Map();
export const askQuerySnapshotCache = new Map();
const KEYED_CACHES = [askIndexSqliteCache, askVocabCache, askQuerySnapshotCache];

export const askIndexPath = (outDir) => join(outDir, CACHE_DIR, "ask-index.json");

export function invalidateLocalAskCaches(outDir) {
    if (outDir != null) {
        const key = resolve(outDir);
        askIndexCache.delete(askIndexPath(outDir));
        askIndexCache.delete(askIndexPath(key));
        for (const c of KEYED_CACHES) c.delete(key);
        return;
    }
    askIndexCache.clear();
    askSourceLinesCache.clear();
    for (const c of KEYED_CACHES) c.clear();
}
registerGraphCacheClearer((outDir) => invalidateLocalAskCaches(outDir));

export const pickPow2InBucket = (n) => IN_BUCKETS.find((b) => n <= b) ?? 512;

export function decodeDocTermsBlob(blob) {
    const out = [];
    if (!blob || blob.byteLength < 3) return out;
    const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    for (let pos = 0; pos + 3 <= buf.length; ) {
        const ci = buf[pos++];
        const len = (buf[pos++] << 8) | buf[pos++];
        if (pos + len > buf.length) break;
        const ch = ASK_CHANNELS[ci];
        if (ch) out.push([ch, buf.toString("utf8", pos, pos + len)]);
        pos += len;
    }
    return out;
}

export function decodePostingsBlob(blob) {
    if (!blob || blob.byteLength < 8) return EMPTY_PACKED_POSTINGS;
    const count = blob.byteLength >>> 2;
    if ((blob.byteOffset & 3) === 0) return new Int32Array(blob.buffer, blob.byteOffset, count);
    const copy = new Uint8Array(count << 2);
    copy.set(blob.subarray(0, count << 2));
    return new Int32Array(copy.buffer);
}

export function fetchAskDocRows(store, sql, args) {
    const arrStmt = prepareArrayStmt(store, sql);
    const stmt = arrStmt ?? prepareStmt(store, sql);
    return { rows: args ? stmt.all(...args) : stmt.all(), isArray: Boolean(arrStmt) };
}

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

export function markdownFence(code) {
    let maxRun = 2;
    const s = String(code ?? "");
    const re = /`{3,}/g;
    let m;
    while ((m = re.exec(s)) !== null) {
        if (m[0].length > maxRun) maxRun = m[0].length;
    }
    return "`".repeat(maxRun + 1);
}
