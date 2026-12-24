/**
 * Post-edit blast radius, contract oracle, AST guard, and span invalidation (`src/hooks/engine/post-tool/edit-blast.js`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { loadGraphCached } from '../../../context/graph-store.js';
import { linkTestsForGraph } from '../../../context/test-links.js';
import { flushWiringJsonIfDirty, isSqliteWiringDirty, openSqliteStore, sqliteHasGraph } from '../../../storage/sqlite-store.js';
import { checkSwarmEditCollision } from '../../agy/swarm-sync.js';
import { recordWorkingSetEdit } from '../../agy/working-set.js';
import { buildConfidenceTiers } from '../../../util/confidence.js';
import { isFileLikeNode, isWithinRoot, tryRealpath } from '../../../util/fs.js';
import { contextDirFor, isLexicallyWithin, isTestPath } from '../../../util/paths.js';
import { clearReadWarnings, invalidateEditedSpans, invalidateSpanIfModified, isOutsideRelativePath, normalizeRelFile, parsePointerSpan, resolveSafeRepoFile, spanRange } from '../../../util/spans.js';
import { acquireLock, patchStats, readSession, readStats, releaseLock, updateLockPid, writeSession } from '../../../util/state.js';
import { claudeScriptPath } from '../../../util/claude-paths.js';
import { truncateUtf8Bytes } from '../../../util/truncate.js';
import { isIgnoredTouchedPath } from '../../agy-transcript.js';
import { labelPrefixForRepo, resolveHookMiddlewareCfg } from '../../agy-context.js';
import { formatBlastRadius, formatOrientation, formatPostEditImpactAdvisory } from '../../format.js';
import { detectBreakingContracts } from '../../../blast/oracle/callers.js';
import { formatContractBreaks } from '../../../blast/oracle/recheck.js';
import { diffCodeContractSnapshots } from '../../../graph/contract-facts.js';
import { compactStaleRef, formatImmediateRuntimeDrift, rememberContractChecks, rememberRuntimeDriftChecks } from '../contract-checks.js';
import { runPostEditAstGuard, warmAstSlopModule } from '../ast-guard.js';
import { collectCoupledArtifacts, formatDriftNudge, isIgnoredTestDriftLink, isUntouchedReference } from '../drift-links.js';
import { collectPostEditLspAdvisory } from '../lsp-delta.js';

const HASH_COMMENT_EXTS = new Set('.py .pyi .pyw .sh .bash .zsh .fish .rb .yml .yaml .toml .pl .r .jl .tf .hcl .ps1 .mk .cfg .conf'.split(' '));
const DASH_COMMENT_EXTS = new Set('.lua .luau .sql .hs .elm .ada .vhdl'.split(' '));
const SEMI_COMMENT_EXTS = new Set('.lisp .lsp .cl .clj .cljs .cljc .edn .scm .rkt .ini .asm .s'.split(' '));

let blastImpactFn = null;
let blastImpactAttempted = false;

async function warmPostEditContracts() {
    const [, blastFn] = await Promise.all([
        warmAstSlopModule(),
        (async () => {
            if (blastImpactAttempted) return blastImpactFn;
            blastImpactAttempted = true;
            try {
                const mod = await import('../../../blast/blast.js');
                if (typeof mod?.computeSymbolPostEditImpact === 'function') blastImpactFn = mod.computeSymbolPostEditImpact;
            } catch (err) { if (process.env.PLEXER_DEBUG) console.warn(`[plexer] warm blast failed: ${err?.message ?? err}`); }
            return blastImpactFn;
        })(),
    ]);
    return { blastImpactFn: blastFn };
}

export function setPostEditImpactProviderForTest(fn) {
    blastImpactFn = typeof fn === 'function' ? fn : null;
    blastImpactAttempted = true;
}

export function resolveRepoRel(repoRoot, targetPath) {
    if (!repoRoot || !targetPath) return null;
    const absPath = resolve(isAbsolute(targetPath) ? targetPath : join(repoRoot, targetPath));
    const rel = normalizeRelFile(relative(resolve(repoRoot), absPath));
    return !isOutsideRelativePath(rel) ? { absPath, rel } : null;
}

const loadGraphForRepo = (repoRoot, opts) => (typeof opts?.getGraph === 'function' ? opts.getGraph(repoRoot) : loadGraphCached(contextDirFor(repoRoot)));
const readDiskLinesSafe = (p, repoRoot = null) => {
    try {
        if (!p) return null;
        if (repoRoot) {
            const absRepo = resolve(repoRoot), realRepo = tryRealpath(absRepo);
            const rel = normalizeRelFile(relative(absRepo, resolve(p)));
            const safe = realRepo && !isOutsideRelativePath(rel) ? resolveSafeRepoFile(absRepo, realRepo, rel, { maxBytes: 2 * 1024 * 1024 }) : null;
            return safe ? readFileSync(safe.realFile, 'utf8').split(/\r?\n/) : null;
        }
        return existsSync(p) ? readFileSync(p, 'utf8').split(/\r?\n/) : null;
    } catch { return null; }
};
export const getFileNodes = (g, rel) => g?._nodesByPath?.get(rel) ?? (g?.nodes ?? []).filter((n) => n.path === rel);

export const underPlexer = (dir, file) => {
    const absDir = resolve(dir), absFile = resolve(absDir, file);
    return isLexicallyWithin(contextDirFor(absDir), absFile) || isLexicallyWithin(join(absDir, 'plexer'), absFile);
};

export function editTargetsByPath(input, dir) {
    const out = new Map();
    const pushPath = (raw) => {
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        if (!trimmed) return;
        const abs = isAbsolute(trimmed) ? trimmed : join(dir, trimmed);
        if (!out.has(abs)) out.set(abs, null);
        return abs;
    };
    const direct = input?.tool_input?.file_path ?? input?.file_path;
    if (typeof direct === 'string' && direct.trim()) pushPath(direct);
    const patchText = String(
        input?.tool_input?.command
        ?? input?.tool_input?.cmd
        ?? input?.tool_input?.patch
        ?? input?.tool_input?.input
        ?? input?.toolCall?.args?.command
        ?? input?.toolCall?.args?.cmd
        ?? input?.toolCall?.args?.patch
        ?? input?.toolCall?.args?.input
        ?? '',
    );
    if (patchText) {
        let edits = null, before = [], after = [];
        const flush = () => {
            if (edits && (before.length || after.length)) edits.push({ old_string: before.join('\n'), new_string: after.join('\n') });
            before = []; after = [];
        };
        for (const line of patchText.split(/\r?\n/)) {
            const m = /^\*\*\*[ \t]+((?:Add|Update|Delete)[ \t]+File|Move[ \t]+to):[ \t]+(.+)$/.exec(line);
            if (m) {
                flush();
                const path = pushPath(m[2]);
                edits = null;
                if (path) {
                    if (!out.get(path)) out.set(path, { edits: [] });
                    if (/^(?:Update|Move)/.test(m[1])) edits = out.get(path).edits;
                }
            } else if (edits) {
                if (line.startsWith('-')) before.push(line.slice(1));
                else if (line.startsWith('+')) after.push(line.slice(1));
                else flush();
            }
        }
        flush();
    }
    return out;
}

export function editedFilePaths(input, dir) {
    return [...editTargetsByPath(input, dir).keys()];
}

export function editedFilePath(input, dir) {
    const direct = input?.tool_input?.file_path ?? input?.file_path;
    if (typeof direct === 'string' && direct.trim()) return direct;
    const all = editedFilePaths(input, dir);
    return all[0] ?? null;
}

export function recordFileEdit(dir, file, opts = {}) {
    const absDir = resolve(dir), absFile = file ? resolve(absDir, file) : '';
    if (!file || underPlexer(dir, file) || !isWithinRoot(absFile, absDir, { allowEqual: false })) return null;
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
    const token = randomUUID();
    if (!existsSync(dir) || !existsSync(contextDirFor(dir)) || !acquireLock(dir, token)) return false;
    try {
        patchStats(dir, { syncing: true });
        const child = spawn(process.execPath, [claudeScriptPath('sync-run.js'), dir, token], { detached: true, stdio: 'ignore' });
        if (child.pid) updateLockPid(dir, child.pid, token);
        child.unref();
        return true;
    } catch { patchStats(dir, { syncing: false }); releaseLock(dir, process.pid, token); return false; }
}

export function handleStop(_input, dir) {
    const ctxDir = contextDirFor(dir);
    if (!existsSync(dir) || !existsSync(ctxDir)) return;
    if (readStats(dir)?.dirty) { triggerBackgroundSync(dir); return; }
    if (isSqliteWiringDirty(ctxDir)) { try { flushWiringJsonIfDirty(ctxDir); } catch (err) { if (process.env.PLEXER_DEBUG) console.warn(`[plexer] wiring flush failed: ${err?.message ?? err}`); } }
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
    const allowSlashComment = !ext || (!HASH_COMMENT_EXTS.has(ext) && !DASH_COMMENT_EXTS.has(ext) && !SEMI_COMMENT_EXTS.has(ext));
    const isComment = (line) => {
        const t = String(line ?? '').trim();
        if (!t) return true;
        if (t.startsWith('//')) return allowSlashComment;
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

function computeTouchedLinesFromChunks(chunks, diskLines) {
    if (!chunks?.length) return [];
    const touched = new Set();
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

function invalidateSpansForEditChunks(seenSpans, key, chunks, diskLines) {
    if (!seenSpans || !key) return;
    if (!chunks?.length) { invalidateEditedSpans(seenSpans, key, 1); return; }
    let minChg = Infinity, maxChg = 0, hasDelta = false;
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

export function markEditMutationOnState(agyState) {
    if (agyState && typeof agyState === 'object') {
        Object.assign(agyState, {
            editedInPrompt: true, editSeq: (Number(agyState.editSeq) || 0) + 1,
            seenSearchKeys: [], lastBlockedSearchKey: null, blockedSearchKeys: [],
        });
    }
}

export function clearTurn0SeenKey(agyState, ...paths) {
    const targets = paths.filter(Boolean).map(normalizeRelFile);
    const keep = (k) => {
        const nk = normalizeRelFile(k);
        return !targets.some((t) => nk === t || nk.endsWith(`/${t}`) || t.endsWith(`/${nk}`));
    };
    if (agyState.turn0SeenKeys?.length) agyState.turn0SeenKeys = agyState.turn0SeenKeys.filter(keep);
    if (agyState.injectedPointers?.length) {
        agyState.injectedPointers = agyState.injectedPointers.filter((ptr) => keep(parsePointerSpan(ptr)?.file ?? ''));
    }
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

export const notifyFileEditedAsync = (fn, repoRoot, editedFile) => {
    if (typeof fn === 'function') (typeof setImmediate === 'function' ? setImmediate : (cb) => setTimeout(cb, 0))(() => { try { fn(repoRoot, editedFile); } catch { /* ignore */ } });
};

const MAX_ADVISORY_BYTES = 3200;
const OMITTED_ADVISORIES = '[plexer] More notices omitted. Run plexer diag and plexer blast --diff for details.';

export function fitAdvisories(text) {
    if (Buffer.byteLength(text) <= MAX_ADVISORY_BYTES) return text;
    // Keep indented caller lists with their headers. Drop impact summaries before diagnostics.
    const alerts = [], impacts = [];
    for (const block of text.split(/\n(?=\S)/)) {
        if (block === OMITTED_ADVISORIES) continue;
        if (block.startsWith('[plexer] post-edit impact for ')) impacts.push(block);
        else alerts.push(block);
    }
    let remaining = MAX_ADVISORY_BYTES - Buffer.byteLength(OMITTED_ADVISORIES);
    const kept = [];
    for (const block of [...alerts, ...impacts]) {
        const bytes = Buffer.byteLength(block) + 1;
        if (bytes <= remaining) {
            kept.push(block);
            remaining -= bytes;
        } else if (!kept.length) {
            kept.push(truncateUtf8Bytes(block, remaining - 1));
            break;
        }
    }
    return [...kept, OMITTED_ADVISORIES].join('\n');
}

export function appendPendingAdvisory(agyState, msg) {
    if (!msg || !agyState || typeof agyState !== 'object') return;
    const prior = agyState.pendingAdvisory;
    if (!prior?.includes(msg)) agyState.pendingAdvisory = fitAdvisories(prior ? prior + '\n' + msg : msg);
}

function extractEditDiffText(toolArgs) {
    const chunks = extractEditChunks(toolArgs);
    if (chunks.length) return chunks.map((c) => `${c.oldText}\n${c.newText}`).join('\n');
    const raw = toolArgs?.CodeContent ?? toolArgs?.Content ?? toolArgs?.content ?? '';
    return typeof raw === 'string' ? raw.slice(0, 8192) : '';
}

function makeDriftExcludePath(repoRoot, agyState, rel, prefix = '', { excludeSeen = true, excludeEdited = true } = {}) {
    const seen = (key, p) => agyState?.seenSpans?.[key]?.length && !invalidateSpanIfModified(agyState, key, resolve(repoRoot, p));
    const matchEdited = (p) => {
        const norm = normalizeRelFile(p);
        const prefixed = prefix ? normalizeRelFile(`${prefix}${norm}`) : '';
        const isSame = (e) => {
            const ep = normalizeRelFile(typeof e === 'string' ? e : (e?.path ?? ''));
            return Boolean(ep && (prefixed ? ep === prefixed : ep === norm));
        };
        return Boolean(agyState?.workingSet?.editedFiles?.some(isSame) || agyState?.editedFilesInSession?.some(isSame));
    };
    return (p) => p === rel
        || Boolean(excludeSeen && ((prefix && seen(`${prefix}${p}`, p)) || seen(p, p)))
        || Boolean(excludeEdited && matchEdited(p));
}

function markEmittedDriftForFile(agyState, absRoot, rel) {
    if (!agyState || typeof agyState !== 'object') return;
    agyState.emittedDriftFilesByRepo = agyState.emittedDriftFilesByRepo && typeof agyState.emittedDriftFilesByRepo === 'object' ? agyState.emittedDriftFilesByRepo : {};
    const list = Array.isArray(agyState.emittedDriftFilesByRepo[absRoot]) ? agyState.emittedDriftFilesByRepo[absRoot] : [];
    if (!list.includes(rel)) list.push(rel);
    agyState.emittedDriftFilesByRepo[absRoot] = list.slice(-40);
}

export function buildCrossArtifactDriftNudge(repoRoot, rel, agyState, { toolArgs = null, rawText = '', prefix = '', getGraph = null, touchedOnly = false } = {}) {
    const normRel = repoRoot && rel && agyState ? normalizeRelFile(rel) : '';
    const absRoot = normRel ? resolve(repoRoot) : '';
    if (!normRel || agyState.emittedDriftFilesByRepo?.[absRoot]?.includes(normRel)) return null;
    const graph = loadGraphForRepo(repoRoot, { getGraph });
    if (!graph) return null;
    const coupled = collectCoupledArtifacts(graph, [normRel], getFileNodes(graph, normRel).map((n) => n.id).filter(Boolean), {
        contextText: rawText || extractEditDiffText(toolArgs), maxItems: 3, touchedOnly, contextIsCommand: Boolean(rawText), excludePath: makeDriftExcludePath(repoRoot, agyState, normRel, prefix),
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
        const lines = lineCache.has(srcFile) ? lineCache.get(srcFile) : (lineCache.set(srcFile, readDiskLinesSafe(join(repoRoot, srcFile), repoRoot)), lineCache.get(srcFile));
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
        .map((c) => ({ target: c.path, relation: c.relation, kind: c.label, label: c.label, ...(c.exactContract ? { exactContract: true } : {}), ...(c.matchesContext ? { matchesContext: true } : {}), ...(c.touched ? { touched: true } : {}), ...(c.broadDoc ? { broadDoc: true } : {}) }));
    return { file: rel, symbols: targetSyms.map((n) => ({ name: n.name, kind: n.kind, span: n.span || '' })), callers, tests: tests.slice(0, 3), driftLinks };
}

const SIGNATURE_EDIT_LINE_RE = /^\s*(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|type|interface)\b|(?:async\s+)?function\s+\w+\s*\(|pub\s+(?:async\s+)?fn\s+|def\s+\w+\s*\()/i;

function runPostEditSyntaxAndSlopGuard({ repoRoot, editedFile, afterText, recon, touchedLines, graph, opts }) {
    const disabled = resolveHookMiddlewareCfg(repoRoot, opts).syntaxGuard === false;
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
    try { breaks = detectBreakingContracts(repoRoot, rel, before, afterText, graph); } catch (err) { if (process.env.PLEXER_DEBUG) console.warn(`[plexer] contract break check failed: ${err?.message ?? err}`); breaks = []; }
    return breaks;
}

function mergeImpactDriftLinks(graph, rel, impact, { contextText, excludePath, uneditedExcludePath = null, precomputedCoupled = null }) {
    const fileNodeIds = getFileNodes(graph, rel).map((n) => n.id).filter(Boolean);
    const editedIsTest = isTestPath(rel);
    const collectWith = (excludeFn, runtimeOnly = false) => {
        const coupled = precomputedCoupled
            ? precomputedCoupled.filter((c) => !excludeFn(c.path))
            : collectCoupledArtifacts(graph, [rel], fileNodeIds, { contextText, maxItems: 3, excludePath: excludeFn });
        const seen = new Set(), seenMigDirs = new Set(), merged = [];
        const migDirOf = (p) => /^((?:.*\/)?migrations?)\/\d+[^/]*\.sql$/i.exec(String(p ?? ''))?.[1]?.toLowerCase() ?? null;
        for (const c of coupled) {
            if (runtimeOnly && !c.isRuntime) continue;
            if (!seen.has(c.path)) {
                seen.add(c.path);
                const md = migDirOf(c.path);
                if (md) seenMigDirs.add(md);
                merged.push({ target: c.path, relation: c.relation, kind: c.label, label: c.label, ...(c.exactContract ? { exactContract: true } : {}), ...(c.matchesContext ? { matchesContext: true } : {}), ...(c.touched ? { touched: true } : {}), ...(c.broadDoc ? { broadDoc: true } : {}) });
            }
        }
        for (const d of impact.driftLinks ?? []) {
            const t = d.target || d.path;
            const isDoc = d.relation === 'doc_link' || d.label === 'doc' || d.kind === 'doc';
            if (runtimeOnly && isDoc) continue;
            const md = migDirOf(t);
            if (md && seenMigDirs.has(md)) continue;
            if (!isIgnoredTestDriftLink(editedIsTest, d.relation, d.kind) && t && !seen.has(t) && !excludeFn(t)) {
                seen.add(t);
                if (md) seenMigDirs.add(md);
                merged.push(d);
            }
        }
        return merged.slice(0, 3);
    };
    let merged = collectWith(excludePath, false);
    if (!merged.length && typeof uneditedExcludePath === 'function') {
        merged = collectWith(uneditedExcludePath, true);
    }
    return { ...impact, driftLinks: merged };
}

function fetchRawPostEditImpact({ graph, repoRoot, rel, agyState, toolArgs, touchedLines, symNames, opts, precomputedCoupled }) {
    const contextText = extractEditDiffText(toolArgs);
    const excludePath = makeDriftExcludePath(repoRoot, agyState, rel, opts.prefix || '', { excludeSeen: true });
    const uneditedExcludePath = makeDriftExcludePath(repoRoot, agyState, rel, opts.prefix || '', { excludeSeen: false });
    const provider = typeof opts.computeSymbolPostEditImpact === 'function' ? opts.computeSymbolPostEditImpact : blastImpactFn;
    let impact = null;
    if (provider) { try { impact = provider(graph, repoRoot, { file: rel, diffLines: touchedLines, symbols: symNames, limit: 5 }); } catch { impact = null; } }
    if (impact) return mergeImpactDriftLinks(graph, rel, impact, { contextText, excludePath, uneditedExcludePath, precomputedCoupled });
    const fallback = computeFallbackSymbolPostEditImpact(graph, repoRoot, { file: rel, diffLines: touchedLines, symbols: symNames, limit: 5, contextText, excludePath });
    if (!fallback.driftLinks.length) {
        fallback.driftLinks = collectCoupledArtifacts(graph, [rel], getFileNodes(graph, rel).map((n) => n.id).filter(Boolean), { contextText, maxItems: 3, excludePath: uneditedExcludePath })
            .filter((c) => c.isRuntime)
            .map((c) => ({ target: c.path, relation: c.relation, kind: c.label, label: c.label, ...(c.exactContract ? { exactContract: true } : {}), ...(c.matchesContext ? { matchesContext: true } : {}), ...(c.touched ? { touched: true } : {}), ...(c.broadDoc ? { broadDoc: true } : {}) }));
    }
    return fallback;
}

const DOC_DRIFT_TARGET_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;
const PURE_DOC_CONFIG_EDIT_RE = /\.(?:md|mdx|txt|rst|adoc|ini|cfg|conf|lock)$/i;

function isBenignInternalOrCompatEdit({ repoRoot, graph, rel, touchedLines, chunks, beforeText, afterText, hasSignatureEdit, hasException }) {
    if (hasException || hasSignatureEdit || !Array.isArray(chunks) || !chunks.length) return false;
    const eff = chunks.filter((c) => c && (c.oldText !== c.newText));
    if (!eff.length) return false;
    const addsGuard = eff.some((c) => /\b(?:throw|raise)\b/.test(c.newText) && !/\b(?:throw|raise)\b/.test(c.oldText));
    if (addsGuard) return false;

    const synthBefore = beforeText || eff.map((c) => c.oldText).join('\n');
    const synthAfter = (beforeText && afterText && beforeText !== afterText) ? afterText : eff.map((c) => c.newText).join('\n');
    const delta = diffCodeContractSnapshots(synthBefore, synthAfter, rel, { rootDir: repoRoot, skipBeforeDiskDeps: true });
    if (delta) return false;

    // 1. Strict single-expression backwards-compatible fallback alias (e.g., `a` -> `b ?? a` or `a || b`)
    const isCompatFallback = eff.every((c) => {
        const oldT = String(c.oldText ?? '').trim();
        const newT = String(c.newText ?? '').trim();
        if (!oldT || !newT || oldT === newT || oldT.includes('\n') || newT.includes('\n')) return false;
        const oldExpr = oldT.replace(/^(?:const|let|var)\s+[A-Za-z_]\w*\s*=\s*/, '').replace(/;\s*$/, '').trim();
        const newExpr = newT.replace(/^(?:const|let|var)\s+[A-Za-z_]\w*\s*=\s*/, '').replace(/;\s*$/, '').trim();
        if (!oldExpr || !newExpr) return false;
        return newExpr.startsWith(`${oldExpr} ?? `) || newExpr.endsWith(` ?? ${oldExpr}`)
            || newExpr.startsWith(`${oldExpr} || `) || newExpr.endsWith(` || ${oldExpr}`);
    });
    if (isCompatFallback) return true;

    // 2. Edit strictly inside non-exported private helper symbol(s) with no contract delta
    if (graph && rel && touchedLines?.length) {
        const touchedNodes = resolveEditedSymbolsFromGraph(graph, rel, touchedLines);
        if (touchedNodes.length > 0 && touchedNodes.every((n) => !n.exported)) {
            const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
            const hasExternalCaller = touchedNodes.some((n) => {
                const edges = graph._inEdges ? (graph._inEdges.get(n.id) ?? []) : (graph.edges ?? []).filter((e) => e.target === n.id);
                return edges.some((e) => {
                    const sp = byId.get(e.source)?.path ?? '';
                    return sp && sp !== rel && !isTestPath(sp);
                });
            });
            if (!hasExternalCaller) return true;
        }
    }
    return false;
}

function resolveFilteredPostEditImpact(ctx) {
    const { graph, repoRoot, absRoot, rel, agyState, chunks, hasException, opts, touchedLines, beforeText, afterText } = ctx;
    if (!graph) return null;
    if (!hasException && PURE_DOC_CONFIG_EDIT_RE.test(String(rel ?? ''))) return null;
    const hasSignatureEdit = chunks.some((c) => { if (!c.oldText || c.oldText === c.newText) return false; const d = diffChunkLines(c.oldText, c.newText); return [...d.changedOld, ...d.changedNew].some((l) => SIGNATURE_EDIT_LINE_RE.test(l)); }), impactKey = `${absRoot}::${rel}`;
    const evidenceKey = hasSignatureEdit ? `${impactKey}::${createHash('sha256').update(JSON.stringify(chunks)).digest('hex').slice(0, 16)}` : impactKey;
    if (!hasException && agyState?.emittedImpactKeys?.includes(evidenceKey)) return null;
    const benignInternal = isBenignInternalOrCompatEdit({ repoRoot, graph, rel, touchedLines, chunks, beforeText, afterText, hasSignatureEdit, hasException });
    if (benignInternal) return null;
    const mwCfg = resolveHookMiddlewareCfg(repoRoot, opts);
    const hubMinCallers = Number(opts.postEditHubMinCallers ?? opts.envFlags?.postEditHubMinCallers ?? mwCfg.postEditHubMinCallers ?? 3);
    const rawImpact = fetchRawPostEditImpact(ctx);
    const keepDocDrift = (d) => !(d && (d.label === 'doc' || d.kind === 'doc' || DOC_DRIFT_TARGET_RE.test(String(d.target ?? '')))) || !d.broadDoc || Boolean(d.exactContract || d.matchesContext || hasSignatureEdit || hasException);
    const structuralDrift = (rawImpact.driftLinks ?? []).filter((d) => keepDocDrift(d) && !(opts.touchedOnly && !hasSignatureEdit && !hasException && isUntouchedReference(d)));
    const batchEdited = opts?.batchEditedFiles instanceof Set ? opts.batchEditedFiles : null;
    const promptEdited = Array.isArray(agyState?.editedFilesInPrompt) ? new Set(agyState.editedFilesInPrompt) : null;
    const isAlreadyUpdatedCaller = (c) => {
        const cp = normalizeRelFile(c?.path ?? c?.file ?? '');
        if (!cp || cp === rel) return false;
        const scopedKey = `${absRoot}::${cp}`;
        return Boolean(batchEdited?.has(cp) || promptEdited?.has(scopedKey));
    };
    const untouchedCallers = (rawImpact.callers ?? []).filter((c) => !isAlreadyUpdatedCaller(c));
    const impact = (structuralDrift.length === (rawImpact.driftLinks?.length ?? 0) && untouchedCallers.length === (rawImpact.callers?.length ?? 0))
        ? rawImpact
        : { ...rawImpact, callers: untouchedCallers, driftLinks: structuralDrift };
    const callerCount = impact.callers?.length ?? 0, hasTests = (impact.tests?.length ?? 0) > 0, hasDrift = structuralDrift.length > 0;
    const rawCallerCount = rawImpact.callers?.length ?? 0;
    const isHighFanInHub = rawCallerCount >= hubMinCallers && callerCount > 0;
    if (!(hasDrift || isHighFanInHub || (hasSignatureEdit && (callerCount > 0 || hasTests)) || (hasTests && hasException))) return null;
    if (agyState && typeof agyState === 'object') agyState.emittedImpactKeys = [...new Set([...(agyState.emittedImpactKeys ?? []), impactKey, evidenceKey])].slice(-64);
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

function mergeRuntimeDriftIntoImpact(impact, runtimeDriftFindings) {
    if (!Array.isArray(runtimeDriftFindings) || !runtimeDriftFindings.length) {
        return { enrichedImpact: impact, standaloneDrift: [] };
    }
    const byPath = new Map();
    for (const f of runtimeDriftFindings) {
        if (!f?.artifactPath || !f.staleRefs?.length) continue;
        const compact = f.staleRefs.slice(0, 1).map(compactStaleRef).filter(Boolean);
        if (compact.length) byPath.set(f.artifactPath, { ...f, compact });
    }
    if (!byPath.size) return { enrichedImpact: impact, standaloneDrift: [] };
    if (!impact?.driftLinks?.length) return { enrichedImpact: impact, standaloneDrift: runtimeDriftFindings };
    const nextLinks = impact.driftLinks.map((d) => {
        const target = d.target || d.path;
        const hit = target ? byPath.get(target) : null;
        return hit ? { ...d, staleRefs: hit.compact } : d;
    });
    return { enrichedImpact: { ...impact, driftLinks: nextLinks }, standaloneDrift: [] };
}

function assemblePostEditAdvisory({ rel, impact, astFindings, contractBreaks, runtimeDriftFindings, lspLine, radarLine, maxBytes }) {
    const { enrichedImpact, standaloneDrift } = mergeRuntimeDriftIntoImpact(impact, runtimeDriftFindings);
    const contractLine = contractBreaks.length ? formatContractBreaks(contractBreaks, { maxBytes: Math.min(420, maxBytes) }) : null;
    const runtimeDriftLine = standaloneDrift.length ? formatImmediateRuntimeDrift(standaloneDrift, { maxBytes: Math.min(175, maxBytes) }) : null;
    const prefixLines = [contractLine, runtimeDriftLine, lspLine, radarLine].filter(Boolean);
    const confTag = formatPostEditConfidenceTag(rel, enrichedImpact, contractBreaks);
    if (!prefixLines.length) {
        const raw = formatPostEditImpactAdvisory(rel, enrichedImpact, astFindings, { maxBytes });
        return { advisory: attachConfidenceTagToImpact(raw, confTag, maxBytes), impact: enrichedImpact, astFindings, contractBreaks };
    }
    const prefixBlock = prefixLines.join('\n'), remBytes = maxBytes - Buffer.byteLength(prefixBlock, 'utf8') - 1;
    const rawBase = remBytes >= 80 ? formatPostEditImpactAdvisory(rel, enrichedImpact, astFindings, { maxBytes: remBytes }) : null;
    const baseAdvisory = attachConfidenceTagToImpact(rawBase, confTag, remBytes);
    return { advisory: baseAdvisory ? `${prefixBlock}\n${baseAdvisory}` : prefixBlock, impact: enrichedImpact, astFindings, contractBreaks };
}

export function buildPostEditGuardAdvisory(repoRoot, editedFile, rel, agyState, toolArgs = null, opts = {}) {
    return analyzeEdit({ repoRoot, editedFile, rel, agyState, toolArgs, opts, chunks: extractEditChunks(toolArgs) });
}

function analyzeEdit({ repoRoot, editedFile, rel, agyState, toolArgs, opts, chunks, diskLines, trackEdit = false }) {
    const pureComment = isPureCommentOrWhitespaceEdit(chunks, editedFile);
    const touchesBlockDelim = pureComment && chunks.some((c) => {
        const d = diffChunkLines(c.oldText, c.newText);
        return [...d.changedOld, ...d.changedNew].some((l) => l.includes('/*') || l.includes('*/'));
    });
    if (pureComment && !touchesBlockDelim) {
        if (trackEdit) {
            let symbol = null;
            try {
                const lines = computeTouchedLinesFromChunks(chunks, diskLines);
                if (lines.length) symbol = resolveEditedSymbolsFromGraph(loadGraphForRepo(repoRoot, opts), rel, lines)[0]?.name;
            } catch { /* Keep the file in the working set even without symbols. */ }
            recordWorkingSetEdit(agyState, rel, symbol);
        }
        return { advisory: null, impact: null, astFindings: [], contractBreaks: [] };
    }
    if (!blastImpactAttempted && opts.warmContracts !== false) setImmediate(() => { void warmPostEditContracts(); });

    if (diskLines === undefined) diskLines = readDiskLinesSafe(editedFile, repoRoot);
    const absRoot = resolve(repoRoot), afterText = diskLines ? diskLines.join('\n') : '';
    const touchedLines = computeTouchedLinesFromChunks(chunks, diskLines);
    const graph = loadGraphForRepo(repoRoot, opts);
    const symNames = resolveEditedSymbolsFromGraph(graph, rel, touchedLines).map((n) => n.name);
    if (trackEdit) recordWorkingSetEdit(agyState, rel, symNames[0]);
    const recon = afterText ? reconstructBeforeTextFromChunks(afterText, chunks) : { noOp: false, beforeText: null };

    const astFindings = runPostEditSyntaxAndSlopGuard({ repoRoot, editedFile, afterText, recon, touchedLines, graph, opts });
    if (touchesBlockDelim) {
        const syntaxOnly = astFindings.filter((f) => f.rule === 'syntax_error');
        return { advisory: formatPostEditImpactAdvisory(rel, null, syntaxOnly, { maxBytes: opts.maxBytes ?? 780 }), impact: null, astFindings: syntaxOnly, contractBreaks: [] };
    }

    const contractBreaks = detectPostEditContractBreaks({ repoRoot, rel, chunks, afterText, recon, graph, pureComment });
    if (contractBreaks.length && agyState && opts.contractTask) rememberContractChecks(agyState, absRoot, contractBreaks, opts.contractTask);
    const hasException = astFindings.length > 0 || contractBreaks.length > 0;
    const beforeForDrift = afterText ? reconstructBeforeTextForContracts(afterText, chunks, recon) : null;
    const precomputedCoupled = graph
        ? collectCoupledArtifacts(graph, [rel], getFileNodes(graph, rel).map((n) => n.id).filter(Boolean), {
            contextText: extractEditDiffText(toolArgs), maxItems: 32,
            excludePath: makeDriftExcludePath(repoRoot, agyState, rel, opts.prefix || '', { excludeSeen: false, excludeEdited: false }),
            includeAllMigrations: true,
        })
        : null;
    const impact = resolveFilteredPostEditImpact({ graph, repoRoot, absRoot, rel, agyState, toolArgs, touchedLines, symNames, chunks, hasException, opts, beforeText: beforeForDrift, afterText, precomputedCoupled });
    let runtimeDriftFindings = [];
    if (graph && beforeForDrift && afterText) {
        const uncappedCoupled = (precomputedCoupled ?? []).map((c) => ({ target: c.path, relation: c.relation, kind: c.label, label: c.label }));
        const verifyLinks = uncappedCoupled.length ? uncappedCoupled : (impact?.driftLinks ?? []);
        if (verifyLinks.length) {
            runtimeDriftFindings = rememberRuntimeDriftChecks(agyState, absRoot, {
                file: rel, beforeText: beforeForDrift, afterText, driftLinks: verifyLinks, task: opts.contractTask || null,
            }) ?? [];
        }
    }
    const editedSyms = impact?.symbols?.map((s) => s.name).filter(Boolean) ?? symNames;
    const radarLine = recordWorkingCapsuleAndConflicts({ repoRoot, rel, editedSyms, contractBreaks, impact, graph, opts });
    const lspLine = collectPostEditLspAdvisory({ repoRoot, absRoot, rel, afterText, agyState, touchedLines, opts });
    return assemblePostEditAdvisory({ rel, impact, astFindings, contractBreaks, runtimeDriftFindings, lspLine, radarLine, maxBytes: opts.maxBytes ?? 780 });
}

export function recordSessionEditedFiles(agyState, relFiles, prefix = '', repoRoot = '') {
    if (!agyState || typeof agyState !== 'object' || !Array.isArray(relFiles) || !relFiles.length) return;
    const prev = Array.isArray(agyState.editedFilesInSession) ? agyState.editedFilesInSession : [];
    const next = [...prev];
    const promptPrev = Array.isArray(agyState.editedFilesInPrompt) ? agyState.editedFilesInPrompt : [];
    const promptNext = [...promptPrev];
    const absRoot = repoRoot ? resolve(repoRoot) : '';
    for (const rel of relFiles) {
        if (!rel) continue;
        const entry = prefix ? `${prefix}${rel}` : rel;
        if (!next.includes(entry)) next.push(entry);
        const promptEntry = absRoot ? `${absRoot}::${normalizeRelFile(rel)}` : entry;
        if (!promptNext.includes(promptEntry)) promptNext.push(promptEntry);
    }
    agyState.editedFilesInSession = next.slice(-64);
    agyState.editedFilesInPrompt = promptNext.slice(-64);
}

export function applyEditedFileGuard({ agyState, repoRoot, absEdited, rel, prefix = '', toolArgs = null, opts = {}, clearTrackers = false, recordSwarm = false }) {
    markEditMutationOnState(agyState);
    let advisory = null;
    if (rel) {
        recordSessionEditedFiles(agyState, [rel], prefix, repoRoot);
        const chunks = extractEditChunks(toolArgs);
        const diskLines = readDiskLinesSafe(absEdited, repoRoot);
        const key = `${prefix}${rel}`;
        invalidateSpansForEditChunks(agyState.seenSpans, key, chunks, diskLines);
        clearTurn0SeenKey(agyState, rel, key);
        if (clearTrackers) {
            for (const mk of ['fileSliceCounts', 'lastFileReadEnd']) { delete agyState[mk]?.[rel]; delete agyState[mk]?.[key]; }
            clearReadWarnings(agyState, key);
            if (prefix) clearReadWarnings(agyState, rel);
        }
        advisory = analyzeEdit({
            repoRoot, editedFile: absEdited, rel, agyState, toolArgs, opts: { ...opts, prefix }, chunks, diskLines, trackEdit: true,
        }).advisory;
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

export function clearFailedEditSpans(agyState, repoRoot, targetPath, prefix = '', clearBlockedKeys = false) {
    const loc = repoRoot && targetPath && !isIgnoredTouchedPath(targetPath, repoRoot) ? resolveRepoRel(repoRoot, targetPath) : null;
    if (!loc) return;
    invalidateEditedSpans(agyState.seenSpans, `${prefix}${loc.rel}`, 1);
    if (prefix) invalidateEditedSpans(agyState.seenSpans, loc.rel, 1);
    clearTurn0SeenKey(agyState, loc.rel, `${prefix}${loc.rel}`);
    if (clearBlockedKeys) {
        clearReadWarnings(agyState, loc.rel);
        if (prefix) clearReadWarnings(agyState, prefix + loc.rel);
    }
}
