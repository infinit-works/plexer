/** The MCP tools and what each one does. */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, parse, resolve } from "node:path";
import { isWithinRoot, tryRealpath } from "../util/fs.js";
import {
    invalidateEditedSpans,
    invalidateSpanIfModified,
    fileReader,
    isSpanCovered,
    mergeSpan,
    parsePointerSpan,
    parseSpanSpec,
    recordShownSource,
    stampSeenMtime,
} from "../util/spans.js";
import { resolveAgyWorkspaceDirs } from "../hooks/agy/workspace-paths.js";
import { loadGraphCached } from "../context/graph-store.js";
import { ensureFreshChildren, ensureFreshGraph, refreshNote } from "../graph/refresh.js";
import { contextDirFor } from "../util/paths.js";
import { CALLERS_BUDGET_BYTES, CALLERS_FULL_BUDGET_BYTES, findCallers, formatCallers } from "../graph/callers.js";
import { parseWalkDepth } from "../graph/traverse.js";
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from "../graph/root.js";
import { readWorkspaceMeta } from "../context/workspace-path.js";
import { readAgyLastRepo } from "../util/state.js";
import { isPlexerMcpTool } from "./tool-names.js";
import {
    capMcpBytes,
    HEALTH_MCP_ACTIONS,
    HEALTH_MCP_FORMATS,
    runSingleHealthTool,
    validateReadOnlyBatchHealthOp,
} from "./health-tool.js";
import { runDiagOnRepo, runDiffOnRepo, runExecOnRepo, runSingleEditTool, runTestOnRepo } from "./edit-handlers.js";
import { callWorkspaceTool } from "./workspace-tools.js";
import { replacedMcpName } from "../util/replaced.js";
import { poolTextBlocks } from "../util/truncate.js";

const MOD_PATHS = {
    readSpans: "../ask/read-spans.js",
    skeleton: "../ask/skeleton.js",
    textHelpers: "../ask/text-helpers.js",
    explore: "../graph/explore.js",
    traverse: "../graph/traverse.js",
    testLinks: "../context/test-links.js",
    spans: "../util/spans.js",
    check: "../graph/check.js",
    blast: ["../blast/blast.js", "../blast/diff.js", "../blast/render.js"],
    diff: "../blast/semantic-diff.js",
    diag: ["../lsp/pool.js", "../lsp/format.js"],
    testRunner: "../test-runner/impact-test.js",
    execRun: "../exec/run.js",
    grep: ["../search/grep.js", "../search/grep-cli.js"],
    map: "../graph/map.js",
    history: "../storage/git-history.js",
};
const _mods = {};
const importMod = (k) =>
    (_mods[k] ??= Array.isArray(MOD_PATHS[k]) ? Promise.all(MOD_PATHS[k].map((p) => import(p))) : import(MOD_PATHS[k]));

const NO_GRAPH = "no graph found — run `plexer build` first";
const MCP_HARD_MAX_BYTES = 8800;
const freshnessInFlight = new Map();

export function invalidateMcpFreshnessCache(repoRoot = null) {
    if (!repoRoot) {
        freshnessInFlight.clear();
        return;
    }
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
const cmpLex = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function canonicalizeSchemaValue(value) {
    if (Array.isArray(value)) return Object.freeze(value.map(canonicalizeSchemaValue));
    if (!value || typeof value !== "object") return value;
    const out = {};
    for (const key of Object.keys(value).sort(cmpLex)) {
        out[key] = canonicalizeSchemaValue(value[key]);
    }
    return Object.freeze(out);
}

const READ_ONLY_ANNOTATIONS = canonicalizeSchemaValue({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
});
const HEALTH_ANNOTATIONS = canonicalizeSchemaValue({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
});
const EDIT_ANNOTATIONS = canonicalizeSchemaValue({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
});

const STR = Object.freeze({ type: "string" }),
    NUM = Object.freeze({ type: "number" }),
    BOOL = Object.freeze({ type: "boolean" });
const prop = (type, description, extra) =>
    canonicalizeSchemaValue({
        ...(type ? { type } : {}),
        ...(description ? { description } : {}),
        ...extra,
    });
const mkTool = (name, description, properties, required = null, annotations = READ_ONLY_ANNOTATIONS) =>
    Object.freeze({
        name,
        description,
        ...(annotations ? { annotations: canonicalizeSchemaValue(annotations) } : {}),
        inputSchema: Object.freeze({
            type: "object",
            properties: canonicalizeSchemaValue(properties),
            ...(required ? { required: Object.freeze([...required].sort(cmpLex)) } : {}),
        }),
    });

export const TOOLS = Object.freeze([
    mkTool(
        "plexer_explore",
        "Start here. How something works, how X reaches Y, or all about one symbol: source, call path, further places.",
        {
            query: prop("string", "question or symbol names"),
            in: prop("string", "only paths under this folder"),
            dir: STR,
        },
        ["query"],
    ),
    mkTool(
        "plexer_read",
        "Print symbols or lines.",
        {
            spans: prop(null, "file:symbol, file:L10-L40 or file. One or several"),
            full: prop("boolean", "also lines already sent, up to 24 KB"),
            fold: prop("boolean", "fold everything else in the file"),
            skeleton: prop("boolean", "signatures only"),
            include_callers: prop("boolean", "also callers in other files"),
            hashes: prop("boolean", "start each line with a short hash that plexer_edit can check"),
            dir: STR,
        },
        ["spans"],
    ),
    mkTool("plexer_check_freshness", "Is the index current?", { dir: STR }),
    mkTool(
        "plexer_trace_calls",
        "Who uses a symbol, or what it uses, with the lines.",
        {
            symbol: prop(null, "name, Type.method, file:symbol or file. One or several"),
            direction: prop("string", "in: who uses it (default), out: what it uses", { enum: ["in", "out"] }),
            depth: prop(null, 'steps to follow, or "all" (default 1)'),
            links: prop("boolean", "also docs, settings and workflows that name it (default for in)"),
            source: BOOL,
            full: BOOL,
            in: STR,
            dir: STR,
        },
        ["symbol"],
    ),
    mkTool(
        "plexer_find_all",
        "Search text, grouped by the function around each match.",
        {
            pattern: prop(null, "one or several"),
            in: STR,
            ignore_case: BOOL,
            fixed: prop("boolean", "plain text instead of a pattern"),
            context: NUM,
            source: BOOL,
            full: BOOL,
            dir: STR,
        },
        ["pattern"],
    ),
    mkTool("plexer_repo_map", "Folders, most used symbols, and how to test, build and lint.", {
        max_dirs: NUM,
        churn: BOOL,
        dir: STR,
    }),
    mkTool("plexer_blast", "What a change broke, who uses what it changed, and the tests that reach it.", {
        base: prop("string", "git ref"),
        depth: prop(null, 'steps to follow, or "all"'),
        format: prop("string", null, { enum: ["text", "markdown", "mermaid"] }),
        dir: STR,
    }),
    mkTool(
        "plexer_health",
        "Dead code, copies, tangled folders and likely bugs. check looks only at the change.",
        {
            action: prop("string", null, { enum: HEALTH_MCP_ACTIONS }),
            format: prop("string", null, { enum: HEALTH_MCP_FORMATS }),
            path: STR,
            in: STR,
            subdir: STR,
            target: STR,
            only: STR,
            base: STR,
            diff: BOOL,
            fail_on: STR,
            top: NUM,
            summary: BOOL,
            save: BOOL,
            stateless: BOOL,
            depth: NUM,
            sort: STR,
            detail: BOOL,
            rule: STR,
            apply: BOOL,
            dry_run: BOOL,
            prepare: BOOL,
            lens: STR,
            importFile: STR,
            dir: STR,
            options: prop("object", "more options of the action"),
        },
        null,
        HEALTH_ANNOTATIONS,
    ),
]);

const MAX_BATCH_OPS = 12;
export const BATCH_MCP_OPS = Object.freeze([
    "explore",
    "read",
    "view",
    "callers",
    "callees",
    "grep",
    "map",
    "blast",
    "diff",
    "diag",
    "test",
    "exec",
    "health",
    "freshness",
]);
export const EDIT_MCP_ACTIONS = Object.freeze(["patch", "rename", "move", "refactor"]);
const ANY = Object.freeze({});
export const CODE_MODE_TOOLS = Object.freeze([
    mkTool(
        "plexer_batch",
        "Batch <=12 ops (read/fold/skeleton, callees, health, freshness, test, exec).",
        {
            ops: {
                type: "array",
                minItems: 1,
                maxItems: MAX_BATCH_OPS,
                items: {
                    type: "object",
                    required: ["op"],
                    properties: {
                        op: { type: "string", enum: BATCH_MCP_OPS },
                        query: STR,
                        spans: ANY,
                        fold: BOOL,
                        skeleton: BOOL,
                        focus: ANY,
                        symbol: ANY,
                        pattern: ANY,
                        targets: ANY,
                        cmd: STR,
                        args: { type: "array" },
                    },
                },
            },
            dir: STR,
        },
        ["ops"],
    ),
    mkTool(
        "plexer_edit",
        "Edit code.",
        {
            action: { type: "string", enum: EDIT_MCP_ACTIONS },
            target: STR,
            body: STR,
            edits: { type: "array" },
            mode: STR,
            insert_before: BOOL,
            insert_after: BOOL,
            delete: BOOL,
            lsp: BOOL,
            strict_lsp: BOOL,
            test: BOOL,
            rollback_on_fail: BOOL,
            old_name: STR,
            new_name: STR,
            from: STR,
            to: STR,
            op: STR,
            options: { type: "object" },
            in: STR,
            dry_run: BOOL,
            dir: STR,
        },
        ["action"],
        EDIT_ANNOTATIONS,
    ),
]);

/** True when an MCP `tools/call` may mutate files, index state, or run external commands/tests. */
export function isMutatingMcpToolCall(name, args = {}) {
    if (name === "plexer_edit") return true;
    if (name === "plexer_health") {
        const opts = args?.options && typeof args.options === "object" ? args.options : {};
        return Boolean(
            args?.apply === true ||
                args?.save === true ||
                args?.importFile ||
                opts.apply === true ||
                opts.save === true ||
                opts.importFile,
        );
    }
    if (name === "plexer_batch" && Array.isArray(args?.ops)) {
        return args.ops.some((item) => {
            const op = String(item?.op || "").toLowerCase();
            return op === "test" || op === "exec";
        });
    }
    return false;
}

const optIn = (args) => (typeof args.in === "string" && args.in ? args.in : undefined);
const resolveTraceDepth = (raw, def = 1) => {
    const d = parseWalkDepth(raw, def);
    return Number.isNaN(d) ? { error: `invalid depth "${raw}" — expected a positive integer or "all"` } : { depth: d };
};
const parseMaxDirs = (args) =>
    typeof args.max_dirs === "number" && Number.isFinite(args.max_dirs) && args.max_dirs > 0
        ? args.max_dirs
        : undefined;
const toArray = (raw) => (Array.isArray(raw) ? raw : raw != null ? [raw] : []);
const parseCommaOrArrayList = (raw) =>
    toArray(raw).flatMap((x) =>
        String(x ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    );
/** Files of the requested spans. A signature list always covers the whole file. */
const filesOf = (args) => [
    ...new Set(
        parseCommaOrArrayList(args.spans ?? args.file)
            .map((spec) => parseSpanSpec(spec)?.file)
            .filter(Boolean),
    ),
];
const parsePatternList = (raw) =>
    toArray(raw)
        .map((p) => String(p ?? ""))
        .filter(Boolean);

function ensureSeenMtimeState(seenSpans) {
    if (!seenSpans || typeof seenSpans !== "object") return null;
    if (!seenSpans._seenMtimes)
        Object.defineProperty(seenSpans, "_seenMtimes", { value: {}, enumerable: false, configurable: true });
    if (!seenSpans._seenVersions)
        Object.defineProperty(seenSpans, "_seenVersions", { value: {}, enumerable: false, configurable: true });
    return { seenSpans, seenMtimes: seenSpans._seenMtimes, seenVersions: seenSpans._seenVersions };
}

function ensureReadDeltaState(seenSpans) {
    if (!seenSpans || typeof seenSpans !== "object") return null;
    if (!seenSpans._readSnapshots)
        Object.defineProperty(seenSpans, "_readSnapshots", { value: {}, enumerable: false, configurable: true });
    if (!seenSpans._readTurnState)
        Object.defineProperty(seenSpans, "_readTurnState", {
            value: { turn: 0 },
            enumerable: false,
            configurable: true,
        });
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
    return (sessionState.seenSpansByRepo[key] =
        Object.keys(sessionState.seenSpansByRepo).length === 0 ? (sessionState.seenSpans ??= {}) : {});
}

// Only delivered source can suppress a later read or serve as a delta baseline.
function cappedResult(raw, maxBytes, isError, onDelivered) {
    const text = capMcpText(raw, maxBytes);
    return { text, isError, onDelivered: text === raw ? onDelivered : undefined };
}

/** Records printed source, so that a later answer does not repeat it. */
function markShownSource(seenSpans, text, root, relPrefix) {
    const state = seenSpans && ensureSeenMtimeState(seenSpans);
    if (state) for (const file of recordShownSource(seenSpans, text, relPrefix)) stampSeenMtime(state, file, [root]);
}

/** What `plexer_trace_calls` asks for: `find` for `findCallers`, `show` for `formatCallers`. */
function callersRequest(args, seenSpans) {
    const queries = parseCommaOrArrayList(args.symbol ?? args.file),
        { depth, error } = resolveTraceDepth(args.depth, 1),
        direction = args.direction === "out" ? "out" : "in";
    if (!queries.length || error) return { error: error ?? "plexer_trace_calls requires a symbol" };
    const isFull = args.full === true,
        links = typeof args.links === "boolean" ? args.links : direction === "in";
    return {
        queries,
        find: { direction, depth, links, in: optIn(args) },
        show: {
            direction,
            source: isFull || args.source !== false,
            seenSpans: isFull ? null : seenSpans,
            budgetBytes: isFull ? CALLERS_FULL_BUDGET_BYTES : CALLERS_BUDGET_BYTES,
        },
    };
}

function resolveGrepOptions(args, patternCount) {
    const isFull = args.full === true;
    const hasNumCtx = typeof args.context === "number" && Number.isFinite(args.context);
    const contextLines = hasNumCtx
        ? Math.max(0, Math.min(50, Math.trunc(args.context)))
        : args.source === false
          ? 0
          : isFull
            ? 4
            : 2;
    return {
        isFull,
        explicitContext: isFull || (hasNumCtx && args.context > 2),
        contextLines,
        perPatternBudget:
            patternCount >= 2 ? Math.max(900, Math.floor((isFull ? 8600 : 4800) / patternCount)) : isFull ? 4800 : 3600,
        ignoreCase: typeof args.ignore_case === "boolean" ? args.ignore_case : undefined,
        fixed: typeof args.fixed === "boolean" ? args.fixed : undefined,
    };
}

async function runBlastOnRepo(root, dirOverride, args) {
    const contextDir = contextDirFor(root, dirOverride),
        w = loadGraphCached(contextDir);
    if (!w) return { text: NO_GRAPH, isError: true };
    const parsedDepth = resolveTraceDepth(args.depth, 2);
    if (parsedDepth.error) return { text: parsedDepth.error, isError: true };
    const [
        { blastRadiusIn, warmBlastGrammars },
        { changedFiles, refExists },
        { markdownReport, mermaidDiagram, textReport },
    ] = await importMod("blast");
    const base = typeof args.base === "string" && args.base.trim() ? args.base.trim() : undefined;
    if (base !== undefined && !refExists(root, base))
        return {
            text: `base ref "${base}" is not in this checkout — fetch enough history for the merge base`,
            isError: true,
        };
    const diff = changedFiles(root, base);
    if (!diff) return { text: `could not read a diff in ${root} — is this a git repository?`, isError: true };
    await warmBlastGrammars(diff.files, w);
    const report = blastRadiusIn(w, contextDir, diff.files, diff.basis, parsedDepth.depth, {
        rootDir: root,
        baseRef: diff.baseRef,
    });
    const fmt = args.format === "markdown" || args.format === "mermaid" ? args.format : "text";
    if (fmt === "mermaid")
        return { text: capMcpText(mermaidDiagram(report) ?? "%% no dependents to draw"), isError: false };
    return {
        text: capMcpText(fmt === "markdown" ? markdownReport(report, { root }) : textReport(report)),
        isError: false,
    };
}

function applyReadSeenSpans(readResult, seenSpans, forceFull = false, rootDir = null) {
    if (!seenSpans || !Array.isArray(readResult?.blocks)) return;
    const st = ensureSeenMtimeState(seenSpans);
    for (const b of readResult.blocks) {
        if (!b || b.error || !b.file || !b.span || b.isDelta) continue;
        if (st && rootDir) invalidateSpanIfModified(st, b.file, [rootDir]);
        const p = parsePointerSpan(`${b.file}:${b.span}`);
        if (p && !forceFull && isSpanCovered(seenSpans, p.file, p.start, p.end, 1))
            b.code = `// [seen: ${p.file}:L${p.start}-L${p.end}; full:true]`;
    }
}

function commitReadSeenSpans(readResult, seenSpans, forceFull, rootDir) {
    if (!seenSpans || !Array.isArray(readResult?.blocks)) return;
    for (const b of readResult.blocks) {
        if (!b || b.error || !b.file || !b.span) continue;
        const p = parsePointerSpan(`${b.file}:${b.span}`);
        if (p && (forceFull || !isSpanCovered(seenSpans, p.file, p.start, p.end, 1)))
            recordMergedSpan(seenSpans, p.file, p.start, p.end, rootDir);
    }
}

function recordGrepShownSpans(seenSpans, groups, rootDir) {
    if (!seenSpans) return;
    for (const g of groups) {
        for (const cb of g.contextBlocks) {
            const s = cb?.lines?.[0]?.line,
                e = cb?.lines?.[cb.lines.length - 1]?.line;
            if (Number.isInteger(s) && Number.isInteger(e) && e >= s)
                recordMergedSpan(seenSpans, g.path, s, e, rootDir);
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

async function runGrepBatch(root, args, seenSpans, runPattern) {
    const patterns = parsePatternList(args.pattern);
    if (patterns.length === 0) return { text: "plexer_find_all requires a pattern", isError: true };
    const [, { formatGrepResult, zeroHitNote }] = await importMod("grep");
    const { isFull, explicitContext, contextLines, perPatternBudget, ignoreCase, fixed } = resolveGrepOptions(
        args,
        patterns.length,
    );
    const groupsByChunk = [];
    const chunks = patterns.map((pat) => {
        const chunkGroups = [];
        const { result, coverage } = runPattern(pat, {
            ignoreCase,
            fixed,
            context: contextLines,
            source: contextLines > 0,
            in: optIn(args),
        });
        const text =
            result.totalHits === 0
                ? zeroHitNote(result)
                : formatGrepResult(result, {
                      maxBytes: perPatternBudget,
                      seenSpans: !isFull ? seenSpans : null,
                      explicitContext,
                      shownGroups: chunkGroups,
                  });
        groupsByChunk.push(chunkGroups);
        return coverage ? `${text}\n${coverage}` : text;
    });
    const raw = chunks.join("\n\n");
    const text = capMcpText(raw, MCP_HARD_MAX_BYTES);
    const deliveredCount = text === raw ? chunks.length : intactPrefixBlockCount(chunks, text, "\n\n");
    return {
        text,
        isError: false,
        onDelivered:
            deliveredCount > 0
                ? () => recordGrepShownSpans(seenSpans, groupsByChunk.slice(0, deliveredCount).flat(), root)
                : undefined,
    };
}

async function runBatchOps(args, { opMap, dispatch, unsupportedText }) {
    const ops = Array.isArray(args.ops) ? args.ops : [];
    if (ops.length === 0) return { text: "plexer_batch requires a non-empty ops array", isError: true };
    if (ops.length > MAX_BATCH_OPS) return { text: `plexer_batch accepts at most ${MAX_BATCH_OPS} ops`, isError: true };
    const parts = [],
        deliveries = [];
    const failed = [];
    let rejectedMutating = false;
    for (const item of ops) {
        const op = String(item?.op || "").toLowerCase();
        const mapped = Object.hasOwn(opMap, op) && opMap[op];
        const reject = (text) => {
            failed.push(parts.length + 1);
            parts.push(text);
        };
        if (!mapped) {
            reject(`[${op}] ${replacedMcpName(op) ?? unsupportedText}`);
            continue;
        }
        let subArgs = { ...item };
        if (op === "health") {
            const guard = validateReadOnlyBatchHealthOp(subArgs);
            if (!guard.ok) {
                rejectedMutating = true;
                reject(guard.error);
                continue;
            }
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
    const summary = failed.length
        ? `[plexer] ${failed.length} of ${ops.length} operations failed (steps ${failed.join(", ")})\n\n`
        : "";
    const shown = poolTextBlocks(parts, 14000 - Buffer.byteLength(summary), {
        footer: "… [truncated in batch, narrow the request]",
    });
    for (let i = 0; i < shown.length; i++) if (shown[i] === parts[i]) deliveries[i]?.();
    return { text: summary + shown.join("\n\n"), isError: failed.length === ops.length || rejectedMutating };
}

const isFilesystemRoot = (p) => {
    if (!p || typeof p !== "string") return false;
    const c = tryRealpath(p);
    return c === parse(c).root;
};
const isInsideRoot = (base, target) => Boolean(base && target && !isFilesystemRoot(base) && isWithinRoot(target, base));

function firstIndexedRoot(candidates, dirOverride, requireIndexed = true) {
    for (const raw of candidates) {
        if (!raw || isFilesystemRoot(raw)) continue;
        const resolved = nearestPlexerRoot(raw, dirOverride).root;
        if (
            !isFilesystemRoot(resolved) &&
            (!requireIndexed || hasPlexerIndex(resolved) || isAutoBuildableRepo(resolved))
        )
            return resolved;
    }
    return null;
}

function resolveMcpRoot(root, args, dirOverride, sessionState = null, getAgyRoots = null) {
    if (typeof args?.dir === "string" && args.dir.trim()) return nearestPlexerRoot(args.dir.trim(), dirOverride).root;
    if (dirOverride === undefined) {
        const first = Array.isArray(args?.file ?? args?.spans)
            ? (args.file ?? args.spans)[0]
            : (args?.file ?? args?.spans);
        if (typeof first === "string" && first.trim()) {
            const item = first.split(",")[0].trim();
            const fc = item.match(/^((?:[A-Za-z]:)?[^:]+):/)?.[1] ?? item;
            if (isAbsolute(fc)) {
                const abs = resolve(fc),
                    dirCand = existsSync(abs) ? dirname(abs) : existsSync(dirname(abs)) ? dirname(abs) : null;
                const fromAbs = firstIndexedRoot([dirCand], dirOverride, true);
                if (fromAbs) return fromAbs;
            }
        }
    }
    if (root && !isFilesystemRoot(root)) {
        const cand = nearestPlexerRoot(root, dirOverride).root;
        if (!isFilesystemRoot(cand) && (dirOverride !== undefined || hasPlexerIndex(cand) || isAutoBuildableRepo(cand)))
            return cand;
    }
    const mcpRoots = Array.isArray(sessionState?.roots) ? sessionState.roots : [];
    const hit =
        firstIndexedRoot(mcpRoots, dirOverride, true) ??
        firstIndexedRoot(mcpRoots, dirOverride, false) ??
        firstIndexedRoot(
            getAgyRoots ? getAgyRoots() : [readAgyLastRepo(), ...resolveAgyWorkspaceDirs({})].filter(Boolean),
            dirOverride,
            false,
        );
    return hit ?? (root ? nearestPlexerRoot(root, dirOverride).root : process.cwd());
}

function isTrustedMcpTargetRoot(root, targetRoot, sessionState, getAgyRoots) {
    const startupRoot = root ? resolve(root) : "",
        mcpRoots = Array.isArray(sessionState?.roots) ? sessionState.roots : [];
    const hasStartup = Boolean(startupRoot && !isFilesystemRoot(startupRoot));
    const tmpWithMcp = mcpRoots.length > 0 && startupRoot === resolve(tmpdir());
    if (hasStartup || mcpRoots.length > 0)
        return (
            (hasStartup && !tmpWithMcp && isInsideRoot(startupRoot, targetRoot)) ||
            mcpRoots.some((r) => isInsideRoot(r, targetRoot))
        );
    if (process.env.PLEXER_MCP_TRUST_INDEXED !== "1") return false;
    return hasPlexerIndex(targetRoot) || getAgyRoots().some((d) => isInsideRoot(d, targetRoot));
}

function invalidateSeenFromRefresh(seenSpans, bounded) {
    if (!seenSpans || !bounded?.refreshed) return;
    for (const rel of [...(bounded.drift?.changed ?? []), ...(bounded.drift?.removed ?? [])])
        invalidateEditedSpans(seenSpans, rel, 1);
    for (const ch of Array.isArray(bounded.children) ? bounded.children : []) {
        const pref = ch?.child ? `${ch.child}/` : "";
        for (const rel of [...(ch?.drift?.changed ?? []), ...(ch?.drift?.removed ?? [])]) {
            invalidateEditedSpans(seenSpans, `${pref}${rel}`, 1);
            invalidateEditedSpans(seenSpans, rel, 1);
        }
    }
}

const DEFAULT_MCP_REFRESH_TIMEOUT_MS = 1500;

async function refreshMcpGraphBounded(targetRoot, ws, dirOverride, seenSpans) {
    const customMs = Number(process.env.PLEXER_MCP_REFRESH_TIMEOUT_MS);
    const timeoutMs =
        Number.isFinite(customMs) && customMs > 0 ? Math.min(10000, customMs) : DEFAULT_MCP_REFRESH_TIMEOUT_MS;
    const p = (
        ws
            ? ensureFreshChildren(targetRoot, ws.children, { contextDir: dirOverride, autoBuild: true })
            : ensureFreshGraphCoalesced(targetRoot, { contextDir: dirOverride, autoBuild: true })
    )
        .then((res) => {
            invalidateSeenFromRefresh(seenSpans, res);
            return res;
        })
        .catch((err) => {
            if (process.env.PLEXER_DEBUG)
                process.stderr.write(
                    `[plexer mcp] refresh failed: ${err instanceof Error ? err.message : String(err)}\n`,
                );
            return null;
        });
    let timer = null;
    const bounded = await Promise.race([
        p,
        new Promise((res) => {
            timer = setTimeout(() => res({ timedOut: true }), timeoutMs);
            timer.unref?.();
        }),
    ]);
    if (timer) clearTimeout(timer);
    if (!bounded) return "[plexer] Graph freshness unverified. Refresh failed.";
    if (bounded.timedOut) {
        // Avoid noisy banners when an index already exists and the background check is still finishing.
        if (ws || hasPlexerIndex(targetRoot, dirOverride)) {
            if (process.env.PLEXER_DEBUG) {
                process.stderr.write(
                    `[plexer mcp] refresh exceeded ${timeoutMs}ms grace window; continuing in background\n`,
                );
            }
            return null;
        }
        return "[plexer] Graph index build still in progress.";
    }
    return refreshNote(bounded);
}

const WORKSPACE_TOOL_DEPS = {
    NO_GRAPH,
    capMcpText,
    optIn,
    parseCommaOrArrayList,
    parseMaxDirs,
    resolveTraceDepth,
    cappedResult,
    filesOf,
    singleRead,
    finishRead,
    markShownSource,
    callersRequest,
    runGrepBatch,
    runBatchOps,
    runBlastOnRepo,
    callSingleTool,
    invalidateFreshness: invalidateMcpFreshnessCache,
    importMod,
};

export async function callTool(root, name, args, dirOverride, sessionState = null) {
    if (!isPlexerMcpTool(name)) return { text: replacedMcpName(name) ?? `unknown tool: ${name}`, isError: true };
    try {
        if (sessionState?.pendingRoots) await sessionState.pendingRoots;
        let cachedAgyRoots = null;
        const getAgyRoots = () =>
            (cachedAgyRoots ??= [readAgyLastRepo(), ...resolveAgyWorkspaceDirs({})].filter(Boolean));
        const targetRoot = resolveMcpRoot(root, args, dirOverride, sessionState, getAgyRoots);
        if (isFilesystemRoot(targetRoot) || !isTrustedMcpTargetRoot(root, targetRoot, sessionState, getAgyRoots))
            return { text: NO_GRAPH, isError: true };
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
                } else invalidateSpanIfModified(st, key, dirs);
            }
        }
        const note =
            name === "plexer_check_freshness"
                ? null
                : await refreshMcpGraphBounded(targetRoot, ws, dirOverride, seenSpans);
        const { onDelivered, ...res } =
            (ws
                ? await callWorkspaceTool(targetRoot, dirOverride, name, args, seenSpans, WORKSPACE_TOOL_DEPS)
                : null) ?? (await callSingleTool(targetRoot, name, args, dirOverride, seenSpans));
        onDelivered?.();
        return note ? { ...res, text: `${note}\n${res.text}` } : res;
    } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true };
    }
}

async function singleTraceCalls(root, args, dirOverride, seenSpans = null) {
    const { queries, find, show, error } = callersRequest(args, seenSpans);
    if (error) return { text: error, isError: true };
    const contextDir = contextDirFor(root, dirOverride),
        graph = loadGraphCached(contextDir),
        read = fileReader(root);
    if (!graph) return { text: NO_GRAPH, isError: true };
    const entries = findCallers(graph, read, queries, { ...find, contextDir }),
        text = formatCallers(entries, read, show);
    return cappedResult(
        text,
        MCP_HARD_MAX_BYTES,
        !entries.some(({ symbol, possible }) => symbol || possible.length),
        () => markShownSource(seenSpans, text, root),
    );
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
    if (args.skeleton === true) return singleSkeleton(root, filesOf(args), dirOverride);
    if (args.fold === true) {
        const { buildFoldedFileView } = await import("../ask/fold.js");
        const splitTarget = (s) => {
            const ci = s.lastIndexOf(":");
            return ci <= 0 || (ci === 1 && /^[A-Za-z]:[\\/]/.test(s))
                ? { filePart: s, tgt: "" }
                : { filePart: s.slice(0, ci), tgt: s.slice(ci + 1) };
        };
        const { filePart, tgt } = splitTarget(specs[0]);
        const isRange = /^L?\d+(?:-L?\d+)?$/i.test(tgt);
        const extraFocus = specs.slice(1).map((s) => {
            const p = splitTarget(s);
            return p.tgt || s;
        });
        const explicitFocus = parseCommaOrArrayList(args.focus);
        const explicitLines = parseCommaOrArrayList(args.lines);
        const focus = [...(isRange ? [] : [tgt]), ...extraFocus, ...explicitFocus].filter(Boolean);
        const lines = [...(isRange ? [tgt] : []), ...explicitLines].filter(Boolean);
        const folded = buildFoldedFileView(root, filePart, {
            contextDir: dirOverride,
            focus,
            lines: lines.length ? lines : undefined,
        });
        if (folded.error) return { text: folded.error, isError: true };
        return cappedResult(folded.text, args.full === true ? 24000 : 12000, false, () => {
            if (!seenSpans || !folded.file) return;
            const file = child ? `${child}/${folded.file}` : folded.file;
            for (const [s, e] of folded.expandedRanges ?? []) recordMergedSpan(seenSpans, file, s, e, root);
        });
    }
    const { readSpans, formatReadSpans } = await importMod("readSpans");
    const isFull = args.full === true;
    const deltaState = ensureReadDeltaState(seenSpans),
        snapshots = [];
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

async function singleSkeleton(root, files, dirOverride) {
    const { skeleton, formatSkeleton } = await importMod("skeleton");
    const results = files.map((f) => skeleton(root, f, { contextDir: dirOverride }));
    const text =
        results.length === 1
            ? formatSkeleton(results[0])
            : `${results.map((r) => formatSkeleton(r).trimEnd()).join("\n\n")}\n`;
    return { text: capMcpText(text), isError: results.every((r) => !r.entries?.length && Boolean(r.note || r.error)) };
}

function invalidateAfterEdit(root, seenSpans, files) {
    invalidateMcpFreshnessCache(root);
    if (seenSpans) for (const rel of files) if (rel) invalidateEditedSpans(seenSpans, rel, 1);
}

async function singleEdit(root, args, dirOverride, seenSpans = null) {
    return runSingleEditTool(root, args, dirOverride, (files) => invalidateAfterEdit(root, seenSpans, files));
}

const SINGLE_BATCH_OP_TO_TOOL = {
    explore: "plexer_explore",
    read: "plexer_read",
    view: "plexer_read",
    callers: "plexer_trace_calls",
    callees: "plexer_trace_calls",
    grep: "plexer_find_all",
    map: "plexer_repo_map",
    blast: "plexer_blast",
    diff: "plexer_diff",
    diag: "plexer_diag",
    test: "plexer_test",
    exec: "plexer_exec",
    health: "plexer_health",
    freshness: "plexer_check_freshness",
};

const SINGLE_TOOL_HANDLERS = {
    plexer_explore: async (root, args, dirOverride, seenSpans) => {
        const { explore } = await importMod("explore"),
            { text } = explore(root, args.query, { contextDir: dirOverride, in: optIn(args) });
        return cappedResult(text, MCP_HARD_MAX_BYTES, false, () => markShownSource(seenSpans, text, root));
    },
    plexer_read: singleRead,
    plexer_check_freshness: async (root, _args, dirOverride) => {
        const { checkGraph, formatGraphCheckReport } = await importMod("check");
        return { text: formatGraphCheckReport(await checkGraph(root, { contextDir: dirOverride })), isError: false };
    },
    plexer_trace_calls: singleTraceCalls,
    plexer_find_all: async (root, args, dirOverride, seenSpans) => {
        const w = loadGraphCached(contextDirFor(root, dirOverride));
        if (!w) return { text: NO_GRAPH, isError: true };
        const [{ grepGraph }] = await importMod("grep");
        return runGrepBatch(root, args, seenSpans, (pat, opts) => ({ result: grepGraph(w, root, pat, opts) }));
    },
    plexer_repo_map: async (root, args, dirOverride) => {
        const w = loadGraphCached(contextDirFor(root, dirOverride));
        if (!w) return { text: NO_GRAPH, isError: true };
        const [{ buildRepoMap, formatRepoMap }, { analyzeGitHistory }] = await Promise.all([
            importMod("map"),
            args.churn === true ? importMod("history") : Promise.resolve({}),
        ]);
        return {
            text: formatRepoMap(
                buildRepoMap(w, {
                    root,
                    maxDirs: parseMaxDirs(args),
                    gitHistory:
                        args.churn === true ? analyzeGitHistory(root, contextDirFor(root, dirOverride)) : undefined,
                }),
            ),
            isError: false,
        };
    },
    plexer_blast: (root, args, dirOverride) => runBlastOnRepo(root, dirOverride, args),
    plexer_diff: (root, args, dirOverride) => runDiffOnRepo(root, dirOverride, args),
    plexer_diag: (root, args) => runDiagOnRepo(root, args),
    plexer_test: (root, args, dirOverride) => runTestOnRepo(root, dirOverride, args),
    plexer_exec: (root, args) => runExecOnRepo(root, args),
    plexer_health: (root, args, dirOverride) =>
        runSingleHealthTool(root, args, dirOverride, {
            noGraphMessage: NO_GRAPH,
            onMutate: invalidateMcpFreshnessCache,
        }),
    plexer_batch: (root, args, dirOverride, seenSpans) =>
        runBatchOps(args, {
            opMap: SINGLE_BATCH_OP_TO_TOOL,
            unsupportedText: "unsupported batch op",
            dispatch: (_op, mapped, subArgs) => callSingleTool(root, mapped, subArgs, dirOverride, seenSpans),
        }),
    plexer_edit: singleEdit,
};

function callSingleTool(root, name, args, dirOverride, seenSpans = null) {
    const handler =
        typeof name === "string" && Object.hasOwn(SINGLE_TOOL_HANDLERS, name) ? SINGLE_TOOL_HANDLERS[name] : null;
    return handler ? handler(root, args, dirOverride, seenSpans) : { text: `unknown tool: ${name}`, isError: true };
}
