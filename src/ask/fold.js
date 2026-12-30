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
const foldSummaryLine = (indent, sym, line, maxSigLen = 100) => {
    const sig = String(sym.node.signature || line || sym.node.name || "")
        .replace(/\s+/g, " ")
        .trim();
    const shown = sig.length > maxSigLen ? `${sig.slice(0, maxSigLen - 3)}…` : sig;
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
function fileSymbolTree(qctx, rel, totalLines, range = null) {
    const nodes =
        qctx.mode === "sqlite"
            ? queryFileNodesSqlite(qctx.outDir, rel)
            : (qctx.graph?._nodesByPath?.get(rel) ??
              (qctx.graph?.nodes ?? []).filter((n) => normalizeRel(n.path || n.file) === rel));
    const [rStart, rEnd] = range ?? [1, totalLines];
    const symbols = [];
    for (const n of nodes) {
        if (isFileLikeNode(n)) continue;
        const sp = parseNodeSpan(n),
            s = sp?.start ?? n.lineStart ?? n.line ?? 0;
        if (s < 1 || s > totalLines) continue;
        const e = Math.max(s, sp?.end ?? n.lineEnd ?? s);
        if (e < rStart || s > rEnd) continue;
        symbols.push({ node: n, start: s, end: e });
    }
    symbols.sort((a, b) => a.start - b.start || b.end - a.end);
    const topLevel = [];
    for (const item of symbols) {
        const parent = topLevel[topLevel.length - 1];
        if (parent && item.start >= parent.start && item.end <= parent.end) parent.children.push(item);
        else topLevel.push({ ...item, children: [] });
    }
    return topLevel;
}

class FoldedView {
    entries = [];
    outLines = [];
    expandedRanges = [];
    foldedCount = 0;

    constructor(lines, lineRanges) {
        this.lines = lines;
        this.lineRanges = lineRanges;
    }

    show(s, e) {
        if (e < s) return;
        const clampedStart = Math.max(1, s);
        const clampedEnd = Math.min(this.lines.length, e);
        if (clampedEnd < clampedStart) return;
        const slice = renderSlice(this.lines, clampedStart, clampedEnd);
        this.outLines.push(...slice);
        this.expandedRanges.push([clampedStart, clampedEnd]);
        for (let ln = clampedStart, i = 0; ln <= clampedEnd; ln++, i++) {
            this.entries.push({ kind: "code", start: ln, end: ln, text: slice[i] });
        }
    }

    showHeader(s, e) {
        if (e < s) return;
        const clampedStart = Math.max(1, s);
        const clampedEnd = Math.min(this.lines.length, e);
        if (clampedEnd < clampedStart) return;
        const slice = renderSlice(this.lines, clampedStart, clampedEnd);
        this.outLines.push(...slice);
        this.expandedRanges.push([clampedStart, clampedEnd]);
        for (let ln = clampedStart, i = 0; ln <= clampedEnd; ln++, i++) {
            this.entries.push({ kind: "header", start: ln, end: ln, text: slice[i] });
        }
    }

    showGap(s, e) {
        if (e < s) return;
        const clampedStart = Math.max(1, s);
        const clampedEnd = Math.min(this.lines.length, e);
        if (clampedEnd < clampedStart) return;
        const slice = renderSlice(this.lines, clampedStart, clampedEnd);
        this.outLines.push(...slice);
        this.expandedRanges.push([clampedStart, clampedEnd]);
        for (let ln = clampedStart, i = 0; ln <= clampedEnd; ln++, i++) {
            this.entries.push({
                kind: "gap",
                start: ln,
                end: ln,
                text: slice[i],
                blank: !this.lines[ln - 1].trim(),
            });
        }
    }

    showInline(sym, s, e, indent = "") {
        if (e < s) return;
        const clampedStart = Math.max(1, s);
        const clampedEnd = Math.min(this.lines.length, e);
        if (clampedEnd < clampedStart) return;
        const slice = renderSlice(this.lines, clampedStart, clampedEnd);
        this.outLines.push(...slice);
        this.expandedRanges.push([clampedStart, clampedEnd]);
        this.entries.push({
            kind: "inline",
            start: clampedStart,
            end: clampedEnd,
            symStart: sym.start,
            symEnd: sym.end,
            indent,
            isChild: Boolean(indent),
            lines: slice,
            summary: foldSummaryLine(indent, sym, this.lines[sym.start - 1]),
            shortSummary: foldSummaryLine(indent, sym, this.lines[sym.start - 1], 64),
        });
    }

    fold(summary, meta = null) {
        this.outLines.push(summary);
        this.foldedCount++;
        const m = meta ?? {};
        this.entries.push({
            kind: m.isHeader ? "headerFold" : "fold",
            start: m.start ?? 0,
            end: m.end ?? m.start ?? 0,
            symCount: m.symCount ?? 0,
            indent: m.indent ?? "",
            isChild: Boolean(m.isChild),
            text: summary,
            shortText: m.shortText ?? summary,
        });
    }

    foldSymbol(sym, indent = "") {
        const line = this.lines[sym.start - 1];
        this.fold(foldSummaryLine(indent, sym, line), {
            start: sym.start,
            end: sym.end,
            symCount: 1,
            indent,
            isChild: Boolean(indent),
            shortText: foldSummaryLine(indent, sym, line, 64),
        });
    }

    /** Shows the parts between two symbols that the caller asked for by line number. */
    showRequested(gapStart, gapEnd) {
        for (const [rs, re] of this.lineRanges) this.show(Math.max(gapStart, rs), Math.min(gapEnd, re));
    }

    header(end, maxHeader = 40) {
        if (end < 1) return;
        const shownEnd = Math.min(end, maxHeader);
        if (this.lineRanges.length && overlapsAny(1, shownEnd, this.lineRanges)) {
            for (let ln = 1; ln <= shownEnd; ln++) {
                if (overlapsAny(ln, ln, this.lineRanges)) this.show(ln, ln);
                else this.showHeader(ln, ln);
            }
        } else {
            this.showHeader(1, shownEnd);
        }
        if (end <= shownEnd) return;
        if (overlapsAny(shownEnd + 1, end, this.lineRanges)) this.showRequested(shownEnd + 1, end);
        else
            this.fold(`// L${shownEnd + 1}-L${end}  [header folded ${end - shownEnd}L]`, {
                start: shownEnd + 1,
                end,
                isHeader: true,
            });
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
                this.fold(`  // L${cursor + 10}-L${gapEnd}  [folded ${gapEnd - (cursor + 9)}L]`, {
                    start: cursor + 10,
                    end: gapEnd,
                    indent: "  ",
                    isChild: true,
                });
            }
            cursor = sym.children[0].start;
        }
        for (const ch of sym.children) {
            if (ch.start < cursor) continue;
            if (isWanted(ch)) this.show(ch.start, ch.end);
            else if (ch.end - ch.start + 1 <= inlineChildMax) this.showInline(ch, ch.start, ch.end, "  ");
            else this.foldSymbol(ch, "  ");
            cursor = ch.end + 1;
        }
        if (sym.end - cursor <= 2) this.show(cursor, sym.end);
        else {
            this.fold(`  // L${cursor}-L${sym.end - 1}  [folded ${sym.end - cursor}L]`, {
                start: cursor,
                end: sym.end - 1,
                indent: "  ",
                isChild: true,
            });
            this.show(sym.end, sym.end);
        }
    }
}

function renderEntries(entries, useShort = false) {
    const outLines = [];
    const expandedRanges = [];
    let foldedCount = 0;
    const pushRange = (s, e) => {
        if (e < s) return;
        const prev = expandedRanges[expandedRanges.length - 1];
        if (prev && s <= prev[1] + 1) prev[1] = Math.max(prev[1], e);
        else expandedRanges.push([s, e]);
    };
    for (const item of entries) {
        if (item.kind === "header" || item.kind === "code" || item.kind === "gap") {
            outLines.push(item.text);
            pushRange(item.start, item.end);
        } else if (item.kind === "inline") {
            outLines.push(...item.lines);
            pushRange(item.start, item.end);
        } else {
            outLines.push(useShort ? item.shortText : item.text);
            foldedCount += Math.max(1, item.symCount || 1);
        }
    }
    return { body: outLines.join("\n"), expandedRanges, foldedCount };
}

function trimHeaderEntries(entries, maxHeaderLines) {
    let headerPrefixEnd = 0;
    let maxHeaderLine = 0;
    let headerCount = 0;
    while (
        headerPrefixEnd < entries.length &&
        (entries[headerPrefixEnd].kind === "header" || entries[headerPrefixEnd].kind === "headerFold")
    ) {
        const it = entries[headerPrefixEnd];
        if (it.end > maxHeaderLine) maxHeaderLine = it.end;
        if (it.kind === "header") headerCount++;
        headerPrefixEnd++;
    }
    if (headerPrefixEnd === 0 || headerCount <= maxHeaderLines) return entries;
    const kept = [];
    let keptEnd = 0;
    for (let i = 0; i < headerPrefixEnd; i++) {
        const it = entries[i];
        if (it.kind === "header" && kept.length < maxHeaderLines) {
            kept.push(it);
            keptEnd = Math.max(keptEnd, it.end);
        }
    }
    if (keptEnd < maxHeaderLine) {
        const foldStart = keptEnd + 1;
        const summary = `// L${foldStart}-L${maxHeaderLine}  [header folded ${maxHeaderLine - keptEnd}L]`;
        kept.push({
            kind: "headerFold",
            start: foldStart,
            end: maxHeaderLine,
            symCount: 0,
            indent: "",
            isChild: false,
            text: summary,
            shortText: summary,
        });
    }
    return [...kept, ...entries.slice(headerPrefixEnd)];
}

function downgradeInlineEntries(entries) {
    return entries.map((it) =>
        it.kind === "inline"
            ? {
                  kind: "fold",
                  start: it.symStart,
                  end: it.symEnd,
                  symCount: 1,
                  indent: it.indent,
                  isChild: it.isChild,
                  text: it.summary,
                  shortText: it.shortSummary,
              }
            : it,
    );
}

function summarizeCollapsedRun(run, suffix = "", { forceTopLevel = false } = {}) {
    const validStarts = run.map((x) => x.start).filter((n) => n > 0);
    const validEnds = run.map((x) => x.end).filter((n) => n > 0);
    const start = validStarts.length ? Math.min(...validStarts) : 0;
    const end = validEnds.length ? Math.max(...validEnds) : start;
    const totalSyms = run.reduce((s, x) => s + (x.symCount || 0), 0);
    const lineSpan = start > 0 && end >= start ? end - start + 1 : 0;
    const foldItems = run.filter((x) => x.kind === "fold");
    const uniformChild = !forceTopLevel && foldItems.length > 0 && foldItems.every((x) => x.isChild);
    const uniformIndent =
        !forceTopLevel && foldItems.length > 0 && foldItems.every((x) => x.indent === foldItems[0].indent)
            ? foldItems[0].indent || ""
            : "";
    const noun = uniformChild ? (totalSyms === 1 ? "member" : "members") : totalSyms === 1 ? "symbol" : "symbols";
    const spanTag = start > 0 ? `L${start}-L${end}  ` : "";
    const detail =
        totalSyms > 0
            ? `${totalSyms} ${noun} folded${lineSpan ? `, ${lineSpan}L` : ""}${suffix}`
            : `folded ${lineSpan}L${suffix}`;
    const text = `${uniformIndent}// ${spanTag}[${detail}]`;
    return {
        kind: "fold",
        start,
        end,
        symCount: totalSyms,
        indent: uniformIndent,
        isChild: uniformChild,
        text,
        shortText: text,
    };
}

function collapseDistantFoldRuns(entries, neighborWindow, { collapseAllIndent = false, minRun = 2 } = {}) {
    const anchored = new Set();
    for (let i = 0; i < entries.length; i++) {
        if (entries[i].kind === "code" || entries[i].kind === "inline") {
            for (let k = Math.max(0, i - neighborWindow); k <= Math.min(entries.length - 1, i + neighborWindow); k++) {
                anchored.add(k);
            }
        }
    }
    const out = [];
    let run = [];
    let pendingGaps = [];
    const flush = () => {
        const foldCount = run.filter((x) => x.kind === "fold").length;
        if (foldCount >= minRun) {
            out.push(summarizeCollapsedRun(run));
        } else {
            out.push(...run);
        }
        if (pendingGaps.length) out.push(...pendingGaps);
        run = [];
        pendingGaps = [];
    };
    for (let i = 0; i < entries.length; i++) {
        const it = entries[i];
        if (it.kind === "gap" && run.length > 0 && !anchored.has(i)) {
            pendingGaps.push(it);
            continue;
        }
        const collapsible = it.kind === "fold" && !anchored.has(i);
        if (!collapsible) {
            flush();
            out.push(it);
            continue;
        }
        if (run.length > 0 && !collapseAllIndent && run[0].indent !== it.indent) flush();
        if (pendingGaps.length) {
            run.push(...pendingGaps);
            pendingGaps = [];
        }
        run.push(it);
    }
    flush();
    return out;
}

function collapseContainerChildren(entries, keepPerContainer = 3) {
    const out = [];
    let run = [];
    let pendingGaps = [];
    const flush = () => {
        const foldItems = run.filter((x) => x.kind === "fold");
        if (foldItems.length > keepPerContainer + 1) {
            let keptFolds = 0;
            let splitIdx = 0;
            for (let i = 0; i < run.length; i++) {
                if (run[i].kind === "fold") {
                    keptFolds++;
                    if (keptFolds === keepPerContainer) {
                        splitIdx = i + 1;
                        break;
                    }
                }
            }
            out.push(...run.slice(0, splitIdx));
            const rest = run.slice(splitIdx);
            const sum = summarizeCollapsedRun(rest, " — use --focus or :Lx-Ly");
            sum.text = sum.text.replace(/\[(\d+) members/, "[+$1 more members");
            sum.shortText = sum.text;
            out.push(sum);
        } else {
            out.push(...run);
        }
        if (pendingGaps.length) out.push(...pendingGaps);
        run = [];
        pendingGaps = [];
    };
    for (const it of entries) {
        if (it.kind === "gap" && run.length > 0) {
            pendingGaps.push(it);
            continue;
        }
        if (it.kind === "fold" && it.isChild) {
            if (pendingGaps.length) {
                run.push(...pendingGaps);
                pendingGaps = [];
            }
            run.push(it);
            continue;
        }
        flush();
        out.push(it);
    }
    flush();
    return out;
}

function sampleOutlineToFit(entries, fitsFn) {
    if (entries.length <= 6) return entries;
    const prefix = [];
    let idx = 0;
    while (idx < entries.length && (entries[idx].kind === "header" || entries[idx].kind === "headerFold")) {
        prefix.push(entries[idx++]);
    }
    const body = entries.slice(idx);
    if (body.length <= 4) return entries;

    const buildWithEnds = (headCount, tailCount) => {
        const h = Math.min(headCount, body.length);
        const t = Math.min(tailCount, Math.max(0, body.length - h));
        const mid = body.slice(h, body.length - t);
        const combined = [...prefix, ...body.slice(0, h)];
        if (mid.length > 0)
            combined.push(summarizeCollapsedRun(mid, " — use --focus <symbol> or :Lx-Ly", { forceTopLevel: true }));
        if (t > 0) combined.push(...body.slice(body.length - t));
        return combined;
    };

    let lo = 1;
    let hi = Math.floor(body.length / 2);
    let best = null;
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const tail = Math.max(1, Math.min(4, Math.floor(mid / 3)));
        const cand = buildWithEnds(mid, tail);
        if (fitsFn(cand)) {
            best = cand;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (best) return best;
    const minimal = buildWithEnds(1, 1);
    return fitsFn(minimal) ? minimal : buildWithEnds(1, 0);
}

function compactFoldedView(entries, targetBytes, measureBytes, { hasFocus }) {
    const initial = renderEntries(entries, false);
    if (!targetBytes || measureBytes(initial.body, initial.foldedCount) <= targetBytes) {
        return initial;
    }
    const check = (list, useShort) => {
        const rendered = renderEntries(list, useShort);
        return { rendered, ok: measureBytes(rendered.body, rendered.foldedCount) <= targetBytes };
    };

    const effectiveHasFocus = Boolean(hasFocus) && entries.some((it) => it.kind === "code");
    if (effectiveHasFocus) {
        let cur = downgradeInlineEntries(trimHeaderEntries(entries, 12));
        let res = check(cur, true);
        if (res.ok) return res.rendered;

        cur = collapseDistantFoldRuns(cur, 2);
        res = check(cur, true);
        if (res.ok) return res.rendered;

        cur = collapseDistantFoldRuns(trimHeaderEntries(cur, 6), 1, { collapseAllIndent: true });
        res = check(cur, true);
        if (res.ok) return res.rendered;

        cur = collapseDistantFoldRuns(trimHeaderEntries(cur, 0), 0, { collapseAllIndent: true, minRun: 2 });
        return renderEntries(cur, true);
    }

    let cur = downgradeInlineEntries(trimHeaderEntries(entries, 8));
    let res = check(cur, true);
    if (res.ok) return res.rendered;

    cur = collapseContainerChildren(cur, 3);
    res = check(cur, true);
    if (res.ok) return res.rendered;

    cur = collapseContainerChildren(trimHeaderEntries(cur, 3), 1);
    res = check(cur, true);
    if (res.ok) return res.rendered;

    const sampled = sampleOutlineToFit(cur, (cand) => check(cand, true).ok);
    return renderEntries(sampled, true);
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

function foldSymbols(lines, topLevel, focusList, lineRanges, { outlineOnly = false, targetBytes = null } = {}) {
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
                view.showInline(sym, sym.start, sym.end);
            } else {
                view.foldSymbol(sym);
            }
            prevSymEnd = Math.max(prevSymEnd, sym.end);
            continue;
        }
        const symWanted = isWanted(sym);
        const childWanted = sym.children.some(isWanted);
        if (symWanted && !childWanted && sym.children.length >= 3 && spanLen > 140 && targetBytes) {
            let symBytes = 0;
            for (let ln = sym.start; ln <= Math.min(lines.length, sym.end); ln++)
                symBytes += Buffer.byteLength(`${ln}: ${lines[ln - 1]}\n`, "utf8");
            if (symBytes > targetBytes * 0.85) {
                view.symbolAroundChildren(sym, isWanted, { showFields: true, inlineChildMax: 4 });
                prevSymEnd = Math.max(prevSymEnd, sym.end);
                continue;
            }
        }
        const showWhole = childWanted ? symWanted && spanLen <= 120 : symWanted;
        if (showWhole) view.show(sym.start, sym.end);
        else if (childWanted) view.symbolAroundChildren(sym, isWanted);
        else if (spanLen <= 4 && topLevel.length <= 30) view.showInline(sym, sym.start, sym.end);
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
        view.showGap(from, to);
        return;
    }
    view.showGap(from, from + headKeep - 1);
    view.fold(`${indent}// L${from + headKeep}-L${to - 2}  [folded ${len - headKeep - 2}L]`, {
        start: from + headKeep,
        end: to - 2,
        indent,
        isChild: Boolean(indent),
    });
    view.showGap(to - 1, to);
}

function foldContainerInRange(view, s, e, childrenInRange, isWanted, inlineMax) {
    const firstChildStart = Math.max(s, childrenInRange[0].start);
    if (firstChildStart > s) {
        const fieldEnd = firstChildStart - 1;
        if (fieldEnd - s + 1 <= 12) view.show(s, fieldEnd);
        else {
            view.show(s, s + 9);
            view.fold(`  // L${s + 10}-L${fieldEnd}  [folded ${fieldEnd - (s + 9)}L]`, {
                start: s + 10,
                end: fieldEnd,
                indent: "  ",
                isChild: true,
            });
        }
    }
    let innerCursor = Math.max(s, firstChildStart);
    for (const ch of childrenInRange) {
        if (ch.end < innerCursor) continue;
        if (ch.start > innerCursor) emitRangeGap(view, innerCursor, Math.min(e, ch.start - 1), 8, 4, "  ");
        const cs = Math.max(innerCursor, ch.start);
        const ce = Math.min(e, ch.end);
        if (isWanted(ch)) view.show(cs, ce);
        else if (ch.end - ch.start + 1 <= inlineMax) view.showInline(ch, cs, ce, "  ");
        else view.foldSymbol(ch, "  ");
        innerCursor = Math.max(innerCursor, ce + 1);
    }
    if (innerCursor > e) return;
    if (e - innerCursor <= 3) view.show(innerCursor, e);
    else {
        view.fold(`  // L${innerCursor}-L${e - 1}  [folded ${e - innerCursor}L]`, {
            start: innerCursor,
            end: e - 1,
            indent: "  ",
            isChild: true,
        });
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
        else if (spanLen <= inlineMax) view.showInline(sym, s, e);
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
    let target, rawBytes, lines;
    if (opts.trustedRel && Array.isArray(opts.lines)) {
        target = { rel: normalizeRel(fileArg) };
        lines = opts.lines;
        rawBytes = opts.skipStats ? 0 : lines.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0);
    } else {
        const indexedFiles =
            qctx.mode === "sqlite"
                ? queryIndexedFilesSqlite(qctx.outDir).map(normalizeRel).filter(Boolean)
                : qctx.graph?._nodesByPath
                  ? [...qctx.graph._nodesByPath.keys()].map(normalizeRel).filter(Boolean)
                  : [...new Set((qctx.graph?.nodes ?? []).map((n) => normalizeRel(n.path || n.file)).filter(Boolean))];
        target = resolveTargetFile(absRoot, realRoot, indexedFiles, fileArg);
        if (target.error) return errRes(target.error);

        let rawText;
        try {
            rawText = readSourceFile(target.abs, target.stat);
        } catch (err) {
            const reason = err && typeof err === "object" && "code" in err ? err.code : (err?.message ?? "read error");
            return errRes(`Failed to read file: ${fileArg} (${reason})`);
        }
        if (rawText === null) return errRes(`Unsupported file encoding: ${fileArg}`);

        rawBytes = Buffer.byteLength(rawText, "utf8");
        lines = rawText.split(/\r?\n/);
    }
    const totalLines = lines.length;
    const outlineOnly = Boolean(opts.outlineOnly);
    const explicitRange = normalizeExplicitRange(opts.range, totalLines);
    const maxBytes = Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : null;
    const compactTargetBytes =
        Number.isFinite(Number(opts.compactTargetBytes)) && Number(opts.compactTargetBytes) > 0
            ? Number(opts.compactTargetBytes)
            : null;
    const effectiveCompactTarget =
        compactTargetBytes && maxBytes
            ? Math.min(compactTargetBytes, maxBytes)
            : (compactTargetBytes ?? maxBytes ?? null);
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

    const warnLine = target.warning ? `⚠ ${target.warning}\n` : "";
    const renderFull = (title, body) => {
        const fence = markdownFence(body);
        return `${warnLine}${target.rel}${title}\n${fence}\n${body}\n${fence}`;
    };

    const result = (title, body, expandedRanges, foldedCount = 0) => {
        let text = renderFull(title, body);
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
    const topLevel = fileSymbolTree(qctx, target.rel, totalLines, explicitRange);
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
        const view = foldRange(lines, topLevel, explicitRange, focusList, { outlineOnly });
        const [rs, re] = explicitRange;
        const focusDesc = outlineOnly
            ? `outline L${rs}-L${re}`
            : focusList.length
              ? `focus=[${focusList.join(", ")}]`
              : `range=L${rs}-L${re}`;
        const titleFor = (fc) => `:L${rs}-L${re} (${totalLines}L · AST-folded ${focusDesc} · ${fc} folded)`;
        const compacted = compactFoldedView(
            view.entries,
            effectiveCompactTarget,
            (body, fc) => Buffer.byteLength(renderFull(titleFor(fc), body), "utf8"),
            { hasFocus: !outlineOnly && focusList.length > 0 },
        );
        return result(titleFor(compacted.foldedCount), compacted.body, compacted.expandedRanges, compacted.foldedCount);
    }
    const view = foldSymbols(lines, topLevel, focusList, lineRanges, {
        outlineOnly,
        targetBytes: effectiveCompactTarget,
    });
    const focusDesc = outlineOnly
        ? "outline"
        : focusList.length
          ? `focus=[${focusList.join(", ")}]`
          : lineRanges.length
            ? `lines=[${lineRanges.map(([s, e]) => `L${s}-L${e}`).join(",")}]`
            : "outline";
    const titleFor = (fc) => ` (${totalLines}L · AST-folded ${focusDesc} · ${fc} folded)`;
    const compacted = compactFoldedView(
        view.entries,
        effectiveCompactTarget,
        (body, fc) => Buffer.byteLength(renderFull(titleFor(fc), body), "utf8"),
        { hasFocus: !outlineOnly && (focusList.length > 0 || lineRanges.length > 0) },
    );
    return result(titleFor(compacted.foldedCount), compacted.body, compacted.expandedRanges, compacted.foldedCount);
}
