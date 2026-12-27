import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertCacheTarget, removeCacheFiles } from "../util/cache-target.js";
import { contextDirFor, wiringPath } from "../context/node-file.js";
import { loadGraphCached } from "../context/graph-store.js";
import { explore } from "../graph/explore.js";
import { buildRepoMap, formatRepoMap } from "../graph/map.js";
import { discoverWorkspaceChildren } from "../graph/scope-discovery.js";
import { callersJson, findCallers, formatCallers } from "../graph/callers.js";
import { parseWalkDepth } from "../graph/traverse.js";
import { sqliteHasGraph } from "../storage/sqlite-store.js";
import { getReadSnapshot } from "../ask/read-delta.js";
import { poolReadBlocksToBudget, readSpans } from "../ask/read-spans.js";
import { skeleton } from "../ask/skeleton.js";
import { grepGraph } from "../search/grep.js";
import { fileReader, plural } from "../util/spans.js";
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
    return (
        Boolean(readWorkspaceMeta(root, override)) ||
        (!existsSync(join(root, ".git")) && discoverWorkspaceChildren(root).length >= 2)
    );
}

function clearParentPlexer(root, override) {
    removeCacheFiles(root, contextDirFor(root, override), { keepConfig: true });
}

export function listWorkspaceRepos(root, override, childCtxDir = undefined) {
    const ws = readWorkspaceMeta(root, override);
    const children = (ws ? ws.children : discoverWorkspaceChildren(root)).slice().sort(compareUtf16);
    const repos = [],
        missing = [];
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
    const loaded = [],
        missing = [];
    for (const child of children) {
        const graph = loadGraphCached(contextDirFor(join(root, child), childCtxDir));
        if (graph) loaded.push({ child, graph });
        else missing.push(child);
    }
    return { loaded, missing };
}

function coverageNote(g) {
    const loadedCount = Array.isArray(g.loaded) ? g.loaded.length : (g.loadedCount ?? 0);
    return g.missing.length === 0
        ? ""
        : `${loadedCount} of ${loadedCount + g.missing.length} workspace repos have graphs; run plexer build to cover ${g.missing.join(", ")}`;
}

const wgToRepos = (root, wg) => ({
    repos: wg.loaded.map(({ child, graph }) => ({ label: child, dir: join(root, child), graph })),
    missing: wg.missing,
});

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
    const perChild = new Map(),
        globalPrefixes = [];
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
        if (strict)
            throw new Error(
                `no workspace repo "${prefix.split("/")[0]}" - repos: ${[...loadedLabels, ...missingLabels].sort().join(", ")}`,
            );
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
        return {
            include: true,
            childIn: subs === null ? undefined : toIn([...new Set([...subs, ...globalIn])]),
            softCatch: false,
        };
    }
    return { include: true, childIn: toIn(globalIn), softCatch: true };
}

function isExpectedSoftScopeError(err) {
    if (!err || typeof err !== "object") return false;
    if (err.code === "ENOENT") return true;
    if (
        err.errcode !== undefined ||
        err instanceof TypeError ||
        err instanceof ReferenceError ||
        err instanceof RangeError
    )
        return false;
    const msg = String(err.message ?? "");
    return /no symbol|no wiring graph|nothing indexed|not found|not built|cannot read|no matching|no definitions/i.test(
        msg,
    );
}

export function forEachScopedRepo(repos, missing, rawIn, fn) {
    const scope = resolveWorkspaceIn(
        repos.map((r) => r.label),
        missing,
        rawIn,
    );
    let matchedAny = !scope.hasUnprefixed || Boolean(scope.onlyChild),
        lastErr = null;
    for (const repo of repos) {
        const cs = resolveChildScope(scope, repo.label);
        if (!cs.include) continue;
        try {
            fn(repo, cs);
            matchedAny = true;
        } catch (err) {
            if (cs.softCatch && isExpectedSoftScopeError(err)) {
                lastErr = err;
                continue;
            }
            throw err;
        }
    }
    if (!matchedAny && lastErr) throw lastErr;
    return scope;
}

/** Answers from the repository that matches best and names the others that match too. One repository needs no heading. */
export function exploreRepos(repos, query, opts = {}) {
    const asked = [];
    forEachScopedRepo(repos, [], opts.in, ({ label, dir }, { childIn }) =>
        asked.push({ repo: label, ...explore(dir, query, { ...opts, in: childIn }) }),
    );
    const answers = asked
        .filter(({ ok }) => ok)
        .sort(
            (a, b) =>
                Number(b.mode !== "flow") - Number(a.mode !== "flow") ||
                Number(b.confident) - Number(a.confident) ||
                b.score - a.score,
        );
    if (!answers.length)
        return { ok: false, mode: "empty", query, symbols: [], score: 0, confident: false, otherRepos: [], text: "" };
    const [best, ...others] = answers,
        otherRepos = others.filter(({ confident }) => confident).map(({ repo }) => repo);
    const elsewhere = otherRepos.length
        ? `\nAlso matches in: ${otherRepos.join(", ")}. Look there with --in <repo>.\n`
        : "";
    return { ...best, otherRepos, text: `${best.repo ? `## ${best.repo}/\n` : ""}${best.text}${elsewhere}` };
}

export function federateExplore(root, override, query, opts = {}) {
    const { repos, missing } = listWorkspaceRepos(root, override),
        coverage = coverageNote({ loaded: repos, missing }),
        note = coverage ? `\n${coverage}\n` : "";
    const answer = exploreRepos(repos, query, opts);
    if (answer.ok) return { workspace: true, ...answer, text: answer.text + note };
    const text = repos.length
        ? `Nothing in ${repos.length} workspace repos matches the question.\n`
        : "No built graphs in this workspace. Run `plexer build` first.\n";
    return { ...answer, text: text + note };
}

export function federateGrepRepos(repos, missing, pattern, opts = {}) {
    const groups = [],
        files = [],
        truncated = { files: 0, hits: 0 };
    let filesSearched = 0,
        totalHits = 0;
    forEachScopedRepo(repos, missing, opts.in, ({ label, dir, graph }, cs) => {
        const r = grepGraph(graph, dir, pattern, { ...opts, in: cs.childIn });
        filesSearched += r.filesSearched;
        totalHits += r.totalHits;
        truncated.files += r.truncated.files;
        truncated.hits += r.truncated.hits;
        for (const g of r.groups)
            groups.push({
                ...g,
                path: `${label}/${g.path}`,
                symbol: g.symbol ? { ...g.symbol, path: `${label}/${g.symbol.path}` } : null,
            });
        for (const f of r.files ?? []) files.push({ ...f, path: `${label}/${f.path}` });
    });
    groups.sort((a, b) => b.inDegree - a.inDegree || compareUtf16(a.path, b.path));
    files.sort((a, b) => b.inDegree - a.inDegree || b.hits - a.hits || compareUtf16(a.path, b.path));
    return {
        result: { pattern, filesSearched, totalHits, groups, files, truncated },
        coverage: coverageNote({ loaded: repos, missing }),
    };
}

export function federateGrep(root, override, pattern, opts = {}) {
    const { repos, missing } = wgToRepos(root, loadWorkspaceGraphs(root, override));
    return federateGrepRepos(repos, missing, pattern, opts);
}

export function federateMapRepos(repos, missing, opts = {}, childCtxDir = undefined) {
    const perChild =
        opts.maxDirs !== undefined && repos.length > 0
            ? Math.max(1, Math.floor(opts.maxDirs / repos.length))
            : undefined;
    const outRepos = [];
    const sections = repos.map(({ label, dir, graph }) => {
        const gitHistory =
            opts.churn && !opts.gitHistory && typeof opts.analyzeGitHistory === "function"
                ? opts.analyzeGitHistory(
                      dir,
                      contextDirFor(dir, childCtxDir),
                      opts.since ? { since: opts.since } : undefined,
                  )
                : opts.gitHistory;
        const map = buildRepoMap(graph, {
            ...opts,
            root: dir,
            ...(perChild !== undefined ? { maxDirs: perChild } : {}),
            ...(gitHistory ? { gitHistory } : {}),
        });
        outRepos.push({ repo: label, ...map });
        return `## ${label}/\n${formatRepoMap(map).trimEnd()}`;
    });
    const cov = coverageNote({ loaded: repos, missing });
    if (opts.json) return { repos: outRepos, missing, ...(cov ? { note: cov } : {}) };
    return (
        [`workspace map — ${plural(repos.length, "repo")}`, "", sections.join("\n\n"), ...(cov ? ["", cov] : [])].join(
            "\n",
        ) + "\n"
    );
}

export function federateMap(root, override, opts = {}) {
    const { repos, missing } = wgToRepos(root, loadWorkspaceGraphs(root, override, opts.childCtxDir));
    return federateMapRepos(repos, missing, opts, opts.childCtxDir);
}

export async function federateCheckRepos(repoList, missing, opts = {}, childCtxDir = undefined) {
    const { checkGraph } = await import("../graph/check.js");
    const lines = [`workspace check — ${plural(repoList.length + missing.length, "repo")}`, ""];
    let ok = missing.length === 0;
    const repos = {},
        extraMissing = [...missing];
    for (const { label, dir } of repoList) {
        const outDir = contextDirFor(dir, childCtxDir);
        if (!sqliteHasGraph(outDir) && !existsSync(wiringPath(outDir))) {
            ok = false;
            extraMissing.push(label);
            repos[label] = null;
            lines.push(`${label}/: not built (run plexer build)`);
            continue;
        }
        const g = await checkGraph(dir, { extensions: opts.extensions, strict: opts.strict, contextDir: childCtxDir });
        repos[label] = g;
        if (g.ok) lines.push(`${label}/: OK`);
        else {
            ok = false;
            lines.push(
                `${label}/: STALE (${["added", "removed", "changed", "stale"]
                    .filter((k) => g[k].length)
                    .map((k) => `${g[k].length} ${k}`)
                    .join(", ")})`,
            );
        }
    }
    for (const label of missing) {
        repos[label] = null;
        lines.push(`${label}/: not built (run plexer build)`);
    }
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
    const norm = String(file ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
    const mm = matchRepoLabelPrefix(norm, missing);
    if (mm?.rest)
        return {
            file,
            entries: [],
            note: `workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/`,
        };
    const dm = matchRepoLabelPrefix(
        norm,
        repos.map((r) => r.label),
    );
    const dr = dm?.rest ? repos.find((r) => r.label === dm.label) : null;
    if (dr) {
        const r = skeleton(dr.dir, dm.rest, { ...opts, contextDir });
        return Array.isArray(r.files)
            ? {
                  files: r.files.map((f) => `${dr.label}/${f}`),
                  entries: r.entries.map((e) => ({ ...e, file: `${dr.label}/${e.file}` })),
              }
            : {
                  ...r,
                  file: r.entries.length > 0 ? `${dr.label}/${r.file}` : file,
                  entries: r.entries.map((e) => (e.file ? { ...e, file: `${dr.label}/${e.file}` } : e)),
              };
    }
    const matches = [],
        ambig = [];
    for (const { label, dir } of repos) {
        const r = skeleton(dir, norm, { ...opts, contextDir });
        if (Array.isArray(r.files))
            for (const f of r.files)
                matches.push({ label, r: { file: f, entries: r.entries.filter((e) => e.file === f) } });
        else if (r.entries.length > 0) matches.push({ label, r });
        else if (Array.isArray(r.ambiguousMatches) && r.ambiguousMatches.length > 0)
            ambig.push(...r.ambiguousMatches.map((s) => `${label}/${s}`));
        else if (r.note?.startsWith("ambiguous — matches:"))
            ambig.push(
                ...r.note
                    .slice("ambiguous — matches:".length)
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean)
                    .map((s) => `${label}/${s}`),
            );
    }
    if (matches.length === 1 && ambig.length === 0) {
        const { label, r } = matches[0];
        return {
            ...r,
            file: `${label}/${r.file}`,
            entries: r.entries.map((e) => (e.file ? { ...e, file: `${label}/${e.file}` } : e)),
        };
    }
    if (matches.length === 0 && ambig.length === 0)
        return { file, entries: [], note: "no definitions indexed for this file" };
    const allPaths = [...matches.map(({ label, r }) => `${label}/${r.file}`), ...ambig].sort(compareUtf16);
    return {
        file,
        entries: [],
        note: `ambiguous — matches: ${allPaths.join(", ")}`,
        error: `ambiguous path "${file}" — matches: ${allPaths.join(", ")}`,
    };
}

export function federateSkeleton(root, override, file, opts = {}) {
    const { repos, missing } = listWorkspaceRepos(root, override, opts.childCtxDir);
    return federateSkeletonRepos(repos, missing, file, opts, opts.childCtxDir);
}

export function federateReadRepos(repos, missing, spanSpecs, opts = {}, contextDir = undefined) {
    const specs = (Array.isArray(spanSpecs) ? spanSpecs : [spanSpecs])
        .flatMap((s) => String(s).split(","))
        .map((s) => s.trim())
        .filter(Boolean);
    if (repos.length === 0)
        return { blocks: specs.map((spec) => ({ spec, error: "no wiring graph — run `plexer build` first" })) };
    const loadedLabels = repos.map((r) => r.label);
    const rawBlocks = specs.flatMap((rawSpec) => {
        const norm = rawSpec.replace(/\\/g, "/").replace(/^\/+/, "");
        const mm = matchRepoLabelPrefix(norm, missing);
        if (mm?.rest)
            return [
                {
                    spec: rawSpec,
                    error: `workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/`,
                },
            ];
        const dm = matchRepoLabelPrefix(norm, loadedLabels);
        const dr = dm?.rest ? repos.find((r) => r.label === dm.label) : null;
        if (dr) {
            return readSpans(dr.dir, [dm.rest], { ...opts, snapshotKeyPrefix: `${dr.label}/`, contextDir }).blocks.map(
                (b) => (b.error ? { ...b, spec: rawSpec } : { ...b, spec: rawSpec, file: `${dr.label}/${b.file}` }),
            );
        }
        const probeOpts = opts.readSnapshots
            ? { ...opts, readSnapshots: undefined, contextDir }
            : { ...opts, contextDir };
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
        if (hits.length > 1)
            return [
                {
                    spec: rawSpec,
                    error: `ambiguous span "${rawSpec}" — matches: ${hits
                        .map(({ label, b }) => `${label}/${b.file}`)
                        .sort()
                        .join(", ")}`,
                },
            ];
        return [{ spec: rawSpec, error: `cannot read "${rawSpec}" in any workspace repo` }];
    });
    const pooled = rawBlocks.length > 1 ? poolReadBlocksToBudget(rawBlocks, opts) : rawBlocks;
    if (opts.readSnapshots && pooled !== rawBlocks) {
        for (let i = 0; i < pooled.length; i++) {
            const orig = rawBlocks[i],
                fin = pooled[i];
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

/** `findCallers` in every repository. `blocks` has the text of each repository, `matches` the data. */
export function federateCallers(root, override, symbol, opts = {}) {
    const { repos, missing } = wgToRepos(root, loadWorkspaceGraphs(root, override));
    const depth = parseWalkDepth(opts.depth, 1),
        direction = opts.direction ?? "in",
        blocks = [],
        matches = [],
        coverage = coverageNote({ loaded: repos, missing });
    if (Number.isNaN(depth)) throw new Error(`Invalid depth "${opts.depth}"`);
    const queries = (Array.isArray(symbol) ? symbol : [symbol]).flatMap((query) =>
        String(query)
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean),
    );
    forEachScopedRepo(repos, missing, opts.in, ({ label: repo, dir, graph }, { childIn }) => {
        const read = fileReader(dir),
            prefix = `${repo}/`;
        const entries = findCallers(graph, read, queries, {
            ...opts,
            direction,
            depth,
            in: childIn,
            contextDir: contextDirFor(dir),
        }).filter((entry) => entry.symbol);
        if (!entries.length) return;
        const seenSpans = Object.fromEntries(
            Object.entries(opts.seenSpans ?? {})
                .filter(([file]) => file.startsWith(prefix))
                .map(([file, spans]) => [file.slice(prefix.length), spans]),
        );
        blocks.push({ repo, text: formatCallers(entries, read, { ...opts, direction, seenSpans }) });
        matches.push(...entries.map((entry) => ({ repo, ...callersJson(entry, prefix) })));
    });
    const text = blocks.length
        ? blocks.map((block) => `## ${block.repo}/\n${block.text}`).join("\n")
        : `no symbol "${queries.join(", ")}" in the ${repos.length} repositories of this workspace`;
    return {
        text: coverage ? `${text}\n${coverage}${blocks.length ? "\n" : ""}` : text,
        found: blocks.length > 0,
        matches,
        blocks,
        coverage,
    };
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
