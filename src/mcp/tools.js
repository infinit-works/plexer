/**
 * MCP tools as pure functions over the Plexer engine (`src/mcp/tools.js`).
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, parse, resolve } from "node:path";
import { isFileLikeNode, isWithinRoot, tryRealpath } from "../util/fs.js";
import {
    applySeenSpansFilter, invalidateEditedSpans, invalidateSpanIfModified,
    isSpanCovered, mergeSpan, parsePointerSpan, recordRetrievalSpans, stampSeenMtime,
} from "../util/spans.js";
import { resolveAgyWorkspaceDirs } from "../hooks/agy/workspace-paths.js";
import { loadGraphCached } from "../context/graph-store.js";
import { ensureFreshChildren, ensureFreshGraph, refreshNote } from "../graph/refresh.js";
import { contextDirFor } from "../context/node-file.js";
import { resolveSymbol } from "../context/symbol-query.js";
import { parseWalkDepth } from "../graph/traverse.js";
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from "../graph/root.js";
import { readWorkspaceMeta } from "../context/workspace-path.js";
import { readAgyLastRepo } from "../hooks/session.js";
import { isPlexerMcpTool } from "./tool-names.js";
import { capMcpBytes, HEALTH_MCP_ACTIONS, HEALTH_MCP_FORMATS, runSingleHealthTool, validateReadOnlyBatchHealthOp } from "./health-tool.js";
import { callWorkspaceTool } from "./workspace-tools.js";
import { poolTextBlocks } from "../util/truncate.js";

const MOD_PATHS = {
    ask: "../ask/ask.js",
    readSpans: "../ask/read-spans.js",
    skeleton: "../ask/skeleton.js",
    textHelpers: "../ask/text-helpers.js",
    explore: "../graph/explore.js",
    traverse: "../graph/traverse.js",
    traverseCli: "../graph/traverse-cli.js",
    testLinks: "../context/test-links.js",
    spans: "../util/spans.js",
    check: "../graph/check.js",
    blast: ["../blast/blast.js", "../blast/diff.js", "../blast/render.js"],
    grep: ["../search/grep.js", "../search/grep-cli.js"],
    map: "../graph/map.js",
    history: "../storage/git-history.js",
};
const _mods = {};
const importMod = (k) => (_mods[k] ??= Array.isArray(MOD_PATHS[k]) ? Promise.all(MOD_PATHS[k].map((p) => import(p))) : import(MOD_PATHS[k]));

const NO_GRAPH = "no graph found — run `plexer build` first";
const MCP_HARD_MAX_BYTES = 8800;
const freshnessInFlight = new Map();

export function invalidateMcpFreshnessCache(repoRoot = null) {
    if (!repoRoot) { freshnessInFlight.clear(); return; }
    const prefix = `${resolve(repoRoot)}::`;
    for (const k of freshnessInFlight.keys()) if (k.startsWith(prefix)) freshnessInFlight.delete(k);
}

async function ensureFreshGraphCoalesced(targetRoot, opts = {}) {
    const key = `${resolve(targetRoot)}::${contextDirFor(targetRoot, opts.contextDir)}`;
    const inflight = freshnessInFlight.get(key);
    if (inflight) return inflight;
    const p = ensureFreshGraph(targetRoot, opts).finally(() => {
        if (freshnessInFlight.get(key) === p) freshnessInFlight.delete(key);
    });
    freshnessInFlight.set(key, p);
    return p;
}

export const capMcpText = (text, maxBytes = MCP_HARD_MAX_BYTES) => capMcpBytes(text, maxBytes ?? MCP_HARD_MAX_BYTES);
const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const HEALTH_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const EDIT_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const STR = { type: "string" }, NUM = { type: "number" }, BOOL = { type: "boolean" };
const prop = (type, description, extra) => ({ ...(type ? { type } : {}), ...(description ? { description } : {}), ...extra });
const mkTool = (name, description, properties, required = null, annotations = READ_ONLY_ANNOTATIONS) => ({
    name, description, ...(annotations ? { annotations } : {}),
    inputSchema: { type: "object", properties, ...(required ? { required } : {}) },
});

export const TOOLS = [
    mkTool("plexer_explore", "Start here. How X works, how X reaches Y, or everything about one symbol: source, call paths, further places.", {
        query: prop("string", "question or symbol names"), dir: STR,
    }, ["query"]),
    mkTool("plexer_find_code", "Short ranked list of symbols with <n>: source.", {
        query: prop(null, 'query, ";"-split, or string[]'), limit: NUM,
        full: prop("boolean", "80L/hit"), in: prop("string", "path prefix"), dir: STR,
    }, ["query"]),
    mkTool("plexer_read", "Read file:Lx-Ly, file:symbol, or file spans (<n>: lines).", {
        spans: prop(null, "file:Lx-Ly|Lx|symbol|file (csv/array)"), full: prop("boolean", "repeat source, up to 24 KB"),
        fold: prop("boolean", "AST-fold siblings"), include_callers: prop("boolean", "cross-file callers"),
        hashes: prop("boolean", "prefix lines with 2-hex content hash anchors"), dir: STR,
    }, ["spans"]),
    mkTool("plexer_file_api", "Signatures + spans for file(s).", {
        file: prop(null, "path(s) or basename(s) (csv/array)"), all_matches: BOOL, dir: STR,
    }, ["file"]),
    mkTool("plexer_check_freshness", "Check graph sync with working tree.", { dir: STR }),
    mkTool("plexer_trace_calls", 'Call/ref/import edges (depth 2|"all" for renames).', {
        symbol: prop(null, "name, Type.method, path:sym, or path (csv/array)"),
        direction: prop("string", null, { enum: ["in", "out"] }), depth: prop(null, '1, N, or "all"'),
        links: prop("boolean", "include doc/manifest/workflow/asset links (default true for direction=in)"),
        source: BOOL, full: BOOL, in: STR, dir: STR,
    }, ["symbol"]),
    mkTool("plexer_find_all", "Regex/literal grep grouped by symbol.", {
        pattern: prop(null, "pattern(s) or literal(s)"), in: STR, ignore_case: BOOL,
        fixed: prop("boolean", "literal"), context: NUM, source: BOOL, full: BOOL, dir: STR,
    }, ["pattern"]),
    mkTool("plexer_repo_map", "Directory hubs and hotspots.", { max_dirs: NUM, churn: BOOL, dir: STR }),
    mkTool("plexer_blast", "Git diff blast radius: callers and tests.", {
        base: prop("string", "git ref"), depth: prop(null, 'hops or "all"'),
        format: prop("string", null, { enum: ["text", "markdown", "mermaid"] }), dir: STR,
    }),
    mkTool("plexer_health", "Codebase health: scan, check, tree, fix, review, trend, next.", {
        action: prop("string", null, { enum: HEALTH_MCP_ACTIONS }), format: prop("string", null, { enum: HEALTH_MCP_FORMATS }),
        path: STR, in: STR, subdir: STR, target: STR, only: STR, base: STR, diff: BOOL, fail_on: STR,
        top: NUM, summary: BOOL, save: BOOL, stateless: BOOL, depth: NUM, sort: STR, detail: BOOL,
        rule: STR, apply: BOOL, dry_run: BOOL, prepare: BOOL, lens: STR, importFile: STR, dir: STR,
        options: prop("object", "Extra action flags."),
    }, null, HEALTH_ANNOTATIONS),
];

const MAX_BATCH_OPS = 12;
export const CODE_MODE_TOOLS = [
    mkTool("plexer_batch", "Batch reads within 14 KB. Use {op,...args}: explore(query), ask(query), read/view(spans: ['file:sym','file:L1-L9']), skeleton(file), callers/callees(symbol), trace(target), grep(pattern), map, blast, dossier, health, freshness.", {
        ops: prop("array", null, { minItems: 1, maxItems: MAX_BATCH_OPS, items: { type: "object" } }), dir: STR,
    }, ["ops"]),
    mkTool("plexer_edit", "AST-guarded patch, rename, or move.", {
        action: prop("string", null, { enum: ["patch", "rename", "move"] }),
        target: prop("string", "file:sym|Lx-Ly"), body: prop("string", "code (patch)"),
        mode: prop("string", null, { enum: ["replace", "insert_before", "insert_after", "delete"] }),
        insert_before: BOOL, insert_after: BOOL, delete: BOOL,
        lsp: BOOL, strict_lsp: BOOL,
        old_name: prop("string", "rename from"), new_name: prop("string", "rename to"),
        from: prop("string", "move src"), to: prop("string", "move dst"),
        in: prop("string", "path scope"), dry_run: BOOL, dir: STR,
    }, ["action"], EDIT_ANNOTATIONS),
];

const optIn = (args) => (typeof args.in === "string" && args.in ? args.in : undefined);
const resolveTraceDepth = (raw, def = 1) => {
    const d = parseWalkDepth(raw, def);
    return Number.isNaN(d) ? { error: `invalid depth "${raw}" — expected a positive integer or "all"` } : { depth: d };
};
const parseMaxDirs = (args) => (typeof args.max_dirs === "number" && Number.isFinite(args.max_dirs) && args.max_dirs > 0 ? args.max_dirs : undefined);
const parsePositiveLimit = (raw, fallback) => {
    if (raw == null) return { limit: fallback };
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 ? { limit: Math.min(n, 100) } : { error: "limit must be a positive integer" };
};
const toArray = (raw) => (Array.isArray(raw) ? raw : raw != null ? [raw] : []);
const parseQueriesList = (raw) => toArray(raw).flatMap((q) => {
    const str = String(q ?? "").trim();
    if (!str) return [];
    if (!str.includes(";")) return [str];
    const parts = str.split(";").map((s) => s.trim()).filter(Boolean);
    return parts.length >= 2 && parts.every((p) => p.split(/\s+/).length >= 2) ? parts : [str];
}).filter(Boolean);
const parseCommaOrArrayList = (raw) => toArray(raw).flatMap((x) => String(x ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const parsePatternList = (raw) => toArray(raw).map((p) => String(p ?? "")).filter(Boolean);

function ensureSeenMtimeState(seenSpans) {
    if (!seenSpans || typeof seenSpans !== "object") return null;
    if (!seenSpans._seenMtimes) Object.defineProperty(seenSpans, "_seenMtimes", { value: {}, enumerable: false, configurable: true });
    if (!seenSpans._seenVersions) Object.defineProperty(seenSpans, "_seenVersions", { value: {}, enumerable: false, configurable: true });
    return { seenSpans, seenMtimes: seenSpans._seenMtimes, seenVersions: seenSpans._seenVersions };
}

function ensureReadDeltaState(seenSpans) {
    if (!seenSpans || typeof seenSpans !== "object") return null;
    if (!seenSpans._readSnapshots) Object.defineProperty(seenSpans, "_readSnapshots", { value: {}, enumerable: false, configurable: true });
    if (!seenSpans._readTurnState) Object.defineProperty(seenSpans, "_readTurnState", { value: { turn: 0 }, enumerable: false, configurable: true });
    return { readSnapshots: seenSpans._readSnapshots, turnState: seenSpans._readTurnState };
}

function recordMergedSpan(seenSpans, file, start, end, rootDir) {
    mergeSpan(seenSpans, file, start, end);
    const st = ensureSeenMtimeState(seenSpans);
    if (st && file && rootDir) stampSeenMtime(st, file, [rootDir]);
}

function sessionSeenSpansFor(sessionState, targetRoot) {
    if (!sessionState || typeof sessionState !== "object") return null;
    const key = tryRealpath(targetRoot) ?? resolve(String(targetRoot ?? ""));
    sessionState.seenSpansByRepo ??= {};
    if (sessionState.seenSpansByRepo[key]) return sessionState.seenSpansByRepo[key];
    return (sessionState.seenSpansByRepo[key] = Object.keys(sessionState.seenSpansByRepo).length === 0 ? (sessionState.seenSpans ??= {}) : {});
}

// Only delivered source can suppress a later read or serve as a delta baseline.
function cappedResult(raw, maxBytes, isError, onDelivered) {
    const text = capMcpText(raw, maxBytes);
    return { text, isError, onDelivered: text === raw ? onDelivered : undefined };
}

function commitShownTargetSpans(seenSpans, shownTargetSpans, root) {
    if (!seenSpans || !shownTargetSpans) return;
    for (const sp of shownTargetSpans) {
        recordMergedSpan(seenSpans, sp.file, sp.start, sp.end, root);
    }
}

function computeAskQueryBudgets(queryCount, isFull) {
    return {
        seenPointers: queryCount > 1 ? new Set() : undefined,
        maxHitsToInline: !isFull && queryCount > 1 ? 1 : undefined,
        maxSourceBytes: isFull
            ? (queryCount > 1 ? Math.max(800, Math.floor(6000 / queryCount)) : undefined)
            : (queryCount > 2 ? Math.max(420, Math.floor(3600 / queryCount)) : (queryCount > 1 ? 1800 : 3800)),
    };
}

function resolveGrepOptions(args, patternCount) {
    const isFull = args.full === true;
    const hasNumCtx = typeof args.context === "number" && Number.isFinite(args.context);
    const contextLines = hasNumCtx ? Math.max(0, Math.min(50, Math.trunc(args.context))) : (args.source === false ? 0 : (isFull ? 4 : 2));
    return {
        isFull, explicitContext: isFull || (hasNumCtx && args.context > 2), contextLines,
        perPatternBudget: patternCount >= 2 ? Math.max(900, Math.floor((isFull ? 8600 : 4800) / patternCount)) : (isFull ? 4800 : 3600),
        ignoreCase: typeof args.ignore_case === "boolean" ? args.ignore_case : undefined,
        fixed: typeof args.fixed === "boolean" ? args.fixed : undefined,
    };
}

function appendTransitiveArtifactLinksToBlock(block, symbol, direction, graph, collectLinks) {
    if (direction !== "in" || !graph || !collectLinks || !symbol?.id) return block;
    const targetIds = new Set([symbol.id]);
    if (isFileLikeNode(symbol)) {
        for (const n of (graph._nodesByPath?.get(symbol.path) ?? (graph.nodes ?? []).filter((x) => x.path === symbol.path))) {
            if (!isFileLikeNode(n)) targetIds.add(n.id);
        }
    } else if (symbol.path) targetIds.add(symbol.path);
    const entries = [], seen = new Set();
    for (const l of collectLinks(graph, targetIds)) {
        const isOut = l.direction === "out";
        const ep = isOut ? (l.targetNode?.path ?? l.target) : (l.sourceNode?.path ?? l.source);
        if (!ep) continue;
        const entry = `${ep}${!isOut && Array.isArray(l.sites) && l.sites.length ? `:L${l.sites[0]}` : ""}`;
        if (seen.has(entry) || block.includes(ep)) continue;
        seen.add(entry); entries.push(entry);
        if (entries.length >= 6) break;
    }
    if (entries.length === 0) return block;
    if (block.includes("  referenced by docs/configs: ")) return block.replace(/(\n  referenced by docs\/configs: [^\n]+)/, `$1, ${entries.join(", ")}`);
    return `${block}\n  referenced by docs/configs: ${entries.join(", ")}`;
}

async function renderMatches(root, opts) {
    const { direction, showDepth, matches, hitsFor, graph, withSource = false, full = false, seenSpans = null, includeLinks = false } = opts;
    const [{ fileReader }, { linkTestsForGraph }, { renderMatchBlock }, { collectTransitiveIncomingArtifactLinks }] = await Promise.all([
        importMod("spans"), importMod("testLinks"), importMod("traverseCli"), importMod("traverse"),
    ]);
    const read = fileReader(root), testLinks = graph ? linkTestsForGraph(graph) : null;
    const seenSourceIds = new Set(), shownTargetSpans = seenSpans ? [] : null;
    const maxCap = full ? MCP_HARD_MAX_BYTES : Math.min(MCP_HARD_MAX_BYTES, matches.length > 1 ? 5600 : 3800);
    const maxBytesPerSymbol = matches.length > 1 ? Math.max(1100, Math.floor(maxCap / matches.length)) : (full ? 8000 : 3800);
    let totalBytes = 0;
    const rendered = matches.map((m) => {
        const remaining = matches.length > 1 ? Math.max(0, maxCap - totalBytes) : maxBytesPerSymbol;
        const sourceBudget = { bytes: 0, maxBytes: Math.min(maxBytesPerSymbol, remaining) };
        let block = renderMatchBlock(m, hitsFor(m), direction, showDepth, matches.length, read, {
            source: withSource && remaining > 0, full, links: includeLinks, transitive: true,
            seenSourceIds, seenSpans: !full ? seenSpans : null, shownTargetSpans, sourceBudget, graph, testLinks,
        });
        if (includeLinks) block = appendTransitiveArtifactLinksToBlock(block, m, direction, graph, collectTransitiveIncomingArtifactLinks);
        totalBytes += sourceBudget.bytes;
        return block;
    }).join("\n\n");
    return cappedResult(rendered, MCP_HARD_MAX_BYTES, false, () => commitShownTargetSpans(seenSpans, shownTargetSpans, root));
}

async function runBlastOnRepo(root, dirOverride, args) {
    const contextDir = contextDirFor(root, dirOverride), w = loadGraphCached(contextDir);
    if (!w) return { text: NO_GRAPH, isError: true };
    const parsedDepth = resolveTraceDepth(args.depth, 2);
    if (parsedDepth.error) return { text: parsedDepth.error, isError: true };
    const [{ blastRadiusIn, warmBlastGrammars }, { changedFiles, refExists }, { markdownReport, mermaidDiagram, textReport }] = await importMod("blast");
    const base = typeof args.base === "string" && args.base.trim() ? args.base.trim() : undefined;
    if (base !== undefined && !refExists(root, base)) return { text: `base ref "${base}" is not in this checkout — fetch enough history for the merge base`, isError: true };
    const diff = changedFiles(root, base);
    if (!diff) return { text: `could not read a diff in ${root} — is this a git repository?`, isError: true };
    await warmBlastGrammars(diff.files, w);
    const report = blastRadiusIn(w, contextDir, diff.files, diff.basis, parsedDepth.depth, { rootDir: root, baseRef: diff.baseRef });
    const fmt = args.format === "markdown" || args.format === "mermaid" ? args.format : "text";
    if (fmt === "mermaid") return { text: capMcpText(mermaidDiagram(report) ?? "%% no dependents to draw"), isError: false };
    return { text: capMcpText(fmt === "markdown" ? markdownReport(report, { root }) : textReport(report)), isError: false };
}

function recordSurvivingAskSpans(seenSpans, askResults, rootDir) {
    if (!seenSpans || !Array.isArray(askResults)) return;
    const surviving = [];
    for (const r of askResults) for (const h of r?.hits ?? []) {
        if (h?.code && !h.alreadySeen) surviving.push(h);
    }
    if (surviving.length === 0) return;
    recordRetrievalSpans(seenSpans, { hits: surviving });
    const st = ensureSeenMtimeState(seenSpans);
    if (st && rootDir) for (const h of surviving) { const p = parsePointerSpan(h.pointer); if (p) stampSeenMtime(st, p.file, [rootDir]); }
}

function applyReadSeenSpans(readResult, seenSpans, forceFull = false, rootDir = null) {
    if (!seenSpans || !Array.isArray(readResult?.blocks)) return;
    const st = ensureSeenMtimeState(seenSpans);
    for (const b of readResult.blocks) {
        if (!b || b.error || !b.file || !b.span || b.isDelta) continue;
        if (st && rootDir) invalidateSpanIfModified(st, b.file, [rootDir]);
        const p = parsePointerSpan(`${b.file}:${b.span}`);
        if (p && !forceFull && isSpanCovered(seenSpans, p.file, p.start, p.end, 1)) b.code = `// [seen: ${p.file}:L${p.start}-L${p.end}; full:true]`;
    }
}

function commitReadSeenSpans(readResult, seenSpans, forceFull, rootDir) {
    if (!seenSpans || !Array.isArray(readResult?.blocks)) return;
    for (const b of readResult.blocks) {
        if (!b || b.error || !b.file || !b.span) continue;
        const p = parsePointerSpan(`${b.file}:${b.span}`);
        if (p && (forceFull || !isSpanCovered(seenSpans, p.file, p.start, p.end, 1))) recordMergedSpan(seenSpans, p.file, p.start, p.end, rootDir);
    }
}

function recordGrepShownSpans(seenSpans, groups, rootDir) {
    if (!seenSpans) return;
    for (const g of groups) {
        for (const cb of g.contextBlocks) {
            const s = cb?.lines?.[0]?.line, e = cb?.lines?.[cb.lines.length - 1]?.line;
            if (Number.isInteger(s) && Number.isInteger(e) && e >= s) recordMergedSpan(seenSpans, g.path, s, e, rootDir);
        }
    }
}

function intactPrefixBlockCount(blocks, deliveredText, sep = "\n\n") {
    let offset = 0;
    let count = 0;
    for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        if (i > 0) {
            if (!deliveredText.startsWith(sep, offset)) break;
            offset += sep.length;
        }
        if (!deliveredText.startsWith(block, offset)) break;
        offset += block.length;
        count++;
    }
    return count;
}

async function runAskBatch(root, args, seenSpans, runQuery, formatOpts) {
    const queries = parseQueriesList(args.query ?? args.queries);
    if (queries.length === 0) return { text: "plexer_find_code requires a query", isError: true };
    const defaultLimit = queries.length >= 4 ? 1 : (queries.length > 1 ? 3 : 5);
    const parsedLimit = parsePositiveLimit(args.limit, defaultLimit);
    if (parsedLimit.error) return { text: parsedLimit.error, isError: true };
    const { formatAsk } = await importMod("ask");
    const isFull = args.full === true, budgets = computeAskQueryBudgets(queries.length, isFull), results = [];
    const blocks = queries.map((q) => {
        const r = runQuery(q, { limit: parsedLimit.limit, source: true, full: isFull, in: optIn(args), ...budgets });
        const filtered = seenSpans && !isFull ? (applySeenSpansFilter(r, seenSpans)?.ask ?? r) : r;
        results.push(filtered);
        return formatAsk(filtered, formatOpts).trimEnd();
    });
    const raw = `${blocks.join("\n\n")}\n`;
    const text = capMcpText(raw, MCP_HARD_MAX_BYTES);
    const deliveredCount = text === raw ? results.length : intactPrefixBlockCount(blocks, text, "\n\n");
    return {
        text,
        isError: false,
        onDelivered: deliveredCount > 0
            ? () => recordSurvivingAskSpans(seenSpans, results.slice(0, deliveredCount), root)
            : undefined,
    };
}

async function runGrepBatch(root, args, seenSpans, runPattern) {
    const patterns = parsePatternList(args.pattern);
    if (patterns.length === 0) return { text: "plexer_find_all requires a pattern", isError: true };
    const [, { formatGrepResult, zeroHitNote }] = await importMod("grep");
    const { isFull, explicitContext, contextLines, perPatternBudget, ignoreCase, fixed } = resolveGrepOptions(args, patterns.length);
    const groupsByChunk = [];
    const chunks = patterns.map((pat) => {
        const chunkGroups = [];
        const { result, coverage } = runPattern(pat, { ignoreCase, fixed, context: contextLines, source: contextLines > 0, in: optIn(args) });
        const text = result.totalHits === 0 ? zeroHitNote(result) : formatGrepResult(result, { maxBytes: perPatternBudget, seenSpans: !isFull ? seenSpans : null, explicitContext, shownGroups: chunkGroups });
        groupsByChunk.push(chunkGroups);
        return coverage ? `${text}\n${coverage}` : text;
    });
    const raw = chunks.join("\n\n");
    const text = capMcpText(raw, MCP_HARD_MAX_BYTES);
    const deliveredCount = text === raw ? chunks.length : intactPrefixBlockCount(chunks, text, "\n\n");
    return {
        text,
        isError: false,
        onDelivered: deliveredCount > 0
            ? () => recordGrepShownSpans(seenSpans, groupsByChunk.slice(0, deliveredCount).flat(), root)
            : undefined,
    };
}

async function runBatchOps(args, { opMap, dispatch, unsupportedText }) {
    const ops = Array.isArray(args.ops) ? args.ops : [];
    if (ops.length === 0) return { text: "plexer_batch requires a non-empty ops array", isError: true };
    if (ops.length > MAX_BATCH_OPS) return { text: `plexer_batch accepts at most ${MAX_BATCH_OPS} ops`, isError: true };
    const parts = [], deliveries = [];
    const failed = [];
    let rejectedMutating = false;
    for (const item of ops) {
        const op = String(item?.op || "").toLowerCase();
        const mapped = Object.hasOwn(opMap, op) && opMap[op];
        const reject = (text) => { failed.push(parts.length + 1); parts.push(text); };
        if (!mapped) { reject(`[${op}] ${unsupportedText}`); continue; }
        let subArgs = { ...item };
        if (op === "health") {
            const guard = validateReadOnlyBatchHealthOp(subArgs);
            if (!guard.ok) { rejectedMutating = true; reject(guard.error); continue; }
            subArgs = guard.safeArgs;
        }
        if (op === "view") subArgs.fold = true;
        if (op === "callees") subArgs.direction = "out";
        try {
            const res = await dispatch(op, mapped, subArgs);
            if (!res || res.isError) {
                reject(res?.text || `[${op}] unavailable in workspace mode`);
                continue;
            }
            deliveries[parts.length] = res?.onDelivered;
            parts.push(res.text);
        } catch (err) {
            reject(`[${op}] ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    const summary = failed.length ? `[plexer] ${failed.length} of ${ops.length} operations failed (steps ${failed.join(", ")})\n\n` : "";
    const shown = poolTextBlocks(parts, 14000 - Buffer.byteLength(summary), { footer: "… [truncated in batch, narrow the request]" });
    for (let i = 0; i < shown.length; i++) if (shown[i] === parts[i]) deliveries[i]?.();
    return { text: summary + shown.join("\n\n"), isError: failed.length === ops.length || rejectedMutating };
}

const isFilesystemRoot = (p) => { if (!p || typeof p !== "string") return false; const c = tryRealpath(p); return c === parse(c).root; };
const isInsideRoot = (base, target) => Boolean(base && target && !isFilesystemRoot(base) && isWithinRoot(target, base));

function firstIndexedRoot(candidates, dirOverride, requireIndexed = true) {
    for (const raw of candidates) {
        if (!raw || isFilesystemRoot(raw)) continue;
        const resolved = nearestPlexerRoot(raw, dirOverride).root;
        if (!isFilesystemRoot(resolved) && (!requireIndexed || hasPlexerIndex(resolved) || isAutoBuildableRepo(resolved))) return resolved;
    }
    return null;
}

function resolveMcpRoot(root, args, dirOverride, sessionState = null, getAgyRoots = null) {
    if (typeof args?.dir === "string" && args.dir.trim()) return nearestPlexerRoot(args.dir.trim(), dirOverride).root;
    if (dirOverride === undefined) {
        const first = Array.isArray(args?.file ?? args?.spans) ? (args.file ?? args.spans)[0] : (args?.file ?? args?.spans);
        if (typeof first === "string" && first.trim()) {
            const item = first.split(",")[0].trim();
            const fc = item.match(/^((?:[A-Za-z]:)?[^:]+):/)?.[1] ?? item;
            if (isAbsolute(fc)) {
                const abs = resolve(fc), dirCand = existsSync(abs) ? dirname(abs) : (existsSync(dirname(abs)) ? dirname(abs) : null);
                const fromAbs = firstIndexedRoot([dirCand], dirOverride, true);
                if (fromAbs) return fromAbs;
            }
        }
    }
    if (root && !isFilesystemRoot(root)) {
        const cand = nearestPlexerRoot(root, dirOverride).root;
        if (!isFilesystemRoot(cand) && (dirOverride !== undefined || hasPlexerIndex(cand) || isAutoBuildableRepo(cand))) return cand;
    }
    const mcpRoots = Array.isArray(sessionState?.roots) ? sessionState.roots : [];
    const hit = firstIndexedRoot(mcpRoots, dirOverride, true) ?? firstIndexedRoot(mcpRoots, dirOverride, false)
        ?? firstIndexedRoot(getAgyRoots ? getAgyRoots() : [readAgyLastRepo(), ...resolveAgyWorkspaceDirs({})].filter(Boolean), dirOverride, false);
    return hit ?? (root ? nearestPlexerRoot(root, dirOverride).root : process.cwd());
}

function isTrustedMcpTargetRoot(root, targetRoot, sessionState, getAgyRoots) {
    const startupRoot = root ? resolve(root) : "", mcpRoots = Array.isArray(sessionState?.roots) ? sessionState.roots : [];
    const hasStartup = Boolean(startupRoot && !isFilesystemRoot(startupRoot));
    const tmpWithMcp = mcpRoots.length > 0 && startupRoot === resolve(tmpdir());
    if (hasStartup || mcpRoots.length > 0) return (hasStartup && !tmpWithMcp && isInsideRoot(startupRoot, targetRoot)) || mcpRoots.some((r) => isInsideRoot(r, targetRoot));
    if (process.env.PLEXER_MCP_TRUST_INDEXED !== "1") return false;
    return hasPlexerIndex(targetRoot) || getAgyRoots().some((d) => isInsideRoot(d, targetRoot));
}

async function refreshMcpGraphBounded(targetRoot, ws, dirOverride, seenSpans) {
    const p = (ws ? ensureFreshChildren(targetRoot, ws.children, { contextDir: dirOverride, autoBuild: true }) : ensureFreshGraphCoalesced(targetRoot, { contextDir: dirOverride, autoBuild: true })).catch((err) => {
        if (process.env.PLEXER_DEBUG) process.stderr.write(`[plexer mcp] refresh failed: ${err instanceof Error ? err.message : String(err)}\n`);
        return null;
    });
    let timer = null;
    const bounded = await Promise.race([p, new Promise((res) => { timer = setTimeout(() => res({ timedOut: true }), 200); })]);
    if (timer) clearTimeout(timer);
    if (!bounded || bounded.timedOut) return "[plexer] Graph freshness unverified. Refresh " + (bounded ? "timed out." : "failed.");
    if (seenSpans && bounded.refreshed) {
        for (const rel of [...(bounded.drift?.changed ?? []), ...(bounded.drift?.removed ?? [])]) invalidateEditedSpans(seenSpans, rel, 1);
        for (const ch of Array.isArray(bounded.children) ? bounded.children : []) {
            const pref = ch?.child ? `${ch.child}/` : "";
            for (const rel of [...(ch?.drift?.changed ?? []), ...(ch?.drift?.removed ?? [])]) {
                invalidateEditedSpans(seenSpans, `${pref}${rel}`, 1);
                invalidateEditedSpans(seenSpans, rel, 1);
            }
        }
    }
    return refreshNote(bounded);
}

const WORKSPACE_TOOL_DEPS = {
    NO_GRAPH, capMcpText, optIn, parseCommaOrArrayList, parseMaxDirs, resolveTraceDepth,
    cappedResult, singleRead, finishRead, commitShownTargetSpans, runAskBatch, runGrepBatch,
    runBatchOps, runBlastOnRepo, callSingleTool, invalidateFreshness: invalidateMcpFreshnessCache, importMod,
};

export async function callTool(root, name, args, dirOverride, sessionState = null) {
    if (!isPlexerMcpTool(name)) return { text: `unknown tool: ${name}`, isError: true };
    try {
        if (sessionState?.pendingRoots) await sessionState.pendingRoots;
        let cachedAgyRoots = null;
        const getAgyRoots = () => (cachedAgyRoots ??= [readAgyLastRepo(), ...resolveAgyWorkspaceDirs({})].filter(Boolean));
        const targetRoot = resolveMcpRoot(root, args, dirOverride, sessionState, getAgyRoots);
        if (isFilesystemRoot(targetRoot) || !isTrustedMcpTargetRoot(root, targetRoot, sessionState, getAgyRoots)) return { text: NO_GRAPH, isError: true };
        const ws = readWorkspaceMeta(targetRoot, dirOverride);
        const seenSpans = sessionSeenSpansFor(sessionState, targetRoot);
        const deltaState = ensureReadDeltaState(seenSpans);
        if (deltaState) deltaState.turnState.turn += 1;
        const st = ensureSeenMtimeState(seenSpans);
        if (st) {
            const dirs = [targetRoot];
            for (const key of Object.keys(st.seenMtimes)) {
                if (!Object.hasOwn(seenSpans, key)) {
                    delete st.seenMtimes[key];
                    delete st.seenVersions[key];
                }
                else invalidateSpanIfModified(st, key, dirs);
            }
        }
        const note = name === "plexer_check_freshness" ? null : await refreshMcpGraphBounded(targetRoot, ws, dirOverride, seenSpans);
        const { onDelivered, ...res } = (ws ? await callWorkspaceTool(targetRoot, dirOverride, name, args, seenSpans, WORKSPACE_TOOL_DEPS) : null)
            ?? (await callSingleTool(targetRoot, name, args, dirOverride, seenSpans));
        onDelivered?.();
        return note ? { ...res, text: `${note}\n${res.text}` } : res;
    } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true };
    }
}

async function singleTraceCalls(root, args, dirOverride, seenSpans = null) {
    const queries = parseCommaOrArrayList(args.symbol ?? args.file);
    if (queries.length === 0) return { text: "plexer_trace_calls requires a symbol", isError: true };
    const parsedDepth = resolveTraceDepth(args.depth, 1);
    if (parsedDepth.error) return { text: parsedDepth.error, isError: true };
    const w = loadGraphCached(contextDirFor(root, dirOverride));
    if (!w) return { text: NO_GRAPH, isError: true };
    const inPrefix = optIn(args), matches = [], seenIds = new Set();
    for (const q of queries) for (const m of resolveSymbol(w, q, inPrefix ? { in: inPrefix } : {})) if (!seenIds.has(m.id)) { seenIds.add(m.id); matches.push(m); }
    if (matches.length === 0) {
        const { suggestNearTargets } = await importMod("textHelpers");
        const sug = [...new Set(queries.flatMap((q) => suggestNearTargets(w, q, inPrefix, 3)))].slice(0, 3);
        const q = queries.join(", ");
        return { text: sug.length ? `no symbol "${q}" in the graph — did you mean: ${sug.join(", ")}?` : `no symbol "${q}" in the graph — check spelling or run \`plexer build\``, isError: true };
    }
    const { edgeWalk } = await importMod("traverse");
    const direction = args.direction === "out" ? "out" : "in";
    const includeLinks = typeof args.links === "boolean" ? args.links : direction === "in";
    return renderMatches(root, {
        direction, showDepth: parsedDepth.depth > 1, matches, hitsFor: (m) => edgeWalk(w, m, direction, parsedDepth.depth),
        graph: w, withSource: args.full === true ? true : args.source !== false, full: args.full === true, seenSpans, includeLinks,
    });
}

function finishRead(r, formatReadSpans, seenSpans, isFull, root, snapshots) {
    applyReadSeenSpans(r, seenSpans, isFull, root);
    const failed = r.blocks.length > 0 && r.blocks.every((b) => Boolean(b.error));
    return cappedResult(formatReadSpans(r), isFull ? 24000 : MCP_HARD_MAX_BYTES, failed, () => {
        for (const save of snapshots) save();
        commitReadSeenSpans(r, seenSpans, isFull, root);
    });
}

async function singleRead(root, args, dirOverride, seenSpans, child = "") {
    const specs = parseCommaOrArrayList(args.spans ?? args.file);
    if (specs.length === 0) return { text: "plexer_read requires spans", isError: true };
    if (args.fold === true) {
        const { buildFoldedFileView } = await import("../ask/fold.js");
        const splitTarget = (s) => {
            const ci = s.lastIndexOf(":");
            return (ci <= 0 || (ci === 1 && /^[A-Za-z]:[\\/]/.test(s)))
                ? { filePart: s, tgt: "" }
                : { filePart: s.slice(0, ci), tgt: s.slice(ci + 1) };
        };
        const { filePart, tgt } = splitTarget(specs[0]);
        const isRange = /^L?\d+(?:-L?\d+)?$/i.test(tgt);
        const extraFocus = specs.slice(1).map((s) => { const p = splitTarget(s); return p.tgt || s; });
        const folded = buildFoldedFileView(root, filePart, { contextDir: dirOverride, focus: isRange ? extraFocus : [tgt, ...extraFocus].filter(Boolean), lines: isRange ? tgt : undefined });
        if (folded.error) return { text: folded.error, isError: true };
        return cappedResult(folded.text, args.full === true ? 24000 : 12000, false, () => {
            if (!seenSpans || !folded.file) return;
            const file = child ? `${child}/${folded.file}` : folded.file;
            for (const [s, e] of folded.expandedRanges ?? []) recordMergedSpan(seenSpans, file, s, e, root);
        });
    }
    const { readSpans, formatReadSpans } = await importMod("readSpans");
    const isFull = args.full === true;
    const deltaState = ensureReadDeltaState(seenSpans), snapshots = [];
    const r = readSpans(root, specs, {
        pendingSnapshots: snapshots,
        contextDir: dirOverride,
        full: isFull,
        callers: args.include_callers === true,
        ...(args.hashes === true ? { hashes: true } : {}),
        ...(deltaState ? { readSnapshots: deltaState.readSnapshots, sessionTurn: deltaState.turnState.turn } : {}),
    });
    return finishRead(r, formatReadSpans, seenSpans, isFull, root, snapshots);
}

async function singleFileApi(root, args, dirOverride) {
    const files = parseCommaOrArrayList(args.file);
    if (files.length === 0) return { text: "plexer_file_api requires a file", isError: true };
    const { skeleton, formatSkeleton } = await importMod("skeleton");
    const results = files.map((f) => skeleton(root, f, { contextDir: dirOverride, allMatches: Boolean(args.all_matches) }));
    const text = results.length === 1 ? formatSkeleton(results[0]) : `${results.map((r) => formatSkeleton(r).trimEnd()).join("\n\n")}\n`;
    return { text: capMcpText(text), isError: results.every((r) => !r.entries?.length && Boolean(r.note || r.error)) };
}

function invalidateAfterEdit(root, seenSpans, files) {
    invalidateMcpFreshnessCache(root);
    if (seenSpans) for (const rel of files) if (rel) invalidateEditedSpans(seenSpans, rel, 1);
}

async function editPatch(root, args, dirOverride, seenSpans, dryRun) {
    if (typeof args.target !== "string" || !args.target.trim()) return { text: "plexer_edit patch requires string `target` (e.g. file:symbol or file:Lx-Ly)", isError: true };
    const rawMode = typeof args.mode === "string" ? args.mode.trim().toLowerCase() : "";
    const isDelete = args.delete === true || rawMode === "delete";
    const insertBefore = args.insert_before === true || args.insertBefore === true || rawMode === "insert_before" || rawMode === "insertbefore";
    const insertAfter = args.insert_after === true || args.insertAfter === true || rawMode === "insert_after" || rawMode === "insertafter";
    if (insertBefore && insertAfter) return { text: "plexer_edit patch cannot combine `insert_before` and `insert_after`", isError: true };
    if (isDelete && (insertBefore || insertAfter)) return { text: "plexer_edit patch cannot combine `delete` with `insert_before` or `insert_after`", isError: true };
    if (typeof args.body !== "string" && !isDelete) return { text: "plexer_edit patch requires string `body` (or explicit `delete: true` to delete the target span)", isError: true };
    const { applyPlexerPatch } = await import("../edit/patch.js");
    const r = await applyPlexerPatch(root, args.target, {
        contextDir: dirOverride,
        body: typeof args.body === "string" ? args.body : "",
        mode: rawMode || undefined,
        insertBefore,
        insertAfter,
        delete: isDelete,
        lsp: args.lsp === true,
        strictLsp: args.strict_lsp === true || args.strictLsp === true,
        dryRun,
    });
    if (r.ok && !r.dryRun) invalidateAfterEdit(root, seenSpans, [r.file]);
    const lspSuffix = r.lspDiagnostics?.length ? `\n[plexer lsp] ${r.lspDiagnostics.length} new diagnostic(s)` : "";
    return { text: r.ok ? `${r.dryRun ? "[dry-run] " : ""}patched ${r.file} (${r.oldSpan})\n${r.diff}${lspSuffix}` : r.error, isError: !r.ok };
}

async function editMove(root, args, dirOverride, seenSpans, dryRun) {
    const fromArg = typeof args.from === "string" ? args.from.trim() : "", toArg = typeof args.to === "string" ? args.to.trim() : "";
    if (!fromArg || !toArg) return { text: "plexer_edit move requires string `from` and `to` paths", isError: true };
    const ctxDir = contextDirFor(root, dirOverride), graph = loadGraphCached(ctxDir);
    if (!graph?.nodes?.length) return { text: NO_GRAPH, isError: true };
    const [{ moveFileOrDir }, { warmGrammars }] = await Promise.all([import("../edit/move.js"), import("../graph/grammars.js")]);
    await warmGrammars(graph.nodes.filter((n) => n.kind === "file" && n.path).map((n) => n.path));
    let res;
    try { res = moveFileOrDir(root, graph, fromArg, toArg, { dryRun, contextDir: ctxDir, rebuildGraph: true }); }
    catch (err) {
        let msg = err instanceof Error ? err.message : String(err);
        if (Array.isArray(err?.rollbackErrors) && err.rollbackErrors.length > 0 && !msg.includes("rollback errors:")) {
            msg = `${msg} (rollback errors: ${err.rollbackErrors.join("; ")})`;
        }
        return { text: msg, isError: true };
    }
    if (res._rebuildPromise) await res._rebuildPromise;
    if (!res.dry_run) invalidateAfterEdit(root, seenSpans, [res.from, res.to, ...(res.updated_importers ?? [])]);
    const artSuffix = res.updated_artifacts?.length ? `, ${res.updated_artifacts.length} artifact(s)` : "";
    const impList = res.updated_importers?.length ? `\n  updated: ${res.updated_importers.join(", ")}` : "";
    return { text: `${res.dry_run ? "[dry-run] " : ""}moved ${res.from} -> ${res.to} (${res.files_moved} file(s), ${res.updated_importers.length} file(s) rewritten${artSuffix})${impList}`, isError: false };
}

async function singleEdit(root, args, dirOverride, seenSpans = null) {
    const action = String(args.action || "").toLowerCase(), dryRun = args.dry_run === true || args.dryRun === true;
    if (action === "patch" || action === "edit") return editPatch(root, args, dirOverride, seenSpans, dryRun);
    if (action === "move") return editMove(root, args, dirOverride, seenSpans, dryRun);
    if (action === "rename") {
        const { applyPlexerRename } = await import("../edit/rename.js");
        const r = await applyPlexerRename(root, args.old_name ?? args.oldName, args.new_name ?? args.newName, { contextDir: dirOverride, in: args.in, lsp: args.lsp === true, dryRun });
        if (r.ok && !r.dryRun) invalidateAfterEdit(root, seenSpans, (r.files ?? []).map((f) => f?.file));
        return { text: r.ok ? r.summary : r.error, isError: !r.ok };
    }
    return { text: `unknown plexer_edit action "${action}" (expected edit|patch|rename|move)`, isError: true };
}

const SINGLE_BATCH_OP_TO_TOOL = {
    explore: "plexer_explore",
    ask: "plexer_find_code", find: "plexer_find_code", read: "plexer_read", view: "plexer_read",
    skeleton: "plexer_file_api", callers: "plexer_trace_calls", callees: "plexer_trace_calls",
    trace: "plexer_trace",
    grep: "plexer_find_all", map: "plexer_repo_map", blast: "plexer_blast", health: "plexer_health",
    dossier: "dossier", freshness: "plexer_check_freshness",
};

const SINGLE_TOOL_HANDLERS = {
    plexer_explore: async (root, args, dirOverride) => {
        const { explore } = await importMod("explore"), result = explore(root, args.query, { contextDir: dirOverride });
        return { text: capMcpText(result.text, MCP_HARD_MAX_BYTES), isError: false };
    },
    plexer_find_code: async (root, args, dirOverride, seenSpans) => {
        const { ask } = await importMod("ask");
        return runAskBatch(root, args, seenSpans, (q, opts) => ask(root, q, { contextDir: dirOverride, ...opts }), { mcpMode: true });
    },
    plexer_read: singleRead,
    plexer_file_api: singleFileApi,
    plexer_check_freshness: async (root, _args, dirOverride) => {
        const { checkGraph, formatGraphCheckReport } = await importMod("check");
        return { text: formatGraphCheckReport(await checkGraph(root, { contextDir: dirOverride })), isError: false };
    },
    plexer_trace_calls: singleTraceCalls,
    plexer_trace: async (root, args, dirOverride) => {
        const w = loadGraphCached(contextDirFor(root, dirOverride));
        if (!w) return { text: NO_GRAPH, isError: true };
        const { traceExecutionFlow, formatTraceText } = await import("../graph/trace.js");
        const target = String(args.target ?? args.symbol ?? "").trim();
        if (!target) return { text: "plexer_trace requires `target`", isError: true };
        const direction = args.up === true ? "up" : (args.down === true ? "down" : String(args.direction || "both"));
        const res = traceExecutionFlow(w, target, { direction, depth: args.depth, maxPaths: args.max_paths ?? args.maxPaths ?? args.limit });
        return { text: formatTraceText(res), isError: !res.ok };
    },
    plexer_find_all: async (root, args, dirOverride, seenSpans) => {
        const w = loadGraphCached(contextDirFor(root, dirOverride));
        if (!w) return { text: NO_GRAPH, isError: true };
        const [{ grepGraph }] = await importMod("grep");
        return runGrepBatch(root, args, seenSpans, (pat, opts) => ({ result: grepGraph(w, root, pat, opts) }));
    },
    plexer_repo_map: async (root, args, dirOverride) => {
        const w = loadGraphCached(contextDirFor(root, dirOverride));
        if (!w) return { text: NO_GRAPH, isError: true };
        const [{ buildRepoMap, formatRepoMap }, { analyzeGitHistory }] = await Promise.all([importMod("map"), args.churn === true ? importMod("history") : Promise.resolve({})]);
        return { text: formatRepoMap(buildRepoMap(w, { maxDirs: parseMaxDirs(args), gitHistory: args.churn === true ? analyzeGitHistory(root, contextDirFor(root, dirOverride)) : undefined })), isError: false };
    },
    plexer_blast: (root, args, dirOverride) => runBlastOnRepo(root, dirOverride, args),
    plexer_health: (root, args, dirOverride) => runSingleHealthTool(root, args, dirOverride, { noGraphMessage: NO_GRAPH, onMutate: invalidateMcpFreshnessCache }),
    plexer_batch: (root, args, dirOverride, seenSpans) => runBatchOps(args, {
        opMap: SINGLE_BATCH_OP_TO_TOOL, unsupportedText: "unsupported batch op",
        dispatch: async (op, mapped, subArgs) => {
            if (op === "dossier") {
                const { getOrBuildRepoDossier, formatRepoDossier } = await import("../context/dossier.js");
                return { text: formatRepoDossier(getOrBuildRepoDossier(root, { contextDir: dirOverride })), isError: false };
            }
            return callSingleTool(root, mapped, subArgs, dirOverride, seenSpans);
        },
    }),
    plexer_edit: singleEdit,
};

function callSingleTool(root, name, args, dirOverride, seenSpans = null) {
    const handler = typeof name === "string" && Object.hasOwn(SINGLE_TOOL_HANDLERS, name) ? SINGLE_TOOL_HANDLERS[name] : null;
    return handler ? handler(root, args, dirOverride, seenSpans) : { text: `unknown tool: ${name}`, isError: true };
}
