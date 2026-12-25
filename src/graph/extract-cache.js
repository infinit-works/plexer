/**
 * SQLite-backed per-file extraction memo and pooled parallel parser (`<outDir>/.cache/index.sqlite`).
 */
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerGraphCacheClearer } from "../context/graph-store.js";
import { CACHE_DIR } from "../context/node-file.js";
import {
    checkpointSqliteStore, createBatchInserter, decodeRawEdges, encodeRawEdges, getSqliteMeta, openSqliteStore,
    prepareStmt, queryNodesByPathFromSqlite, readGraphNodesFromSqlite, sameWalRevision, setSqliteMeta,
    sqliteWalRevision, stripNodeBodyText, withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { tryLstatSync, tryRmSync, tryStatSync, tryUnlinkSync } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { pathUnderPrefix } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { agyTempDir } from "../util/state.js";
import { extractFile, warmDepthGrammars } from "./extract.js";
import { astCasLangKey, hasAstCasDir, isAstCasEnabled, readAstCasEntry, writeAstCasEntry } from "./ast-cas.js";
import { containerLangOf, genericLangOf, languageLabelOf, languageOf } from "./languages.js";
import { extractorStamp, pruneSidecars } from "./extractor-stamp.js";

export { extractorStamp, pruneSidecars };
const EXTRACT_CACHE_PREFIX = "extract";

const CACHE_VERSION = 2;
const MAX_EXTRACT_STATS_CACHE = 2;
const EXTRACT_WORKER_PATH = fileURLToPath(new URL("./extract-worker.js", import.meta.url));
const WORKER_PARALLEL_THRESHOLD = 64;
const MAX_INLINE_SOURCE_BYTES = 64 * 1024;
const MAX_WORKER_SOURCE_BYTES = 512 * 1024;
const MAX_WORKER_STDERR_BYTES = 16 * 1024;
const IDLE_WORKER_TTL_MS = 2500;
const MAX_POOLED_WORKERS = 8;
const LANG_WEIGHTS = { python: 3.0, typescript: 2.8, tsx: 2.8, javascript: 2.8, jsx: 2.8, go: 1.8 };
const isStorageErr = (err) => Boolean(err && typeof err === "object" && ("code" in err || "errcode" in err || /no such table/i.test(String(err.message ?? err))));
const rojoModeSignature = (opts) => `${opts?.hasRojoProject ? "1" : "0"}:${[...(opts?.rojoMountPrefixes ?? [])].sort().join("\0")}`;
const pendingRojoSigByDir = new Map();
function consumePendingRojoSig(absOut) {
    const sig = pendingRojoSigByDir.get(absOut);
    if (sig !== undefined) pendingRojoSigByDir.delete(absOut);
    return sig;
}
function rememberPendingRojoSig(outDir, sig) {
    if (!outDir) return;
    if (pendingRojoSigByDir.size >= 16) pendingRojoSigByDir.delete(pendingRojoSigByDir.keys().next().value);
    pendingRojoSigByDir.set(resolve(outDir), sig);
}

const extractStatsCache = new Map();
const idleWorkerPool = [];
const mainWarmedDepthLangs = new Set();
let genericModPromise = null;
let containerModPromise = null;

export const emptyExtractCache = () => ({ version: CACHE_VERSION, extractor: extractorStamp() ?? "", files: {} });
const itemParseWeight = (it) => (it.container ? 0.15 : it.lang ? (LANG_WEIGHTS[it.lang] ?? 2.2) : 1.5);
const statTuple = (e) => ({ mtimeMs: e.mtimeMs ?? 0, size: e.size ?? 0, hash: e.hash ?? "" });
const makeEmptyState = (reused = 0) => ({ nodes: [], rawEdges: [], langs: new Set(), errors: [], entries: {}, toParse: [], parsed: 0, reused, casHits: 0, mtimeDirty: false });
const pickStateResult = (s, extra = null) => ({
    nodes: s.nodes, rawEdges: s.rawEdges, langs: s.langs, errors: s.errors,
    entries: s.entries, parsed: s.parsed, reused: s.reused, casHits: s.casHits, mtimeDirty: s.mtimeDirty, ...extra,
});

function unlinkLegacyExtractFiles(outDir) {
    const cacheDir = join(outDir, CACHE_DIR);
    if (!tryStatSync(cacheDir)?.isDirectory()) return;
    let entries;
    try { entries = readdirSync(cacheDir); }
    catch (err) { if (err && typeof err === "object" && "code" in err) return; throw err; }
    for (const f of entries) {
        if (f === "extract.json" || (f.startsWith(`${EXTRACT_CACHE_PREFIX}.`) && f.endsWith(".json"))) {
            tryRmSync(join(cacheDir, f), { force: true });
        }
    }
}

function setCachedExtractStats(absOut, stamp, rev, stats) {
    if (!extractStatsCache.has(absOut) && extractStatsCache.size >= MAX_EXTRACT_STATS_CACHE) {
        const oldest = extractStatsCache.keys().next().value;
        if (oldest !== undefined) extractStatsCache.delete(oldest);
    }
    extractStatsCache.delete(absOut);
    extractStatsCache.set(absOut, { stamp, rev, stats });
}

export function syncExtractStatsRevision(outDir) {
    if (!outDir) return;
    const absOut = resolve(outDir);
    const cached = extractStatsCache.get(absOut);
    if (!cached) return;
    const rev = sqliteWalRevision(absOut);
    if (rev) cached.rev = rev;
    else extractStatsCache.delete(absOut);
}

registerGraphCacheClearer((outDir, opts) => {
    if (opts?.keepPriorNodes) return;
    if (outDir != null) extractStatsCache.delete(resolve(outDir));
    else extractStatsCache.clear();
});

function readSqliteExtractRows(store, stamp, sql) {
    try { return getSqliteMeta(store, "extractor_stamp") === stamp ? prepareStmt(store, sql).all() : null; }
    catch (err) { if (isStorageErr(err)) return null; throw err; }
}

function parseSqliteExtractRow(r, loadFallbackNodes) {
    try {
        return {
            size: Number(r.size), mtimeMs: Number(r.mtime_ms), hash: String(r.content_hash),
            nodes: r.nodes_json ? JSON.parse(r.nodes_json) : loadFallbackNodes(r.path),
            rawEdges: decodeRawEdges(r.raw_edges_json),
        };
    } catch (err) { if (err instanceof SyntaxError) return null; throw err; }
}

export function readExtractCacheStats(outDir) {
    const stamp = extractorStamp();
    if (stamp === null) return { source: "none", extractor: "", stats: new Map(), cache: emptyExtractCache() };
    const absOut = resolve(outDir);
    const rev = sqliteWalRevision(absOut);
    const cached = extractStatsCache.get(absOut);
    if (cached && cached.stamp === stamp && rev && sameWalRevision(cached.rev, rev)) {
        return { source: "sqlite", extractor: stamp, stats: cached.stats, cache: null };
    }
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    const rows = store ? readSqliteExtractRows(store, stamp, "SELECT path, mtime_ms, size, content_hash FROM files") : null;
    if (rows !== null) {
        const stats = new Map();
        for (const r of rows) stats.set(r.path, { mtimeMs: Number(r.mtime_ms), size: Number(r.size), hash: String(r.content_hash) });
        setCachedExtractStats(absOut, stamp, rev ?? sqliteWalRevision(absOut), stats);
        return { source: "sqlite", extractor: stamp, stats, cache: null };
    }
    return { source: "none", extractor: stamp, stats: new Map(), cache: emptyExtractCache() };
}

export function loadExtractCacheFiles(outDir, paths, opts = {}) {
    const out = new Map();
    const list = Array.isArray(paths) ? paths : [...paths];
    const store = list.length ? openSqliteStore(outDir, { create: false, readOnly: true }) : null;
    if (!store) return out;
    const rawEdgesOnly = Boolean(opts?.rawEdgesOnly);
    const loadNodes = rawEdgesOnly ? () => [] : (p) => queryNodesByPathFromSqlite(store, p);
    const cols = rawEdgesOnly ? "path, mtime_ms, size, content_hash, raw_edges_json" : "path, mtime_ms, size, content_hash, nodes_json, raw_edges_json";
    for (let off = 0; off < list.length; off += 250) {
        const slice = list.slice(off, off + 250);
        const rows = slice.length === 1
            ? prepareStmt(store, `SELECT ${cols} FROM files WHERE path = ?`).all(slice[0])
            : store.db.prepare(`SELECT ${cols} FROM files WHERE path IN (${slice.map(() => "?").join(",")})`).all(...slice);
        for (const r of rows) {
            const parsed = parseSqliteExtractRow(rawEdgesOnly ? { ...r, nodes_json: null } : r, loadNodes);
            if (parsed) out.set(r.path, parsed);
        }
    }
    return out;
}

export function readExtractCache(outDir) {
    const stamp = extractorStamp();
    if (stamp === null) return emptyExtractCache();
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    const rows = store ? readSqliteExtractRows(store, stamp, "SELECT path, mtime_ms, size, content_hash, nodes_json, raw_edges_json FROM files") : null;
    if (rows === null) return emptyExtractCache();
    const files = {};
    let nodesByPath = null;
    const loadNodes = (p) => {
        if (!nodesByPath) {
            nodesByPath = new Map();
            for (const n of readGraphNodesFromSqlite(store)) {
                let arr = nodesByPath.get(n.path);
                if (!arr) nodesByPath.set(n.path, (arr = []));
                arr.push(n);
            }
        }
        return nodesByPath.get(p) ?? [];
    };
    for (const r of rows) {
        const parsed = parseSqliteExtractRow(r, loadNodes);
        if (parsed) files[r.path] = parsed;
    }
    return { version: CACHE_VERSION, extractor: stamp, files };
}

function serializeNodesJson(nodes) {
    const list = nodes ?? [];
    for (let i = 0; i < list.length; i++) if (list[i]?.body_text !== undefined) return JSON.stringify(list.map(stripNodeBodyText));
    return JSON.stringify(list);
}

function finalizeCacheWrite(outDir, store, skipCheckpoint, skipLegacyCleanup) {
    if (!skipCheckpoint && store.txDepth === 0) checkpointSqliteStore(outDir, "PASSIVE");
    if (!skipLegacyCleanup) unlinkLegacyExtractFiles(outDir);
}

export function writeExtractCacheIncremental(outDir, delta = {}, opts = {}) {
    const stamp = extractorStamp();
    if (stamp === null) return false;
    const store = openSqliteStore(outDir, { create: true });
    const absOut = resolve(outDir);
    const pendingSig = delta.rojoModeSig ?? opts.rojoModeSig ?? consumePendingRojoSig(absOut);
    withSqliteTransaction(store, () => {
        setSqliteMeta(store, "extractor_stamp", stamp);
        if (pendingSig !== undefined) setSqliteMeta(store, "rojo_lua_mode_sig", pendingSig);
        const delStmt = prepareStmt(store, "DELETE FROM files WHERE path = ?");
        for (const rel of delta.deletePaths ?? []) delStmt.run(rel);
        const statStmt = prepareStmt(store, "UPDATE files SET mtime_ms = ?, size = ?, content_hash = ? WHERE path = ?");
        for (const u of delta.updateStats ?? []) statStmt.run(u.mtimeMs ?? 0, u.size ?? 0, u.hash ?? "", u.rel);
        const upsertStmt = prepareStmt(store, "INSERT OR REPLACE INTO files(path, mtime_ms, size, content_hash, nodes_json, raw_edges_json) VALUES (?, ?, ?, ?, ?, ?)");
        const skipNodes = Boolean(delta.skipNodesJson || opts.skipNodesJson);
        for (const [rel, entry] of Object.entries(delta.upsertEntries ?? {})) {
            if (!entry) continue;
            upsertStmt.run(rel, entry.mtimeMs ?? 0, entry.size ?? 0, entry.hash ?? "", skipNodes ? "" : serializeNodesJson(entry.nodes), encodeRawEdges(entry.rawEdges ?? []));
        }
    });
    finalizeCacheWrite(outDir, store, opts.skipCheckpoint, delta.skipLegacyCleanup);
    const cached = extractStatsCache.get(absOut);
    if (cached && cached.stamp === stamp) {
        for (const rel of delta.deletePaths ?? []) cached.stats.delete(rel);
        for (const u of delta.updateStats ?? []) cached.stats.set(u.rel, statTuple(u));
        for (const [rel, entry] of Object.entries(delta.upsertEntries ?? {})) if (entry) cached.stats.set(rel, statTuple(entry));
        if (store.txDepth === 0) cached.rev = sqliteWalRevision(absOut);
    }
    return true;
}

export function writeExtractCache(outDir, cache, opts = {}) {
    const stamp = extractorStamp();
    if (stamp === null) return false;
    const store = openSqliteStore(outDir, { create: true });
    const entries = cache?.files ?? {};
    const nextStats = new Map();
    const hasExisting = Boolean(store.db.prepare("SELECT 1 FROM files LIMIT 1").get());
    const absOut = resolve(outDir);
    const pendingSig = opts.rojoModeSig ?? consumePendingRojoSig(absOut);
    withSqliteTransaction(store, () => {
        setSqliteMeta(store, "extractor_stamp", stamp);
        if (pendingSig !== undefined) setSqliteMeta(store, "rojo_lua_mode_sig", pendingSig);
        if (hasExisting) store.db.exec("DELETE FROM files");
        const batch = createBatchInserter(store, "INSERT INTO files(path, mtime_ms, size, content_hash, nodes_json, raw_edges_json)", 6, 140);
        const skipNodes = Boolean(opts.skipNodesJson);
        for (const rel in entries) {
            if (!Object.hasOwn(entries, rel) || !entries[rel]) continue;
            const entry = entries[rel];
            const st = statTuple(entry);
            nextStats.set(rel, st);
            batch.push(rel, st.mtimeMs, st.size, st.hash, skipNodes ? "" : serializeNodesJson(entry.nodes), encodeRawEdges(entry.rawEdges ?? []));
        }
        batch.flush();
    });
    finalizeCacheWrite(outDir, store, opts.skipCheckpoint, opts.skipLegacyCleanup);
    setCachedExtractStats(absOut, stamp, sqliteWalRevision(absOut), nextStats);
    return true;
}

function classifySourceFile(rel, opts = null) {
    const lang = languageOf(rel);
    const container = lang ? null : containerLangOf(rel);
    const generic = lang || container ? null : genericLangOf(rel);
    const label = languageLabelOf(rel) ?? container?.name ?? generic?.name ?? "unknown";
    const luauMode = generic?.name === "lua" && Boolean(rel && /\.lua$/i.test(rel) && (opts?.hasRojoProject || opts?.rojoMountPrefixes?.some((p) => pathUnderPrefix(rel, p))));
    return { lang, container, generic, label, luauMode };
}

function isValidCachedNodes(cached, rel, classified = null) {
    if (!cached || !Array.isArray(cached.nodes) || !cached.nodes.every((n) => n && n.path === rel)) return false;
    return !(classified?.generic?.name === "lua" && Boolean(cached.nodes[0]?.luauMode) !== Boolean(classified.luauMode));
}

function appendResult(res, label, state) {
    state.nodes.push(...res.nodes);
    state.rawEdges.push(...res.rawEdges);
    state.langs.add(label);
}

function tryHydrateFromAstCas(f, rel, hash, classified, casReadStamp, state, countAsParsed = false) {
    if (!casReadStamp || !hash) return false;
    const langKey = astCasLangKey(classified);
    if (!langKey) return false;
    const hit = readAstCasEntry({ stamp: casReadStamp, relPath: rel, hash, langKey });
    if (!hit) return false;
    state.casHits++;
    if (countAsParsed) state.parsed++;
    else state.reused++;
    appendResult(hit, classified.label, state);
    state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash, nodes: hit.nodes, rawEdges: hit.rawEdges };
    return true;
}

function persistAstCasResult(rel, hash, classified, nodes, rawEdges, casWriteStamp) {
    if (!casWriteStamp || !hash || !Array.isArray(nodes) || !Array.isArray(rawEdges)) return;
    const langKey = astCasLangKey(classified);
    if (!langKey) return;
    writeAstCasEntry({ stamp: casWriteStamp, relPath: rel, hash, langKey, nodes, rawEdges });
}

function readSourceOrRecordError(f, state, dirtyPaths = null) {
    let source;
    try { source = readSourceFile(f.abs); }
    catch (err) {
        const message = `${f.rel}: ${err instanceof Error ? err.message : String(err)}`;
        state.errors.push(message);
        state.entries[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, hash: "", nodes: [], rawEdges: [], error: message };
        dirtyPaths?.add(f.rel);
        state.mtimeDirty = true;
        return null;
    }
    if (source === null) {
        state.entries[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, hash: `skip:${f.size}:${f.mtimeMs}`, nodes: [], rawEdges: [] };
        dirtyPaths?.add(f.rel);
        state.mtimeDirty = true;
        return null;
    }
    return source;
}

function setWorkerRef(entry, active) {
    const m = active ? "ref" : "unref";
    entry.child[m]?.();
    entry.child.channel?.[m]?.();
    entry.child.stderr?.[m]?.();
}

function evictIdleWorker(entry, graceful = true) {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    const idx = idleWorkerPool.indexOf(entry);
    if (idx >= 0) idleWorkerPool.splice(idx, 1);
    const { child } = entry;
    if (graceful && child.connected && child.exitCode === null && !child.killed) {
        try {
            child.send({ shutdown: true });
            const killTimer = setTimeout(() => {
                if (child.connected) try { child.disconnect(); } catch { /* ignore */ }
                if (child.exitCode === null && !child.killed) try { child.kill(); } catch { /* ignore */ }
            }, 150);
            killTimer.unref?.();
            child.once("exit", () => clearTimeout(killTimer));
            return;
        } catch { /* fall through to hard shutdown */ }
    }
    if (child.connected) try { child.disconnect(); } catch { /* ignore */ }
    if (child.exitCode === null && !child.killed) try { child.kill(); } catch { /* ignore */ }
}

function acquirePooledWorker(langsKey, workerEnv) {
    let selected = null;
    for (let i = idleWorkerPool.length - 1; i >= 0; i--) {
        const e = idleWorkerPool[i];
        if (!e.child.connected || e.child.exitCode !== null || e.child.killed) { evictIdleWorker(e); continue; }
        if (e.langs.has(langsKey)) { selected = e; break; }
        selected ??= e;
    }
    if (selected) {
        // Evicting an older dead child can shift the fallback's index during the scan.
        idleWorkerPool.splice(idleWorkerPool.indexOf(selected), 1);
        if (selected.idleTimer) { clearTimeout(selected.idleTimer); selected.idleTimer = null; }
        setWorkerRef(selected, true);
        selected.langs.add(langsKey);
        return selected;
    }
    const child = fork(EXTRACT_WORKER_PATH, [], {
        execArgv: ["--v8-pool-size=2"], serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"], env: workerEnv,
    });
    const entry = { child, langs: new Set([langsKey]), idleTimer: null, stderrText: "" };
    child.stderr?.on("data", (d) => {
        if (entry.stderrText.length < MAX_WORKER_STDERR_BYTES) {
            entry.stderrText += String(d).slice(0, MAX_WORKER_STDERR_BYTES - entry.stderrText.length);
        }
    });
    child.once("exit", () => {
        if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
        const idx = idleWorkerPool.indexOf(entry);
        if (idx >= 0) idleWorkerPool.splice(idx, 1);
    });
    return entry;
}

function releasePooledWorker(entry) {
    if (!entry?.child?.connected || entry.child.exitCode !== null || entry.child.killed || process.env.PLEXER_NO_WORKER_POOL === "1") {
        evictIdleWorker(entry);
        return;
    }
    if (idleWorkerPool.length >= MAX_POOLED_WORKERS) evictIdleWorker(idleWorkerPool[0]);
    entry.stderrText = "";
    setWorkerRef(entry, false);
    entry.idleTimer = setTimeout(() => evictIdleWorker(entry), IDLE_WORKER_TTL_MS);
    entry.idleTimer.unref?.();
    idleWorkerPool.push(entry);
}

function buildWeightedWorkerBuckets(sorted, workerCount) {
    const groups = new Map();
    let totalWeight = 0;
    for (const it of sorted) {
        const w = itemParseWeight(it);
        totalWeight += w;
        const key = it.label || it.lang || it.container?.name || it.generic?.name || "other";
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { weight: 0, items: [] }));
        g.weight += w;
        g.items.push(it);
    }
    const targetPiece = Math.max(15, (totalWeight / workerCount) * 0.65);
    const pieces = [];
    for (const g of groups.values()) {
        if (g.weight <= targetPiece || g.items.length <= 16) { pieces.push(g); continue; }
        const step = Math.ceil(g.items.length / Math.max(2, Math.min(workerCount, Math.ceil(g.weight / targetPiece))));
        for (let off = 0; off < g.items.length; off += step) {
            const sub = g.items.slice(off, off + step);
            pieces.push({ weight: sub.reduce((acc, it) => acc + itemParseWeight(it), 0), items: sub });
        }
    }
    pieces.sort((a, b) => b.weight - a.weight);
    const buckets = Array.from({ length: workerCount }, () => ({ weight: 0, items: [] }));
    for (const p of pieces) {
        let best = 0;
        for (let b = 1; b < workerCount; b++) if (buckets[b].weight < buckets[best].weight) best = b;
        buckets[best].weight += p.weight;
        buckets[best].items.push(...p.items);
    }
    return buckets.map((b) => b.items).filter((arr) => arr.length > 0);
}

function spawnExtractWorkerTask(bucket, workerEnv, collectAskPayloads, askChunkPath, activeEntries, onBatch, casReadStamp = null, casWriteStamp = null, adapters = null) {
    let remaining = MAX_WORKER_SOURCE_BYTES;
    const slice = bucket.map((it) => {
        const item = {
            abs: it.f.abs, rel: it.rel, size: it.f.size, mtimeMs: it.f.mtimeMs,
            lang: it.lang ?? null, genericName: it.generic?.name ?? null, containerName: it.container?.name ?? null,
            label: it.label, luauMode: Boolean(it.luauMode),
        };
        // Only parent-side cache misses have a source and matching hash.
        // Budget two bytes per UTF-16 code unit for advanced IPC serialization.
        if (it.source != null && it.hash) {
            const bytes = it.source.length * 2;
            if (bytes <= MAX_INLINE_SOURCE_BYTES && bytes <= remaining) {
                item.prepared = { source: it.source, hash: it.hash };
                remaining -= bytes;
            }
        }
        return item;
    });
    const langsKey = slice[0]?.lang || slice[0]?.genericName || slice[0]?.containerName || "other";
    return new Promise((resolveDone, rejectDone) => {
        const entry = acquirePooledWorker(langsKey, workerEnv);
        const { child } = entry;
        entry.stderrText = "";
        activeEntries.push(entry);
        let settled = false;
        const done = (fn) => {
            if (settled) return;
            settled = true;
            child.off("message", onMessage);
            child.off("error", onError);
            child.off("close", onClose);
            fn();
        };
        const onMessage = (msg) => done(() => {
            if (msg?.fatal) { evictIdleWorker(entry, false); rejectDone(new Error(msg.fatal)); return; }
            releasePooledWorker(entry);
            onBatch({
                results: Array.isArray(msg?.results) ? msg.results : [],
                vocabPairs: msg?.vocabPairs instanceof Map || Array.isArray(msg?.vocabPairs) ? msg.vocabPairs : null,
                askChunkPath: msg?.askChunkPath ?? null,
                termDict: Array.isArray(msg?.termDict) ? msg.termDict : null,
            });
            resolveDone();
        });
        const onError = (err) => done(() => { evictIdleWorker(entry, false); rejectDone(err); });
        const onClose = (code) => done(() => rejectDone(new Error(`extract-worker closed with code ${code}${entry.stderrText ? `: ${entry.stderrText.trim()}` : ""}`)));
        child.once("message", onMessage);
        child.once("error", onError);
        child.once("close", onClose);
        child.send({ items: slice, collectAskPayloads, askChunkPath, casReadStamp, casWriteStamp, adapters });
    });
}

function attachWorkerAskNodeMeta(askNodeMeta, r) {
    if (!askNodeMeta || !r.nodes.length) return;
    if (r.askOffs && r._fi >= 0) {
        for (let ni = 0; ni < r.nodes.length && ni < r.askOffs.length; ni++) askNodeMeta.set(r.nodes[ni], { fi: r._fi, off: r.askOffs[ni] });
        return;
    }
    if (!r.askBuf) return;
    const buf = Buffer.from(r.askBuf.buffer, r.askBuf.byteOffset, r.askBuf.byteLength);
    for (let ni = 0, off = 0; ni < r.nodes.length && off + 22 <= buf.length; ni++) {
        askNodeMeta.set(r.nodes[ni], { buf, off });
        off += 22 + buf.readUInt32LE(off + 14) + (buf.readUInt32LE(off + 18) * 2);
    }
}

function ensurePrivateAskChunkDir(outDir) {
    if (outDir) {
        const dir = join(resolve(outDir), CACHE_DIR, "worker-chunks");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") {
            try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
        }
        return { dir, temp: false };
    }
    const dir = agyTempDir();
    if (process.platform !== "win32") {
        const st = tryLstatSync(dir);
        const uid = typeof process.getuid === "function" ? process.getuid() : null;
        if (!st || st.isSymbolicLink() || !st.isDirectory() || (uid !== null && st.uid !== uid)) {
            return { dir: mkdtempSync(join(tmpdir(), "plexer-ask-")), temp: true };
        }
        try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
    }
    return { dir, temp: false };
}

async function parseQueuedWithWorkers(toParse, state, collectAskPayloads = false, onWorkersStarted = null, casReadStamp = null, casWriteStamp = null, countCasAsParsed = false, outDir = null, adapters = null) {
    const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const envWorkers = Number.parseInt(process.env.PLEXER_WORKERS ?? "", 10);
    const maxWorkers = Number.isInteger(envWorkers) && envWorkers >= 1 ? Math.min(16, envWorkers) : Math.min(8, Math.max(1, availableParallelism() - 1));
    const workerCount = Math.min(maxWorkers, Math.floor(toParse.length / 32));
    if (workerCount <= 1) return false;

    const sorted = [...toParse].sort((a, b) => cmp(a.label, b.label) || cmp(a.rel, b.rel));
    const buckets = buildWeightedWorkerBuckets(sorted, workerCount);
    // Strip NODE_TEST_CONTEXT so forked workers do not emit TAP output into node:test parent streams.
    const workerEnv = "NODE_TEST_CONTEXT" in process.env ? { ...process.env } : process.env;
    if (workerEnv !== process.env) delete workerEnv.NODE_TEST_CONTEXT;
    const activeEntries = [];
    const allocatedChunkPaths = [];
    const chunkInfo = collectAskPayloads ? ensurePrivateAskChunkDir(outDir) : null;
    const chunkDir = chunkInfo?.dir ?? null;
    const runNonce = `${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}`;
    const askNodeMeta = collectAskPayloads ? (state.askNodeMeta ??= new WeakMap()) : null;
    const chunkFiles = collectAskPayloads ? new Array(buckets.length).fill(null) : null;
    const chunkTermDicts = collectAskPayloads ? new Array(buckets.length).fill(null) : null;
    const vocabSlots = new Array(buckets.length).fill(null);
    const bucketRawEdges = new Array(buckets.length);

    let primaryLang = null;
    let bestCnt = 0;
    const langCounts = new Map();
    for (const it of sorted) {
        if (!it.lang) continue;
        const c = (langCounts.get(it.lang) ?? 0) + 1;
        langCounts.set(it.lang, c);
        if (c > bestCnt) { bestCnt = c; primaryLang = it.lang; }
    }

    let completedCleanly = false;
    let warmPromise = null;
    let warmTimer = null;
    try {
        // Start larger batches first, keeping original slots for edges, vocab and chunks.
        const launchOrder = Array.from(buckets.keys()).sort((a, b) => buckets[b].length - buckets[a].length);
        const promises = launchOrder.map((wi) => {
            const bucket = buckets[wi];
            const askChunkPath = chunkDir ? join(chunkDir, `plexer-ask-${runNonce}-${wi}.bin`) : null;
            if (askChunkPath) allocatedChunkPaths.push(askChunkPath);
            return spawnExtractWorkerTask(bucket, workerEnv, collectAskPayloads, askChunkPath, activeEntries, (batch) => {
                const fi = chunkFiles && batch.askChunkPath ? wi : -1;
                if (fi >= 0) { chunkFiles[wi] = batch.askChunkPath; chunkTermDicts[wi] = batch.termDict; }
                if (batch.vocabPairs) vocabSlots[wi] = batch.vocabPairs;
                const rawList = [];
                const results = batch.results;
                batch.results = null;
                for (let i = 0; i < results.length; i++) {
                    const r = results[i];
                    results[i] = null;
                    if (!r.hash || r.error) {
                        if (r.error) state.errors.push(r.error);
                        if (!r.hash) state.mtimeDirty = true;
                        else state.parsed++;
                        state.entries[r.rel] = { size: r.size, mtimeMs: r.mtimeMs, hash: r.hash || "", nodes: [], rawEdges: [], ...(r.error ? { error: r.error } : {}) };
                        continue;
                    }
                    if (r.casHit) {
                        state.casHits++;
                        if (countCasAsParsed) state.parsed++;
                        else state.reused++;
                    } else {
                        state.parsed++;
                    }
                    if (r.warning) state.errors.push(r.warning);
                    if (r.words) (state.words ??= new Map()).set(r.rel, r.words);
                    if (askNodeMeta) { r._fi = fi; attachWorkerAskNodeMeta(askNodeMeta, r); }
                    for (let ni = 0; ni < r.nodes.length; ni++) state.nodes.push(r.nodes[ni]);
                    rawList.push(r.rawEdges);
                    state.langs.add(r.label);
                    state.entries[r.rel] = { size: r.size, mtimeMs: r.mtimeMs, hash: r.hash, nodes: r.nodes, rawEdges: r.rawEdges };
                }
                bucketRawEdges[wi] = rawList;
            }, casReadStamp, casWriteStamp, adapters);
        });
        if (onWorkersStarted) {
            try { onWorkersStarted(); }
            catch (err) {
                state.workerInitError = err instanceof Error ? err.message : String(err);
                throw err;
            }
        }
        if ((primaryLang === "typescript" || primaryLang === "tsx") && !mainWarmedDepthLangs.has(primaryLang)) {
            const sampleRel = sorted.find((it) => it.lang === primaryLang)?.rel ?? "__warmup__.ts";
            warmTimer = setTimeout(() => {
                warmTimer = null;
                warmPromise = warmDepthGrammars([primaryLang])
                    .then(() => {
                        extractFile(sampleRel, "import { x } from './x'; export class _W { m(a: number) { return x(a); } }", primaryLang);
                        mainWarmedDepthLangs.add(primaryLang);
                    })
                    .catch(() => {});
            }, 250);
            warmTimer.unref?.();
        }
        await Promise.all(promises);
        if (warmTimer) { clearTimeout(warmTimer); warmTimer = null; }
        if (warmPromise) await warmPromise;
        const vocabList = vocabSlots.filter(Boolean);
        if (vocabList.length) state.workerVocabCounts = vocabList;
        if (askNodeMeta && chunkFiles) {
            askNodeMeta.chunkFiles = chunkFiles;
            askNodeMeta.chunkTermDicts = chunkTermDicts;
        }
        for (let wi = 0; wi < bucketRawEdges.length; wi++) {
            const list = bucketRawEdges[wi];
            bucketRawEdges[wi] = null;
            if (list) for (const re of list) for (let k = 0; k < re.length; k++) state.rawEdges.push(re[k]);
        }
        completedCleanly = true;
        return true;
    } finally {
        if (warmTimer) clearTimeout(warmTimer);
        const used = completedCleanly ? new Set(state.askNodeMeta?.chunkFiles ?? []) : null;
        for (const p of allocatedChunkPaths) if (!used || !used.has(p)) tryUnlinkSync(p);
        if (chunkInfo?.temp && (!completedCleanly || !used?.size)) tryRmSync(chunkDir, { recursive: true, force: true });
        if (!completedCleanly) for (const entry of activeEntries) evictIdleWorker(entry, false);
    }
}

async function parseQueuedSourceFiles(state, collectAskPayloads = false, onWorkersStarted = null, casReadStamp = null, casWriteStamp = null, countCasAsParsed = false, outDir = null, adapters = null) {
    const { toParse } = state;
    if (!toParse.length) return;
    if (toParse.length >= WORKER_PARALLEL_THRESHOLD && process.env.PLEXER_NO_WORKERS !== "1") {
        if (await parseQueuedWithWorkers(toParse, state, collectAskPayloads, onWorkersStarted, casReadStamp, casWriteStamp, countCasAsParsed, outDir, adapters)) { toParse.length = 0; return; }
    }
    // The repository can qualify for workers while its dirty subset does not.
    // Check deferred reads before loading grammars for an all-cache-hit batch.
    if (casReadStamp && toParse.length < WORKER_PARALLEL_THRESHOLD) {
        let pending = 0;
        for (const item of toParse) {
            if (item.source === null) {
                item.source = readSourceOrRecordError(item.f, state);
                if (item.source === null) continue;
                item.hash = contentHash(item.source);
                if (tryHydrateFromAstCas(item.f, item.rel, item.hash, item, casReadStamp, state, countCasAsParsed)) continue;
            }
            toParse[pending++] = item;
        }
        toParse.length = pending;
        if (!pending) return;
    }
    const depthLangs = new Set(toParse.map((p) => p.lang).filter(Boolean));
    const genericLangs = new Set(toParse.map((p) => p.generic?.name).filter(Boolean));
    if (toParse.some((p) => p.luauMode)) genericLangs.add("luau");
    const containerLangs = new Set(toParse.map((p) => p.container?.name).filter(Boolean));
    const [generic, container] = await Promise.all([
        genericLangs.size ? (genericModPromise ??= import("./generic.js")) : null,
        containerLangs.size ? (containerModPromise ??= import("./container.js")) : null,
    ]);
    await Promise.all([
        depthLangs.size ? warmDepthGrammars(depthLangs) : null,
        genericLangs.size ? generic.warmGenericGrammars(genericLangs) : null,
        containerLangs.size ? container.warmContainerGrammars(containerLangs) : null,
    ]);
    for (const item of toParse) {
        const { f, rel, label } = item;
        let { source, hash } = item;
        item.source = null;
        if (source === null) {
            source = readSourceOrRecordError(f, state);
            if (source === null) continue;
            hash = contentHash(source);
            if (tryHydrateFromAstCas(f, rel, hash, item, casReadStamp, state, countCasAsParsed)) continue;
        }
        state.parsed++;
        try {
            const extracted = item.lang
                ? extractFile(rel, source, item.lang, adapters ? { bodyHash: hash, adapters } : { bodyHash: hash })
                : item.container ? container.extractContainer(rel, source, item.container)
                    : item.generic ? generic.extractGeneric(rel, source, item.generic.name, item.luauMode ? { luauMode: true } : null) : null;
            if (!extracted) continue;
            if (extracted.warning) state.errors.push(extracted.warning);
            else if (casWriteStamp) persistAstCasResult(rel, hash, item, extracted.nodes, extracted.rawEdges, casWriteStamp);
            appendResult(extracted, label, state);
            state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash, nodes: extracted.nodes, rawEdges: extracted.rawEdges };
        } catch (err) {
            const message = `${rel}: parse failed — ${err instanceof Error ? err.message : String(err)}`;
            state.errors.push(message);
            state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash, nodes: [], rawEdges: [], error: message };
        }
    }
    toParse.length = 0;
}

export async function extractSourceFiles(files, prevCache, opts = {}) {
    const trustStat = (opts.trustStat ?? true) && process.env.PLEXER_REFRESH !== "hash";
    const casStamp = isAstCasEnabled() ? (opts.casStamp ?? extractorStamp()) : null;
    const casReadStamp = opts.reuse !== false && casStamp && hasAstCasDir() ? casStamp : null;
    const deferColdRead = files.length >= WORKER_PARALLEL_THRESHOLD && process.env.PLEXER_NO_WORKERS !== "1";
    const state = makeEmptyState();
    for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const rel = f.rel;
        opts.onProgress?.({ phase: "parse", index: i, total: files.length, file: rel });
        const classified = classifySourceFile(rel, opts);
        const cached = prevCache.files[rel];
        if (trustStat && cached?.hash && !cached.error && cached.size === f.size && cached.mtimeMs === f.mtimeMs && isValidCachedNodes(cached, rel, classified)) {
            state.entries[rel] = cached;
            state.reused++;
            appendResult(cached, classified.label, state);
            continue;
        }
        if (deferColdRead && !cached?.hash) { state.toParse.push({ f, rel, source: null, hash: null, ...classified }); continue; }
        const source = readSourceOrRecordError(f, state);
        if (source === null) continue;
        const hash = contentHash(source);
        if (hash === cached?.hash && isValidCachedNodes(cached, rel, classified)) {
            state.entries[rel] = { ...cached, size: f.size, mtimeMs: f.mtimeMs };
            state.mtimeDirty = true;
            state.reused++;
            if (cached.error) state.errors.push(cached.error);
            else appendResult(cached, classified.label, state);
            continue;
        }
        if (tryHydrateFromAstCas(f, rel, hash, classified, casReadStamp, state, false)) continue;
        state.toParse.push({ f, rel, source, hash, ...classified });
    }
    await parseQueuedSourceFiles(state, Boolean(opts.collectAskPayloads), opts.onWorkersStarted ?? null, casReadStamp, casStamp, false, opts.outDir ?? null, opts.adapters ?? null);
    return pickStateResult(state, { words: state.words, askNodeMeta: state.askNodeMeta, workerVocabCounts: state.workerVocabCounts });
}

function readIncrementalCandidate(f, classified, st, checkHashMatch, dirtyPaths, mtimeUpdates, cleanPaths, state, casReadStamp = null) {
    const source = readSourceOrRecordError(f, state, dirtyPaths);
    if (source === null) return;
    const hash = contentHash(source);
    if (st?.hash && hash === st.hash && checkHashMatch) {
        mtimeUpdates.push({ rel: f.rel, size: f.size, mtimeMs: f.mtimeMs, hash });
        state.mtimeDirty = true;
        state.reused++;
        cleanPaths?.add(f.rel);
        state.langs.add(classified.label);
        return;
    }
    dirtyPaths.add(f.rel);
    if (tryHydrateFromAstCas(f, f.rel, hash, classified, casReadStamp, state, true)) return;
    state.toParse.push({ f, rel: f.rel, source, hash, ...classified });
}

export async function extractSourceFilesIncremental(files, outDir, opts = {}) {
    const statsInfo = opts.reuse !== false ? readExtractCacheStats(outDir) : { source: "none", stats: new Map(), cache: emptyExtractCache() };
    let priorRojoMode = null;
    let priorRojoModeSig = null;
    const curRojoSig = rojoModeSignature(opts);
    rememberPendingRojoSig(outDir, curRojoSig);
    if (statsInfo.source === "sqlite") {
        const store = openSqliteStore(outDir, { create: false, readOnly: true });
        if (store) {
            try {
                priorRojoMode = getSqliteMeta(store, "rojo_lua_mode") === "1";
                priorRojoModeSig = getSqliteMeta(store, "rojo_lua_mode_sig");
            }
            catch (err) { if (!isStorageErr(err)) throw err; }
        }
    }
    const luaModeMismatch = (priorRojoMode !== null && priorRojoMode !== Boolean(opts.hasRojoProject))
        || (priorRojoModeSig !== null ? priorRojoModeSig !== curRojoSig : Boolean(opts.rojoMountPrefixes?.length));
    if (statsInfo.source !== "sqlite") {
        const full = await extractSourceFiles(files, emptyExtractCache(), { ...opts, outDir: opts.outDir ?? outDir });
        return { mode: "full", ...full, dirtyPaths: new Set(files.map((f) => f.rel)), deletedPaths: [], cleanPaths: new Set(), mtimeUpdates: [], rojoModeSig: curRojoSig };
    }
    const trustStat = (opts.trustStat ?? true) && process.env.PLEXER_REFRESH !== "hash";
    const casStamp = isAstCasEnabled() ? (opts.casStamp ?? extractorStamp()) : null;
    const casReadStamp = opts.reuse !== false && casStamp && hasAstCasDir() ? casStamp : null;
    const statsMap = statsInfo.stats;
    const kd = opts.knownDrift;
    if (kd && trustStat && !luaModeMismatch && Array.isArray(kd.removed) && !kd.removed.length && Array.isArray(kd.changed) && Array.isArray(kd.added) && kd.changed.length + kd.added.length <= 32 && statsMap.size > 0) {
        const targetRels = new Set([...kd.changed, ...kd.added]);
        const targetFiles = files.filter((f) => targetRels.has(f.rel));
        const dirtyPaths = new Set();
        const mtimeUpdates = [];
        const state = makeEmptyState(Math.max(0, files.length - targetFiles.length));
        for (const f of files) {
            if (!targetRels.has(f.rel)) state.langs.add(classifySourceFile(f.rel, opts).label);
        }
        for (const f of targetFiles) readIncrementalCandidate(f, classifySourceFile(f.rel, opts), statsMap.get(f.rel), true, dirtyPaths, mtimeUpdates, null, state, casReadStamp);
        await parseQueuedSourceFiles(state, false, null, casReadStamp, casStamp, false, null, opts.adapters ?? null);
        const cleanPaths = new Set(files.filter((f) => !dirtyPaths.has(f.rel)).map((f) => f.rel));
        return pickStateResult(state, { mode: "sqlite", usedKnownDrift: true, dirtyPaths, deletedPaths: [], cleanPaths, mtimeUpdates, rojoModeSig: curRojoSig });
    }

    const seenPaths = new Set();
    const cleanPaths = new Set();
    const dirtyPaths = new Set();
    const mtimeUpdates = [];
    const state = makeEmptyState();
    const deferColdRead = files.length >= WORKER_PARALLEL_THRESHOLD && process.env.PLEXER_NO_WORKERS !== "1";
    for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const rel = f.rel;
        seenPaths.add(rel);
        opts.onProgress?.({ phase: "parse", index: i, total: files.length, file: rel });
        const classified = classifySourceFile(rel, opts);
        const st = statsMap.get(rel);
        const luaMismatchFile = luaModeMismatch && /\.lua$/i.test(rel);
        if (trustStat && !luaMismatchFile && st?.hash && st.size === f.size && st.mtimeMs === f.mtimeMs) {
            state.reused++;
            cleanPaths.add(rel);
            state.langs.add(classified.label);
            continue;
        }
        if (deferColdRead && (!st?.hash || luaMismatchFile)) {
            dirtyPaths.add(rel);
            state.toParse.push({ f, rel, source: null, hash: null, ...classified });
            continue;
        }
        readIncrementalCandidate(f, classified, st, !luaMismatchFile, dirtyPaths, mtimeUpdates, cleanPaths, state, casReadStamp);
    }
    const deletedPaths = [...statsMap.keys()].filter((oldPath) => !seenPaths.has(oldPath));
    await parseQueuedSourceFiles(state, Boolean(opts.collectAskPayloads), opts.onWorkersStarted ?? null, casReadStamp, casStamp, true, outDir, opts.adapters ?? null);
    return pickStateResult(state, {
        mode: "sqlite", words: state.words, askNodeMeta: state.askNodeMeta ?? null, workerVocabCounts: state.workerVocabCounts ?? null,
        dirtyPaths, deletedPaths, cleanPaths, mtimeUpdates, rojoModeSig: curRojoSig,
    });
}
