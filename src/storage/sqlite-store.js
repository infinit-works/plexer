/**
 * Built-in `node:sqlite` WAL-backed persistence store at `<outDir>/.cache/index.sqlite`.
 */
import { existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS, registerGraphCacheClearer, statOf } from "../util/fs.js";
export { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS };
import { readCheckoutHeadSha } from "../util/git.js";
import { CACHE_DIR } from "../util/paths.js";
import { serializeGraph, writeSerializedGraph } from "./wiring-io.js";

function loadNodeSqlite() {
    const orig = process.emitWarning;
    process.emitWarning = function (warning, ...args) {
        const type = typeof args[0] === "string" ? args[0] : (args[0]?.type ?? warning?.name);
        const msg = typeof warning === "string" ? warning : warning?.message;
        if (type === "ExperimentalWarning" && typeof msg === "string" && msg.includes("SQLite")) return;
        return orig.call(this, warning, ...args);
    };
    try { return createRequire(import.meta.url)("node:sqlite"); }
    finally { process.emitWarning = orig; }
}

export const DatabaseSync = loadNodeSqlite().DatabaseSync;

export const SQLITE_FILE = "index.sqlite";
export const SQLITE_SCHEMA_VERSION = 5;
const GRAPH_RELATIONS_LIST = [
    "calls", "references", "imports", "reexports", "contains", "extends", "implements",
    "overrides", "instantiates", "decorates", "schema_link", "doc_link", "manifest_link",
    "workflow_link", "asset_link", "dynamic_load", "mount_link",
];
export const GRAPH_RELATIONS = new Set(GRAPH_RELATIONS_LIST);
const MAX_OPEN_STORES = 12;
const MAX_CACHED_STMTS = 64;

const ASK_TERM_POSTINGS_DDL = `CREATE TABLE IF NOT EXISTS ask_term_postings (
  channel TEXT NOT NULL, term TEXT NOT NULL, df INTEGER NOT NULL, postings BLOB NOT NULL,
  PRIMARY KEY (channel, term)
) WITHOUT ROWID;`;

const WAVE1_ADDITIVE_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS ast_shingles (
  file TEXT NOT NULL, symbol_id TEXT NOT NULL, kind TEXT NOT NULL,
  start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, token_count INTEGER NOT NULL,
  shingle_hashes_blob BLOB NOT NULL, PRIMARY KEY (file, symbol_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS health_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, git_sha TEXT, scope TEXT,
  objective_score REAL NOT NULL, dim_scores_json TEXT NOT NULL DEFAULT '{}',
  findings_count INTEGER NOT NULL DEFAULT 0, waived_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_health_runs_created ON health_runs(created_at DESC);
CREATE TABLE IF NOT EXISTS health_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, rule TEXT NOT NULL,
  category TEXT NOT NULL, severity TEXT NOT NULL, file TEXT NOT NULL,
  start_line INTEGER NOT NULL DEFAULT 0, end_line INTEGER NOT NULL DEFAULT 0,
  symbol TEXT, message TEXT NOT NULL, waived INTEGER NOT NULL DEFAULT 0, waiver_reason TEXT,
  FOREIGN KEY (run_id) REFERENCES health_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_health_findings_run ON health_findings(run_id);
CREATE INDEX IF NOT EXISTS idx_health_findings_file ON health_findings(file);
CREATE INDEX IF NOT EXISTS idx_health_findings_rule ON health_findings(rule);
CREATE TABLE IF NOT EXISTS friction_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, kind TEXT NOT NULL,
  command TEXT, duration_ms INTEGER, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_friction_events_created ON friction_events(created_at DESC);`;

const SCHEMA_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY, mtime_ms REAL NOT NULL, size INTEGER NOT NULL,
  content_hash TEXT NOT NULL, nodes_json TEXT NOT NULL, raw_edges_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS symbol_deps (
  source_path TEXT NOT NULL, dep_key TEXT NOT NULL, PRIMARY KEY (source_path, dep_key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
  span TEXT NOT NULL, signature TEXT, exported INTEGER NOT NULL, origin TEXT, owner TEXT,
  body_hash TEXT, chars INTEGER, summary TEXT, extra_json TEXT
);
CREATE TABLE IF NOT EXISTS graph_edges (
  source TEXT NOT NULL, source_path TEXT NOT NULL, relation TEXT NOT NULL, target TEXT NOT NULL,
  target_path TEXT, confidence TEXT NOT NULL DEFAULT 'extracted', type_only INTEGER NOT NULL DEFAULT 0,
  sites_blob BLOB, meta_json TEXT, PRIMARY KEY (source, relation, target)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS search_docs (
  id INTEGER PRIMARY KEY, node_id TEXT NOT NULL, path TEXT NOT NULL, length INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_docs_path ON search_docs(path);
CREATE TABLE IF NOT EXISTS search_terms (term TEXT PRIMARY KEY, pairs BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ask_docs (
  doc_id INTEGER PRIMARY KEY, node_id TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
  name TEXT NOT NULL, span TEXT NOT NULL, signature TEXT, summary TEXT, exported INTEGER NOT NULL,
  field_lens_json TEXT NOT NULL DEFAULT '{}', len_name INTEGER NOT NULL DEFAULT 0,
  len_path INTEGER NOT NULL DEFAULT 0, len_sig INTEGER NOT NULL DEFAULT 0,
  len_summary INTEGER NOT NULL DEFAULT 0, len_literals INTEGER NOT NULL DEFAULT 0,
  len_body INTEGER NOT NULL DEFAULT 0, len_exact INTEGER NOT NULL DEFAULT 0,
  pagerank REAL NOT NULL DEFAULT 0, terms_blob BLOB
);
CREATE TABLE IF NOT EXISTS ask_postings (
  channel TEXT NOT NULL, term TEXT NOT NULL, doc_id INTEGER NOT NULL, tf INTEGER NOT NULL,
  PRIMARY KEY (channel, term, doc_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ask_df (
  channel TEXT NOT NULL, term TEXT NOT NULL, df INTEGER NOT NULL, PRIMARY KEY (channel, term)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ask_vocab (
  kind TEXT NOT NULL, token TEXT NOT NULL, df INTEGER NOT NULL, PRIMARY KEY (kind, token)
) WITHOUT ROWID;
${ASK_TERM_POSTINGS_DDL}
CREATE TABLE IF NOT EXISTS ask_embeddings (
  node_id TEXT PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL, scale REAL NOT NULL,
  vector BLOB NOT NULL, body_hash TEXT, updated_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_ask_embeddings_model ON ask_embeddings(model);
${WAVE1_ADDITIVE_TABLES_DDL}`;

const DROP_TABLES_SQL = [
    "ask_embeddings", "search_docs", "search_terms",
    "ask_doc_terms", "ask_term_postings", "ask_vocab", "ask_df", "ask_postings",
    "ask_docs", "graph_edges", "graph_nodes", "symbol_deps", "files", "meta",
].map((t) => `DROP TABLE IF EXISTS ${t};`).join("\n");

const openStores = new Map();
const queryCacheInvalidators = new Set();
export const registerSqliteQueryCacheInvalidator = (fn) => { if (typeof fn === "function") queryCacheInvalidators.add(fn); };
const notifySqliteMutation = (outDir) => { for (const fn of queryCacheInvalidators) fn(outDir); };

export const sqliteStorePath = (outDir) => join(resolve(outDir), CACHE_DIR, SQLITE_FILE);
export const sqliteStoreExists = (outDir) => existsSync(sqliteStorePath(outDir));
const toU8 = (blob) => (blob instanceof Uint8Array ? blob : new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength));
const parseJsonSafe = (raw, fallback) => { if (!raw) return fallback; try { return JSON.parse(raw); } catch { return fallback; } };
const withMissingTableFallback = (fn, fallback) => { try { return fn(); } catch (err) { if (err && /no such table/i.test(String(err.message ?? err))) return fallback; throw err; } };

export function sqliteWalRevision(outDir, existingStore = null) {
    const absDir = resolve(outDir);
    const dbPath = sqliteStorePath(absDir);
    const main = statOf(dbPath);
    if (!main) return null;
    const wal = statOf(`${dbPath}-wal`);
    let dataVersion = 0;
    let graphVersion = "";
    const store = existingStore ?? openSqliteStore(absDir, { create: false, readOnly: true });
    if (store && !store.closed) {
        try {
            dataVersion = Number(prepareStmt(store, "PRAGMA data_version").get()?.data_version ?? 0);
            graphVersion = getSqliteMeta(store, "graph_version") ?? "";
        } catch {
            return null;
        }
    }
    return {
        dev: main.dev, ino: main.ino, mtimeMs: main.mtimeMs, size: main.size,
        walMtimeMs: wal?.mtimeMs ?? 0, walSize: wal?.size ?? 0, dataVersion, graphVersion,
    };
}

export function sameWalRevision(a, b) {
    if (!a || !b) return a === b;
    return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size
        && a.walMtimeMs === b.walMtimeMs && a.walSize === b.walSize
        && (a.dataVersion ?? 0) === (b.dataVersion ?? 0)
        && (a.graphVersion ?? "") === (b.graphVersion ?? "");
}

export function cleanupLegacyCacheFiles(outDir) {
    const cacheDir = join(resolve(outDir), CACHE_DIR);
    let entries;
    try { entries = readdirSync(cacheDir); } catch { return; }
    for (const f of entries) {
        if (f === "ask-index.json" || f === "extract.json" || (f.startsWith("extract.") && f.endsWith(".json"))) {
            try { unlinkSync(join(cacheDir, f)); } catch { /* best-effort */ }
        }
    }
}

function configurePragmas(db, readOnly = false) {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (!readOnly) {
        const mode = db.prepare("PRAGMA journal_mode;").get()?.journal_mode;
        if (String(mode || "").toLowerCase() !== "wal") db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 4000;");
    }
    db.exec("PRAGMA foreign_keys = ON; PRAGMA cache_size = -2000; PRAGMA mmap_size = 0; PRAGMA temp_store = MEMORY;");
}

function resetSchema(db) {
    db.exec(DROP_TABLES_SQL);
    db.exec(SCHEMA_TABLES_DDL);
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SQLITE_SCHEMA_VERSION));
}

const ARTIFACT_FILTER = "relation IN ('doc_link','manifest_link','workflow_link','schema_link','mount_link','asset_link')";
const ARTIFACT_TARGET_INDEX = `CREATE INDEX IF NOT EXISTS idx_graph_artifact_targets
    ON graph_edges(target_path, target, relation) WHERE ${ARTIFACT_FILTER};`;

export function hasIncomingArtifact(store, paths, { mountsOnly = false } = {}) {
    const mount = mountsOnly ? " AND relation = 'mount_link'" : "";
    const stmt = prepareStmt(store, `SELECT 1 FROM graph_edges WHERE ${ARTIFACT_FILTER}${mount}
        AND (target_path = ? OR target = ?) LIMIT 1`);
    for (const path of paths) if (stmt.get(path, path)) return true;
    return false;
}

function ensureSchema(db) {
    const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    const hasCol = (tbl, col) => Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${tbl}') WHERE name = ?`).get(col));
    if (!hasTable("meta")) return resetSchema(db);
    const ver = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!ver || String(ver.value) !== String(SQLITE_SCHEMA_VERSION) || !hasTable("ask_embeddings") || !hasCol("graph_edges", "sites_blob") || !hasCol("graph_edges", "confidence")) {
        return resetSchema(db);
    }
    if (!hasTable("ask_term_postings")) db.exec(ASK_TERM_POSTINGS_DDL);
    if (!hasCol("ask_docs", "terms_blob")) db.exec("ALTER TABLE ask_docs ADD COLUMN terms_blob BLOB;");
    db.exec(WAVE1_ADDITIVE_TABLES_DDL);
    db.exec("CREATE INDEX IF NOT EXISTS idx_graph_nodes_name_lower ON graph_nodes(LOWER(name));");
    db.exec(ARTIFACT_TARGET_INDEX);
    db.exec("DROP TABLE IF EXISTS ask_doc_terms;");
}

function closeEntry(key, entry, checkpoint = true) {
    if (!entry) return;
    entry.closed = true;
    if (openStores.get(key) === entry) openStores.delete(key);
    entry.stmts.clear();
    if (checkpoint && !entry.readOnly) {
        try { entry.db.exec("PRAGMA wal_checkpoint(PASSIVE);"); } catch { /* non-fatal */ }
    }
    try { entry.db.close(); } catch { /* ignore */ }
}

export function closeSqliteStores(outDir) {
    if (outDir !== undefined && outDir !== null) {
        const key = resolve(outDir);
        return closeEntry(key, openStores.get(key));
    }
    for (const [key, entry] of [...openStores.entries()]) closeEntry(key, entry);
}

function isReadOnlyOpenError(err) {
    if (!err || typeof err !== "object") return false;
    const code = String(err.code ?? "");
    const errcode = Number(err.errcode);
    if (code === "EACCES" || code === "EROFS" || code === "EPERM") return true;
    if (errcode === 8 || errcode === 1032 || errcode === 1555) return true;
    return /readonly|read-only/i.test(String(err.message ?? ""));
}

function openSqliteHandleWithFallback(dbPath, readOnly, create, diskSig) {
    let db;
    try {
        db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
        configurePragmas(db, readOnly);
        if (!readOnly) ensureSchema(db);
        return { db, isReadOnly: readOnly };
    } catch (err) {
        try { db?.close(); } catch { /* ignore */ }
        if (!create && !readOnly && diskSig && isReadOnlyOpenError(err)) {
            db = new DatabaseSync(dbPath, { readOnly: true });
            configurePragmas(db, true);
            return { db, isReadOnly: true };
        }
        throw err;
    }
}

export function openSqliteStore(outDir, opts = {}) {
    const create = opts.create !== false;
    const readOnly = Boolean(opts.readOnly);
    const key = resolve(outDir);
    const dbPath = sqliteStorePath(key);
    const existing = openStores.get(key);
    const diskSig = statOf(dbPath);
    if (existing) {
        const replaced = !diskSig || diskSig.ino !== existing.ino || diskSig.dev !== existing.dev;
        if (!replaced && !(!readOnly && existing.readOnly)) {
            openStores.delete(key);
            openStores.set(key, existing);
            return existing;
        }
        if (existing.txDepth > 0) {
            if (!replaced && !readOnly && existing.readOnly) {
                throw new Error(`Cannot reopen SQLite store read-write while transaction is active: ${dbPath}`);
            }
            // Detach rather than close so the in-flight transaction can finish or roll back cleanly.
            existing.detached = true;
            openStores.delete(key);
        } else {
            closeEntry(key, existing, false);
        }
    }
    if (openStores.size >= MAX_OPEN_STORES) {
        let evictCount = 0;
        for (const [k, e] of openStores.entries()) {
            if (e.txDepth === 0) { closeEntry(k, e, true); evictCount++; break; }
        }
        if (evictCount === 0 && openStores.size >= MAX_OPEN_STORES) {
            // All cached handles are currently inside transactions; avoid killing active handles.
        }
    }
    if (!diskSig && !create) return null;
    if (create) mkdirSync(join(key, CACHE_DIR), { recursive: true });
    const { db, isReadOnly } = openSqliteHandleWithFallback(dbPath, readOnly, create, diskSig);
    const sig = statOf(dbPath);
    const store = {
        outDir: key, dbPath, db, stmts: new Map(),
        ino: sig?.ino ?? null, dev: sig?.dev ?? null, readOnly: isReadOnly, txDepth: 0, closed: false,
    };
    openStores.set(key, store);
    return store;
}

function touchStmt(store, key, stmt) {
    if (store.stmts.size >= MAX_CACHED_STMTS && !store.stmts.has(key)) {
        const oldestKey = store.stmts.keys().next().value;
        if (oldestKey !== undefined) {
            const oldest = store.stmts.get(oldestKey);
            store.stmts.delete(oldestKey);
            if (oldest && typeof oldest.close === "function") {
                try { oldest.close(); } catch { /* ignore */ }
            }
        }
    }
    store.stmts.delete(key);
    store.stmts.set(key, stmt);
    return stmt;
}

export function prepareStmt(store, sql) {
    const cached = store.stmts.get(sql);
    if (cached !== undefined) return touchStmt(store, sql, cached);
    return touchStmt(store, sql, store.db.prepare(sql));
}

export function prepareArrayStmt(store, sql) {
    const cacheKey = "arr:" + sql;
    const cached = store.stmts.get(cacheKey);
    if (cached !== undefined) return touchStmt(store, cacheKey, cached);
    const raw = store.db.prepare(sql);
    if (typeof raw.setReturnArrays === "function") {
        raw.setReturnArrays(true);
        return touchStmt(store, cacheKey, raw);
    }
    return touchStmt(store, cacheKey, null);
}

const BATCH_PLACEHOLDER_CACHE = new Map();

function getBatchValuesPlaceholders(colsPerRow, batchRows) {
    const k = `${colsPerRow}x${batchRows}`;
    let cached = BATCH_PLACEHOLDER_CACHE.get(k);
    if (!cached) {
        const oneRow = `(${new Array(colsPerRow).fill("?").join(", ")})`;
        cached = new Array(batchRows).fill(oneRow).join(", ");
        BATCH_PLACEHOLDER_CACHE.set(k, cached);
    }
    return cached;
}

export function createBatchInserter(store, sqlPrefix, colsPerRow, batchRows = 64, onFlush = null) {
    const safeRows = Math.max(1, Math.min(batchRows, Math.floor(1024 / colsPerRow)));
    const statement = (rows) => prepareStmt(store, `${sqlPrefix} VALUES ${getBatchValuesPlaceholders(colsPerRow, rows)}`);
    let batchStmt = null;
    let tailStmt = null;
    let singleStmt = null;
    const cap = colsPerRow * safeRows;
    const buf = new Array(cap);
    let idx = 0;
    const flushBatch = () => {
        batchStmt ??= statement(safeRows);
        batchStmt.run(...buf);
        idx = 0;
        if (onFlush) onFlush();
    };
    const flush = () => {
        if (idx === 0) { buf.fill(null); return; }
        // Reuse a fixed statement for partial batches without caching one SQL
        // string per tail length. Keep blob arenas alive until all rows land.
        const stride = 32 * colsPerRow;
        let off = 0;
        if (idx >= stride) {
            tailStmt ??= statement(32);
            for (; off + stride <= idx; off += stride) tailStmt.run(...buf.slice(off, off + stride));
        }
        if (off < idx) {
            singleStmt ??= statement(1);
            for (; off < idx; off += colsPerRow) singleStmt.run(...buf.slice(off, off + colsPerRow));
        }
        idx = 0;
        buf.fill(null);
        if (onFlush) onFlush();
    };
    function push() {
        for (let k = 0; k < colsPerRow; k++) buf[idx + k] = arguments[k];
        idx += colsPerRow;
        if (idx >= cap) flushBatch();
    }
    return { push, flush };
}

export function withSqliteTransaction(store, fn) {
    const prevDepth = store.txDepth;
    const sp = prevDepth === 0 ? null : `sp_${prevDepth + 1}`;
    store.db.exec(sp ? `SAVEPOINT ${sp}` : "BEGIN IMMEDIATE");
    store.txDepth = prevDepth + 1;
    try {
        const result = fn(store);
        store.db.exec(sp ? `RELEASE SAVEPOINT ${sp}` : "COMMIT");
        return result;
    } catch (err) {
        try { store.db.exec(sp ? `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};` : "ROLLBACK"); }
        catch { /* ignore rollback errors */ }
        throw err;
    } finally {
        store.txDepth = prevDepth;
        if (store.detached && prevDepth === 0) closeEntry(store.outDir, store, true);
    }
}

export function checkpointSqliteStore(outDir, mode = "TRUNCATE") {
    const store = openStores.get(resolve(outDir));
    if (!store || store.readOnly) return false;
    const safeMode = mode === "PASSIVE" || mode === "FULL" || mode === "RESTART" ? mode : "TRUNCATE";
    try { store.db.exec(`PRAGMA wal_checkpoint(${safeMode});`); return true; }
    catch (err) { if (err && typeof err === "object" && ("code" in err || "errcode" in err)) return false; throw err; }
}

export function stripNodeBodyText(node) {
    if (!node || typeof node !== "object" || node.body_text === undefined) return node;
    const { body_text: _ignored, ...rest } = node;
    return rest;
}

export const getSqliteMeta = (store, key) => prepareStmt(store, "SELECT value FROM meta WHERE key = ?").get(String(key))?.value ?? null;

export function getAllSqliteMeta(store) {
    const out = {};
    for (const r of prepareStmt(store, "SELECT key, value FROM meta").all()) out[r.key] = r.value;
    return out;
}

export const setSqliteMeta = (store, key, value) => {
    prepareStmt(store, "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(String(key), String(value));
};

export function setSqliteMetaMany(store, entries) {
    const stmt = prepareStmt(store, "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
    for (const [k, v] of (Array.isArray(entries) ? entries : Object.entries(entries))) {
        if (v !== undefined && v !== null) stmt.run(String(k), typeof v === "string" ? v : JSON.stringify(v));
    }
}

const NODE_BASE_KEYS = new Set([
    "id", "path", "kind", "name", "span", "signature", "exported",
    "origin", "owner", "body_hash", "chars", "summary", "body_text",
]);

function encodeNodeExtraJson(node) {
    let extra = null;
    for (const k in node) {
        const v = node[k];
        if (NODE_BASE_KEYS.has(k) || v === undefined || (k === "summary_state" && v === "pending") || (k === "crux" && v === null)) continue;
        (extra ??= {})[k] = v;
    }
    return extra ? JSON.stringify(extra) : null;
}

const CANON_NODE_KIND = new Map([
    "file", "function", "method", "class", "interface", "type", "enum", "const", "variable",
    "field", "property", "module", "namespace", "struct", "trait", "symbol", "doc", "manifest",
    "workflow", "web", "asset", "config", "other",
].map((x) => [x, x]));
const CANON_EDGE_REL = new Map(GRAPH_RELATIONS_LIST.map((x) => [x, x]));
const CANON_ORIGIN = new Map(["ast", "doc", "dep", "artifact"].map((x) => [x, x]));
const CANON_CONF = new Map(["extracted", "inferred", "ambiguous", "interface_dispatch"].map((x) => [x, x]));

export function decodeNodeRow(id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json) {
    const node = {
        id, path, kind: CANON_NODE_KIND.get(kind) ?? kind, name, span,
        exported: Boolean(exported), summary_state: "pending", summary: summary ?? null, crux: null,
    };
    if (signature != null) node.signature = signature;
    if (origin != null) node.origin = CANON_ORIGIN.get(origin) ?? origin;
    if (owner != null) node.owner = owner;
    if (body_hash != null) node.body_hash = body_hash;
    if (chars != null) node.chars = Number(chars);
    const extra = parseJsonSafe(extra_json, null);
    if (extra && typeof extra === "object") Object.assign(node, extra);
    return node;
}

const SITES_SCRATCH = new Uint8Array(4096);
const SINGLE_BYTE_SITES_BLOBS = Array.from({ length: 128 }, (_, i) => new Uint8Array([i]));

export function encodeSitesBlob(sites) {
    if (!Array.isArray(sites) || sites.length === 0) return null;
    if (sites.length === 1) {
        const v0 = sites[0];
        if (!Number.isInteger(v0) || v0 < 0 || v0 > 0x7fffffff) return undefined;
        if (v0 < 128) return SINGLE_BYTE_SITES_BLOBS[v0];
    }
    let pos = 0;
    let buf = SITES_SCRATCH;
    const writeByte = (b) => {
        if (pos >= buf.length) {
            const grown = new Uint8Array(buf.length * 2);
            grown.set(buf);
            buf = grown;
        }
        buf[pos++] = b;
    };
    for (let i = 0; i < sites.length; i++) {
        const v = sites[i];
        if (!Number.isInteger(v) || v < 0 || v > 0x7fffffff) return undefined;
        let n = v >>> 0;
        while (n >= 0x80) { writeByte((n & 0x7f) | 0x80); n >>>= 7; }
        writeByte(n);
    }
    const out = new Uint8Array(pos);
    out.set(buf.subarray(0, pos));
    return out;
}

export function decodeSitesBlob(blob) {
    if (!blob || blob.byteLength === 0) return undefined;
    const u8 = toU8(blob);
    const sites = [];
    let val = 0;
    let shift = 0;
    for (let i = 0; i < u8.length; i++) {
        const b = u8[i];
        if (shift === 28 && (b > 0x07)) return undefined;
        val |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) { sites.push(val >>> 0); val = 0; shift = 0; }
        else { shift += 7; if (shift > 28) return undefined; }
    }
    if (shift !== 0) return undefined;
    return sites.length > 0 ? sites : undefined;
}

const EDGE_BASE_KEYS = new Set(["source", "relation", "target", "confidence", "typeOnly"]);
const edgeColsScratch = { confidence: "extracted", typeOnly: 0, sitesBlob: null, metaJson: null };

function encodeEdgeColumns(edge) {
    const rawSites = edge.sites;
    const packed = Array.isArray(rawSites) && rawSites.length > 0 ? encodeSitesBlob(rawSites) : null;
    const unpacked = packed === undefined;
    let extra = null;
    for (const k in edge) {
        if (EDGE_BASE_KEYS.has(k) || (k === "sites" && !unpacked) || edge[k] === undefined) continue;
        (extra ??= {})[k] = edge[k];
    }
    edgeColsScratch.confidence = typeof edge.confidence === "string" && edge.confidence.length > 0 ? edge.confidence : "extracted";
    edgeColsScratch.typeOnly = edge.typeOnly ? 1 : 0;
    edgeColsScratch.sitesBlob = unpacked ? null : packed;
    edgeColsScratch.metaJson = extra ? JSON.stringify(extra) : null;
    return edgeColsScratch;
}

export function decodeEdgeRow(source, relation, target, confidence, type_only, sites_blob, meta_json) {
    const edge = {
        source, target,
        relation: CANON_EDGE_REL.get(relation) ?? relation,
        confidence: !confidence ? "extracted" : (CANON_CONF.get(confidence) ?? confidence),
    };
    if (type_only) edge.typeOnly = true;
    if (sites_blob?.byteLength > 0) {
        const sites = decodeSitesBlob(sites_blob);
        if (sites) edge.sites = sites;
    }
    const meta = parseJsonSafe(meta_json, null);
    if (meta && typeof meta === "object") Object.assign(edge, meta);
    return edge;
}

function readSchemaVersionSafe(store) {
    try { return getSqliteMeta(store, "schema_version"); } catch { return null; }
}

function openValidV4Store(outDir, opts = { create: false, readOnly: true }) {
    if (!sqliteStoreExists(outDir)) return null;
    try {
        const store = opts.store ?? openSqliteStore(outDir, opts);
        if (!store || readSchemaVersionSafe(store) !== String(SQLITE_SCHEMA_VERSION)) return null;
        return store;
    } catch { return null; }
}

export function sqliteHasGraph(outDir) {
    const store = openValidV4Store(outDir);
    return Boolean(store && getSqliteMeta(store, "graph_meta_json"));
}

export function isSqliteWiringDirty(outDir) {
    const store = openValidV4Store(outDir);
    return Boolean(store && getSqliteMeta(store, "wiring_dirty") === "1" && getSqliteMeta(store, "graph_meta_json"));
}

export function readGraphMetaFromSqlite(store) {
    if (!store || readSchemaVersionSafe(store) !== String(SQLITE_SCHEMA_VERSION)) return null;
    return parseJsonSafe(getSqliteMeta(store, "graph_meta_json"), null);
}

const NODE_COLS_SQL = "id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json";
const EDGE_COLS_SQL = "source, relation, target, confidence, type_only, sites_blob, meta_json";
const SELECT_GRAPH_NODES_SQL = `SELECT ${NODE_COLS_SQL} FROM graph_nodes ORDER BY id`;
const SELECT_GRAPH_EDGES_SQL = `SELECT ${EDGE_COLS_SQL} FROM graph_edges ORDER BY source, relation, target`;

const decodeNodeArrayRow = (r) => decodeNodeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12]);
const decodeNodeObjectRow = (r) => decodeNodeRow(r.id, r.path, r.kind, r.name, r.span, r.signature, r.exported, r.origin, r.owner, r.body_hash, r.chars, r.summary, r.extra_json);
const decodeEdgeArrayRow = (r) => decodeEdgeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6]);
const decodeEdgeObjectRow = (r) => decodeEdgeRow(r.source, r.relation, r.target, r.confidence, r.type_only, r.sites_blob, r.meta_json);

function iterateDecodedRows(store, sql, decodeArr, decodeObj) {
    const arrStmt = prepareArrayStmt(store, sql);
    const out = [];
    if (arrStmt) {
        for (const r of arrStmt.iterate()) out.push(decodeArr(r));
        return out;
    }
    for (const r of prepareStmt(store, sql).iterate()) out.push(decodeObj(r));
    return out;
}

export function queryDecodedRows(store, sql, args, decodeArr, decodeObj) {
    const arrStmt = prepareArrayStmt(store, sql);
    if (arrStmt) {
        const rows = arrStmt.all(...args);
        const out = new Array(rows.length);
        for (let i = 0; i < rows.length; i++) out[i] = decodeArr(rows[i]);
        return out;
    }
    return prepareStmt(store, sql).all(...args).map(decodeObj);
}

export const readGraphNodesFromSqlite = (store) => iterateDecodedRows(store, SELECT_GRAPH_NODES_SQL, decodeNodeArrayRow, decodeNodeObjectRow);
export const readGraphEdgesFromSqlite = (store) => iterateDecodedRows(store, SELECT_GRAPH_EDGES_SQL, decodeEdgeArrayRow, decodeEdgeObjectRow);
const runTargetedNodeQuery = (store, sql, args) => queryDecodedRows(store, sql, args, decodeNodeArrayRow, decodeNodeObjectRow);
const runTargetedEdgeQuery = (store, sql, args) => queryDecodedRows(store, sql, args, decodeEdgeArrayRow, decodeEdgeObjectRow);
export const queryNodesByPathFromSqlite = (store, path) => (store && path ? runTargetedNodeQuery(store, `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE path = ?`, [path]) : []);

function forEachInChunk(items, chunkSize, fn) {
    const list = Array.isArray(items) ? items : [...items];
    for (let off = 0; off < list.length; off += chunkSize) {
        const slice = list.slice(off, off + chunkSize);
        fn(slice, slice.map(() => "?").join(","));
    }
}

export function queryNodesByIdsFromSqlite(store, ids) {
    if (!store) return [];
    const out = [];
    forEachInChunk(ids, 250, (slice, ph) => {
        for (const row of runTargetedNodeQuery(store, `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE id IN (${ph})`, slice)) out.push(row);
    });
    return out;
}

export const queryEdgesBySourcePathFromSqlite = (store, sourcePath) => (store && sourcePath ? runTargetedEdgeQuery(store, `SELECT ${EDGE_COLS_SQL} FROM graph_edges WHERE source_path = ?`, [sourcePath]) : []);

function queryDirectionalEdgesFromSqlite(store, column, ids, relations = null) {
    if (!store) return [];
    const relList = relations ? (Array.isArray(relations) ? relations : [...relations]) : null;
    const relClause = relList?.length ? ` AND relation IN (${relList.map(() => "?").join(",")})` : "";
    const out = [];
    forEachInChunk(ids, 200, (slice, ph) => {
        const args = relList?.length ? [...slice, ...relList] : slice;
        for (const row of runTargetedEdgeQuery(store, `SELECT ${EDGE_COLS_SQL} FROM graph_edges WHERE ${column} IN (${ph})${relClause}`, args)) out.push(row);
    });
    return out;
}

export const queryIncomingEdgesFromSqlite = (store, targetIds, relations = null) => queryDirectionalEdgesFromSqlite(store, "target", targetIds, relations);
export const queryOutgoingEdgesFromSqlite = (store, sourceIds, relations = null) => queryDirectionalEdgesFromSqlite(store, "source", sourceIds, relations);

export function padBucketArgs(slice, bucketSize) {
    if (slice.length === bucketSize) return slice;
    const out = new Array(bucketSize);
    for (let i = 0; i < slice.length; i++) out[i] = slice[i];
    out.fill(slice[slice.length - 1], slice.length);
    return out;
}

export function readGraphCountsFromSqlite(store) {
    const byKind = {};
    let nodeCount = 0;
    for (const r of prepareStmt(store, "SELECT kind, COUNT(*) AS cnt FROM graph_nodes GROUP BY kind").all()) {
        const cnt = Number(r.cnt ?? 0);
        byKind[r.kind] = cnt;
        nodeCount += cnt;
    }
    const byRelation = {};
    let edgeCount = 0;
    for (const r of prepareStmt(store, "SELECT relation, COUNT(*) AS cnt FROM graph_edges GROUP BY relation").all()) {
        const cnt = Number(r.cnt ?? 0);
        byRelation[r.relation] = cnt;
        edgeCount += cnt;
    }
    return { nodeCount, edgeCount, byKind, byRelation };
}

export function getRepoCounts(dbOrStoreOrDir) {
    const db = typeof dbOrStoreOrDir === "string"
        ? openSqliteStore(dbOrStoreOrDir, { create: false, readOnly: true })?.db ?? null
        : (dbOrStoreOrDir?.db ?? dbOrStoreOrDir);
    if (!db || typeof db.prepare !== "function") {
        return { files: 0, codeFiles: 0, artifactFiles: 0, symbols: 0, edges: 0, graphVersion: 0 };
    }
    let codeFiles = 0, artifactFiles = 0, symbols = 0;
    for (const r of db.prepare("SELECT kind, COUNT(*) AS cnt FROM graph_nodes GROUP BY kind").all()) {
        const cnt = Number(r.cnt ?? 0);
        if (r.kind === "file") codeFiles += cnt;
        else if (NON_CODE_FILE_NODE_KINDS.has(r.kind)) artifactFiles += cnt;
        else symbols += cnt;
    }
    const edges = Number(db.prepare("SELECT COUNT(*) AS cnt FROM graph_edges").get()?.cnt ?? 0);
    const graphVersion = Number(db.prepare("SELECT value FROM meta WHERE key = 'graph_version'").get()?.value ?? 0) || 0;
    return { files: codeFiles + artifactFiles, codeFiles, artifactFiles, symbols, edges, graphVersion };
}

export function readGraphFromSqlite(outDir, opts = {}) {
    const store = openValidV4Store(outDir, { create: false, readOnly: true, store: opts.store });
    if (!store) return null;
    try {
        const metaRaw = getSqliteMeta(store, "graph_meta_json");
        if (!metaRaw) return null;
        const version = Number(getSqliteMeta(store, "graph_version") ?? 0);
        if (opts.ifVersionNot !== undefined && opts.ifVersionNot !== null && version === opts.ifVersionNot) {
            return { unchangedVersion: true, version };
        }
        const meta = JSON.parse(metaRaw);
        const nodes = opts.nodesLookup?.(version) ?? readGraphNodesFromSqlite(store);
        const edges = readGraphEdgesFromSqlite(store);
        return { graph: { meta, nodes, edges }, version };
    } catch (err) {
        if (err instanceof SyntaxError || (err && typeof err === "object" && ("code" in err || "errcode" in err))) return null;
        throw err;
    }
}

const INSERT_NODES_PREFIX = `INSERT INTO graph_nodes(${NODE_COLS_SQL})`;
const REPLACE_NODES_PREFIX = `INSERT OR REPLACE INTO graph_nodes(${NODE_COLS_SQL})`;
const INSERT_EDGES_PREFIX = "INSERT INTO graph_edges(source, source_path, relation, target, target_path, confidence, type_only, sites_blob, meta_json)";
const REPLACE_EDGES_PREFIX = "INSERT OR REPLACE INTO graph_edges(source, source_path, relation, target, target_path, confidence, type_only, sites_blob, meta_json)";

function pushNodeCols(pushFn, n, defaultKind = "symbol", defaultOrigin = null) {
    pushFn(
        n.id, n.path ?? "", n.kind ?? defaultKind, n.name ?? "", n.span ?? "", n.signature ?? null,
        n.exported ? 1 : 0, n.origin ?? defaultOrigin, n.owner ?? null, n.body_hash ?? null,
        n.chars ?? null, n.summary ?? null, encodeNodeExtraJson(n),
    );
}

function writeGraphEdgesBatch(store, sqlPrefix, edges, pathById, maxBatch, inferSrc = false) {
    if (!Array.isArray(edges) || edges.length === 0) return;
    const batch = createBatchInserter(store, sqlPrefix, 9, Math.min(maxBatch, edges.length));
    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const enc = encodeEdgeColumns(e);
        const hashIdx = inferSrc && e.source ? e.source.indexOf("#") : -1;
        const inferredSrc = inferSrc && e.source ? (hashIdx > 0 ? e.source.slice(0, hashIdx) : e.source) : "";
        const srcPath = pathById?.get(e.source) ?? inferredSrc ?? "";
        const tgtPath = pathById ? (pathById.get(e.target) ?? null) : null;
        batch.push(e.source, srcPath, e.relation, e.target, tgtPath, enc.confidence, enc.typeOnly, enc.sitesBlob, enc.metaJson);
    }
    batch.flush();
}

function commitGraphMetaVersion(store, meta) {
    const nextVersion = Number(getSqliteMeta(store, "graph_version") ?? 0) + 1;
    const gitHead = meta?.gitHead ?? readCheckoutHeadSha(meta?.root ?? dirname(store.outDir));
    setSqliteMetaMany(store, {
        graph_meta_json: JSON.stringify(meta),
        graph_version: String(nextVersion),
        ...(gitHead ? { git_head: gitHead } : {}),
    });
    notifySqliteMutation(store.outDir);
    return nextVersion;
}

export function writeGraphToSqlite(store, graph, outRefs = null) {
    if (store.db.prepare("SELECT 1 FROM graph_nodes LIMIT 1").get() || store.db.prepare("SELECT 1 FROM graph_edges LIMIT 1").get()) {
        store.db.exec(`
            DROP INDEX IF EXISTS idx_graph_edges_source_path;
            DROP INDEX IF EXISTS idx_graph_artifact_targets;
            DROP INDEX IF EXISTS idx_graph_edges_in_walk;
            DROP INDEX IF EXISTS idx_graph_nodes_path;
            DROP INDEX IF EXISTS idx_graph_nodes_name_lower;
            DELETE FROM graph_edges; DELETE FROM graph_nodes;
        `);
    }
    const existingPathById = outRefs?.pathById ?? null, pathById = existingPathById ?? new Map(), fillMap = !existingPathById;
    const nodeBatch = createBatchInserter(store, INSERT_NODES_PREFIX, 13, 600);
    for (let i = 0; i < graph.nodes.length; i++) {
        const n = graph.nodes[i];
        if (fillMap) pathById.set(n.id, n.path ?? "");
        pushNodeCols(nodeBatch.push, n);
    }
    nodeBatch.flush();
    if (prepareStmt(store, "SELECT 1 FROM ask_embeddings LIMIT 1").get()) {
        store.db.exec(`
            DELETE FROM ask_embeddings
            WHERE NOT EXISTS (
                SELECT 1 FROM graph_nodes n
                WHERE n.id = ask_embeddings.node_id
                  AND COALESCE(n.body_hash, '') = COALESCE(ask_embeddings.body_hash, '')
            )
        `);
    }
    writeGraphEdgesBatch(store, INSERT_EDGES_PREFIX, graph.edges, pathById, 900);
    store.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_graph_nodes_path ON graph_nodes(path);
        CREATE INDEX IF NOT EXISTS idx_graph_nodes_name_lower ON graph_nodes(LOWER(name));
        CREATE INDEX IF NOT EXISTS idx_graph_edges_source_path ON graph_edges(source_path);
        ${ARTIFACT_TARGET_INDEX}
        CREATE INDEX IF NOT EXISTS idx_graph_edges_in_walk ON graph_edges(target, relation, source, confidence, type_only);
    `);
    const nextVersion = commitGraphMetaVersion(store, graph.meta);
    if (outRefs && typeof outRefs === "object") outRefs.pathById = pathById;
    return nextVersion;
}

const PRESERVED_CONE_ARTIFACT_RELATIONS = new Set([
    "doc_link", "manifest_link", "workflow_link", "asset_link", "mount_link",
]);

export function updateGraphConeInSqlite(store, { meta, allNodes, dirtyNodes, nodePathById, dirtyPaths, deletedPaths, conePaths, newConeEdges, removedNodeIds, trackEdgeDelta, preserveArtifactLinks = false }) {
    if (prepareStmt(store, "SELECT 1 FROM ask_embeddings LIMIT 1").get()) {
        const invalidate = prepareStmt(store, "DELETE FROM ask_embeddings WHERE node_id IN (SELECT id FROM graph_nodes WHERE path = ?)");
        for (const p of dirtyPaths) invalidate.run(p);
        for (const p of deletedPaths) invalidate.run(p);
    }
    const delNode = prepareStmt(store, "DELETE FROM graph_nodes WHERE path = ?");
    for (const p of dirtyPaths) delNode.run(p);
    for (const p of deletedPaths) delNode.run(p);
    const insNode = prepareStmt(store, `${INSERT_NODES_PREFIX} VALUES (${new Array(13).fill("?").join(", ")})`);
    for (const n of (Array.isArray(dirtyNodes) ? dirtyNodes : allNodes)) {
        if (dirtyPaths.has(n.path)) pushNodeCols((...cols) => insNode.run(...cols), n);
    }
    const edgeDelBySrc = prepareStmt(
        store,
        preserveArtifactLinks
            ? "DELETE FROM graph_edges WHERE source_path = ? AND relation NOT IN ('doc_link','manifest_link','workflow_link','asset_link','mount_link') AND NOT (relation = 'schema_link' AND meta_json LIKE '%\"refKind\":\"%')"
            : "DELETE FROM graph_edges WHERE source_path = ?",
    );
    const edgeDelAllBySrc = preserveArtifactLinks ? prepareStmt(store, "DELETE FROM graph_edges WHERE source_path = ?") : edgeDelBySrc;
    let deletedEdgeCount = 0;
    for (const p of conePaths) deletedEdgeCount += Number(edgeDelBySrc.run(p)?.changes ?? 0);
    for (const p of deletedPaths) {
        if (!conePaths.has(p) || preserveArtifactLinks) deletedEdgeCount += Number(edgeDelAllBySrc.run(p)?.changes ?? 0);
    }
    if (removedNodeIds?.size > 0) {
        const edgeDelByTgt = prepareStmt(store, "DELETE FROM graph_edges WHERE target = ?");
        const embDelById = prepareStmt(store, "DELETE FROM ask_embeddings WHERE node_id = ?");
        for (const id of removedNodeIds) { deletedEdgeCount += Number(edgeDelByTgt.run(id)?.changes ?? 0); embDelById.run(id); }
    }
    let localPathById = nodePathById ?? null;
    if (!localPathById && Array.isArray(allNodes) && allNodes.length > 0 && newConeEdges.length > 64) {
        localPathById = new Map();
        for (const n of allNodes) localPathById.set(n.id, n.path ?? "");
    }
    let addedEdgeCount = 0;
    if (trackEdgeDelta) {
        const existsStmt = prepareStmt(store, "SELECT 1 FROM graph_edges WHERE source = ? AND relation = ? AND target = ? LIMIT 1");
        const seenKeys = new Set();
        for (const e of newConeEdges) {
            const k = `${e.source}\0${e.relation}\0${e.target}`;
            if (seenKeys.has(k)) continue;
            seenKeys.add(k);
            if (!existsStmt.get(e.source, e.relation, e.target)) addedEdgeCount++;
        }
    }
    writeGraphEdgesBatch(store, REPLACE_EDGES_PREFIX, newConeEdges, localPathById, 64, true);
    const nextMeta = trackEdgeDelta
        ? { ...meta, edgeCount: Math.max(0, Number(meta?.edgeCount ?? 0) - deletedEdgeCount + addedEdgeCount) }
        : meta;
    const nextVersion = commitGraphMetaVersion(store, nextMeta);
    return nextVersion;
}

const NON_CODE_KINDS_SQL = "'doc', 'manifest', 'workflow', 'web', 'asset', 'config', 'other'";

export function queryCodeAssetEdgesFromSqlite(store) {
    if (!store) return [];
    return runTargetedEdgeQuery(
        store,
        `SELECT ${EDGE_COLS_SQL} FROM graph_edges WHERE relation IN ('asset_link', 'manifest_link') AND source NOT IN (SELECT id FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL}))`,
        [],
    );
}

export function replaceArtifactsInSqlite(store, artifactNodes, artifactEdges, pathById = null) {
    const prevArtRows = prepareStmt(store, `SELECT id FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL})`).all();
    const nodesList = Array.isArray(artifactNodes) ? artifactNodes : [];
    const edgesList = Array.isArray(artifactEdges) ? artifactEdges : [];
    const nextArtIds = new Set(nodesList.map((n) => n.id));
    const removedArtIds = prevArtRows.map((r) => r.id).filter((id) => !nextArtIds.has(id));
    if (prevArtRows.length && prepareStmt(store, "SELECT 1 FROM ask_embeddings LIMIT 1").get()) {
        deleteAskEmbeddingsByNodeIds(store, prevArtRows.map((r) => r.id));
    }
    store.db.exec(`
        DELETE FROM graph_edges WHERE relation IN ('workflow_link', 'mount_link');
        DELETE FROM graph_edges WHERE relation IN ('doc_link', 'manifest_link', 'asset_link') AND source IN (SELECT id FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL}));
        DELETE FROM graph_edges WHERE relation = 'schema_link' AND (
            meta_json LIKE '%"refKind":"%'
            OR source IN (SELECT id FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL}))
        );
        DELETE FROM graph_edges WHERE relation IN ('asset_link', 'doc_link') AND (
            meta_json LIKE '%"refKind":"code_io"%' OR meta_json LIKE '%"refKind":"code_dir_io"%'
            OR meta_json LIKE '%"refKind":"code_path_join"%'
            OR meta_json LIKE '%"refKind":"rust_include"%' OR meta_json LIKE '%"refKind":"go_embed"%'
            OR meta_json LIKE '%"refKind":"dynamic_loader"%' OR meta_json LIKE '%"refKind":"dynamic_loader_recursive"%'
            OR meta_json LIKE '%"refKind":"doc_comment%'
        );
        DELETE FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL});
    `);
    if (removedArtIds.length > 0) {
        const delTgt = prepareStmt(store, "DELETE FROM graph_edges WHERE relation IN ('asset_link', 'manifest_link', 'doc_link', 'mount_link', 'schema_link') AND target = ?");
        for (const id of removedArtIds) delTgt.run(id);
    }
    const localPathById = pathById ?? new Map();
    if (nodesList.length > 0) {
        const nodeBatch = createBatchInserter(store, REPLACE_NODES_PREFIX, 13, Math.min(256, nodesList.length));
        for (const n of nodesList) {
            localPathById.set(n.id, n.path ?? "");
            pushNodeCols(nodeBatch.push, n, "asset", "artifact");
        }
        nodeBatch.flush();
    }
    writeGraphEdgesBatch(store, REPLACE_EDGES_PREFIX, edgesList, localPathById, 256, true);
    const curVersion = Number(getSqliteMeta(store, "graph_version") ?? 0);
    setSqliteMetaMany(store, {
        has_artifact_nodes: nodesList.length > 0 ? "1" : "0",
        has_web_nodes: nodesList.some((n) => n?.kind === "web") ? "1" : "0",
        has_mount_links: edgesList.some((e) => e?.relation === "mount_link") ? "1" : "0",
        ...(curVersion > 0 ? { graph_version: String(curVersion + 1) } : {}),
    });
    notifySqliteMutation(store.outDir);
}

export function flushWiringJsonIfDirty(outDir) {
    const store = openValidV4Store(outDir, { create: false, readOnly: false });
    if (!store || store.readOnly || getSqliteMeta(store, "wiring_dirty") !== "1") return false;
    const loaded = readGraphFromSqlite(outDir, { store });
    if (!loaded?.graph) return false;
    const { json, graphHash } = serializeGraph(loaded.graph, { alreadySorted: true });
    writeSerializedGraph(json, outDir);
    withSqliteTransaction(store, () => setSqliteMetaMany(store, { wiring_dirty: "0", graph_hash: graphHash }));
    checkpointSqliteStore(outDir, "PASSIVE");
    return true;
}

export function quantizeFloat32ToInt8(vec) {
    const dim = vec?.length ?? 0;
    const out = new Int8Array(dim);
    let maxAbs = 0;
    for (let i = 0; i < dim; i++) {
        const a = Math.abs(Number(vec[i]) || 0);
        if (a > maxAbs) maxAbs = a;
    }
    const scale = maxAbs > 0 ? maxAbs / 127 : 1;
    const invScale = maxAbs > 0 ? 127 / maxAbs : 0;
    for (let i = 0; i < dim; i++) {
        const q = Math.round((Number(vec[i]) || 0) * invScale);
        out[i] = q > 127 ? 127 : q < -127 ? -127 : q;
    }
    return { vector: new Uint8Array(out.buffer, out.byteOffset, out.byteLength), scale, dim };
}

export function dequantizeInt8ToFloat32(blob, scale, dim = null) {
    if (!blob) return new Float32Array(0);
    const u8 = toU8(blob);
    const len = dim != null ? Math.min(Number(dim), u8.byteLength) : u8.byteLength;
    const i8 = new Int8Array(u8.buffer, u8.byteOffset, len);
    const out = new Float32Array(len);
    const s = Number(scale) || 0;
    for (let i = 0; i < len; i++) out[i] = i8[i] * s;
    return out;
}

function encodeEmbeddingVectorParam(entry) {
    const rawVec = entry.vector ?? entry.floatVector;
    if (rawVec instanceof Int8Array || rawVec instanceof Uint8Array || Buffer.isBuffer(rawVec)) {
        const vector = rawVec instanceof Int8Array ? new Uint8Array(rawVec.buffer, rawVec.byteOffset, rawVec.byteLength) : rawVec;
        return { vector, scale: Number(entry.scale ?? 1), dim: Number(entry.dim ?? rawVec.byteLength) };
    }
    return quantizeFloat32ToInt8(rawVec ?? []);
}

const EMB_COLS_SQL = "node_id, model, dim, scale, vector, body_hash, updated_at";
const decodeEmbeddingRow = (node_id, model, dim, scale, vector, body_hash, updated_at) => {
    const u8 = toU8(vector);
    return {
        nodeId: node_id, model, dim: Number(dim), scale: Number(scale),
        vector: new Int8Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)),
        bodyHash: body_hash ?? null, updatedAt: Number(updated_at ?? 0),
    };
};
const decodeEmbArr = (r) => decodeEmbeddingRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6]);
const decodeEmbObj = (r) => decodeEmbeddingRow(r.node_id, r.model, r.dim, r.scale, r.vector, r.body_hash, r.updated_at);

export function upsertAskEmbedding(store, entry) {
    const { vector, scale, dim } = encodeEmbeddingVectorParam(entry);
    prepareStmt(store, `INSERT OR REPLACE INTO ask_embeddings(${EMB_COLS_SQL}) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        entry.nodeId, String(entry.model ?? "default"), dim, scale, vector, entry.bodyHash ?? null, Number(entry.updatedAt ?? Date.now()),
    );
}

export function upsertAskEmbeddingsBatch(store, entries) {
    if (!Array.isArray(entries) || entries.length === 0) return 0;
    const batch = createBatchInserter(store, `INSERT OR REPLACE INTO ask_embeddings(${EMB_COLS_SQL})`, 7, 96);
    const now = Date.now();
    for (const entry of entries) {
        const { vector, scale, dim } = encodeEmbeddingVectorParam(entry);
        batch.push(entry.nodeId, String(entry.model ?? "default"), dim, scale, vector, entry.bodyHash ?? null, Number(entry.updatedAt ?? now));
    }
    batch.flush();
    return entries.length;
}

export function getAskEmbedding(store, nodeId, model = null) {
    const row = model
        ? prepareStmt(store, `SELECT ${EMB_COLS_SQL} FROM ask_embeddings WHERE node_id = ? AND model = ?`).get(nodeId, model)
        : prepareStmt(store, `SELECT ${EMB_COLS_SQL} FROM ask_embeddings WHERE node_id = ?`).get(nodeId);
    return row ? decodeEmbObj(row) : null;
}

export function getAskEmbeddingsByNodeIds(store, nodeIds, model = null) {
    const out = new Map();
    if (!store) return out;
    forEachInChunk(nodeIds, 200, (slice, ph) => {
        const sql = `SELECT ${EMB_COLS_SQL} FROM ask_embeddings WHERE node_id IN (${ph})${model ? " AND model = ?" : ""}`;
        for (const r of prepareStmt(store, sql).all(...(model ? [...slice, model] : slice))) out.set(r.node_id, decodeEmbObj(r));
    });
    return out;
}

export function getAllAskEmbeddings(store, model = null) {
    const sql = `SELECT ${EMB_COLS_SQL} FROM ask_embeddings${model ? " WHERE model = ?" : ""}`;
    return queryDecodedRows(store, sql, model ? [model] : [], decodeEmbArr, decodeEmbObj);
}

export function deleteAskEmbeddingsByNodeIds(store, nodeIds) {
    const list = Array.isArray(nodeIds) ? nodeIds : [...nodeIds];
    if (!store || list.length === 0) return 0;
    let changes = 0;
    forEachInChunk(list, 250, (slice, ph) => {
        changes += Number(prepareStmt(store, `DELETE FROM ask_embeddings WHERE node_id IN (${ph})`).run(...slice)?.changes ?? 0);
    });
    return changes;
}

const RAW_EDGES_MAGIC = [0x50, 0x58, 0x5a, 0x01]; // PXZ\x01
const RAW_EDGES_TEXT_PREFIX = "PXZ1:";

export function encodeRawEdges(rawEdges) {
    const json = JSON.stringify(rawEdges ?? []);
    if (json.length < 4096) return json;
    const raw = Buffer.from(json, "utf8");
    const compressed = deflateRawSync(raw, { level: 1 });
    if (compressed.length + 4 >= raw.length) return json;
    const out = new Uint8Array(4 + compressed.length);
    out.set(RAW_EDGES_MAGIC, 0);
    out.set(compressed, 4);
    return out;
}

export function decodeRawEdges(stored) {
    if (stored == null) return [];
    if (stored instanceof Uint8Array || Buffer.isBuffer(stored)) {
        const view = stored instanceof Uint8Array ? stored : new Uint8Array(stored);
        if (view.byteLength >= 4 && RAW_EDGES_MAGIC.every((b, i) => view[i] === b)) {
            return JSON.parse(inflateRawSync(Buffer.from(view.buffer, view.byteOffset + 4, view.byteLength - 4)).toString("utf8"));
        }
        return JSON.parse(Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("utf8"));
    }
    const text = String(stored);
    if (!text) return [];
    if (text.startsWith(RAW_EDGES_TEXT_PREFIX)) {
        return JSON.parse(inflateRawSync(Buffer.from(text.slice(RAW_EDGES_TEXT_PREFIX.length), "base64")).toString("utf8"));
    }
    return JSON.parse(text);
}

const SHINGLE_KEYWORDS = new Set([
    "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue",
    "return", "throw", "try", "catch", "finally", "new", "delete", "typeof", "void",
    "in", "of", "instanceof", "function", "async", "await", "yield", "class", "extends",
    "implements", "interface", "type", "enum", "struct", "trait", "impl", "fn", "def",
    "pub", "const", "let", "var", "export", "import", "from", "as", "match", "with",
    "true", "false", "null", "undefined", "nil", "none", "self", "this", "super",
]);
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function fnv1a32(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
    return h >>> 0;
}

const SHINGLE_TOK_STR = fnv1a32("$STR");
const SHINGLE_TOK_NUM = fnv1a32("$NUM");
const SHINGLE_TOK_ID = fnv1a32("$ID");
const SHINGLE_KW_HASH = new Map([...SHINGLE_KEYWORDS].map((kw) => [kw, fnv1a32(kw)]));
const SHINGLE_SINGLE_CHAR_HASH = new Uint32Array(128);
for (const ch of "{}()[].,;:+-*/%<>!?=&|^~") SHINGLE_SINGLE_CHAR_HASH[ch.charCodeAt(0)] = fnv1a32(ch);
const [OP_EQ3, OP_NE3, OP_EQ2, OP_NE2, OP_LE, OP_GE, OP_ARROW, OP_AND2, OP_OR2, OP_NULLISH] =
    ["===", "!==", "==", "!=", "<=", ">=", "=>", "&&", "||", "??"].map(fnv1a32);

const MULTI_OP_MAP = new Map([["===", OP_EQ3], ["!==", OP_NE3], ["==", OP_EQ2], ["!=", OP_NE2], ["<=", OP_LE], [">=", OP_GE], ["=>", OP_ARROW], ["&&", OP_AND2], ["||", OP_OR2], ["??", OP_NULLISH]]);

let shingleTokScratch = new Uint32Array(512);
let shingleGramScratch = new Uint32Array(512);

function growU32(cur, need, copy) {
    let cap = cur.length;
    while (cap < need) {
        const nextCap = cap * 2;
        if (nextCap > 0x40000000) throw new RangeError(`shingle buffer overflow: need ${need}`);
        cap = nextCap;
    }
    const next = new Uint32Array(cap);
    if (copy) next.set(cur);
    return next;
}

function scanShingleWord(src, start, len, firstCode) {
    let i = start + 1, hasUpper = firstCode >= 65 && firstCode <= 90;
    while (i < len) {
        const ic = src.charCodeAt(i);
        if ((ic >= 97 && ic <= 122) || (ic >= 48 && ic <= 57) || ic === 95 || ic === 36) i++;
        else if (ic >= 65 && ic <= 90) { hasUpper = true; i++; }
        else break;
    }
    const wordLen = i - start;
    let tokId = SHINGLE_TOK_ID;
    if (wordLen >= 2 && wordLen <= 10) {
        const word = src.slice(start, i);
        tokId = SHINGLE_KW_HASH.get(hasUpper ? word.toLowerCase() : word) ?? SHINGLE_TOK_ID;
    }
    return { nextIdx: i, tokId };
}

function scanShingleNumber(src, start, len) {
    let i = start + 1;
    if (src.charCodeAt(start) === 48 && i < len) {
        const base = src.charCodeAt(i) | 32;
        if (base === 120) {
            i++;
            while (i < len) {
                const c = src.charCodeAt(i);
                if ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) || c === 95) i++;
                else break;
            }
            return i;
        }
        if (base === 98 || base === 111) {
            const maxD = base === 98 ? 49 : 55;
            i++;
            while (i < len) {
                const c = src.charCodeAt(i);
                if ((c >= 48 && c <= maxD) || c === 95) i++;
                else break;
            }
            return i;
        }
    }
    while (i < len && ((src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) || src.charCodeAt(i) === 95)) i++;
    if (i + 1 < len && src.charCodeAt(i) === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57) {
        i += 2;
        while (i < len && ((src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) || src.charCodeAt(i) === 95)) i++;
    }
    return i;
}

function scanShingleOp(src, i, len, c) {
    if (c >= 128) return { nextIdx: i + 1, tokId: 0 };
    if (i + 2 < len && (c === 61 || c === 33) && src.charCodeAt(i + 1) === 61 && src.charCodeAt(i + 2) === 61) {
        return { nextIdx: i + 3, tokId: c === 61 ? OP_EQ3 : OP_NE3 };
    }
    if (i + 1 < len) {
        const h2 = MULTI_OP_MAP.get(src.slice(i, i + 2));
        if (h2 !== undefined) return { nextIdx: i + 2, tokId: h2 };
    }
    return { nextIdx: i + 1, tokId: SHINGLE_SINGLE_CHAR_HASH[c] };
}

function skipToLineEnd(src, start, len) {
    let i = start;
    while (i < len && src.charCodeAt(i) !== 10) i++;
    return i;
}

function skipBlockComment(src, start, len) {
    let i = start, sawNewline = false;
    while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) {
        if (src.charCodeAt(i) === 10) sawNewline = true;
        i++;
    }
    return { nextIdx: i + 1 < len ? i + 2 : len, sawNewline };
}

function trySkipSlashComment(src, i, len) {
    if (i + 1 >= len) return null;
    const c2 = src.charCodeAt(i + 1);
    if (c2 === 47) return { nextIdx: skipToLineEnd(src, i + 2, len), sawNewline: false };
    if (c2 === 42) return skipBlockComment(src, i + 2, len);
    return null;
}

function scanShingleString(src, start, len, quoteCode) {
    let j = start + 1, sawNewline = false;
    const isTemplate = quoteCode === 96;
    const maxEnd = isTemplate ? Math.min(len, start + 2048) : skipToLineEnd(src, j, len);
    while (j < maxEnd) {
        const sc = src.charCodeAt(j);
        if (sc === 92) { j += 2; continue; }
        if (sc === quoteCode) return { nextIdx: j + 1, closed: true, sawNewline };
        if (sc === 10) sawNewline = true;
        j++;
    }
    return { nextIdx: maxEnd > start ? maxEnd : start + 1, closed: false, sawNewline };
}

function isDirectiveHashLine(src, hashIdx, len) {
    const next = hashIdx + 1 < len ? src.charCodeAt(hashIdx + 1) : 0;
    if (next === 91) return true; // Rust #[attr]
    const head = src.slice(hashIdx + 1, Math.min(len, hashIdx + 10));
    return /^(?:include|define|ifdef|ifndef|endif|pragma|if|else|elif|undef)\b/.test(head);
}

function tokenizeShingleSource(sourceText, startOffset, len) {
    let tokBuf = shingleTokScratch, tokCount = 0, atLineStart = true;
    const pushTok = (id) => {
        if (tokCount >= tokBuf.length) tokBuf = shingleTokScratch = growU32(tokBuf, tokCount + 1, true);
        tokBuf[tokCount++] = id;
    };
    for (let i = startOffset; i < len;) {
        const c = sourceText.charCodeAt(i);
        if (c === 32 || c === 9 || c === 13 || c === 10 || c === 12 || c === 11) { if (c === 10) atLineStart = true; i++; continue; }
        if (c === 35 && atLineStart && !isDirectiveHashLine(sourceText, i, len)) { i = skipToLineEnd(sourceText, i + 1, len); continue; }
        if (c === 47) {
            const comment = trySkipSlashComment(sourceText, i, len);
            if (comment) { if (comment.sawNewline) atLineStart = true; i = comment.nextIdx; continue; }
        }
        atLineStart = false;
        if (c === 34 || c === 39 || c === 96) {
            const str = scanShingleString(sourceText, i, len, c);
            if (str.sawNewline) atLineStart = true;
            if (str.closed) pushTok(SHINGLE_TOK_STR);
            i = str.nextIdx; continue;
        }
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36) {
            const w = scanShingleWord(sourceText, i, len, c);
            pushTok(w.tokId); i = w.nextIdx; continue;
        }
        if (c >= 48 && c <= 57) { pushTok(SHINGLE_TOK_NUM); i = scanShingleNumber(sourceText, i, len); continue; }
        const op = scanShingleOp(sourceText, i, len, c);
        if (op.tokId !== 0) pushTok(op.tokId);
        i = op.nextIdx;
    }
    return { tokBuf, tokCount };
}

export function computeNormalizedShingles(sourceText, opts = {}) {
    if (typeof sourceText !== "string" || !sourceText) return { tokenCount: 0, hashes: new Uint32Array(0) };
    const startOffset = opts.startOffset > 0 ? opts.startOffset : 0;
    const len = opts.endOffset !== undefined && opts.endOffset < sourceText.length ? opts.endOffset : sourceText.length;
    if (startOffset >= len) return { tokenCount: 0, hashes: new Uint32Array(0) };
    const { tokBuf, tokCount } = tokenizeShingleSource(sourceText, startOffset, len);
    const gramSize = Math.max(2, Number(opts.gramSize) || 4), maxShingles = Math.max(8, Number(opts.maxShingles) || 64);
    if (tokCount < gramSize) return { tokenCount: tokCount, hashes: new Uint32Array(0) };

    const gramCount = tokCount - gramSize + 1;
    const gramBuf = gramCount <= shingleGramScratch.length ? shingleGramScratch : (shingleGramScratch = growU32(shingleGramScratch, gramCount, false));
    if (gramSize === 4) {
        for (let i = 0; i < gramCount; i++) {
            let h = Math.imul(0x811c9dc5 ^ tokBuf[i], 0x01000193);
            h = Math.imul(h ^ tokBuf[i + 1], 0x01000193);
            h = Math.imul(h ^ tokBuf[i + 2], 0x01000193);
            gramBuf[i] = Math.imul(h ^ tokBuf[i + 3], 0x01000193) >>> 0;
        }
    } else {
        for (let i = 0; i < gramCount; i++) {
            let h = 0x811c9dc5;
            for (let k = 0; k < gramSize; k++) h = Math.imul(h ^ tokBuf[i + k], 0x01000193);
            gramBuf[i] = h >>> 0;
        }
    }
    const view = gramBuf.subarray(0, gramCount);
    view.sort();
    let uniqCount = 1, prev = view[0];
    for (let i = 1; i < gramCount && uniqCount < maxShingles; i++) if (view[i] !== prev) view[uniqCount++] = prev = view[i];
    const hashes = new Uint32Array(uniqCount);
    hashes.set(view.subarray(0, uniqCount));
    return { tokenCount: tokCount, hashes };
}

export function encodeShingleHashes(hashes) {
    const arr = hashes instanceof Uint32Array ? hashes : Uint32Array.from(hashes ?? []);
    if (IS_LITTLE_ENDIAN) return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const out = new Uint8Array(arr.length * 4);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < arr.length; i++) dv.setUint32(i * 4, arr[i] >>> 0, true);
    return out;
}

export function decodeShingleHashes(blob) {
    if (!blob || !(blob instanceof Uint8Array || Buffer.isBuffer(blob)) || blob.byteLength < 4) return new Uint32Array(0);
    const count = Math.floor(blob.byteLength / 4);
    const out = new Uint32Array(count);
    if (IS_LITTLE_ENDIAN && (blob.byteOffset & 3) === 0) {
        out.set(new Uint32Array(blob.buffer, blob.byteOffset, count));
        return out;
    }
    const dv = new DataView(blob.buffer, blob.byteOffset, count * 4);
    for (let i = 0; i < count; i++) out[i] = dv.getUint32(i * 4, true);
    return out;
}

const SHINGLE_COLS_SQL = "file, symbol_id, kind, start_line, end_line, token_count, shingle_hashes_blob";

export function createAstShinglesBatchWriter(store, { clearAll = false } = {}) {
    if (!store) return null;
    if (clearAll) store.db.exec("DELETE FROM ast_shingles;");
    const batch = createBatchInserter(store, `INSERT OR REPLACE INTO ast_shingles(${SHINGLE_COLS_SQL})`, 7, 128);
    return {
        push(file, symbolId, kind, startLine, endLine, tokenCount, hashesOrBlob) {
            const blob = hashesOrBlob instanceof Uint8Array ? hashesOrBlob : encodeShingleHashes(hashesOrBlob ?? []);
            batch.push(file, symbolId, kind, startLine, endLine, tokenCount, blob);
        },
        flush: () => batch.flush(),
    };
}

export function replaceAstShinglesForFiles(store, filesToReplace, rows) {
    if (!store) return 0;
    const delStmt = prepareStmt(store, "DELETE FROM ast_shingles WHERE file = ?");
    for (const f of (Array.isArray(filesToReplace) ? filesToReplace : [...(filesToReplace ?? [])])) delStmt.run(f);
    const list = Array.isArray(rows) ? rows : [];
    if (list.length === 0) return 0;
    const writer = createAstShinglesBatchWriter(store);
    for (const r of list) {
        writer.push(r.file, r.symbolId, r.kind, Number(r.startLine) || 0, Number(r.endLine) || 0, Number(r.tokenCount) || 0, r.shingleHashesBlob ?? r.hashes ?? []);
    }
    writer.flush();
    return list.length;
}

export function queryAstShingles(store, file = null, opts = {}) {
    if (!store) return [];
    const minTokens = Number(opts.minTokens) || 0;
    return withMissingTableFallback(() => {
        const rows = file
            ? prepareStmt(store, `SELECT ${SHINGLE_COLS_SQL} FROM ast_shingles WHERE file = ? AND token_count >= ?`).all(file, minTokens)
            : prepareStmt(store, `SELECT ${SHINGLE_COLS_SQL} FROM ast_shingles WHERE token_count >= ?`).all(minTokens);
        return rows.map((r) => ({
            file: r.file, symbolId: r.symbol_id, kind: r.kind,
            startLine: Number(r.start_line), endLine: Number(r.end_line),
            tokenCount: Number(r.token_count), hashes: decodeShingleHashes(r.shingle_hashes_blob),
        }));
    }, []);
}

export function insertHealthRun(store, run) {
    const dimJson = typeof run.dimScoresJson === "string" ? run.dimScoresJson : JSON.stringify(run.dimScores ?? {});
    const info = prepareStmt(
        store,
        "INSERT INTO health_runs(created_at, git_sha, scope, objective_score, dim_scores_json, findings_count, waived_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(Number(run.createdAt ?? Date.now()), run.gitSha ?? null, run.scope ?? null, Number(run.objectiveScore ?? 0), dimJson, Number(run.findingsCount ?? 0), Number(run.waivedCount ?? 0));
    return Number(info.lastInsertRowid);
}

function decodeHealthRunRow(r) {
    if (!r) return null;
    return {
        id: Number(r.id), createdAt: Number(r.created_at), gitSha: r.git_sha ?? null, scope: r.scope ?? null,
        objectiveScore: Number(r.objective_score), dimScores: parseJsonSafe(r.dim_scores_json, {}),
        findingsCount: Number(r.findings_count), waivedCount: Number(r.waived_count),
    };
}

export function getLatestHealthRun(store, scope = null) {
    if (!store) return null;
    return withMissingTableFallback(() => decodeHealthRunRow(
        scope != null
            ? prepareStmt(store, "SELECT * FROM health_runs WHERE scope = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(scope)
            : prepareStmt(store, "SELECT * FROM health_runs ORDER BY created_at DESC, id DESC LIMIT 1").get(),
    ), null);
}

export function listHealthRuns(store, limit = 20) {
    if (!store) return [];
    const cap = Math.max(1, Math.min(200, Number(limit) || 20));
    return withMissingTableFallback(
        () => prepareStmt(store, "SELECT * FROM health_runs ORDER BY created_at DESC, id DESC LIMIT ?").all(cap).map(decodeHealthRunRow),
        [],
    );
}

export function insertHealthFindingsBatch(store, runId, findings) {
    const list = Array.isArray(findings) ? findings : [];
    if (!store || list.length === 0) return 0;
    const batch = createBatchInserter(
        store,
        "INSERT INTO health_findings(run_id, rule, category, severity, file, start_line, end_line, symbol, message, waived, waiver_reason)",
        11, 90,
    );
    const rid = Number(runId);
    for (const f of list) {
        batch.push(
            rid, String(f.rule ?? ""), String(f.category ?? ""), String(f.severity ?? "info"), String(f.file ?? ""),
            Number(f.startLine ?? f.start_line ?? 0), Number(f.endLine ?? f.end_line ?? 0),
            f.symbol ?? null, String(f.message ?? ""), f.waived ? 1 : 0, f.waiverReason ?? f.waiver_reason ?? null,
        );
    }
    batch.flush();
    return list.length;
}

export function getHealthFindings(store, runId, opts = {}) {
    if (!store) return [];
    const clauses = ["run_id = ?"];
    const args = [Number(runId)];
    if (opts.file) { clauses.push("file = ?"); args.push(String(opts.file)); }
    if (opts.rule) { clauses.push("rule = ?"); args.push(String(opts.rule)); }
    if (typeof opts.waived === "boolean") { clauses.push("waived = ?"); args.push(opts.waived ? 1 : 0); }
    const sql = `SELECT id, run_id, rule, category, severity, file, start_line, end_line, symbol, message, waived, waiver_reason FROM health_findings WHERE ${clauses.join(" AND ")} ORDER BY id ASC`;
    return withMissingTableFallback(() => prepareStmt(store, sql).all(...args).map((r) => ({
        id: Number(r.id), runId: Number(r.run_id), rule: r.rule, category: r.category, severity: r.severity,
        file: r.file, startLine: Number(r.start_line), endLine: Number(r.end_line),
        symbol: r.symbol ?? null, message: r.message, waived: Boolean(r.waived), waiverReason: r.waiver_reason ?? null,
    })), []);
}

export const FRICTION_EVENTS_RING_CAP = 500;

export function recordFrictionEvent(storeOrOutDir, event = {}) {
    try {
        const store = typeof storeOrOutDir === "string" ? openSqliteStore(storeOrOutDir, { create: false }) : storeOrOutDir;
        if (!store || store.closed || store.readOnly) return false;
        const durationMs = event.durationMs != null && Number.isFinite(Number(event.durationMs)) ? Math.max(0, Math.round(Number(event.durationMs))) : null;
        withSqliteTransaction(store, () => {
            prepareStmt(store, "INSERT INTO friction_events(created_at, kind, command, duration_ms, detail) VALUES (?, ?, ?, ?, ?)").run(
                Number(event.createdAt ?? Date.now()),
                String(event.kind ?? "unknown").slice(0, 64),
                event.command != null ? String(event.command).slice(0, 240) : null,
                durationMs,
                event.detail != null ? String(event.detail).slice(0, 512) : null,
            );
            prepareStmt(store, "DELETE FROM friction_events WHERE id <= (SELECT id FROM friction_events ORDER BY id DESC LIMIT 1 OFFSET ?)").run(FRICTION_EVENTS_RING_CAP);
        });
        return true;
    } catch { return false; }
}

export function listFrictionEvents(storeOrOutDir, opts = {}) {
    const store = typeof storeOrOutDir === "string" ? openSqliteStore(storeOrOutDir, { create: false, readOnly: true }) : storeOrOutDir;
    if (!store || store.closed) return [];
    const limit = Math.max(1, Math.min(FRICTION_EVENTS_RING_CAP, Number(opts.limit) || 50));
    return withMissingTableFallback(() => {
        const rows = opts.kind
            ? prepareStmt(store, "SELECT id, created_at, kind, command, duration_ms, detail FROM friction_events WHERE kind = ? ORDER BY id DESC LIMIT ?").all(String(opts.kind), limit)
            : prepareStmt(store, "SELECT id, created_at, kind, command, duration_ms, detail FROM friction_events ORDER BY id DESC LIMIT ?").all(limit);
        return rows.map((r) => ({
            id: Number(r.id), createdAt: Number(r.created_at), kind: r.kind, command: r.command ?? null,
            durationMs: r.duration_ms != null ? Number(r.duration_ms) : null, detail: r.detail ?? null,
        }));
    }, []);
}

registerGraphCacheClearer((outDir, opts) => {
    if (!opts?.keepSqlite) closeSqliteStores(outDir);
});
