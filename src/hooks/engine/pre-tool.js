/**
 * Zero-friction `PreToolUse` engine (`src/hooks/engine/pre-tool.js`).
 */
import { existsSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { loadGraphCached } from '../../context/graph-store.js';
import { hasPlexerIndex } from '../../graph/root.js';
import { isFileLikeNode } from '../../util/fs.js';
import { contextDirFor } from '../../util/paths.js';
import {
    computeBoundedLinesEndLine, hasFullFlag, isSpanCovered, mergeSpan,
    normalizeRelFile, parseNodeSpan, preserveFullFlag, unquoteArg,
} from '../../util/spans.js';
import { isFastGeminiModelProfile, isGeminiModelProfile, isNeonHighModelProfile } from '../prompt/budget.js';
import { loadMiddlewareConfig } from '../../config/middleware.js';
import { checkSwarmEditCollision } from '../agy/swarm-sync.js';
import { isReadOnlySubagentInput } from '../agy/subagent.js';
import {
    BINARY_OR_MEDIA_EXTS, PKG_BIN_PLEXER, evaluateSearchAndGatePreTool, hasPlexerOnPath,
    isIgnoredRepoSubpath, isSyncFastPlexerCommand, normalizeSessionId, parsePlexerCommandTokens,
    quoteShellToken, readTextLinesSafe, recordBlockedKey, resolvePlexerFallbackBin,
    rewriteChainedExplorationToBatch, rewriteShellExplorationCommand, splitSafeChainedCommands,
    tokenizeShellSegment, trackPreEditTurn, unquoteCommandLine,
} from '../agy/shell-rewrite.js';
import { shouldAutoCompressCommand } from './exec-compress.js';
import { drainPendingLspDiagnostics } from './lsp-delta.js';

export { evaluateSearchAndGatePreTool, rewriteShellExplorationCommand };

const ALLOW_RESULT = Object.freeze({ decision: 'allow' });
const READ_WIDEN_PROFILES = {
    claude: { fullMaxLines: 220, fullMaxBytes: 12000, uncoveredMaxLines: 220, uncoveredMaxBytes: 12000, sliceWindowLines: 220, sliceMaxBytes: 12000, astSnapMaxLines: 320, astSnapMaxBytes: 18000 },
    fast: { fullMaxLines: 180, fullMaxBytes: 9500, uncoveredMaxLines: 240, uncoveredMaxBytes: 12000, sliceWindowLines: 200, sliceMaxBytes: 10000, astSnapMaxLines: 160, astSnapMaxBytes: 8500 },
    neonHigh: { fullMaxLines: 160, fullMaxBytes: 8000, uncoveredMaxLines: 180, uncoveredMaxBytes: 9000, sliceWindowLines: 160, sliceMaxBytes: 8500, astSnapMaxLines: 150, astSnapMaxBytes: 7500 },
    default: { fullMaxLines: 220, fullMaxBytes: 12000, uncoveredMaxLines: 300, uncoveredMaxBytes: 15000, sliceWindowLines: 260, sliceMaxBytes: 13000, astSnapMaxLines: 220, astSnapMaxBytes: 11000 },
};
const AST_SNAP_MAX_EXTRA_LINES = 25;
const AST_SNAP_MAX_EXTRA_RATIO = 0.25;
const ENCLOSING_SMALL_SYMBOL_MAX_LINES = 60;
const NON_CODE_DOC_CONFIG_EXTS = new Set(['.md', '.mdx', '.json', '.jsonc', '.toml', '.yml', '.yaml', '.txt', '.ini', '.cfg', '.conf', '.env', '.csv', '.lock']);
const BRAIN_ARTIFACT_PATH_RE = /(?:^|[\\/])(?:\.gemini[\\/]antigravity[\\/])?brain[\\/][^\\/]+[\\/].+\.md$/i;
const SESSION_ELIGIBLE_SUBCOMMANDS = new Set(['ask', 'view', 'batch', 'callers', 'callees', 'impact', 'grep']);
const READ_DELTA_BRIDGE_MIN_LINES = 120;
const ENV_CMD_PREFIX_RE = /^(?:\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)|env(?:\s+-C\s+\S+|\s+[A-Za-z_][A-Za-z0-9_]*=\S+)*)\s+))*(?:cd\s+\S+\s*(?:&&|;)\s*)?/;
const FULL_UNFILTERED_TEST_CMD_RE = /^(?:npm\s+(?:run\s+)?test(?:\s+--\s*)?|(?:(?:python3?\s+-m\s+)?pytest)(?:\s+(?:-[qvxs]+|--tb=\S+|--maxfail=\S+))*|python3?\s+-m\s+unittest\s+discover(?:\s+-[vsf]+)*|(?:npx\s+)?vitest(?:\s+run)?(?:\s+(?:--run|--silent))?)\s*$/i;
const FULL_TYPECHECK_CMD_RE = /^(?:(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+)?tsc\b|(?:(?:npx|uv\s+run|poetry\s+run|python3?\s+-m)\s+)?(?:based)?pyright\b|(?:(?:uv\s+run|poetry\s+run|python3?\s+-m)\s+)?mypy\b|luau-lsp\s+analyze\b)/i;

function wasFileEditedInSession(agyState, relNorm, spanKey) {
    if (!agyState || typeof agyState !== 'object') return false;
    if (Array.isArray(agyState.editedFilesInSession) && (agyState.editedFilesInSession.includes(relNorm) || agyState.editedFilesInSession.includes(spanKey))) {
        return true;
    }
    const wsEdited = agyState.workingSet?.editedFiles;
    return Boolean(wsEdited && typeof wsEdited === 'object' && (Object.hasOwn(wsEdited, relNorm) || Object.hasOwn(wsEdited, spanKey)));
}

function maybeBuildReadDeltaTip(agyState, relNorm, spanKey, totalLines) {
    if (!agyState || totalLines < READ_DELTA_BRIDGE_MIN_LINES || agyState.readDeltaTipEmitted) return null;
    if (!wasFileEditedInSession(agyState, relNorm, spanKey)) return null;
    agyState.readDeltaTipEmitted = true;
    return `[plexer] Tip: \`${relNorm}\` (${totalLines}L) was edited this session — use \`plexer read ${relNorm}:Lx-Ly\` for a compact diff via read-delta instead of re-reading the full file.`;
}

function attachAdditionalContext(plan, tip) {
    if (!tip) return plan;
    if (!plan) return { additionalContext: tip };
    if (plan.blocked) return plan;
    return { ...plan, additionalContext: plan.additionalContext ? `${plan.additionalContext}\n${tip}` : tip };
}

function maybeBuildConsecutiveGrepBatchTip(effectiveCmd, agyState) {
    if (!agyState || typeof agyState !== 'object') return null;
    const isSinglePlexerGrep = /(?:^|[\s;&|])(?:\S*plexer(?:\.js)?)\s+grep\b/.test(String(effectiveCmd || ''))
        && !/\bplexer(?:\.js)?\s+batch\b/.test(String(effectiveCmd || ''));
    if (!isSinglePlexerGrep) {
        agyState.consecutivePlexerGreps = 0;
        return null;
    }
    agyState.consecutivePlexerGreps = (agyState.consecutivePlexerGreps ?? 0) + 1;
    if (agyState.consecutivePlexerGreps >= 2 && !agyState.grepBatchTipEmitted) {
        agyState.grepBatchTipEmitted = true;
        return '[plexer] Tip: combine remaining searches/reads into one `plexer batch` call (e.g. `plexer batch "grep a ;; grep b ;; read f:sym"`) to save turns.';
    }
    return null;
}

function maybeBuildExecToolTip(cmd, agyState, { execWrapped = true } = {}) {
    if (!agyState || typeof cmd !== 'string') return null;
    const stripped = cmd.replace(ENV_CMD_PREFIX_RE, '').trim();
    if (!stripped || /\bplexer(?:\.js)?\b/.test(stripped)) return null;
    if (execWrapped && agyState.editedInPrompt && !agyState.plexerTestTipEmitted && FULL_UNFILTERED_TEST_CMD_RE.test(stripped)) {
        agyState.plexerTestTipEmitted = true;
        return '[plexer] Tip: use `plexer test` during edit loops to run graph-selected impacted tests first before the full test suite.';
    }
    if (!agyState.plexerDiagTipEmitted && FULL_TYPECHECK_CMD_RE.test(stripped)) {
        agyState.plexerDiagTipEmitted = true;
        return '[plexer] Tip: use `plexer diag [file]` for warm LSP/typecheck diagnostics without cold CLI startup.';
    }
    return null;
}

function joinExtraContext(...parts) {
    const clean = parts.map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean);
    return clean.length ? clean.join('\n') : null;
}

const parsePositiveInt = (raw) => (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 1 ? Math.floor(Number(raw)) : null);
const hasKeyInState = (st, listK, lastK, key) => Boolean(st && key && ((Array.isArray(st[listK]) && st[listK].includes(key)) || st[lastK] === key));
const consumeKeyInState = (st, listK, lastK, key) => {
    if (!st) return;
    if (Array.isArray(st[listK])) st[listK] = st[listK].filter((k) => k !== key);
    if (st[lastK] === key) st[lastK] = null;
};

function byteLengthOfLines(lines, startLine, endLine) {
    let total = 0;
    for (let i = Math.max(1, startLine) - 1, e = Math.min(lines.length, endLine); i < e; i++) {
        total += Buffer.byteLength(lines[i], 'utf8') + 1;
    }
    return total;
}

function extractReadPathHint(toolArgs) {
    return [toolArgs?.Path, toolArgs?.AbsolutePath, toolArgs?.TargetFile, toolArgs?.file_path, toolArgs?.path]
        .map((v) => unquoteArg(v, null)).find(Boolean);
}

function extractRequestedReadBounds(toolArgs, zeroBasedOffset = false) {
    if (!toolArgs || typeof toolArgs !== 'object' || (toolArgs.ByteOffset ?? '') !== '') return null;
    const explicitStart = toolArgs.StartLine ?? toolArgs.start_line;
    let rawStart = explicitStart;
    if ((explicitStart ?? '') === '' && (toolArgs.offset ?? '') !== '') {
        const offNum = Number(toolArgs.offset);
        rawStart = Number.isFinite(offNum) && offNum >= 0 && (zeroBasedOffset || offNum === 0) ? Math.floor(offNum) + 1 : toolArgs.offset;
    }
    let rawEnd = toolArgs.EndLine ?? toolArgs.end_line;
    if (rawEnd === undefined && toolArgs.limit !== undefined) {
        const limitNum = parsePositiveInt(toolArgs.limit);
        if (limitNum) rawEnd = (parsePositiveInt(rawStart) ?? 1) + limitNum - 1;
    }
    const hasStart = (rawStart ?? '') !== '';
    const hasEnd = (rawEnd ?? '') !== '';
    return hasStart || hasEnd ? { rawStart, rawEnd, hasBothExplicit: hasStart && hasEnd } : null;
}

function uncoveredWindowAround(totalLines, reqStart, reqEnd, seenIntervals, allowPartialEdgeTrim = false, minEdgeTrimLines = 25) {
    let winStart = 1;
    let winEnd = totalLines;
    let trimmedStart = reqStart;
    let trimmedEnd = reqEnd;
    for (const [s, e] of seenIntervals) {
        const seenLen = e - s + 1;
        const prefixSub = s <= 1 && seenLen >= minEdgeTrimLines;
        const suffixSub = e >= totalLines && seenLen >= minEdgeTrimLines;
        if (s <= 1 && e < reqStart && e + 1 > winStart) winStart = e + 1;
        else if (prefixSub && e < trimmedEnd && e >= reqStart) {
            const cand = (trimmedEnd - e) >= 20 ? e + 1 : Math.min(e + 1, reqStart);
            if (cand > winStart) winStart = cand;
        }
        if (e >= totalLines && s > reqEnd && s - 1 < winEnd) winEnd = s - 1;
        else if (suffixSub && s > trimmedStart && s <= reqEnd) {
            const cand = (s - trimmedStart) >= 20 ? s - 1 : Math.max(s - 1, reqEnd);
            if (cand < winEnd) winEnd = cand;
        }
        if (!allowPartialEdgeTrim) continue;
        if (s <= trimmedStart && e >= trimmedStart && e < trimmedEnd && ((e - trimmedStart + 1) >= minEdgeTrimLines || prefixSub) && (trimmedEnd - e) >= 20) trimmedStart = e + 1;
        if (s > trimmedStart && s <= trimmedEnd && e >= trimmedEnd && ((trimmedEnd - s + 1) >= minEdgeTrimLines || suffixSub) && (s - trimmedStart) >= 20) trimmedEnd = s - 1;
    }
    return { winStart: Math.min(winStart, trimmedStart), winEnd: Math.max(winEnd, trimmedEnd), trimmedStart, trimmedEnd };
}

function computeAstSnapMarginCap(reqStart, reqEnd) {
    const reqSpan = Math.max(1, reqEnd - reqStart + 1);
    return Math.min(AST_SNAP_MAX_EXTRA_LINES, Math.floor(reqSpan * AST_SNAP_MAX_EXTRA_RATIO));
}

function computeAstSnapBounds(absRepo, relNorm, lines, reqStart, reqEnd, opts, maxLines = 220, maxBytes = 11000) {
    if (!hasPlexerIndex(absRepo)) return { start: reqStart, end: reqEnd, snappedAst: false };
    let graph = null;
    try { graph = typeof opts.getGraph === 'function' ? opts.getGraph(absRepo) : loadGraphCached(contextDirFor(absRepo)); } catch { return { start: reqStart, end: reqEnd, snappedAst: false }; }
    const candidates = graph?._nodesByPath?.get(relNorm) ?? (graph?.nodes ?? []).filter((n) => normalizeRelFile(n.path) === relNorm);
    const overlapping = candidates.filter((n) => !isFileLikeNode(n) && n.kind !== 'module').map(parseNodeSpan).filter((sp) => sp && sp.end >= reqStart && sp.start <= reqEnd);
    if (!overlapping.length) return { start: reqStart, end: reqEnd, snappedAst: false };
    const minClamp = opts?.clampWindow ? Math.max(1, opts.clampWindow.winStart) : 1;
    const maxClamp = opts?.clampWindow ? Math.min(lines.length, opts.clampWindow.winEnd) : lines.length;
    const reqSpan = Math.max(1, reqEnd - reqStart + 1);
    const maxExtra = opts?.maxSnapExtraLines ?? computeAstSnapMarginCap(reqStart, reqEnd);
    if (opts?.allowEnclosingSmallSymbol && reqSpan < ENCLOSING_SMALL_SYMBOL_MAX_LINES) {
        const enclosing = overlapping
            .filter((sym) => sym.start <= reqStart && sym.end >= reqEnd && (sym.end - sym.start + 1) <= ENCLOSING_SMALL_SYMBOL_MAX_LINES)
            .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
        if (enclosing) {
            const s = Math.max(minClamp, enclosing.start);
            const e = Math.min(maxClamp, enclosing.end);
            if ((e - s + 1) <= maxLines && byteLengthOfLines(lines, s, e) <= maxBytes && (s < reqStart || e > reqEnd)) {
                return { start: s, end: e, snappedAst: true };
            }
        }
    }
    const fitsMargin = (s, e) => {
        const startDelta = Math.max(0, reqStart - s);
        const endDelta = Math.max(0, e - reqEnd);
        return endDelta <= maxExtra && startDelta <= maxExtra && (startDelta + endDelta) <= maxExtra;
    };
    const trySnap = (syms) => {
        if (!syms.length) return null;
        const s = Math.max(minClamp, Math.min(reqStart, ...syms.map((x) => x.start)));
        const e = Math.min(maxClamp, Math.max(reqEnd, ...syms.map((x) => x.end)));
        return (e - s + 1) <= maxLines && byteLengthOfLines(lines, s, e) <= maxBytes && fitsMargin(s, e) && (s < reqStart || e > reqEnd)
            ? { start: s, end: e, snappedAst: true } : null;
    };
    const full = trySnap(overlapping);
    if (full) return full;
    const inner = overlapping.filter((sym) => {
        const s = Math.max(minClamp, Math.min(reqStart, sym.start));
        const e = Math.min(maxClamp, Math.max(reqEnd, sym.end));
        return (sym.end - sym.start + 1) <= maxLines && byteLengthOfLines(lines, sym.start, sym.end) <= maxBytes && fitsMargin(s, e);
    });
    return (inner.length > 0 && inner.length < overlapping.length && trySnap(inner)) || { start: reqStart, end: reqEnd, snappedAst: false };
}

function recordSeenWithMtime(agyState, spanKey, relNorm, start, end, mtimeMs, lines = null) {
    if (!agyState || typeof agyState !== 'object') return;
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
    agyState.lastFileReadEnd = agyState.lastFileReadEnd && typeof agyState.lastFileReadEnd === 'object' ? agyState.lastFileReadEnd : {};
    const clampedEnd = lines?.length ? Math.min(end, computeBoundedLinesEndLine(lines, start)) : end;
    mergeSpan(agyState.seenSpans, spanKey, start, clampedEnd);
    agyState.lastReadRelFile = relNorm;
    agyState.lastFileReadEnd[spanKey] = clampedEnd;
    if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs)) {
        agyState.seenMtimes = agyState.seenMtimes && typeof agyState.seenMtimes === 'object' ? agyState.seenMtimes : {};
        agyState.seenMtimes[spanKey] = mtimeMs;
    }
}

function checkDuplicateCoveredRead(agyState, spanKey, relNorm, lines, seenIntervals, effStart, effEnd, keyTag) {
    const covered = seenIntervals.some(([s, e]) => s <= effStart && e >= effEnd)
        || isSpanCovered({ [spanKey]: seenIntervals }, spanKey, effStart, effEnd, 0.95);
    if (!covered) return { covered: false, blocked: false, retryAllowed: false };
    const spanLines = effEnd - effStart + 1;
    const spanBytes = byteLengthOfLines(lines, effStart, effEnd);
    const isPostPlanExec = agyState?.orchestratorPhase === 'execute' && !agyState?.editedInPrompt;
    const matchKey = (raw) => {
        const nk = normalizeRelFile(String(raw ?? '').split(':')[0]);
        return Boolean(nk && (nk === spanKey || nk === relNorm || nk.endsWith(`/${relNorm}`) || relNorm.endsWith(`/${nk}`)));
    };
    const isUneditedTurn0 = Boolean(agyState?.turn0Matched && !agyState.editedInPrompt
        && (agyState.turn0SeenKeys?.some(matchKey) || agyState.injectedPointers?.some(matchKey)));
    if (isUneditedTurn0 && agyState?.turn0Delivered === false) return { covered: false, blocked: false, retryAllowed: false };
    const strict = isPostPlanExec || isUneditedTurn0;
    const blockKey = `${spanKey}:${keyTag}`;
    if (spanLines < (strict ? 35 : 90) && spanBytes < (strict ? 1400 : 3200)) {
        consumeKeyInState(agyState, 'blockedReadKeys', 'lastBlockedReadKey', blockKey);
        consumeKeyInState(agyState, 'warnedReadKeys', 'lastWarnedReadKey', blockKey);
        return { covered: true, blocked: false, retryAllowed: false };
    }
    if (hasKeyInState(agyState, 'blockedReadKeys', 'lastBlockedReadKey', blockKey)) {
        consumeKeyInState(agyState, 'blockedReadKeys', 'lastBlockedReadKey', blockKey);
        consumeKeyInState(agyState, 'warnedReadKeys', 'lastWarnedReadKey', blockKey);
        return { covered: true, blocked: false, retryAllowed: true };
    }
    if (hasKeyInState(agyState, 'warnedReadKeys', 'lastWarnedReadKey', blockKey)) {
        recordBlockedKey(agyState, 'blockedReadKeys', 'lastBlockedReadKey', blockKey);
        return {
            covered: true, blocked: true, retryAllowed: false, relNorm, startLine: effStart, endLine: effEnd,
            reason: `[plexer] ${relNorm}:L${effStart}-L${effEnd} is already in your context window (unedited); reuse those lines directly or retry once to force re-reading.`,
        };
    }
    recordBlockedKey(agyState, 'warnedReadKeys', 'lastWarnedReadKey', blockKey);
    const clampedEnd = spanLines > 20 ? Math.min(effEnd, effStart + 19) : effEnd;
    return {
        covered: true, blocked: false, softNudge: true, retryAllowed: false, relNorm,
        startLine: effStart, endLine: clampedEnd, limit: clampedEnd - effStart + 1,
        additionalContext: `[plexer] ${relNorm}:L${effStart}-L${effEnd} is already in context (unedited)${clampedEnd < effEnd ? ` — clamped to L${effStart}-L${clampedEnd}` : ''}; reuse prior lines directly (repeating this identical read will be denied).`,
    };
}

function computeSequentialReadSnapBounds(target, lines, seenIntervals, reqStart, reqEnd, sliceCount, limits, agyState, opts, hasExplicitBounds) {
    const { absRepo, relNorm, bytes: fileBytes } = target;
    const totalLines = lines.length;
    const allowEdgeTrim = totalLines > limits.fullMaxLines || seenIntervals.some(([s, e]) => (e - s + 1) >= 25);
    const { winStart, winEnd, trimmedStart, trimmedEnd } = uncoveredWindowAround(totalLines, reqStart, reqEnd, seenIntervals, allowEdgeTrim);
    const edgeTrimmed = trimmedStart > reqStart || trimmedEnd < reqEnd;
    const baseStart = edgeTrimmed ? trimmedStart : reqStart;
    const baseEnd = edgeTrimmed ? trimmedEnd : reqEnd;
    const snapOpts = { ...opts, clampWindow: { winStart, winEnd } };
    if (reqStart === 1 && reqEnd <= 50 && totalLines > 120) {
        const res = computeAstSnapBounds(absRepo, relNorm, lines, baseStart, baseEnd, snapOpts, 120);
        return { newStart: res.start, newEnd: res.end, snappedAst: res.snappedAst, edgeTrimmed };
    }
    const isTargetedSmallPeek = hasExplicitBounds && sliceCount === 1 && totalLines > 90 && reqStart === 1 && (reqEnd - reqStart + 1) <= 30;
    const winLines = winEnd - winStart + 1;
    const winBytes = (winStart === 1 && winEnd === totalLines) ? fileBytes : byteLengthOfLines(lines, winStart, winEnd);
    const smallFileWiden = !isTargetedSmallPeek && totalLines <= limits.fullMaxLines && fileBytes <= limits.fullMaxBytes;
    const repeatedSliceWiden = sliceCount >= 2 && winLines <= limits.uncoveredMaxLines && winBytes <= limits.uncoveredMaxBytes;
    if (smallFileWiden || repeatedSliceWiden) {
        const widenedStart = (smallFileWiden && !repeatedSliceWiden && hasExplicitBounds && reqStart > 10) ? Math.max(winStart, reqStart) : winStart;
        return { newStart: widenedStart, newEnd: winEnd, snappedAst: false, edgeTrimmed };
    }
    if (sliceCount >= 2 && winLines > limits.uncoveredMaxLines) {
        const bStart = Math.min(baseStart, (baseStart - winStart) <= 80 ? winStart : Math.max(winStart, baseStart - 40));
        let bEnd = Math.min(winEnd, Math.max(baseEnd, bStart + limits.sliceWindowLines - 1));
        while (bEnd > baseEnd && byteLengthOfLines(lines, bStart, bEnd) > limits.sliceMaxBytes) bEnd = Math.max(baseEnd, bEnd - 10);
        const ast = computeAstSnapBounds(absRepo, relNorm, lines, bStart, bEnd, snapOpts, limits.sliceWindowLines, limits.sliceMaxBytes);
        if (ast.end > bEnd && ast.end <= winEnd && (ast.end - bEnd) <= AST_SNAP_MAX_EXTRA_LINES && byteLengthOfLines(lines, bStart, ast.end) <= limits.sliceMaxBytes) bEnd = ast.end;
        return { newStart: bStart, newEnd: bEnd, snappedAst: false, edgeTrimmed };
    }
    const { start: newStart, end: newEnd, snappedAst } = computeAstSnapBounds(absRepo, relNorm, lines, baseStart, baseEnd, snapOpts, limits.astSnapMaxLines, limits.astSnapMaxBytes);
    return { newStart, newEnd, snappedAst, edgeTrimmed };
}

function invalidateStaleReadState(agyState, spanKey, mtimeMs, relNorm = null) {
    if (!agyState?.seenMtimes || typeof mtimeMs !== 'number') return;
    const keys = relNorm && relNorm !== spanKey ? [spanKey, relNorm] : [spanKey];
    for (const k of keys) {
        if (typeof agyState.seenMtimes[k] !== 'number') continue;
        if (Math.abs(agyState.seenMtimes[k] - mtimeMs) <= 1) continue;
        delete agyState.seenSpans?.[k];
        delete agyState.fileSliceCounts?.[k];
        delete agyState.lastFileReadEnd?.[k];
        if (Array.isArray(agyState.warnedReadKeys)) agyState.warnedReadKeys = agyState.warnedReadKeys.filter((wk) => !wk.startsWith(`${k}:`));
        if (typeof agyState.lastWarnedReadKey === 'string' && agyState.lastWarnedReadKey.startsWith(`${k}:`)) agyState.lastWarnedReadKey = null;
        delete agyState.seenMtimes[k];
    }
}

function readNormalizedSeenIntervals(agyState, spanKey, relNorm = null) {
    const parse = (arr) => (Array.isArray(arr)
        ? arr
            .filter((p) => Array.isArray(p) && p.length >= 2 && Number(p[0]) >= 1 && Number(p[1]) >= Number(p[0]))
            .map((p) => [Number(p[0]), Number(p[1])])
        : []);
    const primary = parse(agyState?.seenSpans?.[spanKey]);
    if (!relNorm || relNorm === spanKey) return primary;
    const fallback = parse(agyState?.seenSpans?.[relNorm]);
    return fallback.length ? [...primary, ...fallback] : primary;
}

function computeTrimmedUnboundedSpan(seenIntervals, effEnd, totalLines) {
    if (!seenIntervals.length || totalLines <= 90) return null;
    let uStart = 1;
    let uEnd = effEnd;
    for (const [s, e] of seenIntervals) if (s <= uStart && e >= uStart && e < uEnd && (e - uStart + 1) >= 20) uStart = e + 1;
    for (const [s, e] of seenIntervals) if (s > uStart && s <= uEnd && e >= uEnd && (uEnd - s + 1) >= 20) uEnd = s - 1;
    if ((uStart === 1 && uEnd === effEnd) || (uEnd - uStart + 1) < 20) return null;
    if (seenIntervals.some(([s, e]) => s > uStart && e < uEnd && (e - s + 1) >= 40)) return null;
    return { startLine: uStart, endLine: uEnd };
}

function handleUnboundedReadWidening(ctx) {
    const { toolArgs, agyState, spanKey, relNorm, lines, seenIntervals, mtimeMs, totalLines } = ctx;
    if ((toolArgs?.ByteOffset ?? '') !== '') return null;
    const effEnd = computeBoundedLinesEndLine(lines, 1);
    const dup = checkDuplicateCoveredRead(agyState, spanKey, relNorm, lines, seenIntervals, 1, effEnd, 'unbounded');
    if (dup.blocked || dup.softNudge) return dup;
    if (!dup.retryAllowed && agyState) {
        consumeKeyInState(agyState, 'blockedReadKeys', 'lastBlockedReadKey', `${spanKey}:unbounded`);
        consumeKeyInState(agyState, 'warnedReadKeys', 'lastWarnedReadKey', `${spanKey}:unbounded`);
    }
    if (!agyState) return null;
    const trimmed = dup.retryAllowed ? null : computeTrimmedUnboundedSpan(seenIntervals, effEnd, totalLines);
    recordSeenWithMtime(agyState, spanKey, relNorm, 1, effEnd, mtimeMs, lines);
    agyState.lastFileReadEnd[spanKey] = trimmed ? trimmed.endLine : effEnd;
    if (trimmed) {
        return { relNorm, startLine: trimmed.startLine, endLine: trimmed.endLine, limit: trimmed.endLine - trimmed.startLine + 1 };
    }
    if (seenIntervals.length === 0 && totalLines >= 350) {
        const nudged = Array.isArray(agyState.largeReadNudgedFiles) ? agyState.largeReadNudgedFiles : [];
        if (nudged.length < 6 && !nudged.includes(spanKey) && !nudged.includes(relNorm)) {
            agyState.largeReadNudgedFiles = [...nudged, spanKey].slice(-16);
            return {
                additionalContext: `[plexer] Tip: \`${relNorm}\` is ${totalLines}L — for large unseen files, prefer \`plexer skeleton ${relNorm}\` or \`plexer read ${relNorm}:<sym>\` to inspect structure without reading the full file.`,
            };
        }
    }
    return null;
}

function isSequentialReadRequest(agyState, spanKey, reqStart, seenIntervals) {
    agyState.lastFileReadEnd = agyState.lastFileReadEnd && typeof agyState.lastFileReadEnd === 'object' ? agyState.lastFileReadEnd : {};
    const prevEnd = agyState.lastFileReadEnd[spanKey];
    return reqStart === 1
        || (typeof prevEnd === 'number' && reqStart >= prevEnd - 5 && reqStart <= prevEnd + 20)
        || seenIntervals.some(([s, e]) => s <= 1 && (e - s + 1) >= 100 && reqStart >= e - 5 && reqStart <= e + 20);
}

function handleTargetedJumpRead(ctx) {
    const { absRepo, relNorm, lines, totalLines, seenIntervals, reqStart, reqEnd, agyState, spanKey, mtimeMs, opts } = ctx;
    const { winStart, winEnd, trimmedStart, trimmedEnd } = uncoveredWindowAround(totalLines, reqStart, reqEnd, seenIntervals, true, 35);
    const useTrimmed = trimmedStart > reqStart || trimmedEnd < reqEnd;
    const baseStart = useTrimmed ? trimmedStart : reqStart;
    const baseEnd = useTrimmed ? trimmedEnd : reqEnd;
    const ast = (reqEnd - reqStart + 1) < 60
        ? computeAstSnapBounds(
            absRepo, relNorm, lines, baseStart, baseEnd,
            { ...opts, clampWindow: { winStart, winEnd }, allowEnclosingSmallSymbol: true },
            100, 5000,
        )
        : { start: baseStart, end: baseEnd, snappedAst: false };
    const effStart = ast.snappedAst ? ast.start : baseStart;
    const effEnd = ast.snappedAst ? ast.end : baseEnd;
    recordSeenWithMtime(agyState, spanKey, relNorm, effStart, effEnd, mtimeMs, lines);
    return (effStart === reqStart && effEnd === reqEnd) ? null : { relNorm, startLine: effStart, endLine: effEnd, limit: effEnd - effStart + 1 };
}

export function computeReadPreToolWidening(toolArgs, repoRoot, agyState, opts = {}) {
    const rawPathHint = extractReadPathHint(toolArgs);
    if (!rawPathHint || !repoRoot || BRAIN_ARTIFACT_PATH_RE.test(rawPathHint) || NON_CODE_DOC_CONFIG_EXTS.has(extname(rawPathHint).toLowerCase())) return null;
    const absTarget = isAbsolute(rawPathHint) ? resolve(rawPathHint) : resolve(repoRoot, rawPathHint);
    const absRepo = resolve(repoRoot);
    const relNorm = normalizeRelFile(relative(absRepo, absTarget).replace(/\\/g, '/'));
    if (!relNorm || isIgnoredRepoSubpath(relNorm) || BINARY_OR_MEDIA_EXTS.has(extname(absTarget).toLowerCase()) || !existsSync(absTarget)) return null;
    const loaded = readTextLinesSafe(absTarget);
    if (!loaded?.lines.length) return null;

    const target = { absRepo, relNorm, bytes: loaded.bytes, mtimeMs: loaded.mtimeMs, lines: loaded.lines };
    const geminiProfile = opts.geminiProfile ?? true;
    const limits = !geminiProfile
        ? READ_WIDEN_PROFILES.claude
        : (opts.fastProfile ? READ_WIDEN_PROFILES.fast : (opts.neonHighProfile ? READ_WIDEN_PROFILES.neonHigh : READ_WIDEN_PROFILES.default));
    const { lines, bytes: fileBytes, mtimeMs } = loaded;
    const totalLines = lines.length;
    const spanKey = opts.relPrefix ? `${opts.relPrefix}${relNorm}` : relNorm;

    invalidateStaleReadState(agyState, spanKey, mtimeMs, relNorm);
    const seenIntervals = readNormalizedSeenIntervals(agyState, spanKey, relNorm);
    const readDeltaTip = maybeBuildReadDeltaTip(agyState, relNorm, spanKey, totalLines);
    const bounds = extractRequestedReadBounds(toolArgs, opts?.hostKind === 'gemini');
    if (!bounds) {
        return attachAdditionalContext(
            handleUnboundedReadWidening({ toolArgs, agyState, spanKey, relNorm, lines, seenIntervals, mtimeMs, totalLines }),
            readDeltaTip,
        );
    }

    const reqStart = parsePositiveInt(bounds.rawStart) ?? 1;
    const reqEnd = Math.min(totalLines, Math.max(reqStart, parsePositiveInt(bounds.rawEnd) ?? totalLines));
    const dup = checkDuplicateCoveredRead(agyState, spanKey, relNorm, lines, seenIntervals, reqStart, reqEnd, `${reqStart}-${reqEnd}`);
    if (dup.blocked || dup.softNudge) return attachAdditionalContext(dup, readDeltaTip);
    if (dup.covered) return attachAdditionalContext(null, readDeltaTip);
    if (agyState) {
        consumeKeyInState(agyState, 'blockedReadKeys', 'lastBlockedReadKey', `${spanKey}:${reqStart}-${reqEnd}`);
        consumeKeyInState(agyState, 'warnedReadKeys', 'lastWarnedReadKey', `${spanKey}:${reqStart}-${reqEnd}`);
    }

    const isSequential = isSequentialReadRequest(agyState, spanKey, reqStart, seenIntervals);
    const isSmallFile = totalLines <= limits.fullMaxLines && fileBytes <= limits.fullMaxBytes;
    const isTopOrMajority = reqStart <= 10 || (reqEnd - reqStart + 1) >= Math.ceil(totalLines * 0.6) || totalLines <= 90;

    agyState.fileSliceCounts = agyState.fileSliceCounts && typeof agyState.fileSliceCounts === 'object' ? agyState.fileSliceCounts : {};
    const sliceCount = (agyState.fileSliceCounts[spanKey] ?? 0) + 1;
    agyState.fileSliceCounts[spanKey] = sliceCount;

    if (!isSequential && (!isSmallFile || !isTopOrMajority)) {
        return attachAdditionalContext(
            handleTargetedJumpRead({ absRepo, relNorm, lines, totalLines, seenIntervals, reqStart, reqEnd, agyState, spanKey, mtimeMs, opts }),
            readDeltaTip,
        );
    }

    const { newStart, newEnd, snappedAst, edgeTrimmed } = computeSequentialReadSnapBounds(target, lines, seenIntervals, reqStart, reqEnd, sliceCount, limits, agyState, opts, Boolean(bounds.hasBothExplicit));
    const shouldOverwrite = !(newStart === reqStart && newEnd === reqEnd)
        && ((newStart > reqStart || newEnd < reqEnd) ? edgeTrimmed : (((reqStart - newStart) + (newEnd - reqEnd)) >= 20 || snappedAst));
    const effStart = shouldOverwrite ? newStart : reqStart;
    const effEnd = shouldOverwrite ? newEnd : reqEnd;
    recordSeenWithMtime(agyState, spanKey, relNorm, effStart, effEnd, mtimeMs, lines);
    const widened = shouldOverwrite ? { relNorm, startLine: effStart, endLine: effEnd, limit: effEnd - effStart + 1 } : null;
    return attachAdditionalContext(widened, readDeltaTip);
}

const hasExplicitRawOrFullFlag = (argv) => hasFullFlag(argv) || (Array.isArray(argv) && argv.includes('--raw'));

export function rewriteChainedPlexerCommand(cmd, sessionId = null) {
    if (typeof cmd !== 'string' || (!cmd.includes('&&') && !cmd.includes(';')) || !/\bplexer\b/.test(cmd)) return null;
    const segments = splitSafeChainedCommands(cmd);
    if (!segments || segments.length < 2) return null;
    const cleanSid = normalizeSessionId(sessionId);
    const batchItems = [];
    let prefix = null;
    let sharedEnvCwd;
    for (const seg of segments) {
        const tokens = tokenizeShellSegment(seg);
        if (tokens?.length && (tokens[0] === 'echo' || tokens[0] === 'printf')) continue;
        const parsed = parsePlexerCommandTokens(tokens);
        if (!parsed) return null;
        if (!prefix) {
            prefix = (parsed.prefix === 'plexer' || parsed.prefix === 'npx plexer') && !hasPlexerOnPath() ? resolvePlexerFallbackBin() : parsed.prefix;
            sharedEnvCwd = parsed.envCwd ?? null;
        } else if ((parsed.envCwd ?? null) !== sharedEnvCwd) return null;
        const argv = preserveFullFlag(parsed.argv, parsed.argv);
        const skipSession = argv.some((a) => a === '--session' || a.startsWith('--session=')) || hasExplicitRawOrFullFlag(argv) || argv.includes('--json');
        batchItems.push(cleanSid && !skipSession ? [...argv, '--session', cleanSid] : argv);
    }
    if (batchItems.length < 2 || !prefix) return null;
    return `${sharedEnvCwd ? `env -C ${quoteShellToken(sharedEnvCwd)} ` : ''}${prefix} _batch ${Buffer.from(JSON.stringify(batchItems), 'utf8').toString('base64url')}`;
}

export function rewriteSingleNpxPlexerCommand(cmd, sessionId = null, opts = {}) {
    if (typeof cmd !== 'string' || !/\bplexer(?:\.js)?\b/.test(cmd)) return null;
    const segments = splitSafeChainedCommands(cmd);
    if (!segments || segments.length !== 1) return null;
    const parsed = parsePlexerCommandTokens(tokenizeShellSegment(segments[0]), { allowAnySub: true });
    if (!parsed) return null;
    let finalArgv = preserveFullFlag(parsed.argv, parsed.argv);
    const cleanSid = normalizeSessionId(sessionId);
    const sub = finalArgv[0];
    const claudeOverlap = opts?.geminiProfile === false && sub === 'read' && opts?.agyState?.turn0SeenKeys?.length
        && finalArgv.slice(1).some((arg) => {
            const f = normalizeRelFile(String(arg).split(':')[0]);
            return f && opts.agyState.turn0SeenKeys.some((k) => {
                const nk = normalizeRelFile(String(k ?? '').split(':')[0]);
                return nk && (nk === f || nk.endsWith(`/${f}`) || f.endsWith(`/${nk}`));
            });
        });
    const envPropagatesSession = Boolean(opts?.envPropagatesSession);
    const appendSession = Boolean(
        cleanSid && !envPropagatesSession && ((sub === 'read' && !claudeOverlap) || SESSION_ELIGIBLE_SUBCOMMANDS.has(sub))
        && !hasExplicitRawOrFullFlag(finalArgv) && !finalArgv.includes('--json')
        && !finalArgv.some((a) => a === '--session' || a.startsWith('--session=')),
    );
    if (appendSession) finalArgv = [...finalArgv, '--session', cleanSid];

    const onPath = hasPlexerOnPath();
    const hasFallback = existsSync(PKG_BIN_PLEXER);
    const envPart = parsed.envCwd ? `env -C ${quoteShellToken(parsed.envCwd)} ` : '';
    const argsStr = finalArgv.map(quoteShellToken).join(' ');
    if (parsed.prefix !== 'npx plexer' && parsed.prefix !== 'plexer') return appendSession ? `${envPart}${parsed.prefix} ${argsStr}` : null;
    if (parsed.prefix === 'plexer' && onPath && !appendSession) return null;
    if (!onPath && !hasFallback && (!appendSession || parsed.prefix !== 'plexer')) return null;
    const binPart = onPath ? 'plexer' : (hasFallback ? resolvePlexerFallbackBin() : parsed.prefix);
    return `${envPart}${binPart} ${argsStr}`;
}

function maybeWrapExecCompressCommand(cmd, toolArgs, ctx) {
    if (ctx?.envFlags?.noExecCompress === true || process.env.PLEXER_NO_EXEC_COMPRESS === '1' || !loadMiddlewareConfig(ctx?.repoRoot || null).execCompress) return null;
    if (!shouldAutoCompressCommand(cmd, { isDaemon: Boolean(toolArgs?.IsDaemon) })) return null;
    const extra = [];
    const maxB = Number(ctx?.envFlags?.execMaxBytes);
    if (Number.isFinite(maxB) && maxB >= 1500) extra.push(`--max-bytes ${Math.floor(maxB)}`);
    if (ctx?.envFlags?.noExecCache === true) extra.push('--no-cache');
    return `${hasPlexerOnPath() ? 'plexer' : resolvePlexerFallbackBin()} exec ${extra.length ? `${extra.join(' ')} ` : ''}--b64 ${Buffer.from(cmd, 'utf8').toString('base64')}`;
}

function hostEnvPropagatesSession(sid, envFlags = null) {
    const cleanSid = normalizeSessionId(sid);
    if (!cleanSid) return false;
    const raw = envFlags?.plexerSessionId ?? envFlags?.antigravityConversationId ?? envFlags?.claudeSessionId ?? envFlags?.cursorTraceId
        ?? (!envFlags ? (process.env.PLEXER_SESSION_ID ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? process.env.CLAUDE_SESSION_ID ?? process.env.CURSOR_TRACE_ID) : null);
    return Boolean(raw && normalizeSessionId(raw) === cleanSid);
}

function handleRunCommandPreTool(toolArgs, sid = null, ctx = {}) {
    const arr = Array.isArray(toolArgs?.command) && toolArgs.command.length && toolArgs.command.every((x) => typeof x === 'string') ? toolArgs.command : null;
    const arraySpec = arr
        ? (arr.length === 3 && /(?:^|\/)(?:ba|z|da|a)?sh$/.test(arr[0]) && /^-[a-z]*c$/i.test(arr[1])
            ? { cmd: arr[2], wrap: (r) => [arr[0], arr[1], r] }
            : { cmd: arr.map(quoteShellToken).join(' '), wrap: (r) => ['sh', '-c', r] })
        : null;
    const cmd = arraySpec ? arraySpec.cmd : unquoteCommandLine(toolArgs?.CommandLine ?? toolArgs?.command);
    const geminiProfile = ctx.geminiProfile ?? true;
    const envPropagatesSession = hostEnvPropagatesSession(sid, ctx.envFlags ?? null);
    const preExecRewritten = rewriteChainedPlexerCommand(cmd, envPropagatesSession ? null : sid)
        ?? rewriteSingleNpxPlexerCommand(cmd, sid, { geminiProfile, agyState: ctx.agyState, envPropagatesSession })
        ?? rewriteShellExplorationCommand(cmd, { repoRoot: ctx.repoRoot, sessionId: envPropagatesSession ? null : sid, getGraph: ctx.getGraph, agyState: ctx.agyState, geminiProfile })
        ?? rewriteChainedExplorationToBatch(cmd, { repoRoot: ctx.repoRoot, sessionId: envPropagatesSession ? null : sid, getGraph: ctx.getGraph, agyState: ctx.agyState, geminiProfile });
    const gated = evaluateSearchAndGatePreTool({
        toolName: 'run_command', toolArgs, effectiveCmd: preExecRewritten ?? cmd,
        repoRoot: ctx.repoRoot ?? '', relPrefix: ctx.relPrefix ?? '',
        agyState: ctx.agyState ?? null, geminiProfile, getGraph: ctx.getGraph ?? null,
        isReadOnlySubagent: Boolean(ctx.isReadOnlySubagent || ctx.agyState?.isReadOnlySubagent),
    });
    if (gated?.decision === 'deny') return gated;
    const execWrapped = preExecRewritten ? null : maybeWrapExecCompressCommand(cmd, toolArgs, ctx);
    const rewritten = preExecRewritten ?? execWrapped;
    const execTip = preExecRewritten ? null : maybeBuildExecToolTip(cmd, ctx.agyState, { execWrapped: Boolean(execWrapped) });
    const grepBatchTip = maybeBuildConsecutiveGrepBatchTip(rewritten ?? cmd, ctx.agyState);
    const extraCtx = joinExtraContext(gated?.additionalContext, execTip, grepBatchTip);
    const waitNum = (toolArgs?.WaitMsBeforeAsync ?? '') !== '' ? Number(toolArgs.WaitMsBeforeAsync) : NaN;
    const bumpWait = Number.isFinite(waitNum) && waitNum > 0 && waitNum < 5000 && isSyncFastPlexerCommand(rewritten ?? cmd) ? 10000 : null;
    if (!rewritten && !bumpWait) return extraCtx ? { decision: 'allow', additionalContext: extraCtx } : ALLOW_RESULT;
    const overwrite = {};
    if (rewritten) overwrite[arraySpec ? 'command' : (toolArgs?.CommandLine !== undefined || toolArgs?.command === undefined ? 'CommandLine' : 'command')] = arraySpec ? arraySpec.wrap(rewritten) : rewritten;
    if (bumpWait) overwrite.WaitMsBeforeAsync = bumpWait;
    return { decision: 'allow', overwrite, ...(extraCtx ? { additionalContext: extraCtx } : {}) };
}

export function evaluateAgyPreTool(input, ctx = {}) {
    try {
        if (ctx.isolated) return ALLOW_RESULT;
        const name = String(input?.toolCall?.name ?? input?.tool_name ?? '').trim();
        const args = input?.toolCall?.args ?? input?.tool_input ?? {};
        const geminiProfile = ctx.geminiProfile ?? isGeminiModelProfile(input, ctx.hostKind || 'agy');
        const fastProfile = ctx.fastProfile ?? (geminiProfile && isFastGeminiModelProfile(input));
        const neonHighProfile = ctx.neonHighProfile ?? (geminiProfile && !fastProfile && isNeonHighModelProfile(input, ctx.agyState));
        const isReadOnlySubagent = Boolean(ctx.isReadOnlySubagent || ctx.agyState?.isReadOnlySubagent || isReadOnlySubagentInput(input, ctx.agyState?.lastUserPrompt || ''));
        if (isReadOnlySubagent && ctx.agyState) ctx.agyState.isReadOnlySubagent = true;
        const nextCtx = (ctx.geminiProfile === geminiProfile && ctx.fastProfile === fastProfile && Boolean(ctx.neonHighProfile) === neonHighProfile && Boolean(ctx.isReadOnlySubagent) === isReadOnlySubagent)
            ? ctx : { ...ctx, geminiProfile, fastProfile, neonHighProfile, isReadOnlySubagent };
        const sid = ctx.sessionId || input?.conversationId || input?.sessionId || input?.session_id || ctx?.envFlags?.plexerSessionId || ctx?.envFlags?.antigravityConversationId || null;
        const drainedLsp = (ctx.lspPool && ctx.agyState?.pendingLspFiles?.length)
            ? drainPendingLspDiagnostics(ctx.agyState, { lspPool: ctx.lspPool }).join('\n')
            : '';
        const withDrainedLsp = (res) => {
            if (!drainedLsp || res?.decision === 'deny') return res;
            const merged = joinExtraContext(drainedLsp, res?.additionalContext);
            return merged ? { ...res, decision: 'allow', additionalContext: merged } : res;
        };

        if (ctx.agyState && typeof ctx.agyState === 'object' && name !== 'run_command' && name !== 'Bash' && name !== 'run_shell_command' && name !== 'shell') {
            ctx.agyState.consecutivePlexerGreps = 0;
        }
        if (name === 'read_file' || name === 'view_file' || name === 'Read' || name === 'read') {
            trackPreEditTurn(ctx.agyState, name, Date.now());
            const plan = computeReadPreToolWidening(args, ctx.repoRoot, ctx.agyState, nextCtx);
            let res = !plan ? ALLOW_RESULT
                : (plan.blocked ? { decision: 'deny', reason: plan.reason }
                    : {
                        decision: 'allow',
                        ...(plan.startLine != null && plan.endLine != null ? { overwrite: { StartLine: plan.startLine, EndLine: plan.endLine } } : {}),
                        ...(plan.additionalContext ? { additionalContext: plan.additionalContext } : {}),
                    });
            if (res.decision !== 'deny' && sid && ctx.repoRoot && ctx.agyState && ctx.agyState.isSwarmMember !== false) {
                const rawTarget = extractReadPathHint(args);
                const swarmWarn = rawTarget ? checkSwarmEditCollision(sid, ctx.repoRoot, rawTarget, ctx.agyState, { preTool: true }) : null;
                if (swarmWarn) res = { ...res, additionalContext: res.additionalContext ? `${res.additionalContext}\n${swarmWarn}` : swarmWarn };
            }
            return withDrainedLsp(res);
        }
        if (name === 'run_command' || name === 'Bash' || name === 'run_shell_command' || name === 'shell') {
            return withDrainedLsp(handleRunCommandPreTool(args, sid, nextCtx));
        }
        if (/^(?:grep_search|Grep|find_by_name|Glob)$/i.test(name)) {
            return withDrainedLsp(evaluateSearchAndGatePreTool({
                toolName: name, toolArgs: args, repoRoot: ctx.repoRoot ?? '',
                relPrefix: ctx.relPrefix ?? '', agyState: ctx.agyState ?? null, geminiProfile,
                isReadOnlySubagent,
            }) ?? ALLOW_RESULT);
        }
        return withDrainedLsp(ALLOW_RESULT);
    } catch { return ALLOW_RESULT; }
}
