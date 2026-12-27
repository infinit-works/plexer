/** Deterministic AST-folded file viewer (LongCodeZip-style). */
import { isAbsolute, relative, resolve } from "node:path";
import { resolveFastQueryMode } from "../context/graph-store.js";
import { queryFileNodesSqlite, queryIndexedFilesSqlite } from "../storage/sqlite-query.js";
import { isFileLikeNode, tryLstatSync, tryRealpath } from "../util/fs.js";
import { qualifiedName } from "../util/graph-types.js";
import { contextDirFor } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import {
    isHiddenDotPath,
    isOutsideRelativePath,
    isSensitivePath,
    parseNodeSpan,
    resolveSafeRepoFile,
} from "../util/spans.js";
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
    return `${indent}L${sym.start}-L${sym.end}  ${sig.length > 100 ? `${sig.slice(0, 97)}…` : sig}  // [folded ${sym.end - sym.start + 1}L]`;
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

function buildResult(file, totalLines, expandedRanges, foldedCount, rawBytes, text, forceZero = false, warning = null) {
    const renderedBytes = Buffer.byteLength(text, "utf8");
    const savingsPct =
        forceZero || rawBytes <= 0 ? 0 : Number((((rawBytes - renderedBytes) / rawBytes) * 100).toFixed(1));
    return {
        file,
        totalLines,
        expandedRanges,
        foldedCount,
        rawBytes,
        renderedBytes,
        savingsPct,
        ...(warning ? { warning } : {}),
        text,
    };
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
    if (!target || target.error) return errRes(target?.error ?? `File not found: ${fileArg}`);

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
    const focusList = toArray(opts.focus)
        .flatMap((s) => String(s).split(","))
        .map((s) => s.trim())
        .filter(Boolean);
    const lineRanges = parseLineRanges(opts.lines);
    const warnLine = target.warning ? `⚠ ${target.warning}\n` : "";
    if (totalLines <= Number(opts.minFoldLines ?? 65) && !focusList.length && !lineRanges.length) {
        const body = renderSlice(lines, 1, totalLines).join("\n");
        const fence = markdownFence(body);
        const text = `${warnLine}${target.rel}:L1-L${totalLines} (${totalLines}L, verbatim)\n${fence}\n${body}\n${fence}`;
        return buildResult(target.rel, totalLines, [[1, totalLines]], 0, rawBytes, text, true, target.warning);
    }
    const rawFileNodes =
        qctx.mode === "sqlite"
            ? queryFileNodesSqlite(qctx.outDir, target.rel)
            : (qctx.graph?.nodes ?? []).filter((n) => normalizeRel(n.path || n.file) === target.rel);
    const fileNodes = rawFileNodes
        .filter((n) => !isFileLikeNode(n))
        .map((n) => {
            const sp = parseNodeSpan(n),
                s = sp?.start ?? n.lineStart ?? n.line ?? 0;
            return { node: n, start: s, end: Math.max(s, sp?.end ?? n.lineEnd ?? s) };
        })
        .filter((x) => x.start >= 1 && x.start <= totalLines)
        .sort((a, b) => a.start - b.start || b.end - a.end);

    if (!fileNodes.length) {
        const ranges = lineRanges.length ? lineRanges : [[1, Math.min(totalLines, 80)]];
        const body = ranges.map(([s, e]) => renderSlice(lines, s, e).join("\n")).join("\n…\n");
        const fence = markdownFence(body);
        return buildResult(
            target.rel,
            totalLines,
            ranges,
            0,
            rawBytes,
            `${warnLine}${target.rel} (${totalLines}L, no indexed symbols)\n${fence}\n${body}\n${fence}`,
            false,
            target.warning,
        );
    }
    const topLevel = [];
    for (const item of fileNodes) {
        const parent = topLevel[topLevel.length - 1];
        if (parent && item.start >= parent.start && item.end <= parent.end) parent.children.push(item);
        else topLevel.push({ ...item, children: [] });
    }
    const outLines = [],
        expandedRanges = [];
    const pushRange = (s, e) => {
        if (e < s) return;
        outLines.push(...renderSlice(lines, s, e));
        expandedRanges.push([s, e]);
    };
    const pushGapLineOverlaps = (gapStart, gapEnd) => {
        if (!lineRanges.length || gapEnd < gapStart) return;
        for (const [rs, re] of lineRanges) {
            const s = Math.max(gapStart, rs),
                e = Math.min(gapEnd, re);
            if (s <= e) pushRange(s, e);
        }
    };
    let foldedCount = 0;
    const firstLine = topLevel[0].start;
    if (firstLine > 1) {
        const hdrEnd = Math.min(firstLine - 1, 40);
        pushRange(1, hdrEnd);
        if (firstLine - 1 > hdrEnd) {
            if (lineRanges.length && overlapsAny(hdrEnd + 1, firstLine - 1, lineRanges)) {
                pushGapLineOverlaps(hdrEnd + 1, firstLine - 1);
            } else {
                outLines.push(`// L${hdrEnd + 1}-L${firstLine - 1}  [header folded ${firstLine - 1 - hdrEnd}L]`);
                foldedCount++;
            }
        }
    }
    const isHit = (x) => matchesFocus(x.node, focusList) || overlapsAny(x.start, x.end, lineRanges);
    let prevSymEnd = firstLine - 1;
    for (const sym of topLevel) {
        if (sym.start > prevSymEnd + 1) pushGapLineOverlaps(prevSymEnd + 1, sym.start - 1);
        const spanLen = sym.end - sym.start + 1;
        const focusedChildren = sym.children.filter(isHit);
        if (
            (isHit(sym) && (!focusedChildren.length || spanLen <= 120)) ||
            (!focusedChildren.length && spanLen <= 4 && topLevel.length <= 30)
        ) {
            pushRange(sym.start, sym.end);
        } else if (focusedChildren.length) {
            outLines.push(`${sym.start}: ${lines[sym.start - 1]}`);
            expandedRanges.push([sym.start, sym.start]);
            let cursor = sym.start + 1;
            for (const ch of [...sym.children].sort((a, b) => a.start - b.start || b.end - a.end)) {
                if (ch.start < cursor) continue;
                if (focusedChildren.includes(ch) || ch.end - ch.start + 1 <= 4) pushRange(ch.start, ch.end);
                else {
                    outLines.push(foldSummaryLine("  ", ch, lines[ch.start - 1]));
                    foldedCount++;
                }
                cursor = ch.end + 1;
            }
            if (cursor <= sym.end) {
                if (sym.end - cursor <= 2) pushRange(cursor, sym.end);
                else {
                    outLines.push(`  // L${cursor}-L${sym.end - 1}  [folded ${sym.end - cursor}L]`);
                    foldedCount++;
                    pushRange(sym.end, sym.end);
                }
            }
        } else {
            outLines.push(foldSummaryLine("", sym, lines[sym.start - 1]));
            foldedCount++;
        }
        prevSymEnd = Math.max(prevSymEnd, sym.end);
    }
    if (prevSymEnd < totalLines) pushGapLineOverlaps(prevSymEnd + 1, totalLines);
    const focusDesc = focusList.length
        ? ` focus=[${focusList.join(", ")}]`
        : lineRanges.length
          ? ` lines=[${lineRanges.map(([s, e]) => `L${s}-L${e}`).join(",")}]`
          : " outline";
    const body = outLines.join("\n");
    const fence = markdownFence(body);
    return buildResult(
        target.rel,
        totalLines,
        expandedRanges,
        foldedCount,
        rawBytes,
        `${warnLine}${target.rel} (${totalLines}L · AST-folded${focusDesc} · ${foldedCount} folded)\n${fence}\n${body}\n${fence}`,
        false,
        target.warning,
    );
}
