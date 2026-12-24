/**
 * Unified Git Commit-Message & Temporal Co-Change Index in SQLite (`src/storage/git-history.js`).
 *
 * Single source of truth for commit-message search, file churn decay (120-day half-life),
 * and temporal co-change coupling. Uses additive SQLite tables (`git_history_meta`,
 * `git_commit_docs`, `git_cochange_edges`) inside Plexer's existing SQLite store.
 */
import { resolve } from "node:path";
import {
    createBatchInserter,
    openSqliteStore,
    prepareStmt,
    sqliteStorePath,
    withSqliteTransaction,
} from "./sqlite-store.js";
import { registerGraphCacheClearer, tryStatSync } from "../util/fs.js";
import { readCheckoutHeadSha } from "../util/git.js";
import {
    MAX_COMMITS_INDEXED,
    MAX_FILES_PER_COMMIT,
    MIN_COCHANGE_COMMITS,
    MIN_COCHANGE_SCORE,
    buildHistorySummaryFromCommits,
    buildRelevantStaticFilePairs,
    hasGitRepo,
    normalizeRelPath,
    resolveGitRoot,
    scanGitHistoryCommits,
    untouchedCoChanges,
    validateSinceArg,
} from "../util/git-history.js";
import { pathUnderPrefix } from "../util/paths.js";
import { stemToken, tokenize } from "../util/tokenize.js";

export {
    MAX_COMMITS_INDEXED,
    MAX_FILES_PER_COMMIT,
    MIN_COCHANGE_COMMITS,
    MIN_COCHANGE_SCORE,
    hasGitRepo,
    resolveGitRoot,
    untouchedCoChanges,
    untouchedCoChanges as untouchedCoChangesUnified,
};

const SCHEMA_REV = "2";

const GIT_HISTORY_DDL = `
CREATE TABLE IF NOT EXISTS git_history_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS git_commit_docs (
  sha TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  subject TEXT NOT NULL,
  files_json TEXT NOT NULL,
  is_bulk INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_git_commit_docs_ts ON git_commit_docs(ts DESC);
CREATE TABLE IF NOT EXISTS git_cochange_edges (
  file_a TEXT NOT NULL,
  file_b TEXT NOT NULL,
  shared_commits INTEGER NOT NULL,
  total_a INTEGER NOT NULL,
  total_b INTEGER NOT NULL,
  score REAL NOT NULL,
  last_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (file_a, file_b)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_git_cochange_file_b ON git_cochange_edges(file_b, score DESC);
`;

const syncedHeadCache = new Map();
const MAX_SYNCED_HEAD_CACHE = 64;

registerGraphCacheClearer((outDir) => {
    if (outDir === undefined || outDir === null) {
        syncedHeadCache.clear();
        return;
    }
    const prefix = `${resolve(outDir)}\0`;
    for (const key of [...syncedHeadCache.keys()]) {
        if (key.startsWith(prefix)) syncedHeadCache.delete(key);
    }
});

function dbFileIdentity(ctxDir) {
    const st = tryStatSync(sqliteStorePath(ctxDir));
    return st ? `${st.dev}:${st.ino}` : "none";
}

function withMissingTableFallback(fn, fallback) {
    try {
        return fn();
    } catch (err) {
        if (err && /no such (?:table|column)/i.test(String(err.message ?? err))) return fallback;
        throw err;
    }
}

const HISTORY_COLUMN_MIGRATIONS = Object.freeze([
    { table: "git_commit_docs", column: "is_bulk", pragma: "PRAGMA table_info(git_commit_docs)", ddl: "ALTER TABLE git_commit_docs ADD COLUMN is_bulk INTEGER NOT NULL DEFAULT 0" },
    { table: "git_cochange_edges", column: "last_at", pragma: "PRAGMA table_info(git_cochange_edges)", ddl: "ALTER TABLE git_cochange_edges ADD COLUMN last_at INTEGER NOT NULL DEFAULT 0" },
]);

function ensureGitHistoryTables(store) {
    if (!store || store.closed || store.readOnly || !store.db) return false;
    store.db.exec(GIT_HISTORY_DDL);
    for (const m of HISTORY_COLUMN_MIGRATIONS) {
        const cols = store.db.prepare(m.pragma).all();
        if (!cols.some((c) => c.name === m.column)) store.db.exec(m.ddl);
    }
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

function computeCochangeEdges(commits) {
    const fileTotals = new Map();
    const pairCounts = new Map();

    for (const c of commits) {
        const files = c.files;
        if (files.length === 0 || files.length > MAX_FILES_PER_COMMIT) continue;
        const tsMs = (Number(c.ts) || 0) * 1000;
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
                const prev = pairCounts.get(key);
                if (!prev) pairCounts.set(key, { shared: 1, lastAt: tsMs });
                else {
                    prev.shared++;
                    if (tsMs > prev.lastAt) prev.lastAt = tsMs;
                }
            }
        }
    }

    const edges = [];
    for (const [key, { shared, lastAt }] of pairCounts.entries()) {
        if (shared < MIN_COCHANGE_COMMITS) continue;
        const sep = key.indexOf("\0");
        const fileA = key.slice(0, sep);
        const fileB = key.slice(sep + 1);
        const totalA = fileTotals.get(fileA) ?? shared;
        const totalB = fileTotals.get(fileB) ?? shared;
        const ratioA = totalA > 0 ? shared / totalA : 0;
        const ratioB = totalB > 0 ? shared / totalB : 0;
        const score = Math.max(ratioA, ratioB);
        if (score < MIN_COCHANGE_SCORE) continue;
        edges.push({ fileA, fileB, shared, totalA, totalB, score, lastAt });
    }
    return edges;
}

/**
 * Syncs recent git commit subjects and temporal co-change edges into SQLite.
 * Instant (<2ms) no-op when HEAD SHA and DB inode haven't changed; zero-cost
 * `{ available: false }` when `.git` is absent or repository has fewer than 2 commits.
 */
export function syncGitHistoryIndex(absRoot, ctxDir, { maxCommits = MAX_COMMITS_INDEXED, force = false } = {}) {
    if (!absRoot || !ctxDir) return { available: false, reason: "missing_args" };
    const root = resolve(absRoot);
    const gitInfo = resolveGitRoot(root);
    if (!gitInfo) {
        return { available: false, reason: "no_git" };
    }

    const headSha = readCheckoutHeadSha(gitInfo.gitRoot);
    if (!headSha) {
        return { available: false, reason: "no_head" };
    }

    const limit = Math.max(2, Math.min(Number(maxCommits) || MAX_COMMITS_INDEXED, 5000));
    const dbSigBefore = dbFileIdentity(ctxDir);
    const memKey = `${resolve(ctxDir)}\0${dbSigBefore}\0${headSha}\0${limit}\0${SCHEMA_REV}`;
    if (!force && dbSigBefore !== "none" && syncedHeadCache.has(memKey)) {
        return { ...syncedHeadCache.get(memKey), cached: true };
    }

    const store = openSqliteStore(ctxDir, { create: true, readOnly: false });
    if (!store || store.readOnly) {
        return { available: false, reason: "store_unavailable" };
    }
    const dbSig = dbFileIdentity(ctxDir);
    const finalKey = `${resolve(ctxDir)}\0${dbSig}\0${headSha}\0${limit}\0${SCHEMA_REV}`;
    const cacheSynced = (res) => {
        if (syncedHeadCache.size >= MAX_SYNCED_HEAD_CACHE && !syncedHeadCache.has(finalKey)) {
            const oldest = syncedHeadCache.keys().next().value;
            if (oldest !== undefined) syncedHeadCache.delete(oldest);
        }
        syncedHeadCache.delete(finalKey);
        syncedHeadCache.set(finalKey, res);
        return res;
    };

    if (!force) {
        const storedHead = getHistoryMeta(store, "head_sha");
        const storedLimit = Number(getHistoryMeta(store, "max_commits") ?? 0);
        const storedRev = getHistoryMeta(store, "schema_rev");
        if (storedHead === headSha && storedLimit === limit && storedRev === SCHEMA_REV) {
            const hasTable = withMissingTableFallback(
                () => Boolean(prepareStmt(store, "SELECT 1 FROM git_commit_docs LIMIT 1").get() || true),
                false,
            );
            if (hasTable) {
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
    }
    ensureGitHistoryTables(store);

    const commits = scanGitHistoryCommits(root, limit, null);
    if (commits === null) {
        return { available: false, reason: "git_log_failed" };
    }
    if (commits.length < 2) {
        withSqliteTransaction(store, (s) => {
            s.db.exec("DELETE FROM git_commit_docs; DELETE FROM git_cochange_edges;");
            setHistoryMeta(s, {
                head_sha: headSha,
                max_commits: limit,
                schema_rev: SCHEMA_REV,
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
            "INSERT OR REPLACE INTO git_commit_docs(sha, ts, subject, files_json, is_bulk)",
            5,
            Math.min(128, Math.max(1, commits.length)),
        );
        for (const c of commits) {
            docInserter.push(c.sha, c.ts, c.subject, JSON.stringify(c.files), c.isBulk ? 1 : 0);
        }
        docInserter.flush();

        if (edges.length > 0) {
            const edgeInserter = createBatchInserter(
                s,
                "INSERT OR REPLACE INTO git_cochange_edges(file_a, file_b, shared_commits, total_a, total_b, score, last_at)",
                7,
                Math.min(128, edges.length),
            );
            for (const e of edges) {
                edgeInserter.push(e.fileA, e.fileB, e.shared, e.totalA, e.totalB, e.score, e.lastAt);
            }
            edgeInserter.flush();
        }

        setHistoryMeta(s, {
            head_sha: headSha,
            max_commits: limit,
            schema_rev: SCHEMA_REV,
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
    if (Array.isArray(inPrefix)) {
        const list = inPrefix.map((p) => normalizeRelPath(p).replace(/\/+$/, "")).filter(Boolean);
        return list.length > 0 ? list : null;
    }
    const norm = normalizeRelPath(inPrefix).replace(/\/+$/, "");
    return norm || null;
}

function matchesPrefix(relPath, prefix) {
    if (!prefix) return true;
    return pathUnderPrefix(relPath, prefix);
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
 * normalized scores in (0, 1] per touched file. Excludes bulk megacommits in SQL.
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

    let rows = withMissingTableFallback(
        () => prepareStmt(store, "SELECT sha, ts, subject, files_json FROM git_commit_docs WHERE is_bulk = 0 ORDER BY ts DESC, rowid ASC").all(),
        null,
    );
    if (rows === null) {
        rows = withMissingTableFallback(
            () => prepareStmt(store, "SELECT sha, ts, subject, files_json FROM git_commit_docs ORDER BY ts DESC, rowid ASC").all(),
            null,
        );
    }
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

    const sorted = [...byFile.values()]
        .sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
        .slice(0, maxResults);
    const maxScore = sorted[0]?.score ?? 0;
    return sorted.map((entry) => ({
        file: entry.file,
        score: maxScore > 0 ? Math.round((entry.score / maxScore) * 10000) / 10000 : 0,
        matchedCommits: entry.matchedCommits
            .sort((a, b) => b._score - a._score)
            .slice(0, 5)
            .map(({ sha, subject }) => ({ sha, subject })),
    }));
}

/**
 * Returns top temporal co-change partner files NOT already in `relFiles`.
 * Emits canonical `BlastCoChange` fields (`source`, `partner`, `coCommits`,
 * `totalCommits`, `couplingRatio`, `hasStaticEdge`, `lastAt`) plus legacy
 * aliases (`file`, `partnerOf`, `sharedCommits`, `score`).
 */
export function queryCochangePartners(ctxDir, relFiles, { limit = 8, minScore = MIN_COCHANGE_SCORE, graph = null } = {}) {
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

    const record = (partner, source, coCommits, totalCommits, lastAt) => {
        if (!partner || inputSet.has(partner)) return;
        const ratio = totalCommits > 0 ? Math.round((Number(coCommits) / Number(totalCommits)) * 100) / 100 : 0;
        if (ratio < threshold) return;
        const prev = bestByPartner.get(partner);
        if (!prev || ratio > prev.couplingRatio || (ratio === prev.couplingRatio && coCommits > prev.coCommits)) {
            bestByPartner.set(partner, {
                source,
                partner,
                coCommits: Number(coCommits),
                totalCommits: Number(totalCommits),
                couplingRatio: ratio,
                hasStaticEdge: false,
                lastAt: Number(lastAt) || 0,
                file: partner,
                partnerOf: source,
                sharedCommits: Number(coCommits),
                score: ratio,
            });
        }
    };

    const ok = withMissingTableFallback(() => {
        const chunkSize = 150;
        for (let off = 0; off < inputs.length; off += chunkSize) {
            const slice = inputs.slice(off, off + chunkSize);
            const ph = slice.map(() => "?").join(",");
            const withLastAt = withMissingTableFallback(() => {
                const sql = `SELECT file_a, file_b, shared_commits, total_a, total_b, score, last_at FROM git_cochange_edges WHERE score >= ? AND (file_a IN (${ph}) OR file_b IN (${ph}))`;
                return prepareStmt(store, sql).all(threshold, ...slice, ...slice);
            }, null);
            const rows = withLastAt ?? prepareStmt(
                store,
                `SELECT file_a, file_b, shared_commits, total_a, total_b, score, 0 AS last_at FROM git_cochange_edges WHERE score >= ? AND (file_a IN (${ph}) OR file_b IN (${ph}))`,
            ).all(threshold, ...slice, ...slice);
            for (const r of rows) {
                if (inputSet.has(r.file_a) && !inputSet.has(r.file_b)) {
                    record(r.file_b, r.file_a, r.shared_commits, r.total_a, r.last_at);
                } else if (inputSet.has(r.file_b) && !inputSet.has(r.file_a)) {
                    record(r.file_a, r.file_b, r.shared_commits, r.total_b, r.last_at);
                }
            }
        }
        return true;
    }, false);

    if (!ok || bestByPartner.size === 0) return [];
    if (graph) {
        const staticPairs = buildRelevantStaticFilePairs(graph, inputSet, new Set(bestByPartner.keys()));
        for (const item of bestByPartner.values()) {
            if (staticPairs.has(`${item.source}\0${item.partner}`)) item.hasStaticEdge = true;
        }
    }
    return [...bestByPartner.values()]
        .sort((a, b) => Number(a.hasStaticEdge) - Number(b.hasStaticEdge) || b.couplingRatio - a.couplingRatio || b.coCommits - a.coCommits || (a.partner < b.partner ? -1 : a.partner > b.partner ? 1 : 0))
        .slice(0, maxResults);
}

/**
 * Fast SQLite lookup of recent commits touching `relFile`.
 * @internal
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

/**
 * Unified git-history summary backed by SQLite `git_commit_docs` (no `.cache/git-history.json`).
 * Falls back gracefully to a single safe `git log` scan when SQLite is absent, `noCache` is set,
 * or a caller requests a custom `--since` / larger commit window.
 */
export function analyzeGitHistoryUnified(root, contextDir = null, opts = {}) {
    const absRoot = resolve(root);
    const maxCommits = opts.maxCommits ?? 200;
    const since = opts.since ?? "365.days";
    validateSinceArg(since);
    const gitInfo = resolveGitRoot(absRoot);
    const head = gitInfo ? readCheckoutHeadSha(gitInfo.gitRoot) : null;
    if (!gitInfo || !head) {
        return { version: 2, head: null, commitsScanned: 0, files: {}, coChanges: {} };
    }

    if (contextDir && !opts.noCache) {
        const syncRes = syncGitHistoryIndex(absRoot, contextDir, { maxCommits: Math.max(MAX_COMMITS_INDEXED, maxCommits) });
        const store = syncRes.available ? openSqliteStore(contextDir, { create: false, readOnly: true }) : null;
        if (store && !store.closed && !opts.since) {
            const rows = withMissingTableFallback(
                () => prepareStmt(store, "SELECT sha, ts, subject, files_json FROM git_commit_docs ORDER BY ts DESC, rowid ASC LIMIT ?").all(maxCommits),
                null,
            );
            if (rows && rows.length > 0) {
                const commits = rows.map((r) => ({ sha: r.sha, ts: Number(r.ts) || 0, subject: r.subject, files: safeParseFilesJson(r.files_json) }));
                return buildHistorySummaryFromCommits(commits, head, opts);
            }
        }
    }

    const commits = scanGitHistoryCommits(absRoot, maxCommits, since);
    if (!commits || commits.length === 0) {
        return { version: 2, head: null, commitsScanned: 0, files: {}, coChanges: {} };
    }
    return buildHistorySummaryFromCommits(commits, head, opts);
}

export { analyzeGitHistoryUnified as analyzeGitHistory };
