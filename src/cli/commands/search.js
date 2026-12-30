import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { capCliTextOutput, captureExternalStdout } from "../argv.js";
import { getBatchContext } from "../batch.js";
import { contextDirFor, matchGlob, normalizePathPrefix, pathUnderPrefix, toPosixPath } from "../../util/paths.js";
import { hasPlexerIndex } from "../../graph/root.js";
import {
    cachedNearestPlexerRoot,
    loadSessionStoreHelpers,
    parseNonNegIntOption,
    rememberShownSource,
} from "./context.js";
import { plural } from "../../util/spans.js";

export async function executeExploreAction(ctx, queryArgs, opts) {
    const dir = ctx.queryRoot("."),
        root = resolve(ctx.cwd, dir),
        contextDir = ctx.getGlobalDir();
    const query = (Array.isArray(queryArgs) ? queryArgs : [queryArgs]).filter(Boolean).join(" ");
    const explicitBudget = parseNonNegIntOption(opts.budget, "--budget", ctx, 1000);
    const explicitMaxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128);
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    if (
        (opts.budget !== undefined && explicitBudget === undefined) ||
        (opts.maxBytes !== undefined && explicitMaxBytes === undefined) ||
        (opts.maxLines !== undefined && maxLines === undefined)
    )
        return;
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const [{ DEFAULT_EXPLORE_BUDGET_BYTES, explore }, { readWorkspaceMeta }] = await Promise.all([
        import("../../graph/explore.js"),
        import("../../context/workspace-path.js"),
    ]);
    const requestedBudget = explicitBudget ?? explicitMaxBytes ?? DEFAULT_EXPLORE_BUDGET_BYTES;
    const budget = Math.max(1000, requestedBudget);
    const asked = {
        budgetBytes: Math.min(budget, ctx.io.batchMaxBytes ?? budget),
        in: opts.in,
        ...(opts.flow ? { flow: true } : {}),
    };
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
        const rendered =
            explicitMaxBytes !== undefined || maxLines !== undefined
                ? capCliTextOutput(answer.text, { maxLines, maxBytes: explicitMaxBytes })
                : answer.text;
        ctx.writeOut(rendered);
        await rememberShownSource(ctx, root, rendered, answer.repo ? `${answer.repo}/` : "");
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

const listOf = (value) => (Array.isArray(value) ? value : value ? [value] : []);

/** The patterns to search for, and the repository when one is named after them. */
function resolveGrepPatterns(ctx, patternsArg, regexp) {
    const positional = Array.isArray(patternsArg) ? patternsArg : [];
    const flagged = listOf(regexp).map(String).filter(Boolean);
    const all = [...flagged, ...positional];
    const isExact = ctx.io.skipPeelScopes || (flagged.length > 0 && positional.length === 0);
    const { rawList, dirArg } = isExact ? { rawList: all } : resolveGrepArgsAndDir(ctx, all);
    return { patterns: rawList.map(String).filter(Boolean), dirArg };
}

function parseGrepOptions(ctx, opts, scopes) {
    const parsedContext = parseNonNegIntOption(opts.context, "--context", ctx);
    const beforeContext = parseNonNegIntOption(opts.beforeContext, "--before-context", ctx);
    const afterContext = parseNonNegIntOption(opts.afterContext, "--after-context", ctx);
    const context = parsedContext ?? (opts.source === false ? 0 : opts.full ? 4 : undefined);
    return {
        ignoreCase: opts.ignoreCase,
        fixed: opts.fixed,
        context,
        source:
            !opts.filesWithMatches &&
            !opts.count &&
            opts.source !== false &&
            (context === undefined || context > 0 || beforeContext > 0 || afterContext > 0),
        explicitContext:
            parsedContext !== undefined ||
            beforeContext !== undefined ||
            afterContext !== undefined ||
            Boolean(opts.full),
        in: scopes.length > 1 ? scopes : scopes[0],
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
}

const AGY_STANDALONE_GREP_MAX_BYTES = 9600;

async function grepWorkspace(ctx, dir, patterns, grepOpts, globFilter = null, agyPipeCapBytes = undefined) {
    const globalDir = ctx.getGlobalDir();
    if (globFilter?.needsPostFilter) {
        const [{ federateGrep }, { formatGrepResult, zeroHitNote }] = await Promise.all([
            import("../../workspace/workspace.js"),
            import("../../search/grep-cli.js"),
        ]);
        try {
            const rawResults = patterns.map((pattern) => federateGrep(dir, globalDir, pattern, grepOpts).result);
            emitFilteredOrCappedGrepResults(
                ctx,
                rawResults,
                grepOpts,
                globFilter,
                formatGrepResult,
                zeroHitNote,
                agyPipeCapBytes,
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (grepOpts.json) ctx.outLine(JSON.stringify({ error: message }, null, 2));
            else ctx.errLine(message);
            ctx.exit(1);
        }
        return;
    }
    if (!grepOpts.json || patterns.length === 1) {
        const { runWorkspaceGrep } = await import("../../workspace/workspace-cli.js");
        await ctx.runExternal(() => {
            for (const pattern of patterns) runWorkspaceGrep(dir, globalDir, pattern, grepOpts);
        });
        return;
    }
    const { federateGrep } = await import("../../workspace/workspace.js");
    let answer,
        failed = false;
    try {
        answer = patterns.map((pattern) => federateGrep(dir, globalDir, pattern, grepOpts).result);
    } catch (err) {
        answer = { error: err instanceof Error ? err.message : String(err) };
        failed = true;
    }
    ctx.outLine(JSON.stringify(answer, null, 2));
    if (failed) ctx.exit(1);
}

function expandBraceGlob(raw) {
    const s = String(raw ?? "")
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");
    const m = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(s);
    if (!m) return s ? [s] : [];
    return m[2]
        .split(",")
        .map((part) => `${m[1]}${part.trim()}${m[3]}`)
        .filter(Boolean);
}

function compileGrepGlobFilter(rawGlobs) {
    const items = listOf(rawGlobs)
        .map((g) => String(g ?? "").trim())
        .filter(Boolean);
    if (items.length === 0) return null;
    const includes = [],
        excludes = [],
        inferredExts = [];
    let allSimpleExt = true;
    for (const raw of items) {
        const isNeg = raw.startsWith("!");
        const expanded = expandBraceGlob(isNeg ? raw.slice(1) : raw);
        for (const pat of expanded) {
            if (isNeg) {
                excludes.push(pat);
                allSimpleExt = false;
                continue;
            }
            includes.push(pat);
            const extM = /^(?:\*\*\/)?\*(\.[a-z0-9]+)$/i.exec(pat);
            if (extM) inferredExts.push(extM[1].toLowerCase());
            else allSimpleExt = false;
        }
    }
    return {
        includes,
        excludes,
        inferredExts: allSimpleExt && inferredExts.length > 0 ? [...new Set(inferredExts)] : [],
        needsPostFilter: !allSimpleExt || excludes.length > 0,
    };
}

function matchSingleGlobPattern(pat, relPath) {
    const norm = toPosixPath(String(relPath ?? "")).replace(/^\.\//, "");
    if (matchGlob(pat, norm)) return true;
    if (!pat.includes("/")) return matchGlob(`**/${pat}`, norm);
    return false;
}

function matchesGlobFilter(relPath, filter) {
    if (!filter) return true;
    if (filter.includes.length > 0 && !filter.includes.some((p) => matchSingleGlobPattern(p, relPath))) return false;
    if (filter.excludes.some((p) => matchSingleGlobPattern(p, relPath))) return false;
    return true;
}

function filterGrepResultByGlob(res, filter) {
    if (!filter || !res) return res;
    const groups = (res.groups ?? []).filter((g) => matchesGlobFilter(g.path, filter));
    const files = (res.files ?? []).filter((f) => matchesGlobFilter(f.path, filter));
    const totalHits = files.reduce((acc, f) => acc + Number(f.hits ?? 0), 0);
    return { ...res, groups, files, totalHits };
}

async function runSingleRepoGrep(
    ctx,
    { dir, globalDir, sessionId, patterns, grepOpts, globFilter, jsonMode, agyPipeCapBytes },
) {
    const { formatGrepResult, runGrepCommand, zeroHitNote } = await import("../../search/grep-cli.js");
    const target = patterns.length === 1 ? patterns[0] : patterns;
    const baseOpts = { ...grepOpts, globalDir, sessionId, skipIgnoredScan: Boolean(ctx.io.skipIgnoredScan) };
    const needsCustomFormat = Boolean(globFilter?.needsPostFilter || (!jsonMode && grepOpts.maxBytes !== undefined));
    if (!needsCustomFormat) {
        if (agyPipeCapBytes !== undefined) {
            const raw = await captureExternalStdout(ctx, () => runGrepCommand(target, dir, baseOpts));
            if (raw) ctx.writeOut(capCliTextOutput(raw, { maxBytes: agyPipeCapBytes }));
            return;
        }
        await ctx.runExternal(() => runGrepCommand(target, dir, baseOpts));
        return;
    }
    const rawJson = await captureExternalStdout(ctx, () => runGrepCommand(target, dir, { ...baseOpts, json: true }));
    if (!rawJson.trim()) return;
    const parsed = JSON.parse(rawJson);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    emitFilteredOrCappedGrepResults(ctx, list, grepOpts, globFilter, formatGrepResult, zeroHitNote, agyPipeCapBytes);
}

function emitFilteredOrCappedGrepResults(
    ctx,
    rawResults,
    grepOpts,
    globFilter,
    formatGrepResult,
    zeroHitNote,
    agyPipeCapBytes = undefined,
) {
    const results = globFilter ? rawResults.map((r) => filterGrepResultByGlob(r, globFilter)) : rawResults;
    if (grepOpts.json) {
        ctx.outLine(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
        return;
    }
    const hits = results.filter((r) => r.totalHits > 0);
    const misses = results.filter((r) => r.totalHits === 0);
    if (misses.length > 0) {
        if (results.length >= 2 && hits.length > 0) {
            ctx.errLine(
                `no hits in ${misses[0].filesSearched} indexed files for: ${misses.map((r) => `"${r.pattern}"`).join(", ")}`,
            );
        } else {
            for (const r of misses) ctx.errLine(zeroHitNote(r, grepOpts));
        }
    }
    if (hits.length === 0) return;
    const perBudget =
        grepOpts.maxBytes ??
        (hits.length >= 2 ? Math.max(850, Math.floor(7200 / hits.length)) : grepOpts.explicitContext ? 4800 : 3000);
    const blocks = hits.map((r) =>
        formatGrepResult(r, {
            maxBytes:
                hits.length >= 2 && grepOpts.maxBytes
                    ? Math.max(256, Math.floor(grepOpts.maxBytes / hits.length))
                    : perBudget,
            explicitContext: Boolean(grepOpts.explicitContext),
            context: grepOpts.context,
            beforeContext: grepOpts.beforeContext,
            afterContext: grepOpts.afterContext,
            filesWithMatches: Boolean(grepOpts.filesWithMatches),
            countOnly: Boolean(grepOpts.countOnly),
            maxLines: grepOpts.maxLines,
            seenSpans: grepOpts.seenSpans,
        }).trimEnd(),
    );
    const joined = `${blocks.join("\n\n")}\n`;
    ctx.writeOut(
        capCliTextOutput(joined, { maxLines: grepOpts.maxLines, maxBytes: grepOpts.maxBytes ?? agyPipeCapBytes }),
    );
}

async function runWorkspaceGrepAction(ctx, { dir, patterns, grepOpts, globFilter, jsonMode, agyPipeCapBytes }) {
    const effectiveMaxBytes = grepOpts.maxBytes ?? agyPipeCapBytes;
    if (
        !globFilter?.needsPostFilter &&
        !jsonMode &&
        (effectiveMaxBytes !== undefined || grepOpts.maxLines !== undefined)
    ) {
        const raw = await captureExternalStdout(ctx, () => grepWorkspace(ctx, dir, patterns, grepOpts, globFilter));
        if (raw) ctx.writeOut(capCliTextOutput(raw, { maxLines: grepOpts.maxLines, maxBytes: effectiveMaxBytes }));
        return;
    }
    await grepWorkspace(ctx, dir, patterns, grepOpts, globFilter, agyPipeCapBytes);
}

export async function executeGrepAction(ctx, patternsArg, opts) {
    const { patterns, dirArg } = resolveGrepPatterns(ctx, patternsArg, opts.regexp);
    if (patterns.length === 0) {
        ctx.errLine("✗ grep: missing search pattern");
        ctx.exit(1);
        return;
    }
    const dir = ctx.queryRoot(dirArg),
        globalDir = ctx.getGlobalDir();
    const optScopes = [...listOf(opts.in), ...listOf(opts.path)].map((s) => String(s).trim()).filter(Boolean);
    const peeledScopes = peelTrailingGrepScopes(patterns, resolve(dir), ctx.cwd, Boolean(ctx.io.skipPeelScopes));
    if (await failOnMissingTrailingPathScope(patterns, dir, globalDir, ctx)) return;
    const scopes = [...new Set([...optScopes, ...peeledScopes])];
    const rawGlobFilter = compileGrepGlobFilter(opts.glob);
    const explicitExts = listOf(opts.ext);
    const mergedExt =
        explicitExts.length === 0 && rawGlobFilter?.inferredExts?.length ? rawGlobFilter.inferredExts : opts.ext;
    const globFilter =
        rawGlobFilter && explicitExts.length > 0 ? { ...rawGlobFilter, needsPostFilter: true } : rawGlobFilter;
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: scopes });

    const grepOpts = parseGrepOptions(ctx, { ...opts, ext: mergedExt }, scopes);
    if (
        (opts.maxLines !== undefined && grepOpts.maxLines === undefined) ||
        (opts.maxBytes !== undefined && grepOpts.maxBytes === undefined)
    )
        return;
    const batchMeta = ctx.io.inBatch ? getBatchContext() : null;
    if (
        ctx.io.inBatch &&
        !opts.full &&
        opts.maxBytes === undefined &&
        !opts.json &&
        batchMeta &&
        batchMeta.batchOpCount >= 3 &&
        batchMeta.batchTotalMaxBytes
    ) {
        grepOpts.maxBytes = Math.max(256, Math.min(2400, Math.floor(batchMeta.batchTotalMaxBytes * 0.4)));
    }
    const agyPipeCapBytes =
        ctx.io.antigravityPipeCap && !ctx.io.inBatch && !opts.full && opts.maxBytes === undefined && !opts.json
            ? AGY_STANDALONE_GREP_MAX_BYTES
            : undefined;
    const sessionId = ctx.getSessionId();
    if (!grepOpts.explicitContext && sessionId && !opts.json) {
        const { readEngineSession } = await loadSessionStoreHelpers(dir);
        grepOpts.seenSpans = readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache })?.seenSpans;
    }
    if ((await import("../../context/workspace-path.js")).readWorkspaceMeta(dir, globalDir)) {
        return runWorkspaceGrepAction(ctx, {
            dir,
            patterns,
            grepOpts,
            globFilter,
            jsonMode: Boolean(opts.json),
            agyPipeCapBytes,
        });
    }

    try {
        await runSingleRepoGrep(ctx, {
            dir,
            globalDir,
            sessionId,
            patterns,
            grepOpts,
            globFilter,
            jsonMode: Boolean(opts.json),
            agyPipeCapBytes,
        });
    } catch (err) {
        if (!Number.isInteger(err?.exitCode)) throw err;
        if (opts.json) ctx.outLine(JSON.stringify(err.cliJson ?? { error: err.message }, null, 2));
        else if (err.message) ctx.errLine(err.message);
        ctx.exit(err.exitCode);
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
    const maxBytesW = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128);
    const depthW = parseNonNegIntOption(opts.depth, "--depth", ctx, 1);
    if (opts.maxBytes !== undefined && maxBytesW === undefined) return;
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
        const wsRun = () =>
            runWorkspaceMap(root, globalDir, {
                maxDirs: maxDirsW,
                ...(depthW !== undefined ? { depth: depthW } : {}),
                json: Boolean(opts.json),
                churn: Boolean(opts.churn || opts.since),
                since: opts.since,
                analyzeGitHistory: histMod.analyzeGitHistory,
            });
        if (!opts.json && maxBytesW !== undefined) {
            const raw = await captureExternalStdout(ctx, wsRun);
            if (raw) ctx.writeOut(capCliTextOutput(raw, { maxBytes: maxBytesW }));
            return;
        }
        return ctx.runExternal(wsRun);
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
    else {
        const rendered = formatRepoMap(map);
        ctx.writeOut(maxBytesW !== undefined ? capCliTextOutput(rendered, { maxBytes: maxBytesW }) : rendered);
    }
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
        `daemon: ${daemon.state}${daemon.version ? ` v${daemon.version}` : ""}${daemon.state === "running" ? ` (${plural(daemon.sessions, "active session")})` : ""}`,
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
