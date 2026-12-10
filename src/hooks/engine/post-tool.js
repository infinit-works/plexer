/**
 * Consolidated PostToolUse & Post-Edit Guard Engine (`src/hooks/engine/post-tool.js`).
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { loadGraphCached } from '../../context/graph-store.js';
import { nearestPlexerRoot } from '../../graph/root.js';
import { linkTestsForGraph } from '../../context/test-links.js';
import { flushWiringJsonIfDirty, isSqliteWiringDirty, openSqliteStore, sqliteHasGraph } from '../../storage/sqlite-store.js';
import { pickRepoForTargetPath } from '../agy/multi-workspace.js';
import { buildPlanExecutionHandoff, resolvePlanTargetFiles } from '../agy/plan-handoff.js';
import { detectShellSourceEdit, tokenizeShellSegment } from '../agy/shell-rewrite.js';
import { checkSwarmEditCollision } from '../agy/swarm-sync.js';
import { recordWorkingSetCheck, recordWorkingSetEdit } from '../agy/working-set.js';
import { loadMiddlewareConfig } from '../../config/middleware.js';
import { isLintOrBuildCommand } from '../../exec/filters/lint.js';
import { isTestRunnerCommand } from '../../exec/filters/tests.js';
import { buildConfidenceTiers } from '../../util/confidence.js';
import { isFileLikeNode, isWithinRoot, tryCloseSync, tryStatSync } from '../../util/fs.js';
import { contextDirFor, isLexicallyWithin, isTestPath } from '../../util/paths.js';
import { AGY_READ_MAX_BYTES, AGY_READ_MAX_LINES, computeBoundedLinesEndLine, invalidateEditedSpans, isOutsideRelativePath, mergeSpan, normalizeRelFile, spanRange } from '../../util/spans.js';
import { acquireLock, patchStats, readSession, readStats, releaseLock, updateLockPid, writeSession } from '../../util/state.js';
import { claudeScriptPath } from '../../util/claude-paths.js';
import { isExtraHighEffortInput, isGeminiModelProfile, isHighOrExtraHighEffortInput, isOrchestratorInput } from '../prompt/budget.js';
import { isIgnoredTouchedPath } from '../agy-transcript.js';
import {
    HOST_KINDS, activeWorkspaceDirs, buildMidLoopHint, emitHookPayload, findNearestRepoAncestor,
    isEarlyIsolatedBenchCall, isIsolatedBenchDir, labelPrefixForRepo, loadAgyContext,
    pruneStaleAgySessions, readEngineSession, resolveHostProjectDir, resolveHostSessionId,
    resolveToolTargetPath, saveAgyContext, unquoteArg,
} from '../agy-context.js';
import { isMidLoopExhausted } from '../session.js';
import { formatBlastRadius, formatOrientation, formatPostEditImpactAdvisory } from '../format.js';
import { detectBreakingContracts, formatContractBreaks } from '../../blast/contract-oracle.js';
import { runPostEditAstGuard, warmAstSlopModule } from './ast-guard.js';
import { collectCoupledArtifacts, formatDriftNudge, isIgnoredTestDriftLink } from './drift-links.js';
import {
    collectPostEditLspAdvisory,
    drainPendingLspDiagnostics,
    hasWarmPendingLspForFile,
    waitForWarmPendingLspAdvisory,
} from './lsp-delta.js';

export { drainPendingLspDiagnostics };

const READ_TOOLS_RE = /^(?:read_file|view_file|Read)$/i;
const EDIT_TOOLS_RE = /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|Edit|Write|MultiEdit|apply_patch|replace)$/i;
const SHELL_TOOLS_RE = /^(?:run_command|Bash|run_shell_command|shell)$/i;
const HASH_COMMENT_EXTS = new Set('.py .pyi .pyw .sh .bash .zsh .fish .rb .yml .yaml .toml .pl .r .jl .tf .hcl .ps1 .mk .cfg .conf'.split(' '));
const DASH_COMMENT_EXTS = new Set('.lua .luau .sql .hs .elm .ada .vhdl'.split(' '));
const SEMI_COMMENT_EXTS = new Set('.lisp .lsp .cl .clj .cljs .cljc .edn .scm .rkt .ini .asm .s'.split(' '));
const GIT_MUTATION_RE = /\bgit\s+(?:checkout|switch|pull|restore|reset|apply|am|cherry-pick|revert|merge|rebase|stash\s+(?:pop|apply))\b/;
const RAW_CODE_GREP_HEAD_RE = /^\s*(?:(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:env\s+(?:-C\s+\S+\s+)*)?)?(?:rg|e?grep|fgrep|git\s+grep)\b/;
const NON_CODE_GREP_HINT_RE = /(?:\.(?:log|md|mdx|txt|json|jsonc|toml|ya?ml|ini|cfg|conf|env|csv|lock|sh|bash|zsh|svg|html?|css|xml)\b|\/tmp\/|\/var\/|\/\.var\/|\/proc\/|(?:^|[\s"'/])(?:build|dist|\.gemini)\/|transcript\.jsonl)/i;
const NON_SOURCE_EXT_RE = /\.(?:md|mdx|txt|rst|adoc|json|ya?ml|toml|lock|ini|cfg|conf|env|csv|svg|png|jpg|gif)$/i;

let blastImpactFn = null;
let blastImpactAttempted = false;

async function warmPostEditContracts() {
    const [, blastFn] = await Promise.all([
        warmAstSlopModule(),
        (async () => {
            if (blastImpactAttempted) return blastImpactFn;
            blastImpactAttempted = true;
            try {
                const mod = await import('../../blast/blast.js');
                if (typeof mod?.computeSymbolPostEditImpact === 'function') blastImpactFn = mod.computeSymbolPostEditImpact;
            } catch { /* fallback */ }
            return blastImpactFn;
        })(),
    ]);
    return { blastImpactFn: blastFn };
}

export function setPostEditImpactProviderForTest(fn) {
    blastImpactFn = typeof fn === 'function' ? fn : null;
    blastImpactAttempted = true;
}

function resolveRepoRel(repoRoot, targetPath) {
    if (!repoRoot || !targetPath) return null;
    const absPath = resolve(isAbsolute(targetPath) ? targetPath : join(repoRoot, targetPath));
    const rel = normalizeRelFile(relative(resolve(repoRoot), absPath));
    return !isOutsideRelativePath(rel) ? { absPath, rel } : null;
}

const loadGraphForRepo = (repoRoot, opts) => (typeof opts?.getGraph === 'function' ? opts.getGraph(repoRoot) : loadGraphCached(contextDirFor(repoRoot)));
const readDiskLinesSafe = (p) => { try { return p && existsSync(p) ? readFileSync(p, 'utf8').split(/\r?\n/) : null; } catch { return null; } };
const getFileNodes = (g, rel) => g?._nodesByPath?.get(rel) ?? (g?.nodes ?? []).filter((n) => n.path === rel);

export const underPlexer = (dir, file) => {
    const absDir = resolve(dir), absFile = resolve(absDir, file);
    return isLexicallyWithin(contextDirFor(absDir), absFile) || isLexicallyWithin(join(absDir, 'plexer'), absFile);
};

export function editedFilePaths(input, dir) {
    const out = [];
    const seen = new Set();
    const pushPath = (raw) => {
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        if (!trimmed) return;
        const abs = isAbsolute(trimmed) ? trimmed : join(dir, trimmed);
        if (!seen.has(abs)) { seen.add(abs); out.push(abs); }
    };
    const direct = input?.tool_input?.file_path ?? input?.file_path;
    if (typeof direct === 'string' && direct.trim()) pushPath(direct);
    const patchText = String(
        input?.tool_input?.command
        ?? input?.tool_input?.patch
        ?? input?.tool_input?.input
        ?? input?.toolCall?.args?.patch
        ?? input?.toolCall?.args?.input
        ?? '',
    );
    if (patchText) {
        for (const m of patchText.matchAll(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+?)\s*$/gm)) {
            pushPath(m[1]);
        }
    }
    return out;
}

export function editedFilePath(input, dir) {
    const direct = input?.tool_input?.file_path ?? input?.file_path;
    if (typeof direct === 'string' && direct.trim()) return direct;
    const all = editedFilePaths(input, dir);
    return all[0] ?? null;
}

export function recordFileEdit(dir, file, opts = {}) {
    const absDir = resolve(dir), absFile = file ? resolve(absDir, file) : '';
    if (!file || underPlexer(dir, file) || !(isLexicallyWithin(absDir, absFile, { allowEqual: false }) || isWithinRoot(dirname(absFile), absDir))) return null;
    patchStats(dir, { dirty: true, staleCount: Math.max(1, (readStats(dir)?.staleCount ?? 0) + 1), lastFile: basename(file) });
    if (opts?.skipBlast) return true;
    const w = loadGraphCached(contextDirFor(dir));
    return w ? formatBlastRadius(w, file, 8, dir) : null;
}

export const readOrientation = (dir, budgetBytes = 1200) => {
    const ctxDir = contextDirFor(dir);
    return existsSync(join(ctxDir, 'INDEX.md')) || sqliteHasGraph(ctxDir) ? formatOrientation('', budgetBytes) : null;
};

export function triggerBackgroundSync(dir) {
    if (!existsSync(dir) || !existsSync(contextDirFor(dir)) || !acquireLock(dir)) return false;
    patchStats(dir, { syncing: true });
    try {
        const child = spawn(process.execPath, [claudeScriptPath('sync-run.js'), dir], { detached: true, stdio: 'ignore' });
        if (child.pid) updateLockPid(dir, child.pid);
        child.unref();
        return true;
    } catch { patchStats(dir, { syncing: false }); releaseLock(dir); return false; }
}

export function handleStop(_input, dir) {
    const ctxDir = contextDirFor(dir);
    if (!existsSync(dir) || !existsSync(ctxDir)) return;
    if (readStats(dir)?.dirty) { triggerBackgroundSync(dir); return; }
    if (isSqliteWiringDirty(ctxDir)) { try { flushWiringJsonIfDirty(ctxDir); } catch { /* ignore */ } }
}

export function handlePostEdit(input, dir, opts = {}) {
    const editedFile = editedFilePath(input, dir), br = recordFileEdit(dir, editedFile);
    if (!br) return '';
    const id = input?.session_id || 'default', s = readSession(dir, id);
    const absEdited = editedFile ? (isAbsolute(editedFile) ? editedFile : join(dir, editedFile)) : '';
    const relEdited = absEdited ? (relative(resolve(dir), resolve(absEdited)).replace(/\\/g, '/') || basename(absEdited)) : '';
    s.emittedBlastFiles = Array.isArray(s.emittedBlastFiles) ? s.emittedBlastFiles : [];
    if (relEdited && s.emittedBlastFiles.includes(relEdited)) return '';
    if (relEdited) { s.emittedBlastFiles.push(relEdited); writeSession(dir, id, s); }
    const payload = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: br } });
    if (!opts.captureStdout) process.stdout.write(payload);
    return payload;
}

function computeEffectiveReadEndLine(absTarget, startLine, maxReqEnd = Infinity) {
    const reqCap = Number.isFinite(maxReqEnd) && maxReqEnd >= startLine ? Math.min(maxReqEnd, startLine + AGY_READ_MAX_LINES - 1) : startLine + AGY_READ_MAX_LINES - 1;
    let fd = null;
    try {
        const st = absTarget && existsSync(absTarget) ? statSync(absTarget) : null;
        if (!st?.isFile() || !st.size) return reqCap;
        fd = openSync(absTarget, 'r');
        let byteStart = 0;
        if (startLine > 1) {
            const scanBuf = Buffer.allocUnsafe(65536), limit = Math.min(st.size, 8 * 1024 * 1024);
            let pos = 0, line = 1;
            byteStart = null;
            while (pos < limit && byteStart === null) {
                const n = readSync(fd, scanBuf, 0, Math.min(65536, limit - pos), pos);
                if (n <= 0) break;
                for (let i = 0; i < n; i++) if (scanBuf[i] === 10 && ++line >= startLine) { byteStart = pos + i + 1; break; }
                pos += n;
            }
            if (byteStart === null || byteStart >= st.size) return startLine;
        }
        const toRead = Math.min(AGY_READ_MAX_BYTES + 4096, st.size - byteStart), buf = Buffer.allocUnsafe(toRead);
        let total = 0;
        while (total < toRead) {
            const n = readSync(fd, buf, total, toRead - total, byteStart + total);
            if (n <= 0) break;
            total += n;
        }
        if (!total) return startLine;
        const lines = buf.subarray(0, total).toString('utf8').split(/\r\n|\n/);
        if (lines.length > 1 && lines[lines.length - 1] === '' && byteStart + total >= st.size) lines.pop();
        return computeBoundedLinesEndLine(lines, startLine, reqCap, true);
    } catch { return reqCap; }
    finally { if (fd !== null) tryCloseSync(fd); }
}

function extractToolOutputText(input) {
    const r = input?.toolCall?.output ?? input?.tool_response ?? input?.toolOutput ?? input?.output ?? '';
    return typeof r === 'string' ? r : (typeof r?.text === 'string' ? r.text : (typeof r?.content === 'string' ? r.content : (typeof r?.stdout === 'string' ? r.stdout : '')));
}

const isEnterPlanToolCall = (t) => t === 'enter_plan_mode' || t === 'EnterPlanMode';

export function isPlanToolCall(toolName, toolInput, input, targetPath = '') {
    if (toolName === 'exit_plan_mode' || toolName === 'ExitPlanMode') return true;
    if (!/^(?:write_file|edit_file|write_to_file|replace_file_content)$/i.test(toolName) || !targetPath || basename(targetPath).toLowerCase() !== 'implementation_plan.md') return false;
    if (toolInput?.ArtifactMetadata?.RequestFeedback === false) return false;
    if (toolInput?.ArtifactMetadata?.RequestFeedback === true) return true;
    const artDir = input?.artifactDirectoryPath ?? '';
    if (!artDir || !targetPath.toLowerCase().endsWith('.md')) return false;
    const rel = relative(resolve(artDir), resolve(targetPath));
    return !isOutsideRelativePath(rel);
}

function readBoundedPlan(p) {
    if (!p || !existsSync(p)) return '';
    try {
        const raw = readFileSync(p, 'utf8');
        return raw.length <= 65536 ? raw : '';
    } catch {
        return '';
    }
}

function stagePlanHandoff({ workspaceDirs, toolName, toolInput, input, targetPath, agyState, opts = {} }) {
    if (!isPlanToolCall(toolName, toolInput, input, targetPath)) return null;
    const isExit = toolName === 'exit_plan_mode' || toolName === 'ExitPlanMode';
    let planText;
    if (isExit) {
        const direct = toolInput?.plan ?? toolInput?.Plan ?? toolInput?.planContent ?? toolInput?.Instructions ?? toolInput?.ImplementationPlan ?? toolInput?.summary ?? toolInput?.Summary ?? input?.toolCall?.output ?? input?.tool_response ?? '';
        planText = typeof direct === 'string' && direct.trim() ? direct : (typeof input?.artifactDirectoryPath === 'string' ? readBoundedPlan(join(input.artifactDirectoryPath.trim(), 'implementation_plan.md')).trim() : '');
    } else {
        const inline = toolInput?.CodeContent ?? toolInput?.Content ?? toolInput?.content ?? toolInput?.ReplacementContent ?? toolInput?.new_string ?? '';
        const disk = readBoundedPlan(targetPath);
        planText = disk && disk.length >= String(inline).length ? disk : String(inline || disk);
    }
    if (!planText) return null;
    if (isExit) {
        const m = String(input?.modelName ?? input?.model ?? '').trim();
        Object.assign(agyState, {
            isOrchestratorModel: true, orchestratorPhase: 'execute', isEditPrompt: true, editedInPrompt: false,
            preEditInvocations: 0, preEditToolTurns: 0, lastPreEditToolAtMs: 0, exploreGuardStage: 0,
            exploreGuardEmitted: false, pendingPlanAwaitApproval: false, pendingBlastRadius: null, ...(m ? { plannerModel: m } : {}),
        });
    }
    const planTargetFiles = resolvePlanTargetFiles(workspaceDirs, planText, opts);
    const planHash = createHash('sha256').update(`${String(planText).trim()}\n---\n${[...planTargetFiles].sort().join(',')}`).digest('hex').slice(0, 16);
    if (agyState.pendingPlanHash === planHash || agyState.lastEmittedPlanHash === planHash) {
        if (isExit) agyState.pendingPlanAwaitApproval = false;
        return { text: agyState.pendingPlanHandoff ?? null, spans: agyState.pendingPlanSpans ?? [], targetFiles: planTargetFiles, skippedDuplicate: true };
    }
    if (isExit && opts?.deferHandoffBuild) {
        Object.assign(agyState, { pendingPlanHandoff: null, pendingPlanSpans: [], pendingPlanText: planText, pendingPlanHash: planHash, pendingPlanWorkspaceDirs: [...workspaceDirs], pendingPlanAwaitApproval: false, lastPlanText: planText });
        if (planTargetFiles.length) agyState.planTargetFiles = [...new Set([...(agyState.planTargetFiles ?? []), ...planTargetFiles])];
        return { text: null, spans: [], targetFiles: planTargetFiles, deferred: true };
    }
    const highProfile = isHighOrExtraHighEffortInput(input) || isHighOrExtraHighEffortInput({ modelName: agyState?.plannerModel })
        || (isOrchestratorInput(input, agyState) && !/(?:^|[-_\s(])(?:low|medium)(?:$|[)\s_-])/i.test(String(input?.modelName ?? agyState?.plannerModel ?? '')));
    const handoff = buildPlanExecutionHandoff(workspaceDirs, planText, agyState, {
        getGraph: opts?.getGraph, geminiProfile: isGeminiModelProfile(input, 'agy'),
        xhighProfile: isExtraHighEffortInput(input), highProfile, includeExecuteDirective: isExit,
    });
    if (!handoff?.text) return null;
    Object.assign(agyState, { pendingPlanHandoff: handoff.text, pendingPlanSpans: handoff.spans ?? [], pendingPlanHash: planHash, pendingPlanText: null, pendingPlanWorkspaceDirs: [], pendingPlanAwaitApproval: !isExit, lastPlanText: planText });
    if (handoff.targetFiles?.length) agyState.planTargetFiles = [...new Set([...(agyState.planTargetFiles ?? []), ...handoff.targetFiles])];
    return handoff;
}

export function recordReadPostTool({ agyState, workspaceDirs, repoRoot, targetPath, toolArgs, input = null, recordMidLoop = true, hostKind = null, opts = {} }) {
    if (!repoRoot || !targetPath || isIgnoredTouchedPath(targetPath, repoRoot) || !existsSync(contextDirFor(repoRoot))) return null;
    const loc = resolveRepoRel(repoRoot, targetPath);
    if (!loc) return null;
    const outText = extractToolOutputText(input);
    const rm = outText && (/\bShowing lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(outText) || /\bPartial read\s*\(\s*lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(outText));
    const outputRange = rm && Number(rm[1]) >= 1 && Number(rm[2]) >= Number(rm[1]) ? { start: Number(rm[1]), end: Number(rm[2]) } : null;
    if ((toolArgs?.ByteOffset ?? '') !== '' && !outputRange) return null;
    let parsedStart = Number(toolArgs?.StartLine ?? toolArgs?.start_line ?? 1);
    if ((toolArgs?.StartLine ?? toolArgs?.start_line ?? '') === '' && (toolArgs?.offset ?? '') !== '') {
        const off = Number(toolArgs.offset);
        parsedStart = (hostKind === 'gemini' || off === 0) && Number.isFinite(off) && off >= 0 ? Math.floor(off) + 1 : off;
    }
    const startLine = outputRange ? outputRange.start : Math.max(1, Number(parsedStart) || 1);
    const limit = Number(toolArgs?.limit ?? 0);
    const explicitEnd = Number(toolArgs?.EndLine ?? toolArgs?.end_line ?? (limit > 0 ? startLine + limit - 1 : 0));
    let endLine = computeEffectiveReadEndLine(loc.absPath, startLine, Number.isFinite(explicitEnd) && explicitEnd >= startLine ? explicitEnd : Infinity);
    if (outputRange) endLine = Math.min(endLine, outputRange.end);
    if (endLine < startLine) return null;

    const key = `${labelPrefixForRepo(workspaceDirs, repoRoot)}${loc.rel}`;
    agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
    mergeSpan(agyState.seenSpans, key, startLine, endLine);
    const st = tryStatSync(loc.absPath);
    if (st?.isFile()) {
        agyState.seenMtimes = agyState.seenMtimes && typeof agyState.seenMtimes === 'object' ? agyState.seenMtimes : {};
        agyState.seenMtimes[key] = st.mtimeMs;
    }
    agyState.lastTouchedPath = loc.absPath;
    agyState.lastReadRelFile = loc.rel;
    const inTurn0 = agyState.turn0SeenKeys?.some((k) => {
        const nk = normalizeRelFile(String(k ?? '').split(':')[0]);
        return Boolean(nk && (nk === loc.rel || nk === key || nk.endsWith(`/${loc.rel}`)));
    });
    const cfg = loadMiddlewareConfig(repoRoot);
    if (recordMidLoop && cfg.midLoop && !isMidLoopExhausted(agyState) && !agyState.pendingMidLoopFile && !inTurn0 && !agyState.midLoopEmittedFiles?.includes(loc.rel) && isIndexedSourceFile(repoRoot, loc.rel, opts)) {
        agyState.pendingMidLoopFile = loc.rel;
    }
    return loc.rel;
}

function extractEditChunks(toolArgs) {
    if (!toolArgs || typeof toolArgs !== 'object') return [];
    const chunks = [];
    const push = (o, n, sl = 0) => { if (typeof o === 'string' || typeof n === 'string') chunks.push({ oldText: String(o ?? ''), newText: String(n ?? ''), startLine: Number(sl) || 0 }); };
    for (const e of toolArgs.Edits ?? []) push(e?.Target ?? e?.TargetContent, e?.Replacement ?? e?.ReplacementContent, e?.StartLine);
    for (const c of toolArgs.ReplacementChunks ?? []) push(c?.TargetContent, c?.ReplacementContent, c?.StartLine);
    for (const e of toolArgs.edits ?? []) push(e?.old_string ?? e?.old_str, e?.new_string ?? e?.new_str, e?.start_line);
    if (!chunks.length) {
        const o = toolArgs.Target ?? toolArgs.TargetContent ?? toolArgs.old_string ?? toolArgs.old_str;
        const n = toolArgs.Replacement ?? toolArgs.ReplacementContent ?? toolArgs.new_string ?? toolArgs.new_str;
        if (o !== undefined || n !== undefined) push(o, n, toolArgs.StartLine ?? toolArgs.start_line ?? 0);
    }
    if (!chunks.length && typeof toolArgs.patch === 'string') {
        const oldL = [], newL = [];
        let sl = 0;
        for (const line of toolArgs.patch.split('\n')) {
            const hm = /^@@\s+-(\d+)/.exec(line);
            if (hm && !sl) { sl = Number(hm[1]); continue; }
            if (line.startsWith('---') || line.startsWith('+++')) continue;
            if (line.startsWith('-')) oldL.push(line.slice(1));
            else if (line.startsWith('+')) newL.push(line.slice(1));
        }
        if (oldL.length || newL.length) chunks.push({ oldText: oldL.join('\n'), newText: newL.join('\n'), startLine: sl });
    }
    return chunks;
}

function diffChunkLines(oldText, newText) {
    const oldLines = oldText.split(/\r?\n/), newLines = newText.split(/\r?\n/);
    let prefixLen = 0, oldEnd = oldLines.length, newEnd = newLines.length;
    while (prefixLen < oldLines.length && prefixLen < newLines.length && oldLines[prefixLen] === newLines[prefixLen]) prefixLen++;
    while (oldEnd > prefixLen && newEnd > prefixLen && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd--; }
    return { oldLines, newLines, prefixLen, suffixLen: oldLines.length - oldEnd, changedOld: oldLines.slice(prefixLen, oldEnd), changedNew: newLines.slice(prefixLen, newEnd) };
}

function findChunkStartLineOnDisk(diskLines, needleLines) {
    if (!diskLines?.length || !needleLines?.length) return 0;
    let hit = 0;
    for (let i = 0; i <= diskLines.length - needleLines.length; i++) {
        if (diskLines[i] !== needleLines[0]) continue;
        let ok = true;
        for (let j = 1; j < needleLines.length; j++) if (diskLines[i + j] !== needleLines[j]) { ok = false; break; }
        if (!ok) continue;
        if (hit) return 0;
        hit = i + 1;
    }
    return hit;
}

export function isPureCommentOrWhitespaceEdit(chunks, editedFile = '') {
    if (!chunks?.length) return false;
    const ext = editedFile ? extname(String(editedFile)).toLowerCase() : '', base = editedFile ? basename(String(editedFile)).toLowerCase() : '';
    const isComment = (line) => {
        const t = String(line ?? '').trim();
        if (!t || t.startsWith('//')) return true;
        if (t.startsWith('#')) return HASH_COMMENT_EXTS.has(ext) || base === 'makefile' || base === 'dockerfile' || base.startsWith('dockerfile.');
        if (t.startsWith('--')) return DASH_COMMENT_EXTS.has(ext);
        if (t.startsWith(';')) return SEMI_COMMENT_EXTS.has(ext);
        return t.startsWith('/*') && /^(?:\/\*[\s\S]*?\*\/\s*)+$/.test(t) && !t.replace(/\/\*[\s\S]*?\*\//g, '').trim();
    };
    let saw = false;
    for (const c of chunks) {
        const { changedOld, changedNew } = diffChunkLines(c.oldText, c.newText);
        if (!changedOld.length && !changedNew.length) continue;
        saw = true;
        if ([...changedOld, ...changedNew].some((l) => !isComment(l))) return false;
    }
    return saw;
}

function computeTouchedLinesFromChunks(editedFile, chunks, diskLinesOverride = null) {
    if (!chunks?.length) return [];
    const diskLines = diskLinesOverride ?? readDiskLinesSafe(editedFile), touched = new Set();
    for (const c of chunks) {
        const { oldLines, newLines, prefixLen, changedOld, changedNew } = diffChunkLines(c.oldText, c.newText);
        if (!changedOld.length && !changedNew.length) continue;
        let start = c.startLine > 0 ? c.startLine : 0;
        if (!start && diskLines) {
            const findOffset = (lines) => {
                const h = lines.length ? findChunkStartLineOnDisk(diskLines, lines) : 0;
                return h ? Math.max(1, h - prefixLen) : 0;
            };
            start = (c.newText && findChunkStartLineOnDisk(diskLines, newLines))
                || findOffset(changedNew)
                || (c.oldText && findChunkStartLineOnDisk(diskLines, oldLines))
                || findOffset(changedOld);
        }
        if (start > 0) for (let ln = start + prefixLen, end = start + prefixLen + Math.max(changedNew.length, 1); ln < end; ln++) touched.add(ln);
    }
    return [...touched].sort((a, b) => a - b);
}

function invalidateSpansForEditChunks(seenSpans, key, editedFile, chunks) {
    if (!seenSpans || !key) return;
    if (!chunks?.length) { invalidateEditedSpans(seenSpans, key, 1); return; }
    let minChg = Infinity, maxChg = 0, hasDelta = false;
    const diskLines = readDiskLinesSafe(editedFile);
    for (const c of chunks) {
        const { oldLines, newLines, prefixLen, suffixLen } = diffChunkLines(c.oldText, c.newText);
        if (oldLines.length !== newLines.length) hasDelta = true;
        const start = c.startLine > 0 ? c.startLine : (diskLines && c.newText ? findChunkStartLineOnDisk(diskLines, newLines) : 0);
        if (start <= 0) { invalidateEditedSpans(seenSpans, key, 1); return; }
        minChg = Math.min(minChg, start + prefixLen);
        maxChg = Math.max(maxChg, Math.max(start + prefixLen, start + newLines.length - 1 - suffixLen));
    }
    if (!Number.isFinite(minChg) || minChg <= 1 || hasDelta) {
        invalidateEditedSpans(seenSpans, key, Number.isFinite(minChg) && minChg > 1 ? minChg : 1);
        return;
    }
    const existing = seenSpans[key];
    if (!existing?.length) return;
    const kept = [];
    for (const [s, e] of existing) {
        if (e < minChg || s > maxChg) kept.push([s, e]);
        else { if (s < minChg) kept.push([s, minChg - 1]); if (e > maxChg) kept.push([maxChg + 1, e]); }
    }
    if (kept.length) seenSpans[key] = kept; else delete seenSpans[key];
}

function markEditMutationOnState(agyState) {
    if (agyState && typeof agyState === 'object') {
        Object.assign(agyState, { editedInPrompt: true, editSeq: (Number(agyState.editSeq) || 0) + 1, seenSearchKeys: [], lastBlockedSearchKey: null, blockedSearchKeys: [] });
    }
}

function clearTurn0SeenKey(agyState, ...paths) {
    const targets = agyState?.turn0SeenKeys?.length ? paths.filter(Boolean).map(normalizeRelFile) : [];
    if (!targets.length) return;
    agyState.turn0SeenKeys = agyState.turn0SeenKeys.filter((k) => {
        const nk = normalizeRelFile(k);
        return !targets.some((t) => nk === t || nk.endsWith(`/${t}`) || t.endsWith(`/${nk}`));
    });
}

function resolveEditedSymbolsFromGraph(graph, rel, touchedLines) {
    const nodes = graph && rel && touchedLines?.length ? getFileNodes(graph, rel).filter((n) => !isFileLikeNode(n) && n.name) : [];
    if (!nodes.length) return [];
    const matched = [], seen = new Set();
    for (const ln of touchedLines) {
        let best = null, bestLen = Infinity;
        for (const n of nodes) { const r = spanRange(n.span); if (r && ln >= r.start && ln <= r.end && r.end - r.start < bestLen) { bestLen = r.end - r.start; best = n; } }
        if (best && !seen.has(best.id)) { seen.add(best.id); matched.push(best); }
    }
    return matched;
}

function reconstructBeforeTextFromChunks(afterSrc, chunks) {
    if (!chunks?.length) return { noOp: false, beforeText: null };
    const eff = chunks.filter((c) => c && c.oldText !== c.newText);
    if (!eff.length) return { noOp: true, beforeText: afterSrc };
    let text = afterSrc;
    for (let i = eff.length - 1; i >= 0; i--) {
        const c = eff[i];
        if (!c.newText) return { noOp: false, beforeText: null };
        let idx = !(c.startLine > 0) ? text.indexOf(c.newText) : -1;
        if (c.startLine > 0) {
            let approx = 0, bestDist = Infinity;
            for (let ln = 1; ln < c.startLine && approx < text.length; ln++) { const nl = text.indexOf('\n', approx); if (nl < 0) break; approx = nl + 1; }
            for (let pos = text.indexOf(c.newText, 0); pos >= 0; pos = text.indexOf(c.newText, pos + 1)) if (Math.abs(pos - approx) < bestDist) { bestDist = Math.abs(pos - approx); idx = pos; }
        }
        if (idx < 0) return { noOp: false, beforeText: null };
        text = `${text.slice(0, idx)}${c.oldText}${text.slice(idx + c.newText.length)}`;
    }
    return { noOp: false, beforeText: text };
}

function reconstructBeforeTextForContracts(afterSrc, chunks, recon) {
    if (recon?.beforeText !== null && recon?.beforeText !== undefined) return recon.beforeText;
    if (recon?.noOp || !chunks?.length) return null;
    const eff = chunks.filter((c) => c && c.oldText !== c.newText);
    if (!eff.length || !eff.some((c) => !c.newText && c.oldText)) return null;
    let text = afterSrc;
    for (let i = eff.length - 1; i >= 0; i--) {
        const c = eff[i];
        if (!c.newText) {
            if (!c.oldText) return null;
            text = `${text}\n${c.oldText}`;
            continue;
        }
        const idx = text.indexOf(c.newText);
        if (idx < 0) return null;
        text = `${text.slice(0, idx)}${c.oldText}${text.slice(idx + c.newText.length)}`;
    }
    return text;
}

const notifyFileEditedAsync = (fn, repoRoot, editedFile) => {
    if (typeof fn === 'function') (typeof setImmediate === 'function' ? setImmediate : (cb) => setTimeout(cb, 0))(() => { try { fn(repoRoot, editedFile); } catch { /* ignore */ } });
};

function appendPendingAdvisory(agyState, msg) {
    if (!msg || !agyState || typeof agyState !== 'object') return;
    if (!agyState.pendingAdvisory) agyState.pendingAdvisory = msg;
    else if (!agyState.pendingAdvisory.includes(msg)) agyState.pendingAdvisory = `${agyState.pendingAdvisory}\n${msg}`;
}

function extractEditDiffText(toolArgs) {
    const chunks = extractEditChunks(toolArgs);
    if (chunks.length) return chunks.map((c) => `${c.oldText}\n${c.newText}`).join('\n');
    const raw = toolArgs?.CodeContent ?? toolArgs?.Content ?? toolArgs?.content ?? '';
    return typeof raw === 'string' ? raw.slice(0, 8192) : '';
}

function makeDriftExcludePath(agyState, rel, prefix = '') {
    return (p) => p === rel
        || Boolean(agyState?.seenSpans && ((prefix && agyState.seenSpans[`${prefix}${p}`]?.length) || agyState.seenSpans[p]?.length))
        || Boolean(agyState?.workingSet?.editedFiles?.some((e) => {
            const ep = normalizeRelFile(typeof e === 'string' ? e : (e?.path ?? '')), norm = normalizeRelFile(p);
            return ep === norm || (prefix && ep === normalizeRelFile(`${prefix}${norm}`));
        }));
}

function markEmittedDriftForFile(agyState, absRoot, rel) {
    if (!agyState || typeof agyState !== 'object') return;
    agyState.emittedDriftFilesByRepo = agyState.emittedDriftFilesByRepo && typeof agyState.emittedDriftFilesByRepo === 'object' ? agyState.emittedDriftFilesByRepo : {};
    const list = Array.isArray(agyState.emittedDriftFilesByRepo[absRoot]) ? agyState.emittedDriftFilesByRepo[absRoot] : [];
    if (!list.includes(rel)) list.push(rel);
    agyState.emittedDriftFilesByRepo[absRoot] = list.slice(-40);
}

export function buildCrossArtifactDriftNudge(repoRoot, rel, agyState, { toolArgs = null, rawText = '', prefix = '', getGraph = null } = {}) {
    const normRel = repoRoot && rel && agyState ? normalizeRelFile(rel) : '';
    const absRoot = normRel ? resolve(repoRoot) : '';
    if (!normRel || agyState.emittedDriftFilesByRepo?.[absRoot]?.includes(normRel)) return null;
    const graph = loadGraphForRepo(repoRoot, { getGraph });
    if (!graph) return null;
    const coupled = collectCoupledArtifacts(graph, [normRel], getFileNodes(graph, normRel).map((n) => n.id).filter(Boolean), {
        contextText: rawText || extractEditDiffText(toolArgs), maxItems: 3, excludePath: makeDriftExcludePath(agyState, normRel, prefix),
    });
    const msg = coupled.length ? formatDriftNudge(normRel, coupled, 180) : null;
    if (msg) markEmittedDriftForFile(agyState, absRoot, normRel);
    return msg;
}

function computeFallbackSymbolPostEditImpact(graph, repoRoot, opts = {}) {
    const rel = normalizeRelFile(opts.file || ''), limit = Math.max(1, Number(opts.limit) || 5);
    if (!graph || !rel) return { file: rel, symbols: [], callers: [], tests: [], driftLinks: [] };
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const fileNodes = getFileNodes(graph, rel);
    let targetSyms = resolveEditedSymbolsFromGraph(graph, rel, opts.diffLines);
    if (!targetSyms.length && opts.symbols?.length) targetSyms = fileNodes.filter((n) => !isFileLikeNode(n) && opts.symbols.map(String).includes(n.name));
    if (!targetSyms.length) {
        const nonFile = fileNodes.filter((n) => !isFileLikeNode(n)), exp = nonFile.filter((n) => n.exported);
        targetSyms = (exp.length ? exp : nonFile).slice(0, limit);
    }
    const targetIds = new Set((targetSyms.length ? targetSyms : fileNodes).map((n) => n.id));
    if (!targetIds.size) targetIds.add(rel);
    const incoming = graph._inEdges ? [...targetIds].flatMap((id) => graph._inEdges.get(id) ?? []) : (graph.edges ?? []).filter((e) => targetIds.has(e.target));
    const callers = [], seenCaller = new Set(), lineCache = new Map();
    for (const e of incoming) {
        if (e.confidence === 'interface_dispatch' || !['calls', 'references', 'imports', 'reexports'].includes(e.relation)) continue;
        const src = byId.get(e.source), srcFile = normalizeRelFile(src?.path || (typeof e.source === 'string' ? e.source.split('#')[0] : ''));
        if (!srcFile || srcFile === rel || isTestPath(srcFile)) continue;
        const siteLine = e.sites?.length ? Number(e.sites[0]) : (spanRange(src?.span)?.start ?? 0);
        const key = `${srcFile}:${src?.name || ''}:${siteLine}`;
        if (seenCaller.has(key)) continue;
        seenCaller.add(key);
        const lines = lineCache.has(srcFile) ? lineCache.get(srcFile) : (lineCache.set(srcFile, readDiskLinesSafe(join(repoRoot, srcFile))), lineCache.get(srcFile));
        callers.push({ symbol: src && !isFileLikeNode(src) ? src.name : '', file: srcFile, line: siteLine || 1, snippet: lines && siteLine >= 1 && siteLine <= lines.length ? lines[siteLine - 1].trim() : '', relation: e.relation });
        if (callers.length >= limit) break;
    }
    const tests = [];
    try {
        const tl = linkTestsForGraph(graph), seenT = new Set();
        const addT = (list) => { for (const t of list ?? []) if (t?.testFile && !seenT.has(t.testFile)) { seenT.add(t.testFile); tests.push(t.testFile); } };
        for (const tn of targetSyms) addT(tl.testsForSymbol?.(tn.id, tn.path, true));
        if (!tests.length) addT(tl.testsForFile?.(rel));
    } catch { /* optional */ }
    const driftLinks = collectCoupledArtifacts(graph, [rel], fileNodes.map((n) => n.id).filter(Boolean), { contextText: opts.contextText || '', maxItems: 3, excludePath: opts.excludePath })
        .map((c) => ({ target: c.path, relation: c.relation, kind: c.label, label: c.label, ...(c.exactContract ? { exactContract: true } : {}), ...(c.matchesContext ? { matchesContext: true } : {}), ...(c.broadDoc ? { broadDoc: true } : {}) }));
    return { file: rel, symbols: targetSyms.map((n) => ({ name: n.name, kind: n.kind, span: n.span || '' })), callers, tests: tests.slice(0, 3), driftLinks };
}

const SIGNATURE_EDIT_LINE_RE = /^\s*(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|type|interface)\b|(?:async\s+)?function\s+\w+\s*\(|pub\s+(?:async\s+)?fn\s+|def\s+\w+\s*\()/i;

function runPostEditSyntaxAndSlopGuard({ repoRoot, editedFile, afterText, recon, touchedLines, graph, opts }) {
    const disabled = opts?.envFlags?.noSyntaxGuard === true || process.env.PLEXER_NO_SYNTAX_GUARD === '1' || loadMiddlewareConfig(repoRoot).syntaxGuard === false;
    if (disabled || !afterText || recon.noOp) return [];
    let roDb = opts.db ?? null;
    if (!roDb) { try { roDb = openSqliteStore(contextDirFor(repoRoot), { create: false, readOnly: true }); } catch { roDb = null; } }
    return runPostEditAstGuard(editedFile, afterText, { beforeText: recon.beforeText, touchedLines, db: roDb, graph, repoRoot, checkFileAstSlop: opts.checkFileAstSlop });
}

function detectPostEditContractBreaks({ repoRoot, rel, chunks, afterText, recon, graph, pureComment }) {
    if (pureComment || recon.noOp || !afterText || !graph) return [];
    const before = reconstructBeforeTextForContracts(afterText, chunks, recon);
    if (!before || before === afterText) return [];
    let breaks = [];
    try { breaks = detectBreakingContracts(repoRoot, rel, before, afterText, graph); } catch { breaks = []; }
    return breaks;
}

const hasSignatureChangeInChunks = (chunks) => chunks.some((c) => {
    if (!c.oldText || c.oldText === c.newText) return false;
    const d = diffChunkLines(c.oldText, c.newText);
    return [...d.changedOld, ...d.changedNew].some((l) => SIGNATURE_EDIT_LINE_RE.test(l));
});

function mergeImpactDriftLinks(graph, rel, impact, { contextText, excludePath }) {
    const coupled = collectCoupledArtifacts(graph, [rel], getFileNodes(graph, rel).map((n) => n.id).filter(Boolean), { contextText, maxItems: 3, excludePath });
    const editedIsTest = isTestPath(rel), seen = new Set(), merged = [];
    for (const c of coupled) if (!seen.has(c.path)) {
        seen.add(c.path);
        merged.push({ target: c.path, relation: c.relation, kind: c.label, label: c.label, ...(c.exactContract ? { exactContract: true } : {}), ...(c.matchesContext ? { matchesContext: true } : {}), ...(c.broadDoc ? { broadDoc: true } : {}) });
    }
    for (const d of impact.driftLinks ?? []) {
        const t = d.target || d.path;
        if (!isIgnoredTestDriftLink(editedIsTest, d.relation, d.kind) && t && !seen.has(t) && !excludePath(t)) { seen.add(t); merged.push(d); }
    }
    return { ...impact, driftLinks: merged.slice(0, 3) };
}

function fetchRawPostEditImpact({ graph, repoRoot, rel, agyState, toolArgs, touchedLines, symNames, opts }) {
    const contextText = extractEditDiffText(toolArgs), excludePath = makeDriftExcludePath(agyState, rel, opts.prefix || '');
    const provider = typeof opts.computeSymbolPostEditImpact === 'function' ? opts.computeSymbolPostEditImpact : blastImpactFn;
    let impact = null;
    if (provider) { try { impact = provider(graph, repoRoot, { file: rel, diffLines: touchedLines, symbols: symNames, limit: 5 }); } catch { impact = null; } }
    return impact ? mergeImpactDriftLinks(graph, rel, impact, { contextText, excludePath })
        : computeFallbackSymbolPostEditImpact(graph, repoRoot, { file: rel, diffLines: touchedLines, symbols: symNames, limit: 5, contextText, excludePath });
}

const DOC_DRIFT_TARGET_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;
const PURE_DOC_CONFIG_EDIT_RE = /\.(?:md|mdx|txt|rst|adoc|toml|ini|cfg|conf|lock)$/i;

const isDocOnlyDriftLink = (d) => Boolean(d && (d.label === 'doc' || d.kind === 'doc' || DOC_DRIFT_TARGET_RE.test(String(d.target ?? ''))));

function resolveFilteredPostEditImpact(ctx) {
    const { graph, repoRoot, absRoot, rel, agyState, chunks, hasException, opts } = ctx;
    if (!graph) return null;
    if (!hasException && PURE_DOC_CONFIG_EDIT_RE.test(String(rel ?? ''))) return null;
    const hasSignatureEdit = hasSignatureChangeInChunks(chunks), impactKey = `${absRoot}::${rel}`;
    if (!hasException && !hasSignatureEdit && agyState?.emittedImpactKeys?.includes(impactKey)) return null;
    const mwCfg = loadMiddlewareConfig(repoRoot, opts?.envFlags?.middlewareEnv ? { env: { ...process.env, ...opts.envFlags.middlewareEnv } } : undefined);
    const hubMinCallers = Number(opts.postEditHubMinCallers ?? opts.envFlags?.postEditHubMinCallers ?? mwCfg.postEditHubMinCallers ?? 3);
    const rawImpact = fetchRawPostEditImpact(ctx);
    const keepDocDrift = (d) => !isDocOnlyDriftLink(d) || !d.broadDoc || Boolean(d.exactContract || d.matchesContext || hasSignatureEdit || hasException);
    const structuralDrift = (rawImpact.driftLinks ?? []).filter(keepDocDrift);
    const impact = structuralDrift.length === (rawImpact.driftLinks?.length ?? 0) ? rawImpact : { ...rawImpact, driftLinks: structuralDrift };
    const callerCount = impact.callers?.length ?? 0, hasTests = (impact.tests?.length ?? 0) > 0, hasDrift = structuralDrift.length > 0;
    const isHighFanInHub = callerCount >= hubMinCallers;
    if (!(hasDrift || isHighFanInHub || (hasSignatureEdit && (callerCount > 0 || hasTests)) || (hasTests && hasException))) return null;
    if (agyState && typeof agyState === 'object') agyState.emittedImpactKeys = [...new Set([...(agyState.emittedImpactKeys ?? []), impactKey])].slice(-64);
    if (hasDrift) markEmittedDriftForFile(agyState, absRoot, rel);
    return (isHighFanInHub || hasSignatureEdit || hasException) ? impact : { ...impact, callers: [], tests: [] };
}

function recordWorkingCapsuleAndConflicts({ repoRoot, rel, editedSyms, contractBreaks, impact, graph, opts }) {
    if (!opts?.workingCapsule?.recordEdit) return null;
    try {
        opts.workingCapsule.recordEdit(repoRoot, {
            sessionId: opts.sessionId || null, relFile: rel, symbols: editedSyms,
            contractBreaks: contractBreaks.map((c) => `${c.symbol} (${c.kind})`),
            driftLinks: impact?.driftLinks?.map((d) => d.target).filter(Boolean) ?? [],
        });
        if (opts.sessionId && typeof opts.workingCapsule.recordSessionTouch === 'function') {
            opts.workingCapsule.recordSessionTouch(repoRoot, { sessionId: opts.sessionId, relFile: rel, symbols: editedSyms });
            const conflicts = opts.workingCapsule.detectSessionConflicts(repoRoot, { sessionId: opts.sessionId, relFile: rel, symbols: editedSyms, graph });
            const warning = opts.workingCapsule.formatConflictWarning(conflicts);
            if (warning) return warning;
        }
    } catch { /* non-fatal */ }
    return null;
}

function formatPostEditConfidenceTag(rel, impact, contractBreaks) {
    const callers = impact?.callers ?? [], driftLinks = impact?.driftLinks ?? [];
    if (!callers.length && !driftLinks.length && !contractBreaks?.length) return '';
    const { counts: c } = buildConfidenceTiers({ impacted: callers, artifactLinks: driftLinks, contractBreaks: contractBreaks ?? [], tests: impact?.tests ?? [], changedFiles: [rel] });
    const parts = [c.willBreak > 0 && `WILL BREAK:${c.willBreak}`, c.likely > 0 && `LIKELY:${c.likely}`, c.may > 0 && `MAY:${c.may}`].filter(Boolean);
    return parts.length ? ` [${parts.join(' | ')}]` : '';
}

function attachConfidenceTagToImpact(advisory, tag, maxBytes) {
    if (!advisory || !tag || !advisory.startsWith('[plexer] post-edit impact for ')) return advisory;
    const nl = advisory.indexOf('\n'), first = nl >= 0 ? advisory.slice(0, nl) : advisory;
    if (!first.endsWith(':')) return advisory;
    const tagged = `${first.slice(0, -1)}${tag}:${nl >= 0 ? advisory.slice(nl) : ''}`;
    return Buffer.byteLength(tagged, 'utf8') <= maxBytes ? tagged : advisory;
}

function assemblePostEditAdvisory({ rel, impact, astFindings, contractBreaks, lspLine, radarLine, maxBytes }) {
    const contractLine = contractBreaks.length ? formatContractBreaks(contractBreaks, { maxBytes: Math.min(420, maxBytes) }) : null;
    const prefixLines = [contractLine, lspLine, radarLine].filter(Boolean);
    const confTag = formatPostEditConfidenceTag(rel, impact, contractBreaks);
    if (!prefixLines.length) {
        const raw = formatPostEditImpactAdvisory(rel, impact, astFindings, { maxBytes });
        return { advisory: attachConfidenceTagToImpact(raw, confTag, maxBytes), impact, astFindings, contractBreaks };
    }
    const prefixBlock = prefixLines.join('\n'), remBytes = maxBytes - Buffer.byteLength(prefixBlock, 'utf8') - 1;
    const rawBase = remBytes >= 80 ? formatPostEditImpactAdvisory(rel, impact, astFindings, { maxBytes: remBytes }) : null;
    const baseAdvisory = attachConfidenceTagToImpact(rawBase, confTag, remBytes);
    return { advisory: baseAdvisory ? `${prefixBlock}\n${baseAdvisory}` : prefixBlock, impact, astFindings, contractBreaks };
}

export function buildPostEditGuardAdvisory(repoRoot, editedFile, rel, agyState, toolArgs = null, opts = {}) {
    const chunks = extractEditChunks(toolArgs);
    const pureComment = isPureCommentOrWhitespaceEdit(chunks, editedFile);
    const touchesBlockDelim = pureComment && chunks.some((c) => {
        const d = diffChunkLines(c.oldText, c.newText);
        return [...d.changedOld, ...d.changedNew].some((l) => l.includes('/*') || l.includes('*/'));
    });
    if (pureComment && !touchesBlockDelim) return { advisory: null, impact: null, astFindings: [], contractBreaks: [] };
    if (!blastImpactAttempted && opts.warmContracts !== false) setImmediate(() => { void warmPostEditContracts(); });

    const absRoot = resolve(repoRoot), diskLines = readDiskLinesSafe(editedFile), afterText = diskLines ? diskLines.join('\n') : '';
    const touchedLines = computeTouchedLinesFromChunks(editedFile, chunks, diskLines);
    const graph = loadGraphForRepo(repoRoot, opts);
    const symNames = resolveEditedSymbolsFromGraph(graph, rel, touchedLines).map((n) => n.name);
    const recon = afterText ? reconstructBeforeTextFromChunks(afterText, chunks) : { noOp: false, beforeText: null };

    const astFindings = runPostEditSyntaxAndSlopGuard({ repoRoot, editedFile, afterText, recon, touchedLines, graph, opts });
    if (touchesBlockDelim) {
        const syntaxOnly = astFindings.filter((f) => f.rule === 'syntax_error');
        return { advisory: formatPostEditImpactAdvisory(rel, null, syntaxOnly, { maxBytes: opts.maxBytes ?? 780 }), impact: null, astFindings: syntaxOnly, contractBreaks: [] };
    }

    const contractBreaks = detectPostEditContractBreaks({ repoRoot, rel, chunks, afterText, recon, graph, pureComment });
    const hasException = astFindings.length > 0 || contractBreaks.length > 0;
    const impact = resolveFilteredPostEditImpact({ graph, repoRoot, absRoot, rel, agyState, toolArgs, touchedLines, symNames, chunks, hasException, opts });
    const editedSyms = impact?.symbols?.map((s) => s.name).filter(Boolean) ?? symNames;
    const radarLine = recordWorkingCapsuleAndConflicts({ repoRoot, rel, editedSyms, contractBreaks, impact, graph, opts });
    const lspLine = collectPostEditLspAdvisory({ repoRoot, absRoot, rel, afterText, agyState, touchedLines, opts });
    return assemblePostEditAdvisory({ rel, impact, astFindings, contractBreaks, lspLine, radarLine, maxBytes: opts.maxBytes ?? 780 });
}

function unwrapExecCommandForCheck(rawCmd) {
    const cmd = String(rawCmd || '').trim();
    const b64m = cmd && /\bplexer(?:\.js)?['"]?\s+exec\b[^]*?--b64\s+['"]?([A-Za-z0-9+/=_-]+)['"]?/.exec(cmd);
    if (b64m?.[1]) {
        try {
            const decoded = Buffer.from(b64m[1], 'base64').toString('utf8').trim();
            if (decoded) return decoded;
        } catch { /* ignore */ }
    }
    return (cmd && /\bplexer(?:\.js)?['"]?\s+exec\b[^\n]*?\s--\s+(.+)$/.exec(cmd)?.[1]?.trim()) || cmd;
}

const hasToolErrorPayload = (i) => Boolean(i?.is_error || (typeof i?.error === 'string' && i.error.trim()) || (i?.error && typeof i.error === 'object') || i?.tool_response?.is_error);

function extractNormalizedShellCmd(toolArgs) {
    const raw = toolArgs?.CommandLine ?? toolArgs?.command ?? '';
    return Array.isArray(raw) ? (raw.length === 3 && /^-[a-z]*c$/i.test(String(raw[1] ?? '')) ? String(raw[2] ?? '') : raw.join(' ')) : unquoteArg(raw);
}

function isIndexedSourceFile(repoRoot, rel, opts = {}) {
    if (!rel || NON_SOURCE_EXT_RE.test(rel)) return false;
    try {
        return Boolean(loadGraphForRepo(repoRoot, opts)?._nodesByPath?.get(rel)?.some((n) => n.kind !== 'doc'));
    } catch (err) {
        if (err instanceof Error || typeof err?.code === 'string') return false;
        throw err;
    }
}

const isRawCodeGrepCmd = (cmd) => Boolean(cmd && !/\bplexer(?:\.js)?\b/.test(cmd) && RAW_CODE_GREP_HEAD_RE.test(cmd) && !NON_CODE_GREP_HINT_RE.test(cmd));

function applyShellPostToolEffects({ agyState, repoRoot, prefix = '', cmd, input, opts }) {
    const isGitMut = GIT_MUTATION_RE.test(cmd);
    const shellEdit = !isGitMut ? detectShellSourceEdit(cmd, repoRoot, opts.getGraph, { includeRedirects: true }) : null;
    const invFiles = (rels) => { for (const r of rels) { invalidateEditedSpans(agyState.seenSpans, r, 1); clearTurn0SeenKey(agyState, r); delete agyState.seenMtimes?.[r]; } };
    let msg = null;
    if (shellEdit?.files?.length) {
        invFiles(shellEdit.files.flatMap((rel) => (prefix ? [rel, `${prefix}${rel}`] : [rel])));
        recordSessionEditedFiles(agyState, shellEdit.files, prefix);
        for (const rel of shellEdit.files) recordWorkingSetEdit(agyState, rel, null);
        markEditMutationOnState(agyState);
        for (const rel of shellEdit.files) { msg = buildCrossArtifactDriftNudge(repoRoot, rel, agyState, { rawText: cmd, prefix, getGraph: opts?.getGraph }); if (msg) break; }
        notifyFileEditedAsync(opts.onFileEdited, repoRoot);
    } else if (isGitMut) {
        const toks = tokenizeShellSegment(cmd) ?? [], dd = toks.indexOf('--');
        const pathArgs = dd >= 0 ? toks.slice(dd + 1).filter((t) => t && t !== '.' && !t.startsWith('-')) : [];
        if (pathArgs.length && /\bgit\s+(?:checkout|restore)\b/.test(cmd)) invFiles(pathArgs.map((a) => resolveRepoRel(repoRoot, a)?.rel).filter(Boolean));
        else {
            agyState.seenSpans = {};
            agyState.seenMtimes = {};
            agyState.turn0SeenKeys = [];
        }
        markEditMutationOnState(agyState);
        notifyFileEditedAsync(opts.onFileEdited, repoRoot);
    } else if (agyState && repoRoot && !agyState.rawGrepNudgeEmitted && isRawCodeGrepCmd(cmd) && existsSync(contextDirFor(repoRoot))) {
        agyState.rawCodeGrepCount = (Number(agyState.rawCodeGrepCount) || 0) + 1;
        if (agyState.rawCodeGrepCount >= 2) {
            agyState.rawGrepNudgeEmitted = true;
            msg = '[plexer] Tip: use `plexer grep "<pat>" --in <dir>` or `plexer batch` for symbol-grouped, bounded code search.';
        }
    }
    const innerCmd = unwrapExecCommandForCheck(cmd);
    if (innerCmd && (isTestRunnerCommand(innerCmd) || isLintOrBuildCommand(innerCmd))) {
        const rawCode = input?.toolCall?.exitCode ?? input?.tool_response?.exitCode ?? input?.tool_response?.exit_code ?? input?.exitCode;
        const exitCode = (rawCode ?? '') !== '' && Number.isFinite(Number(rawCode)) ? Number(rawCode)
            : (Number(/Command exited with code (\d+)/i.exec(extractToolOutputText(input))?.[1]) || (hasToolErrorPayload(input) ? 1 : 0));
        recordWorkingSetCheck(agyState, innerCmd, exitCode);
    }
    return msg;
}

function recordSessionEditedFiles(agyState, relFiles, prefix = '') {
    if (!agyState || typeof agyState !== 'object' || !Array.isArray(relFiles) || !relFiles.length) return;
    const prev = Array.isArray(agyState.editedFilesInSession) ? agyState.editedFilesInSession : [];
    const next = [...prev];
    for (const rel of relFiles) {
        if (!rel) continue;
        if (!next.includes(rel)) next.push(rel);
        const key = prefix ? `${prefix}${rel}` : '';
        if (key && !next.includes(key)) next.push(key);
    }
    agyState.editedFilesInSession = next.slice(-64);
}

function applyEditedFileGuard({ agyState, repoRoot, absEdited, rel, prefix = '', toolArgs = null, opts = {}, clearTrackers = false, recordSwarm = false }) {
    markEditMutationOnState(agyState);
    let advisory = null;
    if (rel) {
        recordSessionEditedFiles(agyState, [rel], prefix);
        const chunks = extractEditChunks(toolArgs);
        let symName = null;
        try { symName = resolveEditedSymbolsFromGraph(loadGraphForRepo(repoRoot, opts), rel, computeTouchedLinesFromChunks(absEdited, chunks))[0]?.name ?? null; } catch { /* ignore */ }
        recordWorkingSetEdit(agyState, rel, symName);
        const key = `${prefix}${rel}`;
        invalidateSpansForEditChunks(agyState.seenSpans, key, absEdited, chunks);
        clearTurn0SeenKey(agyState, rel, key);
        if (clearTrackers) {
            for (const mk of ['fileSliceCounts', 'lastFileReadEnd']) { delete agyState[mk]?.[rel]; delete agyState[mk]?.[key]; }
            if (Array.isArray(agyState.warnedReadKeys)) agyState.warnedReadKeys = agyState.warnedReadKeys.filter((k) => !k.startsWith(`${rel}:`) && !k.startsWith(`${key}:`));
            if (typeof agyState.lastWarnedReadKey === 'string' && (agyState.lastWarnedReadKey.startsWith(`${rel}:`) || agyState.lastWarnedReadKey.startsWith(`${key}:`))) agyState.lastWarnedReadKey = null;
        }
        advisory = buildPostEditGuardAdvisory(repoRoot, absEdited, rel, agyState, toolArgs, { ...opts, prefix }).advisory;
    }
    recordFileEdit(repoRoot, absEdited, { skipBlast: true });
    if (recordSwarm && (opts.sessionId || opts.sid)) checkSwarmEditCollision(opts.sessionId || opts.sid, repoRoot, absEdited, agyState, opts);
    notifyFileEditedAsync(opts.onFileEdited, repoRoot, absEdited);
    return advisory;
}

export function recordEditBlastForAgy(workspaceDirs, repoRoot, targetPath, agyState, opts = {}, toolArgs = null) {
    if (!repoRoot || !targetPath || isIgnoredTouchedPath(targetPath, repoRoot) || !existsSync(contextDirFor(repoRoot))) return;
    const loc = resolveRepoRel(repoRoot, targetPath);
    if (!loc) return;
    agyState.lastTouchedPath = loc.absPath;
    agyState.emittedBlastFiles = Array.isArray(agyState.emittedBlastFiles) ? agyState.emittedBlastFiles : [];
    appendPendingAdvisory(agyState, applyEditedFileGuard({
        agyState, repoRoot, absEdited: loc.absPath, rel: loc.rel, prefix: labelPrefixForRepo(workspaceDirs, repoRoot), toolArgs, opts, clearTrackers: true, recordSwarm: true,
    }));
}

function clearFailedEditSpans(agyState, repoRoot, targetPath, prefix = '', clearBlockedKeys = false) {
    const loc = repoRoot && targetPath && !isIgnoredTouchedPath(targetPath, repoRoot) ? resolveRepoRel(repoRoot, targetPath) : null;
    if (!loc) return;
    invalidateEditedSpans(agyState.seenSpans, `${prefix}${loc.rel}`, 1);
    if (prefix) invalidateEditedSpans(agyState.seenSpans, loc.rel, 1);
    clearTurn0SeenKey(agyState, loc.rel, `${prefix}${loc.rel}`);
    if (clearBlockedKeys) {
        for (const [lk, lastK] of [['blockedReadKeys', 'lastBlockedReadKey'], ['warnedReadKeys', 'lastWarnedReadKey']]) {
            if (Array.isArray(agyState[lk])) agyState[lk] = agyState[lk].filter((k) => !k.startsWith(`${loc.rel}:`));
            if (typeof agyState[lastK] === 'string' && agyState[lastK].startsWith(`${loc.rel}:`)) agyState[lastK] = null;
        }
    }
}

export function handleAgyPostTool(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload('{}\n', opts);
    const fallbackEdit = Boolean(opts._fallbackLastEditedFile);
    const { sid, agyState, dir } = loadAgyContext(input, fallbackEdit ? opts : { ...opts, skipTranscriptParse: true });
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    const indexedDirs = workspaceDirs.filter((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)));
    const storedIndexed = Array.isArray(agyState?.workspaceIndexedDirs) ? agyState.workspaceIndexedDirs.filter((d) => d && !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d))) : [];
    const labelDirsFor = (repo) => {
        if (indexedDirs.some((d) => resolve(d) === resolve(repo))) return indexedDirs;
        if (storedIndexed.some((d) => resolve(d) === resolve(repo))) return storedIndexed;
        return [repo];
    };
    const toolName = String(input?.toolCall?.name ?? input?.tool_name ?? (fallbackEdit ? 'edit_file' : ''));
    const toolArgs = input?.toolCall?.args ?? input?.tool_input ?? input?.args ?? {};
    const targetPath = resolveToolTargetPath(input) || (fallbackEdit ? agyState.lastEditedFile : '');
    if (fallbackEdit) agyState.lastEditedFile = null;
    const repoRoot = pickRepoForTargetPath(targetPath, workspaceDirs, (fallbackEdit && targetPath ? findNearestRepoAncestor(targetPath) : null) ?? dir);
    const callOpts = opts.sessionId ? opts : { ...opts, sessionId: sid };
    let warmTargets = [];
    if (isEnterPlanToolCall(toolName)) {
        const m = String(input?.modelName ?? input?.model ?? '').trim();
        Object.assign(agyState, { isOrchestratorModel: true, orchestratorPhase: 'plan', pendingPlanHandoff: null, pendingPlanText: null, pendingPlanWorkspaceDirs: [], pendingPlanSpans: [], pendingPlanAwaitApproval: false, ...(m ? { executorModel: m } : {}) });
    } else if (!stagePlanHandoff({ workspaceDirs, toolName, toolInput: toolArgs, input, targetPath, agyState, opts: { ...callOpts, deferHandoffBuild: true } }) && !isIsolatedBenchDir(repoRoot, opts.envFlags)) {
        if (READ_TOOLS_RE.test(toolName)) recordReadPostTool({ agyState, workspaceDirs: labelDirsFor(repoRoot), repoRoot, targetPath, toolArgs, input, opts: callOpts });
        else if (SHELL_TOOLS_RE.test(toolName)) {
            const cmd = extractNormalizedShellCmd(toolArgs);
            if (cmd) appendPendingAdvisory(agyState, applyShellPostToolEffects({ agyState, repoRoot, prefix: labelPrefixForRepo(labelDirsFor(repoRoot), repoRoot), cmd, input, opts: callOpts }));
        } else if (EDIT_TOOLS_RE.test(toolName)) {
            const multiPaths = editedFilePaths(input, repoRoot || dir || process.cwd());
            const editTargets = multiPaths.length > 0 ? multiPaths : (targetPath ? [targetPath] : []);
            if (hasToolErrorPayload(input)) {
                for (const ep of editTargets) {
                    const epRepo = pickRepoForTargetPath(ep, workspaceDirs, repoRoot);
                    clearFailedEditSpans(agyState, epRepo, ep, labelPrefixForRepo(labelDirsFor(epRepo), epRepo), true);
                }
            } else {
                agyState.editedInPrompt = true;
                for (const ep of editTargets) {
                    const epRepo = pickRepoForTargetPath(ep, workspaceDirs, repoRoot);
                    recordEditBlastForAgy(labelDirsFor(epRepo), epRepo, ep, agyState, callOpts, toolArgs);
                    const loc = resolveRepoRel(epRepo, ep);
                    if (loc && callOpts.lspPool && callOpts.awaitWarmLsp !== false && hasWarmPendingLspForFile(agyState, epRepo, loc.rel)) {
                        warmTargets.push({ repoRoot: epRepo, rel: loc.rel });
                    }
                }
            }
        }
    }
    if (warmTargets.length > 0) {
        return Promise.all(warmTargets.map((wt) => waitForWarmPendingLspAdvisory(agyState, wt.repoRoot, wt.rel, callOpts)))
            .then((lines) => {
                for (const line of lines) if (line) appendPendingAdvisory(agyState, line);
                saveAgyContext(sid, agyState, opts);
                return emitHookPayload('{}\n', opts);
            });
    }
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload('{}\n', opts);
}

export const handleAgyPostEdit = (input, opts = {}) => handleAgyPostTool(input, { ...opts, _fallbackLastEditedFile: true });

export function handleAgyStop(input, opts = {}) {
    const allow = '{"decision":"allow"}\n';
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload(allow, opts);
    if (!opts.sessionStore && Math.random() < 0.05) { try { pruneStaleAgySessions(); } catch { /* ignore */ } }
    const { sid, agyState, dir } = loadAgyContext(input, opts);
    if (agyState._dirtyTranscriptOffset) saveAgyContext(sid, agyState, opts);
    for (const wsDir of activeWorkspaceDirs(input, agyState, dir, opts)) {
        if (isIsolatedBenchDir(wsDir, opts.envFlags)) continue;
        if (typeof opts.scheduleRefresh === 'function') { if (existsSync(contextDirFor(wsDir)) && readStats(wsDir)?.dirty) opts.scheduleRefresh(wsDir); }
        else handleStop(input, wsDir);
    }
    return emitHookPayload(allow, opts);
}

const emitContextIfAny = (hostKind, ctx, opts) => {
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    return emitHookPayload(ctx ? `${JSON.stringify({ hookSpecificOutput: { hookEventName: spec.postToolEvent, additionalContext: ctx } })}\n` : spec.emptyPostTool, opts);
};

function mergeHostPostContext(primary, drainedLsp) {
    const parts = [
        ...(Array.isArray(drainedLsp) ? drainedLsp : []),
        ...(primary ? [primary] : []),
    ].filter(Boolean);
    return parts.length ? parts.join('\n') : '';
}

export function handleHostPostTool(hostKind, input, opts = {}) {
    const spec = HOST_KINDS[hostKind] ?? HOST_KINDS.claude;
    const rawDir = resolveHostProjectDir(input, opts.envFlags), root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (isIsolatedBenchDir(root, opts.envFlags)) return emitHookPayload(spec.emptyPostTool, opts);
    const toolName = String(input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? spec.defaultPostToolName);
    const toolInput = input?.tool_input ?? input?.toolCall?.args ?? input?.args ?? {};
    const targetPath = unquoteArg(toolInput?.file_path ?? toolInput?.path ?? toolInput?.Path ?? input?.file_path ?? '');
    const sid = resolveHostSessionId(input, opts.envFlags);

    const resolveHostLabelDirs = (agyState, repo) => {
        const stored = Array.isArray(agyState?.workspaceIndexedDirs)
            ? agyState.workspaceIndexedDirs.filter((d) => d && !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)))
            : [];
        if (stored.some((d) => resolve(d) === resolve(repo))) return stored;
        const discovered = activeWorkspaceDirs(input, agyState, repo, opts).filter((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)));
        return discovered.some((d) => resolve(d) === resolve(repo)) ? discovered : [repo];
    };

    if (READ_TOOLS_RE.test(toolName)) {
        const targetRepo = nearestPlexerRoot(targetPath || root)?.root ?? root;
        if (isIsolatedBenchDir(targetRepo, opts.envFlags) || !existsSync(contextDirFor(targetRepo))) return emitContextIfAny(hostKind, '', opts);
        const agyState = readEngineSession(sid, opts);
        const labelDirs = resolveHostLabelDirs(agyState, targetRepo);
        const rel = recordReadPostTool({ agyState, workspaceDirs: labelDirs, repoRoot: targetRepo, targetPath, toolArgs: toolInput, input, recordMidLoop: false, hostKind, opts });
        let hint = null;
        const midLoopEnabled = typeof opts?.envFlags?.midLoop === 'boolean'
            ? opts.envFlags.midLoop
            : Boolean(loadMiddlewareConfig(targetRepo).midLoop);
        if (midLoopEnabled && rel && !agyState.turn0Matched && !agyState.midLoopHintEmitted && isIndexedSourceFile(targetRepo, rel, opts)) {
            hint = buildMidLoopHint(targetRepo, contextDirFor(targetRepo), rel, { ...opts, seenSpans: agyState.seenSpans, spanKey: `${labelPrefixForRepo(labelDirs, targetRepo)}${rel}` });
            agyState.midLoopHintEmitted = true;
        }
        const drainedLsp = drainPendingLspDiagnostics(agyState, opts);
        saveAgyContext(sid, agyState, opts);
        return emitContextIfAny(hostKind, mergeHostPostContext(hint, drainedLsp), opts);
    }
    if (/^(?:Bash|run_shell_command|shell)$/i.test(toolName)) {
        const cmd = extractNormalizedShellCmd(toolInput);
        const inner = cmd ? unwrapExecCommandForCheck(cmd) : '';
        const needsShellEffects = Boolean(cmd && (GIT_MUTATION_RE.test(cmd) || (inner && (isTestRunnerCommand(inner) || isLintOrBuildCommand(inner))) || isRawCodeGrepCmd(cmd) || detectShellSourceEdit(cmd, root, opts.getGraph, { includeRedirects: true })));
        if (!needsShellEffects && !opts.lspPool) {
            return emitContextIfAny(hostKind, '', opts);
        }
        const agyState = readEngineSession(sid, opts);
        agyState.seenSpans = agyState.seenSpans && typeof agyState.seenSpans === 'object' ? agyState.seenSpans : {};
        const labelDirs = resolveHostLabelDirs(agyState, root);
        const msg = needsShellEffects ? applyShellPostToolEffects({ agyState, repoRoot: root, prefix: labelPrefixForRepo(labelDirs, root), cmd, input, opts }) : '';
        const drainedLsp = drainPendingLspDiagnostics(agyState, opts);
        if (needsShellEffects || drainedLsp.length) saveAgyContext(sid, agyState, opts);
        return emitContextIfAny(hostKind, mergeHostPostContext(msg, drainedLsp), opts);
    }
    if (/^(?:ExitPlanMode|exit_plan_mode)$/i.test(toolName)) {
        const agyState = readEngineSession(sid, opts);
        const labelDirs = resolveHostLabelDirs(agyState, root);
        const handoff = stagePlanHandoff({ workspaceDirs: labelDirs, toolName, toolInput, input, targetPath, agyState, opts });
        if (handoff?.text) { agyState.pendingPlanHandoff = null; agyState.pendingPlanSpans = []; }
        const drainedLsp = drainPendingLspDiagnostics(agyState, opts);
        saveAgyContext(sid, agyState, opts);
        return emitContextIfAny(hostKind, mergeHostPostContext(handoff?.text ?? '', drainedLsp), opts);
    }
    const parsedPaths = editedFilePaths(input, root);
    const editedList = parsedPaths.length > 0 ? parsedPaths : (targetPath ? [targetPath] : []);
    const emptyRes = () => (hostKind === 'cursor' ? emitHookPayload('{}\n', opts) : emitContextIfAny(hostKind, '', opts));
    if (hasToolErrorPayload(input)) {
        if (editedList.length > 0) {
            const agyState = readEngineSession(sid, opts);
            for (const edited of editedList) {
                const absEdited = isAbsolute(edited) ? edited : join(root, edited);
                const epRepo = hostKind === 'cursor' ? root : (nearestPlexerRoot(absEdited)?.root ?? root);
                clearFailedEditSpans(agyState, epRepo, edited, labelPrefixForRepo(resolveHostLabelDirs(agyState, epRepo), epRepo));
            }
            saveAgyContext(sid, agyState, opts);
        }
        return emptyRes();
    }
    if (editedList.length === 0) return emptyRes();
    const agyState = readEngineSession(sid, opts);
    const advisories = [];
    const warmTargets = [];
    const guardOpts = { ...opts, maxBytes: hostKind === 'claude' ? 620 : 780 };
    for (const edited of editedList) {
        const absEdited = isAbsolute(edited) ? edited : join(root, edited);
        const targetRepo = hostKind === 'cursor' ? root : (nearestPlexerRoot(absEdited)?.root ?? root);
        if ((hostKind !== 'cursor' && isIsolatedBenchDir(targetRepo, opts.envFlags)) || isIgnoredTouchedPath(absEdited, targetRepo)) continue;
        const rel = resolveRepoRel(targetRepo, absEdited)?.rel ?? '';
        const prefix = labelPrefixForRepo(resolveHostLabelDirs(agyState, targetRepo), targetRepo);
        const advisory = applyEditedFileGuard({ agyState, repoRoot: targetRepo, absEdited, rel, prefix, toolArgs: toolInput, opts: guardOpts, clearTrackers: true });
        if (advisory) advisories.push(advisory);
        if (rel && opts.lspPool && opts.awaitWarmLsp !== false && hasWarmPendingLspForFile(agyState, targetRepo, rel)) {
            warmTargets.push({ repoRoot: targetRepo, rel });
        }
    }
    const finalize = (warmLines = []) => {
        const drainedLsp = drainPendingLspDiagnostics(agyState, opts);
        const combined = mergeHostPostContext(advisories.join('\n'), [...warmLines.filter(Boolean), ...drainedLsp]);
        if (hostKind === 'cursor') {
            appendPendingAdvisory(agyState, combined || null);
            saveAgyContext(sid, agyState, opts);
            return emitHookPayload('{}\n', opts);
        }
        saveAgyContext(sid, agyState, opts);
        return emitContextIfAny(hostKind, combined, opts);
    };
    if (warmTargets.length > 0) {
        return Promise.all(warmTargets.map((wt) => waitForWarmPendingLspAdvisory(agyState, wt.repoRoot, wt.rel, opts)))
            .then((lines) => finalize(lines));
    }
    return finalize();
}

export function handleHostStopHook(input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags), root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (!isIsolatedBenchDir(root, opts.envFlags)) handleStop(input, root);
    return emitHookPayload('', opts);
}
