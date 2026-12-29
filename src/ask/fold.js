/** Deterministic AST-folded file viewer (LongCodeZip-style). */
import { isAbsolute, relative, resolve } from "node:path";
import { resolveFastQueryMode } from "../context/graph-store.js";
import { queryFileNodesSqlite, queryIndexedFilesSqlite } from "../storage/sqlite-query.js";
import { isFileLikeNode, tryLstatSync, tryRealpath } from "../util/fs.js";
import { qualifiedName } from "../util/graph-types.js";
import { contextDirFor, isSensitivePath } from "../util/paths.js";
import { readSourceFileCached as readSourceFile } from "../util/read-cache.js";
import { isHiddenDotPath, isOutsideRelativePath, parseNodeSpan, resolveSafeRepoFile } from "../util/spans.js";
import { truncateFenceSafeBytes } from "../util/truncate.js";
import { markdownFence } from "./text-helpers.js";

const normalizeRel = (p) =>
    String(p || "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");
const overlapsAny = (s, e, ranges) => ranges.some(([rs, re]) => s <= re && e >= rs);
const toArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const foldSummaryLine = (indent, sym, line) => {
    const sig = String(sym.node.signature || line || sym.node.name || "")
        .replace(/\s+/g, " ")
        .trim();
    const shown = sig.length > 100 ? `${sig.slice(0, 97)}…` : sig;
    return `${indent}L${sym.start}-L${sym.end}  ${shown}  // [folded ${sym.end - sym.start + 1}L]`;
};

function parseLineRanges(raw) {
    const out = [];
    for (const tok of toArray(raw).flatMap((x) => String(x).split(","))) {
        const m = /^L?(\d+)(?:-L?(\d+))?$/i.exec(tok.trim());
        if (!m) continue;
        const s = Number(m[1]),
            e = m[2] ? Number(m[2]) : s;
        if (Number.isFinite(s) && Number.isFinite(e) && s >= 1 && e >= s) out.push([s, e]);
    }
    return out;
}

function resolveTargetFile(absRoot, realRoot, indexedFiles, fileArg) {
    const raw = String(fileArg || "").trim();
    if (!raw) return { error: `File not found: ${fileArg}` };
    let relCandidate = isAbsolute(raw) ? relative(absRoot, raw) : raw;
    if (isAbsolute(raw) && isOutsideRelativePath(relCandidate) && realRoot !== absRoot) {
        const realCand = relative(realRoot, raw);
        if (!isOutsideRelativePath(realCand)) relCandidate = realCand;
    }
    const directAbs = resolve(absRoot, relCandidate);
    const directRel = relative(absRoot, directAbs);
    if (isOutsideRelativePath(directRel)) return { error: `Refusing to read file outside repository root: ${fileArg}` };
    if (isSensitivePath(directRel) || isHiddenDotPath(directRel))
        return { error: `Refusing to read sensitive or hidden path: ${fileArg}` };
    const checkSafe = (cand, label, isDir = false, warning = null) => {
        const safe = resolveSafeRepoFile(absRoot, realRoot, cand);
        if (safe)
            return {
                rel: normalizeRel(safe.rel),
                abs: safe.realFile,
                stat: safe.stat,
                ...(warning ? { warning } : {}),
            };
        return {
            error: isDir
                ? `Refusing to read directory: ${label}`
                : `Refusing to read unsafe, sensitive, or oversized file: ${label}`,
        };
    };
    const lst = tryLstatSync(directAbs);
    if (lst) return checkSafe(relCandidate, fileArg, lst.isDirectory());
    const norm = normalizeRel(directRel);
    const matches = indexedFiles
        .filter((f) => f === norm || f.endsWith(`/${norm}`))
        .sort((a, b) => a.length - b.length || a.localeCompare(b));
    if (!matches.length) return { error: `File not found: ${fileArg}` };
    const warning =
        matches.length > 1
            ? `ambiguous path "${fileArg}" — showing ${matches[0]} (also matches: ${matches.slice(1, 4).join(", ")}${matches.length > 4 ? ", …" : ""})`
            : null;
    return checkSafe(matches[0], matches[0], false, warning);
}

function matchesFocus(node, focusList) {
    if (!focusList.length) return false;
    const name = String(node.name || "").toLowerCase(),
        qual = qualifiedName(node).toLowerCase();
    return focusList.some((raw) => {
        const q = raw.toLowerCase();
        return name === q || qual === q || qual.endsWith(`.${q}`) || qual.endsWith(`:${q}`) || qual.endsWith(`::${q}`);
    });
}

function renderSlice(lines, s, e) {
    const out = [];
    for (let ln = Math.max(1, s), end = Math.min(lines.length, e); ln <= end; ln++) out.push(`${ln}: ${lines[ln - 1]}`);
    return out;
}

/** The symbols of a file in line order, with the ones nested in another as its children. */
function fileSymbolTree(qctx, rel, totalLines) {
    const nodes =
        qctx.mode === "sqlite"
            ? queryFileNodesSqlite(qctx.outDir, rel)
            : (qctx.graph?.nodes ?? []).filter((n) => normalizeRel(n.path || n.file) === rel);
    const symbols = nodes
        .filter((n) => !isFileLikeNode(n))
        .map((n) => {
            const sp = parseNodeSpan(n),
                s = sp?.start ?? n.lineStart ?? n.line ?? 0;
            return { node: n, start: s, end: Math.max(s, sp?.end ?? n.lineEnd ?? s) };
        })
        .filter((x) => x.start >= 1 && x.start <= totalLines)
        .sort((a, b) => a.start - b.start || b.end - a.end);
    const topLevel = [];
    for (const item of symbols) {
        const parent = topLevel[topLevel.length - 1];
        if (parent && item.start >= parent.start && item.end <= parent.end) parent.children.push(item);
        else topLevel.push({ ...item, children: [] });
    }
    return topLevel;
}

class FoldedView {
    outLines = [];
    expandedRanges = [];
    foldedCount = 0;

    constructor(lines, lineRanges) {
        this.lines = lines;
        this.lineRanges = lineRanges;
    }

    show(s, e) {
        if (e < s) return;
        this.outLines.push(...renderSlice(this.lines, s, e));
        this.expandedRanges.push([s, e]);
    }

    fold(summary) {
        this.outLines.push(summary);
        this.foldedCount++;
    }

    foldSymbol(sym, indent = "") {
        this.fold(foldSummaryLine(indent, sym, this.lines[sym.start - 1]));
    }

    /** Shows the parts between two symbols that the caller asked for by line number. */
    showRequested(gapStart, gapEnd) {
        for (const [rs, re] of this.lineRanges) this.show(Math.max(gapStart, rs), Math.min(gapEnd, re));
    }

    header(end, maxHeader = 40) {
        const shownEnd = Math.min(end, maxHeader);
        this.show(1, shownEnd);
        if (end <= shownEnd) return;
        if (overlapsAny(shownEnd + 1, end, this.lineRanges)) this.showRequested(shownEnd + 1, end);
        else this.fold(`// L${shownEnd + 1}-L${end}  [header folded ${end - shownEnd}L]`);
    }

    /** Folds a symbol except for its first line, its last line and the wanted children. */
    symbolAroundChildren(sym, isWanted, { showFields = false, inlineChildMax = 4 } = {}) {
        this.show(sym.start, sym.start);
        let cursor = sym.start + 1;
        if (showFields && sym.children.length > 0 && sym.children[0].start > cursor) {
            const gapEnd = sym.children[0].start - 1;
            const gapLen = gapEnd - cursor + 1;
            if (gapLen <= 12) {
                this.show(cursor, gapEnd);
            } else {
                this.show(cursor, cursor + 9);
                this.fold(`  // L${cursor + 10}-L${gapEnd}  [folded ${gapEnd - (cursor + 9)}L]`);
            }
            cursor = sym.children[0].start;
        }
        for (const ch of sym.children) {
            if (ch.start < cursor) continue;
            if (isWanted(ch) || ch.end - ch.start + 1 <= inlineChildMax) this.show(ch.start, ch.end);
            else this.foldSymbol(ch, "  ");
            cursor = ch.end + 1;
        }
        if (sym.end - cursor <= 2) this.show(cursor, sym.end);
        else {
            this.fold(`  // L${cursor}-L${sym.end - 1}  [folded ${sym.end - cursor}L]`);
            this.show(sym.end, sym.end);
        }
    }
}

function countSymbolsInTree(topLevel, range = null) {
    let count = 0;
    const inRange = (s, e) => !range || (s <= range[1] && e >= range[0]);
    for (const sym of topLevel) {
        if (inRange(sym.start, sym.end)) count++;
        for (const ch of sym.children) {
            if (inRange(ch.start, ch.end)) count++;
        }
    }
    return count;
}

function normalizeExplicitRange(rawRange, totalLines) {
    if (!Array.isArray(rawRange) || rawRange.length < 2) return null;
    const s = Math.floor(Number(rawRange[0]));
    const e = Math.floor(Number(rawRange[1]));
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 1 || e < s) return null;
    const clampedStart = Math.max(1, Math.min(totalLines, s));
    const clampedEnd = Math.max(clampedStart, Math.min(totalLines, e));
    return [clampedStart, clampedEnd];
}

function foldSymbols(lines, topLevel, focusList, lineRanges, { outlineOnly = false } = {}) {
    const view = new FoldedView(lines, outlineOnly ? [] : lineRanges);
    const isWanted = (x) =>
        !outlineOnly && (matchesFocus(x.node, focusList) || overlapsAny(x.start, x.end, lineRanges));
    let prevSymEnd = topLevel[0].start - 1;
    view.header(prevSymEnd, outlineOnly ? 20 : 40);
    for (const sym of topLevel) {
        if (!outlineOnly) view.showRequested(prevSymEnd + 1, sym.start - 1);
        const spanLen = sym.end - sym.start + 1;
        if (outlineOnly) {
            if (sym.children.length > 0 && spanLen > 12) {
                view.symbolAroundChildren(sym, isWanted, { showFields: true, inlineChildMax: 4 });
            } else if (spanLen <= 4 && topLevel.length <= 30) {
                view.show(sym.start, sym.end);
            } else {
                view.foldSymbol(sym);
            }
            prevSymEnd = Math.max(prevSymEnd, sym.end);
            continue;
        }
        const childWanted = sym.children.some(isWanted);
        const showWhole = childWanted
            ? isWanted(sym) && spanLen <= 120
            : isWanted(sym) || (spanLen <= 4 && topLevel.length <= 30);
        if (showWhole) view.show(sym.start, sym.end);
        else if (childWanted) view.symbolAroundChildren(sym, isWanted);
        else view.foldSymbol(sym);
        prevSymEnd = Math.max(prevSymEnd, sym.end);
    }
    if (!outlineOnly) view.showRequested(prevSymEnd + 1, lines.length);
    return view;
}

function emitRangeGap(view, from, to, maxVerbatim = 16, headKeep = 8, indent = "") {
    if (to < from) return;
    const len = to - from + 1;
    if (len <= maxVerbatim) {
        view.show(from, to);
        return;
    }
    view.show(from, from + headKeep - 1);
    view.fold(`${indent}// L${from + headKeep}-L${to - 2}  [folded ${len - headKeep - 2}L]`);
    view.show(to - 1, to);
}

function foldContainerInRange(view, s, e, childrenInRange, isWanted, inlineMax) {
    const firstChildStart = Math.max(s, childrenInRange[0].start);
    if (firstChildStart > s) {
        const fieldEnd = firstChildStart - 1;
        if (fieldEnd - s + 1 <= 12) view.show(s, fieldEnd);
        else {
            view.show(s, s + 9);
            view.fold(`  // L${s + 10}-L${fieldEnd}  [folded ${fieldEnd - (s + 9)}L]`);
        }
    }
    let innerCursor = Math.max(s, firstChildStart);
    for (const ch of childrenInRange) {
        if (ch.end < innerCursor) continue;
        if (ch.start > innerCursor) emitRangeGap(view, innerCursor, Math.min(e, ch.start - 1), 8, 4, "  ");
        const cs = Math.max(innerCursor, ch.start);
        const ce = Math.min(e, ch.end);
        if (isWanted(ch) || ch.end - ch.start + 1 <= inlineMax) view.show(cs, ce);
        else view.foldSymbol(ch, "  ");
        innerCursor = Math.max(innerCursor, ce + 1);
    }
    if (innerCursor > e) return;
    if (e - innerCursor <= 3) view.show(innerCursor, e);
    else {
        view.fold(`  // L${innerCursor}-L${e - 1}  [folded ${e - innerCursor}L]`);
        view.show(e, e);
    }
}

function foldRange(lines, topLevel, [rStart, rEnd], focusList, { outlineOnly = false } = {}) {
    const view = new FoldedView(lines, []);
    const isWanted = (x) => !outlineOnly && focusList.length > 0 && matchesFocus(x.node, focusList);
    const inlineMax = outlineOnly || focusList.length > 0 ? 4 : 12;

    let cursor = rStart;
    for (const sym of topLevel) {
        if (sym.end < rStart) continue;
        if (sym.start > rEnd) break;
        if (sym.start > cursor) emitRangeGap(view, cursor, Math.min(rEnd, sym.start - 1));
        const s = Math.max(cursor, sym.start);
        const e = Math.min(rEnd, sym.end);
        if (e < s) continue;
        const spanLen = sym.end - sym.start + 1;
        const childrenInRange = sym.children.filter((ch) => ch.start <= rEnd && ch.end >= rStart);
        const symWanted = isWanted(sym);
        const childWanted = childrenInRange.some(isWanted);

        if (symWanted && !childWanted) view.show(s, e);
        else if (childrenInRange.length > 0 && (childWanted || spanLen > inlineMax))
            foldContainerInRange(view, s, e, childrenInRange, isWanted, inlineMax);
        else if (spanLen <= inlineMax) view.show(s, e);
        else view.foldSymbol(sym);
        cursor = Math.max(cursor, e + 1);
    }
    if (cursor <= rEnd) emitRangeGap(view, cursor, rEnd);
    return view;
}

export function buildFoldedFileView(rootDir, fileArg, opts = {}) {
    const errRes = (error) => ({ error, file: String(fileArg || ""), text: "" });
    const absRoot = resolve(rootDir),
        realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = opts.contextDir ? resolve(opts.contextDir) : contextDirFor(absRoot);
    const qctx = opts.graph ? { mode: "ram", graph: opts.graph } : resolveFastQueryMode(ctxDir, opts);
    const indexedFiles =
        qctx.mode === "sqlite"
            ? queryIndexedFilesSqlite(qctx.outDir).map(normalizeRel).filter(Boolean)
            : [...new Set((qctx.graph?.nodes ?? []).map((n) => normalizeRel(n.path || n.file)).filter(Boolean))];
    const target = resolveTargetFile(absRoot, realRoot, indexedFiles, fileArg);
    if (target.error) return errRes(target.error);

    let rawText;
    try {
        rawText = readSourceFile(target.abs, target.stat);
    } catch (err) {
        const reason = err && typeof err === "object" && "code" in err ? err.code : (err?.message ?? "read error");
        return errRes(`Failed to read file: ${fileArg} (${reason})`);
    }
    if (rawText === null) return errRes(`Unsupported file encoding: ${fileArg}`);

    const rawBytes = Buffer.byteLength(rawText, "utf8"),
        lines = rawText.split(/\r?\n/),
        totalLines = lines.length;
    const outlineOnly = Boolean(opts.outlineOnly);
    const explicitRange = normalizeExplicitRange(opts.range, totalLines);
    const maxBytes = Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : null;
    if (opts.minTotalLines && totalLines < opts.minTotalLines) {
        return { skipped: true, file: target.rel, totalLines, text: "" };
    }
    if (opts.minRangeLines && explicitRange && explicitRange[1] - explicitRange[0] + 1 < opts.minRangeLines) {
        return { skipped: true, file: target.rel, totalLines, text: "" };
    }
    const focusList = toArray(opts.focus)
        .flatMap((s) => String(s).split(","))
        .map((s) => s.trim())
        .filter(Boolean);
    const lineRanges = parseLineRanges(opts.lines);

    const result = (title, body, expandedRanges, foldedCount = 0) => {
        const fence = markdownFence(body);
        const warnLine = target.warning ? `⚠ ${target.warning}\n` : "";
        let text = `${warnLine}${target.rel}${title}\n${fence}\n${body}\n${fence}`;
        let truncated = false;
        if (maxBytes && Buffer.byteLength(text, "utf8") > maxBytes) {
            text = truncateFenceSafeBytes(text, maxBytes, { footer: "… [truncated]" });
            truncated = true;
        }
        const renderedBytes = Buffer.byteLength(text, "utf8");
        return {
            file: target.rel,
            totalLines,
            expandedRanges,
            foldedCount,
            rawBytes,
            renderedBytes,
            savingsPct: rawBytes <= 0 ? 0 : Number((((rawBytes - renderedBytes) / rawBytes) * 100).toFixed(1)),
            ...(truncated ? { truncated: true } : {}),
            ...(target.warning ? { warning: target.warning } : {}),
            text,
        };
    };

    if (totalLines <= 65 && !focusList.length && !lineRanges.length && !outlineOnly && !explicitRange) {
        const body = renderSlice(lines, 1, totalLines).join("\n");
        return { ...result(`:L1-L${totalLines} (${totalLines}L, verbatim)`, body, [[1, totalLines]]), savingsPct: 0 };
    }
    const topLevel = fileSymbolTree(qctx, target.rel, totalLines);
    const symbolCount = countSymbolsInTree(topLevel, explicitRange);
    if (opts.minSymbols && symbolCount < opts.minSymbols) {
        return { skipped: true, file: target.rel, totalLines, symbolCount, text: "" };
    }
    if (!topLevel.length) {
        const ranges = explicitRange
            ? [explicitRange]
            : lineRanges.length
              ? lineRanges
              : [[1, Math.min(totalLines, 80)]];
        const body = ranges.map(([s, e]) => renderSlice(lines, s, e).join("\n")).join("\n…\n");
        return result(` (${totalLines}L, no indexed symbols)`, body, ranges);
    }
    if (explicitRange) {
        const { outLines, expandedRanges, foldedCount } = foldRange(lines, topLevel, explicitRange, focusList, {
            outlineOnly,
        });
        const [rs, re] = explicitRange;
        const focusDesc = outlineOnly
            ? `outline L${rs}-L${re}`
            : focusList.length
              ? `focus=[${focusList.join(", ")}]`
              : `range=L${rs}-L${re}`;
        return result(
            `:L${rs}-L${re} (${totalLines}L · AST-folded ${focusDesc} · ${foldedCount} folded)`,
            outLines.join("\n"),
            expandedRanges,
            foldedCount,
        );
    }
    const { outLines, expandedRanges, foldedCount } = foldSymbols(lines, topLevel, focusList, lineRanges, {
        outlineOnly,
    });
    const focusDesc = outlineOnly
        ? "outline"
        : focusList.length
          ? `focus=[${focusList.join(", ")}]`
          : lineRanges.length
            ? `lines=[${lineRanges.map(([s, e]) => `L${s}-L${e}`).join(",")}]`
            : "outline";
    return result(
        ` (${totalLines}L · AST-folded ${focusDesc} · ${foldedCount} folded)`,
        outLines.join("\n"),
        expandedRanges,
        foldedCount,
    );
}
