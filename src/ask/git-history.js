/**
 * Git Commit-Message & Temporal Co-Change Index in SQLite (`src/ask/git-history.js`).
 *
 * Lazily initializes additive SQLite tables (`git_history_meta`, `git_commit_docs`,
 * `git_cochange_edges`) inside Plexer's existing SQLite store without mutating
 * `src/storage/sqlite-store.js` schema.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
    createBatchInserter,
    openSqliteStore,
    prepareStmt,
    withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { git, readCheckoutHeadSha } from "../util/git.js";
import { stemToken, tokenize } from "./tokenize.js";

export const MAX_COMMITS_INDEXED = 500;
export const MAX_FILES_PER_COMMIT = 15;
export const MIN_COCHANGE_COMMITS = 3;
export const MIN_COCHANGE_SCORE = 0.25;

const GIT_HISTORY_DDL = `
CREATE TABLE IF NOT EXISTS git_history_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS git_commit_docs (
  sha TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  subject TEXT NOT NULL,
  files_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_git_commit_docs_ts ON git_commit_docs(ts DESC);
CREATE TABLE IF NOT EXISTS git_cochange_edges (
  file_a TEXT NOT NULL,
  file_b TEXT NOT NULL,
  shared_commits INTEGER NOT NULL,
  total_a INTEGER NOT NULL,
  total_b INTEGER NOT NULL,
  score REAL NOT NULL,
  PRIMARY KEY (file_a, file_b)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_git_cochange_file_b ON git_cochange_edges(file_b, score DESC);
`;

const COMMIT_HEADER_RE = /^([0-9a-f]{40})\x1f(\d+)\x1f(.*)$/;
const syncedHeadCache = new Map();
const MAX_SYNCED_HEAD_CACHE = 64;

function normalizeRelPath(p) {
    if (!p || typeof p !== "string") return "";
    return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

function withMissingTableFallback(fn, fallback) {
    try {
        return fn();
    } catch (err) {
        if (err && /no such table/i.test(String(err.message ?? err))) return fallback;
        throw err;
    }
}

/**
 * Lazily ensures additive git-history tables exist in an open writable SQLite store.
 */
function ensureGitHistoryTables(store) {
    if (!store || store.closed || store.readOnly || !store.db) return false;
    store.db.exec(GIT_HISTORY_DDL);
    return true;
}

function getHistoryMeta(store, key) {
    return withMissingTableFallback(
        () => prepareStmt(store, "SELECT value FROM git_history_meta WHERE key = ?").get(String(key))?.value ?? null,
        null,
    );
}

function setHistoryMeta(store, entries) {
    const stmt = prepareStmt(store, "INSERT OR REPLACE INTO git_history_meta(key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(entries)) {
        if (v !== undefined && v !== null) stmt.run(String(k), String(v));
    }
}

function parseGitLogOutput(raw) {
    if (!raw || typeof raw !== "string") return [];
    const commits = [];
    let current = null;
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        const m = COMMIT_HEADER_RE.exec(line);
        if (m) {
            if (current) commits.push(current);
            current = {
                sha: m[1],
                ts: Number.parseInt(m[2], 10) || 0,
                subject: m[3].trim(),
                files: [],
                _seen: new Set(),
            };
            continue;
        }
        if (current) {
            const rel = normalizeRelPath(line);
            if (rel && !current._seen.has(rel)) {
                current._seen.add(rel);
                current.files.push(rel);
            }
        }
    }
    if (current) commits.push(current);
    return commits.map(({ sha, ts, subject, files }) => ({ sha, ts, subject, files }));
}

function computeCochangeEdges(commits) {
    const fileTotals = new Map();
    const pairCounts = new Map();

    for (const c of commits) {
        const files = c.files;
        if (files.length === 0 || files.length > MAX_FILES_PER_COMMIT) continue;
        for (let i = 0; i < files.length; i++) {
            const f = files[i];
            fileTotals.set(f, (fileTotals.get(f) ?? 0) + 1);
        }
        if (files.length < 2) continue;
        const sorted = files.length > 2 ? [...files].sort() : (files[0] < files[1] ? files : [files[1], files[0]]);
        for (let i = 0; i < sorted.length; i++) {
            const a = sorted[i];
            for (let j = i + 1; j < sorted.length; j++) {
                const b = sorted[j];
                if (a === b) continue;
                const key = `${a}\0${b}`;
                pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
            }
        }
    }

    const edges = [];
    for (const [key, shared] of pairCounts.entries()) {
        if (shared < MIN_COCHANGE_COMMITS) continue;
        const sep = key.indexOf("\0");
        const fileA = key.slice(0, sep);
        const fileB = key.slice(sep + 1);
        const totalA = fileTotals.get(fileA) ?? shared;
        const totalB = fileTotals.get(fileB) ?? shared;
        const denom = totalA + totalB - shared;
        const score = denom > 0 ? shared / denom : 0;
        if (score < MIN_COCHANGE_SCORE) continue;
        edges.push({ fileA, fileB, shared, totalA, totalB, score });
    }
    return edges;
}

/**
 * Syncs recent git commit subjects and temporal co-change edges into SQLite.
 * Instant (<2ms) no-op when HEAD SHA hasn't changed; zero-cost `{ available: false }`
 * when `.git` is absent or repository has fewer than 2 commits.
 */
export function syncGitHistoryIndex(absRoot, ctxDir, { maxCommits = MAX_COMMITS_INDEXED, force = false } = {}) {
    if (!absRoot || !ctxDir) return { available: false, reason: "missing_args" };
    const root = resolve(absRoot);
    if (!existsSync(join(root, ".git"))) {
        return { available: false, reason: "no_git" };
    }

    const headSha = readCheckoutHeadSha(root);
    if (!headSha) {
        return { available: false, reason: "no_head" };
    }

    const limit = Math.max(2, Math.min(Number(maxCommits) || MAX_COMMITS_INDEXED, 5000));
    const memKey = `${resolve(ctxDir)}\0${headSha}\0${limit}`;
    if (!force && syncedHeadCache.has(memKey)) {
        return { ...syncedHeadCache.get(memKey), cached: true };
    }
    const store = openSqliteStore(ctxDir, { create: true, readOnly: false });
    if (!store || store.readOnly) {
        return { available: false, reason: "store_unavailable" };
    }
    const cacheSynced = (res) => {
        if (syncedHeadCache.size >= MAX_SYNCED_HEAD_CACHE && !syncedHeadCache.has(memKey)) {
            const oldest = syncedHeadCache.keys().next().value;
            if (oldest !== undefined) syncedHeadCache.delete(oldest);
        }
        syncedHeadCache.delete(memKey);
        syncedHeadCache.set(memKey, res);
        return res;
    };

    if (!force) {
        const storedHead = getHistoryMeta(store, "head_sha");
        const storedLimit = Number(getHistoryMeta(store, "max_commits") ?? 0);
        if (storedHead === headSha && storedLimit === limit) {
            const avail = getHistoryMeta(store, "available");
            if (avail === "0") {
                return cacheSynced({ available: false, cached: true, headSha, reason: "insufficient_commits" });
            }
            return cacheSynced({
                available: true,
                cached: true,
                headSha,
                commitsIndexed: Number(getHistoryMeta(store, "commits_indexed") ?? 0),
                cochangeEdges: Number(getHistoryMeta(store, "cochange_edges") ?? 0),
            });
        }
    }
    ensureGitHistoryTables(store);

    const rawLog = git(root, [
        "log",
        "-n",
        String(limit),
        "--name-only",
        "--pretty=format:%H%x1f%ct%x1f%s",
    ]);
    if (rawLog === null) {
        return { available: false, reason: "git_log_failed" };
    }

    const commits = parseGitLogOutput(rawLog);
    if (commits.length < 2) {
        withSqliteTransaction(store, (s) => {
            s.db.exec("DELETE FROM git_commit_docs; DELETE FROM git_cochange_edges;");
            setHistoryMeta(s, {
                head_sha: headSha,
                max_commits: limit,
                available: "0",
                commits_indexed: commits.length,
                cochange_edges: 0,
            });
        });
        return cacheSynced({
            available: false,
            cached: false,
            headSha,
            commitsIndexed: commits.length,
            cochangeEdges: 0,
            reason: "insufficient_commits",
        });
    }

    const edges = computeCochangeEdges(commits);

    withSqliteTransaction(store, (s) => {
        s.db.exec("DELETE FROM git_commit_docs; DELETE FROM git_cochange_edges;");

        const docInserter = createBatchInserter(
            s,
            "INSERT OR REPLACE INTO git_commit_docs(sha, ts, subject, files_json)",
            4,
            Math.min(128, Math.max(1, commits.length)),
        );
        for (const c of commits) {
            docInserter.push(c.sha, c.ts, c.subject, JSON.stringify(c.files));
        }
        docInserter.flush();

        if (edges.length > 0) {
            const edgeInserter = createBatchInserter(
                s,
                "INSERT OR REPLACE INTO git_cochange_edges(file_a, file_b, shared_commits, total_a, total_b, score)",
                6,
                Math.min(128, edges.length),
            );
            for (const e of edges) {
                edgeInserter.push(e.fileA, e.fileB, e.shared, e.totalA, e.totalB, e.score);
            }
            edgeInserter.flush();
        }

        setHistoryMeta(s, {
            head_sha: headSha,
            max_commits: limit,
            available: "1",
            commits_indexed: commits.length,
            cochange_edges: edges.length,
        });
    });

    return cacheSynced({
        available: true,
        cached: false,
        headSha,
        commitsIndexed: commits.length,
        cochangeEdges: edges.length,
    });
}

function normalizePrefixFilter(inPrefix) {
    if (!inPrefix) return null;
    const norm = normalizeRelPath(inPrefix).replace(/\/+$/, "");
    return norm || null;
}

function matchesPrefix(relPath, prefix) {
    if (!prefix) return true;
    return relPath === prefix || relPath.startsWith(`${prefix}/`);
}

function safeParseFilesJson(raw) {
    if (!raw || typeof raw !== "string") return [];
    try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
    } catch {
        return [];
    }
}

/**
 * Scores indexed git commit subjects against `query` tokens/stems and aggregates
 * scores per touched repository file. Ignores bulk megacommits (> MAX_FILES_PER_COMMIT).
 */
export function queryGitCommitHistory(ctxDir, query, { limit = 10, inPrefix = null } = {}) {
    if (!ctxDir || !query || typeof query !== "string") return [];
    const rawTokens = tokenize(query);
    if (rawTokens.length === 0) return [];

    const queryTokens = [...new Set(rawTokens)];
    const queryStems = queryTokens.map((t) => stemToken(t));
    const maxResults = Math.max(1, Number(limit) || 10);
    const prefix = normalizePrefixFilter(inPrefix);

    const store = openSqliteStore(ctxDir, { create: false, readOnly: true });
    if (!store || store.closed) return [];

    const rows = withMissingTableFallback(
        () => prepareStmt(store, "SELECT sha, ts, subject, files_json FROM git_commit_docs ORDER BY ts DESC, rowid ASC").all(),
        null,
    );
    if (!rows || rows.length === 0) return [];

    const byFile = new Map();
    const newestTs = Number(rows[0]?.ts ?? 0) || 0;

    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const files = safeParseFilesJson(row.files_json);
        if (files.length === 0 || files.length > MAX_FILES_PER_COMMIT) continue;

        const subjTokens = tokenize(row.subject);
        if (subjTokens.length === 0) continue;
        const subjTokSet = new Set(subjTokens);
        const subjStemSet = new Set(subjTokens.map((t) => stemToken(t)));

        let matchedWeight = 0;
        let matchedDistinct = 0;
        for (let k = 0; k < queryTokens.length; k++) {
            const qt = queryTokens[k];
            const qs = queryStems[k];
            if (subjTokSet.has(qt)) {
                matchedWeight += 1.0;
                matchedDistinct++;
            } else if (subjStemSet.has(qs)) {
                matchedWeight += 0.8;
                matchedDistinct++;
            }
        }
        if (matchedDistinct === 0) continue;

        const coverage = matchedDistinct / queryTokens.length;
        const fileSpreadPenalty = 1 / Math.sqrt(files.length);
        const ageDays = newestTs > 0 && row.ts > 0 ? Math.max(0, (newestTs - Number(row.ts)) / 86400) : 0;
        const recencyBoost = 1 + 0.15 / (1 + ageDays / 90);
        const commitScore = matchedWeight * (0.5 + 0.5 * coverage) * fileSpreadPenalty * recencyBoost;

        for (let j = 0; j < files.length; j++) {
            const f = files[j];
            if (!matchesPrefix(f, prefix)) continue;
            let acc = byFile.get(f);
            if (!acc) {
                acc = { file: f, score: 0, matchedCommits: [] };
                byFile.set(f, acc);
            }
            acc.score += commitScore;
            acc.matchedCommits.push({ sha: row.sha, subject: row.subject, _score: commitScore });
        }
    }

    return [...byFile.values()]
        .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
        .slice(0, maxResults)
        .map((entry) => ({
            file: entry.file,
            score: Math.round(entry.score * 10000) / 10000,
            matchedCommits: entry.matchedCommits
                .sort((a, b) => b._score - a._score)
                .slice(0, 5)
                .map(({ sha, subject }) => ({ sha, subject })),
        }));
}

/**
 * Returns top temporal co-change partner files NOT already in `relFiles`.
 */
export function queryCochangePartners(ctxDir, relFiles, { limit = 8, minScore = MIN_COCHANGE_SCORE } = {}) {
    if (!ctxDir) return [];
    const list = typeof relFiles === "string"
        ? [relFiles]
        : (relFiles && typeof relFiles[Symbol.iterator] === "function" ? [...relFiles] : []);
    const inputSet = new Set(list.map(normalizeRelPath).filter(Boolean));
    if (inputSet.size === 0) return [];

    const maxResults = Math.max(1, Number(limit) || 8);
    const threshold = Number.isFinite(Number(minScore)) ? Number(minScore) : MIN_COCHANGE_SCORE;

    const store = openSqliteStore(ctxDir, { create: false, readOnly: true });
    if (!store || store.closed) return [];

    const inputs = [...inputSet];
    const bestByPartner = new Map();

    const record = (partner, partnerOf, sharedCommits, score) => {
        if (!partner || inputSet.has(partner)) return;
        const prev = bestByPartner.get(partner);
        if (!prev || score > prev.score || (score === prev.score && sharedCommits > prev.sharedCommits)) {
            bestByPartner.set(partner, {
                file: partner,
                partnerOf,
                sharedCommits: Number(sharedCommits),
                score: Math.round(Number(score) * 10000) / 10000,
            });
        }
    };

    const ok = withMissingTableFallback(() => {
        const chunkSize = 150;
        for (let off = 0; off < inputs.length; off += chunkSize) {
            const slice = inputs.slice(off, off + chunkSize);
            const ph = slice.map(() => "?").join(",");
            const sql = `SELECT file_a, file_b, shared_commits, score FROM git_cochange_edges WHERE score >= ? AND (file_a IN (${ph}) OR file_b IN (${ph}))`;
            const rows = prepareStmt(store, sql).all(threshold, ...slice, ...slice);
            for (const r of rows) {
                if (inputSet.has(r.file_a) && !inputSet.has(r.file_b)) {
                    record(r.file_b, r.file_a, r.shared_commits, r.score);
                } else if (inputSet.has(r.file_b) && !inputSet.has(r.file_a)) {
                    record(r.file_a, r.file_b, r.shared_commits, r.score);
                }
            }
        }
        return true;
    }, false);

    if (!ok) return [];

    return [...bestByPartner.values()]
        .sort((a, b) => b.score - a.score || b.sharedCommits - a.sharedCommits || a.file.localeCompare(b.file))
        .slice(0, maxResults);
}

/**
 * Fast SQLite lookup of recent commits touching `relFile`.
 */
export function recentCommitsForFile(ctxDir, relFile, { limit = 3 } = {}) {
    const target = normalizeRelPath(relFile);
    if (!ctxDir || !target) return [];
    const maxResults = Math.max(1, Number(limit) || 3);

    const store = openSqliteStore(ctxDir, { create: false, readOnly: true });
    if (!store || store.closed) return [];

    const needle = JSON.stringify(target);
    const rows = withMissingTableFallback(
        () => prepareStmt(
            store,
            "SELECT sha, ts, subject, files_json FROM git_commit_docs WHERE instr(files_json, ?) > 0 ORDER BY ts DESC, rowid ASC",
        ).all(needle),
        null,
    );
    if (!rows || rows.length === 0) return [];

    const out = [];
    for (const r of rows) {
        const files = safeParseFilesJson(r.files_json);
        if (files.includes(target)) {
            out.push({ sha: r.sha, ts: Number(r.ts), subject: r.subject });
            if (out.length >= maxResults) break;
        }
    }
    return out;
}
