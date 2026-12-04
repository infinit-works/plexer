/**
 * Per-file memo for Tier-1 extraction — `<outDir>/.cache/extract.json`.
 *
 * `extractFile` is pure and file-local (`rel`, `source`, `lang` → `{nodes,
 * rawEdges}`), which is the whole trick: an unchanged file's parse result can be
 * replayed from disk instead of re-running tree-sitter. That turns
 * {@link buildGraph} from "always re-parse the repo" (~4.6ms/file) into "re-parse
 * only what moved", which is what makes a rebuild cheap enough to run *before*
 * every query (see `graph/refresh.js`).
 *
 * Everything downstream of extraction (edge resolution, enrichment, the graph
 * write, the ask sidecar, cards) still runs over the whole merged node set, so no
 * other invariant changes — an incremental build must produce a byte-identical
 * `wiring.json` to a cold one.
 *
 * Crucially the cached nodes keep `body_text`: `writeGraph` strips it before
 * serializing, so `wiring.json` can never be the reuse source — the ask sidecar
 * needs a body for every node, including the ones we didn't re-parse.
 *
 * Lives under `.cache/` (gitignored, regenerate-anytime) next to `ask-index.json`
 * and `summaries.json`. Two things invalidate the whole file: a bump of
 * {@link CACHE_VERSION} for a change of on-disk shape, and a change to the
 * extraction code itself, caught by content-hashing it — see
 * {@link extractorStamp}. Neither asks anyone to remember to bump anything.
 */
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerGraphCacheClearer } from "../context/graph-store.js";
import { CACHE_DIR } from "../context/node-file.js";
import {
    checkpointSqliteStore,
    createBatchInserter,
    getSqliteMeta,
    openSqliteStore,
    prepareStmt,
    queryNodesByPathFromSqlite,
    readGraphNodesFromSqlite,
    sameWalRevision,
    setSqliteMeta,
    sqliteWalRevision,
    stripNodeBodyText,
    withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { tryRmSync, tryStatSync, tryUnlinkSync } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { pathUnderPrefix } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { readJson } from "../util/state.js";
import { extractFile, warmDepthGrammars } from "./extract.js";
import { containerLangOf, genericLangOf, languageLabelOf, languageOf } from "./languages.js";
import { extractorStamp, pruneSidecars } from "./extractor-stamp.js";

let genericExtractModPromise = null;
let containerExtractModPromise = null;
const loadGenericExtractMod = () => (genericExtractModPromise ??= import("./generic.js"));
const loadContainerExtractMod = () => (containerExtractModPromise ??= import("./container.js"));
export { extractorStamp, pruneSidecars };
/** Bump when the on-disk shape below changes. */
const CACHE_VERSION = 2;
export const EXTRACT_CACHE_PREFIX = "extract";
/**
 * Where this plexer's memo lives: `<outDir>/.cache/extract.<stamp>.json`.
 *
 * The stamp is in the *filename*, not just inside the file, so two plexer instances working
 * on one repo keep separate memos instead of evicting each other if an MCP server
 * and a CLI/hook invocation ever run from different checkout revisions.
 *
 * Null stamp → null path → no memo at all. See {@link extractorStamp}.
 */
function extractCachePath(outDir) {
    const stamp = extractorStamp();
    return stamp === null ? null : join(outDir, CACHE_DIR, `${EXTRACT_CACHE_PREFIX}.${stamp}.json`);
}
/** `pruneSidecars` and `extractorStamp` moved to `./extractor-stamp.js` (re-exported above). */
export function emptyExtractCache() {
    return { version: CACHE_VERSION, extractor: extractorStamp() ?? "", files: {} };
}

function unlinkLegacyExtractFiles(outDir) {
    const cacheDir = join(outDir, CACHE_DIR);
    if (!tryStatSync(cacheDir)?.isDirectory())
        return;
    let entries;
    try {
        entries = readdirSync(cacheDir);
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return;
        throw err;
    }
    for (const f of entries) {
        if (f === "extract.json" || (f.startsWith(`${EXTRACT_CACHE_PREFIX}.`) && f.endsWith(".json"))) {
            tryRmSync(join(cacheDir, f), { force: true });
        }
    }
}

const MAX_EXTRACT_STATS_CACHE = 2;
const extractStatsCache = new Map();

function setCachedExtractStats(absOut, stamp, rev, stats) {
    if (!extractStatsCache.has(absOut) && extractStatsCache.size >= MAX_EXTRACT_STATS_CACHE) {
        const oldest = extractStatsCache.keys().next().value;
        if (oldest !== undefined)
            extractStatsCache.delete(oldest);
    }
    extractStatsCache.delete(absOut);
    extractStatsCache.set(absOut, { stamp, rev, stats });
}

export function syncExtractStatsRevision(outDir) {
    if (!outDir)
        return;
    const absOut = resolve(outDir);
    const cached = extractStatsCache.get(absOut);
    if (!cached)
        return;
    const rev = sqliteWalRevision(absOut);
    if (rev)
        cached.rev = rev;
    else
        extractStatsCache.delete(absOut);
}

registerGraphCacheClearer((outDir, opts) => {
    if (opts?.keepPriorNodes)
        return;
    if (outDir !== undefined && outDir !== null)
        extractStatsCache.delete(resolve(outDir));
    else
        extractStatsCache.clear();
});

/**
 * Lightweight SQLite stat/hash index reader (`files` metadata only, zero `nodes_json` parsing).
 * Falls back to legacy `.cache/extract.<stamp>.json` when `index.sqlite` isn't populated yet.
 */
function readSqliteExtractRows(store, stamp, sql) {
    try {
        if (getSqliteMeta(store, "extractor_stamp") !== stamp)
            return null;
        return prepareStmt(store, sql).all();
    }
    catch (err) {
        if (err instanceof Error)
            return null;
        throw err;
    }
}

export function readExtractCacheStats(outDir) {
    const stamp = extractorStamp();
    if (stamp === null) {
        return { source: "none", extractor: "", stats: new Map(), cache: emptyExtractCache() };
    }
    const absOut = resolve(outDir);
    const rev = sqliteWalRevision(absOut);
    const cached = extractStatsCache.get(absOut);
    if (cached && cached.stamp === stamp && rev && sameWalRevision(cached.rev, rev)) {
        return { source: "sqlite", extractor: stamp, stats: cached.stats, cache: null };
    }
    const store = openSqliteStore(outDir, { create: false });
    const rows = store
        ? readSqliteExtractRows(store, stamp, "SELECT path, mtime_ms, size, content_hash FROM files")
        : null;
    if (rows !== null) {
        const stats = new Map();
        for (const r of rows) {
            stats.set(r.path, {
                mtimeMs: Number(r.mtime_ms),
                size: Number(r.size),
                hash: String(r.content_hash),
            });
        }
        if (stats.size > 0 || extractCachePath(outDir) === null || !readdirLegacyExtractExists(outDir)) {
            setCachedExtractStats(absOut, stamp, rev ?? sqliteWalRevision(absOut), stats);
            return { source: "sqlite", extractor: stamp, stats, cache: null };
        }
    }
    const legacy = readLegacyExtractCache(outDir, stamp);
    if (legacy) {
        return { source: "legacy", extractor: stamp, stats: null, cache: legacy };
    }
    return { source: "none", extractor: stamp, stats: new Map(), cache: emptyExtractCache() };
}

function readdirLegacyExtractExists(outDir) {
    const p = extractCachePath(outDir);
    return Boolean(p && tryStatSync(p));
}

function readLegacyExtractCache(outDir, stamp) {
    const path = extractCachePath(outDir);
    if (path === null || stamp === null)
        return null;
    const c = readJson(path);
    if (!c || c.version !== CACHE_VERSION || c.extractor !== stamp || typeof c.files !== "object") {
        return null;
    }
    return { version: c.version, extractor: c.extractor, files: c.files ?? {} };
}

/**
 * Load parsed `nodes` and `rawEdges` from SQLite `files` for only the requested relative paths.
 */
function parseSqliteExtractRow(r, loadFallbackNodes) {
    try {
        const nodes = r.nodes_json ? JSON.parse(r.nodes_json) : loadFallbackNodes(r.path);
        return {
            size: Number(r.size),
            mtimeMs: Number(r.mtime_ms),
            hash: String(r.content_hash),
            nodes,
            rawEdges: JSON.parse(r.raw_edges_json),
        };
    }
    catch (err) {
        if (err instanceof SyntaxError)
            return null;
        throw err;
    }
}

export function loadExtractCacheFiles(outDir, paths, opts = {}) {
    const out = new Map();
    const list = Array.isArray(paths) ? paths : [...paths];
    if (list.length === 0)
        return out;
    const store = openSqliteStore(outDir, { create: false });
    if (!store)
        return out;
    const rawEdgesOnly = Boolean(opts?.rawEdgesOnly);
    const loadNodes = rawEdgesOnly ? () => [] : (p) => queryNodesByPathFromSqlite(store, p);
    const CHUNK = 250;
    for (let off = 0; off < list.length; off += CHUNK) {
        const slice = list.slice(off, off + CHUNK);
        const placeholders = slice.map(() => "?").join(",");
        const cols = rawEdgesOnly
            ? "path, mtime_ms, size, content_hash, raw_edges_json"
            : "path, mtime_ms, size, content_hash, nodes_json, raw_edges_json";
        const rows = slice.length === 1
            ? prepareStmt(store, `SELECT ${cols} FROM files WHERE path = ?`).all(slice[0])
            : store.db.prepare(`SELECT ${cols} FROM files WHERE path IN (${placeholders})`).all(...slice);
        for (const r of rows) {
            const parsed = parseSqliteExtractRow(rawEdgesOnly ? { ...r, nodes_json: null } : r, loadNodes);
            if (parsed)
                out.set(r.path, parsed);
        }
    }
    return out;
}

/**
 * The cache for `outDir`, backed by `<outDir>/.cache/index.sqlite` (or an empty one
 * when absent, written by a different extractor stamp, or lacking an identity).
 */
function indexSqliteNodesByPath(store) {
    const map = new Map();
    for (const n of readGraphNodesFromSqlite(store)) {
        let arr = map.get(n.path);
        if (!arr) map.set(n.path, (arr = []));
        arr.push(n);
    }
    return map;
}

export function readExtractCache(outDir) {
    const stamp = extractorStamp();
    if (stamp === null) return emptyExtractCache();
    const store = openSqliteStore(outDir, { create: false });
    const rows = store
        ? readSqliteExtractRows(store, stamp, "SELECT path, mtime_ms, size, content_hash, nodes_json, raw_edges_json FROM files")
        : null;
    if (rows !== null) {
        const files = {};
        let nodesByPathFallback = null;
        const loadNodes = (p) => (nodesByPathFallback ??= indexSqliteNodesByPath(store)).get(p) ?? [];
        for (const r of rows) {
            const parsed = parseSqliteExtractRow(r, loadNodes);
            if (parsed)
                files[r.path] = parsed;
        }
        if (rows.length > 0 || !readdirLegacyExtractExists(outDir))
            return { version: CACHE_VERSION, extractor: stamp, files };
    }
    return readLegacyExtractCache(outDir, stamp) ?? emptyExtractCache();
}

function serializeExtractNodesJson(nodes) {
    const list = nodes ?? [];
    for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].body_text !== undefined) return JSON.stringify(list.map(stripNodeBodyText));
    }
    return JSON.stringify(list);
}

function updateInMemoryExtractStatsCache(outDir, store, stamp, delta) {
    const absOut = resolve(outDir);
    const cached = extractStatsCache.get(absOut);
    if (!cached || cached.stamp !== stamp) return;
    for (const rel of delta.deletePaths ?? []) cached.stats.delete(rel);
    for (const u of delta.updateStats ?? []) cached.stats.set(u.rel, { mtimeMs: u.mtimeMs ?? 0, size: u.size ?? 0, hash: u.hash ?? "" });
    for (const [rel, entry] of Object.entries(delta.upsertEntries ?? {})) {
        if (entry) cached.stats.set(rel, { mtimeMs: entry.mtimeMs ?? 0, size: entry.size ?? 0, hash: entry.hash ?? "" });
    }
    if (store.txDepth === 0) cached.rev = sqliteWalRevision(absOut);
}

/**
 * Apply incremental `files` table mutations (`upsertEntries`, `updateStats`, `deletePaths`)
 * inside SQLite in one atomic transaction (stripping `body_text` from persisted nodes).
 */
export function writeExtractCacheIncremental(outDir, delta = {}, opts = {}) {
    const stamp = extractorStamp();
    if (stamp === null) return false;
    const store = openSqliteStore(outDir, { create: true });
    withSqliteTransaction(store, () => {
        setSqliteMeta(store, "extractor_stamp", stamp);
        const delStmt = prepareStmt(store, "DELETE FROM files WHERE path = ?");
        for (const rel of delta.deletePaths ?? []) delStmt.run(rel);
        const statStmt = prepareStmt(store, "UPDATE files SET mtime_ms = ?, size = ?, content_hash = ? WHERE path = ?");
        for (const u of delta.updateStats ?? []) statStmt.run(u.mtimeMs ?? 0, u.size ?? 0, u.hash ?? "", u.rel);
        const upsertStmt = prepareStmt(store, "INSERT OR REPLACE INTO files(path, mtime_ms, size, content_hash, nodes_json, raw_edges_json) VALUES (?, ?, ?, ?, ?, ?)");
        const skipNodes = Boolean(delta.skipNodesJson || opts.skipNodesJson);
        for (const [rel, entry] of Object.entries(delta.upsertEntries ?? {})) {
            if (!entry) continue;
            upsertStmt.run(
                rel, entry.mtimeMs ?? 0, entry.size ?? 0, entry.hash ?? "",
                skipNodes ? "" : serializeExtractNodesJson(entry.nodes), JSON.stringify(entry.rawEdges ?? []),
            );
        }
    });
    if (!opts.skipCheckpoint && store.txDepth === 0) checkpointSqliteStore(outDir, "PASSIVE");
    updateInMemoryExtractStatsCache(outDir, store, stamp, delta);
    if (!delta.skipLegacyCleanup) unlinkLegacyExtractFiles(outDir);
    return true;
}

/**
 * Persist extracted file caches into `<outDir>/.cache/index.sqlite` (stripping `body_text`
 * from `nodes_json` to keep disk storage compact and below V8's 512MB JSON limit) and
 * unlink any legacy `.cache/extract.*.json` files.
 */
export function writeExtractCache(outDir, cache, opts = {}) {
    const stamp = extractorStamp();
    if (stamp === null)
        return false;
    const store = openSqliteStore(outDir, { create: true });
    const entries = cache?.files ?? {};
    const nextStats = new Map();
    const hasExistingFiles = Boolean(store.db.prepare("SELECT 1 FROM files LIMIT 1").get());
    withSqliteTransaction(store, () => {
        setSqliteMeta(store, "extractor_stamp", stamp);
        if (hasExistingFiles)
            store.db.exec("DELETE FROM files");
        const batch = createBatchInserter(
            store,
            "INSERT INTO files(path, mtime_ms, size, content_hash, nodes_json, raw_edges_json)",
            6,
            140
        );
        const skipNodesJson = Boolean(opts.skipNodesJson);
        for (const rel in entries) {
            if (!Object.hasOwn(entries, rel)) continue;
            const entry = entries[rel];
            if (!entry)
                continue;
            let nodesJson = "";
            if (!skipNodesJson) {
                const nodes = entry.nodes ?? [];
                let compactNodes = nodes;
                for (let i = 0; i < nodes.length; i++) {
                    if (nodes[i] && nodes[i].body_text !== undefined) {
                        compactNodes = nodes.map(stripNodeBodyText);
                        break;
                    }
                }
                nodesJson = JSON.stringify(compactNodes);
            }
            const mtimeMs = entry.mtimeMs ?? 0;
            const size = entry.size ?? 0;
            const hash = entry.hash ?? "";
            nextStats.set(rel, { mtimeMs, size, hash });
            batch.push(
                rel,
                mtimeMs,
                size,
                hash,
                nodesJson,
                JSON.stringify(entry.rawEdges ?? [])
            );
        }
        batch.flush();
    });
    if (!opts.skipCheckpoint && store.txDepth === 0) {
        checkpointSqliteStore(outDir, "PASSIVE");
    }
    const absOut = resolve(outDir);
    setCachedExtractStats(absOut, stamp, sqliteWalRevision(absOut), nextStats);
    if (!opts.skipLegacyCleanup)
        unlinkLegacyExtractFiles(outDir);
    return true;
}
function isRojoLuauFile(rel, opts) {
    if (!rel || !rel.endsWith(".lua"))
        return false;
    if (opts?.hasRojoProject)
        return true;
    return Boolean(opts?.rojoMountPrefixes?.some((p) => pathUnderPrefix(rel, p)));
}

function classifySourceFile(rel, opts = null) {
    const lang = languageOf(rel);
    const container = lang ? null : containerLangOf(rel);
    const generic = lang || container ? null : genericLangOf(rel);
    const label = languageLabelOf(rel) ?? container?.name ?? generic?.name ?? "unknown";
    const luauMode = generic?.name === "lua" && isRojoLuauFile(rel, opts);
    return { lang, container, generic, label, luauMode };
}

function isValidCachedNodes(cached, rel, classified = null) {
    if (!cached || !Array.isArray(cached.nodes) || !cached.nodes.every((n) => n && n.path === rel))
        return false;
    if (classified?.generic?.name === "lua") {
        const cachedLuau = Boolean(cached.nodes[0]?.luauMode);
        if (cachedLuau !== Boolean(classified.luauMode))
            return false;
    }
    return true;
}

function canReuseByStat(cached, f, rel, trustStat, classified = null) {
    return Boolean(
        trustStat &&
            cached?.hash &&
            !cached.error &&
            cached.size === f.size &&
            cached.mtimeMs === f.mtimeMs &&
            isValidCachedNodes(cached, rel, classified),
    );
}

function appendCachedResult(cached, label, state) {
    state.nodes.push(...cached.nodes);
    state.rawEdges.push(...cached.rawEdges);
    state.langs.add(label);
}

function compareUtf16Local(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

const EXTRACT_WORKER_PATH = fileURLToPath(new URL("./extract-worker.js", import.meta.url));
const WORKER_PARALLEL_THRESHOLD = 64;

function buildCleanWorkerEnv() {
    if (!("NODE_TEST_CONTEXT" in process.env))
        return process.env;
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    return env;
}

function itemParseWeight(it) {
    if (it.containerName)
        return 0.15;
    if (it.lang === "python")
        return 3.0;
    if (it.lang === "typescript" || it.lang === "tsx" || it.lang === "javascript" || it.lang === "jsx")
        return 2.8;
    if (it.lang === "go")
        return 1.8;
    if (it.lang)
        return 2.2;
    return 1.5;
}

function buildWeightedWorkerBuckets(sorted, workerCount) {
    const groups = new Map();
    let totalWeight = 0;
    for (let i = 0; i < sorted.length; i++) {
        const it = sorted[i];
        const w = itemParseWeight(it);
        totalWeight += w;
        const key = it.label || it.lang || it.containerName || it.genericName || "other";
        let g = groups.get(key);
        if (!g) {
            g = { weight: 0, items: [] };
            groups.set(key, g);
        }
        g.weight += w;
        g.items.push(it);
    }
    const targetPiece = Math.max(15, (totalWeight / workerCount) * 0.65);
    const pieces = [];
    for (const g of groups.values()) {
        if (g.weight <= targetPiece || g.items.length <= 16) {
            pieces.push(g);
            continue;
        }
        const splitCount = Math.max(2, Math.min(workerCount, Math.ceil(g.weight / targetPiece)));
        const step = Math.ceil(g.items.length / splitCount);
        for (let off = 0; off < g.items.length; off += step) {
            const sub = g.items.slice(off, off + step);
            let sw = 0;
            for (let k = 0; k < sub.length; k++)
                sw += itemParseWeight(sub[k]);
            pieces.push({ weight: sw, items: sub });
        }
    }
    pieces.sort((a, b) => b.weight - a.weight);
    const buckets = Array.from({ length: workerCount }, () => ({ weight: 0, items: [] }));
    for (const p of pieces) {
        let best = 0;
        for (let b = 1; b < workerCount; b++) {
            if (buckets[b].weight < buckets[best].weight)
                best = b;
        }
        buckets[best].weight += p.weight;
        for (let k = 0; k < p.items.length; k++)
            buckets[best].items.push(p.items[k]);
    }
    return buckets.map((b) => b.items).filter((arr) => arr.length > 0);
}

function spawnExtractWorkerTask(bucket, workerEnv, collectAskPayloads, askChunkPath, children, onBatch = null) {
    const slice = bucket.map((it) => ({
        abs: it.f.abs, rel: it.rel, size: it.f.size, mtimeMs: it.f.mtimeMs,
        lang: it.lang ?? null, genericName: it.generic?.name ?? null,
        containerName: it.container?.name ?? null, label: it.label, luauMode: Boolean(it.luauMode),
    }));
    return new Promise((resolveDone, rejectDone) => {
        const child = fork(EXTRACT_WORKER_PATH, [], {
            execArgv: ["--v8-pool-size=2"], serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"], env: workerEnv,
        });
        children.push(child);
        let stderrText = "";
        child.stderr?.on("data", (d) => { stderrText += String(d); });
        let settled = false;
        child.once("message", (msg) => {
            if (settled) return;
            settled = true;
            if (child.connected) {
                try { child.disconnect(); }
                catch (err) {
                    if (err?.code !== "ERR_IPC_CHANNEL_CLOSED")
                        throw err;
                }
            }
            if (msg?.fatal) { rejectDone(new Error(msg.fatal)); return; }
            const payload = {
                results: Array.isArray(msg?.results) ? msg.results : [],
                vocabPairs: Array.isArray(msg?.vocabPairs) ? msg.vocabPairs : null,
                askChunkPath: msg?.askChunkPath ?? null,
                termDict: Array.isArray(msg?.termDict) ? msg.termDict : null,
            };
            if (onBatch) {
                onBatch(payload);
                resolveDone();
                return;
            }
            resolveDone(payload);
        });
        child.once("error", (err) => { if (!settled) { settled = true; rejectDone(err); } });
        child.once("close", (code) => {
            if (!settled) { settled = true; rejectDone(new Error(`extract-worker closed with code ${code}${stderrText ? `: ${stderrText.trim()}` : ""}`)); }
        });
        child.send({ items: slice, collectAskPayloads, askChunkPath });
    });
}

function attachWorkerAskNodeMeta(askNodeMeta, r) {
    if (!askNodeMeta || r.nodes.length === 0) return;
    if (r.askOffs && r._fi >= 0) {
        for (let ni = 0; ni < r.nodes.length && ni < r.askOffs.length; ni++) {
            askNodeMeta.set(r.nodes[ni], { fi: r._fi, off: r.askOffs[ni] });
        }
        return;
    }
    if (!r.askBuf) return;
    const buf = Buffer.from(r.askBuf.buffer, r.askBuf.byteOffset, r.askBuf.byteLength);
    for (let ni = 0, off = 0; ni < r.nodes.length && off + 22 <= buf.length; ni++) {
        const tLen = (buf[off + 14] | (buf[off + 15] << 8) | (buf[off + 16] << 16) | (buf[off + 17] << 24)) >>> 0;
        const tfCount = (buf[off + 18] | (buf[off + 19] << 8) | (buf[off + 20] << 16) | (buf[off + 21] << 24)) >>> 0;
        askNodeMeta.set(r.nodes[ni], { buf, off });
        off += 22 + tLen + (tfCount << 1);
    }
}

function ingestSingleWorkerResult(r, fi, askNodeMeta, state, rawList) {
    if (!r.hash || r.error) {
        if (r.error) state.errors.push(r.error);
        if (!r.hash) state.mtimeDirty = true;
        else state.parsed++;
        state.entries[r.rel] = {
            size: r.size, mtimeMs: r.mtimeMs, hash: r.hash || "", nodes: [], rawEdges: [],
            ...(r.error ? { error: r.error } : {}),
        };
        return;
    }
    state.parsed++;
    if (r.warning) state.errors.push(r.warning);
    if (askNodeMeta) {
        r._fi = fi;
        attachWorkerAskNodeMeta(askNodeMeta, r);
    }
    for (let ni = 0; ni < r.nodes.length; ni++) state.nodes.push(r.nodes[ni]);
    rawList.push(r.rawEdges);
    state.langs.add(r.label);
    state.entries[r.rel] = { size: r.size, mtimeMs: r.mtimeMs, hash: r.hash, nodes: r.nodes, rawEdges: r.rawEdges };
}

function flushBucketRawEdges(bucketRawEdges, targetRawEdges) {
    for (let wi = 0; wi < bucketRawEdges.length; wi++) {
        const list = bucketRawEdges[wi];
        bucketRawEdges[wi] = null;
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
            const re = list[j];
            for (let k = 0; k < re.length; k++) targetRawEdges.push(re[k]);
        }
    }
}

function createWorkerStreamIntegrator(bucketCount, state, collectAskPayloads) {
    const askNodeMeta = collectAskPayloads ? (state.askNodeMeta ??= new WeakMap()) : null;
    const chunkFiles = collectAskPayloads ? new Array(bucketCount).fill(null) : null;
    const chunkTermDicts = collectAskPayloads ? new Array(bucketCount).fill(null) : null;
    const vocabSlots = new Array(bucketCount).fill(null);
    const bucketRawEdges = new Array(bucketCount);
    const ingestBatch = (batch, wi) => {
        let fi = -1;
        if (chunkFiles && batch.askChunkPath) {
            fi = wi;
            chunkFiles[wi] = batch.askChunkPath;
            chunkTermDicts[wi] = batch.termDict;
        }
        if (batch.vocabPairs) vocabSlots[wi] = batch.vocabPairs;
        const rawList = [];
        const results = batch.results;
        batch.results = null;
        for (let i = 0; i < results.length; i++) {
            const r = results[i];
            results[i] = null;
            ingestSingleWorkerResult(r, fi, askNodeMeta, state, rawList);
        }
        bucketRawEdges[wi] = rawList;
    };
    const finalize = () => {
        const vocabList = vocabSlots.filter(Boolean);
        if (vocabList.length > 0) state.workerVocabCounts = vocabList;
        if (askNodeMeta && chunkFiles) {
            askNodeMeta.chunkFiles = chunkFiles.filter(Boolean);
            askNodeMeta.chunkTermDicts = chunkTermDicts;
        }
        flushBucketRawEdges(bucketRawEdges, state.rawEdges);
    };
    return { ingestBatch, finalize };
}

function cleanupWorkerParseArtifacts(allocatedChunkPaths, completedCleanly, state, children) {
    const used = completedCleanly ? new Set(state.askNodeMeta?.chunkFiles ?? []) : null;
    for (const p of allocatedChunkPaths) {
        if (!used || !used.has(p))
            tryUnlinkSync(p);
    }
    for (const child of children) {
        if (child.exitCode === null && !child.killed) {
            try { child.kill(); }
            catch (err) {
                if (err?.code !== "ESRCH")
                    throw err;
            }
        }
    }
}

const mainWarmedDepthLangs = new Set();

function pickPrimaryDepthLang(sorted) {
    const counts = new Map();
    let best = null;
    let bestCnt = 0;
    for (let i = 0; i < sorted.length; i++) {
        const l = sorted[i].lang;
        if (!l)
            continue;
        const c = (counts.get(l) ?? 0) + 1;
        counts.set(l, c);
        if (c > bestCnt) {
            bestCnt = c;
            best = l;
        }
    }
    return best;
}

async function warmPrimaryDepthLangSafe(primaryLang, sampleRel) {
    try {
        await warmDepthGrammars([primaryLang]);
        extractFile(sampleRel, "import { x } from './x'; export class _W { m(a: number) { return x(a); } }", primaryLang);
        return true;
    }
    catch (err) {
        if (err instanceof Error)
            return false;
        throw err;
    }
}

async function parseQueuedWithWorkers(toParse, state, collectAskPayloads = false, onWorkersStarted = null) {
    const sorted = [...toParse].sort((a, b) => compareUtf16Local(a.label, b.label) || compareUtf16Local(a.rel, b.rel));
    const envWorkers = Number.parseInt(process.env.PLEXER_WORKERS ?? "", 10);
    const defaultCap = 8;
    const maxWorkers = Number.isInteger(envWorkers) && envWorkers >= 1
        ? Math.min(16, envWorkers)
        : Math.min(defaultCap, Math.max(1, availableParallelism() - 1));
    const workerCount = Math.min(maxWorkers, Math.floor(sorted.length / 32));
    if (workerCount <= 1) return false;

    const buckets = buildWeightedWorkerBuckets(sorted, workerCount);
    const workerEnv = buildCleanWorkerEnv();
    const children = [];
    const promises = [];
    const allocatedChunkPaths = [];
    const runNonce = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    let completedCleanly = false;
    const stream = createWorkerStreamIntegrator(buckets.length, state, collectAskPayloads);
    const primaryLang = pickPrimaryDepthLang(sorted);
    let warmPromise = null;
    let warmTimer = null;
    try {
        for (let wi = 0; wi < buckets.length; wi++) {
            const askChunkPath = collectAskPayloads ? join(tmpdir(), `plexer-ask-${runNonce}-${wi}.bin`) : null;
            if (askChunkPath) allocatedChunkPaths.push(askChunkPath);
            const bucketIdx = wi;
            promises.push(spawnExtractWorkerTask(buckets[wi], workerEnv, collectAskPayloads, askChunkPath, children, (batch) => stream.ingestBatch(batch, bucketIdx)));
        }
        if (onWorkersStarted) {
            try { onWorkersStarted(); }
            catch (err) { state.workerInitError = err instanceof Error ? err.message : String(err); }
        }
        if (primaryLang && !mainWarmedDepthLangs.has(primaryLang)) {
            mainWarmedDepthLangs.add(primaryLang);
            const sampleRel = sorted.find((it) => it.lang === primaryLang)?.rel ?? "__warmup__.ts";
            warmTimer = setTimeout(() => {
                warmTimer = null;
                warmPromise = warmPrimaryDepthLangSafe(primaryLang, sampleRel);
            }, 250);
            warmTimer.unref?.();
        }
        await Promise.all(promises);
        if (warmTimer) { clearTimeout(warmTimer); warmTimer = null; }
        if (warmPromise) await warmPromise;
        stream.finalize();
        completedCleanly = true;
        return true;
    } finally {
        if (warmTimer) clearTimeout(warmTimer);
        cleanupWorkerParseArtifacts(allocatedChunkPaths, completedCleanly, state, children);
    }
}

function inspectOrQueueSourceFile(f, prevCache, trustStat, state, opts = null, deferColdRead = false) {
    const rel = f.rel;
    const classified = classifySourceFile(rel, opts);
    const cached = prevCache.files[rel];
    if (canReuseByStat(cached, f, rel, trustStat, classified)) {
        state.entries[rel] = cached;
        state.reused++;
        appendCachedResult(cached, classified.label, state);
        return;
    }
    if (deferColdRead && !cached?.hash) {
        state.toParse.push({ f, rel, source: null, hash: null, ...classified });
        return;
    }
    let source;
    try {
        source = readSourceFile(f.abs);
    }
    catch (err) {
        const message = `${rel}: ${err instanceof Error ? err.message : String(err)}`;
        state.errors.push(message);
        state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash: "", nodes: [], rawEdges: [], error: message };
        state.mtimeDirty = true;
        return;
    }
    if (source === null) {
        state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash: "", nodes: [], rawEdges: [] };
        state.mtimeDirty = true;
        return;
    }
    const hash = contentHash(source);
    if (hash === cached?.hash && isValidCachedNodes(cached, rel, classified)) {
        state.entries[rel] = { ...cached, size: f.size, mtimeMs: f.mtimeMs };
        state.mtimeDirty = true;
        state.reused++;
        if (cached.error)
            state.errors.push(cached.error);
        else
            appendCachedResult(cached, classified.label, state);
        return;
    }
    state.toParse.push({ f, rel, source, hash, ...classified });
}

function runSingleFileExtractor(item, source, mods) {
    if (item.lang)
        return extractFile(item.rel, source, item.lang);
    if (item.container)
        return mods.container.extractContainer(item.rel, source, item.container);
    if (item.generic)
        return mods.generic.extractGeneric(item.rel, source, item.generic.name, item.luauMode ? { luauMode: true } : null);
    return null;
}

function parseQueuedItemSerial(item, state, mods) {
    const { f, rel, label } = item;
    let source = item.source;
    let hash = item.hash;
    item.source = null;
    if (source === null) {
        try { source = readSourceFile(f.abs); }
        catch (err) {
            const message = `${rel}: ${err instanceof Error ? err.message : String(err)}`;
            state.errors.push(message);
            state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash: "", nodes: [], rawEdges: [], error: message };
            state.mtimeDirty = true;
            return;
        }
        if (source === null) {
            state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash: "", nodes: [], rawEdges: [] };
            state.mtimeDirty = true;
            return;
        }
        hash = contentHash(source);
    }
    state.parsed++;
    try {
        const extracted = runSingleFileExtractor(item, source, mods);
        if (!extracted) return;
        if (extracted.warning) state.errors.push(extracted.warning);
        appendCachedResult(extracted, label, state);
        state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash, nodes: extracted.nodes, rawEdges: extracted.rawEdges };
    } catch (err) {
        const message = `${rel}: parse failed — ${err instanceof Error ? err.message : String(err)}`;
        state.errors.push(message);
        state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash, nodes: [], rawEdges: [], error: message };
    }
}

async function parseQueuedSourceFiles(state, collectAskPayloads = false, onWorkersStarted = null) {
    const { toParse } = state;
    if (toParse.length === 0) return;
    if (toParse.length >= WORKER_PARALLEL_THRESHOLD && process.env.PLEXER_NO_WORKERS !== "1") {
        if (await parseQueuedWithWorkers(toParse, state, collectAskPayloads, onWorkersStarted)) {
            toParse.length = 0;
            return;
        }
    }
    const depthLangs = new Set(toParse.map((p) => p.lang).filter(Boolean));
    const genericLangs = new Set(toParse.map((p) => p.generic?.name).filter(Boolean));
    if (toParse.some((p) => p.luauMode)) genericLangs.add("luau");
    const containerLangs = new Set(toParse.map((p) => p.container?.name).filter(Boolean));
    const [genericMod, containerMod] = await Promise.all([
        genericLangs.size ? loadGenericExtractMod() : Promise.resolve(null),
        containerLangs.size ? loadContainerExtractMod() : Promise.resolve(null),
    ]);
    await Promise.all([
        depthLangs.size ? warmDepthGrammars(depthLangs) : Promise.resolve(),
        genericLangs.size ? genericMod.warmGenericGrammars(genericLangs) : Promise.resolve(),
        containerLangs.size ? containerMod.warmContainerGrammars(containerLangs) : Promise.resolve(),
    ]);
    const mods = { generic: genericMod, container: containerMod };
    for (const item of toParse) parseQueuedItemSerial(item, state, mods);
    toParse.length = 0;
}

/**
 * Shared 3-tier classification, cache replay, concurrent WASM warming, and
 * extraction used by `buildGraph` and `checkGraph`.
 */
export async function extractSourceFiles(files, prevCache, opts = {}) {
    const trustStat = (opts.trustStat ?? true) && process.env.PLEXER_REFRESH !== "hash";
    const deferColdRead = files.length >= WORKER_PARALLEL_THRESHOLD && process.env.PLEXER_NO_WORKERS !== "1";
    const state = {
        nodes: [],
        rawEdges: [],
        langs: new Set(),
        errors: [],
        entries: {},
        toParse: [],
        parsed: 0,
        reused: 0,
        mtimeDirty: false,
    };
    for (let i = 0; i < files.length; i++) {
        opts.onProgress?.({ phase: "parse", index: i, total: files.length, file: files[i].rel });
        inspectOrQueueSourceFile(files[i], prevCache, trustStat, state, opts, deferColdRead);
    }
    await parseQueuedSourceFiles(state, Boolean(opts.collectAskPayloads), opts.onWorkersStarted ?? null);
    const { nodes, rawEdges, langs, errors, entries, parsed, reused, mtimeDirty, askNodeMeta, workerVocabCounts } = state;
    return { nodes, rawEdges, langs, errors, entries, parsed, reused, mtimeDirty, askNodeMeta, workerVocabCounts };
}

/**
 * Metadata-first incremental extractor backed by SQLite `files`.
 * Only reads & parses modified/added files (`dirtyPaths`), deferring AST deserialization of
 * unchanged files unless downstream callers request specific `loadExtractCacheFiles` paths.
 */
function readPriorRojoLuaMode(outDir, statsInfo) {
    if (statsInfo.source !== "sqlite") return null;
    const store = openSqliteStore(outDir, { create: false });
    if (!store) return null;
    try { return getSqliteMeta(store, "rojo_lua_mode") === "1"; }
    catch (err) {
        if (err instanceof Error) return null;
        throw err;
    }
}

function readIncrementalCandidateFile(f, classified, st, checkHashMatch, dirtyPaths, mtimeUpdates, cleanPaths, state) {
    const rel = f.rel;
    let source;
    try {
        source = readSourceFile(f.abs);
    } catch (err) {
        const message = `${rel}: ${err instanceof Error ? err.message : String(err)}`;
        state.errors.push(message);
        state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash: "", nodes: [], rawEdges: [], error: message };
        dirtyPaths.add(rel);
        state.mtimeDirty = true;
        return;
    }
    if (source === null) {
        state.entries[rel] = { size: f.size, mtimeMs: f.mtimeMs, hash: "", nodes: [], rawEdges: [] };
        dirtyPaths.add(rel);
        state.mtimeDirty = true;
        return;
    }
    const hash = contentHash(source);
    if (st && st.hash && hash === st.hash && checkHashMatch) {
        mtimeUpdates.push({ rel, size: f.size, mtimeMs: f.mtimeMs, hash });
        state.mtimeDirty = true;
        state.reused++;
        cleanPaths?.add(rel);
        state.langs.add(classified.label);
        return;
    }
    dirtyPaths.add(rel);
    state.toParse.push({ f, rel, source, hash, ...classified });
}

async function extractWithKnownSmallDrift(files, knownDrift, statsMap, opts) {
    const targetRels = new Set([...knownDrift.changed, ...knownDrift.added]);
    const targetFiles = files.filter((f) => targetRels.has(f.rel));
    const dirtyPaths = new Set();
    const mtimeUpdates = [];
    const state = {
        nodes: [], rawEdges: [], langs: new Set(), errors: [], entries: {}, toParse: [],
        parsed: 0, reused: Math.max(0, files.length - targetFiles.length), mtimeDirty: false,
    };
    for (const f of targetFiles) {
        readIncrementalCandidateFile(f, classifySourceFile(f.rel, opts), statsMap.get(f.rel), true, dirtyPaths, mtimeUpdates, null, state);
    }
    await parseQueuedSourceFiles(state);
    const cleanPaths = new Set();
    for (const f of files) {
        if (!dirtyPaths.has(f.rel)) cleanPaths.add(f.rel);
    }
    return {
        mode: "sqlite", usedKnownDrift: true,
        nodes: state.nodes, rawEdges: state.rawEdges, langs: state.langs, errors: state.errors,
        entries: state.entries, parsed: state.parsed, reused: state.reused, mtimeDirty: state.mtimeDirty,
        dirtyPaths, deletedPaths: [], cleanPaths, mtimeUpdates,
    };
}

/**
 * Metadata-first incremental extractor backed by SQLite `files`.
 * Only reads & parses modified/added files (`dirtyPaths`), deferring AST deserialization of
 * unchanged files unless downstream callers request specific `loadExtractCacheFiles` paths.
 */
export async function extractSourceFilesIncremental(files, outDir, opts = {}) {
    const useCache = opts.reuse !== false;
    const statsInfo = useCache ? readExtractCacheStats(outDir) : { source: "none", stats: new Map(), cache: emptyExtractCache() };
    const priorRojoMode = readPriorRojoLuaMode(outDir, statsInfo);
    const luaModeMismatch = priorRojoMode !== null && priorRojoMode !== Boolean(opts.hasRojoProject);
    if (statsInfo.source !== "sqlite") {
        const prevCache = statsInfo.source === "legacy" ? statsInfo.cache : emptyExtractCache();
        const full = await extractSourceFiles(files, prevCache, opts);
        return { mode: "full", ...full, dirtyPaths: new Set(files.map((f) => f.rel)), deletedPaths: [], cleanPaths: new Set(), mtimeUpdates: [] };
    }
    const trustStat = (opts.trustStat ?? true) && process.env.PLEXER_REFRESH !== "hash";
    const statsMap = statsInfo.stats;
    const kd = opts.knownDrift;
    if (kd && trustStat && !luaModeMismatch && Array.isArray(kd.removed) && kd.removed.length === 0 && Array.isArray(kd.changed) && Array.isArray(kd.added) && kd.changed.length + kd.added.length <= 32 && statsMap.size > 0) {
        return extractWithKnownSmallDrift(files, kd, statsMap, opts);
    }

    const seenPaths = new Set();
    const cleanPaths = new Set();
    const dirtyPaths = new Set();
    const mtimeUpdates = [];
    const state = { nodes: [], rawEdges: [], langs: new Set(), errors: [], entries: {}, toParse: [], parsed: 0, reused: 0, mtimeDirty: false };
    const deferColdRead = files.length >= WORKER_PARALLEL_THRESHOLD && process.env.PLEXER_NO_WORKERS !== "1";
    for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const rel = f.rel;
        seenPaths.add(rel);
        opts.onProgress?.({ phase: "parse", index: i, total: files.length, file: rel });
        const classified = classifySourceFile(rel, opts);
        const st = statsMap.get(rel);
        const luaMismatchFile = luaModeMismatch && rel.endsWith(".lua");
        if (trustStat && !luaMismatchFile && st && st.hash && st.size === f.size && st.mtimeMs === f.mtimeMs) {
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
        readIncrementalCandidateFile(f, classified, st, !luaMismatchFile, dirtyPaths, mtimeUpdates, cleanPaths, state);
    }
    const deletedPaths = [...statsMap.keys()].filter((oldPath) => !seenPaths.has(oldPath));
    await parseQueuedSourceFiles(state, Boolean(opts.collectAskPayloads), opts.onWorkersStarted ?? null);
    return {
        mode: "sqlite",
        nodes: state.nodes, rawEdges: state.rawEdges, langs: state.langs, errors: state.errors,
        entries: state.entries, parsed: state.parsed, reused: state.reused, mtimeDirty: state.mtimeDirty,
        askNodeMeta: state.askNodeMeta ?? null, workerVocabCounts: state.workerVocabCounts ?? null,
        dirtyPaths, deletedPaths, cleanPaths, mtimeUpdates,
    };
}
