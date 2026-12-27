import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { tryRealpath, tryStatSync } from "./util/fs.js";
import { parseJsonc } from "./util/jsonc.js";
import { loadGraphCached } from "./context/graph-store.js";
import { contextDirFor, isTestPath } from "./util/paths.js";
import { wiringPath } from "./context/node-file.js";
import { sqliteHasGraph } from "./storage/sqlite-store.js";
import { resolveSymbol } from "./context/symbol-query.js";
import { buildGraph } from "./graph/build.js";
import { checkGraph } from "./graph/check.js";
import {
    exploreRepos,
    federateCheck,
    federateCheckRepos,
    federateExplore,
    federateGrepRepos,
    federateMap,
    federateMapRepos,
    federateRead,
    federateReadRepos,
    federateSkeleton,
    federateSkeletonRepos,
    forEachScopedRepo,
    loadWorkspaceGraphs,
} from "./workspace/workspace.js";
import { readWorkspaceMeta as readWorkspace } from "./context/workspace-path.js";
import { readSpans } from "./ask/read-spans.js";
import { skeleton } from "./ask/skeleton.js";
import { explore } from "./graph/explore.js";
import { grepGraph } from "./search/grep.js";
import { edgeWalk, parseWalkDepth } from "./graph/traverse.js";
import { linkTestsForGraph } from "./context/test-links.js";
import { buildRepoMap } from "./graph/map.js";
import { blastRadius } from "./blast/blast.js";
import { analyzeGitHistory } from "./storage/git-history.js";
import { runHealthCheck, runHealthScan } from "./health/index.js";

const TEST_LINK_CONFIDENCE = { symbol_call: "high", module_import: "medium", stem_companion: "low" };

function parseCodeWorkspaceFile(wsFilePath) {
    let parsed;
    try {
        parsed = parseJsonc(readFileSync(wsFilePath, "utf8"));
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.folders)) return null;
    const baseDir = dirname(wsFilePath);
    const seenDirs = new Set(),
        rawEntries = [],
        baseCounts = new Map();
    for (const folder of parsed.folders) {
        if (typeof folder?.path !== "string" || !folder.path.trim()) continue;
        const absDir = resolve(baseDir, folder.path);
        if (!tryStatSync(absDir)?.isDirectory()) continue;
        const realKey = tryRealpath(absDir);
        if (seenDirs.has(realKey)) continue;
        seenDirs.add(realKey);
        const base =
            (typeof folder.name === "string" ? folder.name.trim().replace(/[\\/]+/g, "-") : "") ||
            basename(absDir) ||
            "repo";
        baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
        rawEntries.push({ dir: absDir, base });
    }
    const seenLabels = new Map();
    return {
        file: wsFilePath,
        repos: rawEntries.map(({ dir, base }) => {
            const label =
                (baseCounts.get(base) ?? 0) > 1 && basename(dirname(dir)) ? `${basename(dirname(dir))}/${base}` : base;
            const n = (seenLabels.get(label) ?? 0) + 1;
            seenLabels.set(label, n);
            return { label: n > 1 ? `${label}-${n}` : label, dir };
        }),
    };
}

export function readCodeWorkspace(dirOrFile) {
    const abs = resolve(dirOrFile);
    const st = tryStatSync(abs);
    if (!st) return null;
    if (st.isFile() && abs.toLowerCase().endsWith(".code-workspace")) return parseCodeWorkspaceFile(abs);
    if (!st.isDirectory()) return null;
    let entries;
    try {
        entries = readdirSync(abs);
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return null;
        throw err;
    }
    const candidates = entries.filter((n) => n.toLowerCase().endsWith(".code-workspace")).sort();
    if (candidates.length === 0) return null;
    return parseCodeWorkspaceFile(
        join(abs, candidates.find((c) => c === `${basename(abs)}.code-workspace`) ?? candidates[0]),
    );
}

function callersInGraph(graph, queries, direction, depth, inPrefix, includeTests, repoLabel) {
    const matches = [],
        seenIds = new Set();
    const filterOpts = inPrefix ? { in: inPrefix } : {};
    for (const q of queries)
        for (const m of resolveSymbol(graph, q, filterOpts)) {
            if (!seenIds.has(m.id)) {
                seenIds.add(m.id);
                matches.push(m);
            }
        }
    if (matches.length === 0) return [];
    const testLinks = includeTests ? linkTestsForGraph(graph) : null;
    const qualify = (p) => (repoLabel && p && !p.startsWith(`${repoLabel}/`) ? `${repoLabel}/${p}` : p);
    return matches.map((m) => {
        const rawHits = edgeWalk(graph, m, direction, depth);
        const entry = {
            ...(repoLabel ? { repo: repoLabel } : {}),
            symbol: repoLabel ? { ...m, path: qualify(m.path) } : m,
            hits: repoLabel
                ? rawHits.map((h) => (h.node ? { ...h, node: { ...h.node, path: qualify(h.node.path) } } : h))
                : rawHits,
        };
        if (testLinks) {
            const rawLinks =
                m.kind === "file" ? testLinks.testsForFile(m.path) : testLinks.testsForSymbol(m.id, m.path, true);
            const seen = new Set();
            const tests = rawLinks.map((t) => {
                seen.add(t.testFile);
                return { path: qualify(t.testFile), confidence: TEST_LINK_CONFIDENCE[t.kind] ?? "low", reason: t.kind };
            });
            if (direction === "in") {
                for (const h of rawHits) {
                    const p = h.node?.path;
                    if (p && isTestPath(p) && !seen.has(p)) {
                        seen.add(p);
                        tests.push({
                            path: qualify(p),
                            confidence: h.depth === 1 ? "high" : "medium",
                            reason: h.depth === 1 ? "symbol_call" : "transitive_call",
                        });
                    }
                }
            }
            entry.tests = tests;
        }
        return entry;
    });
}

function requireSingleGraph(dir, cfgContextDir) {
    const root = resolve(dir),
        contextDir = contextDirFor(root, cfgContextDir);
    const graph = loadGraphCached(contextDir);
    if (!graph) throw new Error(`no graph found at ${contextDir} — run \`plexer build\` first`);
    return { root, contextDir, graph };
}

function resolvePlexerTarget(dir, cfgContextDir) {
    const abs = resolve(dir);
    const st = existsSync(abs) ? statSync(abs, { throwIfNoEntry: false }) : null;
    if (st?.isFile() && abs.toLowerCase().endsWith(".code-workspace")) {
        const cw = parseCodeWorkspaceFile(abs);
        if (!cw) throw new Error(`invalid .code-workspace file: ${abs}`);
        return { kind: "code-workspace", ...cw };
    }
    if (readWorkspace(abs, cfgContextDir)) return { kind: "workspace", root: abs };
    const ctxDir = contextDirFor(abs, cfgContextDir);
    if (!sqliteHasGraph(ctxDir) && !existsSync(wiringPath(ctxDir)) && st?.isDirectory()) {
        const cw = readCodeWorkspace(abs);
        if (cw) return { kind: "code-workspace", ...cw };
    }
    return { kind: "single", root: abs };
}

const childCtx = (cfg) => (cfg && isAbsolute(cfg) ? undefined : cfg);

function loadReposForTarget(target, cfgContextDir, requireBuilt = false) {
    if (target.kind === "workspace") {
        const wg = loadWorkspaceGraphs(target.root, cfgContextDir);
        if (requireBuilt && wg.loaded.length === 0)
            throw new Error(`no wiring graph found in workspace ${target.root} — run \`plexer build\` first`);
        return {
            loaded: wg.loaded.map(({ child, graph }) => ({ label: child, dir: join(target.root, child), graph })),
            missing: wg.missing,
        };
    }
    const c = childCtx(cfgContextDir);
    const loaded = [],
        missing = [];
    for (const repo of target.repos) {
        const graph = loadGraphCached(contextDirFor(repo.dir, c));
        if (graph) loaded.push({ label: repo.label, dir: repo.dir, graph });
        else missing.push(repo.label);
    }
    if (requireBuilt && loaded.length === 0)
        throw new Error(`no wiring graph found for workspace ${target.file} — run \`plexer build\` in its folders`);
    return { loaded, missing };
}

/** High-level programmatic facade over a single repository or federated workspace graph. */
export class Plexer {
    cfg;
    /** Creates a Plexer facade with optional context directory configuration. */
    constructor(config = {}) {
        this.cfg = { contextDir: config.contextDir };
    }
    /** Checks graph freshness for a repository or workspace (alias for `checkGraph`). */
    check(dir, opts = {}) {
        return this.checkGraph(dir, opts);
    }
    /** Checks whether the indexed graph matches files and build configuration on disk. */
    checkGraph(dir, opts = {}) {
        const override = opts.contextDir ?? this.cfg.contextDir;
        const t = resolvePlexerTarget(dir, override);
        if (t.kind === "single") return checkGraph(t.root, { ...opts, contextDir: override });
        if (t.kind === "workspace")
            return federateCheck(t.root, override, { ...opts, childCtxDir: childCtx(override) });
        return federateCheckRepos(t.repos, [], opts, childCtx(override));
    }
    /** Builds or incrementally updates the SQLite code graph for a repository. */
    graph(dir, opts = {}) {
        return buildGraph(dir, {
            contextDir: opts.contextDir ?? this.cfg.contextDir,
            extensions: opts.extensions,
            reuse: opts.reuse,
            onlyDirs: opts.onlyDirs,
            cards: opts.cards,
            graphOnly: opts.graphOnly,
            exportWiring: opts.exportWiring,
            includeFixtures: opts.includeFixtures,
            includeDocs: opts.includeDocs,
            lockTimeoutMs: opts.lockTimeoutMs,
        });
    }
    /** Answers how something works, how one symbol reaches another, or what a symbol is. */
    explore(dir, query, opts = {}) {
        const override = opts.contextDir ?? this.cfg.contextDir;
        const t = resolvePlexerTarget(dir, override);
        if (t.kind === "single") return explore(t.root, query, { ...opts, contextDir: override });
        if (t.kind === "workspace") return federateExplore(t.root, override, query, opts);
        return exploreRepos(loadReposForTarget(t, override, false).loaded, query, {
            ...opts,
            contextDir: childCtx(override),
        });
    }
    /** Returns indexed symbol outlines for one or more repository files. */
    skeleton(dir, file, opts = {}) {
        const override = opts.contextDir ?? this.cfg.contextDir;
        const t = resolvePlexerTarget(dir, override);
        const runOne = (f) => {
            if (t.kind === "single") return skeleton(t.root, f, { ...opts, contextDir: override });
            if (t.kind === "workspace") return federateSkeleton(t.root, override, f, opts);
            const { loaded, missing } = loadReposForTarget(t, override, false);
            return federateSkeletonRepos(loaded, missing, f, opts, childCtx(override));
        };
        return Array.isArray(file) ? file.map((f) => runOne(String(f))) : runOne(String(file));
    }
    /** Reads bounded symbol or line-range spans from indexed files. */
    read(dir, spans, opts = {}) {
        const override = opts.contextDir ?? this.cfg.contextDir;
        const t = resolvePlexerTarget(dir, override);
        if (t.kind === "single") return readSpans(t.root, spans, { ...opts, contextDir: override });
        if (t.kind === "workspace") return federateRead(t.root, override, spans, opts);
        const { loaded, missing } = loadReposForTarget(t, override, false);
        return federateReadRepos(loaded, missing, spans, opts, childCtx(override));
    }
    /** Computes git-diff blast radius, impacted symbols, areas, risk score, and what the diff broke. */
    blast(dir, opts = {}) {
        return blastRadius(dir, { ...opts, contextDir: opts.contextDir ?? this.cfg.contextDir });
    }
    /** Searches indexed files with regex or literal patterns grouped by enclosing symbol. */
    grep(dir, pattern, opts = {}) {
        const override = opts.contextDir ?? this.cfg.contextDir;
        const t = resolvePlexerTarget(dir, override);
        const runOne = (p) => {
            if (t.kind === "single") {
                const { root, graph } = requireSingleGraph(t.root, override);
                return grepGraph(graph, root, p, opts);
            }
            const { loaded, missing } = loadReposForTarget(t, override, true);
            return federateGrepRepos(loaded, missing, p, opts).result;
        };
        return Array.isArray(pattern) ? pattern.map((p) => runOne(String(p))) : runOne(String(pattern));
    }
    /** Walks incoming callers or outgoing callees for one or more symbols. */
    callers(dir, symbol, opts = {}) {
        const direction = opts.direction === "out" ? "out" : "in";
        const depth = parseWalkDepth(opts.depth, 1);
        if (Number.isNaN(depth)) throw new RangeError("depth must be a positive integer or 'all'");
        const queries = Array.isArray(symbol) ? symbol.map((s) => String(s).trim()).filter(Boolean) : [symbol];
        if (queries.length === 0) return [];
        const override = opts.contextDir ?? this.cfg.contextDir;
        const t = resolvePlexerTarget(dir, override);
        if (t.kind === "single")
            return callersInGraph(
                requireSingleGraph(t.root, override).graph,
                queries,
                direction,
                depth,
                opts.in,
                opts.includeTests,
                null,
            );
        const { loaded, missing } = loadReposForTarget(t, override, true);
        const out = [];
        forEachScopedRepo(loaded, missing, opts.in, ({ label, graph }, cs) =>
            out.push(...callersInGraph(graph, queries, direction, depth, cs.childIn, opts.includeTests, label)),
        );
        return out;
    }
    /** Builds a directory-clustered repository map with symbol hubs and optional churn hotspots. */
    map(dir, opts = {}) {
        const override = opts.contextDir ?? this.cfg.contextDir;
        const t = resolvePlexerTarget(dir, override);
        if (t.kind === "single") {
            const { root, contextDir, graph } = requireSingleGraph(t.root, override);
            return buildRepoMap(
                graph,
                opts.churn && !opts.gitHistory
                    ? { ...opts, root, gitHistory: analyzeGitHistory(root, contextDir, { since: opts.since }) }
                    : { ...opts, root },
            );
        }
        if (t.kind === "workspace")
            return federateMap(t.root, override, { ...opts, analyzeGitHistory, childCtxDir: childCtx(override) });
        const { loaded, missing } = loadReposForTarget(t, override, true);
        return federateMapRepos(loaded, missing, { ...opts, analyzeGitHistory }, childCtx(override));
    }
    /** Runs a 5-dimension codebase health scan across a repository or path subset. */
    health(dir, opts = {}) {
        return runHealthScan(dir, { ...opts, contextDir: opts.contextDir ?? this.cfg.contextDir });
    }
    /** Runs a fast diff-scoped health gate against changed files. */
    healthCheck(dir, opts = {}) {
        return runHealthCheck(dir, { ...opts, contextDir: opts.contextDir ?? this.cfg.contextDir });
    }
}

export { buildGraph } from "./graph/build.js";
export { listSourceFiles } from "./graph/source-files.js";
export { checkGraph, formatGraphCheckReport } from "./graph/check.js";
export { readWorkspaceMeta as readWorkspace } from "./context/workspace-path.js";
export {
    loadWorkspaceGraphs,
    federateExplore,
    federateSkeleton,
    federateGrep,
    federateCallers,
    federateRead,
    federateMap,
    federateCheck,
} from "./workspace/workspace.js";
export { skeleton, formatSkeleton } from "./ask/skeleton.js";
export { readSpans, formatReadSpans } from "./ask/read-spans.js";
export { explore } from "./graph/explore.js";
export { grepGraph } from "./search/grep.js";
export { formatGrepResult, runGrepCommand } from "./search/grep-cli.js";
export { resolveSymbol } from "./context/symbol-query.js";
export { edgeWalk } from "./graph/traverse.js";
export { buildRepoMap, formatRepoMap } from "./graph/map.js";
export { computeSubsystemCommunities } from "./graph/communities.js";
export { blastRadius, blastRadiusIn } from "./blast/blast.js";
export { fuseLspReferencesForSymbol, mergeLspHitsIntoCallers } from "./lsp/fuse.js";
export { textReport, markdownReport, mermaidDiagram } from "./blast/render.js";
export { startVizServer } from "./viz/serve.js";
export { exportViz } from "./viz/export.js";
export { startMcpServer } from "./mcp/server.js";
export {
    runHealthScan,
    runHealthCheck,
    runHealthTree,
    runHealthFix,
    runHealthNext,
    runHealthReview,
    runHealthTrend,
} from "./health/index.js";
export {
    formatHealthText,
    formatHealthJson,
    formatHealthSarif,
    formatHealthTree,
    formatHealthFix,
    formatHealthReview,
    formatHealthTrend,
    formatHealthNext,
} from "./health/format.js";
export {
    addGraphLearning,
    listGraphLearnings,
    removeGraphLearning,
    queryMatchingLearnings,
    formatLearningHints,
} from "./storage/learnings.js";
