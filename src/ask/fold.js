/**
 * Deterministic AST-folded file viewer (`src/ask/fold.js`, LongCodeZip-style).
 *
 * Keeps file imports/header and focused symbol(s) 100% verbatim with `<n>:` line numbers
 * for lossless `edit_file` / `plexer patch` matching, while collapsing unrelated sibling
 * symbols into 1-line AST signatures (`L120-L185  <sig>  // [folded 66L]`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { loadGraphCached } from '../context/graph-store.js';
import { isFileLikeNode } from '../util/fs.js';
import { contextDirFor } from '../util/paths.js';
import { parseNodeSpan } from '../util/span.js';

function normalizeRel(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function parseLineRanges(rawRanges) {
    const out = [];
    const list = Array.isArray(rawRanges) ? rawRanges : (rawRanges ? [rawRanges] : []);
    for (const item of list) {
        for (const tok of String(item).split(',')) {
            const m = /^L?(\d+)(?:-L?(\d+))?$/i.exec(tok.trim());
            if (!m) continue;
            const s = Number(m[1]);
            const e = m[2] ? Number(m[2]) : s;
            if (Number.isFinite(s) && Number.isFinite(e) && s >= 1 && e >= s) {
                out.push([s, e]);
            }
        }
    }
    return out;
}

function resolveTargetFile(rootDir, graph, fileArg) {
    const raw = String(fileArg || '').trim();
    if (!raw) return null;
    const norm = normalizeRel(isAbsolute(raw) ? relative(rootDir, raw) : raw);
    const directAbs = resolve(rootDir, norm);
    if (existsSync(directAbs)) return { rel: norm, abs: directAbs };

    if (graph?.nodes?.length) {
        const files = new Set(graph.nodes.map((n) => normalizeRel(n.path || n.file)).filter(Boolean));
        const matches = [...files].filter((f) => f === norm || f.endsWith(`/${norm}`) || f.endsWith(norm));
        if (matches.length >= 1) {
            matches.sort((a, b) => a.length - b.length);
            const abs = resolve(rootDir, matches[0]);
            if (existsSync(abs)) return { rel: matches[0], abs };
        }
    }
    return null;
}

function matchesFocus(node, focusList) {
    if (!focusList.length) return false;
    const name = String(node.name || '').toLowerCase();
    const qual = String(node.qualified || node.name || '').toLowerCase();
    for (const raw of focusList) {
        const q = raw.toLowerCase();
        if (name === q || qual === q || qual.endsWith(`.${q}`) || qual.endsWith(`:${q}`) || qual.endsWith(`::${q}`)) {
            return true;
        }
    }
    return false;
}

function overlapsAnyRange(start, end, ranges) {
    return ranges.some(([rs, re]) => start <= re && end >= rs);
}

function compactSignature(node, firstLineText) {
    const sig = String(node.signature || firstLineText || node.name || '').replace(/\s+/g, ' ').trim();
    return sig.length > 100 ? `${sig.slice(0, 97)}…` : sig;
}

function renderVerbatimSlice(lines, startLine, endLine) {
    const out = [];
    const s = Math.max(1, startLine);
    const e = Math.min(lines.length, endLine);
    for (let ln = s; ln <= e; ln++) {
        out.push(`${ln}: ${lines[ln - 1]}`);
    }
    return out;
}

function parseFocusList(rawFocus) {
    const list = Array.isArray(rawFocus) ? rawFocus : (rawFocus ? [rawFocus] : []);
    return list
        .flatMap((s) => String(s).split(','))
        .map((s) => s.trim())
        .filter(Boolean);
}

function buildFoldViewResult(file, totalLines, expandedRanges, foldedCount, rawBytes, text, forceZeroSavings = false) {
    const renderedBytes = Buffer.byteLength(text, 'utf8');
    const savingsPct = forceZeroSavings || rawBytes <= 0
        ? 0
        : Number((((rawBytes - renderedBytes) / rawBytes) * 100).toFixed(1));
    return { file, totalLines, expandedRanges, foldedCount, rawBytes, renderedBytes, savingsPct, text };
}

function collectFileSymbolSpans(graph, targetRel, totalLines) {
    return (graph?.nodes ?? [])
        .filter((n) => normalizeRel(n.path || n.file) === targetRel && !isFileLikeNode(n))
        .map((n) => {
            const sp = parseNodeSpan(n);
            const s = sp?.start ?? n.lineStart ?? n.line ?? 0;
            const e = sp?.end ?? n.lineEnd ?? s;
            return { node: n, start: s, end: Math.max(s, e) };
        })
        .filter((x) => x.start >= 1 && x.start <= totalLines)
        .sort((a, b) => a.start - b.start || b.end - a.end);
}

function groupTopLevelSymbols(fileNodes) {
    const topLevel = [];
    for (const item of fileNodes) {
        const parent = topLevel.length ? topLevel[topLevel.length - 1] : null;
        if (parent && item.start >= parent.start && item.end <= parent.end) {
            parent.children.push(item);
        } else {
            topLevel.push({ ...item, children: [] });
        }
    }
    return topLevel;
}

function appendFoldedHeader(lines, firstSymLine, outLines, expandedRanges) {
    if (firstSymLine <= 1) return 0;
    const hdrEnd = Math.min(firstSymLine - 1, 40);
    outLines.push(...renderVerbatimSlice(lines, 1, hdrEnd));
    expandedRanges.push([1, hdrEnd]);
    if (firstSymLine - 1 <= hdrEnd) return 0;
    outLines.push(`// L${hdrEnd + 1}-L${firstSymLine - 1}  [header folded ${firstSymLine - 1 - hdrEnd}L]`);
    return 1;
}

function renderChildSymbolSlice(ch, isFocused, lines, outLines, expandedRanges) {
    const cLen = ch.end - ch.start + 1;
    if (isFocused || cLen <= 4) {
        outLines.push(...renderVerbatimSlice(lines, ch.start, ch.end));
        expandedRanges.push([ch.start, ch.end]);
        return 0;
    }
    outLines.push(`  L${ch.start}-L${ch.end}  ${compactSignature(ch.node, lines[ch.start - 1])}  // [folded ${cLen}L]`);
    return 1;
}

function renderHierarchicalFold(sym, focusedChildren, lines, outLines, expandedRanges) {
    outLines.push(`${sym.start}: ${lines[sym.start - 1]}`);
    expandedRanges.push([sym.start, sym.start]);
    let cursor = sym.start + 1;
    let foldedDelta = 0;
    const childSorted = [...sym.children].sort((a, b) => a.start - b.start || b.end - a.end);
    for (const ch of childSorted) {
        if (ch.start < cursor) continue;
        foldedDelta += renderChildSymbolSlice(ch, focusedChildren.includes(ch), lines, outLines, expandedRanges);
        cursor = ch.end + 1;
    }
    if (cursor <= sym.end && sym.end - cursor <= 2) {
        outLines.push(...renderVerbatimSlice(lines, cursor, sym.end));
    }
    return foldedDelta;
}

function renderTopLevelSymbol(sym, totalTopLevel, focusList, lineRanges, lines, outLines, expandedRanges) {
    const spanLen = sym.end - sym.start + 1;
    const directMatch = matchesFocus(sym.node, focusList) || overlapsAnyRange(sym.start, sym.end, lineRanges);
    const focusedChildren = sym.children.filter(
        (c) => matchesFocus(c.node, focusList) || overlapsAnyRange(c.start, c.end, lineRanges),
    );

    if (directMatch && (focusedChildren.length === 0 || spanLen <= 120)) {
        outLines.push(...renderVerbatimSlice(lines, sym.start, sym.end));
        expandedRanges.push([sym.start, sym.end]);
        return 0;
    }
    if (focusedChildren.length > 0) {
        return renderHierarchicalFold(sym, focusedChildren, lines, outLines, expandedRanges);
    }
    if (spanLen <= 4 && totalTopLevel <= 30) {
        outLines.push(...renderVerbatimSlice(lines, sym.start, sym.end));
        expandedRanges.push([sym.start, sym.end]);
        return 0;
    }
    outLines.push(`L${sym.start}-L${sym.end}  ${compactSignature(sym.node, lines[sym.start - 1])}  // [folded ${spanLen}L]`);
    return 1;
}

function formatFoldFocusDesc(focusList, lineRanges) {
    if (focusList.length) return ` focus=[${focusList.join(', ')}]`;
    if (lineRanges.length) return ` lines=[${lineRanges.map(([s, e]) => `L${s}-L${e}`).join(',')}]`;
    return ' outline';
}

/**
 * Build a deterministic AST-folded view of `fileArg` using the indexed graph.
 */
export function buildFoldedFileView(rootDir, fileArg, opts = {}) {
    const absRoot = resolve(rootDir);
    const ctxDir = opts.contextDir ? resolve(opts.contextDir) : contextDirFor(absRoot);
    const graph = opts.graph ?? loadGraphCached(ctxDir);
    const target = resolveTargetFile(absRoot, graph, fileArg);
    if (!target) {
        return { error: `File not found: ${fileArg}`, file: String(fileArg || ''), text: '' };
    }

    const rawText = readFileSync(target.abs, 'utf8');
    const rawBytes = Buffer.byteLength(rawText, 'utf8');
    const lines = rawText.split(/\r?\n/);
    const totalLines = lines.length;
    const focusList = parseFocusList(opts.focus);
    const lineRanges = parseLineRanges(opts.lines);

    // Small files need no folding — return verbatim immediately
    const minFoldLines = Number(opts.minFoldLines ?? 65);
    if (totalLines <= minFoldLines && focusList.length === 0 && lineRanges.length === 0) {
        const body = renderVerbatimSlice(lines, 1, totalLines).join('\n');
        const text = `${target.rel}:L1-L${totalLines} (${totalLines}L, verbatim)\n\`\`\`\n${body}\n\`\`\``;
        return buildFoldViewResult(target.rel, totalLines, [[1, totalLines]], 0, rawBytes, text, true);
    }

    const fileNodes = collectFileSymbolSpans(graph, target.rel, totalLines);
    if (fileNodes.length === 0) {
        const rangesToShow = lineRanges.length ? lineRanges : [[1, Math.min(totalLines, 80)]];
        const parts = rangesToShow.map(([s, e]) => renderVerbatimSlice(lines, s, e).join('\n'));
        const text = `${target.rel} (${totalLines}L, no indexed symbols)\n\`\`\`\n${parts.join('\n…\n')}\n\`\`\``;
        return buildFoldViewResult(target.rel, totalLines, rangesToShow, 0, rawBytes, text);
    }

    const topLevel = groupTopLevelSymbols(fileNodes);
    const outLines = [];
    const expandedRanges = [];
    let foldedCount = appendFoldedHeader(lines, topLevel[0].start, outLines, expandedRanges);

    for (const sym of topLevel) {
        foldedCount += renderTopLevelSymbol(sym, topLevel.length, focusList, lineRanges, lines, outLines, expandedRanges);
    }

    const header = `${target.rel} (${totalLines}L · AST-folded${formatFoldFocusDesc(focusList, lineRanges)} · ${foldedCount} folded)`;
    const text = `${header}\n\`\`\`\n${outLines.join('\n')}\n\`\`\``;
    return buildFoldViewResult(target.rel, totalLines, expandedRanges, foldedCount, rawBytes, text);
}
