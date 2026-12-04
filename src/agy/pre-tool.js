/**
 * Antigravity PreToolUse non-disruptive `overwrite` handler:
 *  - Widens or AST-snaps narrow `read_file`/`view_file` slices so pagination collapses into 1 turn.
 *  - Coalesces `&&`/`;`-chained read-only `plexer` invocations into a single 9 KB-budgeted `plexer _batch` call.
 */
import { existsSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { loadGraphCached } from '../context/graph-store.js';
import { hasPlexerIndex } from '../graph/root.js';
import { isFileLikeNode } from '../util/fs.js';
import { contextDirFor } from '../util/paths.js';
import { parseNodeSpan, unquoteArg } from '../util/span.js';
import { isFastGeminiModelProfile, isGeminiModelProfile } from '../hosts/engine/prompt/budget.js';
import { loadMiddlewareConfig } from '../config/middleware.js';
import { shouldAutoCompressCommand } from '../exec/compress.js';
import { computeBoundedLinesEndLine, isSpanCovered, mergeSpan, normalizeRelFile } from './spans.js';
import { checkSwarmEditCollision } from './swarm-sync.js';
import {
    BINARY_OR_MEDIA_EXTS,
    PKG_BIN_PLEXER,
    evaluateSearchAndGatePreTool,
    hasPlexerOnPath,
    isIgnoredRepoSubpath,
    isSyncFastPlexerCommand,
    normalizeSessionId,
    parsePlexerCommandTokens,
    quoteShellToken,
    readTextLinesSafe,
    recordBlockedKey,
    resolvePlexerFallbackBin,
    rewriteShellExplorationCommand,
    splitSafeChainedCommands,
    tokenizeShellSegment,
    trackPreEditTurn,
    unquoteCommandLine,
} from './shell-rewrite.js';

export { evaluateSearchAndGatePreTool, rewriteShellExplorationCommand };

const ALLOW_RESULT = Object.freeze({ decision: 'allow' });

const FULL_WIDEN_MAX_LINES = 220;
const FULL_WIDEN_MAX_BYTES = 12000;
const FAST_FULL_WIDEN_MAX_LINES = 180;
const FAST_FULL_WIDEN_MAX_BYTES = 9500;
const CLAUDE_FULL_WIDEN_MAX_LINES = 220;
const CLAUDE_FULL_WIDEN_MAX_BYTES = 12000;
const UNCOVERED_WIDEN_MAX_LINES = 300;
const UNCOVERED_WIDEN_MAX_BYTES = 15000;
const FAST_UNCOVERED_WIDEN_MAX_LINES = 240;
const FAST_UNCOVERED_WIDEN_MAX_BYTES = 12000;
const CLAUDE_UNCOVERED_WIDEN_MAX_LINES = 220;
const CLAUDE_UNCOVERED_WIDEN_MAX_BYTES = 12000;
const LARGE_FILE_SLICE_WINDOW_LINES = 260;
const LARGE_FILE_SLICE_MAX_BYTES = 13000;
const FAST_SLICE_WINDOW_LINES = 200;
const FAST_SLICE_MAX_BYTES = 10000;
const CLAUDE_SLICE_WINDOW_LINES = 220;
const CLAUDE_SLICE_MAX_BYTES = 12000;
const AST_SNAP_MAX_LINES = 220;
const AST_SNAP_MAX_BYTES = 11000;
const FAST_AST_SNAP_MAX_LINES = 160;
const FAST_AST_SNAP_MAX_BYTES = 8500;
const CLAUDE_AST_SNAP_MAX_LINES = 320;
const CLAUDE_AST_SNAP_MAX_BYTES = 18000;
const SURGICAL_AST_SNAP_MAX_LINES = 100;
const SURGICAL_AST_SNAP_MAX_BYTES = 5000;
const HEADER_PEEK_MAX_LINES = 50;
const HEADER_PEEK_MIN_FILE_LINES = 120;
const HEADER_SNAP_MAX_LINES = 120;
const MIN_WIDEN_ADD_LINES = 20;
const TOP_PAGE_MIN_LINES = 60;
const TOP_PAGE_MAX_LINES = 220;
const TOP_PAGE_WIDEN_LINES = 240;
const TOP_PAGE_WIDEN_MAX_BYTES = 11000;
const FAST_TOP_PAGE_WIDEN_LINES = 200;
const FAST_TOP_PAGE_WIDEN_MAX_BYTES = 9500;
const CLAUDE_TOP_PAGE_WIDEN_LINES = 260;
const CLAUDE_TOP_PAGE_WIDEN_MAX_BYTES = 12000;
const MIN_EDGE_TRIM_LINES = 25;
const SURGICAL_EDGE_TRIM_MIN_LINES = 35;
const DUPLICATE_BLOCK_MIN_LINES = 90;
const DUPLICATE_BLOCK_MIN_BYTES = 3200;
const BLOCKED_KEYS_CAP = 16;
const MIN_UNBOUNDED_TRIM_LINES = 40;
const SOFT_DUP_PREVIEW_LINES = 20;
const NON_CODE_DOC_CONFIG_EXTS = new Set([
    '.md', '.mdx', '.json', '.jsonc', '.toml', '.yml', '.yaml', '.txt', '.ini', '.cfg', '.conf', '.env', '.csv', '.lock',
]);

function parsePositiveInt(raw) {
    if (raw === undefined || raw === null || raw === '')
        return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1)
        return null;
    return Math.floor(n);
}

function getFileSymbolsFromGraph(graph, relNorm) {
    if (!graph)
        return [];
    const byPath = graph._nodesByPath?.get(relNorm);
    const candidates = byPath ?? (graph.nodes ?? []).filter((n) => normalizeRelFile(n.path) === relNorm);
    const out = [];
    for (const n of candidates) {
        if (isFileLikeNode(n) || n.kind === 'module')
            continue;
        const sp = parseNodeSpan(n);
        if (sp)
            out.push(sp);
    }
    return out;
}

function byteLengthOfLines(lines, startLine, endLine) {
    let total = 0;
    const s = Math.max(1, startLine) - 1;
    const e = Math.min(lines.length, endLine);
    for (let i = s; i < e; i++)
        total += Buffer.byteLength(lines[i], 'utf8') + 1;
    return total;
}

function extractRequestedReadBounds(toolArgs, zeroBasedOffset = false) {
    if (!toolArgs || typeof toolArgs !== 'object')
        return null;
    if (toolArgs.ByteOffset !== undefined && toolArgs.ByteOffset !== null && toolArgs.ByteOffset !== '')
        return null;
    const explicitStart = toolArgs.StartLine ?? toolArgs.start_line;
    const hasExplicitLineStart = explicitStart !== undefined && explicitStart !== null && explicitStart !== '';
    let rawStart = explicitStart;
    if (!hasExplicitLineStart && toolArgs.offset !== undefined && toolArgs.offset !== null && toolArgs.offset !== '') {
        const offNum = Number(toolArgs.offset);
        if (Number.isFinite(offNum) && offNum >= 0 && (zeroBasedOffset || offNum === 0)) {
            rawStart = Math.floor(offNum) + 1;
        }
        else {
            rawStart = toolArgs.offset;
        }
    }
    const rawLimit = toolArgs.limit;
    let rawEnd = toolArgs.EndLine ?? toolArgs.end_line;
    if (rawEnd === undefined && rawLimit !== undefined) {
        const startNum = parsePositiveInt(rawStart) ?? 1;
        const limitNum = parsePositiveInt(rawLimit);
        if (limitNum)
            rawEnd = startNum + limitNum - 1;
    }
    const hasStart = rawStart !== undefined && rawStart !== null && rawStart !== '';
    const hasEnd = rawEnd !== undefined && rawEnd !== null && rawEnd !== '';
    return hasStart || hasEnd ? { rawStart, rawEnd } : null;
}

function resolveSafeReadTarget(toolArgs, repoRoot) {
    if (!repoRoot)
        return null;
    const rawPath = [toolArgs.Path, toolArgs.AbsolutePath, toolArgs.TargetFile, toolArgs.file_path, toolArgs.path]
        .map((v) => unquoteArg(v, null))
        .find(Boolean);
    if (!rawPath)
        return null;
    const absTarget = isAbsolute(rawPath) ? resolve(rawPath) : resolve(repoRoot, rawPath);
    const absRepo = resolve(repoRoot);
    const relNorm = normalizeRelFile(relative(absRepo, absTarget).replace(/\\/g, '/'));
    if (!relNorm || isIgnoredRepoSubpath(relNorm))
        return null;
    if (BINARY_OR_MEDIA_EXTS.has(extname(absTarget).toLowerCase()) || !existsSync(absTarget))
        return null;
    const loaded = readTextLinesSafe(absTarget);
    if (!loaded || loaded.lines.length === 0)
        return null;
    return { absRepo, relNorm, bytes: loaded.bytes, mtimeMs: loaded.mtimeMs, lines: loaded.lines };
}

function computeUnboundedReadEndLine(lines, startLine = 1) {
    return computeBoundedLinesEndLine(lines, startLine);
}

function adjustWindowOuterBoundsForInterval(win, s, e, totalLines, reqStart, reqEnd, seenPrefixSubstantial, seenSuffixSubstantial) {
    if (s <= 1 && e < reqStart && e + 1 > win.winStart)
        win.winStart = e + 1;
    else if (seenPrefixSubstantial && e < win.trimmedEnd && e >= reqStart) {
        const tailCandidate = (win.trimmedEnd - e) >= MIN_WIDEN_ADD_LINES ? e + 1 : Math.min(e + 1, reqStart);
        if (tailCandidate > win.winStart) win.winStart = tailCandidate;
    }
    if (e >= totalLines && s > reqEnd && s - 1 < win.winEnd)
        win.winEnd = s - 1;
    else if (seenSuffixSubstantial && s > win.trimmedStart && s <= reqEnd) {
        const headCandidate = (s - win.trimmedStart) >= MIN_WIDEN_ADD_LINES ? s - 1 : Math.max(s - 1, reqEnd);
        if (headCandidate < win.winEnd) win.winEnd = headCandidate;
    }
}

function applySeenIntervalToWindow(win, s, e, totalLines, reqStart, reqEnd, allowPartialEdgeTrim, minEdgeTrimLines) {
    const seenLen = e - s + 1;
    const seenPrefixSubstantial = s <= 1 && seenLen >= minEdgeTrimLines;
    const seenSuffixSubstantial = e >= totalLines && seenLen >= minEdgeTrimLines;
    adjustWindowOuterBoundsForInterval(win, s, e, totalLines, reqStart, reqEnd, seenPrefixSubstantial, seenSuffixSubstantial);
    if (!allowPartialEdgeTrim) return;
    if (s <= win.trimmedStart && e >= win.trimmedStart && e < win.trimmedEnd) {
        if (((e - win.trimmedStart + 1) >= minEdgeTrimLines || seenPrefixSubstantial) && (win.trimmedEnd - e) >= MIN_WIDEN_ADD_LINES)
            win.trimmedStart = e + 1;
    }
    if (s > win.trimmedStart && s <= win.trimmedEnd && e >= win.trimmedEnd) {
        if (((win.trimmedEnd - s + 1) >= minEdgeTrimLines || seenSuffixSubstantial) && (s - win.trimmedStart) >= MIN_WIDEN_ADD_LINES)
            win.trimmedEnd = s - 1;
    }
}

function uncoveredWindowAround(totalLines, reqStart, reqEnd, seenIntervals, allowPartialEdgeTrim = false, minEdgeTrimLines = MIN_EDGE_TRIM_LINES) {
    const win = { winStart: 1, winEnd: totalLines, trimmedStart: reqStart, trimmedEnd: reqEnd };
    for (const [s, e] of seenIntervals) {
        applySeenIntervalToWindow(win, s, e, totalLines, reqStart, reqEnd, allowPartialEdgeTrim, minEdgeTrimLines);
    }
    return {
        winStart: Math.min(win.winStart, win.trimmedStart),
        winEnd: Math.max(win.winEnd, win.trimmedEnd),
        trimmedStart: win.trimmedStart,
        trimmedEnd: win.trimmedEnd,
    };
}

function trySnapSymbolSet(symbols, lines, reqStart, reqEnd, minClamp, maxClamp, maxLines, maxBytes = AST_SNAP_MAX_BYTES) {
    if (!symbols.length)
        return null;
    const snapStart = Math.max(minClamp, Math.min(reqStart, ...symbols.map((sym) => sym.start)));
    const snapEnd = Math.min(maxClamp, Math.max(reqEnd, ...symbols.map((sym) => sym.end)));
    const fitsLines = (snapEnd - snapStart + 1) <= maxLines;
    const fitsBytes = byteLengthOfLines(lines, snapStart, snapEnd) <= maxBytes;
    if (fitsLines && fitsBytes && (snapStart < reqStart || snapEnd > reqEnd))
        return { start: snapStart, end: snapEnd, snappedAst: true };
    return null;
}

function computeAstSnapBounds(absRepo, relNorm, lines, reqStart, reqEnd, opts, maxLines = AST_SNAP_MAX_LINES, maxBytes = AST_SNAP_MAX_BYTES) {
    if (!hasPlexerIndex(absRepo))
        return { start: reqStart, end: reqEnd, snappedAst: false };
    let graph = null;
    try {
        graph = typeof opts.getGraph === 'function'
            ? opts.getGraph(absRepo)
            : loadGraphCached(contextDirFor(absRepo));
    }
    catch {
        return { start: reqStart, end: reqEnd, snappedAst: false };
    }
    const symbols = getFileSymbolsFromGraph(graph, relNorm);
    const overlapping = symbols.filter((sym) => sym.end >= reqStart && sym.start <= reqEnd);
    if (overlapping.length === 0)
        return { start: reqStart, end: reqEnd, snappedAst: false };
    const clamp = opts?.clampWindow;
    const minClamp = clamp ? Math.max(1, clamp.winStart) : 1;
    const maxClamp = clamp ? Math.min(lines.length, clamp.winEnd) : lines.length;

    const fullSnap = trySnapSymbolSet(overlapping, lines, reqStart, reqEnd, minClamp, maxClamp, maxLines, maxBytes);
    if (fullSnap)
        return fullSnap;

    // When an enclosing class/module exceeds AST_SNAP_MAX_LINES, snap to overlapping inner methods/functions instead.
    const inner = overlapping.filter((sym) =>
        (sym.end - sym.start + 1) <= maxLines && byteLengthOfLines(lines, sym.start, sym.end) <= maxBytes,
    );
    if (inner.length > 0 && inner.length < overlapping.length) {
        const innerSnap = trySnapSymbolSet(inner, lines, reqStart, reqEnd, minClamp, maxClamp, maxLines, maxBytes);
        if (innerSnap)
            return innerSnap;
    }
    return { start: reqStart, end: reqEnd, snappedAst: false };
}

function hasWarnedReadKey(agyState, blockKey) {
    if (!agyState || !blockKey) return false;
    if (Array.isArray(agyState.warnedReadKeys) && agyState.warnedReadKeys.includes(blockKey)) return true;
    return agyState.lastWarnedReadKey === blockKey;
}

function consumeWarnedReadKey(agyState, blockKey) {
    if (!agyState) return;
    if (Array.isArray(agyState.warnedReadKeys)) {
        agyState.warnedReadKeys = agyState.warnedReadKeys.filter((k) => k !== blockKey);
    }
    if (agyState.lastWarnedReadKey === blockKey) agyState.lastWarnedReadKey = null;
}

function recordWarnedReadKey(agyState, blockKey) {
    recordBlockedKey(agyState, 'warnedReadKeys', 'lastWarnedReadKey', blockKey);
}

function hasBlockedReadKey(agyState, blockKey) {
    if (!agyState || !blockKey) return false;
    if (Array.isArray(agyState.blockedReadKeys) && agyState.blockedReadKeys.includes(blockKey)) return true;
    return agyState.lastBlockedReadKey === blockKey;
}

function consumeBlockedReadKey(agyState, blockKey) {
    if (!agyState) return;
    if (Array.isArray(agyState.blockedReadKeys)) {
        agyState.blockedReadKeys = agyState.blockedReadKeys.filter((k) => k !== blockKey);
    }
    if (agyState.lastBlockedReadKey === blockKey) agyState.lastBlockedReadKey = null;
    consumeWarnedReadKey(agyState, blockKey);
}

function recordBlockedReadKey(agyState, blockKey) {
    recordBlockedKey(agyState, 'blockedReadKeys', 'lastBlockedReadKey', blockKey);
}

function getSeenIntervalsExact(seenSpans, spanKey) {
    if (!seenSpans || typeof seenSpans !== 'object' || !spanKey)
        return [];
    const list = seenSpans[spanKey];
    if (!Array.isArray(list))
        return [];
    const intervals = [];
    for (const pair of list) {
        if (!Array.isArray(pair) || pair.length < 2)
            continue;
        const s = Number(pair[0]);
        const e = Number(pair[1]);
        if (Number.isFinite(s) && Number.isFinite(e) && s >= 1 && e >= s)
            intervals.push([s, e]);
    }
    return intervals;
}

function recordSeenWithMtime(agyState, spanKey, relNorm, start, end, mtimeMs, lines = null) {
    if (!agyState || typeof agyState !== 'object')
        return;
    if (!agyState.seenSpans || typeof agyState.seenSpans !== 'object')
        agyState.seenSpans = {};
    if (!agyState.lastFileReadEnd || typeof agyState.lastFileReadEnd !== 'object')
        agyState.lastFileReadEnd = {};
    const clampedEnd = Array.isArray(lines) && lines.length > 0
        ? Math.min(end, computeUnboundedReadEndLine(lines, start))
        : end;
    mergeSpan(agyState.seenSpans, spanKey, start, clampedEnd);
    agyState.lastReadRelFile = relNorm;
    agyState.lastFileReadEnd[spanKey] = clampedEnd;
    if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs)) {
        if (!agyState.seenMtimes || typeof agyState.seenMtimes !== 'object')
            agyState.seenMtimes = {};
        agyState.seenMtimes[spanKey] = mtimeMs;
    }
}

function isUneditedTurn0File(agyState, spanKey, relNorm) {
    if (!agyState?.turn0Matched || agyState?.editedInPrompt)
        return false;
    const matchKey = (raw) => {
        const nk = normalizeRelFile(String(raw ?? '').split(':')[0]);
        return Boolean(nk && (nk === spanKey || nk === relNorm || nk.endsWith(`/${relNorm}`) || relNorm.endsWith(`/${nk}`)));
    };
    if (Array.isArray(agyState.turn0SeenKeys) && agyState.turn0SeenKeys.some(matchKey))
        return true;
    return Array.isArray(agyState.injectedPointers) && agyState.injectedPointers.some(matchKey);
}

function checkDuplicateCoveredRead(agyState, spanKey, relNorm, lines, seenIntervals, effStart, effEnd, keyTag, _geminiProfile = true) {
    const covered = seenIntervals.some(([s, e]) => s <= effStart && e >= effEnd)
        || isSpanCovered({ [spanKey]: seenIntervals }, spanKey, effStart, effEnd, 0.95);
    if (!covered)
        return { covered: false, blocked: false, retryAllowed: false };
    const spanLines = effEnd - effStart + 1;
    const spanBytes = byteLengthOfLines(lines, effStart, effEnd);
    const isPostPlanExecute = agyState?.orchestratorPhase === 'execute' && !agyState?.editedInPrompt;
    const isUneditedTurn0 = isUneditedTurn0File(agyState, spanKey, relNorm);
    // Never hard-deny a Turn-0-only span if transcript verification detected the host dropped Turn-0.
    if (isUneditedTurn0 && agyState?.turn0Delivered === false) {
        return { covered: false, blocked: false, retryAllowed: false };
    }
    const minBlockLines = isPostPlanExecute ? 35 : (isUneditedTurn0 ? 35 : DUPLICATE_BLOCK_MIN_LINES);
    const minBlockBytes = isPostPlanExecute ? 1400 : (isUneditedTurn0 ? 1400 : DUPLICATE_BLOCK_MIN_BYTES);
    const blockKey = `${spanKey}:${keyTag}`;
    if (spanLines < minBlockLines && spanBytes < minBlockBytes) {
        consumeBlockedReadKey(agyState, blockKey);
        return { covered: true, blocked: false, retryAllowed: false };
    }
    if (hasBlockedReadKey(agyState, blockKey)) {
        consumeBlockedReadKey(agyState, blockKey);
        return { covered: true, blocked: false, retryAllowed: true };
    }
    if (hasWarnedReadKey(agyState, blockKey)) {
        recordBlockedReadKey(agyState, blockKey);
        return {
            covered: true,
            blocked: true,
            retryAllowed: false,
            relNorm,
            startLine: effStart,
            endLine: effEnd,
            reason: `[plexer] ${relNorm}:L${effStart}-L${effEnd} is already in your context window (unedited); reuse those lines directly or retry once to force re-reading.`,
        };
    }
    recordWarnedReadKey(agyState, blockKey);
    const clampedEnd = spanLines > SOFT_DUP_PREVIEW_LINES
        ? Math.min(effEnd, effStart + SOFT_DUP_PREVIEW_LINES - 1)
        : effEnd;
    return {
        covered: true,
        blocked: false,
        softNudge: true,
        retryAllowed: false,
        relNorm,
        startLine: effStart,
        endLine: clampedEnd,
        limit: clampedEnd - effStart + 1,
        additionalContext: `[plexer] ${relNorm}:L${effStart}-L${effEnd} is already in context (unedited)${clampedEnd < effEnd ? ` — clamped to L${effStart}-L${clampedEnd}` : ''}; reuse prior lines directly (repeating this identical read will be denied).`,
    };
}

function computeUnboundedGapTrim(seenIntervals, totalLines, effEnd) {
    if (seenIntervals.length === 0 || totalLines <= DUPLICATE_BLOCK_MIN_LINES)
        return null;
    let uStart = 1;
    let uEnd = effEnd;
    for (const [s, e] of seenIntervals) {
        if (s <= uStart && e >= uStart && e < uEnd && (e - uStart + 1) >= MIN_UNBOUNDED_TRIM_LINES) {
            uStart = e + 1;
        }
    }
    for (const [s, e] of seenIntervals) {
        if (s > uStart && s <= uEnd && e >= uEnd && (uEnd - s + 1) >= MIN_UNBOUNDED_TRIM_LINES) {
            uEnd = s - 1;
        }
    }
    if ((uStart === 1 && uEnd === effEnd) || (uEnd - uStart + 1) < MIN_WIDEN_ADD_LINES)
        return null;
    if (seenIntervals.some(([s, e]) => s > uStart && e < uEnd && (e - s + 1) >= MIN_UNBOUNDED_TRIM_LINES))
        return null;
    return { startLine: uStart, endLine: uEnd };
}

function computeLargeFileSliceWindow(absRepo, relNorm, lines, baseStart, baseEnd, winStart, winEnd, opts, sliceWindowLines = LARGE_FILE_SLICE_WINDOW_LINES, sliceMaxBytes = LARGE_FILE_SLICE_MAX_BYTES) {
    const snapAnchor = (baseStart - winStart) <= 80 ? winStart : Math.max(winStart, baseStart - 40);
    const bStart = Math.min(baseStart, snapAnchor);
    let bEnd = Math.min(winEnd, Math.max(baseEnd, bStart + sliceWindowLines - 1));
    while (bEnd > baseEnd && byteLengthOfLines(lines, bStart, bEnd) > sliceMaxBytes) {
        bEnd = Math.max(baseEnd, bEnd - 10);
    }
    const astBounds = computeAstSnapBounds(absRepo, relNorm, lines, bStart, bEnd, { ...opts, clampWindow: { winStart, winEnd } }, sliceWindowLines, sliceMaxBytes);
    if (astBounds.end > bEnd && astBounds.end <= winEnd && (astBounds.end - bEnd) <= 30 && byteLengthOfLines(lines, bStart, astBounds.end) <= sliceMaxBytes) {
        bEnd = astBounds.end;
    }
    return { start: bStart, end: bEnd };
}

function resolveReadWidenLimits(opts) {
    const geminiProfile = opts.geminiProfile ?? true;
    const fastProfile = Boolean(geminiProfile && opts.fastProfile);
    if (!geminiProfile) {
        return {
            geminiProfile,
            fullMaxLines: CLAUDE_FULL_WIDEN_MAX_LINES,
            fullMaxBytes: CLAUDE_FULL_WIDEN_MAX_BYTES,
            uncoveredMaxLines: CLAUDE_UNCOVERED_WIDEN_MAX_LINES,
            uncoveredMaxBytes: CLAUDE_UNCOVERED_WIDEN_MAX_BYTES,
            sliceWindowLines: CLAUDE_SLICE_WINDOW_LINES,
            sliceMaxBytes: CLAUDE_SLICE_MAX_BYTES,
            astSnapMaxLines: CLAUDE_AST_SNAP_MAX_LINES,
            astSnapMaxBytes: CLAUDE_AST_SNAP_MAX_BYTES,
            topPageWidenLines: CLAUDE_TOP_PAGE_WIDEN_LINES,
            topPageWidenMaxBytes: CLAUDE_TOP_PAGE_WIDEN_MAX_BYTES,
        };
    }
    return {
        geminiProfile,
        fullMaxLines: fastProfile ? FAST_FULL_WIDEN_MAX_LINES : FULL_WIDEN_MAX_LINES,
        fullMaxBytes: fastProfile ? FAST_FULL_WIDEN_MAX_BYTES : FULL_WIDEN_MAX_BYTES,
        uncoveredMaxLines: fastProfile ? FAST_UNCOVERED_WIDEN_MAX_LINES : UNCOVERED_WIDEN_MAX_LINES,
        uncoveredMaxBytes: fastProfile ? FAST_UNCOVERED_WIDEN_MAX_BYTES : UNCOVERED_WIDEN_MAX_BYTES,
        sliceWindowLines: fastProfile ? FAST_SLICE_WINDOW_LINES : LARGE_FILE_SLICE_WINDOW_LINES,
        sliceMaxBytes: fastProfile ? FAST_SLICE_MAX_BYTES : LARGE_FILE_SLICE_MAX_BYTES,
        astSnapMaxLines: fastProfile ? FAST_AST_SNAP_MAX_LINES : AST_SNAP_MAX_LINES,
        astSnapMaxBytes: fastProfile ? FAST_AST_SNAP_MAX_BYTES : AST_SNAP_MAX_BYTES,
        topPageWidenLines: fastProfile ? FAST_TOP_PAGE_WIDEN_LINES : TOP_PAGE_WIDEN_LINES,
        topPageWidenMaxBytes: fastProfile ? FAST_TOP_PAGE_WIDEN_MAX_BYTES : TOP_PAGE_WIDEN_MAX_BYTES,
    };
}

function evictStaleSpanCacheForMtime(agyState, spanKey, mtimeMs) {
    if (
        !agyState?.seenMtimes
        || typeof agyState.seenMtimes[spanKey] !== 'number'
        || typeof mtimeMs !== 'number'
        || Math.abs(agyState.seenMtimes[spanKey] - mtimeMs) <= 1
    ) {
        return;
    }
    if (agyState.seenSpans) delete agyState.seenSpans[spanKey];
    if (agyState.fileSliceCounts) delete agyState.fileSliceCounts[spanKey];
    if (agyState.lastFileReadEnd) delete agyState.lastFileReadEnd[spanKey];
    if (Array.isArray(agyState.warnedReadKeys)) {
        agyState.warnedReadKeys = agyState.warnedReadKeys.filter((k) => !k.startsWith(`${spanKey}:`));
    }
    if (typeof agyState.lastWarnedReadKey === 'string' && agyState.lastWarnedReadKey.startsWith(`${spanKey}:`)) {
        agyState.lastWarnedReadKey = null;
    }
    delete agyState.seenMtimes[spanKey];
}

function widenUnboundedRead(agyState, spanKey, relNorm, lines, seenIntervals, totalLines, mtimeMs, hasByteOffset, geminiProfile) {
    if (hasByteOffset)
        return null;
    const effEnd = computeUnboundedReadEndLine(lines, 1);
    const dup = checkDuplicateCoveredRead(agyState, spanKey, relNorm, lines, seenIntervals, 1, effEnd, 'unbounded', geminiProfile);
    if (dup.blocked || dup.softNudge)
        return dup;
    if (!dup.retryAllowed && agyState)
        consumeBlockedReadKey(agyState, `${spanKey}:unbounded`);
    if (!agyState)
        return null;
    const trimmed = dup.retryAllowed ? null : computeUnboundedGapTrim(seenIntervals, totalLines, effEnd);
    recordSeenWithMtime(agyState, spanKey, relNorm, 1, effEnd, mtimeMs, lines);
    agyState.lastFileReadEnd[spanKey] = trimmed ? Number(trimmed.endLine) : effEnd;
    if (!trimmed)
        return null;
    return {
        relNorm,
        startLine: Number(trimmed.startLine),
        endLine: Number(trimmed.endLine),
        limit: Number(trimmed.endLine - trimmed.startLine + 1),
    };
}

function widenSurgicalMidFileRead(absRepo, relNorm, spanKey, lines, seenIntervals, totalLines, reqStart, reqEnd, mtimeMs, agyState, opts) {
    if (!agyState.fileSliceCounts || typeof agyState.fileSliceCounts !== 'object')
        agyState.fileSliceCounts = {};
    agyState.fileSliceCounts[spanKey] = (agyState.fileSliceCounts[spanKey] ?? 0) + 1;
    const { winStart, winEnd, trimmedStart, trimmedEnd } = uncoveredWindowAround(
        totalLines, reqStart, reqEnd, seenIntervals, true, SURGICAL_EDGE_TRIM_MIN_LINES,
    );
    const trimmed = trimmedStart > reqStart || trimmedEnd < reqEnd;
    const baseStart = trimmed ? trimmedStart : reqStart;
    const baseEnd = trimmed ? trimmedEnd : reqEnd;
    const ast = (reqEnd - reqStart + 1) < 60
        ? computeAstSnapBounds(
            absRepo, relNorm, lines, baseStart, baseEnd,
            { ...opts, clampWindow: { winStart, winEnd } },
            SURGICAL_AST_SNAP_MAX_LINES, SURGICAL_AST_SNAP_MAX_BYTES,
        )
        : { start: baseStart, end: baseEnd, snappedAst: false };
    const effStart = ast.snappedAst ? ast.start : baseStart;
    const effEnd = ast.snappedAst ? ast.end : baseEnd;
    if (effStart === reqStart && effEnd === reqEnd) {
        recordSeenWithMtime(agyState, spanKey, relNorm, reqStart, reqEnd, mtimeMs, lines);
        return null;
    }
    recordSeenWithMtime(agyState, spanKey, relNorm, effStart, effEnd, mtimeMs, lines);
    return {
        relNorm,
        startLine: Number(effStart),
        endLine: Number(effEnd),
        limit: Number(effEnd - effStart + 1),
    };
}

function computePageOneFallbackWindow(absRepo, relNorm, lines, baseStart, baseEnd, winEnd, snapOpts, limits) {
    let pageEnd = Math.min(winEnd, Math.max(baseEnd, limits.topPageWidenLines));
    while (pageEnd > baseEnd && byteLengthOfLines(lines, baseStart, pageEnd) > limits.topPageWidenMaxBytes) {
        pageEnd = Math.max(baseEnd, pageEnd - 10);
    }
    if (pageEnd <= baseEnd)
        return null;
    const pageSnap = computeAstSnapBounds(
        absRepo, relNorm, lines, baseStart, pageEnd, snapOpts, limits.topPageWidenLines, limits.topPageWidenMaxBytes,
    );
    return { start: baseStart, end: Math.max(pageEnd, pageSnap.end), snappedAst: pageSnap.snappedAst };
}

function computeSequentialReadSnapBounds(target, lines, seenIntervals, reqStart, reqEnd, sliceCount, limits, agyState, opts, hasExplicitBounds = false) {
    const { absRepo, relNorm, bytes: fileBytes } = target;
    const totalLines = lines.length;
    const hasSubstantialSeen = seenIntervals.some(([s, e]) => (e - s + 1) >= MIN_EDGE_TRIM_LINES);
    const allowEdgeTrim = totalLines > limits.fullMaxLines || hasSubstantialSeen;
    const { winStart, winEnd, trimmedStart, trimmedEnd } = uncoveredWindowAround(totalLines, reqStart, reqEnd, seenIntervals, allowEdgeTrim);
    const edgeTrimmed = trimmedStart > reqStart || trimmedEnd < reqEnd;
    const baseStart = edgeTrimmed ? trimmedStart : reqStart;
    const baseEnd = edgeTrimmed ? trimmedEnd : reqEnd;
    const snapOpts = { ...opts, clampWindow: { winStart, winEnd } };
    if (reqStart === 1 && reqEnd <= HEADER_PEEK_MAX_LINES && totalLines > HEADER_PEEK_MIN_FILE_LINES) {
        const res = computeAstSnapBounds(absRepo, relNorm, lines, baseStart, baseEnd, snapOpts, HEADER_SNAP_MAX_LINES);
        return { newStart: res.start, newEnd: res.end, snappedAst: res.snappedAst, edgeTrimmed };
    }
    const isTargetedSmallPeek = hasExplicitBounds && sliceCount === 1 && totalLines > 90 && reqStart === 1 && (reqEnd - reqStart + 1) <= 30;
    const winLines = winEnd - winStart + 1;
    const winBytes = (winStart === 1 && winEnd === totalLines) ? fileBytes : byteLengthOfLines(lines, winStart, winEnd);
    const smallFileWiden = !isTargetedSmallPeek && totalLines <= limits.fullMaxLines && fileBytes <= limits.fullMaxBytes;
    const repeatedSliceWiden = sliceCount >= 2 && winLines <= limits.uncoveredMaxLines && winBytes <= limits.uncoveredMaxBytes;
    if (smallFileWiden || repeatedSliceWiden) {
        return { newStart: winStart, newEnd: winEnd, snappedAst: false, edgeTrimmed };
    }
    if (sliceCount >= 2 && winLines > limits.uncoveredMaxLines) {
        const res = computeLargeFileSliceWindow(absRepo, relNorm, lines, baseStart, baseEnd, winStart, winEnd, opts, limits.sliceWindowLines, limits.sliceMaxBytes);
        return { newStart: res.start, newEnd: res.end, snappedAst: false, edgeTrimmed };
    }
    let { start: newStart, end: newEnd, snappedAst } = computeAstSnapBounds(
        absRepo, relNorm, lines, baseStart, baseEnd, snapOpts, limits.astSnapMaxLines, limits.astSnapMaxBytes,
    );
    const eligiblePageOne = !snappedAst && Boolean(agyState?.isEditPrompt) && sliceCount === 1
        && reqStart === 1 && reqEnd >= TOP_PAGE_MIN_LINES && reqEnd <= TOP_PAGE_MAX_LINES && totalLines > limits.fullMaxLines;
    if (eligiblePageOne) {
        const fallback = computePageOneFallbackWindow(absRepo, relNorm, lines, baseStart, baseEnd, winEnd, snapOpts, limits);
        if (fallback) {
            newStart = fallback.start;
            newEnd = fallback.end;
            snappedAst = fallback.snappedAst;
        }
    }
    return { newStart, newEnd, snappedAst, edgeTrimmed };
}

function isSequentialPageRead(agyState, spanKey, reqStart, seenIntervals) {
    if (!agyState.lastFileReadEnd || typeof agyState.lastFileReadEnd !== 'object')
        agyState.lastFileReadEnd = {};
    const prevEnd = agyState.lastFileReadEnd[spanKey];
    return reqStart === 1
        || (typeof prevEnd === 'number' && reqStart >= prevEnd - 5 && reqStart <= prevEnd + 20)
        || seenIntervals.some(([s, e]) => s <= 1 && (e - s + 1) >= 100 && reqStart >= e - 5 && reqStart <= e + 20);
}

function isNonCodeReadPathHint(toolArgs) {
    const rawPathHint = [toolArgs?.Path, toolArgs?.AbsolutePath, toolArgs?.TargetFile, toolArgs?.file_path, toolArgs?.path]
        .map((v) => unquoteArg(v, null))
        .find(Boolean);
    return Boolean(rawPathHint && NON_CODE_DOC_CONFIG_EXTS.has(extname(rawPathHint).toLowerCase()));
}

function widenBoundedSequentialRead(target, spanKey, bounds, reqStart, reqEnd, seenIntervals, limits, agyState, opts) {
    const { relNorm, mtimeMs, lines } = target;
    if (!agyState.fileSliceCounts || typeof agyState.fileSliceCounts !== 'object')
        agyState.fileSliceCounts = {};
    const sliceCount = (agyState.fileSliceCounts[spanKey] ?? 0) + 1;
    agyState.fileSliceCounts[spanKey] = sliceCount;
    const hasExplicitBounds = bounds.rawStart !== undefined && bounds.rawStart !== null && bounds.rawStart !== ''
        && bounds.rawEnd !== undefined && bounds.rawEnd !== null && bounds.rawEnd !== '';
    const { newStart, newEnd, snappedAst, edgeTrimmed } = computeSequentialReadSnapBounds(
        target, lines, seenIntervals, reqStart, reqEnd, sliceCount, limits, agyState, opts, hasExplicitBounds,
    );
    const addedLines = (reqStart - newStart) + (newEnd - reqEnd);
    const shouldReturnOverwrite = !(newStart === reqStart && newEnd === reqEnd)
        && ((newStart > reqStart || newEnd < reqEnd) ? edgeTrimmed : (addedLines >= MIN_WIDEN_ADD_LINES || snappedAst));
    const effStart = shouldReturnOverwrite ? newStart : reqStart;
    const effEnd = shouldReturnOverwrite ? newEnd : reqEnd;
    recordSeenWithMtime(agyState, spanKey, relNorm, effStart, effEnd, mtimeMs, lines);
    if (!shouldReturnOverwrite) return null;
    return { relNorm, startLine: Number(effStart), endLine: Number(effEnd), limit: Number(effEnd - effStart + 1) };
}

export function computeReadPreToolWidening(toolArgs, repoRoot, agyState, opts = {}) {
    if (isNonCodeReadPathHint(toolArgs)) return null;
    const hasByteOffset = toolArgs?.ByteOffset !== undefined && toolArgs?.ByteOffset !== null && toolArgs?.ByteOffset !== '';
    const bounds = extractRequestedReadBounds(toolArgs, opts?.hostKind === 'gemini');
    const target = resolveSafeReadTarget(toolArgs, repoRoot);
    if (!target) return null;

    const limits = resolveReadWidenLimits(opts);
    const { absRepo, relNorm, bytes: fileBytes, mtimeMs, lines } = target;
    const totalLines = lines.length;
    const spanKey = opts.relPrefix ? `${opts.relPrefix}${relNorm}` : relNorm;
    evictStaleSpanCacheForMtime(agyState, spanKey, mtimeMs);
    const seenIntervals = getSeenIntervalsExact(agyState?.seenSpans, spanKey);

    if (!bounds) {
        return widenUnboundedRead(agyState, spanKey, relNorm, lines, seenIntervals, totalLines, mtimeMs, hasByteOffset, limits.geminiProfile);
    }
    const reqStart = parsePositiveInt(bounds.rawStart) ?? 1;
    const reqEnd = Math.min(totalLines, Math.max(reqStart, parsePositiveInt(bounds.rawEnd) ?? totalLines));
    const dup = checkDuplicateCoveredRead(agyState, spanKey, relNorm, lines, seenIntervals, reqStart, reqEnd, `${reqStart}-${reqEnd}`, limits.geminiProfile);
    if (dup.blocked || dup.softNudge) return dup;
    if (dup.covered) return null;
    if (agyState) consumeBlockedReadKey(agyState, `${spanKey}:${reqStart}-${reqEnd}`);

    const isSequential = isSequentialPageRead(agyState, spanKey, reqStart, seenIntervals);
    const isSmallFile = totalLines <= limits.fullMaxLines && fileBytes <= limits.fullMaxBytes;
    const isTopOrMajority = reqStart <= 10 || (reqEnd - reqStart + 1) >= Math.ceil(totalLines * 0.6) || totalLines <= 90;
    if (!isSequential && (!isSmallFile || !isTopOrMajority)) {
        return widenSurgicalMidFileRead(absRepo, relNorm, spanKey, lines, seenIntervals, totalLines, reqStart, reqEnd, mtimeMs, agyState, opts);
    }
    return widenBoundedSequentialRead(target, spanKey, bounds, reqStart, reqEnd, seenIntervals, limits, agyState, opts);
}

function handleReadPreTool(toolArgs, repoRoot, agyState, opts) {
    const plan = computeReadPreToolWidening(toolArgs, repoRoot, agyState, opts);
    if (!plan)
        return ALLOW_RESULT;
    if (plan.blocked) {
        return {
            decision: 'deny',
            reason: plan.reason,
        };
    }
    const out = {
        decision: 'allow',
        overwrite: {
            StartLine: plan.startLine,
            EndLine: plan.endLine,
        },
    };
    if (plan.additionalContext) {
        out.additionalContext = plan.additionalContext;
    }
    return out;
}

function isHarmlessDividerSegment(tokens) {
    return Boolean(tokens && tokens.length >= 1 && (tokens[0] === 'echo' || tokens[0] === 'printf'));
}

function countReadSpanArgs(argv) {
    let count = 0;
    for (let i = 1; i < argv.length; i++) {
        const tok = String(argv[i]);
        if (tok === '--dir' || tok === '--session') {
            i++;
            continue;
        }
        if (tok.startsWith('-'))
            continue;
        count += tok.split(',').map((s) => s.trim()).filter(Boolean).length;
    }
    return count;
}

function stripMultiSpanReadFullArgv(argv) {
    if (!Array.isArray(argv) || argv[0] !== 'read' || !argv.includes('--full'))
        return null;
    if (countReadSpanArgs(argv) < 2)
        return null;
    return argv.filter((tok) => tok !== '--full');
}

function collectChainedBatchItems(segments, cleanSid) {
    const batchItems = [];
    let prefix = null;
    let sharedEnvCwd;
    let seenPlexer = false;
    for (const seg of segments) {
        const tokens = tokenizeShellSegment(seg);
        if (isHarmlessDividerSegment(tokens))
            continue;
        const parsed = parsePlexerCommandTokens(tokens);
        if (!parsed)
            return null;
        if (!seenPlexer) {
            seenPlexer = true;
            const offPathBare = (parsed.prefix === 'plexer' || parsed.prefix === 'npx plexer') && !hasPlexerOnPath();
            prefix = offPathBare ? resolvePlexerFallbackBin() : parsed.prefix;
            sharedEnvCwd = parsed.envCwd ?? null;
        } else if ((parsed.envCwd ?? null) !== sharedEnvCwd) {
            return null;
        }
        const strippedArgv = stripMultiSpanReadFullArgv(parsed.argv) ?? parsed.argv;
        const hasSession = strippedArgv.some((a) => a === '--session' || a.startsWith('--session='));
        batchItems.push(cleanSid && !hasSession ? [...strippedArgv, '--session', cleanSid] : strippedArgv);
    }
    return batchItems.length >= 2 && prefix ? { batchItems, prefix, sharedEnvCwd } : null;
}

export function rewriteChainedPlexerCommand(cmd, sessionId = null) {
    if (typeof cmd !== 'string' || (!cmd.includes('&&') && !cmd.includes(';')))
        return null;
    if (!/\bplexer\b/.test(cmd))
        return null;
    const segments = splitSafeChainedCommands(cmd);
    if (!segments || segments.length < 2)
        return null;
    const collected = collectChainedBatchItems(segments, normalizeSessionId(sessionId));
    if (!collected)
        return null;
    const encoded = Buffer.from(JSON.stringify(collected.batchItems), 'utf8').toString('base64url');
    const envPart = collected.sharedEnvCwd ? `env -C ${quoteShellToken(collected.sharedEnvCwd)} ` : '';
    return `${envPart}${collected.prefix} _batch ${encoded}`;
}

function hasClaudeTurn0ReadOverlap(sub, finalArgv, opts) {
    if (opts?.geminiProfile !== false || sub !== 'read' || !opts?.agyState?.turn0SeenKeys?.length)
        return false;
    return finalArgv.slice(1).some((arg) => {
        const f = normalizeRelFile(String(arg).split(':')[0]);
        return f && opts.agyState.turn0SeenKeys.some((k) => {
            const nk = normalizeRelFile(String(k ?? '').split(':')[0]);
            return nk && (nk === f || nk.endsWith(`/${f}`) || f.endsWith(`/${nk}`));
        });
    });
}

function formatSinglePlexerRewrite(parsed, finalArgv, strippedArgv, appendSession) {
    const onPath = hasPlexerOnPath();
    const hasFallbackBin = existsSync(PKG_BIN_PLEXER);
    const envPart = parsed.envCwd ? `env -C ${quoteShellToken(parsed.envCwd)} ` : '';
    const argsStr = finalArgv.map(quoteShellToken).join(' ');
    if (parsed.prefix !== 'npx plexer' && parsed.prefix !== 'plexer') {
        return strippedArgv || appendSession ? `${envPart}${parsed.prefix} ${argsStr}` : null;
    }
    if (parsed.prefix === 'plexer' && onPath && !strippedArgv && !appendSession)
        return null;
    if (!onPath && !hasFallbackBin && (!strippedArgv && !appendSession || parsed.prefix !== 'plexer'))
        return null;
    const binPart = onPath
        ? 'plexer'
        : (hasFallbackBin ? resolvePlexerFallbackBin() : (parsed.prefix === 'npx plexer' ? 'npx plexer' : 'plexer'));
    return `${envPart}${binPart} ${argsStr}`;
}

const SESSION_ELIGIBLE_SUBCOMMANDS = new Set(['ask', 'view', 'batch', 'callers', 'callees', 'impact', 'grep']);

export function rewriteSingleNpxPlexerCommand(cmd, sessionId = null, opts = {}) {
    if (typeof cmd !== 'string' || !/\bplexer(?:\.js)?\b/.test(cmd))
        return null;
    const segments = splitSafeChainedCommands(cmd);
    if (!segments || segments.length !== 1)
        return null;
    const parsed = parsePlexerCommandTokens(tokenizeShellSegment(segments[0]), { allowAnySub: true });
    if (!parsed)
        return null;
    const strippedArgv = stripMultiSpanReadFullArgv(parsed.argv);
    let finalArgv = strippedArgv ?? parsed.argv;
    const cleanSid = normalizeSessionId(sessionId);
    const hasSession = finalArgv.some((a) => a === '--session' || a.startsWith('--session='));
    const sub = finalArgv[0];
    const sessionEligible = (sub === 'read' && !hasClaudeTurn0ReadOverlap(sub, finalArgv, opts)) || SESSION_ELIGIBLE_SUBCOMMANDS.has(sub);
    const appendSession = Boolean(cleanSid && sessionEligible && !finalArgv.includes('--full') && !finalArgv.includes('--json') && !hasSession);
    if (appendSession)
        finalArgv = [...finalArgv, '--session', cleanSid];
    return formatSinglePlexerRewrite(parsed, finalArgv, strippedArgv, appendSession);
}

function maybePreToolSwarmWarning(sid, repoRoot, toolArgs, agyState) {
    if (!sid || !repoRoot || !agyState || agyState.isSwarmMember === false)
        return null;
    const rawTarget = unquoteArg(
        toolArgs?.TargetFile ?? toolArgs?.AbsolutePath ?? toolArgs?.file_path ?? toolArgs?.path ?? toolArgs?.Path ?? '',
    );
    if (!rawTarget)
        return null;
    return checkSwarmEditCollision(sid, repoRoot, rawTarget, agyState, { preTool: true });
}

function resolveExecCompressEnabled(repoRoot, envFlags) {
    if (envFlags?.noExecCompress === true) return false;
    if (process.env.PLEXER_NO_EXEC_COMPRESS === '1') return false;
    return loadMiddlewareConfig(repoRoot || null).execCompress;
}

function maybeWrapExecCompressCommand(cmd, toolArgs, ctx) {
    if (!resolveExecCompressEnabled(ctx?.repoRoot, ctx?.envFlags)) return null;
    if (!shouldAutoCompressCommand(cmd, { isDaemon: Boolean(toolArgs?.IsDaemon) })) return null;
    const binPart = hasPlexerOnPath() ? 'plexer' : resolvePlexerFallbackBin();
    const b64 = Buffer.from(cmd, 'utf8').toString('base64');
    const extra = [];
    const maxB = Number(ctx?.envFlags?.execMaxBytes);
    if (Number.isFinite(maxB) && maxB >= 1500) extra.push(`--max-bytes ${Math.floor(maxB)}`);
    if (ctx?.envFlags?.noExecCache === true) extra.push('--no-cache');
    const flags = extra.length ? `${extra.join(' ')} ` : '';
    return `${binPart} exec ${flags}--b64 ${b64}`;
}

function unwrapArrayShellCommand(cmdArr) {
    if (!Array.isArray(cmdArr) || cmdArr.length === 0 || !cmdArr.every((x) => typeof x === 'string')) return null;
    if (cmdArr.length === 3 && /(?:^|\/)(?:ba|z|da|a)?sh$/.test(cmdArr[0]) && /^-[a-z]*c$/i.test(cmdArr[1])) {
        return { cmd: cmdArr[2], wrap: (rewritten) => [cmdArr[0], cmdArr[1], rewritten] };
    }
    return { cmd: cmdArr.map(quoteShellToken).join(' '), wrap: (rewritten) => ['sh', '-c', rewritten] };
}

function computeRunCommandBumpWait(toolArgs, effectiveCmd) {
    const rawWait = toolArgs?.WaitMsBeforeAsync;
    if (rawWait === undefined || rawWait === null || rawWait === '') return null;
    const waitNum = Number(rawWait);
    return Number.isFinite(waitNum) && waitNum > 0 && waitNum < 10000 && isSyncFastPlexerCommand(effectiveCmd)
        ? 10000
        : null;
}

function buildRunCommandOverwrite(toolArgs, arraySpec, rewritten, bumpWait) {
    const overwrite = {};
    if (rewritten) {
        if (arraySpec) {
            overwrite.command = arraySpec.wrap(rewritten);
        } else {
            const key = toolArgs?.CommandLine !== undefined || toolArgs?.command === undefined ? 'CommandLine' : 'command';
            overwrite[key] = rewritten;
        }
    }
    if (bumpWait) overwrite.WaitMsBeforeAsync = bumpWait;
    return overwrite;
}

function handleRunCommandPreTool(toolArgs, sid = null, ctx = {}) {
    const arraySpec = Array.isArray(toolArgs?.command) ? unwrapArrayShellCommand(toolArgs.command) : null;
    const cmd = arraySpec ? arraySpec.cmd : unquoteCommandLine(toolArgs?.CommandLine ?? toolArgs?.command);
    const geminiProfile = ctx.geminiProfile ?? true;
    const preExecRewritten = rewriteChainedPlexerCommand(cmd, sid)
        ?? rewriteSingleNpxPlexerCommand(cmd, sid, { geminiProfile, agyState: ctx.agyState })
        ?? rewriteShellExplorationCommand(cmd, { repoRoot: ctx.repoRoot, sessionId: sid, getGraph: ctx.getGraph, agyState: ctx.agyState, geminiProfile });
    const gated = evaluateSearchAndGatePreTool({
        toolName: 'run_command',
        toolArgs,
        effectiveCmd: preExecRewritten ?? cmd,
        repoRoot: ctx.repoRoot ?? '',
        relPrefix: ctx.relPrefix ?? '',
        agyState: ctx.agyState ?? null,
        geminiProfile,
        getGraph: ctx.getGraph ?? null,
    });
    if (gated?.decision === 'deny') return gated;
    const rewritten = preExecRewritten ?? maybeWrapExecCompressCommand(cmd, toolArgs, ctx);
    const bumpWait = computeRunCommandBumpWait(toolArgs, rewritten ?? cmd);
    if (!rewritten && !bumpWait) {
        return gated?.additionalContext ? { decision: 'allow', additionalContext: gated.additionalContext } : ALLOW_RESULT;
    }
    return {
        decision: 'allow',
        overwrite: buildRunCommandOverwrite(toolArgs, arraySpec, rewritten, bumpWait),
        ...(gated?.additionalContext ? { additionalContext: gated.additionalContext } : {}),
    };
}

function resolveAgyPreToolSessionId(input, ctx) {
    return (
        ctx.sessionId ||
        input?.conversationId ||
        input?.sessionId ||
        input?.session_id ||
        ctx?.envFlags?.plexerSessionId ||
        ctx?.envFlags?.antigravityConversationId ||
        null
    );
}

function handleReadToolWithSwarmWarn(name, args, sid, ctx, nextCtx) {
    trackPreEditTurn(ctx.agyState, name, Date.now());
    const readRes = handleReadPreTool(args, ctx.repoRoot, ctx.agyState, nextCtx);
    if (readRes?.decision !== 'deny') {
        const swarmWarn = maybePreToolSwarmWarning(sid, ctx.repoRoot, args, ctx.agyState);
        if (swarmWarn) {
            const combined = readRes.additionalContext ? `${readRes.additionalContext}\n${swarmWarn}` : swarmWarn;
            return { ...readRes, additionalContext: combined };
        }
    }
    return readRes;
}

/**
 * Process an Antigravity `PreToolUse` event and return a decision payload (`{ decision: "allow" | "deny", overwrite?, reason? }`).
 */
export function evaluateAgyPreTool(input, ctx = {}) {
    try {
        if (ctx.isolated)
            return ALLOW_RESULT;
        const name = String(input?.toolCall?.name ?? input?.tool_name ?? '').trim();
        const args = input?.toolCall?.args ?? input?.tool_input ?? {};
        const geminiProfile = ctx.geminiProfile ?? isGeminiModelProfile(input, ctx.hostKind || 'agy');
        const fastProfile = ctx.fastProfile ?? (geminiProfile && isFastGeminiModelProfile(input));
        const nextCtx = (ctx.geminiProfile === geminiProfile && ctx.fastProfile === fastProfile)
            ? ctx
            : { ...ctx, geminiProfile, fastProfile };
        const sid = resolveAgyPreToolSessionId(input, ctx);
        if (name === 'read_file' || name === 'view_file' || name === 'Read' || name === 'read') {
            return handleReadToolWithSwarmWarn(name, args, sid, ctx, nextCtx);
        }
        if (name === 'run_command' || name === 'Bash' || name === 'run_shell_command' || name === 'shell') {
            return handleRunCommandPreTool(args, sid, nextCtx);
        }
        if (/^(?:grep_search|Grep|find_by_name|Glob)$/i.test(name)) {
            return evaluateSearchAndGatePreTool({
                toolName: name, toolArgs: args, repoRoot: ctx.repoRoot ?? '',
                relPrefix: ctx.relPrefix ?? '', agyState: ctx.agyState ?? null, geminiProfile,
            }) ?? ALLOW_RESULT;
        }
        return ALLOW_RESULT;
    }
    catch {
        return ALLOW_RESULT;
    }
}
