/**
 * Additive SQLite Verified Fix Memory (`src/storage/verified-fixes.js`).
 *
 * Lazily creates the `verified_fixes` table in `<outDir>/.cache/index.sqlite`
 * without altering core schema migrations, deduplicates recurring normalized
 * error signatures, enforces a bounded LRU cap (200 rows), and formats concise
 * `[plexer prior-fix]` hints for future runs.
 */
import { openSqliteStore, prepareStmt, withSqliteTransaction } from "./sqlite-store.js";
import { normalizeRelFile } from "../util/spans.js";

export const MAX_VERIFIED_FIXES = 200;

const MAX_SIG_LEN = 240;
const MAX_SUMMARY_LEN = 240;
const MAX_CMD_LEN = 160;
const MAX_SYMBOL_LEN = 120;
const MAX_FIX_FILES = 12;
const MAX_FIX_SYMBOLS = 16;
const MAX_HINT_LEN = 280;

const VERIFIED_FIXES_DDL = `
CREATE TABLE IF NOT EXISTS verified_fixes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  error_sig TEXT NOT NULL,
  target_cmd TEXT,
  failing_file TEXT,
  failing_symbol TEXT,
  fix_files_json TEXT NOT NULL,
  fix_symbols_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verified_fixes_sig ON verified_fixes(error_sig);`;

const ensuredDbs = new WeakSet();

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const CLOCK_TS_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_ADDR_RE = /\b0x[0-9a-f]{4,}\b/gi;
const WIN_TMP_RE = /(?:file:\/\/\/?)?[A-Za-z]:[\\/](?:Users[\\/][^\\/\s]+[\\/]AppData[\\/]Local[\\/]Temp|Temp)[\\/][^\s:'"),]+/gi;
const MAC_TMP_RE = /(?:file:\/\/)?\/(?:private\/)?var\/folders\/[^/\s]+\/[^/\s]+\/T\/[^\s:'"),]+/g;
const UNIX_TMP_RE = /(?:file:\/\/)?\/tmp\/[^\s:'"),]+/g;
const LINE_COL_RE = /:\d+:\d+\b/g;
const FILE_LINE_RE = /(\.[A-Za-z0-9]{1,8}):\d+\b/g;
const WORD_LINE_RE = /\bline\s+\d+(?:,\s*col(?:umn)?\s+\d+)?\b/gi;
const SPAN_LINE_RE = /\bL\d+(?:-L?\d+)?\b/g;
const PAREN_DURATION_RE = /\(\s*\d+(?:\.\d+)?\s*(?:ms|s)\s*\)/gi;
const EPOCH_TS_RE = /\b\d{10,13}\b/g;

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function cleanInline(value, maxLen) {
    if (value == null) return "";
    const norm = String(value).replace(/\s+/g, " ").trim();
    if (!norm) return "";
    return norm.length > maxLen ? `${norm.slice(0, maxLen - 1)}…` : norm;
}

function parseJsonArraySafe(raw) {
    if (!raw || typeof raw !== "string") return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map((x) => String(x || "")).filter(Boolean) : [];
    } catch {
        return [];
    }
}

function normalizeUniqueList(items, transform, maxCount) {
    const out = new Set();
    for (const item of Array.isArray(items) ? items : []) {
        const val = transform(item);
        if (val) out.add(val);
    }
    return [...out].sort(cmpStr).slice(0, maxCount);
}

/**
 * Lazily ensure the additive `verified_fixes` table and index exist on `store`.
 */
export function ensureVerifiedFixesTable(store) {
    if (!store || !store.db || store.closed || store.readOnly) return false;
    if (ensuredDbs.has(store.db)) return true;
    store.db.exec(VERIFIED_FIXES_DDL);
    ensuredDbs.add(store.db);
    return true;
}

/**
 * Normalize raw error/failure output into a stable recurring signature by stripping
 * ANSI codes, timestamps, UUIDs, hex addresses, temp paths, durations, and line/col numbers.
 */
export function normalizeErrorSignature(rawError) {
    if (typeof rawError !== "string") return "";
    const cleaned = rawError
        .replace(ANSI_RE, "")
        .replace(/\r\n?/g, "\n")
        .replace(ISO_TS_RE, " ")
        .replace(CLOCK_TS_RE, " ")
        .replace(UUID_RE, "<uuid>")
        .replace(HEX_ADDR_RE, "<hex>")
        .replace(WIN_TMP_RE, "<tmp>")
        .replace(MAC_TMP_RE, "<tmp>")
        .replace(UNIX_TMP_RE, "<tmp>")
        .replace(LINE_COL_RE, "")
        .replace(FILE_LINE_RE, "$1")
        .replace(WORD_LINE_RE, "line <n>")
        .replace(SPAN_LINE_RE, "L<n>")
        .replace(PAREN_DURATION_RE, " ")
        .replace(EPOCH_TS_RE, "<ts>");

    const lines = [];
    for (const rawLine of cleaned.split("\n")) {
        const line = rawLine.replace(/\s+/g, " ").trim();
        if (!line) continue;
        lines.push(line);
        if (lines.length >= 3) break;
    }
    if (lines.length === 0) return "";
    const sig = lines.join(" | ").toLowerCase().replace(/\s+/g, " ").trim();
    return sig.length > MAX_SIG_LEN ? sig.slice(0, MAX_SIG_LEN).trimEnd() : sig;
}

function hydrateRow(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        errorSig: String(row.error_sig || ""),
        targetCmd: row.target_cmd ?? null,
        failingFile: row.failing_file ?? null,
        failingSymbol: row.failing_symbol ?? null,
        fixFiles: parseJsonArraySafe(row.fix_files_json),
        fixSymbols: parseJsonArraySafe(row.fix_symbols_json),
        summary: String(row.summary || ""),
        hits: Number(row.hits) || 1,
        updatedAt: Number(row.updated_at) || 0,
    };
}

/**
 * Record (or deduplicate and increment hits on) a verified fix in SQLite,
 * enforcing a bounded LRU cap of `MAX_VERIFIED_FIXES` (200) rows.
 */
export function recordVerifiedFix(outDir, {
    errorText = "",
    targetCmd = null,
    failingFile = null,
    failingSymbol = null,
    fixFiles = [],
    fixSymbols = [],
    summary = "",
    now = Date.now(),
} = {}) {
    if (!outDir || typeof outDir !== "string") return null;
    const errorSig = normalizeErrorSignature(errorText);
    if (!errorSig) return null;

    const cleanCmd = cleanInline(targetCmd, MAX_CMD_LEN) || null;
    const cleanFile = failingFile ? (normalizeRelFile(failingFile) || null) : null;
    const cleanSymbol = cleanInline(failingSymbol, MAX_SYMBOL_LEN) || null;
    const normFixFiles = normalizeUniqueList(fixFiles, (f) => normalizeRelFile(f), MAX_FIX_FILES);
    const normFixSymbols = normalizeUniqueList(fixSymbols, (s) => cleanInline(s, MAX_SYMBOL_LEN), MAX_FIX_SYMBOLS);
    const cleanSummary = cleanInline(summary, MAX_SUMMARY_LEN)
        || (normFixFiles.length > 0 ? `Updated ${normFixFiles.slice(0, 3).join(", ")}` : "Verified fix applied");
    const ts = Number.isFinite(now) ? Math.floor(now) : Date.now();

    const store = openSqliteStore(outDir, { create: true, readOnly: false });
    if (!store || store.readOnly) return null;
    if (!ensureVerifiedFixesTable(store)) return null;

    return withSqliteTransaction(store, () => {
        const existing = prepareStmt(
            store,
            "SELECT id, error_sig, target_cmd, failing_file, failing_symbol, fix_files_json, fix_symbols_json, summary, hits, updated_at "
            + "FROM verified_fixes WHERE error_sig = ? AND COALESCE(failing_file, '') = COALESCE(?, '') AND COALESCE(target_cmd, '') = COALESCE(?, '') "
            + "ORDER BY updated_at DESC, id DESC LIMIT 1",
        ).get(errorSig, cleanFile, cleanCmd);

        if (existing) {
            const mergedFiles = normalizeUniqueList(
                [...parseJsonArraySafe(existing.fix_files_json), ...normFixFiles],
                (f) => normalizeRelFile(f),
                MAX_FIX_FILES,
            );
            const mergedSymbols = normalizeUniqueList(
                [...parseJsonArraySafe(existing.fix_symbols_json), ...normFixSymbols],
                (s) => cleanInline(s, MAX_SYMBOL_LEN),
                MAX_FIX_SYMBOLS,
            );
            const nextHits = (Number(existing.hits) || 1) + 1;
            const nextSummary = cleanInline(summary, MAX_SUMMARY_LEN) || existing.summary;
            const nextSymbol = cleanSymbol ?? existing.failing_symbol ?? null;
            prepareStmt(
                store,
                "UPDATE verified_fixes SET failing_symbol = ?, fix_files_json = ?, fix_symbols_json = ?, summary = ?, hits = ?, updated_at = ? WHERE id = ?",
            ).run(
                nextSymbol,
                JSON.stringify(mergedFiles),
                JSON.stringify(mergedSymbols),
                nextSummary,
                nextHits,
                ts,
                existing.id,
            );
            return {
                id: Number(existing.id),
                errorSig,
                targetCmd: existing.target_cmd ?? cleanCmd,
                failingFile: existing.failing_file ?? cleanFile,
                failingSymbol: nextSymbol,
                fixFiles: mergedFiles,
                fixSymbols: mergedSymbols,
                summary: nextSummary,
                hits: nextHits,
                updatedAt: ts,
            };
        }

        const info = prepareStmt(
            store,
            "INSERT INTO verified_fixes (error_sig, target_cmd, failing_file, failing_symbol, fix_files_json, fix_symbols_json, summary, hits, updated_at) "
            + "VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)",
        ).run(
            errorSig,
            cleanCmd,
            cleanFile,
            cleanSymbol,
            JSON.stringify(normFixFiles),
            JSON.stringify(normFixSymbols),
            cleanSummary,
            ts,
        );

        prepareStmt(
            store,
            "DELETE FROM verified_fixes WHERE id NOT IN (SELECT id FROM verified_fixes ORDER BY updated_at DESC, hits DESC, id DESC LIMIT ?)",
        ).run(MAX_VERIFIED_FIXES);

        return {
            id: Number(info?.lastInsertRowid ?? 0),
            errorSig,
            targetCmd: cleanCmd,
            failingFile: cleanFile,
            failingSymbol: cleanSymbol,
            fixFiles: normFixFiles,
            fixSymbols: normFixSymbols,
            summary: cleanSummary,
            hits: 1,
            updatedAt: ts,
        };
    });
}

/**
 * Look up the best matching prior verified fix for `errorText` in `outDir`.
 */
export function lookupVerifiedFix(outDir, errorText, { targetCmd = null, failingFile = null } = {}) {
    if (!outDir || typeof outDir !== "string") return null;
    const errorSig = normalizeErrorSignature(errorText);
    if (!errorSig) return null;

    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store || store.closed) return null;

    let rows;
    try {
        rows = prepareStmt(
            store,
            "SELECT id, error_sig, target_cmd, failing_file, failing_symbol, fix_files_json, fix_symbols_json, summary, hits, updated_at "
            + "FROM verified_fixes WHERE error_sig = ? ORDER BY hits DESC, updated_at DESC, id DESC LIMIT 12",
        ).all(errorSig);
    } catch (err) {
        if (err && /no such table/i.test(String(err.message ?? err))) return null;
        throw err;
    }
    if (!Array.isArray(rows) || rows.length === 0) return null;

    const wantFile = failingFile ? normalizeRelFile(failingFile) : null;
    const wantCmd = cleanInline(targetCmd, MAX_CMD_LEN) || null;
    let best = rows[0];
    let bestScore = -1;
    for (const r of rows) {
        let score = 0;
        if (wantFile && r.failing_file === wantFile) score += 4;
        if (wantCmd && r.target_cmd === wantCmd) score += 2;
        if (score > bestScore) {
            bestScore = score;
            best = r;
        }
    }
    return hydrateRow(best);
}

/**
 * Format a compact single-line `[plexer prior-fix] ...` hint from a verified-fix match.
 */
export function formatPriorFixHint(match) {
    if (!match || typeof match !== "object") return "";
    const summary = cleanInline(match.summary, 160);
    if (!summary) return "";

    const meta = [];
    const files = Array.isArray(match.fixFiles) ? match.fixFiles.filter(Boolean).slice(0, 3) : [];
    const symbols = Array.isArray(match.fixSymbols) ? match.fixSymbols.filter(Boolean).slice(0, 3) : [];
    if (files.length > 0) meta.push(`files: ${files.join(", ")}`);
    if (symbols.length > 0) meta.push(`symbols: ${symbols.join(", ")}`);
    const hits = Number(match.hits) || 1;
    if (hits > 1) meta.push(`${hits}x`);

    const tail = meta.length > 0 ? ` (${meta.join("; ")})` : "";
    const line = `[plexer prior-fix] ${summary}${tail}`;
    return line.length > MAX_HINT_LEN ? `${line.slice(0, MAX_HINT_LEN - 1)}…` : line;
}
