/** Cached results under the hash of what they were made from, shared by the index and `plexer health`. */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { tryLstatSync, tryUnlinkSync } from "./fs.js";

const IS_WIN32 = process.platform === "win32";
const SHARDS = 256;
const VALID_CAS_KEY_RE = /^[0-9a-f]{4,128}$/i;
const HEX_SHARD_RE = /^[0-9a-f]{2}$/i;
const STALE_TMP_MS = 60 * 60 * 1000;
const ensuredDirs = new Set();
const casGlobalState = new Map();
let tmpSeq = 0;

const isValidCasKey = (key) => typeof key === "string" && VALID_CAS_KEY_RE.test(key);

export function readShardedCasJson(dir, key, opts = null) {
    if (!dir || !isValidCasKey(key)) return null;
    const filePath = casEntryPath(dir, key);
    if (opts?.maxAgeMs > 0) {
        const st = tryLstatSync(filePath);
        if (!st || !st.isFile()) return null;
        if (Date.now() - st.mtimeMs > opts.maxAgeMs) {
            tryUnlinkSync(filePath);
            return null;
        }
    }
    try {
        return JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
        return null;
    }
}

export function writeShardedCasJson(dir, key, payload, limits) {
    if (!dir || !isValidCasKey(key)) return false;
    const filePath = casEntryPath(dir, key),
        shardDir = join(dir, key.slice(0, 2));
    if (existsSync(filePath)) return true;
    const tmpPath = join(shardDir, `.${key}.${process.pid}.${++tmpSeq}.tmp`);
    try {
        const json = JSON.stringify(payload());
        const entryBytes = Buffer.byteLength(json, "utf8");
        if (entryBytes > limits.maxBytes) return false;
        if (limits.maxEntryBytes > 0 && entryBytes > limits.maxEntryBytes) return false;
        const write = () => {
            ensurePrivateCasDir(dir);
            ensurePrivateCasDir(shardDir);
            writeFileSync(tmpPath, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
        };
        try {
            write();
        } catch (error) {
            if (error?.code !== "ENOENT") throw error;
            for (const known of [dir, shardDir]) ensuredDirs.delete(known);
            write();
        }
        renameSync(tmpPath, filePath);
        const shard = pruneShard(shardDir, limits);
        maybeRunGlobalCasPrune(dir, entryBytes, limits, shard.overBudget);
        return true;
    } catch {
        tryUnlinkSync(tmpPath);
        return false;
    }
}

export function resolvePrivateCasDir({ enabled, overrideDir, envVar, subdir }) {
    if (!enabled) return null;
    if (typeof overrideDir === "string" && overrideDir.trim()) return resolve(overrideDir);
    const envDir = envVar ? process.env[envVar] : null;
    if (typeof envDir === "string" && envDir.trim()) return resolve(envDir);
    const xdg = process.env.XDG_CACHE_HOME;
    const base = typeof xdg === "string" && xdg.trim() ? xdg : join(homedir(), ".cache");
    return join(base, "plexer", subdir);
}

function casEntryPath(casDir, key) {
    return join(casDir, key.slice(0, 2), `${key}.json`);
}

function ensurePrivateCasDir(dirPath) {
    if (ensuredDirs.has(dirPath)) return;
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    if (!IS_WIN32) {
        const st = tryLstatSync(dirPath);
        const uid = typeof process.getuid === "function" ? process.getuid() : null;
        if (!st || st.isSymbolicLink() || !st.isDirectory() || (uid !== null && st.uid !== uid)) {
            throw new Error(`Unsafe CAS directory: ${dirPath}`);
        }
        if ((st.mode & 0o077) !== 0) {
            try {
                chmodSync(dirPath, st.mode & 0o700);
            } catch {
                /* ignore */
            }
        }
    }
    if (ensuredDirs.size > 1024) ensuredDirs.clear();
    ensuredDirs.add(dirPath);
}

export function casRelExt(relPath, doubleDtsRe) {
    const p = typeof relPath === "string" ? relPath.replace(/\\/g, "/").replace(/^\.\//, "") : "";
    const idx = p.lastIndexOf("/");
    const base = (idx >= 0 ? p.slice(idx + 1) : p).toLowerCase();
    if (base === "__init__.py") return "__init__.py";
    if (doubleDtsRe.test(base)) return base.slice(base.lastIndexOf(".d."));
    return extname(base);
}

function hasPathTokenBoundary(value, prefix) {
    return value.startsWith(`${prefix}#`) || value.startsWith(`${prefix}::`) || value.startsWith(`${prefix}:L`);
}

export function replacePathTokens(value, from, to, { structured = false } = {}) {
    if (typeof value !== "string" || !from) return value;
    if (value === from) return to;
    if (structured) {
        if (hasPathTokenBoundary(value, from)) return `${to}${value.slice(from.length)}`;
        const filePref = `file:${from}`;
        if (value === filePref) return `file:${to}`;
        if (hasPathTokenBoundary(value, filePref)) return `file:${to}${value.slice(filePref.length)}`;
        return value;
    }
    return value.includes(from) ? value.replaceAll(from, to) : value;
}

export function transformObjectFields(obj, fieldNames, transformFn) {
    if (!obj || typeof obj !== "object") return obj;
    const out = { ...obj };
    for (const k of fieldNames) {
        if (out[k] !== undefined) out[k] = transformFn(out[k]);
    }
    return out;
}

function collectShardEntries(shardDir, now, maxAgeMs) {
    let names;
    try {
        names = readdirSync(shardDir);
    } catch {
        return { entries: [], bytes: 0, pruned: 0, reclaimedBytes: 0, scanned: 0 };
    }
    const entries = [];
    let bytes = 0,
        pruned = 0,
        reclaimedBytes = 0,
        scanned = 0;
    for (const name of names) {
        const path = join(shardDir, name),
            stat = tryLstatSync(path);
        if (!stat) continue;
        if (name.endsWith(".tmp") && now - stat.mtimeMs > STALE_TMP_MS) {
            if (tryUnlinkSync(path)) {
                pruned += 1;
                reclaimedBytes += stat.size;
            }
            continue;
        }
        if (!stat.isFile() || !name.endsWith(".json")) continue;
        scanned += 1;
        if (maxAgeMs > 0 && now - stat.mtimeMs > maxAgeMs) {
            if (tryUnlinkSync(path)) {
                pruned += 1;
                reclaimedBytes += stat.size;
            }
            continue;
        }
        entries.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
        bytes += stat.size;
    }
    return { entries, bytes, pruned, reclaimedBytes, scanned };
}

/** Deletes expired and oldest entries of a shard until the rest fits in its part of the limits. */
function pruneShard(shardDir, { maxBytes, maxEntries, maxAgeMs = 0 }) {
    const { entries, bytes: initBytes } = collectShardEntries(shardDir, Date.now(), maxAgeMs);
    let bytes = initBytes;
    const shardMaxBytes = maxBytes / SHARDS;
    const shardMaxEntries = maxEntries / SHARDS;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (entries.length > 1 && (bytes > shardMaxBytes || entries.length > shardMaxEntries)) {
        const { path, size } = entries.shift();
        tryUnlinkSync(path);
        bytes -= size;
    }
    return { overBudget: bytes > shardMaxBytes || entries.length > shardMaxEntries, bytes, count: entries.length };
}

/** Global sweep across all 256 shards enforcing TTL, maxBytes, and maxEntries strictly. */
export function pruneCasDirectory(dir, { maxBytes, maxEntries, maxAgeMs = 0 } = {}) {
    const empty = { scanned: 0, pruned: 0, reclaimedBytes: 0, remainingBytes: 0, remainingEntries: 0 };
    if (!dir || !existsSync(dir)) return empty;
    let shardNames;
    try {
        shardNames = readdirSync(dir);
    } catch {
        return empty;
    }
    const now = Date.now();
    const all = [];
    let totalBytes = 0,
        scanned = 0,
        pruned = 0,
        reclaimedBytes = 0;
    for (const name of shardNames) {
        if (!HEX_SHARD_RE.test(name)) continue;
        const shardPath = join(dir, name);
        const st = tryLstatSync(shardPath);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        const shard = collectShardEntries(shardPath, now, maxAgeMs);
        scanned += shard.scanned;
        pruned += shard.pruned;
        reclaimedBytes += shard.reclaimedBytes;
        totalBytes += shard.bytes;
        for (const e of shard.entries) all.push(e);
    }
    all.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const capBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : Infinity;
    const capEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : Infinity;
    while (all.length > 0 && (totalBytes > capBytes || all.length > capEntries)) {
        const { path, size } = all.shift();
        if (tryUnlinkSync(path)) {
            pruned += 1;
            reclaimedBytes += size;
        }
        totalBytes -= size;
    }
    const key = resolve(dir);
    if (!casGlobalState.has(key) && casGlobalState.size >= 32)
        casGlobalState.delete(casGlobalState.keys().next().value);
    casGlobalState.set(key, { knownBytes: totalBytes, knownEntries: all.length, writtenBytes: 0, writtenEntries: 0 });
    return { scanned, pruned, reclaimedBytes, remainingBytes: totalBytes, remainingEntries: all.length };
}

function maybeRunGlobalCasPrune(dir, entryBytes, limits, overBudget) {
    const key = resolve(dir);
    const st = casGlobalState.get(key);
    if (!st) {
        if (overBudget) pruneCasDirectory(dir, limits);
        return;
    }
    st.writtenBytes += entryBytes;
    st.writtenEntries += 1;
    const exceedsBytes = st.knownBytes + st.writtenBytes > limits.maxBytes;
    const exceedsEntries = st.knownEntries + st.writtenEntries > limits.maxEntries;
    const burst = overBudget && st.writtenBytes >= Math.max(4096, Math.floor(limits.maxBytes / 32));
    if (exceedsBytes || exceedsEntries || burst) pruneCasDirectory(dir, limits);
}
