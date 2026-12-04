/**
 * The MCP tools, as pure functions over the existing engine.
 * `callTool` never throws — hosts get soft errors as isError content.
 */
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, parse, resolve } from 'node:path';
import { isFileLikeNode, isWithinRoot, tryRealpath } from '../util/fs.js';
import { truncateFenceSafeBytes } from '../util/truncate.js';
import {
    applySeenSpansFilter,
    invalidateEditedSpans,
    invalidateSpanIfModified,
    isSpanCovered,
    mergeSpan,
    parsePointerSpan,
    recordRetrievalSpans,
    stampSeenMtime,
} from '../agy/spans.js';
import { resolveAgyWorkspaceDirs } from '../agy/multi-workspace.js';
import { loadGraphCached } from '../context/graph-store.js';
import { ensureFreshChildren, ensureFreshGraph, refreshNote } from '../graph/refresh.js';
import { contextDirFor } from '../context/node-file.js';
import { resolveSymbol } from '../context/symbol-query.js';
import { parseWalkDepth } from '../graph/traverse.js';
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from '../graph/root.js';
import { readWorkspaceMeta } from '../graph/workspace-path.js';
import { readAgyLastRepo } from '../agy/session.js';
import { isPlexerMcpTool } from './tool-names.js';
import { runSingleHealthTool } from './health-tool.js';
import { callWorkspaceTool } from './workspace-tools.js';

let askModPromise;
let readSpansModPromise;
let skeletonModPromise;
let textHelpersModPromise;
let traverseModPromise;
let traverseCliModPromise;
let testLinksModPromise;
let spanModPromise;
let checkModPromise;
let blastModPromise;
let grepModPromise;
let mapModPromise;
let historyModPromise;

const getAskMod = () => (askModPromise ??= import('../ask/ask.js'));
const getReadSpansMod = () => (readSpansModPromise ??= import('../ask/read-spans.js'));
const getSkeletonMod = () => (skeletonModPromise ??= import('../ask/skeleton.js'));
const getTextHelpersMod = () => (textHelpersModPromise ??= import('../ask/text-helpers.js'));
const getTraverseMod = () => (traverseModPromise ??= import('../graph/traverse.js'));
const getTraverseCliMod = () => (traverseCliModPromise ??= import('../graph/traverse-cli.js'));
const getTestLinksMod = () => (testLinksModPromise ??= import('../graph/test-links.js'));
const getSpanMod = () => (spanModPromise ??= import('../util/span.js'));
const getCheckMod = () => (checkModPromise ??= import('../graph/check.js'));
const getBlastMod = () => (blastModPromise ??= Promise.all([
    import('../blast/blast.js'),
    import('../blast/diff.js'),
    import('../blast/render.js'),
]));
const getGrepMods = () => (grepModPromise ??= Promise.all([
    import('../search/grep.js'),
    import('../search/grep-cli.js'),
]));
const getMapMod = () => (mapModPromise ??= import('../graph/map.js'));
const getHistoryMod = () => (historyModPromise ??= import('../blast/history.js'));

const NO_GRAPH = 'no graph found — run `plexer build` first';
const DIR_PROP = { type: 'string' };
const MCP_HARD_MAX_BYTES = 8800;
const FRESHNESS_COALESCE_TTL_MS = 300;
const freshnessCheckCache = new Map();

export function invalidateMcpFreshnessCache(repoRoot = null) {
    if (!repoRoot) {
        freshnessCheckCache.clear();
        return;
    }
    const prefix = `${resolve(repoRoot)}::`;
    for (const k of freshnessCheckCache.keys()) {
        if (k.startsWith(prefix)) freshnessCheckCache.delete(k);
    }
}

async function ensureFreshGraphCoalesced(targetRoot, opts = {}) {
    const absRoot = resolve(targetRoot);
    const key = `${absRoot}::${opts.contextDir || ''}`;
    const now = Date.now();
    const cached = freshnessCheckCache.get(key);
    if (cached && now - cached.ts < FRESHNESS_COALESCE_TTL_MS) {
        return { refreshed: false, drift: null, cached: true };
    }
    const res = await ensureFreshGraph(targetRoot, opts);
    if (freshnessCheckCache.size >= 32) {
        freshnessCheckCache.delete(freshnessCheckCache.keys().next().value);
    }
    freshnessCheckCache.set(key, { ts: now });
    return res;
}

function capMcpText(text, maxBytes = MCP_HARD_MAX_BYTES) {
    return truncateFenceSafeBytes(text, maxBytes, '\n… (truncated to MCP 8.8 KB cap)\n');
}

export const READ_ONLY_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
};
export const HEALTH_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
};

function unknownSymbolText(query, suggestions = []) {
    if (suggestions.length > 0)
        return `no symbol "${query}" in the graph — did you mean: ${suggestions.join(', ')}?`;
    return `no symbol "${query}" in the graph — check spelling or run \`plexer build\``;
}

export const TOOLS = [
    {
        name: 'plexer_find_code',
        description: 'Rank repo symbols with <n>: source.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                query: { description: 'query, ";"-split, or string[]' },
                limit: { type: 'number' },
                full: { type: 'boolean', description: '80L/hit' },
                in: { type: 'string', description: 'path prefix' },
                dir: DIR_PROP,
            },
            required: ['query'],
        },
    },
    {
        name: 'plexer_read',
        description: 'Read file:Lx-Ly, file:symbol, or file spans (<n>: lines).',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                spans: { description: 'file:Lx-Ly|Lx|symbol|file (csv/array)' },
                full: { type: 'boolean', description: 'uncapped' },
                fold: { type: 'boolean', description: 'AST-fold siblings' },
                include_callers: { type: 'boolean', description: 'cross-file callers' },
                dir: DIR_PROP,
            },
            required: ['spans'],
        },
    },
    {
        name: 'plexer_file_api',
        description: 'Signatures + spans for file(s).',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                file: { description: 'path(s) or basename(s) (csv/array)' },
                all_matches: { type: 'boolean' },
                dir: DIR_PROP,
            },
            required: ['file'],
        },
    },
    {
        name: 'plexer_check_freshness',
        description: 'Check graph sync with working tree.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: { type: 'object', properties: { dir: DIR_PROP } },
    },
    {
        name: 'plexer_trace_calls',
        description: 'Call/ref/import edges (depth 2|"all" for renames).',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                symbol: { description: 'name, Type.method, path:sym, or path (csv/array)' },
                direction: { type: 'string', enum: ['in', 'out'] },
                depth: { description: '1, N, or "all"' },
                links: { type: 'boolean', description: 'include doc/manifest/workflow/asset links (default true for direction=in)' },
                source: { type: 'boolean' },
                full: { type: 'boolean' },
                in: { type: 'string' },
                dir: DIR_PROP,
            },
            required: ['symbol'],
        },
    },
    {
        name: 'plexer_find_all',
        description: 'Regex/literal grep grouped by symbol.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                pattern: { description: 'pattern(s) or literal(s)' },
                in: { type: 'string' },
                ignore_case: { type: 'boolean' },
                fixed: { type: 'boolean', description: 'literal' },
                context: { type: 'number' },
                source: { type: 'boolean' },
                full: { type: 'boolean' },
                dir: DIR_PROP,
            },
            required: ['pattern'],
        },
    },
    {
        name: 'plexer_repo_map',
        description: 'Directory hubs and hotspots.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                max_dirs: { type: 'number' },
                churn: { type: 'boolean' },
                dir: DIR_PROP,
            },
        },
    },
    {
        name: 'plexer_blast',
        description: 'Git diff blast radius: callers and tests.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                base: { type: 'string', description: 'git ref' },
                depth: { description: 'hops or "all"' },
                format: { type: 'string', enum: ['text', 'markdown', 'mermaid'] },
                dir: DIR_PROP,
            },
        },
    },
    {
        name: 'plexer_health',
        description: 'Repo health audits and fix queue.',
        annotations: HEALTH_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['status', 'scan', 'next', 'backlog', 'show', 'tree', 'detect', 'prompt', 'resolve', 'suppress', 'skip', 'wontfix', 'reopen', 'autofix', 'move', 'review', 'plan'],
                },
                target: { type: 'string' },
                in: { type: 'string' },
                diff: { type: 'boolean' },
                stateless: { type: 'boolean' },
                count: { type: 'number' },
                format: { type: 'string', enum: ['text', 'markdown', 'json'] },
                note: { type: 'string' },
                reason: { type: 'string' },
                attest: { type: 'string' },
                dir: DIR_PROP,
                options: {
                    type: 'object',
                    description: 'Flags: cluster, group, status, chronic, confirm, permanent, false_positive, by_detector, read_only, dry_run, detector, patterns, base, only, skip, max, subAction, from, to, prepare, importFile',
                },
            },
        },
    },
];

function optIn(args) {
    return typeof args.in === 'string' && args.in ? args.in : undefined;
}

function resolveTraceDepth(raw, defaultDepth = 1) {
    const d = parseWalkDepth(raw, defaultDepth);
    if (Number.isNaN(d))
        return { error: `invalid depth "${raw}" — expected a positive integer or "all"` };
    return { depth: d };
}

function parseMaxDirs(args) {
    return typeof args.max_dirs === 'number' && Number.isFinite(args.max_dirs) && args.max_dirs > 0 ? args.max_dirs : undefined;
}

function parsePositiveLimit(raw, fallback) {
    if (raw === undefined || raw === null)
        return { limit: fallback };
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1)
        return { error: 'limit must be a positive integer' };
    return { limit: Math.min(n, 100) };
}

function parseQueriesList(raw) {
    const list = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
    return list
        .flatMap((q) => {
            const str = String(q ?? '').trim();
            if (!str)
                return [];
            if (!str.includes(';'))
                return [str];
            const parts = str.split(';').map((s) => s.trim()).filter(Boolean);
            return parts.length >= 2 && parts.every((p) => p.split(/\s+/).length >= 2) ? parts : [str];
        })
        .filter(Boolean);
}

function parseCommaOrArrayList(raw) {
    const list = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
    return list
        .flatMap((item) => String(item ?? '').split(',').map((s) => s.trim()).filter(Boolean));
}

function parsePatternList(raw) {
    const list = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
    return list.map((p) => String(p ?? '')).filter(Boolean);
}

function commitShownTargetSpans(seenSpans, shownTargetSpans, finalText, rawText, root) {
    if (!seenSpans || !shownTargetSpans) return;
    const wasTruncated = finalText !== rawText;
    for (const sp of shownTargetSpans) {
        if (!wasTruncated || finalText.includes(sp.file)) {
            mergeSpan(seenSpans, sp.file, sp.start, sp.end);
            stampMtimeForSpan(seenSpans, sp.file, root);
        }
    }
}

function computeAskQueryBudgets(queryCount, isFull) {
    const seenPointers = queryCount > 1 ? new Set() : undefined;
    const maxHitsToInline = !isFull && queryCount > 1 ? 1 : undefined;
    let maxSourceBytes;
    if (isFull) {
        maxSourceBytes = queryCount > 1 ? 2800 : undefined;
    } else {
        maxSourceBytes = queryCount > 1 ? Math.max(1200, Math.floor(4800 / queryCount)) : 3800;
    }
    return { seenPointers, maxHitsToInline, maxSourceBytes };
}

function resolveGrepOptions(args, patternCount) {
    const isFull = args.full === true;
    const hasNumCtx = typeof args.context === 'number' && Number.isFinite(args.context);
    const explicitContext = isFull || (hasNumCtx && args.context > 2);
    let contextLines = isFull ? 4 : 2;
    if (hasNumCtx) contextLines = Math.max(0, Math.min(50, Math.trunc(args.context)));
    else if (args.source === false) contextLines = 0;
    const totalBudget = isFull ? 8600 : 4800;
    const singleBudget = isFull ? 4800 : 3600;
    const perPatternBudget = patternCount >= 2 ? Math.max(900, Math.floor(totalBudget / patternCount)) : singleBudget;
    return {
        isFull,
        explicitContext,
        contextLines,
        perPatternBudget,
        ignoreCase: typeof args.ignore_case === 'boolean' ? args.ignore_case : undefined,
        fixed: typeof args.fixed === 'boolean' ? args.fixed : undefined,
    };
}

function collectTransitiveMcpArtifactLinks(graph, symbol, collectLinks) {
    if (!graph || !symbol?.id) return [];
    const targetIds = new Set([symbol.id]);
    if (isFileLikeNode(symbol)) {
        const fileNodes = graph._nodesByPath?.get(symbol.path) ?? (graph.nodes ?? []).filter((n) => n.path === symbol.path);
        for (const n of fileNodes) {
            if (!isFileLikeNode(n)) targetIds.add(n.id);
        }
    } else if (symbol.path) {
        targetIds.add(symbol.path);
    }
    return collectLinks(graph, targetIds);
}

function appendTransitiveArtifactLinksToBlock(block, symbol, direction, graph, collectLinks) {
    if (direction !== 'in' || !graph || !collectLinks) return block;
    const links = collectTransitiveMcpArtifactLinks(graph, symbol, collectLinks);
    if (links.length === 0) return block;
    const entries = [];
    const seen = new Set();
    for (const l of links) {
        const ep = l.sourceNode?.path ?? l.source;
        if (!ep) continue;
        const lineTag = Array.isArray(l.sites) && l.sites.length > 0 ? `:L${l.sites[0]}` : '';
        const entry = `${ep}${lineTag}`;
        if (seen.has(entry) || block.includes(ep)) continue;
        seen.add(entry);
        entries.push(entry);
        if (entries.length >= 6) break;
    }
    if (entries.length === 0) return block;
    if (block.includes('  referenced by docs/configs: ')) {
        return block.replace(/(\n  referenced by docs\/configs: [^\n]+)/, `$1, ${entries.join(', ')}`);
    }
    return `${block}\n  referenced by docs/configs: ${entries.join(', ')}`;
}

/** Render every resolved match's header + edge report (or the loud zero-edge
 * note), one block per match, joined with a blank line — the same grouping
 * `plexer callers` uses for multi-match symbols. `showDepth` tags each hit with
 * its BFS depth (for transitive `depth>1` walks). */
async function renderMatches(root, direction, showDepth, matches, hitsFor, graph, withSource = false, full = false, seenSpans = null, includeLinks = false) {
    const [{ fileReader }, { linkTestsForGraph }, { renderMatchBlock }, { collectTransitiveIncomingArtifactLinks }] = await Promise.all([
        getSpanMod(),
        getTestLinksMod(),
        getTraverseCliMod(),
        getTraverseMod(),
    ]);
    const read = fileReader(root);
    const testLinks = graph ? linkTestsForGraph(graph) : null;
    const seenSourceIds = new Set();
    const shownTargetSpans = seenSpans ? [] : null;
    const maxCap = full ? MCP_HARD_MAX_BYTES : Math.min(MCP_HARD_MAX_BYTES, matches.length > 1 ? 5600 : 3800);
    const singleCap = full ? 8000 : 3800;
    const maxBytesPerSymbol = matches.length > 1 ? Math.max(1100, Math.floor(maxCap / matches.length)) : singleCap;
    let totalBytes = 0;
    const rendered = matches
        .map((m) => {
            const remaining = matches.length > 1 ? Math.max(0, maxCap - totalBytes) : maxBytesPerSymbol;
            const sourceBudget = { bytes: 0, maxBytes: Math.min(maxBytesPerSymbol, remaining) };
            let block = renderMatchBlock(m, hitsFor(m), direction, showDepth, matches.length, read, {
                source: withSource && remaining > 0,
                full,
                links: includeLinks,
                transitive: true,
                seenSourceIds,
                seenSpans: !full ? seenSpans : null,
                shownTargetSpans,
                sourceBudget,
                graph,
                testLinks,
            });
            if (includeLinks) {
                block = appendTransitiveArtifactLinksToBlock(block, m, direction, graph, collectTransitiveIncomingArtifactLinks);
            }
            totalBytes += sourceBudget.bytes;
            return block;
        })
        .join('\n\n');
    const finalText = capMcpText(rendered, MCP_HARD_MAX_BYTES);
    commitShownTargetSpans(seenSpans, shownTargetSpans, finalText, rendered, root);
    return finalText;
}

async function runBlastOnRepo(root, dirOverride, args) {
    const contextDir = contextDirFor(root, dirOverride);
    const w = loadGraphCached(contextDir);
    if (!w)
        return { text: NO_GRAPH, isError: true };
    const parsedDepth = resolveTraceDepth(args.depth, 2);
    if (parsedDepth.error)
        return { text: parsedDepth.error, isError: true };
    const [{ blastRadiusIn }, { changedFiles, refExists }, { markdownReport, mermaidDiagram, textReport }] = await getBlastMod();
    const base = typeof args.base === 'string' && args.base.trim() ? args.base.trim() : undefined;
    if (base !== undefined && !refExists(root, base)) {
        return {
            text: `base ref "${base}" is not in this checkout — fetch enough history for the merge base`,
            isError: true,
        };
    }
    const diff = changedFiles(root, base);
    if (!diff) {
        return { text: `could not read a diff in ${root} — is this a git repository?`, isError: true };
    }
    const report = blastRadiusIn(w, contextDir, diff.files, diff.basis, parsedDepth.depth, { rootDir: root });
    const fmt = args.format === 'markdown' || args.format === 'mermaid' ? args.format : 'text';
    if (fmt === 'mermaid') {
        return { text: capMcpText(mermaidDiagram(report) ?? '%% no dependents to draw'), isError: false };
    }
    const text = fmt === 'markdown' ? markdownReport(report, { root }) : textReport(report);
    return { text: capMcpText(text), isError: false };
}

/** Tools whose whole job is to REPORT drift. Rebuilding first would make
 * `plexer_check_freshness` answer about a graph it just fixed, i.e. always "OK". */
const NO_REFRESH_TOOLS = new Set(['plexer_check_freshness']);

function extractCandidateAbsPath(args) {
    const raw = args?.file ?? args?.spans;
    const first = Array.isArray(raw) ? raw[0] : raw;
    if (typeof first !== 'string' || !first.trim())
        return null;
    const item = first.split(',')[0].trim();
    const colonMatch = item.match(/^((?:[A-Za-z]:)?[^:]+):/);
    const fileCandidate = colonMatch ? colonMatch[1] : item;
    if (!isAbsolute(fileCandidate))
        return null;
    const resolved = resolve(fileCandidate);
    if (existsSync(resolved))
        return dirname(resolved);
    const parent = dirname(resolved);
    return existsSync(parent) ? parent : null;
}

function ensureSeenMtimeState(seenSpans) {
    if (!seenSpans || typeof seenSpans !== 'object') return null;
    if (!seenSpans._seenMtimes) {
        Object.defineProperty(seenSpans, '_seenMtimes', {
            value: {},
            enumerable: false,
            configurable: true,
        });
    }
    return { seenSpans, seenMtimes: seenSpans._seenMtimes };
}

function stampMtimeForSpan(seenSpans, spanKey, rootDir) {
    const st = ensureSeenMtimeState(seenSpans);
    if (st && spanKey && rootDir) stampSeenMtime(st, spanKey, [rootDir]);
}

function invalidateDriftedSeenSpans(seenSpans, rootDir) {
    const st = ensureSeenMtimeState(seenSpans);
    if (!st || !rootDir) return;
    const dirs = [rootDir];
    for (const key of Object.keys(st.seenMtimes)) {
        invalidateSpanIfModified(st, key, dirs);
    }
}

function sessionSeenSpansFor(sessionState, targetRoot) {
    if (!sessionState || typeof sessionState !== 'object') return null;
    const key = tryRealpath(targetRoot);
    sessionState.seenSpansByRepo ??= {};
    if (sessionState.seenSpansByRepo[key]) return sessionState.seenSpansByRepo[key];
    if (Object.keys(sessionState.seenSpansByRepo).length === 0) {
        sessionState.seenSpans ??= {};
        sessionState.seenSpansByRepo[key] = sessionState.seenSpans;
        return sessionState.seenSpans;
    }
    sessionState.seenSpansByRepo[key] = {};
    return sessionState.seenSpansByRepo[key];
}

function recordSurvivingAskSpans(seenSpans, askResults, finalText, rawText, rootDir) {
    if (!seenSpans || !Array.isArray(askResults)) return;
    const wasTruncated = finalText !== rawText;
    const survivingHits = [];
    for (const r of askResults) {
        for (const h of r?.hits ?? []) {
            if (!h?.code || h.alreadySeen) continue;
            if (wasTruncated && h.pointer && !finalText.includes(h.pointer.split(',')[0])) continue;
            survivingHits.push(h);
        }
    }
    if (survivingHits.length === 0) return;
    recordRetrievalSpans(seenSpans, { hits: survivingHits });
    for (const h of survivingHits) {
        const parsed = parsePointerSpan(h.pointer);
        if (parsed) stampMtimeForSpan(seenSpans, parsed.file, rootDir);
    }
}

function applyReadSeenSpans(readResult, seenSpans, forceFull = false, rootDir = null) {
    if (!seenSpans || !Array.isArray(readResult?.blocks)) return;
    const st = ensureSeenMtimeState(seenSpans);
    for (const b of readResult.blocks) {
        if (!b || b.error || !b.file || !b.span) continue;
        if (st && rootDir) invalidateSpanIfModified(st, b.file, [rootDir]);
        const parsed = parsePointerSpan(`${b.file}:${b.span}`);
        if (!parsed) continue;
        if (!forceFull && isSpanCovered(seenSpans, parsed.file, parsed.start, parsed.end)) {
            b.code = `// [seen: ${parsed.file}:L${parsed.start}-L${parsed.end}; full:true]`;
        }
    }
}

function commitReadSeenSpans(readResult, seenSpans, forceFull, rootDir, finalText, rawText) {
    if (!seenSpans || !Array.isArray(readResult?.blocks)) return;
    const wasTruncated = finalText !== rawText;
    for (const b of readResult.blocks) {
        if (!b || b.error || !b.file || !b.span) continue;
        if (wasTruncated && !finalText.includes(b.file)) continue;
        const parsed = parsePointerSpan(`${b.file}:${b.span}`);
        if (!parsed) continue;
        if (forceFull || !isSpanCovered(seenSpans, parsed.file, parsed.start, parsed.end)) {
            mergeSpan(seenSpans, parsed.file, parsed.start, parsed.end);
            stampMtimeForSpan(seenSpans, parsed.file, rootDir);
        }
    }
}

function recordGrepShownSpans(seenSpans, results, finalText, rootDir) {
    if (!seenSpans || !Array.isArray(results) || !finalText) return;
    for (const res of results) {
        for (const g of res?.groups ?? []) {
            if (!g?.path || !Array.isArray(g.contextBlocks) || g.contextBlocks.length === 0) continue;
            if (!finalText.includes(g.path)) continue;
            for (const cb of g.contextBlocks) {
                const start = cb?.lines?.[0]?.line;
                const end = cb?.lines?.[cb.lines.length - 1]?.line;
                if (Number.isInteger(start) && Number.isInteger(end) && end >= start) {
                    mergeSpan(seenSpans, g.path, start, end);
                    stampMtimeForSpan(seenSpans, g.path, rootDir);
                }
            }
        }
    }
}

function isFilesystemRoot(p) {
    if (!p || typeof p !== 'string') return false;
    const c = tryRealpath(p);
    return c === parse(c).root;
}

function firstIndexedRoot(candidates, dirOverride, requireIndexed = true) {
    for (const raw of candidates) {
        if (!raw || isFilesystemRoot(raw)) continue;
        const resolved = nearestPlexerRoot(raw, dirOverride).root;
        if (isFilesystemRoot(resolved)) continue;
        if (!requireIndexed || hasPlexerIndex(resolved) || isAutoBuildableRepo(resolved)) return resolved;
    }
    return null;
}

function resolveMcpRoot(root, args, dirOverride, sessionState = null, getAgyRoots = null) {
    if (typeof args?.dir === 'string' && args.dir.trim())
        return nearestPlexerRoot(args.dir.trim(), dirOverride).root;
    if (dirOverride === undefined) {
        const fromAbs = firstIndexedRoot([extractCandidateAbsPath(args)], dirOverride, true);
        if (fromAbs) return fromAbs;
    }
    if (root && !isFilesystemRoot(root)) {
        const candidate = nearestPlexerRoot(root, dirOverride).root;
        if (!isFilesystemRoot(candidate) && (dirOverride !== undefined || hasPlexerIndex(candidate) || isAutoBuildableRepo(candidate)))
            return candidate;
    }
    const mcpRoots = Array.isArray(sessionState?.roots) ? sessionState.roots : [];
    const indexedMcp = firstIndexedRoot(mcpRoots, dirOverride, true) ?? firstIndexedRoot(mcpRoots, dirOverride, false);
    if (indexedMcp) return indexedMcp;
    const agyCandidates = getAgyRoots ? getAgyRoots() : [readAgyLastRepo(), ...resolveAgyWorkspaceDirs({})].filter(Boolean);
    const agyHit = firstIndexedRoot(agyCandidates, dirOverride, false);
    if (agyHit) return agyHit;
    return root ? nearestPlexerRoot(root, dirOverride).root : process.cwd();
}

function isInsideRoot(base, target) {
    if (!base || !target || isFilesystemRoot(base))
        return false;
    return isWithinRoot(target, base);
}

function isTrustedMcpTargetRoot(root, targetRoot, sessionState, getAgyRoots) {
    const startupRoot = root ? resolve(root) : '';
    const mcpRoots = Array.isArray(sessionState?.roots) ? sessionState.roots : [];
    const hasStartupRoot = Boolean(startupRoot && !isFilesystemRoot(startupRoot));
    const isTmpStartupWithMcpRoots = mcpRoots.length > 0 && startupRoot === resolve(tmpdir());
    const trustedViaStartup = hasStartupRoot && !isTmpStartupWithMcpRoots && isInsideRoot(startupRoot, targetRoot);
    const trustedViaMcp = mcpRoots.some((r) => isInsideRoot(r, targetRoot));
    if (hasStartupRoot || mcpRoots.length > 0) return trustedViaStartup || trustedViaMcp;
    return hasPlexerIndex(targetRoot) || getAgyRoots().some((d) => isInsideRoot(d, targetRoot));
}

function invalidateRefreshedMcpSpans(seenSpans, r) {
    if (!seenSpans || !r?.refreshed) return;
    for (const rel of [...(r.drift?.changed ?? []), ...(r.drift?.removed ?? [])]) {
        invalidateEditedSpans(seenSpans, rel, 1);
    }
    for (const ch of Array.isArray(r.children) ? r.children : []) {
        const childPrefix = ch?.child ? `${ch.child}/` : '';
        for (const rel of [...(ch?.drift?.changed ?? []), ...(ch?.drift?.removed ?? [])]) {
            invalidateEditedSpans(seenSpans, `${childPrefix}${rel}`, 1);
            invalidateEditedSpans(seenSpans, rel, 1);
        }
    }
}

export const CODE_MODE_TOOLS = [
    {
        name: 'plexer_batch',
        description: 'Run 1+ read/graph ops (ask|read|view|skeleton|callers|grep|map|blast|dossier) in one call.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
            type: 'object',
            properties: {
                ops: {
                    type: 'array',
                    description: 'list of { op, ...args }',
                    items: { type: 'object' },
                },
                dir: DIR_PROP,
            },
            required: ['ops'],
        },
    },
    {
        name: 'plexer_edit',
        description: 'AST-guarded symbol/range patch or cross-file rename in one call.',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['patch', 'rename'] },
                target: { type: 'string', description: 'file:symbol or file:Lx-Ly (patch)' },
                body: { type: 'string', description: 'replacement code (patch)' },
                delete: { type: 'boolean', description: 'explicitly delete target span when body is omitted (patch)' },
                old_name: { type: 'string', description: 'existing symbol (rename)' },
                new_name: { type: 'string', description: 'new symbol (rename)' },
                in: { type: 'string', description: 'path scope prefix' },
                dry_run: { type: 'boolean' },
                dir: DIR_PROP,
            },
            required: ['action'],
        },
    },
];

async function refreshMcpGraphBounded(targetRoot, ws, dirOverride, seenSpans) {
    const refreshPromise = ws
        ? ensureFreshChildren(targetRoot, ws.children, { contextDir: dirOverride, autoBuild: true })
        : ensureFreshGraphCoalesced(targetRoot, { contextDir: dirOverride, autoBuild: true });
    let timer = null;
    const bounded = await Promise.race([
        refreshPromise,
        new Promise((resolveTimeout) => {
            timer = setTimeout(() => resolveTimeout({ timedOut: true }), 200);
            if (typeof timer.unref === 'function') timer.unref();
        }),
    ]);
    if (timer) clearTimeout(timer);
    if (bounded?.timedOut) return null;
    invalidateRefreshedMcpSpans(seenSpans, bounded);
    return refreshNote(bounded);
}

const WORKSPACE_TOOL_DEPS = {
    NO_GRAPH,
    capMcpText,
    optIn,
    parseQueriesList,
    parsePositiveLimit,
    parseCommaOrArrayList,
    parsePatternList,
    parseMaxDirs,
    resolveTraceDepth,
    computeAskQueryBudgets,
    resolveGrepOptions,
    applyReadSeenSpans,
    commitReadSeenSpans,
    commitShownTargetSpans,
    recordSurvivingAskSpans,
    recordGrepShownSpans,
    runBlastOnRepo,
    callSingleTool,
    invalidateFreshness: invalidateMcpFreshnessCache,
    getAskMod,
    getReadSpansMod,
    getSkeletonMod,
    getTextHelpersMod,
    getGrepMods,
    getHistoryMod,
};

export async function callTool(root, name, args, dirOverride, sessionState = null) {
    if (!isPlexerMcpTool(name)) return { text: `unknown tool: ${name}`, isError: true };
    try {
        if (sessionState?.pendingRoots) await sessionState.pendingRoots;
        let cachedAgyRoots = null;
        const getAgyRoots = () => (cachedAgyRoots ??= [readAgyLastRepo(), ...resolveAgyWorkspaceDirs({})].filter(Boolean));
        const targetRoot = resolveMcpRoot(root, args, dirOverride, sessionState, getAgyRoots);
        if (isFilesystemRoot(targetRoot) || !isTrustedMcpTargetRoot(root, targetRoot, sessionState, getAgyRoots))
            return { text: NO_GRAPH, isError: true };
        const ws = readWorkspaceMeta(targetRoot, dirOverride);
        const seenSpans = sessionSeenSpansFor(sessionState, targetRoot);
        if (seenSpans) invalidateDriftedSeenSpans(seenSpans, targetRoot);
        const note = NO_REFRESH_TOOLS.has(name) ? null : await refreshMcpGraphBounded(targetRoot, ws, dirOverride, seenSpans);
        const fed = ws ? await callWorkspaceTool(targetRoot, dirOverride, name, args, seenSpans, WORKSPACE_TOOL_DEPS) : null;
        const res = fed ?? (await callSingleTool(targetRoot, name, args, dirOverride, seenSpans));
        return note ? { ...res, text: `${note}\n${res.text}` } : res;
    } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true };
    }
}

async function singleFindCode(root, args, dirOverride, seenSpans = null) {
    const queries = parseQueriesList(args.query ?? args.queries);
    if (queries.length === 0)
        return { text: 'plexer_find_code requires a query', isError: true };
    const parsedLimit = parsePositiveLimit(args.limit, queries.length > 1 ? 3 : 5);
    if (parsedLimit.error)
        return { text: parsedLimit.error, isError: true };
    const { limit } = parsedLimit;
    const { ask, formatAsk } = await getAskMod();
    const isFull = args.full === true;
    const { seenPointers, maxHitsToInline, maxSourceBytes } = computeAskQueryBudgets(queries.length, isFull);
    const results = [];
    const blocks = queries.map((q) => {
        const r = ask(root, q, {
            contextDir: dirOverride,
            limit,
            source: true,
            full: isFull,
            in: optIn(args),
            seenPointers,
            maxSourceBytes,
            maxHitsToInline,
        });
        const filtered = seenSpans && !isFull ? (applySeenSpansFilter(r, seenSpans)?.ask ?? r) : r;
        results.push(filtered);
        return formatAsk(filtered, { mcpMode: true }).trimEnd();
    });
    const rawText = `${blocks.join('\n\n')}\n`;
    const finalText = capMcpText(rawText);
    if (seenSpans) recordSurvivingAskSpans(seenSpans, results, finalText, rawText, root);
    return { text: finalText, isError: false };
}

async function singleTraceCalls(root, args, dirOverride, seenSpans = null) {
    const queries = parseCommaOrArrayList(args.symbol ?? args.file);
    if (queries.length === 0)
        return { text: 'plexer_trace_calls requires a symbol', isError: true };
    const parsedDepth = resolveTraceDepth(args.depth, 1);
    if (parsedDepth.error)
        return { text: parsedDepth.error, isError: true };
    const w = loadGraphCached(contextDirFor(root, dirOverride));
    if (!w)
        return { text: NO_GRAPH, isError: true };
    const inPrefix = optIn(args);
    const matches = [];
    const seenIds = new Set();
    for (const q of queries) {
        for (const m of resolveSymbol(w, q, inPrefix ? { in: inPrefix } : {})) {
            if (!seenIds.has(m.id)) {
                seenIds.add(m.id);
                matches.push(m);
            }
        }
    }
    if (matches.length === 0) {
        const { suggestNearTargets } = await getTextHelpersMod();
        const suggestions = [...new Set(queries.flatMap((q) => suggestNearTargets(w, q, inPrefix, 3)))].slice(0, 3);
        return { text: unknownSymbolText(queries.join(', '), suggestions), isError: true };
    }
    const { edgeWalk } = await getTraverseMod();
    const direction = args.direction === 'out' ? 'out' : 'in';
    const includeLinks = typeof args.links === 'boolean'
        ? args.links
        : (direction === 'in' || args.mode === 'impact');
    const { depth } = parsedDepth;
    const useSource = args.full === true ? true : args.source !== false;
    const text = await renderMatches(root, direction, depth > 1, matches, (m) => edgeWalk(w, m, direction, depth), w, useSource, args.full === true, seenSpans, includeLinks);
    return { text, isError: false };
}

async function singleFindAll(root, args, dirOverride, seenSpans = null) {
    const patterns = parsePatternList(args.pattern);
    if (patterns.length === 0)
        return { text: 'plexer_find_all requires a pattern', isError: true };
    const w = loadGraphCached(contextDirFor(root, dirOverride));
    if (!w)
        return { text: NO_GRAPH, isError: true };
    const [{ grepGraph }, { formatGrepResult, zeroHitNote }] = await getGrepMods();
    const { isFull, explicitContext, contextLines, perPatternBudget, ignoreCase, fixed } =
        resolveGrepOptions(args, patterns.length);
    const results = [];
    const chunks = patterns.map((pat) => {
        const result = grepGraph(w, root, pat, {
            ignoreCase,
            fixed,
            context: contextLines,
            source: contextLines > 0,
            in: optIn(args),
        });
        results.push(result);
        return result.totalHits === 0
            ? zeroHitNote(result)
            : formatGrepResult(result, {
                maxBytes: perPatternBudget,
                seenSpans: !isFull ? seenSpans : null,
                explicitContext,
            });
    });
    const finalText = capMcpText(chunks.join('\n\n'));
    if (seenSpans) recordGrepShownSpans(seenSpans, results, finalText, root);
    return { text: finalText, isError: false };
}

async function singleReadFolded(root, specs, args, dirOverride, seenSpans) {
    const { buildFoldedFileView } = await import('../ask/fold.js');
    const first = specs[0];
    const ci = first.lastIndexOf(':');
    const filePart = ci > 0 ? first.slice(0, ci) : first;
    const tgt = ci > 0 ? first.slice(ci + 1) : '';
    const isRange = /^L?\d+(?:-L?\d+)?$/i.test(tgt);
    const extraFocus = specs.slice(1).map((s) => (s.lastIndexOf(':') > 0 ? s.slice(s.lastIndexOf(':') + 1) : s));
    const folded = buildFoldedFileView(root, filePart, {
        contextDir: dirOverride,
        focus: isRange ? extraFocus : [tgt, ...extraFocus].filter(Boolean),
        lines: isRange ? tgt : undefined,
    });
    if (folded.error) return { text: folded.error, isError: true };
    const finalFoldText = capMcpText(folded.text, args.full === true ? 24000 : 12000);
    if (seenSpans && folded.file && Array.isArray(folded.expandedRanges)) {
        for (const [s, e] of folded.expandedRanges) {
            mergeSpan(seenSpans, folded.file, s, e);
        }
        stampMtimeForSpan(seenSpans, folded.file, root);
    }
    return { text: finalFoldText, isError: false };
}

async function singleRead(root, args, dirOverride, seenSpans) {
    const specs = parseCommaOrArrayList(args.spans ?? args.file);
    if (specs.length === 0) return { text: 'plexer_read requires spans', isError: true };
    if (args.fold === true) return singleReadFolded(root, specs, args, dirOverride, seenSpans);
    const { readSpans, formatReadSpans } = await getReadSpansMod();
    const isFull = args.full === true;
    const r = readSpans(root, specs, { contextDir: dirOverride, full: isFull, callers: args.include_callers === true });
    applyReadSeenSpans(r, seenSpans, isFull, root);
    const rawText = formatReadSpans(r);
    const text = isFull ? capMcpText(rawText, 24000) : capMcpText(rawText);
    commitReadSeenSpans(r, seenSpans, isFull, root, text, rawText);
    return {
        text,
        isError: r.blocks.length > 0 && r.blocks.every((b) => Boolean(b.error)),
    };
}

async function singleFileApi(root, args, dirOverride) {
    const files = parseCommaOrArrayList(args.file);
    if (files.length === 0) return { text: 'plexer_file_api requires a file', isError: true };
    const { skeleton, formatSkeleton } = await getSkeletonMod();
    const skelOpts = { contextDir: dirOverride, allMatches: Boolean(args.all_matches) };
    const results = files.map((f) => skeleton(root, f, skelOpts));
    const text = results.length === 1
        ? formatSkeleton(results[0])
        : `${results.map((r) => formatSkeleton(r).trimEnd()).join('\n\n')}\n`;
    const isError = results.every((r) => !r.entries?.length && Boolean(r.note || r.error));
    return { text: capMcpText(text), isError };
}

async function singleCheckFreshness(root, dirOverride) {
    const { checkGraph, formatGraphCheckReport } = await getCheckMod();
    const g = await checkGraph(root, { contextDir: dirOverride });
    return { text: formatGraphCheckReport(g), isError: false };
}

async function singleRepoMap(root, args, dirOverride) {
    const w = loadGraphCached(contextDirFor(root, dirOverride));
    if (!w) return { text: NO_GRAPH, isError: true };
    const [{ buildRepoMap, formatRepoMap }, { analyzeGitHistory }] = await Promise.all([
        getMapMod(),
        args.churn === true ? getHistoryMod() : Promise.resolve({}),
    ]);
    const map = buildRepoMap(w, {
        maxDirs: parseMaxDirs(args),
        gitHistory: args.churn === true ? analyzeGitHistory(root, contextDirFor(root, dirOverride)) : undefined,
    });
    return { text: formatRepoMap(map), isError: false };
}

const SINGLE_BATCH_OP_TO_TOOL = {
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
    freshness: 'plexer_check_freshness',
};

async function singleBatch(root, args, dirOverride, seenSpans) {
    const ops = Array.isArray(args.ops) ? args.ops.slice(0, 12) : [];
    if (ops.length === 0) return { text: 'plexer_batch requires a non-empty ops array', isError: true };
    const parts = [];
    let okCount = 0;
    for (const item of ops) {
        const op = String(item?.op || '').toLowerCase();
        if (op === 'dossier') {
            const { getOrBuildRepoDossier, formatRepoDossier } = await import('../context/dossier.js');
            parts.push(formatRepoDossier(getOrBuildRepoDossier(root, { contextDir: dirOverride })));
            okCount++;
            continue;
        }
        const mapped = SINGLE_BATCH_OP_TO_TOOL[op];
        if (!mapped) {
            parts.push(`[${op}] unsupported batch op`);
            continue;
        }
        const subArgs = { ...item };
        if (op === 'view') subArgs.fold = true;
        if (op === 'callees') subArgs.direction = 'out';
        const res = await callSingleTool(root, mapped, subArgs, dirOverride, seenSpans);
        if (!res.isError) okCount++;
        parts.push(res.text);
    }
    return { text: capMcpText(parts.join('\n\n'), 14000), isError: okCount === 0 };
}

async function singleEdit(root, args, dirOverride) {
    const action = String(args.action || '').toLowerCase();
    if (action === 'patch') {
        if (typeof args.body !== 'string' && args.delete !== true) {
            return {
                text: 'plexer_edit patch requires string `body` (or explicit `delete: true` to delete the target span)',
                isError: true,
            };
        }
        const { applyPlexerPatch } = await import('../edit/patch.js');
        const r = await applyPlexerPatch(root, args.target, {
            contextDir: dirOverride,
            body: typeof args.body === 'string' ? args.body : '',
            dryRun: args.dry_run === true,
        });
        if (r.ok && !r.dryRun) invalidateMcpFreshnessCache(root);
        return { text: r.ok ? `${r.dryRun ? '[dry-run] ' : ''}patched ${r.file} (${r.oldSpan})\n${r.diff}` : r.error, isError: !r.ok };
    }
    if (action === 'rename') {
        const { applyPlexerRename } = await import('../edit/rename.js');
        const r = await applyPlexerRename(root, args.old_name ?? args.oldName, args.new_name ?? args.newName, {
            contextDir: dirOverride,
            in: args.in,
            dryRun: args.dry_run === true,
        });
        if (r.ok && !r.dryRun) invalidateMcpFreshnessCache(root);
        return { text: r.ok ? r.summary : r.error, isError: !r.ok };
    }
    return { text: `unknown plexer_edit action "${action}" (expected patch|rename)`, isError: true };
}

const SINGLE_TOOL_HANDLERS = {
    plexer_find_code: (root, args, dirOverride, seenSpans) => singleFindCode(root, args, dirOverride, seenSpans),
    plexer_read: (root, args, dirOverride, seenSpans) => singleRead(root, args, dirOverride, seenSpans),
    plexer_file_api: (root, args, dirOverride) => singleFileApi(root, args, dirOverride),
    plexer_check_freshness: (root, _args, dirOverride) => singleCheckFreshness(root, dirOverride),
    plexer_trace_calls: (root, args, dirOverride, seenSpans) => singleTraceCalls(root, args, dirOverride, seenSpans),
    plexer_find_all: (root, args, dirOverride, seenSpans) => singleFindAll(root, args, dirOverride, seenSpans),
    plexer_repo_map: (root, args, dirOverride) => singleRepoMap(root, args, dirOverride),
    plexer_blast: (root, args, dirOverride) => runBlastOnRepo(root, dirOverride, args),
    plexer_health: (root, args, dirOverride) =>
        runSingleHealthTool(root, args, dirOverride, { noGraphMessage: NO_GRAPH, onMutate: invalidateMcpFreshnessCache }),
    plexer_batch: (root, args, dirOverride, seenSpans) => singleBatch(root, args, dirOverride, seenSpans),
    plexer_edit: (root, args, dirOverride) => singleEdit(root, args, dirOverride),
};

/** The single-graph path: every tool, answered from one repo's graph. */
function callSingleTool(root, name, args, dirOverride, seenSpans = null) {
    const handler = SINGLE_TOOL_HANDLERS[name];
    return handler ? handler(root, args, dirOverride, seenSpans) : { text: `unknown tool: ${name}`, isError: true };
}
