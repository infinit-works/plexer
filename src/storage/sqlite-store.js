/**
 * Built-in `node:sqlite` WAL-backed persistence store at `<outDir>/.cache/index.sqlite`.
 *
 * Replaces separate JSON extract-cache and ask-index files with a single atomic SQLite
 * database supporting incremental dirty-cone dependency tracking and multi-channel BM25 postings.
 */
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS, registerGraphCacheClearer } from "../util/fs.js";
export { FILE_NODE_KINDS, NON_CODE_FILE_NODE_KINDS };
import { CACHE_DIR } from "../context/node-file.js";
import { serializeGraph, writeSerializedGraph } from "../graph/write.js";

function loadNodeSqlite() {
    const origEmitWarning = process.emitWarning;
    process.emitWarning = function (warning, ...args) {
        const type = typeof args[0] === "string" ? args[0] : (args[0]?.type ?? warning?.name);
        const msg = typeof warning === "string" ? warning : warning?.message;
        if (type === "ExperimentalWarning" && typeof msg === "string" && msg.includes("SQLite")) return;
        return origEmitWarning.call(this, warning, ...args);
    };
    try {
        return createRequire(import.meta.url)("node:sqlite");
    }
    finally {
        process.emitWarning = origEmitWarning;
    }
}

export const { DatabaseSync } = loadNodeSqlite();

export const SQLITE_FILE = "index.sqlite";
export const SQLITE_SCHEMA_VERSION = 4;
export const GRAPH_RELATIONS = new Set([
    "calls",
    "references",
    "imports",
    "reexports",
    "contains",
    "extends",
    "implements",
    "overrides",
    "instantiates",
    "decorates",
    "schema_link",
    "doc_link",
    "manifest_link",
    "workflow_link",
    "asset_link",
]);
const MAX_OPEN_STORES = 12;
const MAX_CACHED_STMTS = 64;

const SCHEMA_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  nodes_json TEXT NOT NULL,
  raw_edges_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS symbol_deps (
  source_path TEXT NOT NULL,
  dep_key TEXT NOT NULL,
  PRIMARY KEY (source_path, dep_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  span TEXT NOT NULL,
  signature TEXT,
  exported INTEGER NOT NULL,
  origin TEXT,
  owner TEXT,
  body_hash TEXT,
  chars INTEGER,
  summary TEXT,
  extra_json TEXT
);

CREATE TABLE IF NOT EXISTS graph_edges (
  source TEXT NOT NULL,
  source_path TEXT NOT NULL,
  relation TEXT NOT NULL,
  target TEXT NOT NULL,
  target_path TEXT,
  confidence TEXT NOT NULL DEFAULT 'extracted',
  type_only INTEGER NOT NULL DEFAULT 0,
  sites_blob BLOB,
  meta_json TEXT,
  PRIMARY KEY (source, relation, target)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ask_docs (
  doc_id INTEGER PRIMARY KEY,
  node_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  span TEXT NOT NULL,
  signature TEXT,
  summary TEXT,
  exported INTEGER NOT NULL,
  field_lens_json TEXT NOT NULL DEFAULT '{}',
  len_name INTEGER NOT NULL DEFAULT 0,
  len_path INTEGER NOT NULL DEFAULT 0,
  len_sig INTEGER NOT NULL DEFAULT 0,
  len_summary INTEGER NOT NULL DEFAULT 0,
  len_literals INTEGER NOT NULL DEFAULT 0,
  len_body INTEGER NOT NULL DEFAULT 0,
  len_exact INTEGER NOT NULL DEFAULT 0,
  pagerank REAL NOT NULL DEFAULT 0,
  terms_blob BLOB
);

CREATE TABLE IF NOT EXISTS ask_postings (
  channel TEXT NOT NULL,
  term TEXT NOT NULL,
  doc_id INTEGER NOT NULL,
  tf INTEGER NOT NULL,
  PRIMARY KEY (channel, term, doc_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ask_df (
  channel TEXT NOT NULL,
  term TEXT NOT NULL,
  df INTEGER NOT NULL,
  PRIMARY KEY (channel, term)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ask_vocab (
  kind TEXT NOT NULL,
  token TEXT NOT NULL,
  df INTEGER NOT NULL,
  PRIMARY KEY (kind, token)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ask_term_postings (
  channel TEXT NOT NULL,
  term TEXT NOT NULL,
  df INTEGER NOT NULL,
  postings BLOB NOT NULL,
  PRIMARY KEY (channel, term)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ask_embeddings (
  node_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  scale REAL NOT NULL,
  vector BLOB NOT NULL,
  body_hash TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_ask_embeddings_model ON ask_embeddings(model);
`;

const openStores = new Map();

/** Absolute path to `<outDir>/.cache/index.sqlite`. */
export function sqliteStorePath(outDir) {
    return join(resolve(outDir), CACHE_DIR, SQLITE_FILE);
}

/** True when `<outDir>/.cache/index.sqlite` exists on disk. */
export function sqliteStoreExists(outDir) {
    return existsSync(sqliteStorePath(outDir));
}

function statSignature(path) {
    try {
        const st = statSync(path);
        return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
    }
    catch {
        return null;
    }
}

/**
 * Returns combined mtime/size/inode signature across `index.sqlite` and its `-wal` sidecar
 * plus SQLite `PRAGMA data_version` and `meta.graph_version` so in-memory readers detect
 * same-tick/same-size WAL rewrites and in-process writes immediately.
 */
export function sqliteWalRevision(outDir) {
    const absDir = resolve(outDir);
    const dbPath = sqliteStorePath(absDir);
    const main = statSignature(dbPath);
    if (!main)
        return null;
    const wal = statSignature(`${dbPath}-wal`);
    let dataVersion = 0;
    let graphVersion = "";
    const store = openSqliteStore(absDir, { create: false, readOnly: true });
    if (store && !store.closed) {
        try {
            const dvRow = prepareStmt(store, "PRAGMA data_version").get();
            dataVersion = Number(dvRow?.data_version ?? 0);
            graphVersion = getSqliteMeta(store, "graph_version") ?? "";
        }
        catch {
            /* schema may not be initialized yet or handle unavailable */
        }
    }
    return {
        dev: main.dev,
        ino: main.ino,
        mtimeMs: main.mtimeMs,
        size: main.size,
        walMtimeMs: wal?.mtimeMs ?? 0,
        walSize: wal?.size ?? 0,
        dataVersion,
        graphVersion,
    };
}

/** True when two `sqliteWalRevision` snapshots represent the exact same file & WAL state. */
export function sameWalRevision(a, b) {
    if (!a || !b)
        return a === b;
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.mtimeMs === b.mtimeMs &&
        a.size === b.size &&
        a.walMtimeMs === b.walMtimeMs &&
        a.walSize === b.walSize &&
        (a.dataVersion ?? 0) === (b.dataVersion ?? 0) &&
        (a.graphVersion ?? "") === (b.graphVersion ?? "")
    );
}

/** Remove legacy JSON caches (`extract.*.json`, `ask-index.json`) once `index.sqlite` is active. */
export function cleanupLegacyCacheFiles(outDir) {
    const cacheDir = join(resolve(outDir), CACHE_DIR);
    let entries;
    try {
        entries = readdirSync(cacheDir);
    }
    catch {
        return;
    }
    for (const f of entries) {
        if (f === "ask-index.json" || f === "extract.json" || (f.startsWith("extract.") && f.endsWith(".json"))) {
            try {
                unlinkSync(join(cacheDir, f));
            }
            catch {
                /* best-effort legacy cache cleanup */
            }
        }
    }
}

function configurePragmas(db, readOnly = false) {
    if (!readOnly) {
        db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA wal_autocheckpoint = 4000;
        `);
    }
    db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA cache_size = -2000;
        PRAGMA mmap_size = 0;
        PRAGMA temp_store = MEMORY;
    `);
}

function dropAllSchemaTables(db) {
    db.exec(`
        DROP TABLE IF EXISTS ask_embeddings;
        DROP TABLE IF EXISTS ask_doc_terms;
        DROP TABLE IF EXISTS ask_term_postings;
        DROP TABLE IF EXISTS ask_vocab;
        DROP TABLE IF EXISTS ask_df;
        DROP TABLE IF EXISTS ask_postings;
        DROP TABLE IF EXISTS ask_docs;
        DROP TABLE IF EXISTS graph_edges;
        DROP TABLE IF EXISTS graph_nodes;
        DROP TABLE IF EXISTS symbol_deps;
        DROP TABLE IF EXISTS files;
        DROP TABLE IF EXISTS meta;
    `);
}

function ensureSchema(db) {
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    if (!hasMeta) {
        dropAllSchemaTables(db);
        db.exec(SCHEMA_TABLES_DDL);
        db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(
            String(SQLITE_SCHEMA_VERSION)
        );
        return;
    }
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!row || String(row.value) !== String(SQLITE_SCHEMA_VERSION)) {
        dropAllSchemaTables(db);
        db.exec(SCHEMA_TABLES_DDL);
        db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(
            String(SQLITE_SCHEMA_VERSION)
        );
        return;
    }
    const hasEmbeddings = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ask_embeddings'").get();
    const hasSitesCol = db.prepare("SELECT 1 FROM pragma_table_info('graph_edges') WHERE name = 'sites_blob'").get();
    const hasConfCol = db.prepare("SELECT 1 FROM pragma_table_info('graph_edges') WHERE name = 'confidence'").get();
    if (!hasEmbeddings || !hasSitesCol || !hasConfCol) {
        dropAllSchemaTables(db);
        db.exec(SCHEMA_TABLES_DDL);
        db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(
            String(SQLITE_SCHEMA_VERSION)
        );
        return;
    }
    const hasPacked = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ask_term_postings'").get();
    if (!hasPacked) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS ask_term_postings (
              channel TEXT NOT NULL,
              term TEXT NOT NULL,
              df INTEGER NOT NULL,
              postings BLOB NOT NULL,
              PRIMARY KEY (channel, term)
            ) WITHOUT ROWID;
        `);
    }
    const hasTermsCol = db.prepare("SELECT 1 FROM pragma_table_info('ask_docs') WHERE name = 'terms_blob'").get();
    if (!hasTermsCol) {
        db.exec("ALTER TABLE ask_docs ADD COLUMN terms_blob BLOB;");
    }
    db.exec("DROP TABLE IF EXISTS ask_doc_terms;");
}

function closeEntry(key, entry, checkpoint = true) {
    if (!entry)
        return;
    entry.closed = true;
    openStores.delete(key);
    entry.stmts.clear();
    try {
        if (checkpoint && !entry.readOnly) {
            entry.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
        }
    }
    catch {
        /* non-fatal if busy or read-only */
    }
    try {
        entry.db.close();
    }
    catch {
        /* ignore close errors on already-closed handle */
    }
}

/**
 * Close and discard cached `DatabaseSync` handles + prepared statements.
 * Passing `outDir` closes that workspace's store; omitting it closes all open stores.
 */
export function closeSqliteStores(outDir) {
    if (outDir !== undefined && outDir !== null) {
        const key = resolve(outDir);
        closeEntry(key, openStores.get(key));
        return;
    }
    for (const [key, entry] of [...openStores.entries()]) {
        closeEntry(key, entry);
    }
}

function evictOldestIdleStoreIfFull() {
    if (openStores.size < MAX_OPEN_STORES) return;
    for (const [evictKey, evictEntry] of openStores.entries()) {
        if (evictEntry.txDepth === 0) {
            closeEntry(evictKey, evictEntry, true);
            return;
        }
    }
}

function openSqliteHandleWithFallback(dbPath, readOnly, create, diskSig) {
    let db;
    let isReadOnly = readOnly;
    try {
        db = isReadOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
        configurePragmas(db, isReadOnly);
        if (!isReadOnly) ensureSchema(db);
        return { db, isReadOnly };
    } catch (err) {
        try { db?.close(); } catch { /* ignore cleanup */ }
        if (!create && !isReadOnly && diskSig) {
            db = new DatabaseSync(dbPath, { readOnly: true });
            configurePragmas(db, true);
            return { db, isReadOnly: true };
        }
        throw err;
    }
}

/**
 * Open (or reuse cached) WAL-mode `DatabaseSync` store at `<outDir>/.cache/index.sqlite`.
 * When `opts.create` is `false`, returns `null` if the database file does not exist yet.
 */
export function openSqliteStore(outDir, opts = {}) {
    const create = opts.create !== false;
    const readOnly = Boolean(opts.readOnly);
    const key = resolve(outDir);
    const dbPath = sqliteStorePath(key);
    const existing = openStores.get(key);
    const diskSig = statSignature(dbPath);
    if (existing) {
        const replaced = !diskSig || diskSig.ino !== existing.ino || diskSig.dev !== existing.dev;
        if (!replaced && !(!readOnly && create && existing.readOnly)) {
            openStores.delete(key);
            openStores.set(key, existing);
            return existing;
        }
        closeEntry(key, existing, false);
    }
    evictOldestIdleStoreIfFull();
    if (!diskSig && !create) return null;
    if (create) mkdirSync(join(key, CACHE_DIR), { recursive: true });
    const { db, isReadOnly } = openSqliteHandleWithFallback(dbPath, readOnly, create, diskSig);
    const sig = statSignature(dbPath);
    const store = {
        outDir: key, dbPath, db, stmts: new Map(),
        ino: sig?.ino ?? null, dev: sig?.dev ?? null, readOnly: isReadOnly, txDepth: 0, closed: false,
    };
    openStores.set(key, store);
    return store;
}

function setBoundedStmt(store, key, stmt) {
    if (store.stmts.size >= MAX_CACHED_STMTS && !store.stmts.has(key)) {
        const oldestKey = store.stmts.keys().next().value;
        if (oldestKey !== undefined) {
            store.stmts.delete(oldestKey);
        }
    }
    store.stmts.delete(key);
    store.stmts.set(key, stmt);
    return stmt;
}

/** Cache and return a compiled prepared statement per open store. */
export function prepareStmt(store, sql) {
    let stmt = store.stmts.get(sql);
    if (stmt !== undefined) {
        store.stmts.delete(sql);
        store.stmts.set(sql, stmt);
        return stmt;
    }
    stmt = store.db.prepare(sql);
    return setBoundedStmt(store, sql, stmt);
}

const ARRAY_STMT_PREFIX = "arr:";

/**
 * Cache and return a prepared statement configured with `setReturnArrays(true)` when supported
 * by `node:sqlite`, or `null` on older Node 22.x runtimes without `setReturnArrays`.
 */
export function prepareArrayStmt(store, sql) {
    const cacheKey = ARRAY_STMT_PREFIX + sql;
    const cached = store.stmts.get(cacheKey);
    if (cached !== undefined) {
        store.stmts.delete(cacheKey);
        store.stmts.set(cacheKey, cached);
        return cached;
    }
    const raw = store.db.prepare(sql);
    if (typeof raw.setReturnArrays === "function") {
        raw.setReturnArrays(true);
        return setBoundedStmt(store, cacheKey, raw);
    }
    return setBoundedStmt(store, cacheKey, null);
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

function createDirectBatchWriter(colsPerRow, buf, getIdx, advanceAndFlush) {
    switch (colsPerRow) {
        case 2:
            return (a, b) => {
                const i = getIdx();
                buf[i] = a; buf[i + 1] = b;
                advanceAndFlush(2);
            };
        case 3:
            return (a, b, c) => {
                const i = getIdx();
                buf[i] = a; buf[i + 1] = b; buf[i + 2] = c;
                advanceAndFlush(3);
            };
        case 4:
            return (a, b, c, d) => {
                const i = getIdx();
                buf[i] = a; buf[i + 1] = b; buf[i + 2] = c; buf[i + 3] = d;
                advanceAndFlush(4);
            };
        case 6:
            return (a, b, c, d, e, f) => {
                const i = getIdx();
                buf[i] = a; buf[i + 1] = b; buf[i + 2] = c; buf[i + 3] = d; buf[i + 4] = e; buf[i + 5] = f;
                advanceAndFlush(6);
            };
        case 9:
            return (a, b, c, d, e, f, g, h, j) => {
                const i = getIdx();
                buf[i] = a; buf[i + 1] = b; buf[i + 2] = c; buf[i + 3] = d; buf[i + 4] = e;
                buf[i + 5] = f; buf[i + 6] = g; buf[i + 7] = h; buf[i + 8] = j;
                advanceAndFlush(9);
            };
        case 13:
            return (a, b, c, d, e, f, g, h, j, k, l, m, n) => {
                const i = getIdx();
                buf[i] = a; buf[i + 1] = b; buf[i + 2] = c; buf[i + 3] = d; buf[i + 4] = e;
                buf[i + 5] = f; buf[i + 6] = g; buf[i + 7] = h; buf[i + 8] = j; buf[i + 9] = k;
                buf[i + 10] = l; buf[i + 11] = m; buf[i + 12] = n;
                advanceAndFlush(13);
            };
        case 18:
            return (a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17) => {
                const i = getIdx();
                buf[i] = a0; buf[i + 1] = a1; buf[i + 2] = a2; buf[i + 3] = a3; buf[i + 4] = a4; buf[i + 5] = a5;
                buf[i + 6] = a6; buf[i + 7] = a7; buf[i + 8] = a8; buf[i + 9] = a9; buf[i + 10] = a10; buf[i + 11] = a11;
                buf[i + 12] = a12; buf[i + 13] = a13; buf[i + 14] = a14; buf[i + 15] = a15; buf[i + 16] = a16; buf[i + 17] = a17;
                advanceAndFlush(18);
            };
        default:
            return function pushRow() {
                const base = getIdx();
                for (let k = 0; k < colsPerRow; k++) buf[base + k] = arguments[k];
                advanceAndFlush(colsPerRow);
            };
    }
}

/**
 * Create a buffered multi-row SQLite `INSERT` helper over cached prepared statements
 * to amortize JS-to-SQLite call crossings on bulk writes.
 */
export function createBatchInserter(store, sqlPrefix, colsPerRow, batchRows = 64, onFlush = null) {
    const safeRows = Math.max(1, Math.min(batchRows, Math.floor(2048 / colsPerRow)));
    const batchSql = `${sqlPrefix} VALUES ${getBatchValuesPlaceholders(colsPerRow, safeRows)}`;
    const singleSql = `${sqlPrefix} VALUES ${getBatchValuesPlaceholders(colsPerRow, 1)}`;
    let batchStmt = null;
    let singleStmt = null;
    const cap = colsPerRow * safeRows;
    const buf = new Array(cap);
    let idx = 0;
    const flushBatch = () => {
        batchStmt ??= prepareStmt(store, batchSql);
        batchStmt.run(...buf);
        idx = 0;
        if (onFlush) onFlush();
    };
    const flush = () => {
        if (idx === 0) {
            buf.fill(null);
            return;
        }
        if (idx === cap) {
            flushBatch();
            buf.fill(null);
            return;
        }
        singleStmt ??= prepareStmt(store, singleSql);
        for (let off = 0; off < idx; off += colsPerRow) singleStmt.run(...buf.slice(off, off + colsPerRow));
        idx = 0;
        buf.fill(null);
        if (onFlush) onFlush();
    };
    const push = createDirectBatchWriter(
        colsPerRow,
        buf,
        () => idx,
        (stride) => {
            idx += stride;
            if (idx >= cap) flushBatch();
        },
    );
    return { push, flush };
}

/**
 * Execute `fn(store)` inside a single write transaction (`BEGIN IMMEDIATE ... COMMIT`).
 * Supports safe nesting via SQLite savepoints when already inside an outer transaction.
 */
export function withSqliteTransaction(store, fn) {
    if (store.txDepth === 0) {
        store.db.exec("BEGIN IMMEDIATE");
        store.txDepth = 1;
        try {
            const result = fn(store);
            store.db.exec("COMMIT");
            return result;
        }
        catch (err) {
            try {
                store.db.exec("ROLLBACK");
            }
            catch {
                /* ignore rollback errors if SQLite already auto-rolled back */
            }
            throw err;
        }
        finally {
            store.txDepth = 0;
        }
    }

    const depth = ++store.txDepth;
    const sp = `sp_${depth}`;
    store.db.exec(`SAVEPOINT ${sp}`);
    try {
        const result = fn(store);
        store.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
    }
    catch (err) {
        try {
            store.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
        }
        catch {
            /* ignore savepoint rollback error */
        }
        throw err;
    }
    finally {
        store.txDepth = depth - 1;
    }
}

/** Checkpoint WAL frames back into the main database file cleanly. */
export function checkpointSqliteStore(outDir, mode = "TRUNCATE") {
    const store = openStores.get(resolve(outDir));
    if (!store || store.readOnly)
        return false;
    const safeMode = mode === "PASSIVE" || mode === "FULL" || mode === "RESTART" ? mode : "TRUNCATE";
    try {
        store.db.exec(`PRAGMA wal_checkpoint(${safeMode});`);
        return true;
    }
    catch {
        return false;
    }
}

/** Return a copy of `node` without `body_text` so SQLite AST blobs never hit V8 JSON limits. */
export function stripNodeBodyText(node) {
    if (!node || typeof node !== "object" || node.body_text === undefined)
        return node;
    const { body_text: _ignored, ...rest } = node;
    return rest;
}

/** Read one string key from the `meta` table. */
export function getSqliteMeta(store, key) {
    const row = prepareStmt(store, "SELECT value FROM meta WHERE key = ?").get(String(key));
    return row ? row.value : null;
}

/** Read all key/value pairs from the `meta` table as a null-safe plain object. */
export function getAllSqliteMeta(store) {
    const rows = prepareStmt(store, "SELECT key, value FROM meta").all();
    const out = {};
    for (const r of rows) {
        out[r.key] = r.value;
    }
    return out;
}

/** Upsert one key/value pair into the `meta` table. */
export function setSqliteMeta(store, key, value) {
    prepareStmt(store, "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(
        String(key),
        String(value)
    );
}

/** Upsert multiple `[key, value]` or `{ key: value }` pairs inside `meta`. */
export function setSqliteMetaMany(store, entries) {
    const stmt = prepareStmt(store, "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
    const pairs = Array.isArray(entries) ? entries : Object.entries(entries);
    for (const [k, v] of pairs) {
        if (v === undefined || v === null)
            continue;
        stmt.run(String(k), typeof v === "string" ? v : JSON.stringify(v));
    }
}

const NODE_BASE_KEYS = new Set([
    "id",
    "path",
    "kind",
    "name",
    "span",
    "signature",
    "exported",
    "origin",
    "owner",
    "body_hash",
    "chars",
    "summary",
    "body_text",
]);

function encodeNodeExtraJson(node) {
    const keys = Object.keys(node);
    let extra = null;
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (NODE_BASE_KEYS.has(k)) continue;
        const v = node[k];
        if (v === undefined) continue;
        if (k === "summary_state" && v === "pending") continue;
        if (k === "crux" && v === null) continue;
        extra ??= {};
        extra[k] = v;
    }
    return extra ? JSON.stringify(extra) : null;
}

const CANON_NODE_KIND = new Map([
    ["file", "file"], ["function", "function"], ["method", "method"], ["class", "class"],
    ["interface", "interface"], ["type", "type"], ["enum", "enum"], ["const", "const"],
    ["variable", "variable"], ["field", "field"], ["property", "property"], ["module", "module"],
    ["namespace", "namespace"], ["struct", "struct"], ["trait", "trait"], ["symbol", "symbol"],
    ["doc", "doc"], ["manifest", "manifest"], ["workflow", "workflow"], ["web", "web"],
    ["asset", "asset"], ["config", "config"], ["other", "other"],
]);
const CANON_EDGE_REL = new Map([
    ["contains", "contains"], ["calls", "calls"], ["imports", "imports"], ["references", "references"],
    ["reexports", "reexports"], ["extends", "extends"], ["implements", "implements"],
    ["overrides", "overrides"], ["instantiates", "instantiates"], ["decorates", "decorates"],
    ["schema_link", "schema_link"],
    ["doc_link", "doc_link"], ["manifest_link", "manifest_link"], ["workflow_link", "workflow_link"], ["asset_link", "asset_link"],
]);

function canonNodeKind(k) { return CANON_NODE_KIND.get(k) ?? k; }
function canonOrigin(o) { return o === "ast" ? "ast" : o === "doc" ? "doc" : o === "dep" ? "dep" : o === "artifact" ? "artifact" : o; }
function canonEdgeRel(r) { return CANON_EDGE_REL.get(r) ?? r; }
function canonConfidence(c) {
    if (!c || c === "extracted") return "extracted";
    if (c === "inferred") return "inferred";
    if (c === "ambiguous") return "ambiguous";
    if (c === "interface_dispatch") return "interface_dispatch";
    return c;
}

function decodeNodeRow(id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json) {
    const node = {
        id,
        path,
        kind: canonNodeKind(kind),
        name,
        span,
        ...(signature != null ? { signature } : {}),
        exported: Boolean(exported),
        ...(origin != null ? { origin: canonOrigin(origin) } : {}),
        ...(owner != null ? { owner } : {}),
        ...(body_hash != null ? { body_hash } : {}),
        ...(chars != null ? { chars: Number(chars) } : {}),
        summary_state: "pending",
        summary: summary ?? null,
        crux: null,
    };
    if (extra_json) {
        try {
            const extra = JSON.parse(extra_json);
            if (extra && typeof extra === "object")
                Object.assign(node, extra);
        }
        catch {
            /* ignore malformed extra_json */
        }
    }
    return node;
}

const SITES_SCRATCH = new Uint8Array(4096);
const SINGLE_BYTE_SITES_BLOBS = Array.from({ length: 128 }, (_, i) => new Uint8Array([i]));

/** Pack an array of non-negative AST line numbers into compact unsigned LEB128 varints. */
export function encodeSitesBlob(sites) {
    if (!Array.isArray(sites) || sites.length === 0)
        return null;
    if (sites.length === 1) {
        const v0 = sites[0];
        if (!Number.isInteger(v0) || v0 < 0 || v0 > 0x7fffffff)
            return undefined;
        if (v0 < 128)
            return SINGLE_BYTE_SITES_BLOBS[v0];
    }
    let pos = 0;
    let buf = SITES_SCRATCH;
    for (let i = 0; i < sites.length; i++) {
        const v = sites[i];
        if (!Number.isInteger(v) || v < 0 || v > 0x7fffffff)
            return undefined;
        let n = v >>> 0;
        while (n >= 0x80) {
            if (pos >= buf.length) {
                const grown = new Uint8Array(buf.length * 2);
                grown.set(buf);
                buf = grown;
            }
            buf[pos++] = (n & 0x7f) | 0x80;
            n >>>= 7;
        }
        if (pos >= buf.length) {
            const grown = new Uint8Array(buf.length * 2);
            grown.set(buf);
            buf = grown;
        }
        buf[pos++] = n;
    }
    const out = new Uint8Array(pos);
    out.set(buf.subarray(0, pos));
    return out;
}

/** Decode compact LEB128 varint blob back into an array of AST call-site line numbers. */
export function decodeSitesBlob(blob) {
    if (!blob || blob.byteLength === 0)
        return undefined;
    const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
    const sites = [];
    let val = 0;
    let shift = 0;
    for (let i = 0; i < u8.length; i++) {
        const b = u8[i];
        val |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) {
            sites.push(val >>> 0);
            val = 0;
            shift = 0;
        }
        else {
            shift += 7;
            if (shift > 35)
                break;
        }
    }
    return sites.length > 0 ? sites : undefined;
}

function normalizeEdgeConfidence(confidence) {
    if (typeof confidence !== "string" || confidence.length === 0)
        return "extracted";
    return confidence;
}

function encodeEdgeColumns(edge) {
    const confidence = normalizeEdgeConfidence(edge.confidence);
    const typeOnly = edge.typeOnly ? 1 : 0;
    const rawSites = edge.sites;
    const packedSites = Array.isArray(rawSites) && rawSites.length > 0
        ? encodeSitesBlob(rawSites)
        : null;
    const sitesUnpacked = packedSites === undefined;
    const sitesBlob = sitesUnpacked ? null : packedSites;
    const keys = Object.keys(edge);
    let extra = null;
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (
            k === "source" ||
            k === "relation" ||
            k === "target" ||
            k === "confidence" ||
            k === "typeOnly" ||
            (k === "sites" && !sitesUnpacked) ||
            edge[k] === undefined
        ) {
            continue;
        }
        extra ??= {};
        extra[k] = edge[k];
    }
    return {
        confidence,
        typeOnly,
        sitesBlob,
        metaJson: extra ? JSON.stringify(extra) : null,
    };
}

function decodeEdgeRow(source, relation, target, confidence, type_only, sites_blob, meta_json) {
    const edge = {
        source,
        target,
        relation: canonEdgeRel(relation),
        confidence: canonConfidence(confidence),
    };
    if (type_only)
        edge.typeOnly = true;
    if (sites_blob && sites_blob.byteLength > 0) {
        const sites = decodeSitesBlob(sites_blob);
        if (sites)
            edge.sites = sites;
    }
    if (meta_json) {
        try {
            const meta = JSON.parse(meta_json);
            if (meta && typeof meta === "object")
                Object.assign(edge, meta);
        }
        catch {
            /* ignore malformed meta_json */
        }
    }
    return edge;
}

function insertGraphNodeRow(stmt, n) {
    stmt.run(
        n.id,
        n.path ?? "",
        n.kind ?? "symbol",
        n.name ?? "",
        n.span ?? "",
        n.signature ?? null,
        n.exported ? 1 : 0,
        n.origin ?? null,
        n.owner ?? null,
        n.body_hash ?? null,
        n.chars ?? null,
        n.summary ?? null,
        encodeNodeExtraJson(n)
    );
}

function readSchemaVersionSafe(store) {
    try {
        return getSqliteMeta(store, "schema_version");
    }
    catch {
        return null;
    }
}

/** True when `<outDir>/.cache/index.sqlite` holds a schema v4 canonical graph. */
export function sqliteHasGraph(outDir) {
    if (!sqliteStoreExists(outDir))
        return false;
    try {
        const store = openSqliteStore(outDir, { create: false, readOnly: true });
        if (!store)
            return false;
        if (readSchemaVersionSafe(store) !== String(SQLITE_SCHEMA_VERSION))
            return false;
        return Boolean(getSqliteMeta(store, "graph_meta_json"));
    }
    catch {
        return false;
    }
}

/** True when SQLite v4 graph metadata exists and `wiring_dirty === '1'`. */
export function isSqliteWiringDirty(outDir) {
    if (!sqliteStoreExists(outDir))
        return false;
    try {
        const store = openSqliteStore(outDir, { create: false, readOnly: true });
        if (!store || readSchemaVersionSafe(store) !== String(SQLITE_SCHEMA_VERSION))
            return false;
        return getSqliteMeta(store, "wiring_dirty") === "1" && Boolean(getSqliteMeta(store, "graph_meta_json"));
    }
    catch {
        return false;
    }
}

/** Read parsed `graph.meta` JSON from an open schema v4 SQLite store, or `null`. */
export function readGraphMetaFromSqlite(store) {
    if (!store || readSchemaVersionSafe(store) !== String(SQLITE_SCHEMA_VERSION))
        return null;
    const raw = getSqliteMeta(store, "graph_meta_json");
    if (!raw)
        return null;
    try {
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}

const SELECT_GRAPH_NODES_SQL =
    "SELECT id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json FROM graph_nodes ORDER BY id";
const SELECT_GRAPH_EDGES_SQL =
    "SELECT source, relation, target, confidence, type_only, sites_blob, meta_json FROM graph_edges ORDER BY source, relation, target";

/** Read all canonical `GraphV1` node records from an open schema v4 SQLite store. */
export function readGraphNodesFromSqlite(store) {
    const arrStmt = prepareArrayStmt(store, SELECT_GRAPH_NODES_SQL);
    if (arrStmt) {
        const nodes = [];
        for (const r of arrStmt.iterate()) {
            nodes.push(decodeNodeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12]));
        }
        return nodes;
    }
    const nodes = [];
    for (const r of prepareStmt(store, SELECT_GRAPH_NODES_SQL).iterate()) {
        nodes.push(decodeNodeRow(r.id, r.path, r.kind, r.name, r.span, r.signature, r.exported, r.origin, r.owner, r.body_hash, r.chars, r.summary, r.extra_json));
    }
    return nodes;
}

/** Read all canonical `GraphV1` edge records from an open schema v4 SQLite store. */
export function readGraphEdgesFromSqlite(store) {
    const arrStmt = prepareArrayStmt(store, SELECT_GRAPH_EDGES_SQL);
    if (arrStmt) {
        const edges = [];
        for (const r of arrStmt.iterate()) {
            edges.push(decodeEdgeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6]));
        }
        return edges;
    }
    const edges = [];
    for (const r of prepareStmt(store, SELECT_GRAPH_EDGES_SQL).iterate()) {
        edges.push(decodeEdgeRow(r.source, r.relation, r.target, r.confidence, r.type_only, r.sites_blob, r.meta_json));
    }
    return edges;
}

function runTargetedNodeQuery(store, sql, args) {
    const arrStmt = prepareArrayStmt(store, sql);
    if (arrStmt) {
        const rows = arrStmt.all(...args);
        const nodes = new Array(rows.length);
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            nodes[i] = decodeNodeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12]);
        }
        return nodes;
    }
    return prepareStmt(store, sql).all(...args).map((r) =>
        decodeNodeRow(r.id, r.path, r.kind, r.name, r.span, r.signature, r.exported, r.origin, r.owner, r.body_hash, r.chars, r.summary, r.extra_json)
    );
}

function runTargetedEdgeQuery(store, sql, args) {
    const arrStmt = prepareArrayStmt(store, sql);
    if (arrStmt) {
        const rows = arrStmt.all(...args);
        const edges = new Array(rows.length);
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            edges[i] = decodeEdgeRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6]);
        }
        return edges;
    }
    return prepareStmt(store, sql).all(...args).map((r) =>
        decodeEdgeRow(r.source, r.relation, r.target, r.confidence, r.type_only, r.sites_blob, r.meta_json)
    );
}

const NODE_COLS_SQL = "id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json";
const EDGE_COLS_SQL = "source, relation, target, confidence, type_only, sites_blob, meta_json";

/** Targeted SQLite lookup of nodes for a single file path without hydrating the full graph. */
export function queryNodesByPathFromSqlite(store, path) {
    if (!store || !path)
        return [];
    return runTargetedNodeQuery(store, `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE path = ?`, [path]);
}

/** Targeted SQLite lookup of nodes by explicit node IDs without hydrating the full graph. */
export function queryNodesByIdsFromSqlite(store, ids) {
    const list = Array.isArray(ids) ? ids : [...ids];
    if (!store || list.length === 0)
        return [];
    const out = [];
    const CHUNK = 250;
    for (let off = 0; off < list.length; off += CHUNK) {
        const slice = list.slice(off, off + CHUNK);
        const ph = slice.map(() => "?").join(",");
        const rows = runTargetedNodeQuery(store, `SELECT ${NODE_COLS_SQL} FROM graph_nodes WHERE id IN (${ph})`, slice);
        for (let i = 0; i < rows.length; i++)
            out.push(rows[i]);
    }
    return out;
}

/** Targeted SQLite lookup of edges originating from `sourcePath` using covering `idx_graph_edges_source_path`. */
export function queryEdgesBySourcePathFromSqlite(store, sourcePath) {
    if (!store || !sourcePath)
        return [];
    return runTargetedEdgeQuery(store, `SELECT ${EDGE_COLS_SQL} FROM graph_edges WHERE source_path = ?`, [sourcePath]);
}

function queryDirectionalEdgesFromSqlite(store, column, ids, relations = null) {
    const list = Array.isArray(ids) ? ids : [...ids];
    if (!store || list.length === 0)
        return [];
    const relList = relations ? (Array.isArray(relations) ? relations : [...relations]) : null;
    const relClause = relList && relList.length > 0
        ? ` AND relation IN (${relList.map(() => "?").join(",")})`
        : "";
    const out = [];
    const CHUNK = 200;
    for (let off = 0; off < list.length; off += CHUNK) {
        const slice = list.slice(off, off + CHUNK);
        const ph = slice.map(() => "?").join(",");
        const args = relList && relList.length > 0 ? [...slice, ...relList] : slice;
        const rows = runTargetedEdgeQuery(
            store,
            `SELECT ${EDGE_COLS_SQL} FROM graph_edges WHERE ${column} IN (${ph})${relClause}`,
            args,
        );
        for (let i = 0; i < rows.length; i++)
            out.push(rows[i]);
    }
    return out;
}

/** Targeted covering-index walk for incoming edges (`target IN (...)`, optional `relations` filter). */
export function queryIncomingEdgesFromSqlite(store, targetIds, relations = null) {
    return queryDirectionalEdgesFromSqlite(store, "target", targetIds, relations);
}

/** Targeted clustered-PK walk for outgoing edges (`source IN (...)`, optional `relations` filter). */
export function queryOutgoingEdgesFromSqlite(store, sourceIds, relations = null) {
    return queryDirectionalEdgesFromSqlite(store, "source", sourceIds, relations);
}

/** Pad a parameter slice up to `bucketSize` by repeating its last element for SQLite prepared-statement reuse. */
export function padBucketArgs(slice, bucketSize) {
    if (slice.length === bucketSize)
        return slice;
    const padVal = slice[slice.length - 1];
    const out = new Array(bucketSize);
    for (let i = 0; i < slice.length; i++)
        out[i] = slice[i];
    for (let i = slice.length; i < bucketSize; i++)
        out[i] = padVal;
    return out;
}

/** Aggregate node/edge counts by kind/relation directly inside SQLite without loading all edges. */
export function readGraphCountsFromSqlite(store) {
    const kindRows = prepareStmt(store, "SELECT kind, COUNT(*) AS cnt FROM graph_nodes GROUP BY kind").all();
    const byKind = {};
    let nodeCount = 0;
    for (const r of kindRows) {
        const cnt = Number(r.cnt ?? 0);
        byKind[r.kind] = cnt;
        nodeCount += cnt;
    }
    const relRows = prepareStmt(store, "SELECT relation, COUNT(*) AS cnt FROM graph_edges GROUP BY relation").all();
    const byRelation = {};
    let edgeCount = 0;
    for (const r of relRows) {
        const cnt = Number(r.cnt ?? 0);
        byRelation[r.relation] = cnt;
        edgeCount += cnt;
    }
    return { nodeCount, edgeCount, byKind, byRelation };
}

/**
 * Read canonical `GraphV1` + numeric `graph_version` from `<outDir>/.cache/index.sqlite`.
 * Returns `null` when schema v4 graph tables are unpopulated, or `{ unchangedVersion: true, version }`
 * when `opts.ifVersionNot` matches the current `graph_version`.
 */
export function readGraphFromSqlite(outDir, opts = {}) {
    if (!sqliteStoreExists(outDir))
        return null;
    try {
        const store = opts.store ?? openSqliteStore(outDir, { create: false, readOnly: true });
        if (!store || readSchemaVersionSafe(store) !== String(SQLITE_SCHEMA_VERSION))
            return null;
        const metaRaw = getSqliteMeta(store, "graph_meta_json");
        if (!metaRaw)
            return null;
        const version = Number(getSqliteMeta(store, "graph_version") ?? 0);
        if (opts.ifVersionNot !== undefined && opts.ifVersionNot !== null && version === opts.ifVersionNot) {
            return { unchangedVersion: true, version };
        }
        const meta = JSON.parse(metaRaw);
        const nodes = opts.nodesLookup?.(version) ?? readGraphNodesFromSqlite(store);
        const edges = readGraphEdgesFromSqlite(store);
        return { graph: { meta, nodes, edges }, version };
    }
    catch {
        return null;
    }
}

function inferPathFromNodeId(id) {
    if (!id)
        return null;
    const hashIdx = id.indexOf("#");
    return hashIdx > 0 ? id.slice(0, hashIdx) : id;
}

function insertAllGraphNodesBatch(store, nodes, existingPathById = null) {
    const nodeBatch = createBatchInserter(
        store,
        "INSERT INTO graph_nodes(id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json)",
        13, 340,
    );
    const pathById = existingPathById ?? new Map();
    const fillMap = !existingPathById;
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const p = n.path ?? "";
        if (fillMap) pathById.set(n.id, p);
        nodeBatch.push(
            n.id, p, n.kind ?? "symbol", n.name ?? "", n.span ?? "", n.signature ?? null,
            n.exported ? 1 : 0, n.origin ?? null, n.owner ?? null, n.body_hash ?? null,
            n.chars ?? null, n.summary ?? null, encodeNodeExtraJson(n),
        );
    }
    nodeBatch.flush();
    return pathById;
}

function insertAllGraphEdgesBatch(store, edges, pathById) {
    const edgeBatch = createBatchInserter(
        store,
        "INSERT INTO graph_edges(source, source_path, relation, target, target_path, confidence, type_only, sites_blob, meta_json)",
        9, 500,
    );
    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const enc = encodeEdgeColumns(e);
        edgeBatch.push(
            e.source, pathById.get(e.source) ?? "", e.relation, e.target, pathById.get(e.target) ?? null,
            enc.confidence, enc.typeOnly, enc.sitesBlob, enc.metaJson,
        );
    }
    edgeBatch.flush();
}

/** Write full canonical `graph_nodes`, `graph_edges`, and `graph_meta_json` inside an active tx. */
export function writeGraphToSqlite(store, graph, outRefs = null) {
    const hasExisting = Boolean(
        store.db.prepare("SELECT 1 FROM graph_nodes LIMIT 1").get() ||
        store.db.prepare("SELECT 1 FROM graph_edges LIMIT 1").get(),
    );
    if (hasExisting) {
        store.db.exec(`
            DROP INDEX IF EXISTS idx_graph_edges_source_path;
            DROP INDEX IF EXISTS idx_graph_edges_target_path;
            DROP INDEX IF EXISTS idx_graph_edges_in_walk;
            DROP INDEX IF EXISTS idx_graph_edges_target;
            DROP INDEX IF EXISTS idx_graph_nodes_path;
            DELETE FROM graph_edges;
            DELETE FROM graph_nodes;
        `);
    }
    const pathById = insertAllGraphNodesBatch(store, graph.nodes, outRefs?.pathById ?? null);
    insertAllGraphEdgesBatch(store, graph.edges, pathById);
    store.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_graph_nodes_path ON graph_nodes(path);
        CREATE INDEX IF NOT EXISTS idx_graph_edges_source_path ON graph_edges(source_path);
        CREATE INDEX IF NOT EXISTS idx_graph_edges_in_walk ON graph_edges(target, relation, source, confidence, type_only);
    `);
    const nextVersion = Number(getSqliteMeta(store, "graph_version") ?? 0) + 1;
    setSqliteMetaMany(store, { graph_meta_json: JSON.stringify(graph.meta), graph_version: String(nextVersion) });
    if (outRefs && typeof outRefs === "object") outRefs.pathById = pathById;
    return nextVersion;
}

function replaceConeNodesInSqlite(store, allNodes, dirtyNodes, dirtyPaths, deletedPaths) {
    const nodeStmtDelete = prepareStmt(store, "DELETE FROM graph_nodes WHERE path = ?");
    for (const p of dirtyPaths) nodeStmtDelete.run(p);
    for (const p of deletedPaths) nodeStmtDelete.run(p);
    const insNode = prepareStmt(
        store,
        "INSERT INTO graph_nodes(id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const sourceList = Array.isArray(dirtyNodes) ? dirtyNodes : allNodes;
    for (const n of sourceList) {
        if (dirtyPaths.has(n.path)) insertGraphNodeRow(insNode, n);
    }
}

function deleteConeEdgesInSqlite(store, conePaths, deletedPaths, removedNodeIds) {
    const edgeDelBySrc = prepareStmt(store, "DELETE FROM graph_edges WHERE source_path = ?");
    let deletedEdgeCount = 0;
    for (const p of conePaths) deletedEdgeCount += Number(edgeDelBySrc.run(p)?.changes ?? 0);
    for (const p of deletedPaths) {
        if (!conePaths.has(p)) deletedEdgeCount += Number(edgeDelBySrc.run(p)?.changes ?? 0);
    }
    if (removedNodeIds && removedNodeIds.size > 0) {
        const edgeDelByTgt = prepareStmt(store, "DELETE FROM graph_edges WHERE target = ?");
        const embDelById = prepareStmt(store, "DELETE FROM ask_embeddings WHERE node_id = ?");
        for (const id of removedNodeIds) {
            deletedEdgeCount += Number(edgeDelByTgt.run(id)?.changes ?? 0);
            embDelById.run(id);
        }
    }
    return deletedEdgeCount;
}

/** Incrementally update ONLY cone/dirty/deleted rows in SQLite `graph_nodes` and `graph_edges`. */
export function updateGraphConeInSqlite(store, { meta, allNodes, dirtyNodes, nodePathById, dirtyPaths, deletedPaths, conePaths, newConeEdges, removedNodeIds, trackEdgeDelta }) {
    replaceConeNodesInSqlite(store, allNodes, dirtyNodes, dirtyPaths, deletedPaths);
    const deletedEdgeCount = deleteConeEdgesInSqlite(store, conePaths, deletedPaths, removedNodeIds);
    let localPathById = nodePathById ?? null;
    if (!localPathById && Array.isArray(allNodes) && allNodes.length > 0 && newConeEdges.length > 64) {
        localPathById = new Map();
        for (const n of allNodes) localPathById.set(n.id, n.path ?? "");
    }
    if (newConeEdges.length > 8) {
        const edgeBatch = createBatchInserter(
            store,
            "INSERT OR REPLACE INTO graph_edges(source, source_path, relation, target, target_path, confidence, type_only, sites_blob, meta_json)",
            9, Math.min(64, newConeEdges.length),
        );
        for (const e of newConeEdges) {
            const srcPath = localPathById?.get(e.source) ?? inferPathFromNodeId(e.source) ?? "";
            const tgtPath = localPathById ? (localPathById.get(e.target) ?? null) : null;
            const enc = encodeEdgeColumns(e);
            edgeBatch.push(e.source, srcPath, e.relation, e.target, tgtPath, enc.confidence, enc.typeOnly, enc.sitesBlob, enc.metaJson);
        }
        edgeBatch.flush();
    } else if (newConeEdges.length > 0) {
        const insEdge = prepareStmt(
            store,
            "INSERT OR REPLACE INTO graph_edges(source, source_path, relation, target, target_path, confidence, type_only, sites_blob, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        for (const e of newConeEdges) {
            const srcPath = localPathById?.get(e.source) ?? inferPathFromNodeId(e.source) ?? "";
            const tgtPath = localPathById ? (localPathById.get(e.target) ?? null) : null;
            const enc = encodeEdgeColumns(e);
            insEdge.run(e.source, srcPath, e.relation, e.target, tgtPath, enc.confidence, enc.typeOnly, enc.sitesBlob, enc.metaJson);
        }
    }
    const nextMeta = trackEdgeDelta
        ? { ...meta, edgeCount: Math.max(0, Number(meta?.edgeCount ?? 0) - deletedEdgeCount + newConeEdges.length) }
        : meta;
    if (trackEdgeDelta && meta) meta.edgeCount = nextMeta.edgeCount;
    const nextVersion = Number(getSqliteMeta(store, "graph_version") ?? 0) + 1;
    setSqliteMetaMany(store, { graph_meta_json: JSON.stringify(nextMeta), graph_version: String(nextVersion) });
    return nextVersion;
}

const NON_CODE_KINDS_SQL = "'doc', 'manifest', 'workflow', 'web', 'asset', 'config', 'other'";

/** Targeted lookup of code-sourced `asset_link` / `manifest_link` edges without hydrating the full graph. */
export function queryCodeAssetEdgesFromSqlite(store) {
    if (!store)
        return [];
    return runTargetedEdgeQuery(
        store,
        `SELECT ${EDGE_COLS_SQL} FROM graph_edges WHERE relation IN ('asset_link', 'manifest_link') AND source NOT IN (SELECT id FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL}))`,
        [],
    );
}

/**
 * Replace all non-code file/artifact nodes (`doc`, `manifest`, `workflow`, `web`, `asset`, `config`, `other`)
 * and artifact-originated edges (`workflow_link`, non-code-sourced `doc_link`/`manifest_link`/`asset_link`,
 * and artifact-scanner code-sourced `asset_link`/`doc_link` refKinds) inside an active SQLite transaction
 * without leaving ghosts or wiping valid code-extractor links (`code_import`, live `hcl_*`, `meta_url_ref`).
 */
export function replaceArtifactsInSqlite(store, artifactNodes, artifactEdges, pathById = null) {
    const prevArtRows = prepareStmt(store, `SELECT id FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL})`).all();
    const nextArtIds = new Set();
    if (Array.isArray(artifactNodes)) {
        for (let i = 0; i < artifactNodes.length; i++)
            nextArtIds.add(artifactNodes[i].id);
    }
    const removedArtIds = [];
    for (let i = 0; i < prevArtRows.length; i++) {
        const id = prevArtRows[i].id;
        if (!nextArtIds.has(id))
            removedArtIds.push(id);
    }
    store.db.exec(`
        DELETE FROM graph_edges WHERE relation = 'workflow_link';
        DELETE FROM graph_edges WHERE relation IN ('doc_link', 'manifest_link', 'asset_link') AND source IN (SELECT id FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL}));
        DELETE FROM graph_edges WHERE relation IN ('asset_link', 'doc_link') AND (
            meta_json LIKE '%"refKind":"code_io"%'
            OR meta_json LIKE '%"refKind":"code_dir_io"%'
            OR meta_json LIKE '%"refKind":"rust_include"%'
            OR meta_json LIKE '%"refKind":"go_embed"%'
            OR meta_json LIKE '%"refKind":"dynamic_loader"%'
            OR meta_json LIKE '%"refKind":"dynamic_loader_recursive"%'
            OR meta_json LIKE '%"refKind":"doc_comment%'
        );
        DELETE FROM graph_nodes WHERE kind IN (${NON_CODE_KINDS_SQL});
    `);
    if (removedArtIds.length > 0) {
        const delRemovedTarget = prepareStmt(
            store,
            "DELETE FROM graph_edges WHERE relation IN ('asset_link', 'manifest_link', 'doc_link') AND target = ?",
        );
        for (let i = 0; i < removedArtIds.length; i++) {
            delRemovedTarget.run(removedArtIds[i]);
        }
    }
    const localPathById = pathById ?? new Map();
    if (Array.isArray(artifactNodes) && artifactNodes.length > 0) {
        const nodeBatch = createBatchInserter(
            store,
            "INSERT OR REPLACE INTO graph_nodes(id, path, kind, name, span, signature, exported, origin, owner, body_hash, chars, summary, extra_json)",
            13, Math.min(256, artifactNodes.length),
        );
        for (let i = 0; i < artifactNodes.length; i++) {
            const n = artifactNodes[i];
            const p = n.path ?? "";
            localPathById.set(n.id, p);
            nodeBatch.push(
                n.id, p, n.kind ?? "asset", n.name ?? "", n.span ?? "", n.signature ?? null,
                n.exported ? 1 : 0, n.origin ?? "artifact", n.owner ?? null, n.body_hash ?? null,
                n.chars ?? null, n.summary ?? null, encodeNodeExtraJson(n),
            );
        }
        nodeBatch.flush();
    }
    if (Array.isArray(artifactEdges) && artifactEdges.length > 0) {
        const edgeBatch = createBatchInserter(
            store,
            "INSERT OR REPLACE INTO graph_edges(source, source_path, relation, target, target_path, confidence, type_only, sites_blob, meta_json)",
            9, Math.min(256, artifactEdges.length),
        );
        for (let i = 0; i < artifactEdges.length; i++) {
            const e = artifactEdges[i];
            const enc = encodeEdgeColumns(e);
            edgeBatch.push(
                e.source, localPathById.get(e.source) ?? inferPathFromNodeId(e.source) ?? "",
                e.relation, e.target, localPathById.get(e.target) ?? null,
                enc.confidence, enc.typeOnly, enc.sitesBlob, enc.metaJson,
            );
        }
        edgeBatch.flush();
    }
}

/** Flush `.graph/wiring.json` from canonical SQLite v4 graph when `wiring_dirty === '1'`. */
export function flushWiringJsonIfDirty(outDir) {
    if (!sqliteStoreExists(outDir))
        return false;
    const store = openSqliteStore(outDir, { create: false, readOnly: false });
    if (!store || store.readOnly || readSchemaVersionSafe(store) !== String(SQLITE_SCHEMA_VERSION))
        return false;
    if (getSqliteMeta(store, "wiring_dirty") !== "1")
        return false;
    const loaded = readGraphFromSqlite(outDir, { store });
    if (!loaded?.graph)
        return false;
    const { json, graphHash } = serializeGraph(loaded.graph, { alreadySorted: true });
    writeSerializedGraph(json, outDir);
    withSqliteTransaction(store, () => {
        setSqliteMetaMany(store, {
            wiring_dirty: "0",
            graph_hash: graphHash,
        });
    });
    checkpointSqliteStore(outDir, "PASSIVE");
    return true;
}

/** Symmetrically quantize a Float32/numeric embedding vector into an int8 blob + scale. */
export function quantizeFloat32ToInt8(vec) {
    const dim = vec?.length ?? 0;
    const out = new Int8Array(dim);
    let maxAbs = 0;
    for (let i = 0; i < dim; i++) {
        const a = Math.abs(Number(vec[i]) || 0);
        if (a > maxAbs)
            maxAbs = a;
    }
    const scale = maxAbs > 0 ? maxAbs / 127 : 1;
    const invScale = maxAbs > 0 ? 127 / maxAbs : 0;
    for (let i = 0; i < dim; i++) {
        const q = Math.round((Number(vec[i]) || 0) * invScale);
        out[i] = q > 127 ? 127 : q < -127 ? -127 : q;
    }
    return {
        vector: new Uint8Array(out.buffer, out.byteOffset, out.byteLength),
        scale,
        dim,
    };
}

/** Dequantize an int8 embedding blob back into a `Float32Array` of length `dim`. */
export function dequantizeInt8ToFloat32(blob, scale, dim = null) {
    if (!blob)
        return new Float32Array(0);
    const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
    const len = dim !== null && dim !== undefined ? Math.min(Number(dim), u8.byteLength) : u8.byteLength;
    const i8 = new Int8Array(u8.buffer, u8.byteOffset, len);
    const out = new Float32Array(len);
    const s = Number(scale) || 0;
    for (let i = 0; i < len; i++)
        out[i] = i8[i] * s;
    return out;
}

function encodeEmbeddingVectorParam(entry) {
    const rawVec = entry.vector ?? entry.floatVector;
    if (rawVec instanceof Int8Array) {
        return {
            vector: new Uint8Array(rawVec.buffer, rawVec.byteOffset, rawVec.byteLength),
            scale: Number(entry.scale ?? 1),
            dim: Number(entry.dim ?? rawVec.length),
        };
    }
    if (rawVec instanceof Uint8Array || Buffer.isBuffer(rawVec)) {
        return {
            vector: rawVec,
            scale: Number(entry.scale ?? 1),
            dim: Number(entry.dim ?? rawVec.byteLength),
        };
    }
    return quantizeFloat32ToInt8(rawVec ?? []);
}

function decodeEmbeddingRow(node_id, model, dim, scale, vector, body_hash, updated_at) {
    const u8 = vector instanceof Uint8Array ? vector : new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
    return {
        nodeId: node_id,
        model,
        dim: Number(dim),
        scale: Number(scale),
        vector: new Int8Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)),
        bodyHash: body_hash ?? null,
        updatedAt: Number(updated_at ?? 0),
    };
}

/** Upsert a single int8-quantized semantic embedding into `ask_embeddings`. */
export function upsertAskEmbedding(store, entry) {
    const { vector, scale, dim } = encodeEmbeddingVectorParam(entry);
    prepareStmt(
        store,
        "INSERT OR REPLACE INTO ask_embeddings(node_id, model, dim, scale, vector, body_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
        entry.nodeId,
        String(entry.model ?? "default"),
        dim,
        scale,
        vector,
        entry.bodyHash ?? null,
        Number(entry.updatedAt ?? Date.now())
    );
}

/** Batch-upsert int8-quantized semantic embeddings into `ask_embeddings` inside a transaction. */
export function upsertAskEmbeddingsBatch(store, entries) {
    if (!Array.isArray(entries) || entries.length === 0)
        return 0;
    const batch = createBatchInserter(
        store,
        "INSERT OR REPLACE INTO ask_embeddings(node_id, model, dim, scale, vector, body_hash, updated_at)",
        7,
        96
    );
    const now = Date.now();
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const { vector, scale, dim } = encodeEmbeddingVectorParam(entry);
        batch.push(
            entry.nodeId,
            String(entry.model ?? "default"),
            dim,
            scale,
            vector,
            entry.bodyHash ?? null,
            Number(entry.updatedAt ?? now)
        );
    }
    batch.flush();
    return entries.length;
}

/** Read one int8-quantized semantic embedding row by `nodeId` (and optional `model`). */
export function getAskEmbedding(store, nodeId, model = null) {
    const row = model
        ? prepareStmt(store, "SELECT node_id, model, dim, scale, vector, body_hash, updated_at FROM ask_embeddings WHERE node_id = ? AND model = ?").get(nodeId, model)
        : prepareStmt(store, "SELECT node_id, model, dim, scale, vector, body_hash, updated_at FROM ask_embeddings WHERE node_id = ?").get(nodeId);
    if (!row)
        return null;
    return decodeEmbeddingRow(row.node_id, row.model, row.dim, row.scale, row.vector, row.body_hash, row.updated_at);
}

/** Read int8-quantized embeddings for a list of `nodeIds` (optionally filtered by `model`). */
export function getAskEmbeddingsByNodeIds(store, nodeIds, model = null) {
    const list = Array.isArray(nodeIds) ? nodeIds : [...nodeIds];
    const out = new Map();
    if (!store || list.length === 0)
        return out;
    const CHUNK = 200;
    for (let off = 0; off < list.length; off += CHUNK) {
        const slice = list.slice(off, off + CHUNK);
        const ph = slice.map(() => "?").join(",");
        const sql = model
            ? `SELECT node_id, model, dim, scale, vector, body_hash, updated_at FROM ask_embeddings WHERE node_id IN (${ph}) AND model = ?`
            : `SELECT node_id, model, dim, scale, vector, body_hash, updated_at FROM ask_embeddings WHERE node_id IN (${ph})`;
        const args = model ? [...slice, model] : slice;
        const rows = prepareStmt(store, sql).all(...args);
        for (const r of rows) {
            out.set(r.node_id, decodeEmbeddingRow(r.node_id, r.model, r.dim, r.scale, r.vector, r.body_hash, r.updated_at));
        }
    }
    return out;
}

/** Read all embeddings (optionally filtered by `model`) from `ask_embeddings`. */
export function getAllAskEmbeddings(store, model = null) {
    const sql = model
        ? "SELECT node_id, model, dim, scale, vector, body_hash, updated_at FROM ask_embeddings WHERE model = ?"
        : "SELECT node_id, model, dim, scale, vector, body_hash, updated_at FROM ask_embeddings";
    const arrStmt = prepareArrayStmt(store, sql);
    if (arrStmt) {
        const rows = model ? arrStmt.all(model) : arrStmt.all();
        const out = new Array(rows.length);
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            out[i] = decodeEmbeddingRow(r[0], r[1], r[2], r[3], r[4], r[5], r[6]);
        }
        return out;
    }
    const rows = model ? prepareStmt(store, sql).all(model) : prepareStmt(store, sql).all();
    return rows.map((r) => decodeEmbeddingRow(r.node_id, r.model, r.dim, r.scale, r.vector, r.body_hash, r.updated_at));
}

/** Delete embeddings for deleted/dirty `nodeIds` inside `ask_embeddings`. */
export function deleteAskEmbeddingsByNodeIds(store, nodeIds) {
    const list = Array.isArray(nodeIds) ? nodeIds : [...nodeIds];
    if (!store || list.length === 0)
        return 0;
    const del = prepareStmt(store, "DELETE FROM ask_embeddings WHERE node_id = ?");
    let changes = 0;
    for (let i = 0; i < list.length; i++)
        changes += Number(del.run(list[i])?.changes ?? 0);
    return changes;
}

registerGraphCacheClearer((outDir, opts) => {
    if (!opts?.keepSqlite)
        closeSqliteStores(outDir);
});
