import { createHash } from 'node:crypto';
import { existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { editedFilePath, handleStop, recordFileEdit } from '../../claude/edit-hooks.js';
import { formatBlastRadius } from '../../claude/format.js';
import { loadGraphCached } from '../../context/graph-store.js';
import { nearestPlexerRoot } from '../../graph/root.js';
import { pickRepoForTargetPath } from '../../agy/multi-workspace.js';
import { buildPlanExecutionHandoff, resolvePlanTargetFiles } from '../../agy/plan-handoff.js';
import { AGY_READ_MAX_BYTES, AGY_READ_MAX_LINES, computeBoundedLinesEndLine, invalidateEditedSpans, mergeSpan, normalizeRelFile } from '../../agy/spans.js';
import { detectShellSourceEdit, tokenizeShellSegment } from '../../agy/shell-rewrite.js';
import { checkSwarmEditCollision } from '../../agy/swarm-sync.js';
import { recordWorkingSetCheck, recordWorkingSetEdit } from '../../agy/working-set.js';
import { loadMiddlewareConfig } from '../../config/middleware.js';
import { isLintOrBuildCommand } from '../../exec/filters/lint.js';
import { isTestRunnerCommand } from '../../exec/filters/tests.js';
import { checkSyntaxDeltaSync, warmAstGuardGrammars } from '../../util/ast-guard.js';
import { isFileLikeNode, tryCloseSync, tryStatSync } from '../../util/fs.js';
import { contextDirFor } from '../../util/paths.js';
import { spanRange } from '../../util/span.js';
import { readSession, readStats, writeSession } from '../../util/state.js';
import { isExtraHighEffortInput, isGeminiModelProfile, isHighOrExtraHighEffortInput, isOrchestratorInput } from './prompt/budget.js';
import { collectCoupledArtifacts, formatDriftNudge } from './prompt/drift-links.js';
import { isIgnoredTouchedPath } from './agy-transcript.js';
import {
    HOST_KINDS, activeWorkspaceDirs, buildMidLoopHint, emitHookPayload, findNearestRepoAncestor,
    isEarlyIsolatedBenchCall, isIsolatedBenchDir, labelPrefixForRepo, loadAgyContext,
    pruneStaleAgySessions, readEngineSession, resolveHostProjectDir, resolveHostSessionId, resolveToolTargetPath,
    saveAgyContext, unquoteArg,
} from './agy-context.js';

const READ_TOOLS_RE = /^(?:read_file|view_file|Read)$/i;
const EDIT_TOOLS_RE = /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|Edit|Write|MultiEdit|apply_patch|replace)$/i;
const SHELL_TOOLS_RE = /^(?:run_command|Bash|run_shell_command|shell)$/i;
const READ_CHUNK_SIZE = 65536;
const MAX_OFFSET_SCAN_BYTES = 8 * 1024 * 1024;

function findByteOffsetForLine(fd, targetLine, fileSize) {
    if (targetLine <= 1) return 0;
    const buf = Buffer.allocUnsafe(READ_CHUNK_SIZE);
    let pos = 0;
    let line = 1;
    const limit = Math.min(fileSize, MAX_OFFSET_SCAN_BYTES);
    while (pos < limit) {
        const toRead = Math.min(READ_CHUNK_SIZE, limit - pos);
        const bytesRead = readSync(fd, buf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        for (let i = 0; i < bytesRead; i++) {
            if (buf[i] === 10) {
                line += 1;
                if (line >= targetLine) return pos + i + 1;
            }
        }
        pos += bytesRead;
    }
    return null;
}

function computeEffectiveReadEndLine(absTarget, startLine, maxRequestedEnd = Infinity) {
    const reqCap = Number.isFinite(maxRequestedEnd) && maxRequestedEnd >= startLine
        ? Math.min(maxRequestedEnd, startLine + AGY_READ_MAX_LINES - 1)
        : startLine + AGY_READ_MAX_LINES - 1;
    let fd = null;
    try {
        if (!absTarget || !existsSync(absTarget))
            return reqCap;
        const st = statSync(absTarget);
        if (!st.isFile() || st.size === 0)
            return reqCap;
        fd = openSync(absTarget, 'r');
        const byteStart = findByteOffsetForLine(fd, startLine, st.size);
        if (byteStart === null || byteStart >= st.size)
            return startLine;
        const maxWindow = AGY_READ_MAX_BYTES + 4096;
        const toRead = Math.min(maxWindow, st.size - byteStart);
        const buf = Buffer.allocUnsafe(toRead);
        let totalRead = 0;
        while (totalRead < toRead) {
            const n = readSync(fd, buf, totalRead, toRead - totalRead, byteStart + totalRead);
            if (n <= 0) break;
            totalRead += n;
        }
        if (totalRead === 0) return startLine;
        const raw = buf.subarray(0, totalRead).toString('utf8');
        const lines = raw.split(/\r\n|\n/);
        if (lines.length > 1 && lines[lines.length - 1] === '' && byteStart + totalRead >= st.size)
            lines.pop();
        return computeBoundedLinesEndLine(lines, startLine, reqCap, true);
    }
    catch {
        return reqCap;
    }
    finally {
        if (fd !== null) tryCloseSync(fd);
    }
}

function extractToolOutputLineRange(input) {
    const rawOut = input?.toolCall?.output ?? input?.tool_response ?? input?.toolOutput ?? input?.output ?? '';
    const text = typeof rawOut === 'string'
        ? rawOut
        : (typeof rawOut?.text === 'string' ? rawOut.text : (typeof rawOut?.content === 'string' ? rawOut.content : ''));
    if (!text) return null;
    const m = /\bShowing lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(text)
        || /\bPartial read\s*\(\s*lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(text);
    if (!m) return null;
    const start = Number.parseInt(m[1], 10);
    const end = Number.parseInt(m[2], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) return null;
    return { start, end };
}

function isInsideArtifactDir(targetPath, artifactDir) {
    if (!targetPath || !artifactDir || !targetPath.toLowerCase().endsWith('.md')) return false;
    const rel = relative(resolve(artifactDir), resolve(targetPath));
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function isEnterPlanToolCall(toolName) {
    return toolName === 'enter_plan_mode' || toolName === 'EnterPlanMode';
}

export function isPlanToolCall(toolName, toolInput, input, targetPath = '') {
    if (toolName === 'exit_plan_mode' || toolName === 'ExitPlanMode') return true;
    if (!/^(?:write_file|edit_file|write_to_file|replace_file_content)$/i.test(toolName)) return false;
    if (!targetPath || basename(targetPath).toLowerCase() !== 'implementation_plan.md') return false;
    if (toolInput?.ArtifactMetadata?.RequestFeedback === false) return false;
    return toolInput?.ArtifactMetadata?.RequestFeedback === true
        || isInsideArtifactDir(targetPath, input?.artifactDirectoryPath ?? '');
}

function readBoundedPlanFile(filePath) {
    if (!filePath || !existsSync(filePath)) return '';
    try {
        const raw = readFileSync(filePath, 'utf8');
        return raw.length <= 65536 ? raw : '';
    } catch {
        return '';
    }
}

function extractPlanText(toolName, toolInput, input, targetPath) {
    if (toolName === 'exit_plan_mode' || toolName === 'ExitPlanMode') {
        const direct = toolInput?.plan ?? toolInput?.Plan ?? toolInput?.planContent ?? toolInput?.Instructions
            ?? toolInput?.ImplementationPlan ?? toolInput?.summary ?? toolInput?.Summary
            ?? input?.toolCall?.output ?? input?.tool_response ?? '';
        if (typeof direct === 'string' && direct.trim()) return direct;
        const artDir = typeof input?.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath.trim() : '';
        const disk = artDir ? readBoundedPlanFile(join(artDir, 'implementation_plan.md')) : '';
        return disk.trim() ? disk : '';
    }
    const inline = toolInput?.CodeContent ?? toolInput?.Content ?? toolInput?.content
        ?? toolInput?.ReplacementContent ?? toolInput?.new_string ?? '';
    const diskText = readBoundedPlanFile(targetPath);
    return diskText && diskText.length >= String(inline).length ? diskText : String(inline || diskText);
}

function hashPlanPayload(planText, planTargetFiles) {
    const normalized = `${String(planText ?? '').trim()}\n---\n${[...(planTargetFiles ?? [])].sort().join(',')}`;
    return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function resetStateForExitPlan(agyState, input) {
    agyState.isOrchestratorModel = true;
    const m = String(input?.modelName ?? input?.model ?? '').trim();
    if (m) agyState.plannerModel = m;
    agyState.orchestratorPhase = 'execute';
    agyState.isEditPrompt = true;
    agyState.editedInPrompt = false;
    agyState.preEditInvocations = 0;
    agyState.preEditToolTurns = 0;
    agyState.lastPreEditToolAtMs = 0;
    agyState.exploreGuardStage = 0;
    agyState.exploreGuardEmitted = false;
    agyState.pendingPlanAwaitApproval = false;
    agyState.pendingBlastRadius = null;
}

function resolvePlanProfileFlags(input, agyState, opts) {
    const geminiProfile = isGeminiModelProfile(input, opts.hostKind || 'agy');
    const xhighProfile = isExtraHighEffortInput(input);
    const highProfile = isHighOrExtraHighEffortInput(input)
        || isHighOrExtraHighEffortInput({ modelName: agyState?.plannerModel })
        || (isOrchestratorInput(input, agyState) && !/(?:^|[-_\s(])(?:low|medium)(?:$|[)\s_-])/i.test(String(input?.modelName ?? agyState?.plannerModel ?? '')));
    return { geminiProfile, xhighProfile, highProfile };
}

function stageDeferredExitPlanHandoff(agyState, workspaceDirs, planText, planHash) {
    if (!planText || planHash === agyState?.lastEmittedPlanHash) return;
    agyState.pendingPlanText = planText;
    agyState.pendingPlanHash = planHash;
    agyState.pendingPlanWorkspaceDirs = Array.isArray(workspaceDirs) ? [...workspaceDirs] : [];
    agyState.pendingPlanHandoff = null;
    agyState.pendingPlanSpans = [];
}

function commitBuiltPlanHandoff(agyState, handoff, planHash, isExitPlan) {
    agyState.pendingPlanText = null;
    agyState.pendingPlanHash = handoff?.text ? planHash : null;
    agyState.pendingPlanWorkspaceDirs = [];
    agyState.pendingPlanHandoff = handoff?.text || null;
    agyState.pendingPlanSpans = handoff?.text ? (handoff.spans ?? []) : [];
    agyState.pendingPlanAwaitApproval = Boolean(!isExitPlan && handoff?.text);
}

export function stagePlanHandoff({ workspaceDirs, toolName, toolInput, input, targetPath, agyState, opts = {} }) {
    const resolvedTarget = targetPath || unquoteArg(toolInput?.Path ?? toolInput?.TargetFile ?? toolInput?.AbsolutePath ?? toolInput?.file_path ?? '');
    if (!isPlanToolCall(toolName, toolInput, input, resolvedTarget)) return null;
    const isExitPlan = toolName === 'exit_plan_mode' || toolName === 'ExitPlanMode';
    // Routine edits to implementation_plan.md while already in execute phase must not spam repeated handoffs.
    if (!isExitPlan && agyState?.orchestratorPhase === 'execute') return null;
    const rawPlanText = extractPlanText(toolName, toolInput, input, resolvedTarget);
    if (rawPlanText) agyState.lastPlanText = rawPlanText;
    const planText = rawPlanText || (isExitPlan ? (agyState.lastPlanText ?? '') : '');
    const planTargetFiles = resolvePlanTargetFiles(workspaceDirs, planText, { getGraph: opts.getGraph });
    const planHash = planText ? hashPlanPayload(planText, planTargetFiles) : null;
    if (planTargetFiles.length > 0) {
        agyState.planTargetFiles = [...new Set([...(agyState.planTargetFiles ?? []), ...planTargetFiles])];
        agyState.editTargetFiles = [...new Set([...(agyState.editTargetFiles ?? []), ...planTargetFiles])].slice(0, 6);
    }
    if (isExitPlan) resetStateForExitPlan(agyState, input);
    // Single-shot deduplication: never re-stage or re-emit identical plan handoffs.
    if (planHash && agyState?.lastEmittedPlanHash === planHash && !isExitPlan) {
        return { deduped: true, targetFiles: planTargetFiles };
    }
    if (opts.deferHandoffBuild && isExitPlan) {
        stageDeferredExitPlanHandoff(agyState, workspaceDirs, planText, planHash);
        return { deferred: true, targetFiles: planTargetFiles };
    }
    const profiles = resolvePlanProfileFlags(input, agyState, opts);
    const handoff = buildPlanExecutionHandoff(workspaceDirs, planText, agyState, {
        getGraph: opts.getGraph,
        ...profiles,
        includeExecuteDirective: isExitPlan,
    });
    commitBuiltPlanHandoff(agyState, handoff, planHash, isExitPlan);
    return handoff;
}

function resolveReadPostToolBounds(toolArgs, absTarget, outputRange, hostKind) {
    const hasExplicitLineStart = Boolean(
        (toolArgs?.StartLine !== undefined && toolArgs?.StartLine !== null && toolArgs?.StartLine !== '')
        || (toolArgs?.start_line !== undefined && toolArgs?.start_line !== null && toolArgs?.start_line !== ''),
    );
    const hasOffset = toolArgs?.offset !== undefined && toolArgs?.offset !== null && toolArgs?.offset !== '';
    let parsedStart = Number(toolArgs?.StartLine ?? toolArgs?.start_line ?? 1);
    if (!hasExplicitLineStart && hasOffset) {
        const offNum = Number(toolArgs.offset);
        parsedStart = (hostKind === 'gemini' || offNum === 0) && Number.isFinite(offNum) && offNum >= 0
            ? Math.floor(offNum) + 1
            : offNum;
    }
    const startLine = outputRange ? outputRange.start : Math.max(1, Number(parsedStart) || 1);
    const limit = Number(toolArgs?.limit ?? 0);
    const explicitEnd = Number(toolArgs?.EndLine ?? toolArgs?.end_line ?? (limit > 0 ? startLine + limit - 1 : 0));
    const requestedCap = Number.isFinite(explicitEnd) && explicitEnd >= startLine ? explicitEnd : Infinity;
    let endLine = computeEffectiveReadEndLine(absTarget, startLine, requestedCap);
    if (outputRange) endLine = Math.min(endLine, outputRange.end);
    return { startLine, endLine };
}

export function recordReadPostTool({ agyState, workspaceDirs, repoRoot, targetPath, toolArgs, input = null, recordMidLoop = true, hostKind = null, opts = {} }) {
    if (!repoRoot || !targetPath || !existsSync(contextDirFor(repoRoot))) return null;
    const rel = normalizeRelFile(relative(resolve(repoRoot), resolve(targetPath)));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    const hasByteOffset = toolArgs?.ByteOffset !== undefined && toolArgs?.ByteOffset !== null && toolArgs?.ByteOffset !== '';
    const outputRange = extractToolOutputLineRange(input);
    if (hasByteOffset && !outputRange) return null;
    const absTarget = resolve(repoRoot, rel);
    const { startLine, endLine } = resolveReadPostToolBounds(toolArgs, absTarget, outputRange, hostKind);
    if (endLine < startLine) return null;
    const key = `${labelPrefixForRepo(workspaceDirs, repoRoot)}${rel}`;
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
    mergeSpan(agyState.seenSpans, key, startLine, endLine);
    const st = tryStatSync(absTarget);
    if (st?.isFile()) {
        agyState.seenMtimes = agyState.seenMtimes && typeof agyState.seenMtimes === 'object' ? agyState.seenMtimes : {};
        agyState.seenMtimes[key] = st.mtimeMs;
    }
    agyState.lastReadRelFile = rel;
    if (recordMidLoop && !agyState.turn0Matched && !agyState.midLoopHintEmitted && !agyState.pendingMidLoopFile && isIndexedSourceFile(repoRoot, rel, opts)) {
        agyState.pendingMidLoopFile = rel;
    }
    return rel;
}

const SIG_OR_EXPORT_RE = /^\s*(?:export\b|module\.exports\b|exports\.|__all__\b|pub(?:\([^)]*\))?\s+(?:async\s+|unsafe\s+|const\s+)*(?:fn|struct|enum|trait|type|mod|const|static|use)\b|(?:async\s+)?function\*?\b|class\b|interface\b|enum\b|type\s+[A-Za-z_$][\w$]*\s*[=<{]|(?:async\s+)?def\s+|func\s+|(?:local\s+)?function\s+|(?:public|private|protected|internal|static|virtual|override|abstract)\s+[^;=]*\()/;
const HEADER_BODY_OPEN_RE = /(?:[{;]\s*(?:\/\/.*)?$|:\s*(?:#.*)?$|\bthen\s*(?:--.*)?$|\bdo\s*(?:--.*)?$)/;

function extractPatchEditChunk(patch) {
    const removed = [];
    const added = [];
    for (const line of patch.split(/\r?\n/)) {
        if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@')) continue;
        if (line.startsWith('-')) removed.push(line.slice(1));
        else if (line.startsWith('+')) added.push(line.slice(1));
    }
    return [{ oldText: removed.join('\n'), newText: added.join('\n'), startLine: 0 }];
}

function extractEditChunks(toolArgs) {
    if (!toolArgs || typeof toolArgs !== 'object') return null;
    if (Array.isArray(toolArgs.ReplacementChunks) && toolArgs.ReplacementChunks.length > 0) {
        return toolArgs.ReplacementChunks.map((c) => ({
            oldText: String(c?.TargetContent ?? ''), newText: String(c?.ReplacementContent ?? ''), startLine: Number(c?.StartLine) || 0,
        }));
    }
    if (Array.isArray(toolArgs.edits) && toolArgs.edits.length > 0) {
        return toolArgs.edits.map((e) => ({
            oldText: String(e?.old_string ?? e?.Target ?? ''), newText: String(e?.new_string ?? e?.Replacement ?? ''), startLine: Number(e?.StartLine) || 0,
        }));
    }
    const directOld = toolArgs.Target ?? toolArgs.TargetContent ?? toolArgs.old_string ?? toolArgs.oldText;
    const directNew = toolArgs.Replacement ?? toolArgs.ReplacementContent ?? toolArgs.new_string ?? toolArgs.newText;
    if (typeof directOld === 'string' || typeof directNew === 'string') {
        return [{ oldText: String(directOld ?? ''), newText: String(directNew ?? ''), startLine: Number(toolArgs.StartLine ?? toolArgs.start_line) || 0 }];
    }
    if (typeof toolArgs.patch === 'string' && toolArgs.patch.trim()) {
        return extractPatchEditChunk(toolArgs.patch);
    }
    return null;
}

function readDiskLinesSafe(editedFile) {
    try {
        if (!editedFile || !existsSync(editedFile)) return null;
        return readFileSync(editedFile, 'utf8').split(/\r?\n/);
    } catch { return null; }
}

function diffChunkLines(oldText, newText) {
    const oldLines = String(oldText ?? '').split(/\r?\n/);
    const newLines = String(newText ?? '').split(/\r?\n/);
    const minLen = Math.min(oldLines.length, newLines.length);
    let prefixLen = 0;
    while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) prefixLen++;
    let suffixLen = 0;
    while (suffixLen < minLen - prefixLen && oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]) suffixLen++;
    return {
        oldLines,
        newLines,
        prefixLen,
        changedOld: oldLines.slice(prefixLen, oldLines.length - suffixLen),
        changedNew: newLines.slice(prefixLen, newLines.length - suffixLen),
    };
}

function findChunkStartLineOnDisk(diskLines, needleLines) {
    if (!diskLines?.length || !needleLines?.length) return 0;
    const needle = needleLines.length > 1 && needleLines[needleLines.length - 1] === ''
        ? needleLines.slice(0, -1)
        : needleLines;
    if (needle.length === 0 || needle.length > diskLines.length) return 0;
    const first = needle[0];
    const maxI = diskLines.length - needle.length;
    for (let i = 0; i <= maxI; i++) {
        if (diskLines[i] !== first) continue;
        let ok = true;
        for (let j = 1; j < needle.length; j++) {
            if (diskLines[i + j] !== needle[j]) { ok = false; break; }
        }
        if (ok) return i + 1;
    }
    return 0;
}

function invalidateSpansForEditChunks(seenSpans, key, editedFile, chunks) {
    if (!Array.isArray(chunks) || chunks.length === 0) {
        invalidateEditedSpans(seenSpans, key, 1);
        return;
    }
    let diskLines = null;
    const resolvedRanges = [];
    let allSameLineCount = true;
    for (const chunk of chunks) {
        const { oldLines, newLines, prefixLen, changedOld, changedNew } = diffChunkLines(chunk?.oldText, chunk?.newText);
        let baseStart = Number(chunk?.startLine) > 0 ? Number(chunk.startLine) : 0;
        if (!baseStart && chunk?.newText) {
            diskLines ??= readDiskLinesSafe(editedFile);
            baseStart = findChunkStartLineOnDisk(diskLines, newLines);
        }
        if (!(baseStart > 0)) {
            invalidateEditedSpans(seenSpans, key, 1);
            return;
        }
        const chgStart = baseStart + prefixLen;
        if (oldLines.length !== newLines.length) {
            allSameLineCount = false;
        }
        const changedLen = Math.max(1, changedOld.length, changedNew.length);
        resolvedRanges.push({ start: chgStart, end: chgStart + changedLen - 1 });
    }
    if (allSameLineCount) {
        for (const r of resolvedRanges) {
            invalidateEditedSpans(seenSpans, key, r.start, r.end);
        }
        return;
    }
    const minChanged = Math.min(...resolvedRanges.map((r) => r.start));
    invalidateEditedSpans(seenSpans, key, minChanged);
}

function hasSeenFileInState(seenSpans, relNorm, prefix = '') {
    if (!seenSpans || typeof seenSpans !== 'object' || !relNorm) return false;
    for (const key of [relNorm, prefix ? `${prefix}${relNorm}` : '']) {
        if (key && Array.isArray(seenSpans[key]) && seenSpans[key].length > 0) return true;
    }
    for (const [k, ranges] of Object.entries(seenSpans)) {
        if (!Array.isArray(ranges) || ranges.length === 0) continue;
        const nk = normalizeRelFile(k);
        if (nk === relNorm || nk.endsWith(`/${relNorm}`)) return true;
    }
    return false;
}

function collectNonFileNodeStarts(graph, rel) {
    const nodeStarts = [];
    for (const n of graph?._nodesByPath?.get(rel) ?? []) {
        if (isFileLikeNode(n)) continue;
        const r = spanRange(n.span);
        if (r?.start) nodeStarts.push(r.start);
    }
    return nodeStarts;
}

function chunkTouchesNodeHeader(chunk, prefixLen, changedOld, changedNew, nodeStarts, getDiskLines) {
    if (!(chunk.startLine > 0) || nodeStarts.length === 0) return false;
    const chgStart = chunk.startLine + prefixLen;
    const chgEnd = chgStart + Math.max(changedOld.length, changedNew.length, 1) - 1;
    if (nodeStarts.some((ns) => ns >= chgStart && ns <= chgEnd)) return true;
    for (const ns of nodeStarts) {
        if (ns < chgStart && chgStart <= ns + 3) {
            const diskLines = getDiskLines();
            const headerSlice = diskLines ? diskLines.slice(ns - 1, chgStart - 1) : [];
            if (headerSlice.length > 0 && !headerSlice.some((l) => HEADER_BODY_OPEN_RE.test(l))) return true;
        }
    }
    return false;
}

export function editTouchesSignatureOrExport(repoRoot, editedFile, rel, toolArgs, opts = {}) {
    const chunks = extractEditChunks(toolArgs);
    const graph = typeof opts.getGraph === 'function' ? opts.getGraph(repoRoot) : loadGraphCached(contextDirFor(repoRoot));
    if (!chunks || chunks.length === 0) {
        return Boolean(graph?._nodesByPath?.has(rel) || (graph?.nodes ?? []).some((n) => n.path === rel));
    }
    const nodeStarts = collectNonFileNodeStarts(graph, rel);
    let diskLines = null;
    const getDiskLines = () => (diskLines ??= readDiskLinesSafe(editedFile));
    for (const chunk of chunks) {
        const { prefixLen, changedOld, changedNew } = diffChunkLines(chunk.oldText, chunk.newText);
        if (changedOld.length === 0 && changedNew.length === 0) continue;
        const oldHasCode = changedOld.some((line) => line.trim() !== '' && !/^\s*(?:\/\/|#|--|\/\*|\*)/.test(line));
        const sigChanged = changedOld.some((line) => SIG_OR_EXPORT_RE.test(line))
            || (oldHasCode && changedNew.some((line) => SIG_OR_EXPORT_RE.test(line)));
        if (sigChanged) return true;
        if (oldHasCode && chunkTouchesNodeHeader(chunk, prefixLen, changedOld, changedNew, nodeStarts, getDiskLines)) return true;
    }
    return false;
}

export function markEditMutationOnState(agyState) {
    if (!agyState || typeof agyState !== 'object') return;
    agyState.editedInPrompt = true;
    agyState.editSeq = (Number(agyState.editSeq) || 0) + 1;
    agyState.seenSearchKeys = [];
    agyState.lastBlockedSearchKey = null;
    agyState.blockedSearchKeys = [];
}

function clearTurn0SeenKey(agyState, ...paths) {
    if (!Array.isArray(agyState?.turn0SeenKeys) || agyState.turn0SeenKeys.length === 0) return;
    const targets = paths.filter(Boolean).map((p) => normalizeRelFile(p));
    if (targets.length === 0) return;
    agyState.turn0SeenKeys = agyState.turn0SeenKeys.filter((k) => {
        const nk = normalizeRelFile(k);
        return !targets.some((t) => nk === t || nk.endsWith(`/${t}`) || t.endsWith(`/${nk}`));
    });
}

function isEditedFileKnownToTurn0OrPlan(agyState, rel, key) {
    const alreadyInTurn0 = (agyState.injectedPointers ?? []).some((p) => {
        const pFile = String(p).split(':')[0].replace(/\\/g, '/');
        return pFile === rel || pFile === key || rel.endsWith(`/${pFile}`);
    });
    if (alreadyInTurn0) return true;
    return [
        ...(Array.isArray(agyState.editTargetFiles) ? agyState.editTargetFiles : []),
        ...(Array.isArray(agyState.planTargetFiles) ? agyState.planTargetFiles : []),
    ].some((tf) => {
        const nt = normalizeRelFile(tf);
        return Boolean(nt && (nt === rel || nt === key || rel.endsWith(`/${nt}`)));
    });
}

function clearEditFileReadTrackers(agyState, rel, key) {
    if (agyState.fileSliceCounts && typeof agyState.fileSliceCounts === 'object') {
        delete agyState.fileSliceCounts[rel];
        delete agyState.fileSliceCounts[key];
    }
    if (agyState.lastFileReadEnd && typeof agyState.lastFileReadEnd === 'object') {
        delete agyState.lastFileReadEnd[rel];
        delete agyState.lastFileReadEnd[key];
    }
    if (Array.isArray(agyState.warnedReadKeys)) {
        agyState.warnedReadKeys = agyState.warnedReadKeys.filter((k) => !k.startsWith(`${rel}:`) && !k.startsWith(`${key}:`));
    }
    if (typeof agyState.lastWarnedReadKey === 'string' && (agyState.lastWarnedReadKey.startsWith(`${rel}:`) || agyState.lastWarnedReadKey.startsWith(`${key}:`))) {
        agyState.lastWarnedReadKey = null;
    }
}

function resolveEditedSymbolName(repoRoot, editedFile, rel, chunks, opts = {}) {
    if (!repoRoot || !rel) return null;
    try {
        const graph = typeof opts.getGraph === 'function' ? opts.getGraph(repoRoot) : loadGraphCached(contextDirFor(repoRoot));
        const nodes = (graph?._nodesByPath?.get(rel) ?? []).filter((n) => !isFileLikeNode(n) && n.name && n.span);
        if (nodes.length === 0) return null;
        let editLine = 0;
        if (Array.isArray(chunks) && chunks.length > 0) {
            const first = chunks[0];
            if (Number(first?.startLine) > 0) {
                editLine = Number(first.startLine);
            } else if (first?.newText) {
                const diskLines = readDiskLinesSafe(editedFile);
                editLine = findChunkStartLineOnDisk(diskLines, String(first.newText).split(/\r?\n/));
            }
        }
        if (!(editLine > 0)) return null;
        let best = null;
        let bestLen = Infinity;
        for (const n of nodes) {
            const r = spanRange(n.span);
            if (!r || editLine < r.start || editLine > r.end) continue;
            const len = r.end - r.start;
            if (len < bestLen) {
                bestLen = len;
                best = n.name;
            }
        }
        return best;
    } catch {
        return null;
    }
}

function findNearestOccurrenceIndex(src, needle, startLine = 0) {
    const first = src.indexOf(needle);
    if (first === -1) return -1;
    const second = src.indexOf(needle, first + 1);
    if (second === -1) return first;
    if (!(startLine > 0)) return -1;
    let targetOffset = 0;
    let curLine = 1;
    for (let i = 0; i < src.length && curLine < startLine; i++) {
        if (src.charCodeAt(i) === 10) curLine += 1;
        targetOffset = i + 1;
    }
    let bestIdx = first;
    let bestDist = Math.abs(first - targetOffset);
    let pos = second;
    while (pos !== -1) {
        const dist = Math.abs(pos - targetOffset);
        if (dist < bestDist) {
            bestDist = dist;
            bestIdx = pos;
        }
        pos = src.indexOf(needle, pos + 1);
    }
    return bestIdx;
}

function reconstructBeforeTextFromChunks(afterSrc, chunks) {
    if (!Array.isArray(chunks) || chunks.length === 0) return { noOp: false, beforeText: null };
    if (chunks.every((c) => String(c?.oldText ?? '') === String(c?.newText ?? ''))) {
        return { noOp: true, beforeText: afterSrc };
    }
    let cur = afterSrc;
    for (let i = chunks.length - 1; i >= 0; i--) {
        const oldText = String(chunks[i]?.oldText ?? '');
        const newText = String(chunks[i]?.newText ?? '');
        if (oldText === newText) continue;
        if (newText.length === 0) {
            const sl = Number(chunks[i]?.startLine) || 0;
            if (!(sl > 0)) return { noOp: false, beforeText: null };
            const lines = cur.split('\n');
            lines.splice(Math.max(0, sl - 1), 0, oldText);
            cur = lines.join('\n');
            continue;
        }
        const idx = findNearestOccurrenceIndex(cur, newText, Number(chunks[i]?.startLine) || 0);
        if (idx === -1) return { noOp: false, beforeText: null };
        cur = `${cur.slice(0, idx)}${oldText}${cur.slice(idx + newText.length)}`;
    }
    return { noOp: false, beforeText: cur };
}

function deferOffCriticalPath(fn) {
    if (typeof setImmediate === 'function') {
        const imm = setImmediate(fn);
        if (typeof imm?.unref === 'function') imm.unref();
        return;
    }
    const t = setTimeout(fn, 0);
    if (typeof t?.unref === 'function') t.unref();
}

function notifyFileEditedAsync(fn, repoRoot, editedFile) {
    if (typeof fn !== 'function') return;
    deferOffCriticalPath(() => {
        try {
            fn(repoRoot, editedFile);
        } catch (err) {
            if (process.env.PLEXER_DEBUG) console.error(`[plexer] onFileEdited failed (${err?.message ?? err})`);
        }
    });
}

function appendPendingAdvisory(agyState, msg) {
    if (!agyState || !msg) return;
    if (!agyState.pendingAdvisory) {
        agyState.pendingAdvisory = msg;
    } else if (!agyState.pendingAdvisory.includes(msg)) {
        agyState.pendingAdvisory = `${agyState.pendingAdvisory}\n${msg}`;
    }
}

function extractEditDiffText(toolArgs) {
    if (!toolArgs || typeof toolArgs !== 'object') return '';
    const chunks = extractEditChunks(toolArgs);
    if (Array.isArray(chunks) && chunks.length > 0) {
        return chunks.map((c) => `${c.oldText ?? ''}\n${c.newText ?? ''}`).join('\n');
    }
    const direct = toolArgs.CodeContent ?? toolArgs.Content ?? toolArgs.content ?? toolArgs.patch ?? toolArgs.command ?? toolArgs.CommandLine ?? '';
    return typeof direct === 'string' ? direct : '';
}

function isPathAlreadyEditedInSession(agyState, relPath, prefix = '') {
    const norm = normalizeRelFile(relPath);
    if (!norm) return false;
    const edited = agyState?.workingSet?.editedFiles;
    if (!Array.isArray(edited) || edited.length === 0) return false;
    const prefixed = prefix ? normalizeRelFile(`${prefix}${norm}`) : '';
    return edited.some((ef) => {
        const ne = normalizeRelFile(ef);
        return Boolean(ne && (ne === norm || (prefixed && ne === prefixed) || ne.endsWith(`/${norm}`) || norm.endsWith(`/${ne}`)));
    });
}

function hasEmittedDriftForFile(agyState, absRoot, rel) {
    const byRepo = agyState?.emittedDriftFilesByRepo;
    if (byRepo && typeof byRepo === 'object' && Array.isArray(byRepo[absRoot])) {
        return byRepo[absRoot].includes(rel);
    }
    return Array.isArray(agyState?.emittedDriftFiles) && agyState.emittedDriftFiles.includes(rel);
}

function markEmittedDriftForFile(agyState, absRoot, rel) {
    if (!agyState || typeof agyState !== 'object') return;
    agyState.emittedDriftFilesByRepo = agyState.emittedDriftFilesByRepo && typeof agyState.emittedDriftFilesByRepo === 'object'
        ? agyState.emittedDriftFilesByRepo
        : {};
    const list = Array.isArray(agyState.emittedDriftFilesByRepo[absRoot]) ? agyState.emittedDriftFilesByRepo[absRoot] : [];
    if (!list.includes(rel)) list.push(rel);
    agyState.emittedDriftFilesByRepo[absRoot] = list;
    agyState.emittedDriftFiles = Array.isArray(agyState.emittedDriftFiles) ? agyState.emittedDriftFiles : [];
    if (!agyState.emittedDriftFiles.includes(rel)) agyState.emittedDriftFiles.push(rel);
}

/**
 * Decoupled Cross-Artifact / Contract Drift Nudge (`<= 180 B`, max 3 unique paths,
 * once per edited file per session). Fires on ANY edit regardless of Turn-0 inclusion
 * or whether a function signature/export changed.
 */
export function buildCrossArtifactDriftNudge(repoRoot, rel, agyState, { toolArgs = null, rawText = '', prefix = '', getGraph = null } = {}) {
    if (!repoRoot || !rel || !agyState) return null;
    const absRoot = resolve(repoRoot);
    const normRel = normalizeRelFile(rel);
    if (!normRel || hasEmittedDriftForFile(agyState, absRoot, normRel)) return null;
    const graph = typeof getGraph === 'function' ? getGraph(repoRoot) : loadGraphCached(contextDirFor(repoRoot));
    if (!graph) return null;
    const pathNodes = graph._nodesByPath?.get(normRel) ?? (graph.nodes ?? []).filter((n) => n.path === normRel);
    const targetIds = pathNodes.map((n) => n.id).filter(Boolean);
    const contextText = rawText || extractEditDiffText(toolArgs);
    const coupled = collectCoupledArtifacts(graph, [normRel], targetIds, {
        contextText,
        maxItems: 3,
        excludePath: (p) => p === normRel
            || hasSeenFileInState(agyState.seenSpans, p, prefix)
            || isPathAlreadyEditedInSession(agyState, p, prefix),
    });
    if (coupled.length === 0) return null;
    const msg = formatDriftNudge(normRel, coupled, 180);
    if (!msg) return null;
    markEmittedDriftForFile(agyState, absRoot, normRel);
    return msg;
}

function buildShellEditDriftNudge(repoRoot, relFiles, cmd, agyState, prefix, opts) {
    for (const rel of relFiles ?? []) {
        const msg = buildCrossArtifactDriftNudge(repoRoot, rel, agyState, {
            rawText: cmd,
            prefix,
            getGraph: opts?.getGraph,
        });
        if (msg) return msg;
    }
    return null;
}

function checkPostEditSyntaxGuard(repoRoot, editedFile, rel, opts, toolArgs = null) {
    if (opts?.envFlags?.noSyntaxGuard === true || process.env.PLEXER_NO_SYNTAX_GUARD === '1') return null;
    if (!loadMiddlewareConfig(repoRoot).syntaxGuard) return null;
    try {
        const st = statSync(editedFile);
        if (!st.isFile() || st.size > 65536) return null;
        const src = readFileSync(editedFile, 'utf8');
        const chunks = extractEditChunks(toolArgs);
        const { noOp, beforeText } = reconstructBeforeTextFromChunks(src, chunks);
        if (noOp) return null;
        const check = checkSyntaxDeltaSync(editedFile, beforeText, src);
        if (check === null) {
            deferOffCriticalPath(() => { void warmAstGuardGrammars([editedFile]); });
            return null;
        }
        if (!check.ok && check.afterErrors > 0) {
            const loc = check.firstErrorLine ? `:L${check.firstErrorLine}` : '';
            const snip = check.firstErrorSnippet ? ` ("${check.firstErrorSnippet}")` : '';
            return `[plexer] syntax guard: ${check.afterErrors} parse error(s) in ${rel}${loc}${snip} — fix syntax before running tests.`;
        }
    } catch { /* non-fatal */ }
    return null;
}

function maybeStagePostEditSyntaxGuard(repoRoot, editedFile, rel, agyState, opts, toolArgs = null) {
    const msg = checkPostEditSyntaxGuard(repoRoot, editedFile, rel, opts, toolArgs);
    appendPendingAdvisory(agyState, msg);
}

function unwrapExecCommandForCheck(rawCmd) {
    const cmd = String(rawCmd || '').trim();
    if (!cmd) return '';
    const b64m = /\bplexer(?:\.js)?['"]?\s+exec\b[^]*?--b64\s+['"]?([A-Za-z0-9+/=_-]+)['"]?/.exec(cmd);
    if (b64m?.[1]) {
        try {
            const decoded = Buffer.from(b64m[1], 'base64').toString('utf8').trim();
            if (decoded) return decoded;
        } catch { /* fallback to raw */ }
    }
    const dashM = /\bplexer(?:\.js)?['"]?\s+exec\b[^\n]*?\s--\s+(.+)$/.exec(cmd);
    if (dashM?.[1]) return dashM[1].trim();
    return cmd;
}

function extractShellExitCode(input) {
    const raw = input?.toolCall?.exitCode ?? input?.tool_response?.exitCode ?? input?.tool_response?.exit_code ?? input?.exitCode;
    if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw))) {
        return Number(raw);
    }
    const rawOut = input?.toolCall?.output ?? input?.tool_response ?? input?.toolOutput ?? input?.output ?? '';
    const outText = typeof rawOut === 'string'
        ? rawOut
        : (typeof rawOut?.text === 'string' ? rawOut.text : (typeof rawOut?.stdout === 'string' ? rawOut.stdout : ''));
    const m = /Command exited with code (\d+)/i.exec(outText);
    if (m) return Number.parseInt(m[1], 10);
    return hasToolErrorPayload(input) ? 1 : 0;
}

function maybeRecordWorkingSetCheck(agyState, rawCmd, input) {
    const innerCmd = unwrapExecCommandForCheck(rawCmd);
    if (!innerCmd) return false;
    if (!isTestRunnerCommand(innerCmd) && !isLintOrBuildCommand(innerCmd)) return false;
    recordWorkingSetCheck(agyState, innerCmd, extractShellExitCode(input));
    return true;
}

export function recordEditBlastForAgy(workspaceDirs, repoRoot, targetPath, agyState, opts = {}, toolArgs = null) {
    if (!repoRoot || !targetPath || isIgnoredTouchedPath(targetPath, repoRoot) || !existsSync(contextDirFor(repoRoot))) return;
    markEditMutationOnState(agyState);
    const editedFile = isAbsolute(targetPath) ? targetPath : join(repoRoot, targetPath);
    const rel = normalizeRelFile(relative(resolve(repoRoot), resolve(editedFile)));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
    agyState.lastTouchedPath = editedFile;
    const chunks = extractEditChunks(toolArgs);
    const symName = resolveEditedSymbolName(repoRoot, editedFile, rel, chunks, opts);
    recordWorkingSetEdit(agyState, rel, symName);
    recordFileEdit(repoRoot, editedFile, { skipBlast: true });
    const prefix = labelPrefixForRepo(workspaceDirs, repoRoot);
    const key = `${prefix}${rel}`;
    agyState.emittedBlastFiles = Array.isArray(agyState.emittedBlastFiles) ? agyState.emittedBlastFiles : [];
    invalidateSpansForEditChunks(agyState.seenSpans, key, editedFile, chunks);
    clearTurn0SeenKey(agyState, rel, key);
    clearEditFileReadTrackers(agyState, rel, key);
    if (!agyState.emittedBlastFiles.includes(key) && !isEditedFileKnownToTurn0OrPlan(agyState, rel, key) && editTouchesSignatureOrExport(repoRoot, editedFile, rel, toolArgs, opts)) {
        const graph = typeof opts.getGraph === 'function' ? opts.getGraph(repoRoot) : loadGraphCached(contextDirFor(repoRoot));
        const br = graph ? formatBlastRadius(graph, editedFile, 8, repoRoot, {
            maxBytes: 600,
            isPathSeen: (callerRel) => hasSeenFileInState(agyState.seenSpans, normalizeRelFile(callerRel), prefix),
        }) : null;
        if (br) {
            agyState.emittedBlastFiles.push(key);
            agyState.pendingBlastRadius = agyState.pendingBlastRadius && !agyState.pendingBlastRadius.includes(br)
                ? `${agyState.pendingBlastRadius}\n${br}` : (agyState.pendingBlastRadius || br);
        }
    }
    const sid = opts.sessionId || opts.sid || null;
    if (sid) checkSwarmEditCollision(sid, repoRoot, editedFile, agyState, opts);
    const driftMsg = buildCrossArtifactDriftNudge(repoRoot, rel, agyState, {
        toolArgs,
        prefix,
        getGraph: opts.getGraph,
    });
    appendPendingAdvisory(agyState, driftMsg);
    maybeStagePostEditSyntaxGuard(repoRoot, editedFile, rel, agyState, opts, toolArgs);
    notifyFileEditedAsync(opts.onFileEdited, repoRoot, editedFile);
}

function hasToolErrorPayload(input) {
    return Boolean(
        input?.is_error
        || (typeof input?.error === 'string' && input.error.trim().length > 0)
        || (input?.error && typeof input.error === 'object')
        || input?.tool_response?.is_error,
    );
}

function clearFailedAgyEditSpans(agyState, workspaceDirs, repoRoot, targetPath) {
    if (!repoRoot || !targetPath || isIgnoredTouchedPath(targetPath, repoRoot)) return;
    const editedFile = isAbsolute(targetPath) ? targetPath : join(repoRoot, targetPath);
    const rel = normalizeRelFile(relative(resolve(repoRoot), resolve(editedFile)));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
    const prefix = labelPrefixForRepo(workspaceDirs, repoRoot);
    invalidateEditedSpans(agyState.seenSpans, `${prefix}${rel}`, 1);
    if (prefix) invalidateEditedSpans(agyState.seenSpans, rel, 1);
    clearTurn0SeenKey(agyState, rel, `${prefix}${rel}`);
    if (Array.isArray(agyState.blockedReadKeys)) {
        agyState.blockedReadKeys = agyState.blockedReadKeys.filter((k) => !k.startsWith(`${rel}:`));
    }
    if (typeof agyState.lastBlockedReadKey === 'string' && agyState.lastBlockedReadKey.startsWith(`${rel}:`)) {
        agyState.lastBlockedReadKey = null;
    }
    if (Array.isArray(agyState.warnedReadKeys)) {
        agyState.warnedReadKeys = agyState.warnedReadKeys.filter((k) => !k.startsWith(`${rel}:`));
    }
    if (typeof agyState.lastWarnedReadKey === 'string' && agyState.lastWarnedReadKey.startsWith(`${rel}:`)) {
        agyState.lastWarnedReadKey = null;
    }
}

function extractNormalizedShellCmd(toolArgs) {
    const rawShell = toolArgs?.CommandLine ?? toolArgs?.command ?? '';
    if (Array.isArray(rawShell)) {
        return rawShell.length === 3 && /^-[a-z]*c$/i.test(String(rawShell[1] ?? ''))
            ? String(rawShell[2] ?? '')
            : rawShell.join(' ');
    }
    return unquoteArg(rawShell);
}

function applyAgyEnterPlanMode(agyState, input) {
    agyState.isOrchestratorModel = true;
    const m = String(input?.modelName ?? input?.model ?? '').trim();
    if (m) agyState.executorModel = m;
    agyState.orchestratorPhase = 'plan';
    agyState.pendingPlanHandoff = null;
    agyState.pendingPlanText = null;
    agyState.pendingPlanWorkspaceDirs = [];
    agyState.pendingPlanSpans = [];
    agyState.pendingPlanAwaitApproval = false;
}

function handleAgyShellPostTool(agyState, workspaceDirs, repoRoot, toolArgs, input, callOpts) {
    const cmd = extractNormalizedShellCmd(toolArgs);
    if (!cmd) return;
    const isGitMut = GIT_MUTATION_RE.test(cmd);
    const shellEdit = !isGitMut ? detectShellSourceEdit(cmd, repoRoot, callOpts.getGraph, { includeRedirects: true }) : null;
    if (shellEdit?.files?.length) {
        const prefix = labelPrefixForRepo(workspaceDirs, repoRoot);
        const keys = shellEdit.files.flatMap((rel) => (prefix ? [rel, `${prefix}${rel}`] : [rel]));
        invalidateShellTouchedRelFiles(agyState, keys);
        for (const rel of shellEdit.files) recordWorkingSetEdit(agyState, rel, null);
        markEditMutationOnState(agyState);
        agyState.editedInPrompt = true;
        appendPendingAdvisory(agyState, buildShellEditDriftNudge(repoRoot, shellEdit.files, cmd, agyState, prefix, callOpts));
        notifyFileEditedAsync(callOpts.onFileEdited, repoRoot);
    } else if (isGitMut) {
        invalidateGitMutationSpans(agyState, cmd, repoRoot);
        notifyFileEditedAsync(callOpts.onFileEdited, repoRoot);
    }
    maybeRecordWorkingSetCheck(agyState, cmd, input);
}

function dispatchAgyPostToolAction(toolName, agyState, workspaceDirs, repoRoot, targetPath, toolArgs, input, callOpts) {
    if (READ_TOOLS_RE.test(toolName)) {
        recordReadPostTool({ agyState, workspaceDirs, repoRoot, targetPath, toolArgs, input, opts: callOpts });
        return;
    }
    if (SHELL_TOOLS_RE.test(toolName)) {
        handleAgyShellPostTool(agyState, workspaceDirs, repoRoot, toolArgs, input, callOpts);
        return;
    }
    if (!EDIT_TOOLS_RE.test(toolName)) return;
    if (hasToolErrorPayload(input)) {
        clearFailedAgyEditSpans(agyState, workspaceDirs, repoRoot, targetPath);
        return;
    }
    agyState.editedInPrompt = true;
    recordEditBlastForAgy(workspaceDirs, repoRoot, targetPath, agyState, callOpts, toolArgs);
}

export function handleAgyPostTool(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    const fallbackEdit = Boolean(opts._fallbackLastEditedFile);
    const { sid, agyState, dir } = loadAgyContext(input, fallbackEdit ? opts : { ...opts, skipTranscriptParse: true });
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    const toolName = String(input?.toolCall?.name ?? input?.tool_name ?? (fallbackEdit ? 'edit_file' : ''));
    const toolArgs = input?.toolCall?.args ?? input?.tool_input ?? input?.args ?? {};
    const targetPath = resolveToolTargetPath(input) || (fallbackEdit ? agyState.lastEditedFile : '');
    if (fallbackEdit) agyState.lastEditedFile = null;
    const repoRoot = pickRepoForTargetPath(targetPath, workspaceDirs, (fallbackEdit && targetPath ? findNearestRepoAncestor(targetPath) : null) ?? dir);
    const callOpts = opts.sessionId ? opts : { ...opts, sessionId: sid };
    if (isEnterPlanToolCall(toolName)) {
        applyAgyEnterPlanMode(agyState, input);
        saveAgyContext(sid, agyState, opts);
        return emitHookPayload('{}\n', opts);
    }
    const staged = stagePlanHandoff({ workspaceDirs, toolName, toolInput: toolArgs, input, targetPath, agyState, opts: { ...callOpts, deferHandoffBuild: true } });
    if (staged) { saveAgyContext(sid, agyState, opts); return emitHookPayload('{}\n', opts); }
    if (!isIsolatedBenchDir(repoRoot, opts.envFlags)) {
        dispatchAgyPostToolAction(toolName, agyState, workspaceDirs, repoRoot, targetPath, toolArgs, input, callOpts);
    }
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload('{}\n', opts);
}

export function handleAgyPostEdit(input, opts = {}) {
    return handleAgyPostTool(input, { ...opts, _fallbackLastEditedFile: true });
}

export function handleAgyStop(input, opts = {}) {
    const allow = `${JSON.stringify({ decision: 'allow' })}\n`;
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload(allow, opts);
    if (!opts.sessionStore && Math.random() < 0.05) {
        try { pruneStaleAgySessions(); } catch { /* best-effort */ }
    }
    const { sid, agyState, dir } = loadAgyContext(input, opts);
    if (agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
    for (const wsDir of activeWorkspaceDirs(input, agyState, dir, opts)) {
        if (!isIsolatedBenchDir(wsDir, opts.envFlags)) {
            if (typeof opts.scheduleRefresh === 'function') {
                if (existsSync(contextDirFor(wsDir)) && readStats(wsDir)?.dirty) opts.scheduleRefresh(wsDir);
            } else {
                handleStop(input, wsDir);
            }
        }
    }
    return emitHookPayload(allow, opts);
}

function emitContextIfAny(hostKind, additionalContext, opts) {
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    if (!additionalContext) return emitHookPayload(spec.emptyPostTool, opts);
    return emitHookPayload(`${JSON.stringify({ hookSpecificOutput: { hookEventName: spec.postToolEvent, additionalContext } })}\n`, opts);
}

function isIndexedSourceFile(repoRoot, rel, opts = {}) {
    if (!rel || /\.(?:md|mdx|txt|rst|adoc|json|ya?ml|toml|lock|ini|cfg|conf|env|csv|svg|png|jpg|gif)$/i.test(rel)) {
        return false;
    }
    try {
        const graph = typeof opts.getGraph === 'function' ? opts.getGraph(repoRoot) : loadGraphCached(contextDirFor(repoRoot));
        const nodes = graph?._nodesByPath?.get(rel);
        return Boolean(Array.isArray(nodes) && nodes.some((n) => n.kind !== 'doc'));
    } catch {
        return false;
    }
}

function handleHostReadPostTool(hostKind, root, targetPath, toolInput, sid, opts, input = null) {
    const targetRepo = nearestPlexerRoot(targetPath || root)?.root ?? root;
    if (isIsolatedBenchDir(targetRepo, opts.envFlags) || !existsSync(contextDirFor(targetRepo))) return emitContextIfAny(hostKind, '', opts);
    const agyState = readEngineSession(sid, opts);
    const rel = recordReadPostTool({ agyState, workspaceDirs: [targetRepo], repoRoot: targetRepo, targetPath, toolArgs: toolInput, input, recordMidLoop: false, hostKind, opts });
    let hint = null;
    if (rel && !agyState.turn0Matched && !agyState.midLoopHintEmitted && isIndexedSourceFile(targetRepo, rel, opts)) {
        hint = buildMidLoopHint(targetRepo, contextDirFor(targetRepo), rel, { ...opts, seenSpans: agyState.seenSpans });
        agyState.midLoopHintEmitted = true;
    }
    saveAgyContext(sid, agyState, opts);
    return emitContextIfAny(hostKind, hint, opts);
}

const GIT_MUTATION_RE = /\bgit\s+(?:checkout|switch|pull|restore|reset|apply|am|cherry-pick|revert|merge|rebase|stash\s+(?:pop|apply))\b/;

function invalidateShellTouchedRelFiles(agyState, relFiles) {
    for (const rel of relFiles) {
        invalidateEditedSpans(agyState.seenSpans, rel, 1);
        clearTurn0SeenKey(agyState, rel);
        if (agyState.seenMtimes) delete agyState.seenMtimes[rel];
    }
}

function invalidateGitMutationSpans(agyState, cmd, root) {
    const toks = tokenizeShellSegment(cmd) ?? [];
    const dashDash = toks.indexOf('--');
    const pathArgs = dashDash >= 0 ? toks.slice(dashDash + 1).filter((t) => t && t !== '.' && !t.startsWith('-')) : [];
    if (pathArgs.length > 0 && /\bgit\s+(?:checkout|restore)\b/.test(cmd)) {
        const relFiles = [];
        for (const rawArg of pathArgs) {
            const absP = isAbsolute(rawArg) ? rawArg : join(root, rawArg);
            const rel = normalizeRelFile(relative(resolve(root), resolve(absP)));
            if (rel && !rel.startsWith('..') && !isAbsolute(rel)) relFiles.push(rel);
        }
        invalidateShellTouchedRelFiles(agyState, relFiles);
    } else {
        agyState.seenSpans = {};
        agyState.seenMtimes = {};
        agyState.turn0SeenKeys = [];
    }
    markEditMutationOnState(agyState);
}

function handleHostShellPostTool(hostKind, root, toolInput, sid, opts, input = null) {
    const cmd = extractNormalizedShellCmd(toolInput);
    if (!cmd) return emitContextIfAny(hostKind, '', opts);
    const isGitMut = GIT_MUTATION_RE.test(cmd);
    const shellEdit = !isGitMut ? detectShellSourceEdit(cmd, root, opts.getGraph, { includeRedirects: true }) : null;
    const innerCmd = unwrapExecCommandForCheck(cmd);
    const isCheckCmd = Boolean(innerCmd && (isTestRunnerCommand(innerCmd) || isLintOrBuildCommand(innerCmd)));
    if (!isGitMut && !shellEdit && !isCheckCmd) return emitContextIfAny(hostKind, '', opts);
    const agyState = readEngineSession(sid, opts);
    if (!agyState.seenSpans || typeof agyState.seenSpans !== 'object') agyState.seenSpans = {};
    let driftMsg = null;
    if (shellEdit?.files?.length) {
        invalidateShellTouchedRelFiles(agyState, shellEdit.files);
        for (const rel of shellEdit.files) recordWorkingSetEdit(agyState, rel, null);
        markEditMutationOnState(agyState);
        agyState.editedInPrompt = true;
        driftMsg = buildShellEditDriftNudge(root, shellEdit.files, cmd, agyState, '', opts);
        notifyFileEditedAsync(opts.onFileEdited, root);
    } else if (isGitMut) {
        invalidateGitMutationSpans(agyState, cmd, root);
        notifyFileEditedAsync(opts.onFileEdited, root);
    }
    if (isCheckCmd) {
        recordWorkingSetCheck(agyState, innerCmd, extractShellExitCode(input));
    }
    saveAgyContext(sid, agyState, opts);
    return emitContextIfAny(hostKind, driftMsg || '', opts);
}

function handleHostEditErrorPostTool(hostKind, root, edited, sid, opts) {
    if (edited && !isIgnoredTouchedPath(edited, root)) {
        const agyState = readEngineSession(sid, opts);
        const absEdited = isAbsolute(edited) ? edited : join(root, edited);
        const rel = normalizeRelFile(relative(resolve(root), resolve(absEdited)));
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
            invalidateEditedSpans(agyState.seenSpans, rel, 1);
            clearTurn0SeenKey(agyState, rel);
        }
        saveAgyContext(sid, agyState, opts);
    }
    return hostKind === 'cursor' ? emitHookPayload('{}\n', opts) : emitContextIfAny(hostKind, '', opts);
}

function handleCursorPostEditTool(root, edited, sid, toolInput, opts) {
    if (edited && !isIgnoredTouchedPath(edited, root)) {
        const agyState = readEngineSession(sid, opts);
        markEditMutationOnState(agyState);
        const absEdited = isAbsolute(edited) ? edited : join(root, edited);
        const rel = normalizeRelFile(relative(resolve(root), resolve(absEdited)));
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
            const chunks = extractEditChunks(toolInput);
            const symName = resolveEditedSymbolName(root, absEdited, rel, chunks, opts);
            recordWorkingSetEdit(agyState, rel, symName);
            invalidateSpansForEditChunks(agyState.seenSpans, rel, absEdited, chunks);
            const driftMsg = buildCrossArtifactDriftNudge(root, rel, agyState, {
                toolArgs: toolInput,
                getGraph: opts.getGraph,
            });
            appendPendingAdvisory(agyState, driftMsg);
            maybeStagePostEditSyntaxGuard(root, absEdited, rel, agyState, opts, toolInput);
        }
        saveAgyContext(sid, agyState, opts);
        recordFileEdit(root, edited, { skipBlast: true });
        notifyFileEditedAsync(opts.onFileEdited, root, absEdited);
    }
    return emitHookPayload('{}\n', opts);
}

function matchesRelPointer(pointer, rel) {
    const pf = String(pointer).split(':')[0].replace(/\\/g, '/');
    return pf === rel || rel.endsWith(`/${pf}`);
}

function isHostEditSuppressedForCodeBlast(hostKind, absRoot, rel, agyState) {
    const agyOrientedInRoot = Array.isArray(agyState.orientedDirs) && agyState.orientedDirs.includes(absRoot);
    if (agyOrientedInRoot && (agyState.injectedPointers ?? []).some((p) => matchesRelPointer(p, rel))) {
        return true;
    }
    if (hostKind !== 'claude') return false;
    const knownLists = [
        ...(Array.isArray(agyState.editTargetFiles) ? agyState.editTargetFiles : []),
        ...(Array.isArray(agyState.planTargetFiles) ? agyState.planTargetFiles : []),
    ];
    return knownLists.some((tf) => tf === rel || rel.endsWith(`/${tf}`));
}

function hasHostEmittedCodeBlast(agyState, absRoot, rel) {
    const hadRepoMap = Boolean(
        agyState.emittedBlastFilesByRepo
        && typeof agyState.emittedBlastFilesByRepo === 'object'
        && Object.keys(agyState.emittedBlastFilesByRepo).length > 0,
    );
    const repoBlast = hadRepoMap && Array.isArray(agyState.emittedBlastFilesByRepo[absRoot])
        ? agyState.emittedBlastFilesByRepo[absRoot]
        : [];
    const legacyList = Array.isArray(agyState.emittedBlastFiles) ? agyState.emittedBlastFiles : [];
    return repoBlast.includes(rel) || (!hadRepoMap && legacyList.includes(rel));
}

function persistHostCodeBlastEmission(hostKind, root, absRoot, rel, agyState, sid) {
    agyState.emittedBlastFilesByRepo = agyState.emittedBlastFilesByRepo && typeof agyState.emittedBlastFilesByRepo === 'object'
        ? agyState.emittedBlastFilesByRepo
        : {};
    const repoBlast = Array.isArray(agyState.emittedBlastFilesByRepo[absRoot]) ? agyState.emittedBlastFilesByRepo[absRoot] : [];
    if (!repoBlast.includes(rel)) repoBlast.push(rel);
    agyState.emittedBlastFilesByRepo[absRoot] = repoBlast;
    agyState.emittedBlastFiles = Array.isArray(agyState.emittedBlastFiles) ? agyState.emittedBlastFiles : [];
    if (!agyState.emittedBlastFiles.includes(rel)) agyState.emittedBlastFiles.push(rel);
    if (hostKind !== 'claude' || !sid) return;
    try {
        const legacy = readSession(root, sid);
        legacy.emittedBlastFiles = Array.isArray(legacy.emittedBlastFiles) ? legacy.emittedBlastFiles : [];
        if (!legacy.emittedBlastFiles.includes(rel)) {
            legacy.emittedBlastFiles.push(rel);
            writeSession(root, sid, legacy);
        }
    } catch { /* best-effort legacy sync */ }
}

function recordAndEmitHostEditBlast(hostKind, root, absEdited, rel, agyState, sid, toolInput, opts) {
    const absRoot = resolve(root);
    if (isHostEditSuppressedForCodeBlast(hostKind, absRoot, rel, agyState)) return null;
    if (!editTouchesSignatureOrExport(root, absEdited, rel, toolInput, opts)) return null;
    if (hasHostEmittedCodeBlast(agyState, absRoot, rel)) return null;
    const graph = typeof opts.getGraph === 'function' ? opts.getGraph(root) : loadGraphCached(contextDirFor(root));
    const blastCap = hostKind === 'claude' ? 4 : 8;
    const blastMaxBytes = hostKind === 'claude' ? 350 : 600;
    const gatedBr = graph ? formatBlastRadius(graph, absEdited, blastCap, root, {
        maxBytes: blastMaxBytes,
        isPathSeen: (callerRel) => hasSeenFileInState(agyState.seenSpans, normalizeRelFile(callerRel), ''),
    }) : null;
    if (gatedBr) persistHostCodeBlastEmission(hostKind, root, absRoot, rel, agyState, sid);
    return gatedBr;
}

export function handleHostPostTool(hostKind, input, opts = {}) {
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (isIsolatedBenchDir(root, opts.envFlags)) return emitHookPayload(spec.emptyPostTool, opts);
    const toolName = String(input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? spec.defaultPostToolName);
    const toolInput = input?.tool_input ?? input?.toolCall?.args ?? input?.args ?? {};
    const targetPath = unquoteArg(toolInput?.file_path ?? toolInput?.path ?? toolInput?.Path ?? input?.file_path ?? '');
    const sid = resolveHostSessionId(input, opts.envFlags);
    if (/^(?:Read|read_file|view_file)$/i.test(toolName)) return handleHostReadPostTool(hostKind, root, targetPath, toolInput, sid, opts, input);
    if (/^(?:Bash|run_shell_command|shell)$/i.test(toolName)) return handleHostShellPostTool(hostKind, root, toolInput, sid, opts, input);
    if (/^(?:ExitPlanMode|exit_plan_mode)$/i.test(toolName)) {
        const agyState = readEngineSession(sid, opts);
        const handoff = stagePlanHandoff({ workspaceDirs: [root], toolName, toolInput, input, targetPath, agyState, opts });
        if (handoff?.text) { agyState.pendingPlanHandoff = null; agyState.pendingPlanSpans = []; }
        saveAgyContext(sid, agyState, opts);
        return emitContextIfAny(hostKind, handoff?.text ?? '', opts);
    }
    const edited = editedFilePath(input, root) || targetPath;
    if (hasToolErrorPayload(input)) return handleHostEditErrorPostTool(hostKind, root, edited, sid, opts);
    if (hostKind === 'cursor') return handleCursorPostEditTool(root, edited, sid, toolInput, opts);
    if (!edited || isIgnoredTouchedPath(edited, root)) return emitContextIfAny(hostKind, '', opts);

    const agyState = readEngineSession(sid, opts);
    markEditMutationOnState(agyState);
    const absEdited = isAbsolute(edited) ? edited : join(root, edited);
    const rel = normalizeRelFile(relative(resolve(root), resolve(absEdited)));
    let syntaxMsg = null;
    let driftMsg = null;
    const validRel = Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
    if (validRel) {
        const chunks = extractEditChunks(toolInput);
        const symName = resolveEditedSymbolName(root, absEdited, rel, chunks, opts);
        recordWorkingSetEdit(agyState, rel, symName);
        invalidateSpansForEditChunks(agyState.seenSpans, rel, absEdited, chunks);
        clearTurn0SeenKey(agyState, rel);
        driftMsg = buildCrossArtifactDriftNudge(root, rel, agyState, {
            toolArgs: toolInput,
            getGraph: opts.getGraph,
        });
        syntaxMsg = checkPostEditSyntaxGuard(root, absEdited, rel, opts, toolInput);
    }
    const touched = recordFileEdit(root, edited, { skipBlast: true });
    const gatedBr = touched && validRel
        ? recordAndEmitHostEditBlast(hostKind, root, absEdited, rel, agyState, sid, toolInput, opts)
        : null;
    notifyFileEditedAsync(opts.onFileEdited, root, absEdited);
    saveAgyContext(sid, agyState, opts);
    const combinedCtx = [gatedBr, driftMsg, syntaxMsg].filter(Boolean).join('\n');
    return emitContextIfAny(hostKind, combinedCtx, opts);
}

export function handleHostStopHook(input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (!isIsolatedBenchDir(root, opts.envFlags)) handleStop(input, root);
    return emitHookPayload('', opts);
}
