/**
 * Git-history area ownership and PR reviewer ranking (`ownersFor`, `attachOwners`).
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { contextDirFor } from "../context/node-file.js";
import { resolveGitDirPath, tryStatSync } from "../util/fs.js";
import { readJson, writeJsonAtomic } from "../util/state.js";
import { git } from "./diff.js";

const HALF_LIFE_MS = 120 * 24 * 60 * 60 * 1000;
const SINCE = "36.months";
const MAX_COMMITS = 400;
const MAX_PATHSPEC = 80;
const MIN_SHARE = 0.15;
const AFFECTED_WEIGHT = 0.6;
const BATCH_PATHSPEC = 200;
const MAX_BATCH_COMMITS = 4000;
const MAX_CACHED_HEADS = 4;
const LOCAL_IDENTITY_CACHE = new Map();

const MAX_PER_AREA = 2;
export const MAX_REVIEWERS = 3;

const githubHandle = (email) =>
    /^(?:\d+\+)?([A-Za-z0-9](?:-?[A-Za-z0-9]){0,38})@users\.noreply\.github\.com$/i.exec(email.trim())?.[1] ?? null;

const isBot = (name, email) =>
    /\[bot\]/i.test(name) ||
    /\[bot\]@/i.test(email) ||
    /^(github-actions|dependabot|renovate)(\[bot\])?$/i.test(name.trim());

const recencyWeight = (now, at) => Math.pow(0.5, (now - at) / HALF_LIFE_MS);

function buildExcludedSet(exclude) {
    const excluded = new Set();
    for (const raw of exclude ?? []) {
        const clean = raw.trim().toLowerCase();
        if (!clean) continue;
        excluded.add(clean);
        const h = githubHandle(clean);
        if (h) excluded.add(h.toLowerCase());
    }
    return excluded;
}

function isExcludedOwner(o, key, excluded) {
    return (
        excluded.has(key.toLowerCase()) ||
        excluded.has(o.name.toLowerCase()) ||
        (o.handle !== undefined && excluded.has(o.handle.toLowerCase())) ||
        [...o.emails].some((e) => excluded.has(e))
    );
}

function parseGitOwnerLog(out, wanted, now, fileCommits, seqStart = 0) {
    let seq = seqStart;
    let commit = null;
    for (const line of out.split("\n")) {
        if (line.startsWith("\x1e")) {
            const [hash, secStr, name = "", email = ""] = line.slice(1).split("\x1f");
            const at = Number(secStr) * 1000;
            commit =
                hash && Number.isFinite(at)
                    ? { seq: seq++, hash, at, weight: recencyWeight(now, at), name, email, bot: isBot(name, email) }
                    : null;
            continue;
        }
        if (commit === null || !line || !wanted.has(line)) continue;
        let list = fileCommits.get(line);
        if (!list) fileCommits.set(line, (list = []));
        list.push(commit);
    }
    return seq;
}

function saveOwnerHistoryCache(cachePath, cache, headSha, fetchedPaths, fileCommits) {
    const bucket = (cache.heads[headSha] ??= {});
    for (const p of fetchedPaths) {
        bucket[p] = (fileCommits.get(p) ?? []).map(({ hash, at, name, email, bot }) => ({
            hash,
            at,
            name,
            email,
            bot: Boolean(bot),
        }));
    }
    const keys = Object.keys(cache.heads);
    while (keys.length > MAX_CACHED_HEADS) {
        const drop = keys.shift();
        if (drop && drop !== headSha) delete cache.heads[drop];
    }
    try {
        mkdirSync(dirname(cachePath), { recursive: true });
        writeJsonAtomic(cachePath, cache, true);
    } catch (err) {
        if (!err || typeof err !== "object" || !("code" in err)) throw err;
    }
}

function collectCommitsByFile(dir, uniquePaths, now, maxCommits, contextDir = null, explicitHeadSha = null) {
    if (uniquePaths.length === 0) return { fileCommits: new Map(), multiChunk: false };
    const headSha =
        explicitHeadSha ?? (contextDir ? git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"])?.trim() : null);
    const cachePath = contextDir && headSha ? join(contextDir, ".cache", "owners.json") : null;
    const rawCache = cachePath ? readJson(cachePath) : null;
    const cache = cachePath
        ? rawCache?.version === 1 && rawCache.heads && typeof rawCache.heads === "object"
            ? rawCache
            : { version: 1, heads: {} }
        : null;
    const cachedBucket = cache && headSha ? cache.heads[headSha] : null;

    const fileCommits = new Map();
    const missingPaths = [];
    let seq = 0;
    for (const p of uniquePaths) {
        const hit = cachedBucket && Array.isArray(cachedBucket[p]) ? cachedBucket[p] : null;
        if (!hit) {
            missingPaths.push(p);
            continue;
        }
        if (hit.length > 0) {
            fileCommits.set(
                p,
                hit.map((c) => ({
                    seq: seq++,
                    hash: c.hash,
                    at: c.at,
                    weight: recencyWeight(now, c.at),
                    name: c.name,
                    email: c.email,
                    bot: Boolean(c.bot),
                })),
            );
        }
    }
    if (missingPaths.length === 0) return { fileCommits, multiChunk: false };

    let chunks = 0;
    const starved = new Set();
    for (let i = 0; i < missingPaths.length; i += BATCH_PATHSPEC) {
        const slice = missingPaths.slice(i, i + BATCH_PATHSPEC);
        const out = git(dir, [
            "--literal-pathspecs",
            "log",
            "--no-merges",
            "--no-textconv",
            "--relative",
            `--since=${SINCE}`,
            "-n",
            String(maxCommits),
            "--format=\x1e%H\x1f%at\x1f%aN\x1f%aE",
            "--name-only",
            "--end-of-options",
            "--",
            ...slice,
        ]);
        chunks++;
        if (out === null) {
            for (const p of slice) starved.add(p);
            continue;
        }
        const nextSeq = parseGitOwnerLog(out, new Set(slice), now, fileCommits, seq);
        if (nextSeq - seq >= maxCommits) {
            for (const p of slice) starved.add(p);
        }
        seq = nextSeq;
    }
    const cacheable = starved.size > 0 ? missingPaths.filter((p) => !starved.has(p)) : missingPaths;
    if (cachePath && cache && headSha && cacheable.length > 0) {
        saveOwnerHistoryCache(cachePath, cache, headSha, cacheable, fileCommits);
    }
    return { fileCommits, multiChunk: chunks > 1 || (cachedBucket !== null && missingPaths.length > 0) };
}

function areaCommitsFromMap(paths, fileCommits, multiChunk = false) {
    const byHash = new Map();
    for (const p of paths) {
        for (const c of fileCommits.get(p) ?? []) {
            if (!byHash.has(c.hash)) byHash.set(c.hash, c);
        }
    }
    if (byHash.size === 0) return [];
    const unique = [...byHash.values()].sort((a, b) => (multiChunk ? b.at - a.at || a.seq - b.seq : a.seq - b.seq));
    return unique.length > MAX_COMMITS ? unique.slice(0, MAX_COMMITS) : unique;
}

function rankOwnersFromCommits(commits, excluded) {
    const people = new Map();
    for (const c of commits) {
        if (c.bot) continue;
        const handle = githubHandle(c.email) ?? undefined;
        const emailLower = c.email.toLowerCase();
        const key = (handle ?? c.email).toLowerCase();
        const prev = people.get(key);
        if (!prev) {
            people.set(key, {
                name: c.name,
                handle,
                commits: 1,
                score: c.weight,
                last: c.at,
                emails: new Set([emailLower]),
            });
        } else {
            prev.emails.add(emailLower);
            prev.commits += 1;
            prev.score += c.weight;
            prev.last = Math.max(prev.last, c.at);
        }
    }
    const kept = [...people].filter(([k, o]) => !isExcludedOwner(o, k, excluded)).map(([, o]) => o);
    const total = kept.reduce((n, o) => n + o.score, 0);
    return kept
        .filter((o) => total === 0 || o.score / total >= MIN_SHARE)
        .sort((a, b) => b.score - a.score || b.commits - a.commits || a.name.localeCompare(b.name))
        .slice(0, MAX_PER_AREA)
        .map(({ name, handle, commits: cnt, score, last }) => ({ name, handle, commits: cnt, score, last }));
}

export function ownersFor(root, files, opts = {}) {
    const paths = [...files].sort().slice(0, MAX_PATHSPEC);
    if (paths.length === 0) return [];
    const now = opts.now ?? Date.now();
    const maxCommits =
        Number.isFinite(opts.maxCommits) && opts.maxCommits > 0 ? Math.floor(opts.maxCommits) : MAX_COMMITS;
    const { fileCommits, multiChunk } = collectCommitsByFile(resolve(root), paths, now, maxCommits);
    const commits = areaCommitsFromMap(paths, fileCommits, multiChunk);
    return commits.length === 0 ? [] : rankOwnersFromCommits(commits, buildExcludedSet(opts.exclude));
}

export function diffAuthors(root, base) {
    if (!base || base.startsWith("-")) return [];
    const out = git(resolve(root), [
        "log",
        "--no-textconv",
        "--format=%aN%n%aE%n%(trailers:key=Co-authored-by,valueonly)",
        "--end-of-options",
        `${base}...HEAD`,
        "--",
    ]);
    if (out === null) return [];
    const names = new Set();
    for (const raw of out.split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        const m = /^(.*?)\s*<([^>]+)>$/.exec(line);
        if (m) {
            if (m[1]) names.add(m[1]);
            names.add(m[2]);
        } else {
            names.add(line);
        }
    }
    return [...names];
}

export function localIdentity(root) {
    const dir = resolve(root);
    const gitDir = resolveGitDirPath(dir);
    const cfgStat = gitDir ? tryStatSync(join(gitDir, "config")) : null;
    const cacheKey = `${dir}\0${gitDir ?? ""}\0${cfgStat?.mtimeMs ?? -1}\0${cfgStat?.size ?? -1}`;
    const cached = LOCAL_IDENTITY_CACHE.get(cacheKey);
    if (cached) return [...cached];
    const raw = git(dir, ["config", "--get-regexp", "^user\\.(name|email)$"]);
    let userName = "";
    let userEmail = "";
    for (const line of (raw ?? "").split("\n")) {
        if (line.startsWith("user.name")) userName = line.slice("user.name".length).trim();
        else if (line.startsWith("user.email")) userEmail = line.slice("user.email".length).trim();
    }
    const res = [userName, userEmail].filter(Boolean);
    if (LOCAL_IDENTITY_CACHE.size >= 128) LOCAL_IDENTITY_CACHE.clear();
    LOCAL_IDENTITY_CACHE.set(cacheKey, res);
    return [...res];
}

export function attachOwners(root, report, opts = {}) {
    const now = opts.now ?? Date.now();
    const absRoot = resolve(root);
    const defaultCtxDir = contextDirFor(absRoot);
    const contextDir = opts.contextDir ?? (existsSync(defaultCtxDir) ? defaultCtxDir : null);
    const excluded = buildExcludedSet(opts.exclude);
    const areaPaths = report.areas.map((a) => [...a.files].sort().slice(0, MAX_PATHSPEC));
    const modPaths = report.modules.map((m) => [...m.files].sort().slice(0, MAX_PATHSPEC));
    const uniquePaths = [...new Set([...areaPaths.flat(), ...modPaths.flat()])].sort();
    const batchCap = Math.min(
        MAX_BATCH_COMMITS,
        Math.max(MAX_COMMITS, (areaPaths.length + modPaths.length) * MAX_COMMITS),
    );
    const { fileCommits, multiChunk } = collectCommitsByFile(
        absRoot,
        uniquePaths,
        now,
        batchCap,
        contextDir,
        opts.headSha ?? report._headSha ?? null,
    );

    const ranked = new Map();
    const accumulate = (label, paths, weight) => {
        if (paths.length === 0) return [];
        const commits = areaCommitsFromMap(paths, fileCommits, multiChunk);
        const owners = commits.length > 0 ? rankOwnersFromCommits(commits, excluded) : [];
        const areaCommitHashesByOwner = new Map();
        for (const c of commits) {
            if (c.bot) continue;
            const handle = githubHandle(c.email);
            const k = (handle ?? c.email).toLowerCase();
            let set = areaCommitHashesByOwner.get(k);
            if (!set) areaCommitHashesByOwner.set(k, (set = new Set()));
            set.add(c.hash);
        }
        for (const o of owners) {
            const key = (o.handle ?? o.name).toLowerCase();
            const oHashes = areaCommitHashesByOwner.get(key) ?? new Set();
            const prev = ranked.get(key);
            if (!prev) {
                ranked.set(key, { ...o, areas: [label], weighted: o.score * weight, _hashes: new Set(oHashes) });
            } else {
                prev.areas.push(label);
                for (const h of oHashes) prev._hashes.add(h);
                prev.commits = prev._hashes.size > 0 ? prev._hashes.size : prev.commits + o.commits;
                prev.score += o.score;
                prev.weighted += o.score * weight;
                prev.last = Math.max(prev.last, o.last);
                if (prev.handle === undefined && o.handle !== undefined) prev.handle = o.handle;
            }
        }
        return owners;
    };
    for (let i = 0; i < report.areas.length; i++)
        report.areas[i].owners = accumulate(report.areas[i].label, areaPaths[i], 1);
    for (let i = 0; i < report.modules.length; i++)
        report.modules[i].owners = accumulate(report.modules[i].label, modPaths[i], AFFECTED_WEIGHT);
    report.reviewers = [...ranked.values()]
        .sort((a, b) => b.weighted - a.weighted || b.commits - a.commits || a.name.localeCompare(b.name))
        .slice(0, MAX_REVIEWERS)
        .map(({ weighted: _w, _hashes: _h, ...r }) => r);
}

export function sinceLabel(last, now = Date.now()) {
    const days = Math.max(0, Math.round((now - last) / (24 * 60 * 60 * 1000)));
    if (days < 1) return "today";
    if (days === 1) return "yesterday";
    if (days < 31) return `${days}d ago`;
    const months = Math.round(days / 30);
    return months < 24 ? `${months}mo ago` : `${Math.round(days / 365)}y ago`;
}

export const mention = (o) => (o.handle !== undefined ? `@${o.handle}` : o.name);
export const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
