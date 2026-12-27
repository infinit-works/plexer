import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertCacheTarget, removeCacheFiles } from "../util/cache-target.js";
import { contextDirFor, wiringPath } from "../context/node-file.js";
import { loadGraphCached } from "../context/graph-store.js";
import { explore } from "../graph/explore.js";
import { buildRepoMap, formatRepoMap } from "../graph/map.js";
import { discoverWorkspaceChildren } from "../graph/scope-discovery.js";
import { hitJson, looseNoteFor, renderMatchBlock, symbolJson } from "../graph/traverse-cli.js";
import { resolveSymbol } from "../context/symbol-query.js";
import { edgeWalk, parseWalkDepth } from "../graph/traverse.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { sqliteHasGraph } from "../storage/sqlite-store.js";
import { ask, readSpans, skeleton } from "../ask/ask.js";
import { getReadSnapshot } from "../ask/read-delta.js";
import { poolReadBlocksToBudget } from "../ask/read-spans.js";
import { grepGraph } from "../search/grep.js";
import { fileReader } from "../util/spans.js";
import { compareUtf16, normalizePathPrefix } from "../util/paths.js";
import { writeJsonAtomic } from "../util/state.js";
import { readWorkspaceMeta, workspacePath } from "../context/workspace-path.js";

export { readWorkspaceMeta as readWorkspace, workspacePath };

export function writeWorkspace(root, ws, override) {
    const path = workspacePath(root, override);
    writeJsonAtomic(path, { version: 1, children: [...ws.children].sort() });
    return path;
}

export function isWorkspaceBuildRoot(root, override) {
    return Boolean(readWorkspaceMeta(root, override)) || (!existsSync(join(root, ".git")) && discoverWorkspaceChildren(root).length >= 2);
}

function clearParentPlexer(root, override) {
    removeCacheFiles(root, contextDirFor(root, override), { keepConfig: true });
}

export function listWorkspaceRepos(root, override, childCtxDir = undefined) {
    const ws = readWorkspaceMeta(root, override);
    const children = (ws ? ws.children : discoverWorkspaceChildren(root)).slice().sort(compareUtf16);
    const repos = [], missing = [];
    for (const child of children) {
        const dir = join(root, child);
        const outDir = contextDirFor(dir, childCtxDir);
        if (sqliteHasGraph(outDir) || existsSync(wiringPath(outDir))) {
            repos.push({ label: child, dir });
        } else {
            missing.push(child);
        }
    }
    return { repos, missing };
}

export function loadWorkspaceGraphs(root, override, childCtxDir = undefined) {
    const ws = readWorkspaceMeta(root, override);
    const children = (ws ? ws.children : discoverWorkspaceChildren(root)).slice().sort(compareUtf16);
    const loaded = [], missing = [];
    for (const child of children) {
        const graph = loadGraphCached(contextDirFor(join(root, child), childCtxDir));
        if (graph) loaded.push({ child, graph });
        else missing.push(child);
    }
    return { loaded, missing };
}

function coverageNote(g) {
    const loadedCount = Array.isArray(g.loaded) ? g.loaded.length : (g.loadedCount ?? 0);
    return g.missing.length === 0 ? "" : `${loadedCount} of ${loadedCount + g.missing.length} workspace repos have graphs; run plexer build to cover ${g.missing.join(", ")}`;
}

const wgToRepos = (root, wg) => ({ repos: wg.loaded.map(({ child, graph }) => ({ label: child, dir: join(root, child), graph })), missing: wg.missing });
const prefixPointer = (label, ptr) => ptr.split(",").map((part) => { const t = part.trim(); return !t || t.includes(" ") || t.startsWith(`${label}/`) ? part : `${label}/${t}`; }).join(", ");
const qualifyHit = (label, hit, score = hit.score, scope = hit.scope ? `${label}/${hit.scope}` : label) => ({ ...hit, score, scope, pointer: prefixPointer(label, hit.pointer) });

export function matchRepoLabelPrefix(norm, labels) {
    for (const label of [...labels].sort((a, b) => b.length - a.length)) {
        if (norm === label) return { label, rest: "" };
        if (norm.startsWith(`${label}/`)) return { label, rest: norm.slice(label.length + 1) };
    }
    return null;
}

function resolveWorkspaceIn(loadedLabels, missingLabels, rawIn, strict = false) {
    const empty = { onlyChild: undefined, perChild: null, globalIn: null, hasUnprefixed: false };
    const list = (rawIn ? (Array.isArray(rawIn) ? rawIn : [rawIn]) : []).map(normalizePathPrefix).filter(Boolean);
    if (list.length === 0) return empty;
    const perChild = new Map(), globalPrefixes = [];
    for (const prefix of list) {
        const mm = matchRepoLabelPrefix(prefix, missingLabels);
        if (mm) throw new Error(`workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/`);
        const lm = matchRepoLabelPrefix(prefix, loadedLabels);
        if (lm) {
            if (!lm.rest) perChild.set(lm.label, null);
            else {
                const prev = perChild.get(lm.label);
                if (prev === undefined) perChild.set(lm.label, new Set([lm.rest]));
                else if (prev !== null) prev.add(lm.rest);
            }
            continue;
        }
        if (strict) throw new Error(`no workspace repo "${prefix.split("/")[0]}" - repos: ${[...loadedLabels, ...missingLabels].sort().join(", ")}`);
        globalPrefixes.push(prefix);
    }
    return {
        onlyChild: perChild.size === 1 && globalPrefixes.length === 0 ? [...perChild.keys()][0] : undefined,
        perChild: perChild.size > 0 ? perChild : null,
        globalIn: globalPrefixes.length > 0 ? globalPrefixes : null,
        hasUnprefixed: globalPrefixes.length > 0,
    };
}

function resolveChildScope(scope, label) {
    const { perChild, globalIn } = scope;
    const toIn = (arr) => (arr.length === 1 ? arr[0] : arr);
    if (!perChild && !globalIn) return { include: true, childIn: undefined, softCatch: false };
    if (perChild && !globalIn) {
        if (!perChild.has(label)) return { include: false, childIn: undefined, softCatch: false };
        const subs = perChild.get(label);
        return { include: true, childIn: subs === null ? undefined : toIn([...subs]), softCatch: false };
    }
    if (perChild?.has(label)) {
        const subs = perChild.get(label);
        return { include: true, childIn: subs === null ? undefined : toIn([...new Set([...subs, ...globalIn])]), softCatch: false };
    }
    return { include: true, childIn: toIn(globalIn), softCatch: true };
}

function isExpectedSoftScopeError(err) {
    if (!err || typeof err !== "object") return false;
    if (err.code === "ENOENT") return true;
    if (err.errcode !== undefined || err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) return false;
    const msg = String(err.message ?? "");
    return /no symbol|no wiring graph|nothing indexed|not found|not built|cannot read|no matching|no definitions/i.test(msg);
}

export function forEachScopedRepo(repos, missing, rawIn, fn) {
    const scope = resolveWorkspaceIn(repos.map((r) => r.label), missing, rawIn);
    let matchedAny = !scope.hasUnprefixed || Boolean(scope.onlyChild), lastErr = null;
    for (const repo of repos) {
        const cs = resolveChildScope(scope, repo.label);
        if (!cs.include) continue;
        try { fn(repo, cs); matchedAny = true; }
        catch (err) {
            if (cs.softCatch && isExpectedSoftScopeError(err)) { lastErr = err; continue; }
            throw err;
        }
    }
    if (!matchedAny && lastErr) throw lastErr;
    return scope;
}

/** Asks every repository and merges the answers. A repository that matches more of the question comes first. */
export function federateAskRepos(repos, missing, query, opts = {}, { contextDir, includeRepoMeta = false } = {}) {
    const limit = opts.limit ?? 8, multiRoot = repos.length + missing.length > 1, federatedRepos = repos.map(({ label }) => label);
    const meta = includeRepoMeta ? { multiRoot, federatedRepos } : {};
    if (includeRepoMeta && !repos.length) return { query, mode: "empty", hits: [], ...meta, note: "no built graphs found for workspace — run `plexer build` in its folders" };
    const answers = [];
    const { onlyChild } = forEachScopedRepo(repos, missing, opts.in, ({ label, dir }, { childIn }) => {
        const answer = ask(dir, query, { ...opts, limit, seenPointers: undefined, contextDir, in: childIn });
        if (answer.hits.length) answers.push({ label, dir, answer });
    });
    const relevant = answers.filter(({ answer }) => onlyChild || answer.confidenceTier === "high"), used = relevant.length ? relevant : answers;
    const hits = used.flatMap(({ label, dir, answer }) => answer.hits.map((hit) => ({
        ...(includeRepoMeta && !multiRoot ? { ...hit, scope: label } : qualifyHit(label, hit, (hit.score ?? 1) * (answer.coverage ?? 1))),
        ...(includeRepoMeta ? { repoLabel: label, repoDir: dir } : {}),
    }))).sort((a, b) => b.score - a.score).slice(0, limit);

    const result = { query, mode: hits.length ? used[0].answer.mode : "empty", hits, confidenceTier: used.some(({ answer }) => answer.confidenceTier === "high") ? "high" : "exploratory", ...meta };
    for (const key of ["coverage", "coverageStrong"]) result[key] = Math.max(0, ...answers.map(({ answer }) => answer[key] ?? 0));
    if (hits.length) {
        const shown = new Set(hits.map(({ scope }) => scope));
        const others = answers.map(({ label, answer }) => ({ scope: label, bestId: prefixPointer(label, answer.hits[0].pointer) }));
        result.scopes = { federated: [...shown], alsoMatched: others.filter(({ scope }) => ![...shown].some((name) => name === scope || name.startsWith(`${scope}/`))) };
    }
    const nothing = `no matching nodes across ${repos.length} workspace repo(s)${includeRepoMeta ? "" : " — try different words, or `plexer build` at a child"}`;
    const note = [hits.length ? "" : nothing, coverageNote({ loaded: repos, missing })].filter(Boolean).join("\n");
    return note ? { ...result, note } : result;
}

export function federateAsk(root, override, query, opts = {}) {
    const { repos, missing } = listWorkspaceRepos(root, override);
    return federateAskRepos(repos, missing, query, opts);
}

/** Answers from the repository that matches best and names the others that match too. One repository needs no heading. */
export function exploreRepos(repos, query, opts = {}) {
    const answers = repos.map(({ label, dir }) => ({ repo: label, ...explore(dir, query, opts) })).filter(({ ok }) => ok)
        .sort((a, b) => Number(b.mode !== "flow") - Number(a.mode !== "flow") || Number(b.confident) - Number(a.confident) || b.score - a.score);
    if (!answers.length) return { ok: false, mode: "empty", query, symbols: [], score: 0, confident: false, otherRepos: [], text: "" };
    const [best, ...others] = answers, otherRepos = others.filter(({ confident }) => confident).map(({ repo }) => repo);
    const elsewhere = otherRepos.length ? `\nAlso matches in: ${otherRepos.join(", ")}. Run explore from that repo to see it.\n` : "";
    return { ...best, otherRepos, text: `${best.repo ? `## ${best.repo}/\n` : ""}${best.text}${elsewhere}` };
}

export function federateExplore(root, override, query, opts = {}) {
    const { repos, missing } = listWorkspaceRepos(root, override), coverage = coverageNote({ loaded: repos, missing }), note = coverage ? `\n${coverage}\n` : "";
    const answer = exploreRepos(repos, query, opts);
    if (answer.ok) return { workspace: true, ...answer, text: answer.text + note };
    const text = repos.length ? `Nothing in ${repos.length} workspace repos matches the question.\n` : "No built graphs in this workspace. Run `plexer build` first.\n";
    return { ...answer, text: text + note };
}

export function federateGrepRepos(repos, missing, pattern, opts = {}) {
    const groups = [], files = [], truncated = { files: 0, hits: 0 };
    let filesSearched = 0, totalHits = 0;
    forEachScopedRepo(repos, missing, opts.in, ({ label, dir, graph }, cs) => {
        const r = grepGraph(graph, dir, pattern, { ...opts, in: cs.childIn });
        filesSearched += r.filesSearched;
        totalHits += r.totalHits;
        truncated.files += r.truncated.files;
        truncated.hits += r.truncated.hits;
        for (const g of r.groups) groups.push({ ...g, path: `${label}/${g.path}`, symbol: g.symbol ? { ...g.symbol, path: `${label}/${g.symbol.path}` } : null });
        for (const f of r.files ?? []) files.push({ ...f, path: `${label}/${f.path}` });
    });
    groups.sort((a, b) => b.inDegree - a.inDegree || compareUtf16(a.path, b.path));
    files.sort((a, b) => b.inDegree - a.inDegree || b.hits - a.hits || compareUtf16(a.path, b.path));
    return { result: { pattern, filesSearched, totalHits, groups, files, truncated }, coverage: coverageNote({ loaded: repos, missing }) };
}

export function federateGrep(root, override, pattern, opts = {}) {
    const { repos, missing } = wgToRepos(root, loadWorkspaceGraphs(root, override));
    return federateGrepRepos(repos, missing, pattern, opts);
}

export function federateMapRepos(repos, missing, opts = {}, childCtxDir = undefined) {
    const perChild = opts.maxDirs !== undefined && repos.length > 0 ? Math.max(1, Math.floor(opts.maxDirs / repos.length)) : undefined;
    const outRepos = [];
    const sections = repos.map(({ label, dir, graph }) => {
        const gitHistory = opts.churn && !opts.gitHistory && typeof opts.analyzeGitHistory === "function"
            ? opts.analyzeGitHistory(dir, contextDirFor(dir, childCtxDir), opts.since ? { since: opts.since } : undefined)
            : opts.gitHistory;
        const map = buildRepoMap(graph, { ...opts, ...(perChild !== undefined ? { maxDirs: perChild } : {}), ...(gitHistory ? { gitHistory } : {}) });
        outRepos.push({ repo: label, ...map });
        return `## ${label}/\n${formatRepoMap(map).trimEnd()}`;
    });
    const cov = coverageNote({ loaded: repos, missing });
    if (opts.json) return { repos: outRepos, missing, ...(cov ? { note: cov } : {}) };
    return [`workspace map — ${repos.length} repo(s)`, "", sections.join("\n\n"), ...(cov ? ["", cov] : [])].join("\n") + "\n";
}

export function federateMap(root, override, opts = {}) {
    const { repos, missing } = wgToRepos(root, loadWorkspaceGraphs(root, override, opts.childCtxDir));
    return federateMapRepos(repos, missing, opts, opts.childCtxDir);
}

export async function federateCheckRepos(repoList, missing, opts = {}, childCtxDir = undefined) {
    const { checkGraph } = await import("../graph/check.js");
    const lines = [`workspace check — ${repoList.length + missing.length} repo(s)`, ""];
    let ok = missing.length === 0;
    const repos = {}, extraMissing = [...missing];
    for (const { label, dir } of repoList) {
        const outDir = contextDirFor(dir, childCtxDir);
        if (!sqliteHasGraph(outDir) && !existsSync(wiringPath(outDir))) {
            ok = false; extraMissing.push(label); repos[label] = null;
            lines.push(`${label}/: not built (run plexer build)`);
            continue;
        }
        const g = await checkGraph(dir, { extensions: opts.extensions, strict: opts.strict, contextDir: childCtxDir });
        repos[label] = g;
        if (g.ok) lines.push(`${label}/: OK`);
        else {
            ok = false;
            lines.push(`${label}/: STALE (${["added", "removed", "changed", "stale"].filter((k) => g[k].length).map((k) => `${g[k].length} ${k}`).join(", ")})`);
        }
    }
    for (const label of missing) { repos[label] = null; lines.push(`${label}/: not built (run plexer build)`); }
    const cov = coverageNote({ loadedCount: repoList.length, missing });
    if (cov && missing.length > 0) lines.push("", cov);
    return { text: lines.join("\n") + "\n", ok, repos, missing: extraMissing };
}

export function federateCheck(root, override, opts = {}) {
    const { repos, missing } = listWorkspaceRepos(root, override, opts.childCtxDir);
    return federateCheckRepos(repos, missing, opts, opts.childCtxDir);
}

export function federateSkeletonRepos(repos, missing, file, opts = {}, contextDir = undefined) {
    if (repos.length === 0) return { file, entries: [], note: "no wiring graph — run `plexer build` first" };
    const norm = String(file ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
    const mm = matchRepoLabelPrefix(norm, missing);
    if (mm?.rest) return { file, entries: [], note: `workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/` };
    const dm = matchRepoLabelPrefix(norm, repos.map((r) => r.label));
    const dr = dm?.rest ? repos.find((r) => r.label === dm.label) : null;
    if (dr) {
        const r = skeleton(dr.dir, dm.rest, { ...opts, contextDir });
        return Array.isArray(r.files)
            ? { files: r.files.map((f) => `${dr.label}/${f}`), entries: r.entries.map((e) => ({ ...e, file: `${dr.label}/${e.file}` })) }
            : { ...r, file: r.entries.length > 0 ? `${dr.label}/${r.file}` : file, entries: r.entries.map((e) => (e.file ? { ...e, file: `${dr.label}/${e.file}` } : e)) };
    }
    const matches = [], ambig = [];
    for (const { label, dir } of repos) {
        const r = skeleton(dir, norm, { ...opts, contextDir });
        if (Array.isArray(r.files)) for (const f of r.files) matches.push({ label, r: { file: f, entries: r.entries.filter((e) => e.file === f) } });
        else if (r.entries.length > 0) matches.push({ label, r });
        else if (Array.isArray(r.ambiguousMatches) && r.ambiguousMatches.length > 0) ambig.push(...r.ambiguousMatches.map((s) => `${label}/${s}`));
        else if (r.note?.startsWith("ambiguous — matches:")) ambig.push(...r.note.slice("ambiguous — matches:".length).split(",").map((s) => s.trim()).filter(Boolean).map((s) => `${label}/${s}`));
    }
    if (matches.length === 1 && ambig.length === 0) {
        const { label, r } = matches[0];
        return { ...r, file: `${label}/${r.file}`, entries: r.entries.map((e) => (e.file ? { ...e, file: `${label}/${e.file}` } : e)) };
    }
    if (matches.length === 0 && ambig.length === 0) return { file, entries: [], note: "no definitions indexed for this file" };
    if (opts.allMatches && ambig.length === 0) {
        const sorted = [...matches].sort((a, b) => compareUtf16(`${a.label}/${a.r.file}`, `${b.label}/${b.r.file}`));
        return { files: sorted.map(({ label, r }) => `${label}/${r.file}`), entries: sorted.flatMap(({ label, r }) => r.entries.map((e) => ({ ...e, file: `${label}/${e.file ?? r.file}` }))) };
    }
    const allPaths = [...matches.map(({ label, r }) => `${label}/${r.file}`), ...ambig].sort(compareUtf16);
    return { file, entries: [], note: `ambiguous — matches: ${allPaths.join(", ")}`, error: `ambiguous path "${file}" — matches: ${allPaths.join(", ")}` };
}

export function federateSkeleton(root, override, file, opts = {}) {
    const { repos, missing } = listWorkspaceRepos(root, override, opts.childCtxDir);
    return federateSkeletonRepos(repos, missing, file, opts, opts.childCtxDir);
}

export function federateReadRepos(repos, missing, spanSpecs, opts = {}, contextDir = undefined) {
    const specs = (Array.isArray(spanSpecs) ? spanSpecs : [spanSpecs]).flatMap((s) => String(s).split(",")).map((s) => s.trim()).filter(Boolean);
    if (repos.length === 0) return { blocks: specs.map((spec) => ({ spec, error: "no wiring graph — run `plexer build` first" })) };
    const loadedLabels = repos.map((r) => r.label);
    const rawBlocks = specs.flatMap((rawSpec) => {
        const norm = rawSpec.replace(/\\/g, "/").replace(/^\/+/, "");
        const mm = matchRepoLabelPrefix(norm, missing);
        if (mm?.rest) return [{ spec: rawSpec, error: `workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/` }];
        const dm = matchRepoLabelPrefix(norm, loadedLabels);
        const dr = dm?.rest ? repos.find((r) => r.label === dm.label) : null;
        if (dr) {
            return readSpans(dr.dir, [dm.rest], { ...opts, snapshotKeyPrefix: `${dr.label}/`, contextDir })
                .blocks.map((b) => (b.error ? { ...b, spec: rawSpec } : { ...b, spec: rawSpec, file: `${dr.label}/${b.file}` }));
        }
        const probeOpts = opts.readSnapshots ? { ...opts, readSnapshots: undefined, contextDir } : { ...opts, contextDir };
        const hits = [];
        for (const { label, dir } of repos) {
            const b = readSpans(dir, [norm], probeOpts).blocks[0];
            if (b && !b.error) hits.push({ label, dir, b });
        }
        if (hits.length === 1) {
            const hit = hits[0];
            const finalBlk = opts.readSnapshots
                ? readSpans(hit.dir, [norm], { ...opts, snapshotKeyPrefix: `${hit.label}/`, contextDir }).blocks[0]
                : hit.b;
            return [{ ...finalBlk, spec: rawSpec, file: `${hit.label}/${finalBlk.file}` }];
        }
        if (hits.length > 1) return [{ spec: rawSpec, error: `ambiguous span "${rawSpec}" — matches: ${hits.map(({ label, b }) => `${label}/${b.file}`).sort().join(", ")}` }];
        return [{ spec: rawSpec, error: `cannot read "${rawSpec}" in any workspace repo` }];
    });
    const pooled = rawBlocks.length > 1 ? poolReadBlocksToBudget(rawBlocks, opts) : rawBlocks;
    if (opts.readSnapshots && pooled !== rawBlocks) {
        for (let i = 0; i < pooled.length; i++) {
            const orig = rawBlocks[i], fin = pooled[i];
            if (!orig || !fin || orig.error || fin.error || !fin.file || fin.endLine >= orig.endLine) continue;
            const trimSnapshot = () => {
                const snap = getReadSnapshot(opts.readSnapshots, fin.file);
                if (!Array.isArray(snap?.ranges)) return;
                snap.ranges = snap.ranges
                    .map(([s, e]) => (s <= fin.endLine && e === orig.endLine ? [s, fin.endLine] : [s, e]))
                    .filter(([s, e]) => s <= e);
                if (snap.ranges.length > 0) {
                    snap.start = snap.ranges[0][0];
                    snap.end = snap.ranges[snap.ranges.length - 1][1];
                }
            };
            if (opts.pendingSnapshots) opts.pendingSnapshots.push(trimSnapshot);
            else trimSnapshot();
        }
    }
    return { blocks: pooled };
}

export function federateRead(root, override, spanSpecs, opts = {}) {
    const { repos, missing } = listWorkspaceRepos(root, override, opts.childCtxDir);
    return federateReadRepos(repos, missing, spanSpecs, opts, opts.childCtxDir);
}

function childScopedSeenSpans(seenSpans, child) {
    if (!seenSpans || typeof seenSpans !== "object") return null;
    const prefix = `${child}/`, scoped = {};
    let hasAny = false;
    for (const [k, ivs] of Object.entries(seenSpans)) {
        if (Array.isArray(ivs) && ivs.length > 0 && k.startsWith(prefix)) { scoped[k.slice(prefix.length)] = ivs; hasAny = true; }
    }
    return hasAny ? scoped : null;
}

export function federateCallers(root, override, symbol, opts = {}) {
    const { repos, missing } = wgToRepos(root, loadWorkspaceGraphs(root, override));
    const direction = opts.direction ?? "in";
    const parsedDepth = parseWalkDepth(opts.depth, 1);
    if (opts.depth !== undefined && Number.isNaN(parsedDepth)) {
        throw new Error(`Invalid depth "${opts.depth}"`);
    }
    const depth = Number.isNaN(parsedDepth) ? 1 : parsedDepth;
    const queries = (Array.isArray(symbol) ? symbol : [symbol]).flatMap((q) => String(q).split(",").map((s) => s.trim()).filter(Boolean));
    const blocks = [], jsonMatches = [];
    forEachScopedRepo(repos, missing, opts.in, ({ label: child, dir: childRoot, graph }, cs) => {
        const matches = [], seenIds = new Set();
        for (const q of queries) for (const m of resolveSymbol(graph, q, cs.childIn ? { in: cs.childIn } : {})) { if (!seenIds.has(m.id)) { seenIds.add(m.id); matches.push(m); } }
        if (matches.length === 0) return;
        const read = fileReader(childRoot), childContextDir = contextDirFor(childRoot);
        const childSeen = !opts.full ? childScopedSeenSpans(opts.seenSpans, child) : null;
        const testLinks = linkTestsForGraph(graph), childSpans = !opts.full && opts.shownTargetSpans ? [] : null;
        const lines = [`## ${child}/`];
        for (const sym of matches) {
            const hits = edgeWalk(graph, sym, direction, depth);
            lines.push(renderMatchBlock(sym, hits, direction, depth > 1, matches.length, read, {
                source: Boolean(opts.source), full: Boolean(opts.full), links: Boolean(opts.links),
                contextDir: childContextDir, seenSpans: childSeen, shownTargetSpans: childSpans, graph, testLinks,
            }));
            const entry = {
                repo: child,
                symbol: symbolJson({ ...sym, path: `${child}/${sym.path}` }),
                hits: hits.map((h) => hitJson(h.node ? { ...h, node: { ...h.node, path: `${child}/${h.node.path}` } } : h)),
            };
            if (hits.length === 0) entry.note = looseNoteFor(direction, sym.name, matches.length);
            jsonMatches.push(entry);
        }
        if (childSpans && opts.shownTargetSpans) for (const sp of childSpans) opts.shownTargetSpans.push({ ...sp, file: `${child}/${sp.file}` });
        blocks.push(lines.join("\n"));
    });
    const cov = coverageNote({ loaded: repos, missing });
    if (blocks.length === 0) {
        const base = `no symbol "${Array.isArray(symbol) ? symbol.join(", ") : symbol}" in any of the ${repos.length} workspace repo(s) — check spelling or run plexer build`;
        return { text: cov ? `${base}\n${cov}` : base, found: false, matches: [], coverage: cov };
    }
    return { text: cov ? `${blocks.join("\n\n")}\n\n${cov}` : blocks.join("\n\n"), found: true, matches: jsonMatches, coverage: cov };
}

export async function splitWorkspace(root, override, buildChild, onStart) {
    const parent = resolve(contextDirFor(root, override));
    assertCacheTarget(root, parent);
    const children = discoverWorkspaceChildren(root, override).slice().sort(compareUtf16);
    if (children.length === 0) {
        throw new Error(`No workspace child repositories discovered under ${root}; refusing to clear parent graph`);
    }
    const outputs = new Set([parent]);
    for (const child of children) {
        const repo = join(root, child);
        const out = resolve(contextDirFor(repo));
        if (outputs.has(out)) throw new Error(`Workspace repositories cannot share a Plexer cache: ${out}`);
        assertCacheTarget(repo, out);
        outputs.add(out);
    }
    onStart?.({ children });
    for (const child of children) await buildChild(join(root, child), child);
    clearParentPlexer(root, override);
    writeWorkspace(root, { version: 1, children }, override);
    return { children };
}
