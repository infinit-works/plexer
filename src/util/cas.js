/**
 * Shared private sharded Content-Addressed Store (CAS) primitives (`src/util/cas.js`).
 * Used by both AST extraction CAS (`src/graph/ast-cas.js`) and Health AST CAS (`src/health/health-cas.js`).
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { tryLstatSync, tryUnlinkSync } from "./fs.js";

const IS_WIN32 = process.platform === "win32";
const SHARDS = 256;
const VALID_CAS_KEY_RE = /^[0-9a-f]{4,128}$/i;
const STALE_TMP_MS = 60 * 60 * 1000;
const ensuredDirs = new Set();
let tmpSeq = 0;

const isValidCasKey = (key) => typeof key === "string" && VALID_CAS_KEY_RE.test(key);

export function readShardedCasJson(dir, key) {
    if (!dir || !isValidCasKey(key)) return null;
    const filePath = casEntryPath(dir, key);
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
        if (Buffer.byteLength(json, "utf8") > limits.maxBytes) return false;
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
        // Keys are hashes, so this is one write in 16, also when each process writes only one entry.
        if (key[2] === "0") pruneShard(shardDir, limits);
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

/** Deletes the oldest entries of a shard until the rest fits in its part of the limits. The newest one always stays. */
function pruneShard(shardDir, { maxBytes, maxEntries }) {
    const entries = [],
        now = Date.now();
    let bytes = 0;
    for (const name of readdirSync(shardDir)) {
        const path = join(shardDir, name),
            stat = tryLstatSync(path);
        if (name.endsWith(".tmp") && now - stat?.mtimeMs > STALE_TMP_MS) tryUnlinkSync(path);
        if (!stat || !name.endsWith(".json")) continue;
        entries.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
        bytes += stat.size;
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (entries.length > 1 && (bytes > maxBytes / SHARDS || entries.length > maxEntries / SHARDS)) {
        const { path, size } = entries.shift();
        tryUnlinkSync(path);
        bytes -= size;
    }
}
