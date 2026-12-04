/**
 * AST-validated symbol & line-range patching (`src/edit/patch.js`).
 *
 * Replaces a `<file:symbol>` or `<file:Lx-Ly>` span without requiring the model
 * to re-emit the entire old Target block at $15/M output tokens. Validates syntax
 * via Tree-sitter WASM before atomic disk write and refreshes the graph dirty cone.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { loadGraphCached } from '../context/graph-store.js';
import { ensureFreshGraph } from '../graph/refresh.js';
import { checkSyntaxDelta } from '../util/ast-guard.js';
import { isFileLikeNode, tryLstatSync, tryRealpath, writeFileAtomic } from '../util/fs.js';
import { contextDirFor } from '../util/paths.js';
import { isHiddenDotPath, isSensitivePath, parseNodeSpan, resolveSafeRepoFile } from '../util/span.js';

function normalizeRel(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function parsePatchSpec(spec) {
    const raw = String(spec || '').trim();
    const colon = raw.lastIndexOf(':');
    if (colon <= 0) {
        return { error: `Invalid patch target "${spec}". Expected <file:symbol> or <file:Lx-Ly>.` };
    }
    const filePart = raw.slice(0, colon).trim();
    const targetPart = raw.slice(colon + 1).trim();
    const rangeM = /^L?(\d+)(?:-L?(\d+))?$/i.exec(targetPart);
    if (rangeM) {
        const start = Number(rangeM[1]);
        const end = rangeM[2] ? Number(rangeM[2]) : start;
        if (start < 1 || end < start) return { error: `Invalid line range in "${spec}".` };
        return { filePart, mode: 'range', start, end };
    }
    if (!targetPart) return { error: `Missing symbol or range in "${spec}".` };
    return { filePart, mode: 'symbol', symbol: targetPart };
}

function isOutsideRel(rel) {
    return !rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

function resolveGraphSuffixTarget(absRoot, realRoot, graph, norm, filePart) {
    if (!graph?.nodes?.length) return { error: `File not found: ${filePart}` };
    const files = [...new Set(graph.nodes.map((n) => normalizeRel(n.path || n.file)).filter(Boolean))];
    const matches = files.filter((f) => f === norm || f.endsWith(`/${norm}`));
    if (matches.length === 1) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, matches[0]);
        if (!safe) return { error: `Refusing to edit unsafe or non-regular file: ${matches[0]}` };
        return { rel: normalizeRel(safe.rel), abs: safe.realFile };
    }
    if (matches.length > 1) {
        return { error: `Ambiguous file "${filePart}" matches: ${matches.slice(0, 5).join(', ')}` };
    }
    return { error: `File not found: ${filePart}` };
}

function resolvePatchTargetFile(absRoot, realRoot, graph, filePart) {
    const relCandidate = isAbsolute(filePart) ? relative(absRoot, filePart) : filePart;
    const direct = resolve(absRoot, relCandidate);
    const directRel = relative(absRoot, direct);
    if (isOutsideRel(directRel)) {
        return { error: `Refusing to edit file outside repository root: ${filePart}` };
    }
    if (isSensitivePath(directRel) || isHiddenDotPath(directRel)) {
        return { error: `Refusing to edit sensitive or hidden path: ${filePart}` };
    }
    const lst = tryLstatSync(direct);
    if (lst) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, relCandidate);
        if (!safe) {
            return {
                error: lst.isDirectory()
                    ? `Refusing to edit directory: ${filePart}`
                    : `Refusing to edit unsafe or sensitive path: ${filePart}`,
            };
        }
        return { rel: normalizeRel(safe.rel), abs: safe.realFile };
    }
    return resolveGraphSuffixTarget(absRoot, realRoot, graph, normalizeRel(directRel), filePart);
}

function resolveSymbolSpanInFile(graph, rel, symbolName) {
    const q = symbolName.toLowerCase();
    const nodes = (graph?.nodes ?? []).filter((n) => normalizeRel(n.path || n.file) === rel && !isFileLikeNode(n));
    const exact = nodes.filter((n) => {
        const name = String(n.name || '').toLowerCase();
        const qual = String(n.qualified || n.name || '').toLowerCase();
        return name === q || qual === q || qual.endsWith(`.${q}`) || qual.endsWith(`:${q}`);
    });
    if (exact.length === 0) {
        return { error: `Symbol "${symbolName}" not found in ${rel}.` };
    }
    if (exact.length > 1) {
        const list = exact.map((n) => `${n.name} (${n.span})`).join(', ');
        return { error: `Symbol "${symbolName}" is ambiguous in ${rel}: ${list}. Specify <file:Lx-Ly>.` };
    }
    const sp = parseNodeSpan(exact[0]);
    if (!sp || !sp.start) return { error: `Symbol "${symbolName}" has no line span.` };
    return { start: sp.start, end: Math.max(sp.start, sp.end ?? sp.start), node: exact[0] };
}

function formatCompactPatchDiff(rel, start, end, oldLines, newLines) {
    const out = [`--- ${rel}:L${start}-L${end} (${oldLines.length}L -> ${newLines.length}L)`];
    for (const l of oldLines.slice(0, 12)) out.push(`- ${l}`);
    if (oldLines.length > 12) out.push(`- … (+${oldLines.length - 12} removed lines)`);
    for (const l of newLines.slice(0, 16)) out.push(`+ ${l}`);
    if (newLines.length > 16) out.push(`+ … (+${newLines.length - 16} added lines)`);
    return out.join('\n');
}

function resolveTargetLineRange(parsed, graph, rel, lineCount) {
    if (parsed.mode === 'range') {
        if (parsed.start < 1 || parsed.end > lineCount) {
            return { error: `Range L${parsed.start}-L${parsed.end} out of bounds for ${rel} (${lineCount} lines).` };
        }
        return { start: parsed.start, end: parsed.end, symbolName: null };
    }
    const sym = resolveSymbolSpanInFile(graph, rel, parsed.symbol);
    if (sym.error) return { error: sym.error };
    if (sym.start < 1 || sym.end > lineCount) {
        return { error: `Range L${sym.start}-L${sym.end} out of bounds for ${rel} (${lineCount} lines).` };
    }
    return { start: sym.start, end: sym.end, symbolName: sym.node.name };
}

function computePatchedLines(lines, start, end, opts) {
    const mode = opts.delete ? 'delete' : (opts.insertBefore ? 'insertBefore' : (opts.insertAfter ? 'insertAfter' : 'replace'));
    const bodyText = opts.delete ? '' : String(opts.body ?? '');
    const replacementLines = opts.delete
        ? []
        : bodyText.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    const oldSlice = lines.slice(start - 1, end);
    const nextLines = [...lines];
    if (mode === 'replace') nextLines.splice(start - 1, end - start + 1, ...replacementLines);
    else if (mode === 'delete') nextLines.splice(start - 1, end - start + 1);
    else if (mode === 'insertBefore') nextLines.splice(start - 1, 0, ...replacementLines);
    else if (mode === 'insertAfter') nextLines.splice(end, 0, ...replacementLines);
    return { mode, oldSlice, replacementLines, nextLines };
}

async function refreshGraphAfterPatch(absRoot, ctxDir, opts) {
    if (opts.noRefresh || !existsSync(ctxDir)) return null;
    try {
        await ensureFreshGraph(absRoot, { contextDir: opts.contextDir });
        return null;
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}

/**
 * Apply an AST-guarded symbol or line-range patch to a single file.
 */
export async function applyPlexerPatch(rootDir, targetSpec, opts = {}) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const parsed = parsePatchSpec(targetSpec);
    if (parsed.error) return { ok: false, error: parsed.error };

    const ctxDir = opts.contextDir ? resolve(opts.contextDir) : contextDirFor(absRoot);
    const graph = opts.graph ?? loadGraphCached(ctxDir);
    const fileRes = resolvePatchTargetFile(absRoot, realRoot, graph, parsed.filePart);
    if (fileRes.error) return { ok: false, error: fileRes.error };

    const beforeText = readFileSync(fileRes.abs, 'utf8');
    const eol = beforeText.includes('\r\n') ? '\r\n' : '\n';
    const hadTrailingNewline = beforeText.endsWith('\n');
    const lines = beforeText.split(/\r?\n/);
    if (hadTrailingNewline && lines[lines.length - 1] === '') lines.pop();

    const range = resolveTargetLineRange(parsed, graph, fileRes.rel, lines.length);
    if (range.error) return { ok: false, error: range.error };

    const { mode, oldSlice, replacementLines, nextLines } = computePatchedLines(lines, range.start, range.end, opts);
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
    const diff = formatCompactPatchDiff(fileRes.rel, range.start, range.end, removedLines, replacementLines);
    let refreshWarning = null;
    if (!opts.dryRun) {
        writeFileAtomic(fileRes.abs, afterText);
        refreshWarning = await refreshGraphAfterPatch(absRoot, ctxDir, opts);
    }

    return {
        ok: true,
        dryRun: Boolean(opts.dryRun),
        file: fileRes.rel,
        symbol: range.symbolName,
        mode,
        oldSpan: `L${range.start}-L${range.end}`,
        linesRemoved: removedLines.length,
        linesAdded: replacementLines.length,
        diff,
        ...(refreshWarning ? { refreshWarning } : {}),
    };
}
