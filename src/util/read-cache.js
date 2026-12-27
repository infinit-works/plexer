/**
 * Bounded process-global RAM file-content LRU cache (`src/util/read-cache.js`).
 *
 * Keeps recently read UTF-8 / UTF-16LE decoded source files in memory up to
 * 64 MB. When `plexerd`'s live workspace watcher confirms a repo is active and
 * clean, hits skip `statSync` completely (zero syscalls). Otherwise hits
 * validate file identity, timestamps, size and mode against disk.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { registerGraphCacheClearer } from "./fs.js";

export const MAX_CACHE_BYTES = 64 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 512 * 1024;

const IS_WIN32 = process.platform === "win32";
const cache = new Map();

let totalBytes = 0;
let maxCacheBytes = MAX_CACHE_BYTES;
let maxSingleFileBytes = MAX_SINGLE_FILE_BYTES;
let cleanRepoChecker = null;

let statHits = 0;
let zeroStatHits = 0;
let misses = 0;
let evictions = 0;

function decodeSourceBuffer(bytes) {
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return { text: null, isNull: true, isPlainUtf8: false, byteLength: 0 };
    }
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        const text = bytes.subarray(2).toString("utf16le");
        return { text, isNull: false, isPlainUtf8: false, byteLength: Buffer.byteLength(text, "utf8") };
    }
    const raw = bytes.toString("utf8");
    const hasBom = raw.charCodeAt(0) === 0xfeff;
    const text = hasBom ? raw.slice(1) : raw;
    return { text, isNull: false, isPlainUtf8: !hasBom, byteLength: Buffer.byteLength(text, "utf8") };
}

function removeEntry(key) {
    const existing = cache.get(key);
    if (!existing) return false;
    cache.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.byteLength);
    return true;
}

function touchEntry(key, entry) {
    cache.delete(key);
    cache.set(key, entry);
}

function putEntry(key, entry) {
    removeEntry(key);
    if (entry.byteLength > maxSingleFileBytes || entry.byteLength > maxCacheBytes) return;
    while (totalBytes + entry.byteLength > maxCacheBytes && cache.size > 0) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = cache.get(oldestKey);
        cache.delete(oldestKey);
        if (oldest) totalBytes = Math.max(0, totalBytes - oldest.byteLength);
        evictions += 1;
    }
    cache.set(key, entry);
    totalBytes += entry.byteLength;
}

function matchesEntry(st, entry) {
    return (
        st.dev === entry.dev &&
        st.ino === entry.ino &&
        st.mtimeMs === entry.mtimeMs &&
        st.ctimeMs === entry.ctimeMs &&
        st.size === entry.size &&
        st.mode === entry.mode
    );
}

function lookupFreshEntry(key, verifiedStat) {
    const entry = cache.get(key);
    if (!entry) return null;
    // A disk observation can precede the corresponding watcher event.
    if (verifiedStat && !matchesEntry(verifiedStat, entry)) {
        removeEntry(key);
        return null;
    }
    if (cleanRepoChecker && cleanRepoChecker(key)) {
        touchEntry(key, entry);
        zeroStatHits += 1;
        return entry;
    }
    try {
        if (!verifiedStat && !matchesEntry(statSync(key), entry)) {
            removeEntry(key);
            return null;
        }
    } catch (err) {
        removeEntry(key);
        throw err;
    }
    touchEntry(key, entry);
    statHits += 1;
    return entry;
}

export function readSourceFileUncached(absPath) {
    return decodeSourceBuffer(readFileSync(absPath)).text;
}

export function readSourceFileCached(absPath, verifiedStat = null) {
    if (typeof absPath !== "string" || process.env.PLEXER_NO_CACHE === "1") {
        return readSourceFileUncached(absPath);
    }
    const key = resolve(absPath);
    const hit = lookupFreshEntry(key, verifiedStat);
    if (hit) return hit.isNull ? null : hit.text;

    misses += 1;
    const st = verifiedStat ?? statSync(key);
    if (st.size > maxSingleFileBytes) {
        return readSourceFileUncached(key);
    }
    const bytes = readFileSync(key);
    const decoded = decodeSourceBuffer(bytes);
    if (
        bytes.byteLength === st.size &&
        bytes.byteLength <= maxSingleFileBytes &&
        decoded.byteLength <= maxSingleFileBytes
    ) {
        putEntry(key, {
            text: decoded.text,
            byteLength: decoded.byteLength,
            dev: st.dev,
            ino: st.ino,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            size: st.size,
            mode: st.mode,
            isNull: decoded.isNull,
            isPlainUtf8: decoded.isPlainUtf8,
        });
    }
    return decoded.isNull ? null : decoded.text;
}

export function readUtf8Cached(absPath, verifiedStat = null) {
    if (typeof absPath !== "string" || process.env.PLEXER_NO_CACHE === "1") {
        return readFileSync(absPath, "utf8");
    }
    const key = resolve(absPath);
    const hit = lookupFreshEntry(key, verifiedStat);
    if (hit && hit.isPlainUtf8 && !hit.isNull) return hit.text;

    misses += 1;
    const st = verifiedStat ?? statSync(key);
    if (st.size > maxSingleFileBytes) {
        return readFileSync(key, "utf8");
    }
    const bytes = readFileSync(key);
    const raw = bytes.toString("utf8");
    const hasBom = raw.charCodeAt(0) === 0xfeff;
    const isUtf16 = (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe);
    if (!hasBom && !isUtf16 && bytes.byteLength === st.size && bytes.byteLength <= maxSingleFileBytes) {
        const byteLength = Buffer.byteLength(raw, "utf8");
        if (byteLength <= maxSingleFileBytes) {
            putEntry(key, {
                text: raw,
                byteLength,
                dev: st.dev,
                ino: st.ino,
                mtimeMs: st.mtimeMs,
                ctimeMs: st.ctimeMs,
                size: st.size,
                mode: st.mode,
                isNull: false,
                isPlainUtf8: true,
            });
        }
    }
    return raw;
}

export function invalidateFileCache(absPath) {
    if (!absPath || typeof absPath !== "string") return false;
    const key = resolve(absPath);
    if (removeEntry(key)) return true;
    if (IS_WIN32) {
        const lower = key.toLowerCase();
        for (const k of cache.keys()) {
            if (k.toLowerCase() === lower) return removeEntry(k);
        }
    }
    return false;
}

export function invalidateRepoFileCache(repoRoot) {
    if (!repoRoot || typeof repoRoot !== "string") return 0;
    const absRoot = resolve(repoRoot);
    const prefix = absRoot.endsWith(sep) ? absRoot : `${absRoot}${sep}`;
    const cmpRoot = IS_WIN32 ? absRoot.toLowerCase() : absRoot;
    const cmpPrefix = IS_WIN32 ? prefix.toLowerCase() : prefix;
    let removed = 0;
    for (const [k, entry] of cache) {
        const cmpK = IS_WIN32 ? k.toLowerCase() : k;
        if (cmpK === cmpRoot || cmpK.startsWith(cmpPrefix)) {
            cache.delete(k);
            totalBytes = Math.max(0, totalBytes - entry.byteLength);
            removed += 1;
        }
    }
    return removed;
}

export function clearReadCache() {
    cache.clear();
    totalBytes = 0;
}

export function registerCleanRepoChecker(fn) {
    cleanRepoChecker = typeof fn === "function" ? fn : null;
}

/** For tests of the memory limit, which nothing else can observe. The same goes for the next two. */
export function getReadCacheStats() {
    return {
        entries: cache.size,
        bytes: totalBytes,
        maxBytes: maxCacheBytes,
        maxSingleFileBytes,
        hits: statHits + zeroStatHits,
        statHits,
        zeroStatHits,
        misses,
        evictions,
    };
}

export function configureReadCacheLimits(opts = {}) {
    maxCacheBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_CACHE_BYTES;
    maxSingleFileBytes =
        Number.isFinite(opts.maxSingleFileBytes) && opts.maxSingleFileBytes > 0
            ? opts.maxSingleFileBytes
            : MAX_SINGLE_FILE_BYTES;
    while (totalBytes > maxCacheBytes && cache.size > 0) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = cache.get(oldestKey);
        cache.delete(oldestKey);
        if (oldest) totalBytes = Math.max(0, totalBytes - oldest.byteLength);
        evictions += 1;
    }
}

export function resetReadCacheStats() {
    statHits = 0;
    zeroStatHits = 0;
    misses = 0;
    evictions = 0;
}

registerGraphCacheClearer((outDir, opts) => {
    if (outDir === undefined || outDir === null) {
        clearReadCache();
        return;
    }
    if (opts?.repoRoot) {
        invalidateRepoFileCache(opts.repoRoot);
        return;
    }
    const absOut = resolve(String(outDir));
    const base = basename(absOut);
    if (base === "plexer" || base === ".plexer") {
        invalidateRepoFileCache(dirname(absOut));
        return;
    }
    const customDir = process.env.PLEXER_DIR?.trim();
    if (customDir && !isAbsolute(customDir)) {
        const segs = customDir.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").split("/").filter(Boolean);
        if (segs.length > 0 && segs.every((s) => s !== "." && s !== "..")) {
            const suffix = `${sep}${segs.join(sep)}`;
            const cmpOut = IS_WIN32 ? absOut.toLowerCase() : absOut;
            const cmpSuffix = IS_WIN32 ? suffix.toLowerCase() : suffix;
            if (cmpOut.endsWith(cmpSuffix)) {
                const candidateRoot = absOut.slice(0, absOut.length - suffix.length) || sep;
                const rel = relative(candidateRoot, absOut);
                if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
                    invalidateRepoFileCache(candidateRoot);
                    return;
                }
            }
        }
    }
    if (customDir) {
        clearReadCache();
        return;
    }
    invalidateRepoFileCache(absOut);
});
