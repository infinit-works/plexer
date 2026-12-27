/**
 * `explore`, `grep`, `map` and `status` CLI command handlers (`src/cli/commands/search.js`).
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { contextDirFor } from "../../context/node-file.js";
import { hasPlexerIndex } from "../../graph/root.js";
import { normalizePathPrefix, pathUnderPrefix, toPosixPath } from "../../util/paths.js";
import {
    cachedNearestPlexerRoot,
    loadSessionStoreHelpers,
    parseNonNegIntOption,
    rememberShownSource,
} from "./context.js";

export async function executeExploreAction(ctx, queryArgs, opts) {
    const dir = ctx.queryRoot("."),
        root = resolve(ctx.cwd, dir),
        contextDir = ctx.getGlobalDir();
    const query = (Array.isArray(queryArgs) ? queryArgs : [queryArgs]).filter(Boolean).join(" ");
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const [{ DEFAULT_EXPLORE_BUDGET_BYTES, explore }, { readWorkspaceMeta }] = await Promise.all([
        import("../../graph/explore.js"),
        import("../../context/workspace-path.js"),
    ]);
    const budget =
        parseNonNegIntOption(opts.budget ?? opts.maxBytes, "--budget", ctx, 1000) ?? DEFAULT_EXPLORE_BUDGET_BYTES;
    const asked = { budgetBytes: Math.min(budget, ctx.io.batchMaxBytes ?? budget), in: opts.in };
    let answer;
    try {
        answer = readWorkspaceMeta(root, contextDir)
            ? (await import("../../workspace/workspace.js")).federateExplore(root, contextDir, query, asked)
            : explore(root, query, { ...asked, contextDir });
    } catch (err) {
        ctx.errLine(`✗ ${err instanceof Error ? err.message : String(err)}`);
        ctx.exit(1);
        return;
    }
    if (opts.json) ctx.outLine(JSON.stringify(answer, null, 2));
    else {
        ctx.writeOut(answer.text);
        await rememberShownSource(ctx, root, answer.text, answer.repo ? `${answer.repo}/` : "");
    }
    if (!answer.ok) ctx.exit(1);
}

function resolveGrepArgsAndDir(ctx, patternsArg) {
    const globalDir = ctx.getGlobalDir();
    let cwdRoot = null;
    try {
        const nearest = cachedNearestPlexerRoot(ctx.cwd, globalDir);
        if (nearest?.root && (hasPlexerIndex(nearest.root) || existsSync(contextDirFor(nearest.root, globalDir))))
            cwdRoot = nearest.root;
    } catch {
        cwdRoot = null;
    }
    if (cwdRoot && Array.isArray(patternsArg) && patternsArg.length >= 2) {
        try {
            const absTail = resolve(ctx.cwd, patternsArg[patternsArg.length - 1]);
            const relToCwd = relative(cwdRoot, absTail).replace(/\\/g, "/");
            if (
                relToCwd &&
                relToCwd !== ".." &&
                !relToCwd.startsWith("../") &&
                !relToCwd.startsWith("..\\") &&
                !isAbsolute(relToCwd) &&
                !existsSync(join(absTail, "plexer")) &&
                !existsSync(join(absTail, ".git"))
            ) {
                return { rawList: [...patternsArg], dirArg: undefined };
            }
        } catch {
            /* fall back */
        }
    }
    return ctx.splitTrailingDir(patternsArg);
}

const MISSING_PATH_EXT_RE =
    /\.(?:[cm]?[jt]sx?|luau?|pyi?|rs|go|rb|php|java|kt|swift|c|cc|cpp|h|hpp|cs|sh|bash|zsh|css|scss|less|html?|svelte|vue|astro|md|mdx|jsonc?|ya?ml|toml|sql|xml|svg)$/i;

function isLikelyPathScopeToken(tok) {
    if (!tok || tok.startsWith("-") || /[*?^${}()|[\]\\]/.test(tok)) return false;
    return tok.includes("/") || tok.includes("\\") || MISSING_PATH_EXT_RE.test(tok);
}

function peelTrailingGrepScopes(patterns, absDir, cwd, skipPeelScopes) {
    const peeled = [];
    const absCwd = resolve(cwd || absDir);
    while (!skipPeelScopes && patterns.length >= 2) {
        const tail = patterns[patterns.length - 1];
        if (/[*?^${}()|[\]\\]/.test(tail)) break;
        const cwdTail = resolve(absCwd, tail);
        const dirTail = resolve(absDir, tail);
        const absTail = existsSync(cwdTail) ? cwdTail : dirTail;
        const rel = relative(absDir, absTail).replace(/\\/g, "/");
        if (
            !rel ||
            rel === ".." ||
            rel.startsWith("../") ||
            rel.startsWith("..\\") ||
            rel.startsWith("/") ||
            !existsSync(absTail)
        )
            break;
        let isDir = false;
        try {
            isDir = statSync(absTail).isDirectory();
        } catch {
            isDir = false;
        }
        if (!isDir && !/[\\/]/.test(tail) && !/\.[a-z0-9]{1,8}$/i.test(tail)) break;
        patterns.pop();
        peeled.unshift(rel);
    }
    return peeled;
}

async function failOnMissingTrailingPathScope(patterns, dir, globalDir, ctx) {
    if (ctx.io.skipPeelScopes || patterns.length < 2) return false;
    const tail = patterns[patterns.length - 1];
    if (!isLikelyPathScopeToken(tail)) return false;
    const absDir = resolve(dir),
        absCwd = resolve(ctx.cwd || absDir);
    if (existsSync(resolve(absCwd, tail)) || existsSync(resolve(absDir, tail))) return false;
    const normTail = toPosixPath(tail).replace(/^\.\//, "").replace(/\/+$/, "");
    let suggestions = [];
    try {
        const [{ loadGraphCached }, { suggestClosestFiles }] = await Promise.all([
            import("../../context/graph-store.js"),
            import("../../ask/text-helpers.js"),
        ]);
        const graph = loadGraphCached(contextDirFor(absDir, globalDir));
        const paths = graph?._nodesByPath
            ? [...graph._nodesByPath.keys()]
            : [...new Set((graph?.nodes ?? []).map((n) => n.path).filter(Boolean))];
        if (paths.some((p) => p === normTail || p.startsWith(`${normTail}/`))) return false;
        suggestions = suggestClosestFiles(normTail, paths, 3);
    } catch {
        /* non-fatal */
    }
    const hint = suggestions.length ? ` — did you mean: ${suggestions.join(", ")}?` : "";
    ctx.errLine(`✗ path not found for grep scope "${tail}"${hint}`);
    ctx.exit(1);
    return true;
}

export async function executeGrepAction(ctx, patternsArg, opts) {
    const rawInput = Array.isArray(patternsArg) ? patternsArg : [];
    const regexpFlags = (Array.isArray(opts.regexp) ? opts.regexp : opts.regexp ? [opts.regexp] : [])
        .map(String)
        .filter(Boolean);
    const { rawList, dirArg } = ctx.io.skipPeelScopes
        ? { rawList: rawInput, dirArg: undefined }
        : regexpFlags.length > 0 && rawInput.length === 0
          ? { rawList: [...regexpFlags], dirArg: undefined }
          : resolveGrepArgsAndDir(ctx, regexpFlags.length > 0 ? [...regexpFlags, ...rawInput] : rawInput);
    const patterns = (regexpFlags.length > 0 && ctx.io.skipPeelScopes ? [...regexpFlags, ...rawList] : rawList)
        .map(String)
        .filter(Boolean);
    if (patterns.length === 0) {
        ctx.errLine("✗ grep: missing search pattern");
        ctx.exit(1);
        return;
    }
    const dir = ctx.queryRoot(dirArg),
        globalDir = ctx.getGlobalDir();
    const parseScopeList = (val) =>
        (Array.isArray(val) ? val : val ? [String(val)] : []).map((s) => String(s).trim()).filter(Boolean);
    const optScopes = [...parseScopeList(opts.in), ...parseScopeList(opts.path)];
    const peeledScopes = peelTrailingGrepScopes(patterns, resolve(dir), ctx.cwd, Boolean(ctx.io.skipPeelScopes));
    if (await failOnMissingTrailingPathScope(patterns, dir, globalDir, ctx)) return;
    const combinedScopes = [...new Set([...optScopes, ...peeledScopes])];
    const inScope =
        combinedScopes.length === 0 ? undefined : combinedScopes.length === 1 ? combinedScopes[0] : combinedScopes;
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: combinedScopes });

    const parsedContext = parseNonNegIntOption(opts.context, "--context", ctx);
    const beforeContext = parseNonNegIntOption(opts.beforeContext, "--before-context", ctx);
    const afterContext = parseNonNegIntOption(opts.afterContext, "--after-context", ctx);
    const explicitContext =
        parsedContext !== undefined || beforeContext !== undefined || afterContext !== undefined || Boolean(opts.full);
    const contextLines =
        parsedContext !== undefined ? parsedContext : opts.source === false ? 0 : opts.full ? 4 : undefined;
    const sourceEnabled =
        !opts.filesWithMatches &&
        !opts.count &&
        opts.source !== false &&
        (contextLines === undefined || contextLines > 0 || (beforeContext ?? 0) > 0 || (afterContext ?? 0) > 0);
    const commonOpts = {
        ignoreCase: opts.ignoreCase,
        fixed: opts.fixed,
        context: contextLines,
        source: sourceEnabled,
        explicitContext,
        in: inScope,
        json: opts.json,
        beforeContext,
        afterContext,
        wordRegexp: Boolean(opts.wordRegexp),
        ext: opts.ext,
        maxCount: parseNonNegIntOption(opts.maxCount, "--max-count", ctx, 1),
        filesWithMatches: Boolean(opts.filesWithMatches),
        countOnly: Boolean(opts.count),
        maxLines: parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1),
        maxBytes: parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128),
    };
    const sessionId = ctx.getSessionId();
    const seenSpans =
        !explicitContext && sessionId && !opts.json
            ? ((await loadSessionStoreHelpers(dir)).readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache })
                  ?.seenSpans ?? null)
            : null;

    if ((await import("../../context/workspace-path.js")).readWorkspaceMeta(dir, globalDir)) {
        const { runWorkspaceGrep } = await import("../../workspace/workspace-cli.js");
        if (opts.json && patterns.length > 1) {
            const { federateGrep } = await import("../../workspace/workspace.js");
            const out = [];
            try {
                for (const pat of patterns) {
                    out.push(
                        federateGrep(dir, globalDir, pat, {
                            ignoreCase: commonOpts.ignoreCase,
                            fixed: commonOpts.fixed,
                            wordRegexp: commonOpts.wordRegexp,
                            context: commonOpts.context,
                            beforeContext: commonOpts.beforeContext,
                            afterContext: commonOpts.afterContext,
                            ext: commonOpts.ext,
                            maxCount: commonOpts.maxCount,
                            filesWithMatches: commonOpts.filesWithMatches,
                            countOnly: commonOpts.countOnly,
                            source: commonOpts.source,
                            in: commonOpts.in,
                        }).result,
                    );
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                ctx.outLine(JSON.stringify({ error: msg }, null, 2));
                ctx.exit(1);
                return;
            }
            ctx.outLine(JSON.stringify(out, null, 2));
            return;
        }
        await ctx.runExternal(() => {
            for (const pat of patterns) runWorkspaceGrep(dir, globalDir, pat, { ...commonOpts, seenSpans });
        });
        return;
    }
    const { runGrepCommand } = await import("../../search/grep-cli.js");
    try {
        await ctx.runExternal(() =>
            runGrepCommand(patterns.length === 1 ? patterns[0] : patterns, dir, {
                ...commonOpts,
                globalDir,
                sessionId,
                seenSpans,
                skipIgnoredScan: Boolean(ctx.io?.skipIgnoredScan),
            }),
        );
    } catch (err) {
        if (err && typeof err === "object" && Number.isInteger(err.exitCode)) {
            if (opts.json) ctx.outLine(JSON.stringify(err.cliJson ?? { error: err.message }, null, 2));
            else if (err.message) ctx.errLine(err.message);
            ctx.exit(err.exitCode);
            return;
        }
        throw err;
    }
}

function computeDepthGroupedEntries(nodes, inDegree, depth, maxDirs, languageLabelOf) {
    const fileNodes = nodes.filter((n) => n.kind === "file");
    const filePathSet = new Set(fileNodes.map((f) => f.path));
    const groups = new Map();
    for (const n of nodes) {
        if (
            !n?.path ||
            (n.kind !== "file" && ["manifest", "workflow", "web", "asset", "config", "other", "doc"].includes(n.kind))
        )
            continue;
        const segs = n.path.split("/");
        const key = segs.slice(0, Math.min(depth, segs.length)).join("/");
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { files: [], symbols: [] }));
        (n.kind === "file" ? g.files : g.symbols).push(n);
    }
    const entries = [...groups.entries()]
        .map(([key, g]) => {
            const hubs = g.symbols
                .map((s) => ({
                    name: s.name,
                    kind: s.kind,
                    path: s.path,
                    span: s.span,
                    inDegree: inDegree.get(s.id) ?? 0,
                }))
                .filter((h) => h.inDegree > 0)
                .sort((a, b) => b.inDegree - a.inDegree || a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
                .slice(0, 3);
            const langs = [...new Set(g.files.map((f) => languageLabelOf(f.path)).filter(Boolean))].sort();
            return {
                path: key,
                files: g.files.length,
                symbols: g.symbols.length,
                languages: langs,
                hubs,
                isFile: filePathSet.has(key),
            };
        })
        .sort((a, b) => b.symbols - a.symbols || a.path.localeCompare(b.path));
    const cap = maxDirs ?? 16;
    return { dirs: entries.slice(0, cap), dropped: Math.max(0, entries.length - cap) };
}

export async function executeMapAction(ctx, pathOrDir, opts) {
    const dir = ctx.queryRoot(pathOrDir),
        root = resolve(ctx.cwd, dir),
        globalDir = ctx.getGlobalDir();
    const maxDirsW = parseNonNegIntOption(opts.maxDirs ?? opts.limit ?? opts.maxLines, "--max-dirs", ctx, 1);
    const depthW = parseNonNegIntOption(opts.depth, "--depth", ctx, 1);
    const scopes = [];
    for (const item of opts.in ? (Array.isArray(opts.in) ? opts.in : String(opts.in).split(",")) : []) {
        const norm = normalizePathPrefix(item);
        if (norm) scopes.push(norm);
    }
    if (pathOrDir !== undefined) {
        const absTarget = resolve(ctx.cwd, pathOrDir);
        const rel = toPosixPath(relative(root, absTarget)).replace(/^\.\//, "").replace(/\/$/, "");
        if (
            rel &&
            rel !== "." &&
            rel !== ".." &&
            !rel.startsWith("../") &&
            !rel.startsWith("..\\") &&
            !hasPlexerIndex(absTarget) &&
            !scopes.includes(rel)
        )
            scopes.push(rel);
    }
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: scopes });

    if ((await import("../../context/workspace-path.js")).readWorkspaceMeta(root, globalDir)) {
        const [{ runWorkspaceMap }, histMod] = await Promise.all([
            import("../../workspace/workspace-cli.js"),
            opts.churn || opts.since ? import("../../storage/git-history.js") : Promise.resolve({}),
        ]);
        return ctx.runExternal(() =>
            runWorkspaceMap(root, globalDir, {
                maxDirs: maxDirsW,
                ...(depthW !== undefined ? { depth: depthW } : {}),
                json: Boolean(opts.json),
                churn: Boolean(opts.churn || opts.since),
                since: opts.since,
                analyzeGitHistory: histMod.analyzeGitHistory,
            }),
        );
    }
    const [{ buildRepoMap, formatRepoMap }, { loadGraphCached }, { computeInDegree }, { languageLabelOf }] =
        await Promise.all([
            import("../../graph/map.js"),
            import("../../context/graph-store.js"),
            import("../../context/symbol-query.js"),
            import("../../util/languages.js"),
        ]);
    const contextDir = contextDirFor(root, globalDir);
    const gitHistory =
        opts.churn || opts.since
            ? (await import("../../storage/git-history.js")).analyzeGitHistory(
                  root,
                  contextDir,
                  opts.since ? { since: opts.since } : {},
              )
            : null;
    const graph = loadGraphCached(contextDir);
    if (!graph) {
        ctx.errLine(`✗ no graph found at ${contextDir} — run \`plexer build\` first`);
        ctx.exit(1);
        return;
    }
    let mapGraph = graph;
    if (scopes.length > 0) {
        const scopedNodes = (graph.nodes ?? []).filter(
            (n) => n?.path && scopes.some((p) => pathUnderPrefix(n.path, p)),
        );
        if (scopedNodes.length === 0) {
            ctx.errLine(`✗ no indexed nodes under "${scopes.join(", ")}"`);
            ctx.exit(1);
            return;
        }
        mapGraph = {
            ...graph,
            nodes: scopedNodes,
            _inDegree: computeInDegree(graph),
            _inDegreeEdgeLen: graph.edges?.length ?? 0,
        };
    }
    const map = buildRepoMap(mapGraph, {
        root,
        maxDirs: maxDirsW,
        ...(opts.clusters ? { includeClusters: true } : {}),
        ...(gitHistory ? { gitHistory } : {}),
    });
    if (depthW !== undefined) {
        const inDeg = mapGraph._inDegree ?? computeInDegree(graph);
        const grouped = computeDepthGroupedEntries(mapGraph.nodes ?? [], inDeg, depthW, maxDirsW, languageLabelOf);
        map.dirs = grouped.dirs;
        map.dropped = grouped.dropped;
        map.scopes = undefined;
        map.depth = depthW;
    }
    if (scopes.length > 0) map.scope = scopes.length === 1 ? scopes[0] : scopes;
    if (opts.json) ctx.outLine(JSON.stringify(map, null, 2));
    else ctx.writeOut(formatRepoMap(map));
}

async function probeDaemonStatus(daemonFlag) {
    if (process.env.PLEXER_NO_DAEMON === "1" || daemonFlag === false)
        return { state: "disabled", socket: null, version: null, sessions: 0 };
    try {
        const { resolveDaemonSocketPath, sendDaemonRpc } = await import("../../util/socket-path.js");
        const sockPath = resolveDaemonSocketPath();
        if (!(process.platform === "win32" || sockPath.startsWith("\\\\.\\pipe\\")) && !existsSync(sockPath)) {
            return { state: "stopped", socket: sockPath, version: null, sessions: 0 };
        }
        const ping = await sendDaemonRpc(
            sockPath,
            { id: 1, type: "ping" },
            { connectTimeoutMs: 60, rpcTimeoutMs: 150 },
        ).catch(() => null);
        return ping?.ok
            ? {
                  state: "running",
                  socket: sockPath,
                  version: ping.version ?? null,
                  sessions: Number(ping.sessions ?? 0),
              }
            : { state: "unreachable", socket: sockPath, version: null, sessions: 0 };
    } catch {
        return { state: "unknown", socket: null, version: null, sessions: 0 };
    }
}

export async function executeStatusAction(ctx, dirArg, opts) {
    const dir = ctx.queryRoot(dirArg);
    const root = resolve(ctx.cwd, dir),
        contextDir = contextDirFor(root, ctx.getGlobalDir());
    const limit = parseNonNegIntOption(opts.limit, "--limit", ctx, 1) ?? 20;
    if (opts.refresh !== false && ctx.explicitOpts?.has("refresh")) {
        await ctx.refreshBefore(dir, opts, { bounded: false });
    }
    const [{ detectGitWorktree }, { getRepoCounts, listFrictionEvents, sqliteHasGraph }, daemon] = await Promise.all([
        import("../../storage/worktree.js"),
        import("../../storage/sqlite-store.js"),
        probeDaemonStatus(ctx.globalOpts?.daemon),
    ]);
    const indexed = sqliteHasGraph(contextDir),
        counts = getRepoCounts(contextDir),
        worktree = detectGitWorktree(root);
    const friction =
        opts.friction || opts.json
            ? listFrictionEvents(contextDir, { limit, ...(opts.kind ? { kind: opts.kind } : {}) })
            : undefined;
    const payload = {
        repoRoot: root,
        contextDir,
        indexed,
        worktree,
        daemon,
        graphVersion: counts.graphVersion,
        counts,
        ...(friction !== undefined ? { friction } : {}),
    };
    if (opts.json) return ctx.outLine(JSON.stringify(payload, null, 2));
    const lines = [
        `repo: ${payload.repoRoot}`,
        worktree?.isWorktree
            ? `worktree: ${worktree.worktreeName || "(linked)"} (parent: ${worktree.parentRoot})`
            : "worktree: main checkout",
        `context: ${contextDir}${indexed ? "" : " (not built)"}`,
        `daemon: ${daemon.state}${daemon.version ? ` v${daemon.version}` : ""}${daemon.state === "running" ? ` (${daemon.sessions} active session(s))` : ""}`,
        `graph: v${counts.graphVersion} · ${counts.files} files (${counts.codeFiles} code, ${counts.artifactFiles} artifact) · ${counts.symbols} symbols · ${counts.edges} edges`,
    ];
    if (Array.isArray(friction)) {
        lines.push("", `friction events (${friction.length}):`);
        if (friction.length === 0) lines.push("  (none recorded)");
        else
            for (const ev of friction) {
                lines.push(
                    `  [${new Date(ev.createdAt).toISOString()}] ${ev.kind}${ev.durationMs !== null ? ` ${ev.durationMs}ms` : ""}${ev.command ? ` \`${ev.command}\`` : ""}${ev.detail ? ` — ${ev.detail}` : ""}`,
                );
            }
    }
    ctx.writeOut(`${lines.join("\n")}\n`);
}
