/**
 * Shared cache registry and binary postings/terms codec helpers for `src/ask/*`.
 */
import { join, resolve } from "node:path";
import { registerGraphCacheClearer } from "../context/graph-store.js";
import { CACHE_DIR } from "../context/node-file.js";
import { padBucketArgs, prepareArrayStmt, prepareStmt } from "../storage/sqlite-store.js";

export { padBucketArgs };
import { ASK_CHANNELS } from "./worker-encode.js";

export const ASK_INDEX_FILE = "ask-index.json";
export const ASK_INDEX_VERSION = 3;
export const EMPTY_PACKED_POSTINGS = new Int32Array(0);
export const MAX_ASK_SNAPSHOT_CACHE = 2;

export const IN_BUCKET_SIZES = [4, 5, 16, 64, 128, 256, 320, 512];
export const IN_PLACEHOLDERS_BY_SIZE = new Map(
    IN_BUCKET_SIZES.map((sz) => [sz, Array.from({ length: sz }, () => "?").join(",")]),
);

export const askIndexCache = new Map();
export const askIndexSqliteCache = new Map();
export const askVocabCache = new Map();
export const askQuerySnapshotCache = new Map();

/** Absolute path to the legacy ask sidecar location (`<outDir>/.cache/ask-index.json`). */
export function askIndexPath(outDir) {
    return join(outDir, CACHE_DIR, ASK_INDEX_FILE);
}

/** Invalidate all in-memory ask index, vocab, and snapshot caches for `outDir` (or all). */
export function invalidateLocalAskCaches(outDir) {
    if (outDir !== undefined && outDir !== null) {
        const key = resolve(outDir);
        askIndexCache.delete(askIndexPath(outDir));
        askIndexCache.delete(askIndexPath(key));
        askIndexSqliteCache.delete(key);
        askVocabCache.delete(key);
        askQuerySnapshotCache.delete(key);
        return;
    }
    askIndexCache.clear();
    askIndexSqliteCache.clear();
    askVocabCache.clear();
    askQuerySnapshotCache.clear();
}

registerGraphCacheClearer((outDir) => {
    invalidateLocalAskCaches(outDir);
});

export function pickPow2InBucket(n) {
    if (n <= 4) return 4;
    if (n <= 16) return 16;
    if (n <= 64) return 64;
    if (n <= 128) return 128;
    if (n <= 256) return 256;
    if (n <= 320) return 320;
    return 512;
}

export function decodeDocTermsBlob(blob) {
    const out = [];
    if (!blob || blob.byteLength < 3)
        return out;
    const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    let pos = 0;
    while (pos + 3 <= buf.length) {
        const ci = buf[pos++];
        const len = (buf[pos++] << 8) | buf[pos++];
        if (pos + len > buf.length)
            break;
        const ch = ASK_CHANNELS[ci];
        if (ch)
            out.push([ch, buf.toString("utf8", pos, pos + len)]);
        pos += len;
    }
    return out;
}

export function decodePostingsBlob(blob) {
    if (!blob || blob.byteLength < 8)
        return EMPTY_PACKED_POSTINGS;
    const count = blob.byteLength >>> 2;
    if ((blob.byteOffset & 3) === 0)
        return new Int32Array(blob.buffer, blob.byteOffset, count);
    const copy = new Uint8Array(count << 2);
    copy.set(blob.subarray(0, count << 2));
    return new Int32Array(copy.buffer);
}

export function fetchAskDocRows(store, sql, args) {
    const arrStmt = prepareArrayStmt(store, sql);
    if (arrStmt)
        return { rows: args ? arrStmt.all(...args) : arrStmt.all(), isArray: true };
    const objStmt = prepareStmt(store, sql);
    return { rows: args ? objStmt.all(...args) : objStmt.all(), isArray: false };
}
