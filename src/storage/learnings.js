/** Short notes about a file or symbol, kept in the index. Plexer shows one only with the code it is about. */
import { resolve } from "node:path";
import { statOf } from "../util/fs.js";
import {
    openSqliteStore,
    prepareStmt,
    registerSqliteQueryCacheInvalidator,
    sqliteStorePath,
    withSqliteTransaction,
} from "./sqlite-store.js";
import { normalizeRelFile } from "../util/spans.js";

const MAX_GRAPH_LEARNINGS = 200;
const MAX_EMPTY_CACHE = 128;
const VALID_KINDS = new Set(["invariant", "decision", "pitfall", "note"]);
const MAX_NOTE_LEN = 240;
const MAX_SCOPE_LEN = 200;
const MAX_SYMBOL_LEN = 120;

const LEARNINGS_DDL = `
CREATE TABLE IF NOT EXISTS graph_learnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_path TEXT NOT NULL DEFAULT '',
  symbol TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'note',
  note TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_graph_learnings_scope ON graph_learnings(scope_path);
CREATE INDEX IF NOT EXISTS idx_graph_learnings_symbol ON graph_learnings(symbol);`;

const ensuredDbs = new WeakSet();
const emptyLearningsCache = new Map();
const cleanText = (v, maxLen) =>
    String(v ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLen);

registerSqliteQueryCacheInvalidator((outDir) => {
    if (outDir != null) emptyLearningsCache.delete(resolve(outDir));
    else emptyLearningsCache.clear();
});

export function invalidateLearningsCache(outDir = null) {
    if (outDir != null) emptyLearningsCache.delete(resolve(outDir));
    else emptyLearningsCache.clear();
}

function dbFileSig(outDir) {
    if (!outDir) return null;
    const dbPath = sqliteStorePath(outDir);
    const main = statOf(dbPath);
    if (!main) return null;
    const wal = statOf(`${dbPath}-wal`);
    return `${main.dev}:${main.ino}:${main.mtimeMs}:${main.size}|${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
}

function setEmptyCache(absDir, sig, empty) {
    if (!emptyLearningsCache.has(absDir) && emptyLearningsCache.size >= MAX_EMPTY_CACHE) {
        emptyLearningsCache.delete(emptyLearningsCache.keys().next().value);
    }
    emptyLearningsCache.delete(absDir);
    emptyLearningsCache.set(absDir, { sig, empty });
}

function checkHasLearnings(outDir) {
    if (!outDir) return { hasRows: false, store: null };
    const absDir = resolve(outDir);
    const sig = dbFileSig(absDir);
    if (!sig) {
        emptyLearningsCache.delete(absDir);
        return { hasRows: false, store: null };
    }
    const cached = emptyLearningsCache.get(absDir);
    if (cached && cached.sig === sig && cached.empty) {
        return { hasRows: false, store: null };
    }
    const store = openSqliteStore(absDir, { create: false, readOnly: true });
    if (!store || !hasLearningsTable(store)) {
        setEmptyCache(absDir, sig, true);
        return { hasRows: false, store: null };
    }
    const hasAny = Boolean(prepareStmt(store, "SELECT 1 AS ok FROM graph_learnings LIMIT 1").get()?.ok);
    setEmptyCache(absDir, sig, !hasAny);
    return { hasRows: hasAny, store: hasAny ? store : null };
}

export function hasGraphLearnings(outDir) {
    try {
        return checkHasLearnings(outDir).hasRows;
    } catch (err) {
        if (isStorageErr(err)) return false;
        throw err;
    }
}

function ensureLearningsTable(store) {
    if (!store?.db || ensuredDbs.has(store.db)) return;
    store.db.exec(LEARNINGS_DDL);
    ensuredDbs.add(store.db);
}

function hasLearningsTable(store) {
    if (!store?.db) return false;
    if (ensuredDbs.has(store.db)) return true;
    const found = Boolean(
        prepareStmt(
            store,
            "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'graph_learnings' LIMIT 1",
        ).get()?.ok,
    );
    if (found) ensuredDbs.add(store.db);
    return found;
}

function sqliteDbExists(outDir) {
    return Boolean(outDir && dbFileSig(outDir) !== null);
}

export function addGraphLearning(outDir, { scopePath = "", symbol = "", kind = "note", note = "" } = {}) {
    const cleanNote = cleanText(note, MAX_NOTE_LEN);
    if (!outDir || !cleanNote) return { ok: false, error: "note is required" };
    const cleanScope = normalizeRelFile(cleanText(scopePath, MAX_SCOPE_LEN)).replace(/\/+$/, "");
    const cleanSym = cleanText(symbol, MAX_SYMBOL_LEN);
    const cleanKind = VALID_KINDS.has(String(kind || "").toLowerCase()) ? String(kind).toLowerCase() : "note";
    const now = Date.now();
    const store = openSqliteStore(outDir);
    ensureLearningsTable(store);
    let saved;
    withSqliteTransaction(store, () => {
        const existing = prepareStmt(
            store,
            "SELECT id, scope_path, symbol, kind, note, created_at, updated_at FROM graph_learnings WHERE scope_path = ? AND symbol = ? AND note = ? LIMIT 1",
        ).get(cleanScope, cleanSym, cleanNote);
        if (existing) {
            prepareStmt(store, "UPDATE graph_learnings SET kind = ?, updated_at = ? WHERE id = ?").run(
                cleanKind,
                now,
                existing.id,
            );
            saved = { ...existing, kind: cleanKind, updated_at: now, updated: true };
            return;
        }
        const info = prepareStmt(
            store,
            "INSERT INTO graph_learnings (scope_path, symbol, kind, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(cleanScope, cleanSym, cleanKind, cleanNote, now, now);
        saved = {
            id: Number(info.lastInsertRowid),
            scope_path: cleanScope,
            symbol: cleanSym,
            kind: cleanKind,
            note: cleanNote,
            created_at: now,
            updated_at: now,
            updated: false,
        };
        const count = prepareStmt(store, "SELECT COUNT(*) AS n FROM graph_learnings").get()?.n ?? 0;
        if (count > MAX_GRAPH_LEARNINGS) {
            prepareStmt(
                store,
                "DELETE FROM graph_learnings WHERE id IN (SELECT id FROM graph_learnings ORDER BY updated_at ASC, id ASC LIMIT ?)",
            ).run(count - MAX_GRAPH_LEARNINGS);
        }
    });
    invalidateLearningsCache(outDir);
    return { ok: true, learning: saved };
}

const isStorageErr = (err) => Boolean(err && typeof err === "object" && ("code" in err || "errcode" in err));

export function listGraphLearnings(outDir, { scopePath = "", symbol = "", limit = 50 } = {}) {
    try {
        const { hasRows, store } = checkHasLearnings(outDir);
        if (!hasRows || !store) return [];
        const cap = Math.max(1, Math.min(200, Number(limit) || 50));
        const normScope = normalizeRelFile(cleanText(scopePath, MAX_SCOPE_LEN)).replace(/\/+$/, "");
        const normSym = cleanText(symbol, MAX_SYMBOL_LEN).toLowerCase();
        const clauses = [];
        const args = [];
        if (normScope) {
            clauses.push(
                "(scope_path = '' OR scope_path = ? OR substr(?, 1, length(scope_path) + 1) = scope_path || '/' OR substr(scope_path, 1, length(?) + 1) = ? || '/')",
            );
            args.push(normScope, normScope, normScope, normScope);
        }
        if (normSym) {
            clauses.push("LOWER(symbol) = ?");
            args.push(normSym);
        }
        const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
        args.push(cap);
        return prepareStmt(
            store,
            `SELECT id, scope_path, symbol, kind, note, created_at, updated_at FROM graph_learnings${whereSql} ORDER BY updated_at DESC, id DESC LIMIT ?`,
        ).all(...args);
    } catch (err) {
        if (isStorageErr(err)) return [];
        throw err;
    }
}

export function removeGraphLearning(outDir, id) {
    const numId = Number(id);
    if (!sqliteDbExists(outDir) || !Number.isInteger(numId) || numId < 1) return { ok: false, removed: 0 };
    try {
        const store = openSqliteStore(outDir, { create: false });
        if (!store || !hasLearningsTable(store)) return { ok: false, removed: 0 };
        const res = prepareStmt(store, "DELETE FROM graph_learnings WHERE id = ?").run(numId);
        invalidateLearningsCache(outDir);
        return { ok: true, removed: Number(res.changes || 0) };
    } catch (err) {
        if (isStorageErr(err)) return { ok: false, removed: 0 };
        throw err;
    }
}

export function queryMatchingLearnings(outDir, { files = [], symbols = [], limit = 2 } = {}) {
    const normFiles = [...new Set((files ?? []).map((f) => normalizeRelFile(f)).filter(Boolean))];
    const normSyms = new Set(
        (symbols ?? [])
            .map((s) =>
                String(s || "")
                    .trim()
                    .toLowerCase(),
            )
            .filter(Boolean),
    );
    if (normFiles.length === 0 && normSyms.size === 0) return [];
    try {
        const { hasRows, store } = checkHasLearnings(outDir);
        if (!hasRows || !store) return [];
        const rows = prepareStmt(
            store,
            "SELECT id, scope_path, symbol, kind, note, updated_at FROM graph_learnings ORDER BY updated_at DESC, id DESC LIMIT 200",
        ).all();
        if (!rows.length) return [];
        const normFileSet = new Set(normFiles);
        const scored = [];
        for (const r of rows) {
            const symMatch = Boolean(r.symbol && normSyms.has(r.symbol.toLowerCase()));
            const exactFile = Boolean(r.scope_path && normFileSet.has(r.scope_path));
            const dirMatch = Boolean(
                r.scope_path && !exactFile && normFiles.some((f) => f.startsWith(`${r.scope_path}/`)),
            );
            if (!symMatch && !exactFile && !dirMatch) continue;
            const rank = (symMatch ? 4 : 0) + (exactFile ? 2 : 0) + (dirMatch ? 1 : 0);
            scored.push({ row: r, rank });
        }
        scored.sort((a, b) => b.rank - a.rank || b.row.updated_at - a.row.updated_at || b.row.id - a.row.id);
        return scored.slice(0, Math.max(1, Math.min(5, Number(limit) || 2))).map((x) => x.row);
    } catch (err) {
        if (isStorageErr(err)) return [];
        throw err;
    }
}

export function formatLearningHints(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return "";
    return rows
        .map((r) => {
            const anchor = [r.scope_path, r.symbol].filter(Boolean).join(":");
            return `[plexer note${anchor ? ` · ${anchor}` : ""} (${r.kind})] ${r.note}`;
        })
        .join("\n");
}
