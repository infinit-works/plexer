/**
 * Pure zero-SQLite git commit scanning, churn decay, and temporal co-change helpers (`src/util/git-history.js`).
 */
import { dirname, resolve } from "node:path";
import { git, readCheckoutHeadSha, resolveGitDirs } from "./git.js";

/** @internal */
export const MAX_COMMITS_INDEXED = 500;
/** @internal */
export const MAX_FILES_PER_COMMIT = 15;
/** @internal */
export const MIN_COCHANGE_COMMITS = 3;
/** @internal */
export const MIN_COCHANGE_SCORE = 0.25;

const HALF_LIFE_MS = 120 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_COMMIT_FILES_COUPLING = 30;
const COMMIT_HEADER_RE = /^([0-9a-f]{40,64})\x1f(\d+)\x1f(.*)$/i;

export function normalizeRelPath(p) {
    if (!p || typeof p !== "string") return "";
    return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

export function validateSinceArg(since) {
    if (since === undefined || since === null) return null;
    if (typeof since !== "string" || !since.trim() || since.startsWith("-") || /[\0\r\n]/.test(since)) {
        throw new Error(`Invalid --since value: "${since}"`);
    }
    return since.trim();
}

/** Walk upward from `absRoot` to find the enclosing git checkout (supports monorepo subdirs & worktrees). */
export function resolveGitRoot(absRoot) {
    if (!absRoot || typeof absRoot !== "string") return null;
    let cur = resolve(absRoot);
    while (true) {
        const dirs = resolveGitDirs(cur);
        if (dirs) return { gitRoot: cur, dirs };
        const parent = dirname(cur);
        if (parent === cur) return null;
        cur = parent;
    }
}

export function hasGitRepo(absRoot) {
    return resolveGitRoot(absRoot) !== null;
}

function parseGitLogOutput(raw) {
    if (!raw || typeof raw !== "string") return [];
    const commits = [];
    for (const block of raw.split("\x01")) {
        if (!block) continue;
        const lines = block.split(/\r?\n/);
        const header = COMMIT_HEADER_RE.exec(lines[0] ?? "");
        if (!header) continue;
        const seen = new Set();
        const files = [];
        for (let i = 1; i < lines.length; i++) {
            const rel = normalizeRelPath(lines[i]);
            if (rel && !seen.has(rel)) {
                seen.add(rel);
                files.push(rel);
            }
        }
        commits.push({
            sha: header[1],
            ts: Number.parseInt(header[2], 10) || 0,
            subject: header[3].trim(),
            files,
            isBulk: files.length > MAX_FILES_PER_COMMIT,
        });
    }
    return commits;
}

function scanGitHistoryCommits(root, limit, since = null) {
    const sinceArg = validateSinceArg(since);
    const args = [
        "log",
        "--no-merges",
        "--no-textconv",
        ...(sinceArg ? [`--since=${sinceArg}`] : []),
        "-n",
        String(limit),
        "--relative",
        "--name-only",
        "--format=\x01%H\x1f%ct\x1f%s",
        "--end-of-options",
        "--",
    ];
    const rawLog = git(root, args);
    if (rawLog === null) return null;
    return parseGitLogOutput(rawLog);
}

export { scanGitHistoryCommits };

export function buildRelevantStaticFilePairs(graph, changedSet, partnerSet) {
    const staticPairs = new Set();
    if (!graph?.edges || !graph?.nodes || changedSet.size === 0 || partnerSet.size === 0) return staticPairs;
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    for (let i = 0; i < graph.edges.length; i++) {
        const e = graph.edges[i];
        if (e.relation === "contains") continue;
        const sf = byId.get(e.source)?.path ?? (byId.has(e.source) ? e.source : null);
        if (!sf) continue;
        const sfInChanged = changedSet.has(sf);
        const sfInPartner = !sfInChanged && partnerSet.has(sf);
        if (!sfInChanged && !sfInPartner) continue;
        const tf = byId.get(e.target)?.path ?? (byId.has(e.target) ? e.target : null);
        if (!tf || sf === tf) continue;
        if (sfInChanged && partnerSet.has(tf)) staticPairs.add(`${sf}\0${tf}`);
        else if (sfInPartner && changedSet.has(tf)) staticPairs.add(`${tf}\0${sf}`);
    }
    return staticPairs;
}

export function buildHistorySummaryFromCommits(commits, head, opts = {}) {
    const maxCommits = opts.maxCommits ?? 200;
    const minCoCommits = opts.minCoCommits ?? MIN_COCHANGE_COMMITS;
    const minRatio = opts.minRatio ?? 0.5;
    const since = opts.since ?? "365.days";
    const now = opts.now ?? Date.now();
    const maxFilesCoupling = opts.maxFilesForCoupling ?? DEFAULT_MAX_COMMIT_FILES_COUPLING;

    const fileStats = new Map();
    const pairCounts = new Map();
    let commitsScanned = 0;
    for (const c of commits) {
        const touched = c.files ?? [];
        if (touched.length === 0) continue;
        const tsMs = (Number(c.ts) || 0) * 1000 || now;
        const weight = Math.pow(0.5, Math.max(0, now - tsMs) / HALF_LIFE_MS);
        commitsScanned++;
        for (const f of touched) {
            let st = fileStats.get(f);
            if (!st) fileStats.set(f, (st = { commits: 0, churnScore: 0, lastAt: tsMs }));
            st.commits++;
            st.churnScore += weight;
            if (tsMs > st.lastAt) st.lastAt = tsMs;
        }
        if (touched.length >= 2 && touched.length <= maxFilesCoupling) {
            const sorted = [...touched].sort();
            for (let i = 0; i < sorted.length; i++) {
                for (let j = i + 1; j < sorted.length; j++) {
                    const key = `${sorted[i]}\0${sorted[j]}`;
                    const prev = pairCounts.get(key);
                    if (!prev) pairCounts.set(key, { a: sorted[i], b: sorted[j], count: 1, lastAt: tsMs });
                    else {
                        prev.count++;
                        if (tsMs > prev.lastAt) prev.lastAt = tsMs;
                    }
                }
            }
        }
    }

    const files = {};
    for (const [path, st] of fileStats) {
        files[path] = { commits: st.commits, churnScore: Math.round(st.churnScore * 100) / 100, lastAt: st.lastAt };
    }
    const coChanges = {};
    const addCoupling = (src, partner, coCommits, totalCommits, lastAt) => {
        const ratio = Math.round((coCommits / totalCommits) * 100) / 100;
        if (coCommits < minCoCommits || ratio < minRatio) return;
        (coChanges[src] ??= []).push({ partner, coCommits, totalCommits, couplingRatio: ratio, lastAt });
    };
    for (const pair of pairCounts.values()) {
        if (pair.count < minCoCommits) continue;
        const stA = fileStats.get(pair.a);
        const stB = fileStats.get(pair.b);
        if (stA) addCoupling(pair.a, pair.b, pair.count, stA.commits, pair.lastAt);
        if (stB) addCoupling(pair.b, pair.a, pair.count, stB.commits, pair.lastAt);
    }
    for (const list of Object.values(coChanges)) {
        list.sort(
            (x, y) =>
                y.couplingRatio - x.couplingRatio ||
                y.coCommits - x.coCommits ||
                (x.partner < y.partner ? -1 : x.partner > y.partner ? 1 : 0),
        );
    }
    return { version: 2, head, maxCommits, minCoCommits, minRatio, since, commitsScanned, files, coChanges };
}

/**
 * Pure git-log-backed history summary (no SQLite dependency). Production callers
 * should prefer `analyzeGitHistoryUnified` / `analyzeGitHistory` in `src/storage/git-history.js`.
 */
export function analyzeGitHistory(root, _contextDir = null, opts = {}) {
    const absRoot = resolve(root);
    const maxCommits = opts.maxCommits ?? 200;
    const since = opts.since ?? "365.days";
    validateSinceArg(since);
    const gitInfo = resolveGitRoot(absRoot);
    const head = gitInfo ? readCheckoutHeadSha(gitInfo.gitRoot) : null;
    if (!gitInfo || !head) {
        return { version: 2, head: null, commitsScanned: 0, files: {}, coChanges: {} };
    }
    const commits = scanGitHistoryCommits(absRoot, maxCommits, since);
    if (!commits || commits.length === 0) {
        return { version: 2, head: null, commitsScanned: 0, files: {}, coChanges: {} };
    }
    return buildHistorySummaryFromCommits(commits, head, opts);
}

/**
 * Computes untouched co-change partners in canonical `BlastCoChange` schema.
 */
export function untouchedCoChanges(history, changedPaths, graph = null) {
    if (!history?.coChanges) return [];
    const changedSet = new Set(changedPaths);
    const byPartner = new Map();
    for (const src of changedSet) {
        const entries = history.coChanges[src];
        if (!entries) continue;
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            if (changedSet.has(e.partner)) continue;
            const prev = byPartner.get(e.partner);
            if (
                prev &&
                (e.couplingRatio < prev.couplingRatio ||
                    (e.couplingRatio === prev.couplingRatio && e.coCommits <= prev.coCommits))
            )
                continue;
            byPartner.set(e.partner, {
                source: src,
                partner: e.partner,
                coCommits: e.coCommits,
                totalCommits: e.totalCommits,
                couplingRatio: e.couplingRatio,
                hasStaticEdge: false,
                lastAt: e.lastAt ?? 0,
            });
        }
    }
    if (byPartner.size === 0) return [];
    const staticPairs = buildRelevantStaticFilePairs(graph, changedSet, new Set(byPartner.keys()));
    if (staticPairs.size > 0) {
        for (const item of byPartner.values()) {
            if (staticPairs.has(`${item.source}\0${item.partner}`)) item.hasStaticEdge = true;
        }
    }
    return [...byPartner.values()].sort(
        (a, b) =>
            Number(a.hasStaticEdge) - Number(b.hasStaticEdge) ||
            b.couplingRatio - a.couplingRatio ||
            b.coCommits - a.coCommits ||
            (a.partner < b.partner ? -1 : a.partner > b.partner ? 1 : 0),
    );
}
