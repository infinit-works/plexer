import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { loadGraphCached } from '../context/graph-store.js';
import { ensureFreshGraph } from '../graph/refresh.js';
import { checkSyntaxDelta, warmAstGuardGrammars } from '../graph/ast-guard.js';
import { diagnosticFingerprint, filterDeltaDiagnostics } from '../lsp/format.js';
import { runImpactTests } from '../test-runner/impact-test.js';
import { isFileLikeNode, tryLstatSync, tryRealpath, tryUnlinkSync, writeFileAtomic } from '../util/fs.js';
import { qualifiedName } from '../util/graph-types.js';
import { contextDirFor } from '../util/paths.js';
import { isHiddenDotPath, isOutsideRelativePath, isSensitivePath, parseNodeSpan, resolveSafeRepoFile } from '../util/spans.js';

let rollbackSeq = 0;

function writeBytesAtomic(absPath, content) {
    const tmp = `${absPath}.plexer-rb-${process.pid}-${Date.now()}-${++rollbackSeq}`;
    try {
        writeFileSync(tmp, content);
        renameSync(tmp, absPath);
    } catch (err) {
        tryUnlinkSync(tmp);
        throw err;
    }
}

const normalizeRel = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

const PATCH_MODE_ALIASES = Object.freeze({
    replace: 'replace',
    delete: 'delete',
    'insert-before': 'insertBefore',
    insertbefore: 'insertBefore',
    insert_before: 'insertBefore',
    'insert-after': 'insertAfter',
    insertafter: 'insertAfter',
    insert_after: 'insertAfter',
});

function resolvePatchMode(spec) {
    if (spec?.mode !== undefined && spec?.mode !== null && spec?.mode !== '') {
        const mode = PATCH_MODE_ALIASES[String(spec.mode).trim().toLowerCase()];
        return mode ? { mode } : { error: `Invalid patch mode "${spec.mode}". Expected replace, insert-before, insert-after, or delete.` };
    }
    return { mode: spec?.delete ? 'delete' : (spec?.insertBefore ? 'insertBefore' : (spec?.insertAfter ? 'insertAfter' : 'replace')) };
}

async function readPreEditLspBaseline(lspPool, absRoot, rel, forceRun, timeoutMs) {
    const cached = typeof lspPool.getCachedDiagnostics === 'function' ? lspPool.getCachedDiagnostics(absRoot, rel) : null;
    const hasUpdated = cached?.updatedAt === undefined ? Boolean(cached?.warm) : cached.updatedAt > 0;
    if (cached?.warm && (hasUpdated || !forceRun)) {
        return { hasBaseline: hasUpdated, fingerprints: (cached.diagnostics ?? []).map(diagnosticFingerprint) };
    }
    if (!forceRun || typeof lspPool.runDiagnostics !== 'function') {
        return { hasBaseline: false, fingerprints: [] };
    }
    try {
        const res = await lspPool.runDiagnostics(absRoot, { file: rel, preferLsp: true, timeoutMs });
        return { hasBaseline: Boolean(res && res.source !== 'none'), fingerprints: (res?.diagnostics ?? []).map(diagnosticFingerprint) };
    } catch {
        return { hasBaseline: false, fingerprints: [] };
    }
}

async function openPatchLspSession(absRoot, targets, opts) {
    if (opts.dryRun || (!opts.lspPool && !opts.strictLsp && !opts.lsp)) return null;
    let tempPool = null;
    const lspPool = opts.lspPool ?? (tempPool = (await import('../lsp/pool.js')).createLspPool());
    const forceRun = Boolean(opts.lsp || opts.strictLsp);
    const timeoutMs = opts.lspTimeoutMs ?? (forceRun ? 5000 : 800);
    const beforeByRel = new Map();
    try {
        for (const t of targets) {
            beforeByRel.set(t.rel, await readPreEditLspBaseline(lspPool, absRoot, t.rel, forceRun, timeoutMs));
        }
    } catch {
        if (tempPool) await tempPool.shutdownAll();
        return null;
    }
    return { lspPool, tempPool, forceRun, timeoutMs, beforeByRel };
}

async function readPostEditLspDiags(session, absRoot, target, notified) {
    const { lspPool, forceRun, timeoutMs } = session;
    if (!notified?.warm && !forceRun) return [];
    if (typeof lspPool.runDiagnostics === 'function') {
        try {
            const res = await lspPool.runDiagnostics(absRoot, { file: target.rel, preferLsp: true, timeoutMs });
            if (Array.isArray(res?.diagnostics)) return res.diagnostics;
        } catch { /* fall through to cache */ }
    }
    const cached = typeof lspPool.getCachedDiagnostics === 'function' ? lspPool.getCachedDiagnostics(absRoot, target.rel) : null;
    return cached?.diagnostics ?? [];
}

async function collectPostEditLspDelta(session, absRoot, targets) {
    if (!session) return [];
    const { lspPool } = session;
    const notifiedByRel = new Map();
    for (const t of targets) {
        const notified = typeof lspPool.notifyFileChanged === 'function'
            ? lspPool.notifyFileChanged(absRoot, t.rel, t.afterText, { save: true })
            : { warm: false };
        notifiedByRel.set(t.rel, notified);
    }
    const delta = [];
    for (const t of targets) {
        const pre = session.beforeByRel.get(t.rel) ?? { hasBaseline: false, fingerprints: [] };
        const notified = notifiedByRel.get(t.rel) ?? { warm: false };
        const afterDiags = await readPostEditLspDiags(session, absRoot, t, notified);
        const filtered = filterDeltaDiagnostics(afterDiags, {
            beforeFingerprints: pre.fingerprints.length > 0 ? pre.fingerprints : null,
            touchedLines: pre.hasBaseline ? null : t.touchedLines,
            relFile: t.rel,
        });
        for (const d of filtered) delta.push(d);
    }
    return delta;
}

function maybeRollbackForLspGuard(lspDiagnostics, opts, files, session, absRoot) {
    if (!opts.strictLsp) return null;
    const errors = lspDiagnostics.filter((d) => d.severity === 'error');
    if (errors.length === 0) return null;
    const restoreErrors = restoreStagedFiles(files);
    if (session && typeof session.lspPool.notifyFileChanged === 'function') {
        for (const f of files) {
            try { session.lspPool.notifyFileChanged(absRoot, f.rel, f.beforeText, { save: true }); }
            catch { /* best effort */ }
        }
    }
    const first = errors[0];
    const loc = first ? `${first.file || 'file'}:L${first.line || 1}` : '';
    const msg = first ? String(first.message || '').replace(/\s+/g, ' ').trim() : '';
    const warn = restoreErrors.length ? ` Restore warnings: ${restoreErrors.join('; ')}` : '';
    return {
        ok: false,
        error: `LSP guard rejected edit (${errors.length} new error(s)${loc ? `: ${loc} ${msg}` : ''}); rolled back.${warn}`,
        lspDiagnostics,
        rolledBack: true,
    };
}

async function closePatchLspSession(session) {
    if (!session?.tempPool) return;
    const pool = session.tempPool;
    session.tempPool = null;
    await pool.shutdownAll();
}

function parsePatchSpec(spec) {
    const raw = String(spec || '').trim();
    const colon = raw.lastIndexOf(':');
    if (colon <= 0) return { error: `Invalid patch target "${spec}". Expected <file:symbol> or <file:Lx-Ly>.` };
    const filePart = raw.slice(0, colon).trim();
    const targetPart = raw.slice(colon + 1).trim();
    const rangeM = /^L?(\d+)(?:-L?(\d+))?$/i.exec(targetPart);
    if (rangeM) {
        const start = Number(rangeM[1]);
        const end = rangeM[2] ? Number(rangeM[2]) : start;
        return start < 1 || end < start ? { error: `Invalid line range in "${spec}".` } : { filePart, mode: 'range', start, end };
    }
    return targetPart ? { filePart, mode: 'symbol', symbol: targetPart } : { error: `Missing symbol or range in "${spec}".` };
}

export function resolvePatchTargetFile(absRoot, realRoot, graph, filePart) {
    const relCandidate = isAbsolute(filePart) ? relative(absRoot, filePart) : filePart;
    const direct = resolve(absRoot, relCandidate);
    const directRel = relative(absRoot, direct);
    if (isOutsideRelativePath(directRel)) return { error: `Refusing to edit file outside repository root: ${filePart}` };
    if (isSensitivePath(directRel) || isHiddenDotPath(directRel)) return { error: `Refusing to edit sensitive or hidden path: ${filePart}` };
    const lst = tryLstatSync(direct);
    if (lst) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, relCandidate);
        if (!safe) return { error: lst.isDirectory() ? `Refusing to edit directory: ${filePart}` : `Refusing to edit unsafe or sensitive path: ${filePart}` };
        return { rel: normalizeRel(safe.rel), abs: safe.realFile };
    }
    if (!graph?.nodes?.length) return { error: `File not found: ${filePart}` };
    const norm = normalizeRel(directRel);
    const matches = [...new Set(graph.nodes.map((n) => normalizeRel(n.path || n.file)).filter(Boolean))].filter((f) => f === norm || f.endsWith(`/${norm}`));
    if (matches.length === 1) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, matches[0]);
        return safe ? { rel: normalizeRel(safe.rel), abs: safe.realFile } : { error: `Refusing to edit unsafe or non-regular file: ${matches[0]}` };
    }
    return { error: matches.length > 1 ? `Ambiguous file "${filePart}" matches: ${matches.slice(0, 5).join(', ')}` : `File not found: ${filePart}` };
}

function resolveTargetLineRange(parsed, graph, rel, lineCount) {
    let start = parsed.start;
    let end = parsed.end;
    let symbolName = null;
    if (parsed.mode === 'symbol') {
        const q = parsed.symbol.toLowerCase();
        const exact = (graph?.nodes ?? []).filter((n) => {
            if (normalizeRel(n.path || n.file) !== rel || isFileLikeNode(n)) return false;
            const name = String(n.name || '').toLowerCase();
            const qual = String(qualifiedName(n) || n.name || '').toLowerCase();
            return name === q || qual === q || qual.endsWith(`.${q}`) || qual.endsWith(`:${q}`);
        });
        if (exact.length === 0) return { error: `Symbol "${parsed.symbol}" not found in ${rel}.` };
        if (exact.length > 1) return { error: `Symbol "${parsed.symbol}" is ambiguous in ${rel}: ${exact.map((n) => `${n.name} (${n.span})`).join(', ')}. Specify <file:Lx-Ly>.` };
        const sp = parseNodeSpan(exact[0]);
        if (!sp?.start) return { error: `Symbol "${parsed.symbol}" has no line span.` };
        start = sp.start;
        end = Math.max(sp.start, sp.end ?? sp.start);
        symbolName = exact[0].name;
    }
    if (start < 1 || end > lineCount) return { error: `Range L${start}-L${end} out of bounds for ${rel} (${lineCount} lines).` };
    return { start, end, symbolName };
}

function formatCompactPatchDiff(rel, start, end, oldLines, newLines) {
    return [
        `--- ${rel}:L${start}-L${end} (${oldLines.length}L -> ${newLines.length}L)`,
        ...oldLines.slice(0, 12).map((l) => `- ${l}`),
        ...(oldLines.length > 12 ? [`- … (+${oldLines.length - 12} removed lines)`] : []),
        ...newLines.slice(0, 16).map((l) => `+ ${l}`),
        ...(newLines.length > 16 ? [`+ … (+${newLines.length - 16} added lines)`] : []),
    ].join('\n');
}

function splicePatchLines(lines, range, mode, replacementLines) {
    const nextLines = [...lines];
    if (mode === 'replace') nextLines.splice(range.start - 1, range.end - range.start + 1, ...replacementLines);
    else if (mode === 'delete') nextLines.splice(range.start - 1, range.end - range.start + 1);
    else if (mode === 'insertBefore') nextLines.splice(range.start - 1, 0, ...replacementLines);
    else nextLines.splice(range.end, 0, ...replacementLines);
    return nextLines;
}

export async function applyPlexerPatch(rootDir, targetSpec, opts = {}) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const parsed = parsePatchSpec(targetSpec);
    if (parsed.error) return { ok: false, error: parsed.error };
    const ctxDir = opts.contextDir ? resolve(opts.contextDir) : contextDirFor(absRoot);
    const graph = opts.graph ?? loadGraphCached(ctxDir);
    const fileRes = resolvePatchTargetFile(absRoot, realRoot, graph, parsed.filePart);
    if (fileRes.error) return { ok: false, error: fileRes.error };

    const originalBytes = readFileSync(fileRes.abs);
    const beforeText = originalBytes.toString('utf8');
    const eol = beforeText.includes('\r\n') ? '\r\n' : '\n';
    const hadTrailingNewline = beforeText.endsWith('\n');
    const lines = beforeText.split(/\r?\n/);
    if (hadTrailingNewline && lines[lines.length - 1] === '') lines.pop();

    const range = resolveTargetLineRange(parsed, graph, fileRes.rel, lines.length);
    if (range.error) return { ok: false, error: range.error };

    const modeRes = resolvePatchMode(opts);
    if (modeRes.error) return { ok: false, error: modeRes.error };
    const { mode } = modeRes;
    const replacementLines = mode === 'delete' ? [] : String(opts.body ?? '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    const oldSlice = lines.slice(range.start - 1, range.end);
    const nextLines = splicePatchLines(lines, range, mode, replacementLines);
    const afterText = nextLines.join(eol) + (hadTrailingNewline || nextLines.length > 0 ? eol : '');

    if (!opts.skipSyntaxGuard) {
        const guard = await checkSyntaxDelta(fileRes.abs, beforeText, afterText);
        if (!guard.ok) {
            return {
                ok: false,
                error: `AST syntax guard rejected patch on ${fileRes.rel}: introduced ${guard.delta} syntax error(s) near L${guard.firstErrorLine ?? range.start}${guard.firstErrorSnippet ? ` ("${guard.firstErrorSnippet}")` : ''}.`,
                syntaxGuard: guard,
            };
        }
    }

    const removedLines = mode === 'insertBefore' || mode === 'insertAfter' ? [] : oldSlice;
    let refreshWarning = null;
    let lspDiagnostics = [];
    if (!opts.dryRun) {
        const postStart = mode === 'insertAfter' ? range.end + 1 : range.start;
        const postEnd = replacementLines.length > 0 ? postStart + replacementLines.length - 1 : Math.max(1, postStart);
        const lspTarget = [{
            rel: fileRes.rel, abs: fileRes.abs, originalBytes, beforeText, afterText, touchedLines: [[postStart, postEnd]],
        }];
        let lspSession = null;
        try {
            lspSession = await openPatchLspSession(absRoot, lspTarget, opts);
            writeFileAtomic(fileRes.abs, afterText);
            lspDiagnostics = await collectPostEditLspDelta(lspSession, absRoot, lspTarget);
            const lspRejection = maybeRollbackForLspGuard(lspDiagnostics, opts, lspTarget, lspSession, absRoot);
            if (lspRejection) return lspRejection;
        } finally {
            await closePatchLspSession(lspSession);
        }
        refreshWarning = await refreshGraphBestEffort(absRoot, ctxDir, opts);
    }
    return {
        ok: true, dryRun: Boolean(opts.dryRun), file: fileRes.rel, symbol: range.symbolName, mode,
        oldSpan: `L${range.start}-L${range.end}`, linesRemoved: removedLines.length, linesAdded: replacementLines.length,
        diff: formatCompactPatchDiff(fileRes.rel, range.start, range.end, removedLines, replacementLines),
        ...(lspDiagnostics.length > 0 ? { lspDiagnostics } : {}),
        ...(refreshWarning ? { refreshWarning } : {}),
    };
}

function planSingleOpSplice(op, opIndex, range) {
    const modeRes = resolvePatchMode(op);
    if (modeRes.error) return { error: modeRes.error };
    const { mode } = modeRes;
    const replacementLines = mode === 'delete' ? [] : String(op.body ?? '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    let pos;
    let deleteCount;
    if (mode === 'replace' || mode === 'delete') {
        pos = range.start - 1;
        deleteCount = range.end - range.start + 1;
    } else if (mode === 'insertBefore') {
        pos = range.start - 1;
        deleteCount = 0;
    } else {
        pos = range.end;
        deleteCount = 0;
    }
    return { opIndex, mode, start: range.start, end: range.end, symbolName: range.symbolName, pos, deleteCount, replacementLines };
}

function detectOverlappingPlans(rel, plans) {
    for (let i = 0; i < plans.length; i++) {
        const a = plans[i];
        const aEnd = a.pos + a.deleteCount;
        for (let j = i + 1; j < plans.length; j++) {
            const b = plans[j];
            const bEnd = b.pos + b.deleteCount;
            if (a.deleteCount > 0 && b.deleteCount > 0 && a.pos < bEnd && b.pos < aEnd) {
                return `Overlapping patch operations on ${rel}: L${a.start}-L${a.end} overlaps L${b.start}-L${b.end}.`;
            }
            if (a.deleteCount > 0 && b.deleteCount === 0 && b.pos > a.pos && b.pos < aEnd) {
                return `Patch insert on ${rel} lands inside replaced/deleted span L${a.start}-L${a.end}.`;
            }
            if (b.deleteCount > 0 && a.deleteCount === 0 && a.pos > b.pos && a.pos < bEnd) {
                return `Patch insert on ${rel} lands inside replaced/deleted span L${b.start}-L${b.end}.`;
            }
        }
    }
    return null;
}

function restoreStagedFiles(files) {
    const errors = [];
    for (let i = files.length - 1; i >= 0; i--) {
        const f = files[i];
        try {
            writeBytesAtomic(f.abs, f.originalBytes);
        } catch (err) {
            errors.push(`${f.rel}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return errors;
}

function stagePatchOperations(absRoot, realRoot, graph, ops) {
    const stagedByAbs = new Map();
    const stagedFiles = [];

    for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        if (!op || typeof op !== 'object') {
            return { error: `Invalid patch operation at index ${i}.` };
        }
        const parsed = parsePatchSpec(op.target);
        if (parsed.error) return { error: parsed.error };
        const fileRes = resolvePatchTargetFile(absRoot, realRoot, graph, parsed.filePart);
        if (fileRes.error) return { error: fileRes.error };

        let staged = stagedByAbs.get(fileRes.abs);
        if (!staged) {
            const originalBytes = readFileSync(fileRes.abs);
            const beforeText = originalBytes.toString('utf8');
            const eol = beforeText.includes('\r\n') ? '\r\n' : '\n';
            const hadTrailingNewline = beforeText.endsWith('\n');
            const origLines = beforeText.split(/\r?\n/);
            if (hadTrailingNewline && origLines[origLines.length - 1] === '') origLines.pop();
            staged = {
                rel: fileRes.rel,
                abs: fileRes.abs,
                originalBytes,
                beforeText,
                afterText: beforeText,
                eol,
                hadTrailingNewline,
                origLines,
                plans: [],
            };
            stagedByAbs.set(fileRes.abs, staged);
            stagedFiles.push(staged);
        }

        const range = resolveTargetLineRange(parsed, graph, staged.rel, staged.origLines.length);
        if (range.error) return { error: range.error };
        const plan = planSingleOpSplice(op, i, range);
        if (plan.error) return { error: plan.error };
        staged.plans.push(plan);
    }

    return { stagedFiles };
}

function buildStagedPatchDiffs(stagedFiles) {
    const fileSummaries = [];
    const opSummaries = [];

    for (const f of stagedFiles) {
        const overlapErr = detectOverlappingPlans(f.rel, f.plans);
        if (overlapErr) return { error: overlapErr };

        const sortedPlans = [...f.plans].sort((a, b) =>
            b.pos - a.pos
            || (b.deleteCount > 0 ? 1 : 0) - (a.deleteCount > 0 ? 1 : 0)
            || b.opIndex - a.opIndex,
        );

        const nextLines = [...f.origLines];
        for (const p of sortedPlans) {
            nextLines.splice(p.pos, p.deleteCount, ...p.replacementLines);
        }
        f.afterText = nextLines.join(f.eol) + (f.hadTrailingNewline || nextLines.length > 0 ? f.eol : '');

        let linesRemoved = 0;
        let linesAdded = 0;
        const diffs = [];
        const symbols = [];
        for (const p of f.plans) {
            const oldSlice = p.deleteCount > 0 ? f.origLines.slice(p.pos, p.pos + p.deleteCount) : [];
            linesRemoved += oldSlice.length;
            linesAdded += p.replacementLines.length;
            if (p.symbolName) symbols.push(p.symbolName);
            const diff = formatCompactPatchDiff(f.rel, p.start, p.end, oldSlice, p.replacementLines);
            diffs.push(diff);
            opSummaries.push({
                index: p.opIndex,
                file: f.rel,
                symbol: p.symbolName,
                mode: p.mode,
                oldSpan: `L${p.start}-L${p.end}`,
                linesRemoved: oldSlice.length,
                linesAdded: p.replacementLines.length,
                diff,
            });
        }
        fileSummaries.push({
            file: f.rel,
            opsCount: f.plans.length,
            symbols,
            linesRemoved,
            linesAdded,
            diff: diffs.join('\n'),
        });
    }
    opSummaries.sort((a, b) => a.index - b.index);
    return { fileSummaries, opSummaries };
}

async function verifyPatchSyntaxGuards(stagedFiles) {
    await warmAstGuardGrammars(stagedFiles.map((f) => f.abs));
    const syntaxFailures = [];
    for (const f of stagedFiles) {
        const guard = await checkSyntaxDelta(f.abs, f.beforeText, f.afterText);
        if (!guard.ok) {
            syntaxFailures.push({
                file: f.rel,
                delta: guard.delta,
                firstErrorLine: guard.firstErrorLine,
                firstErrorSnippet: guard.firstErrorSnippet ?? '',
                syntaxGuard: guard,
                error: `AST syntax guard rejected patch on ${f.rel}: introduced ${guard.delta} syntax error(s) near L${guard.firstErrorLine ?? 1}${guard.firstErrorSnippet ? ` ("${guard.firstErrorSnippet}")` : ''}.`,
            });
        }
    }
    if (syntaxFailures.length === 0) return null;
    return {
        ok: false,
        rolledBack: false,
        syntaxFailures,
        error: `AST syntax guard rejected multi-file patch (${syntaxFailures.length} file(s)): ${syntaxFailures.map((s) => `${s.file}:L${s.firstErrorLine ?? 1}`).join(', ')}.`,
    };
}

function commitStagedFiles(stagedFiles, writeFn) {
    const written = [];
    for (const f of stagedFiles) {
        try {
            writeFn(f.abs, f.afterText);
            written.push(f);
        } catch (err) {
            const restoreErrors = restoreStagedFiles(written);
            const msg = err instanceof Error ? err.message : String(err);
            return {
                ok: false,
                rolledBack: true,
                failedFile: f.rel,
                error: `Write failed on ${f.rel} (${msg}); rolled back ${written.length} file(s).${restoreErrors.length ? ` Restore warnings: ${restoreErrors.join('; ')}` : ''}`,
            };
        }
    }
    return null;
}

async function refreshGraphBestEffort(absRoot, ctxDir, opts) {
    if (opts.noRefresh || !existsSync(ctxDir)) return null;
    try {
        await ensureFreshGraph(absRoot, { contextDir: opts.contextDir });
        return null;
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}

function computePostEditIntervals(plans) {
    const asc = [...plans].sort((a, b) =>
        a.pos - b.pos
        || (a.deleteCount === 0 ? 0 : 1) - (b.deleteCount === 0 ? 0 : 1)
        || a.opIndex - b.opIndex,
    );
    let delta = 0;
    const intervals = [];
    for (const p of asc) {
        const postStart = p.pos + 1 + delta;
        const postEnd = p.replacementLines.length > 0
            ? postStart + p.replacementLines.length - 1
            : Math.max(1, postStart);
        intervals.push([postStart, postEnd]);
        delta += p.replacementLines.length - p.deleteCount;
    }
    return intervals;
}

async function runPatchImpactTests({ absRoot, ctxDir, stagedFiles, fileSummaries, opts, refreshWarning }) {
    const testResult = await runImpactTests(absRoot, {
        contextDir: opts.contextDir,
        targets: stagedFiles.map((f) => f.rel),
        ...(opts.testAll ? { all: true } : {}),
        ...(opts.strict ? { strict: true } : {}),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.maxBytes ? { maxBytes: opts.maxBytes } : {}),
    });
    const testsFailed = Boolean(testResult && !testResult.ok && (opts.strict || !testResult.skipped));
    if (!testsFailed) return { testResult, failureResult: null };

    if (opts.rollbackOnFail === true) {
        const restoreErrors = restoreStagedFiles(stagedFiles);
        const rollbackWarn = await refreshGraphBestEffort(absRoot, ctxDir, opts);
        const finalRefreshWarn = rollbackWarn ?? refreshWarning;
        return {
            testResult,
            failureResult: {
                ok: false,
                testsFailed: true,
                rolledBack: true,
                testResult,
                files: fileSummaries,
                error: `Impact tests failed (exit ${testResult.exitCode}); rolled back ${stagedFiles.length} file(s).${restoreErrors.length ? ` Restore warnings: ${restoreErrors.join('; ')}` : ''}`,
                ...(finalRefreshWarn ? { refreshWarning: finalRefreshWarn } : {}),
            },
        };
    }
    return {
        testResult,
        failureResult: {
            ok: false,
            testsFailed: true,
            rolledBack: false,
            testResult,
            files: fileSummaries,
            error: `Impact tests failed (exit ${testResult.exitCode}); edits preserved on disk (pass rollbackOnFail: true to revert).`,
            ...(refreshWarning ? { refreshWarning } : {}),
        },
    };
}

export async function applyMultiFilePatch(rootDir, ops, opts = {}) {
    if (!Array.isArray(ops) || ops.length === 0) {
        return { ok: false, rolledBack: false, error: 'applyMultiFilePatch requires a non-empty ops array.' };
    }

    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = opts.contextDir ? resolve(opts.contextDir) : contextDirFor(absRoot);
    const graph = opts.graph ?? loadGraphCached(ctxDir);

    const stagedRes = stagePatchOperations(absRoot, realRoot, graph, ops);
    if (stagedRes.error) return { ok: false, rolledBack: false, error: stagedRes.error };
    const { stagedFiles } = stagedRes;

    const diffRes = buildStagedPatchDiffs(stagedFiles);
    if (diffRes.error) return { ok: false, rolledBack: false, error: diffRes.error };
    const { fileSummaries, opSummaries } = diffRes;

    if (!opts.skipSyntaxGuard) {
        const syntaxRejection = await verifyPatchSyntaxGuards(stagedFiles);
        if (syntaxRejection) return syntaxRejection;
    }

    if (opts.dryRun) {
        return {
            ok: true,
            dryRun: true,
            rolledBack: false,
            filesChanged: stagedFiles.length,
            files: fileSummaries,
            ops: opSummaries,
        };
    }

    const writeFn = typeof opts._writeFile === 'function' ? opts._writeFile : writeFileAtomic;
    const lspTargets = stagedFiles.map((f) => ({
        rel: f.rel, abs: f.abs, originalBytes: f.originalBytes, beforeText: f.beforeText, afterText: f.afterText,
        touchedLines: computePostEditIntervals(f.plans),
    }));
    let lspDiagnostics = [];
    let lspSession = null;
    try {
        lspSession = await openPatchLspSession(absRoot, lspTargets, opts);
        const writeFailure = commitStagedFiles(stagedFiles, writeFn);
        if (writeFailure) return writeFailure;
        lspDiagnostics = await collectPostEditLspDelta(lspSession, absRoot, lspTargets);
        const lspRejection = maybeRollbackForLspGuard(lspDiagnostics, opts, stagedFiles, lspSession, absRoot);
        if (lspRejection) return { ...lspRejection, files: fileSummaries };
    } finally {
        await closePatchLspSession(lspSession);
    }

    const refreshWarning = await refreshGraphBestEffort(absRoot, ctxDir, opts);

    let testResult = null;
    if (opts.test) {
        const testOutcome = await runPatchImpactTests({ absRoot, ctxDir, stagedFiles, fileSummaries, opts, refreshWarning });
        if (testOutcome.failureResult) return testOutcome.failureResult;
        testResult = testOutcome.testResult;
    }

    return {
        ok: true,
        dryRun: false,
        rolledBack: false,
        filesChanged: stagedFiles.length,
        files: fileSummaries,
        ops: opSummaries,
        ...(lspDiagnostics.length > 0 ? { lspDiagnostics } : {}),
        ...(testResult ? { testResult } : {}),
        ...(refreshWarning ? { refreshWarning } : {}),
    };
}
