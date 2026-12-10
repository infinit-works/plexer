import { join, resolve } from "node:path";
import { git } from "./git.js";
import { readJson, writeJsonAtomic } from "./state.js";

const HISTORY_CACHE_VERSION = 1;
const HALF_LIFE_MS = 120 * 24 * 60 * 60 * 1000;
const MAX_COMMIT_FILES_FOR_COUPLING = 30;

function recordPairs(touched, ts, pairCounts) {
    touched.sort();
    for (let i = 0; i < touched.length; i++) {
        for (let j = i + 1; j < touched.length; j++) {
            const key = `${touched[i]}\0${touched[j]}`;
            const prev = pairCounts.get(key);
            if (!prev) pairCounts.set(key, { a: touched[i], b: touched[j], count: 1, lastAt: ts });
            else { prev.count++; if (ts > prev.lastAt) prev.lastAt = ts; }
        }
    }
}

export function analyzeGitHistory(root, contextDir = null, opts = {}) {
    const absRoot = resolve(root);
    const maxCommits = opts.maxCommits ?? 200;
    const minCoCommits = opts.minCoCommits ?? 3;
    const minRatio = opts.minRatio ?? 0.5;
    const since = opts.since ?? "365.days";
    if (typeof since !== "string" || !since.trim() || since.startsWith("-") || /[\0\r\n]/.test(since)) {
        throw new Error(`Invalid --since value: "${since}"`);
    }
    const now = opts.now ?? Date.now();
    const head = git(absRoot, ["rev-parse", "--verify", "--quiet", "HEAD"])?.trim() || null;
    const cacheFile = !opts.noCache && contextDir ? join(contextDir, ".cache", "git-history.json") : null;
    if (cacheFile && head && opts.now === undefined) {
        const d = readJson(cacheFile);
        if (d && d.version === HISTORY_CACHE_VERSION && d.head === head && d.maxCommits === maxCommits
            && d.minCoCommits === minCoCommits && d.minRatio === minRatio && d.since === since) return d;
    }

    const out = git(absRoot, ["log", "--no-merges", "--no-textconv", `--since=${since}`, "-n", String(maxCommits), "--format=\x01%H\x02%aI", "--relative", "--name-only", "--end-of-options", "--"]);
    if (!out) return { version: HISTORY_CACHE_VERSION, head: null, commitsScanned: 0, files: {}, coChanges: {} };

    const fileStats = new Map(), pairCounts = new Map();
    let commitsScanned = 0;
    for (const block of out.split("\x01").filter(Boolean)) {
        const lines = block.split("\n");
        const [hash, iso] = (lines[0] ?? "").split("\x02");
        if (!hash) continue;
        const at = Date.parse(iso ?? "");
        const ts = Number.isFinite(at) ? at : now;
        const weight = Math.pow(0.5, Math.max(0, now - ts) / HALF_LIFE_MS);
        const touched = [...new Set(lines.slice(1).map((l) => l.trim()).filter(Boolean))];
        if (touched.length === 0) continue;
        commitsScanned++;
        for (const f of touched) {
            let st = fileStats.get(f);
            if (!st) fileStats.set(f, (st = { commits: 0, churnScore: 0, lastAt: ts }));
            st.commits++;
            st.churnScore += weight;
            if (ts > st.lastAt) st.lastAt = ts;
        }
        if (touched.length >= 2 && touched.length <= MAX_COMMIT_FILES_FOR_COUPLING) recordPairs(touched, ts, pairCounts);
    }

    const files = {};
    for (const [path, st] of fileStats) files[path] = { commits: st.commits, churnScore: Math.round(st.churnScore * 100) / 100, lastAt: st.lastAt };
    const coChanges = {};
    const addCoupling = (src, partner, coCommits, totalCommits, lastAt) => {
        const ratio = Math.round((coCommits / totalCommits) * 100) / 100;
        if (coCommits < minCoCommits || ratio < minRatio) return;
        (coChanges[src] ??= []).push({ partner, coCommits, totalCommits, couplingRatio: ratio, lastAt });
    };
    for (const pair of pairCounts.values()) {
        if (pair.count < minCoCommits) continue;
        const stA = fileStats.get(pair.a), stB = fileStats.get(pair.b);
        if (stA) addCoupling(pair.a, pair.b, pair.count, stA.commits, pair.lastAt);
        if (stB) addCoupling(pair.b, pair.a, pair.count, stB.commits, pair.lastAt);
    }
    for (const list of Object.values(coChanges)) {
        list.sort((x, y) => y.couplingRatio - x.couplingRatio || y.coCommits - x.coCommits || x.partner.localeCompare(y.partner));
    }

    const result = { version: HISTORY_CACHE_VERSION, head, maxCommits, minCoCommits, minRatio, since, commitsScanned, files, coChanges };
    if (cacheFile && head && opts.now === undefined) {
        try { writeJsonAtomic(cacheFile, result, true); } catch (err) { if (!(err && typeof err === "object" && "code" in err)) throw err; }
    }
    return result;
}

function buildRelevantStaticFilePairs(graph, changedSet, partnerSet) {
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
            if (prev && (e.couplingRatio < prev.couplingRatio || (e.couplingRatio === prev.couplingRatio && e.coCommits <= prev.coCommits))) continue;
            byPartner.set(e.partner, { source: src, partner: e.partner, coCommits: e.coCommits, totalCommits: e.totalCommits, couplingRatio: e.couplingRatio, hasStaticEdge: false });
        }
    }
    if (byPartner.size === 0) return [];
    const staticPairs = buildRelevantStaticFilePairs(graph, changedSet, new Set(byPartner.keys()));
    if (staticPairs.size > 0) {
        for (const item of byPartner.values()) if (staticPairs.has(`${item.source}\0${item.partner}`)) item.hasStaticEdge = true;
    }
    return [...byPartner.values()].sort(
        (a, b) => Number(a.hasStaticEdge) - Number(b.hasStaticEdge) || b.couplingRatio - a.couplingRatio || b.coCommits - a.coCommits || a.partner.localeCompare(b.partner),
    );
}
