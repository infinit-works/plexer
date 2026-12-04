/**
 * Source span slicing, query-aware crux synthesis, and contiguous edit-envelope window selection.
 */
import { LINE_PREFIX_RE, fmtLine } from "../util/span.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";

export const MAX_SPAN_LINES = 80;
export const MAX_CONTIGUOUS_TOP_LINES = 65;
export const MAX_CONTIGUOUS_SECONDARY_LINES = 48;
export const MAX_CRUX_LINES = 30;

export function sliceSpan(lines, path, from, to, maxLines = MAX_SPAN_LINES) {
    if (!lines)
        return null;
    const start = Math.max(1, from);
    const end = Math.min(lines.length, to);
    const slice = lines.slice(start - 1, end).map((line, idx) => fmtLine(start + idx, line));
    if (slice.length > maxLines) {
        const head = slice.slice(0, maxLines);
        head.push(`… (+${slice.length - maxLines} more lines; open ${path}:L${start + maxLines}-L${end})`);
        return head.join("\n");
    }
    return slice.join("\n");
}

function flushCruxLineCommentRun(lineCommentRun, blockCommentLines) {
    if (lineCommentRun.length >= 3) {
        for (const idx of lineCommentRun)
            blockCommentLines.add(idx);
    }
    lineCommentRun.length = 0;
}

function stepCruxCommentLine(i, t, state, blockCommentLines) {
    if (state.pyQuote) {
        flushCruxLineCommentRun(state.lineCommentRun, blockCommentLines);
        blockCommentLines.add(i);
        if (t.includes(state.pyQuote))
            state.pyQuote = null;
        return;
    }
    if (t.startsWith('"""') || t.startsWith("'''")) {
        flushCruxLineCommentRun(state.lineCommentRun, blockCommentLines);
        const q = t.slice(0, 3);
        blockCommentLines.add(i);
        if (!t.slice(3).includes(q))
            state.pyQuote = q;
        return;
    }
    if (t.startsWith("--[[") || t.startsWith("/*"))
        state.inBlockComment = true;
    if (state.inBlockComment) {
        flushCruxLineCommentRun(state.lineCommentRun, blockCommentLines);
        blockCommentLines.add(i);
        if (t.includes("]]") || t.includes("*/"))
            state.inBlockComment = false;
        return;
    }
    if (/^(?:\/\/|--|#)/.test(t))
        state.lineCommentRun.push(i);
    else
        flushCruxLineCommentRun(state.lineCommentRun, blockCommentLines);
}

function findCruxBlockCommentLines(slice) {
    const blockCommentLines = new Set();
    const state = { inBlockComment: false, pyQuote: null, lineCommentRun: [] };
    for (let i = 0; i < slice.length; i++)
        stepCruxCommentLine(i, slice[i].trim(), state, blockCommentLines);
    flushCruxLineCommentRun(state.lineCommentRun, blockCommentLines);
    return blockCommentLines;
}

function buildCruxTokLineFreq(lineTokSets) {
    const tokLineFreq = new Map();
    for (const sToks of lineTokSets) {
        for (const tok of sToks)
            tokLineFreq.set(tok, (tokLineFreq.get(tok) ?? 0) + 1);
    }
    return tokLineFreq;
}

function scoreCruxLineTokens(lineToks, sliceLen, tokLineFreq, qTerms, qStems, isComment) {
    let score = 0;
    let qLineMatches = 0;
    for (const tok of lineToks) {
        const lineFreq = tokLineFreq.get(tok) ?? 1;
        const rarity = sliceLen > 200 ? 0.4 + 3.2 / Math.pow(lineFreq, 0.75) : 1 + 1.5 / Math.sqrt(lineFreq);
        if (qTerms.has(tok) || qTerms.has(`${tok}s`) || (tok.endsWith("s") && qTerms.has(tok.slice(0, -1)))) {
            score += (isComment ? 3.2 : 3.5) * rarity;
            qLineMatches++;
            continue;
        }
        const st = stemToken(tok);
        if (st.length >= 4 && qStems.has(st)) {
            score += (isComment ? 2.7 : 3.0) * rarity;
            qLineMatches++;
        }
    }
    return { score, qLineMatches };
}

function parseStaticCruxLineSignals(raw) {
    const trimmed = raw.trim();
    if (!trimmed || /^[\s};,)\]]*$/.test(trimmed) || /^end[\s,)]*$/.test(trimmed))
        return { skip: true };
    const isComment = /^(\/\/|\/\*|\*|--|#)/.test(trimmed);
    const isReturnStmt = /\breturn\b/.test(trimmed);
    let staticBonus = 0;
    if (/\b(return|throw|yield|error|assert)\b/.test(trimmed))
        staticBonus += 1.5;
    if (/\b(?:[A-Z0-9_]*(?:LIMIT|MAX|MIN|PASS|PASSES|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD)[A-Z0-9_]*)\b/.test(trimmed))
        staticBonus += 2.5;
    if (/\b(?:[A-Za-z_]\w*\s*(?:==|~=|!=|===|!==)\s*(?:true|false|nil|null|0|[A-Za-z_]\w*)|\w+\s*=\s*(?:true|false|nil|null|0))\b/.test(trimmed))
        staticBonus += 1.5;
    if (/\b(if|else\s+if|switch|match|for|while|await)\b|[A-Za-z0-9_]+\s*\(/.test(trimmed))
        staticBonus += 1.0;
    return { skip: false, isComment, trimmed, lowerTrimmed: null, isReturnStmt, staticBonus };
}

function scoreCruxLineSignals(lineSig, lExact, qExactCode, qLiterals) {
    let bonus = lineSig.staticBonus;
    if (qLiterals?.size) {
        const lowerTrimmed = lineSig.lowerTrimmed ?? (lineSig.lowerTrimmed = lineSig.trimmed.toLowerCase());
        for (const lit of qLiterals) {
            if (lowerTrimmed.includes(lit)) {
                bonus += 10.0;
                break;
            }
        }
    }
    if (lExact && qExactCode) {
        for (const ex of qExactCode) {
            if (lExact.has(ex))
                bonus += 3.0;
        }
    }
    return bonus;
}

function resolveCruxStaticSignals(slice, start, lines) {
    if (!lines)
        return slice.map(parseStaticCruxLineSignals);
    let sigCache = lines._cruxSigByLine;
    if (!sigCache) {
        sigCache = new Array(lines.length);
        Object.defineProperty(lines, "_cruxSigByLine", { value: sigCache, enumerable: false, configurable: true, writable: true });
    }
    const baseOffset = start - 1;
    const out = new Array(slice.length);
    for (let i = 0; i < slice.length; i++) {
        const idx = baseOffset + i;
        out[i] = sigCache[idx] ?? (sigCache[idx] = parseStaticCruxLineSignals(slice[i]));
    }
    return out;
}

function resolveCruxLineTokenSets(slice, start, lines, needExact) {
    if (!lines) {
        return {
            lineTokSets: slice.map((raw) => new Set(tokenize(raw))),
            lineExactSets: needExact ? slice.map((raw) => new Set(tokenizeExact(raw))) : null,
        };
    }
    let tokCache = lines._tokByLine;
    if (!tokCache) {
        tokCache = new Array(lines.length);
        Object.defineProperty(lines, "_tokByLine", { value: tokCache, enumerable: false, configurable: true, writable: true });
    }
    let exactCache = needExact ? lines._exactByLine : null;
    if (needExact && !exactCache) {
        exactCache = new Array(lines.length);
        Object.defineProperty(lines, "_exactByLine", { value: exactCache, enumerable: false, configurable: true, writable: true });
    }
    const lineTokSets = new Array(slice.length);
    const lineExactSets = needExact ? new Array(slice.length) : null;
    const baseOffset = start - 1;
    for (let i = 0; i < slice.length; i++) {
        const lineIdx = baseOffset + i;
        lineTokSets[i] = tokCache[lineIdx] ?? (tokCache[lineIdx] = new Set(tokenize(slice[i])));
        if (lineExactSets)
            lineExactSets[i] = exactCache[lineIdx] ?? (exactCache[lineIdx] = new Set(tokenizeExact(slice[i])));
    }
    return { lineTokSets, lineExactSets };
}

function scoreCruxInteriorLines(slice, start, sigCount, blockCommentLines, qTerms, qStems, isExcluded, qExactCode = null, qLiterals = null, lines = null) {
    const { lineTokSets, lineExactSets } = resolveCruxLineTokenSets(slice, start, lines, Boolean(qExactCode?.size));
    const staticSigs = resolveCruxStaticSignals(slice, start, lines);
    const tokLineFreq = buildCruxTokLineFreq(lineTokSets);
    const scoredLines = [];
    let lastReturnIdx = -1;
    for (let i = sigCount; i < slice.length; i++) {
        if (isExcluded(start + i) || blockCommentLines.has(i))
            continue;
        const lineSig = staticSigs[i];
        if (lineSig.skip)
            continue;
        const tokRes = scoreCruxLineTokens(lineTokSets[i], slice.length, tokLineFreq, qTerms, qStems, lineSig.isComment);
        if (lineSig.isComment && tokRes.qLineMatches < 2)
            continue;
        const sigBonus = scoreCruxLineSignals(lineSig, lineExactSets?.[i], qExactCode, qLiterals);
        if (lineSig.isReturnStmt)
            lastReturnIdx = i;
        scoredLines.push({ idx: i, score: (1 - i / slice.length) * 0.2 + tokRes.score + sigBonus });
    }
    scoredLines.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return { scoredLines, lastReturnIdx };
}

function addCruxBoundedRange(chosen, minIdx, maxIdx, maxSize, fromIdx, toIdx) {
    for (let idx = fromIdx; idx <= toIdx; idx++) {
        if (idx >= minIdx && idx < maxIdx && chosen.size < maxSize)
            chosen.add(idx);
    }
}

function expandCruxForwardBranch(p, slice, chosen, maxCruxLines, isBranch, opensTable) {
    if (p.idx + 1 < slice.length && chosen.size < maxCruxLines)
        chosen.add(p.idx + 1);
    if ((isBranch || opensTable) && p.idx + 2 < slice.length && chosen.size < maxCruxLines)
        chosen.add(p.idx + 2);
    if (opensTable && p.score >= 3.0) {
        for (let off = 3; off <= 6 && p.idx + off < slice.length && chosen.size < maxCruxLines + 3; off++) {
            chosen.add(p.idx + off);
            if ((slice[p.idx + off] ?? "").trim().startsWith("}"))
                break;
        }
    }
}

function expandCruxLineContext(p, slice, sigCount, chosen, maxCruxLines) {
    const lineText = (slice[p.idx] ?? "").trim();
    const isBranch = /\b(?:if|elseif|else\s+if)\b/.test(lineText);
    const opensTable = /\b(?:return|type|interface)\b/.test(lineText) && lineText.endsWith("{");
    if (slice.length > 200 && p.score >= 12.0) {
        addCruxBoundedRange(chosen, sigCount, slice.length, maxCruxLines, p.idx - 11, p.idx + 5);
        return;
    }
    if (p.score < 2.5 && !isBranch && !opensTable)
        return;
    expandCruxForwardBranch(p, slice, chosen, maxCruxLines, isBranch, opensTable);
    if (p.score >= 3.0 && p.idx - 1 >= sigCount && chosen.size < maxCruxLines) {
        chosen.add(p.idx - 1);
        if (p.idx - 2 >= sigCount && chosen.size < maxCruxLines && /\b(?:if|elseif|else\s+if)\b/.test(slice[p.idx - 2] ?? ""))
            chosen.add(p.idx - 2);
    }
    if (p.score >= 12.0)
        addCruxBoundedRange(chosen, sigCount, slice.length, maxCruxLines + 4, p.idx - 3, p.idx + 5);
}

function expandCruxTrailingReturn(slice, start, sigCount, chosen, lastReturnIdx, isExcluded) {
    if (lastReturnIdx < 0)
        return;
    chosen.add(lastReturnIdx);
    const retLine = (slice[lastReturnIdx] ?? "").trim();
    if (retLine.endsWith("{")) {
        for (let rOff = 1; rOff <= 14 && lastReturnIdx + rOff < slice.length; rOff++) {
            if (!isExcluded(start + lastReturnIdx + rOff))
                chosen.add(lastReturnIdx + rOff);
            if ((slice[lastReturnIdx + rOff] ?? "").trim().startsWith("}"))
                break;
        }
        return;
    }
    if (!/^return\s+[A-Za-z_]\w*$/.test(retLine))
        return;
    let addedProps = 0;
    for (let pIdx = lastReturnIdx - 1; pIdx >= Math.max(sigCount, lastReturnIdx - 30) && addedProps < 5; pIdx--) {
        if (/^\s*[A-Za-z_]\w*\.[A-Za-z_]\w*\s*=\s*[A-Za-z_]\w*\s*$/.test(slice[pIdx] ?? "")) {
            chosen.add(pIdx);
            addedProps++;
        }
    }
}

function expandCruxScoredWindows(slice, start, sigCount, chosen, scoredLines, lastReturnIdx, maxCruxLines, isExcluded) {
    for (const p of scoredLines) {
        if (chosen.size >= maxCruxLines)
            break;
        chosen.add(p.idx);
        expandCruxLineContext(p, slice, sigCount, chosen, maxCruxLines);
    }
    expandCruxTrailingReturn(slice, start, sigCount, chosen, lastReturnIdx, isExcluded);
}

function closeSmallCruxGapIfAllowed(start, prev, curr, chosen, isExcluded, maxChosen) {
    if (chosen.size + (curr - prev - 1) > maxChosen)
        return;
    for (let gIdx = prev + 1; gIdx < curr; gIdx++) {
        if (isExcluded(start + gIdx))
            return;
    }
    for (let gIdx = prev + 1; gIdx < curr; gIdx++)
        chosen.add(gIdx);
}

function closeCruxSmallGapsAndTail(slice, start, end, chosen, maxContiguous, isExcluded, maxCruxLines = MAX_CRUX_LINES) {
    const maxChosen = maxCruxLines + 8;
    const preSorted = [...chosen].sort((a, b) => a - b);
    const maxGapToClose = maxContiguous >= 50 ? 8 : (maxContiguous >= 40 ? 5 : 3);
    for (let k = 1; k < preSorted.length && chosen.size < maxChosen; k++) {
        const prev = preSorted[k - 1];
        const curr = preSorted[k];
        const gap = curr - prev - 1;
        if (gap >= 1 && (gap <= maxGapToClose || (prev === 0 && start === 1 && curr <= 8)))
            closeSmallCruxGapIfAllowed(start, prev, curr, chosen, isExcluded, maxChosen);
    }
    if (preSorted.length > 0 && preSorted[preSorted.length - 1] >= slice.length - 7 && !isExcluded(end)) {
        for (let gIdx = preSorted[preSorted.length - 1] + 1; gIdx < slice.length && chosen.size < maxChosen; gIdx++) {
            if (!isExcluded(start + gIdx))
                chosen.add(gIdx);
        }
    }
}

function formatCruxExcerptLines(slice, path, start, end, sorted) {
    const outLines = [];
    for (let k = 0; k < sorted.length; k++) {
        const idx = sorted[k];
        const prevIdx = k > 0 ? sorted[k - 1] : -1;
        if (k > 0 && idx > prevIdx + 1) {
            const gapStart = start + prevIdx + 1;
            const gapEnd = start + idx - 1;
            outLines.push(gapStart === gapEnd ? `  … (L${gapStart} omitted)` : `  … (L${gapStart}-L${gapEnd} omitted)`);
        }
        outLines.push(fmtLine(start + idx, slice[idx]));
    }
    if (sorted[sorted.length - 1] < slice.length - 1) {
        const gapStart = start + sorted[sorted.length - 1] + 1;
        outLines.push(gapStart === end ? `  … (L${gapStart} omitted)` : `  … (L${gapStart}-L${end} omitted)`);
    }
    return `${outLines.join("\n")}\n… (excerpt of ${slice.length}L — --full for whole span)`;
}

function closeCruxGapsAndFormat(slice, path, start, end, chosen, blockCommentLines, maxContiguous, maxCruxLines, isExcluded) {
    for (let i = 0; i < slice.length && chosen.size < Math.min(maxCruxLines, slice.length); i++) {
        if (isExcluded(start + i) || blockCommentLines.has(i))
            continue;
        const trimmed = (slice[i] ?? "").trim();
        if (!trimmed || /^[{}()[\];,]+$/.test(trimmed))
            continue;
        chosen.add(i);
    }
    closeCruxSmallGapsAndTail(slice, start, end, chosen, maxContiguous, isExcluded, maxCruxLines);
    const sorted = [...chosen].sort((a, b) => a - b);
    return formatCruxExcerptLines(slice, path, start, end, sorted);
}

export function synthesizeCrux(lines, path, from, to, qTerms, qStems, maxContiguous = MAX_CONTIGUOUS_TOP_LINES, excludeRanges = null, maxCruxLines = MAX_CRUX_LINES, qExactCode = null, qLiterals = null) {
    if (!lines)
        return null;
    const start = Math.max(1, from);
    const end = Math.min(lines.length, to);
    const slice = lines.slice(start - 1, end);
    if (slice.length === 0)
        return null;
    const isExcluded = (lineNo) =>
        Boolean(excludeRanges && excludeRanges.some((r) => lineNo >= r.start && lineNo <= r.end));
    const blockCommentLines = findCruxBlockCommentLines(slice);
    if (slice.length <= maxContiguous && (!excludeRanges || excludeRanges.length === 0) && blockCommentLines.size <= 16) {
        return slice.map((line, idx) => fmtLine(start + idx, line)).join("\n");
    }
    const chosen = new Set([0]);
    if (slice.length > 1) {
        let parenDepth = (slice[0].match(/\(/g)?.length ?? 0) - (slice[0].match(/\)/g)?.length ?? 0);
        let sigIdx = 0;
        while (sigIdx + 1 < Math.min(slice.length, 6) && (parenDepth > 0 || (/[,(]$/.test(slice[sigIdx].trim()) && !/[{;]$/.test(slice[sigIdx].trim())))) {
            sigIdx++;
            chosen.add(sigIdx);
            parenDepth += (slice[sigIdx].match(/\(/g)?.length ?? 0) - (slice[sigIdx].match(/\)/g)?.length ?? 0);
        }
        if (sigIdx + 1 < slice.length && /^\s*(?:\)|\{|->|=>|:)\s*/.test(slice[sigIdx + 1]))
            chosen.add(sigIdx + 1);
    }
    const sigCount = chosen.size;
    const { scoredLines, lastReturnIdx } = scoreCruxInteriorLines(
        slice, start, sigCount, blockCommentLines, qTerms, qStems, isExcluded, qExactCode, qLiterals, lines,
    );
    expandCruxScoredWindows(slice, start, sigCount, chosen, scoredLines, lastReturnIdx, maxCruxLines, isExcluded);
    return closeCruxGapsAndFormat(
        slice, path, start, end, chosen, blockCommentLines, maxContiguous, maxCruxLines, isExcluded,
    );
}

/**
 * Contiguous edit-envelope window selection maximizing sliding-window query term & literal density.
 */
function findBestEditWindowStart(lines, start, end, terms, maxLines) {
    const len = end - start + 1;
    const lineScores = new Float32Array(len);
    for (let i = 0; i < len; i++) {
        const lower = (lines[start - 1 + i] ?? "").toLowerCase();
        let sc = 0;
        for (const t of terms) if (lower.includes(t)) sc += t.length >= 6 ? 1.4 : 1.0;
        lineScores[i] = sc;
    }
    let curSum = 0;
    for (let i = 0; i < maxLines; i++) curSum += lineScores[i];
    let bestSum = curSum;
    let bestOffset = 0;
    let bestSingleLine = start;
    let bestSingleScore = 0;
    for (let i = 1; i < len; i++) {
        if (lineScores[i] > bestSingleScore) { bestSingleScore = lineScores[i]; bestSingleLine = start + i; }
    }
    for (let off = 1; off + maxLines <= len; off++) {
        curSum += lineScores[off + maxLines - 1] - lineScores[off - 1];
        if (curSum > bestSum) { bestSum = curSum; bestOffset = off; }
    }
    if (bestSingleScore > 0 && bestSingleLine - start >= Math.floor(maxLines * 0.7)) {
        return Math.max(start, Math.min(Math.max(bestSingleLine - Math.floor(maxLines / 3), start + bestOffset), end - maxLines + 1));
    }
    return start;
}

function capEditWindowBytes(out, path, winStart, end, maxBytes) {
    const cap = Math.max(300, maxBytes - 80);
    const kept = [];
    let used = 0;
    let lastLn = winStart - 1;
    for (const line of out) {
        const lb = Buffer.byteLength(line, "utf8") + 1;
        if (kept.length >= 6 && used + lb > cap) break;
        kept.push(line);
        used += lb;
        const m = LINE_PREFIX_RE.exec(line);
        if (m) lastLn = Number(m[1]);
    }
    if (lastLn < winStart + 3) return null;
    if (lastLn < end) kept.push(`… (+${end - lastLn} more lines; open ${path}:L${lastLn + 1}-L${end})`);
    return kept.join("\n");
}

export function sliceContiguousEditWindow(lines, path, from, to, qTerms, qLiterals, maxLines = 48, maxBytes = Infinity) {
    if (!lines) return null;
    const start = Math.max(1, from);
    const end = Math.min(lines.length, to);
    if (start > end) return null;
    let winStart = start;
    if (end - start + 1 > maxLines) {
        const terms = [...(qTerms ?? []), ...(qLiterals ?? [])].map((t) => String(t).toLowerCase()).filter((t) => t.length >= 3);
        if (terms.length > 0) winStart = findBestEditWindowStart(lines, start, end, terms, maxLines);
    }
    const winEnd = Math.min(end, winStart + maxLines - 1);
    const out = winStart > start ? [`// slice of ${path}:L${start}-L${end} (showing L${winStart}-L${winEnd})`] : [];
    for (let ln = winStart; ln <= winEnd; ln++) out.push(fmtLine(ln, lines[ln - 1]));
    if (winEnd < end) out.push(`… (+${end - winEnd} more lines; open ${path}:L${winEnd + 1}-L${end})`);
    const rendered = out.join("\n");
    if (!Number.isFinite(maxBytes) || Buffer.byteLength(rendered, "utf8") <= maxBytes) return rendered;
    return capEditWindowBytes(out, path, winStart, end, maxBytes);
}
