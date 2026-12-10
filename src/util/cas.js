/**
 * Shared private sharded Content-Addressed Store (CAS) primitives (`src/util/cas.js`).
 * Used by both AST extraction CAS (`src/graph/ast-cas.js`) and Health AST CAS (`src/health/health-cas.js`).
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { tryUnlinkSync } from "./fs.js";

const IS_WIN32 = process.platform === "win32";
const HEX_SHARD_RE = /^[0-9a-f]{2}$/;
const DEFAULT_PRUNE_INTERVAL = 4096;
const ensuredDirs = new Set();
let tmpSeq = 0;

export function readShardedCasJson(dir, key) {
    if (!dir || !key) return null;
    const { filePath } = casEntryPath(dir, key);
    try { return JSON.parse(readFileSync(filePath, "utf8")); }
    catch { return null; }
}

export function writeShardedCasJson(dir, key, payload, { maxBytes, maxEntries, defaultMaxBytes, defaultMaxEntries, pruneInterval = null, state, onPrune }) {
    const { shardDir, filePath } = casEntryPath(dir, key);
    const hasCustomCap = maxBytes !== defaultMaxBytes || maxEntries !== defaultMaxEntries;
    if (!hasCustomCap && existsSync(filePath)) return true;
    const tmpPath = join(shardDir, `.${key}.${process.pid}.${++tmpSeq}.tmp`);
    try {
        ensurePrivateCasDir(dir);
        ensurePrivateCasDir(shardDir);
        const json = JSON.stringify(payload);
        if (Buffer.byteLength(json, "utf8") > maxBytes) return false;
        try {
            writeFileSync(tmpPath, json, { encoding: "utf8", mode: 0o600 });
        } catch (err) {
            if (err?.code === "ENOENT") {
                ensuredDirs.delete(dir);
                ensuredDirs.delete(shardDir);
                ensurePrivateCasDir(dir);
                ensurePrivateCasDir(shardDir);
                writeFileSync(tmpPath, json, { encoding: "utf8", mode: 0o600 });
            } else throw err;
        }
        renameSync(tmpPath, filePath);
        const interval = Number.isInteger(pruneInterval) && pruneInterval >= 1
            ? pruneInterval
            : (hasCustomCap ? 1 : DEFAULT_PRUNE_INTERVAL);
        if (++state.writesSincePrune >= interval) {
            state.writesSincePrune = 0;
            if (hasCustomCap || pruneInterval) {
                onPrune(dir, { maxBytes, maxEntries });
            } else if (!state.pendingAsyncPrune) {
                state.pendingAsyncPrune = setTimeout(() => {
                    state.pendingAsyncPrune = null;
                    onPrune(dir, { maxBytes, maxEntries });
                }, 50);
                if (typeof state.pendingAsyncPrune.unref === "function") state.pendingAsyncPrune.unref();
            }
        }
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
    const shard = key.slice(0, 2);
    return { shardDir: join(casDir, shard), filePath: join(casDir, shard, `${key}.json`) };
}

function ensurePrivateCasDir(dirPath) {
    if (ensuredDirs.has(dirPath)) return;
    const existed = existsSync(dirPath);
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    if (!existed && !IS_WIN32) {
        try { chmodSync(dirPath, 0o700); } catch { /* ignore */ }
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

export function replacePathTokens(value, from, to, { structured = false } = {}) {
    if (typeof value !== "string" || !from) return value;
    if (value === from) return to;
    if (structured) {
        if (value.startsWith(`${from}#`) || value.startsWith(`${from}::`)) return `${to}${value.slice(from.length)}`;
        const filePref = `file:${from}`;
        if (value === filePref) return `file:${to}`;
        if (value.startsWith(`${filePref}#`) || value.startsWith(`${filePref}::`)) return `file:${to}${value.slice(filePref.length)}`;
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

export function pruneShardedCasDir(dir, { maxBytes, maxEntries }) {
    if (!dir) return { scanned: 0, evicted: 0, remainingBytes: 0, remainingEntries: 0 };
    try {
        if (!existsSync(dir)) return { scanned: 0, evicted: 0, remainingBytes: 0, remainingEntries: 0 };
        const entries = [];
        let totalBytes = 0;
        for (const shard of readdirSync(dir, { withFileTypes: true })) {
            if (!shard.isDirectory() || !HEX_SHARD_RE.test(shard.name)) continue;
            const shardDir = join(dir, shard.name);
            let files;
            try { files = readdirSync(shardDir); } catch { continue; }
            for (const name of files) {
                if (!name.endsWith(".json")) continue;
                const fp = join(shardDir, name);
                try {
                    const st = statSync(fp);
                    if (!st.isFile()) continue;
                    entries.push({ fp, size: st.size, mtimeMs: st.mtimeMs });
                    totalBytes += st.size;
                } catch { /* ignore vanished */ }
            }
        }
        let evicted = 0;
        if (totalBytes > maxBytes || entries.length > maxEntries) {
            entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
            let remainingEntries = entries.length;
            for (const item of entries) {
                if (totalBytes <= maxBytes && remainingEntries <= maxEntries) break;
                tryUnlinkSync(item.fp);
                totalBytes = Math.max(0, totalBytes - item.size);
                remainingEntries--;
                evicted++;
            }
            return { scanned: entries.length, evicted, remainingBytes: totalBytes, remainingEntries };
        }
        return { scanned: entries.length, evicted: 0, remainingBytes: totalBytes, remainingEntries: entries.length };
    } catch {
        return { scanned: 0, evicted: 0, remainingBytes: 0, remainingEntries: 0 };
    }
}
