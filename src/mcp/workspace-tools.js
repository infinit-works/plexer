/**
 * Workspace-federated MCP tool handlers (`src/mcp/workspace-tools.js`).
 */
import { join } from 'node:path';
import { applySeenSpansFilter } from '../agy/spans.js';
import { readWorkspaceMeta } from '../graph/workspace-path.js';
import { runSingleHealthTool } from './health-tool.js';

let workspaceModPromise;
const getWorkspaceMod = () => (workspaceModPromise ??= import('../graph/workspace.js'));

export const WORKSPACE_BATCH_OP_TO_TOOL = {
    ask: 'plexer_find_code',
    find: 'plexer_find_code',
    read: 'plexer_read',
    view: 'plexer_read',
    skeleton: 'plexer_file_api',
    callers: 'plexer_trace_calls',
    callees: 'plexer_trace_calls',
    grep: 'plexer_find_all',
    map: 'plexer_repo_map',
    blast: 'plexer_blast',
    health: 'plexer_health',
    dossier: 'plexer_dossier',
    freshness: 'plexer_check_freshness',
};

function resolveMatchedChildPath(ws, rawTarget) {
    const childPaths = (ws?.children ?? [])
        .map((child) => (typeof child === 'string' ? child : child?.path))
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);
    for (const p of childPaths) {
        if (rawTarget === p || rawTarget.startsWith(`${p}/`)) return p;
    }
    return null;
}

async function collectWorkspacePaths(root, dirOverride) {
    const { loadWorkspaceGraphs } = await getWorkspaceMod();
    const paths = [];
    for (const { graph, child } of loadWorkspaceGraphs(root, dirOverride).loaded) {
        const seen = new Set();
        for (const n of graph.nodes) {
            if (n.path && !seen.has(n.path)) {
                seen.add(n.path);
                paths.push(`${child}/${n.path}`);
            }
        }
    }
    return paths.sort();
}

async function suggestWorkspaceSymbols(root, dirOverride, symbols, getTextHelpersMod) {
    const [{ loadWorkspaceGraphs }, { suggestNearTargets }] = await Promise.all([
        getWorkspaceMod(),
        getTextHelpersMod(),
    ]);
    const out = new Set();
    for (const { graph } of loadWorkspaceGraphs(root, dirOverride).loaded) {
        for (const sym of symbols) {
            for (const cand of suggestNearTargets(graph, sym, undefined, 3)) {
                out.add(cand);
                if (out.size >= 3) return [...out];
            }
        }
    }
    return [...out];
}

async function workspaceFindCode(root, dirOverride, args, seenSpans, deps) {
    const queries = deps.parseQueriesList(args.query ?? args.queries);
    if (queries.length === 0) return { text: 'plexer_find_code requires a query', isError: true };
    const parsedLimit = deps.parsePositiveLimit(args.limit, queries.length > 1 ? 3 : 5);
    if (parsedLimit.error) return { text: parsedLimit.error, isError: true };

    const [{ federateAsk }, { formatAsk }] = await Promise.all([getWorkspaceMod(), deps.getAskMod()]);
    const isFull = args.full === true;
    const { seenPointers, maxHitsToInline, maxSourceBytes } = deps.computeAskQueryBudgets(queries.length, isFull);
    const results = [];
    const blocks = queries.map((q) => {
        const r = federateAsk(root, dirOverride, q, {
            limit: parsedLimit.limit,
            source: true,
            full: isFull,
            in: deps.optIn(args),
            seenPointers,
            maxSourceBytes,
            maxHitsToInline,
        });
        const filtered = seenSpans && !isFull ? (applySeenSpansFilter(r, seenSpans)?.ask ?? r) : r;
        results.push(filtered);
        return formatAsk(filtered).trimEnd();
    });
    const rawText = `${blocks.join('\n\n')}\n`;
    const finalText = deps.capMcpText(rawText);
    if (seenSpans) deps.recordSurvivingAskSpans(seenSpans, results, finalText, rawText, root);
    return { text: finalText, isError: false };
}

async function annotateWorkspaceReadErrors(root, dirOverride, blocks, suggestClosestFiles) {
    if (!blocks.some((b) => b.error && !b.error.includes('did you mean:'))) return;
    const wsPaths = await collectWorkspacePaths(root, dirOverride);
    for (const b of blocks) {
        if (!b.error || b.error.includes('did you mean:') || b.error.includes('sensitive')) continue;
        const rawPath = String(b.spec ?? '').split(':')[0];
        const hints = suggestClosestFiles(rawPath, wsPaths, 3);
        if (hints.length) b.error = `${b.error} — did you mean: ${hints.join(', ')}?`;
    }
}

async function tryWorkspaceFoldRead(root, dirOverride, specs, args, seenSpans, deps) {
    if (args.fold !== true) return null;
    const ws = readWorkspaceMeta(root, dirOverride);
    const groups = new Map();
    const matchedChildren = new Set();
    for (const rawSpec of specs) {
        const ci = rawSpec.lastIndexOf(':');
        const filePart = ci > 0 ? rawSpec.slice(0, ci) : rawSpec;
        const childPath = resolveMatchedChildPath(ws, filePart);
        if (!childPath) return null;
        matchedChildren.add(childPath);
        const innerSpec = rawSpec.startsWith(`${childPath}/`) ? rawSpec.slice(childPath.length + 1) : rawSpec;
        const innerFile = filePart.startsWith(`${childPath}/`) ? filePart.slice(childPath.length + 1) : filePart;
        const groupKey = `${childPath}\0${innerFile}`;
        let entry = groups.get(groupKey);
        if (!entry) {
            entry = { childPath, innerSpecs: [] };
            groups.set(groupKey, entry);
        }
        entry.innerSpecs.push(innerSpec);
    }
    if (groups.size === 0) return null;
    if (groups.size === 1) {
        const [only] = groups.values();
        return deps.callSingleTool(join(root, only.childPath), 'plexer_read', { ...args, spans: only.innerSpecs }, undefined, seenSpans);
    }
    const multiChild = matchedChildren.size > 1;
    const chunks = [];
    let okCount = 0;
    for (const { childPath, innerSpecs } of groups.values()) {
        const res = await deps.callSingleTool(join(root, childPath), 'plexer_read', { ...args, spans: innerSpecs }, undefined, seenSpans);
        if (!res.isError) okCount++;
        const text = String(res.text ?? '').trimEnd();
        chunks.push(multiChild ? `## ${childPath}/\n${text}` : text);
    }
    const maxBytes = args.full === true ? 24000 : 12000;
    return {
        text: deps.capMcpText(`${chunks.join('\n\n')}\n`, maxBytes),
        isError: okCount === 0,
    };
}

async function workspaceRead(root, dirOverride, args, seenSpans, deps) {
    const specs = deps.parseCommaOrArrayList(args.spans ?? args.file);
    if (specs.length === 0) return { text: 'plexer_read requires spans', isError: true };
    const folded = await tryWorkspaceFoldRead(root, dirOverride, specs, args, seenSpans, deps);
    if (folded) return folded;

    const [{ federateRead }, { formatReadSpans }, { suggestClosestFiles }] = await Promise.all([
        getWorkspaceMod(),
        deps.getReadSpansMod(),
        deps.getTextHelpersMod(),
    ]);
    const isFull = args.full === true;
    const r = federateRead(root, dirOverride, specs, { full: isFull, callers: args.include_callers === true });
    await annotateWorkspaceReadErrors(root, dirOverride, r.blocks, suggestClosestFiles);
    deps.applyReadSeenSpans(r, seenSpans, isFull, root);
    const rawText = formatReadSpans(r);
    const text = isFull ? deps.capMcpText(rawText, 24000) : deps.capMcpText(rawText);
    deps.commitReadSeenSpans(r, seenSpans, isFull, root, text, rawText);
    return {
        text,
        isError: r.blocks.length > 0 && r.blocks.every((b) => Boolean(b.error)),
    };
}

async function annotateWorkspaceSkeletonErrors(root, dirOverride, results, suggestClosestFiles) {
    const needsHints = (r) =>
        !r.entries?.length && r.note && !r.note.includes('ambiguous') && !r.note.includes('did you mean:');
    if (!results.some(needsHints)) return;
    const wsPaths = await collectWorkspacePaths(root, dirOverride);
    for (const r of results) {
        if (!needsHints(r)) continue;
        const hints = suggestClosestFiles(r.file, wsPaths, 3);
        if (hints.length) r.note = `${r.note} — did you mean: ${hints.join(', ')}?`;
    }
}

async function workspaceFileApi(root, dirOverride, args, deps) {
    const files = deps.parseCommaOrArrayList(args.file);
    if (files.length === 0) return { text: 'plexer_file_api requires a file', isError: true };
    const [{ federateSkeleton }, { formatSkeleton }, { suggestClosestFiles }] = await Promise.all([
        getWorkspaceMod(),
        deps.getSkeletonMod(),
        deps.getTextHelpersMod(),
    ]);
    const skelOpts = { allMatches: Boolean(args.all_matches) };
    const results = files.map((f) => federateSkeleton(root, dirOverride, f, skelOpts));
    await annotateWorkspaceSkeletonErrors(root, dirOverride, results, suggestClosestFiles);
    const text = results.length === 1
        ? formatSkeleton(results[0])
        : `${results.map((r) => formatSkeleton(r).trimEnd()).join('\n\n')}\n`;
    const isError = results.every((r) => !r.entries?.length && Boolean(r.note || r.error));
    return { text: deps.capMcpText(text), isError };
}

async function workspaceTraceCalls(root, dirOverride, args, seenSpans, deps) {
    const symbols = deps.parseCommaOrArrayList(args.symbol ?? args.file);
    if (symbols.length === 0) return { text: 'plexer_trace_calls requires a symbol', isError: true };
    const parsedDepth = deps.resolveTraceDepth(args.depth, 1);
    if (parsedDepth.error) return { text: parsedDepth.error, isError: true };
    const { federateCallers } = await getWorkspaceMod();
    const shownTargetSpans = seenSpans ? [] : null;
    const isFull = args.full === true;
    const direction = args.direction === 'out' ? 'out' : 'in';
    const includeLinks = typeof args.links === 'boolean'
        ? args.links
        : (direction === 'in' || args.mode === 'impact');
    const { text, found } = federateCallers(root, dirOverride, symbols.length === 1 ? symbols[0] : symbols, {
        direction,
        depth: parsedDepth.depth,
        links: includeLinks,
        transitive: true,
        source: isFull ? true : args.source !== false,
        full: isFull,
        in: deps.optIn(args),
        seenSpans: isFull ? null : seenSpans,
        shownTargetSpans,
    });
    const finalText = deps.capMcpText(text);
    deps.commitShownTargetSpans(seenSpans, shownTargetSpans, finalText, text, root);
    if (!found && !text.includes('did you mean:')) {
        const hints = await suggestWorkspaceSymbols(root, dirOverride, symbols, deps.getTextHelpersMod);
        if (hints.length) return { text: `${text.trimEnd()} — did you mean: ${hints.join(', ')}?\n`, isError: true };
    }
    return { text: finalText, isError: !found };
}

async function workspaceFindAll(root, dirOverride, args, seenSpans, deps) {
    const patterns = deps.parsePatternList(args.pattern);
    if (patterns.length === 0) return { text: 'plexer_find_all requires a pattern', isError: true };
    const [{ federateGrep }, [, { formatGrepResult, zeroHitNote }]] = await Promise.all([
        getWorkspaceMod(),
        deps.getGrepMods(),
    ]);
    const { isFull, explicitContext, contextLines, perPatternBudget, ignoreCase, fixed } =
        deps.resolveGrepOptions(args, patterns.length);
    const results = [];
    const chunks = patterns.map((pat) => {
        const { result, coverage } = federateGrep(root, dirOverride, pat, {
            ignoreCase,
            fixed,
            context: contextLines,
            source: contextLines > 0,
            in: deps.optIn(args),
        });
        results.push(result);
        const text = result.totalHits === 0
            ? zeroHitNote(result)
            : formatGrepResult(result, {
                maxBytes: perPatternBudget,
                seenSpans: !isFull ? seenSpans : null,
                explicitContext,
            });
        return coverage ? `${text}\n${coverage}` : text;
    });
    const finalText = deps.capMcpText(chunks.join('\n\n'));
    if (seenSpans) deps.recordGrepShownSpans(seenSpans, results, finalText, root);
    return { text: finalText, isError: false };
}

async function workspaceRepoMap(root, dirOverride, args, deps) {
    const [{ federateMap }, { analyzeGitHistory }] = await Promise.all([getWorkspaceMod(), deps.getHistoryMod()]);
    return {
        text: federateMap(root, dirOverride, {
            maxDirs: deps.parseMaxDirs(args),
            churn: args.churn === true,
            analyzeGitHistory,
        }),
        isError: false,
    };
}

async function workspaceBlast(root, dirOverride, args, deps) {
    const { loadWorkspaceGraphs } = await getWorkspaceMod();
    const wg = loadWorkspaceGraphs(root, dirOverride);
    if (wg.loaded.length === 0) return { text: deps.NO_GRAPH, isError: true };
    const chunks = [];
    for (const { child } of wg.loaded) {
        const res = await deps.runBlastOnRepo(join(root, child), undefined, args);
        if (!res.isError) chunks.push(`## ${child}/\n${res.text.trimEnd()}`);
    }
    if (chunks.length === 0) return { text: 'could not read a diff in any workspace repository', isError: true };
    return { text: deps.capMcpText(`${chunks.join('\n\n')}\n`), isError: false };
}

async function workspaceHealth(root, dirOverride, args, deps) {
    const { loadWorkspaceGraphs } = await getWorkspaceMod();
    const ws = readWorkspaceMeta(root, dirOverride);
    const children = ws?.children?.length
        ? ws.children
        : loadWorkspaceGraphs(root, dirOverride).loaded.map((l) => l.child);
    if (children.length === 0) return { text: deps.NO_GRAPH, isError: true };

    const isJson = args.format === 'json';
    const repos = {};
    const chunks = [];
    for (const child of children) {
        const childPath = typeof child === 'string' ? child : child.path;
        const childName = typeof child === 'string' ? child : (child.name ?? child.path);
        const res = await runSingleHealthTool(join(root, childPath), args, undefined, {
            noGraphMessage: deps.NO_GRAPH,
            onMutate: deps.invalidateFreshness,
        });
        if (res.isError && res.text !== deps.NO_GRAPH) return res;
        if (res.isError) continue;
        if (isJson) repos[childName] = JSON.parse(res.text);
        else chunks.push(`=== ${childName} ===\n${res.text.trimEnd()}`);
    }
    if (isJson ? Object.keys(repos).length === 0 : chunks.length === 0) return { text: deps.NO_GRAPH, isError: true };
    if (isJson) return { text: `${JSON.stringify({ workspace: true, repos }, null, 2)}\n`, isError: false };
    return { text: `${chunks.join('\n\n')}\n`, isError: false };
}

async function workspaceCheckFreshness(root, dirOverride) {
    const { federateCheck } = await getWorkspaceMod();
    const { text } = await federateCheck(root, dirOverride);
    return { text, isError: false };
}

async function workspaceDossier(root, dirOverride, _args, _seenSpans, deps) {
    const { loadWorkspaceGraphs } = await getWorkspaceMod();
    const ws = readWorkspaceMeta(root, dirOverride);
    const children = ws?.children?.length
        ? ws.children
        : loadWorkspaceGraphs(root, dirOverride).loaded.map((l) => l.child);
    if (children.length === 0) return { text: deps.NO_GRAPH, isError: true };
    const { getOrBuildRepoDossier, formatRepoDossier } = await import('../context/dossier.js');
    const chunks = [];
    for (const child of children) {
        const childPath = typeof child === 'string' ? child : child.path;
        const childName = typeof child === 'string' ? child : (child.name ?? child.path);
        const dossier = getOrBuildRepoDossier(join(root, childPath));
        const rendered = formatRepoDossier(dossier).trimEnd();
        if (rendered) chunks.push(`## ${childName}/\n${rendered}`);
    }
    if (chunks.length === 0) return { text: deps.NO_GRAPH, isError: true };
    return { text: deps.capMcpText(`${chunks.join('\n\n')}\n`), isError: false };
}

async function workspaceBatch(root, dirOverride, args, seenSpans, deps) {
    const ops = Array.isArray(args.ops) ? args.ops.slice(0, 12) : [];
    if (ops.length === 0) return { text: 'plexer_batch requires a non-empty ops array', isError: true };
    const parts = [];
    let okCount = 0;
    for (const item of ops) {
        const op = String(item?.op || '').toLowerCase();
        const mapped = WORKSPACE_BATCH_OP_TO_TOOL[op];
        if (!mapped) {
            parts.push(`[${op}] unsupported workspace batch op`);
            continue;
        }
        const subArgs = { ...item };
        if (op === 'view') subArgs.fold = true;
        if (op === 'callees') subArgs.direction = 'out';
        const res = await callWorkspaceTool(root, dirOverride, mapped, subArgs, seenSpans, deps);
        if (res && !res.isError) okCount++;
        parts.push(res ? res.text : `[${op}] unavailable in workspace mode`);
    }
    return { text: deps.capMcpText(parts.join('\n\n'), 14000), isError: okCount === 0 };
}

function workspaceEdit(root, dirOverride, args, seenSpans, deps) {
    const ws = readWorkspaceMeta(root, dirOverride);
    const childPath = resolveMatchedChildPath(ws, String(args.target ?? args.in ?? ''));
    if (!childPath) {
        return {
            text: 'plexer_edit in a workspace requires `target` or `in` prefixed with a child repo path, or explicit `dir`',
            isError: true,
        };
    }
    const prefix = `${childPath}/`;
    const childArgs = { ...args };
    if (typeof childArgs.target === 'string' && childArgs.target.startsWith(prefix)) {
        childArgs.target = childArgs.target.slice(prefix.length);
    }
    if (typeof childArgs.in === 'string' && childArgs.in.startsWith(prefix)) {
        childArgs.in = childArgs.in.slice(prefix.length) || undefined;
    }
    return deps.callSingleTool(join(root, childPath), 'plexer_edit', childArgs, undefined, seenSpans);
}

const WORKSPACE_TOOL_HANDLERS = {
    plexer_find_code: (root, dirOverride, args, seenSpans, deps) =>
        workspaceFindCode(root, dirOverride, args, seenSpans, deps),
    plexer_read: (root, dirOverride, args, seenSpans, deps) =>
        workspaceRead(root, dirOverride, args, seenSpans, deps),
    plexer_file_api: (root, dirOverride, args, _seenSpans, deps) =>
        workspaceFileApi(root, dirOverride, args, deps),
    plexer_trace_calls: (root, dirOverride, args, seenSpans, deps) =>
        workspaceTraceCalls(root, dirOverride, args, seenSpans, deps),
    plexer_find_all: (root, dirOverride, args, seenSpans, deps) =>
        workspaceFindAll(root, dirOverride, args, seenSpans, deps),
    plexer_repo_map: (root, dirOverride, args, _seenSpans, deps) =>
        workspaceRepoMap(root, dirOverride, args, deps),
    plexer_blast: (root, dirOverride, args, _seenSpans, deps) =>
        workspaceBlast(root, dirOverride, args, deps),
    plexer_health: (root, dirOverride, args, _seenSpans, deps) =>
        workspaceHealth(root, dirOverride, args, deps),
    plexer_check_freshness: (root, dirOverride) =>
        workspaceCheckFreshness(root, dirOverride),
    plexer_dossier: (root, dirOverride, args, seenSpans, deps) =>
        workspaceDossier(root, dirOverride, args, seenSpans, deps),
    plexer_batch: (root, dirOverride, args, seenSpans, deps) =>
        workspaceBatch(root, dirOverride, args, seenSpans, deps),
    plexer_edit: (root, dirOverride, args, seenSpans, deps) =>
        workspaceEdit(root, dirOverride, args, seenSpans, deps),
};

/** When the MCP server is rooted at a workspace parent, the ask/read/callers/grep/
 * map/check/file_api/blast tools federate across the children — identical to the CLI. */
export async function callWorkspaceTool(root, dirOverride, name, args, seenSpans = null, deps = {}) {
    const handler = WORKSPACE_TOOL_HANDLERS[name];
    return handler ? handler(root, dirOverride, args, seenSpans, deps) : null;
}
