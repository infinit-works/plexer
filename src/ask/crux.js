/** Source span slicing, query-aware crux synthesis, and contiguous edit-envelope window selection. */
import { LINE_PREFIX_RE, fmtLine } from "../util/spans.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";

export const MAX_SPAN_LINES = 80;
export const MAX_CONTIGUOUS_TOP_LINES = 65;
export const MAX_CONTIGUOUS_SECONDARY_LINES = 48;
export const MAX_CRUX_LINES = 30;
const BRANCH_RE = /\b(?:if|elseif|else\s+if)\b/;
const moreLinesNote = (path, nextLn, end) => `… (+${end - nextLn + 1} more lines; open ${path}:L${nextLn}-L${end})`;

export function sliceSpan(lines, path, from, to, maxLines = MAX_SPAN_LINES) {
    if (!lines) return null;
    const start = Math.max(1, from), end = Math.min(lines.length, to);
    const slice = lines.slice(start - 1, end).map((line, idx) => fmtLine(start + idx, line));
    return slice.length > maxLines
        ? [...slice.slice(0, maxLines), moreLinesNote(path, start + maxLines, end)].join("\n")
        : slice.join("\n");
}

const PREPROC_OR_ATTR_RE = /^#(?:include|define|ifdef|ifndef|endif|pragma|if|else|elif|undef|error|\[)/;

function findCruxBlockCommentLines(slice) {
    const block = new Set(), run = [];
    let endTok = null;
    const flushRun = () => {
        if (run.length >= 3) for (const idx of run) block.add(idx);
        run.length = 0;
    };
    const mark = (i) => {
        flushRun();
        block.add(i);
    };
    for (let i = 0; i < slice.length; i++) {
        const t = slice[i].trim();
        if (endTok) {
            mark(i);
            if (t.includes(endTok)) endTok = null;
        } else if (t.startsWith('"""') || t.startsWith("'''") || t.startsWith("/*") || t.startsWith("--[[")) {
            mark(i);
            const isPy = t[0] === '"' || t[0] === "'";
            const q = isPy ? t.slice(0, 3) : (t.startsWith("/*") ? "*/" : "]]");
            const afterOpen = isPy ? t.slice(3) : t.slice(q === "*/" ? 2 : 4);
            if (!afterOpen.includes(q)) endTok = q;
        } else if (/^(?:\/\/|--|#)/.test(t) && !PREPROC_OR_ATTR_RE.test(t)) run.push(i);
        else flushRun();
    }
    flushRun();
    return block;
}

function countParenDelta(line) {
    let delta = 0, quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === "\\" && i + 1 < line.length) { i++; continue; }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "/" && line[i + 1] === "/") break;
        if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
        if (ch === "(") delta++;
        else if (ch === ")") delta--;
    }
    return delta;
}

function buildQueryCruxMatcher(qTerms, qStems) {
    const exactOrPlural = new Set();
    for (const qt of qTerms) {
        exactOrPlural.add(qt);
        exactOrPlural.add(`${qt}s`);
        if (qt.endsWith("s") && qt.length > 1) exactOrPlural.add(qt.slice(0, -1));
    }
    const stemPrefix2 = new Set([...qStems].filter((qs) => qs.length >= 4).map((qs) => qs.slice(0, 2)));
    const stemHitCache = new Map();
    const isStemMatch = (tok) => {
        if (!stemPrefix2.size || tok.length < 4 || !stemPrefix2.has(tok.slice(0, 2))) return false;
        let hit = stemHitCache.get(tok);
        if (hit === undefined) {
            const st = stemToken(tok);
            stemHitCache.set(tok, (hit = st.length >= 4 && qStems.has(st)));
        }
        return hit;
    };
    return { exactOrPlural, isStemMatch };
}

function parseStaticCruxLineSignals(raw) {
    const trimmed = raw.trim();
    if (!trimmed || /^[\s};,)\]]*$/.test(trimmed) || /^end[\s,)]*$/.test(trimmed)) return { skip: true };
    const staticBonus =
        (/\b(return|throw|yield|error|assert)\b/.test(trimmed) ? 1.5 : 0) +
        (/\b(?:[A-Z0-9_]*(?:LIMIT|MAX|MIN|PASS|PASSES|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD)[A-Z0-9_]*)\b/.test(trimmed) ? 2.5 : 0) +
        (/\b(?:[A-Za-z_]\w*\s*(?:==|~=|!=|===|!==)\s*(?:true|false|nil|null|0|[A-Za-z_]\w*)|\w+\s*=\s*(?:true|false|nil|null|0))\b/.test(trimmed) ? 1.5 : 0) +
        (/\b(if|else\s+if|switch|match|for|while|await)\b|[A-Za-z0-9_]+\s*\(/.test(trimmed) ? 1.0 : 0);
    return {
        skip: false, trimmed, lowerTrimmed: null, staticBonus,
        isComment: /^(\/\/|\/\*|\*|--|#)/.test(trimmed) && !PREPROC_OR_ATTR_RE.test(trimmed),
        isReturnStmt: /\breturn\b/.test(trimmed),
    };
}

function scoreCruxInteriorLines(slice, { start, sigCount, blockCommentLines, qTerms, qStems, isExcluded, qExactCode, qLiterals }) {
    const lineTokSets = slice.map((raw) => new Set(tokenize(raw)));
    const lineExactSets = qExactCode?.size ? slice.map((raw) => new Set(tokenizeExact(raw))) : null;
    const staticSigs = slice.map(parseStaticCruxLineSignals);
    const qLitList = qLiterals?.size ? [...qLiterals] : null;
    const { exactOrPlural, isStemMatch } = buildQueryCruxMatcher(qTerms, qStems);
    const tokLineFreq = new Map();
    for (const sToks of lineTokSets) {
        for (const tok of sToks) if (exactOrPlural.has(tok) || isStemMatch(tok)) tokLineFreq.set(tok, (tokLineFreq.get(tok) ?? 0) + 1);
    }
    const large = slice.length > 200, scoredLines = [];
    let lastReturnIdx = -1;
    for (let i = sigCount; i < slice.length; i++) {
        if (isExcluded(start + i) || blockCommentLines.has(i)) continue;
        const sig = staticSigs[i];
        if (sig.skip) continue;
        let score = 0, qMatches = 0;
        for (const tok of lineTokSets[i]) {
            const isExact = exactOrPlural.has(tok);
            if (!isExact && !isStemMatch(tok)) continue;
            const freq = tokLineFreq.get(tok) ?? 1;
            const rarity = large ? 0.4 + 3.2 / Math.pow(freq, 0.75) : 1 + 1.5 / Math.sqrt(freq);
            score += (isExact ? (sig.isComment ? 3.2 : 3.5) : (sig.isComment ? 2.7 : 3.0)) * rarity;
            qMatches++;
        }
        if (sig.isComment && qMatches < 2) continue;
        let bonus = sig.staticBonus;
        if (qLitList && qLitList.some((lit) => (sig.lowerTrimmed ??= sig.trimmed.toLowerCase()).includes(lit))) bonus += 10.0;
        if (lineExactSets?.[i] && qExactCode) {
            for (const ex of qExactCode) if (lineExactSets[i].has(ex)) bonus += 3.0;
        }
        if (sig.isReturnStmt) lastReturnIdx = i;
        scoredLines.push({ idx: i, score: (1 - i / slice.length) * 0.2 + score + bonus });
    }
    scoredLines.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return { scoredLines, lastReturnIdx };
}

function expandCruxWindows(slice, start, sigCount, chosen, scoredLines, lastReturnIdx, maxCruxLines, isExcluded) {
    const add = (idx, max = maxCruxLines) => {
        if (idx >= sigCount && idx < slice.length && !isExcluded(start + idx) && chosen.size < max) chosen.add(idx);
    };
    const addRange = (maxSize, fromIdx, toIdx) => {
        for (let idx = fromIdx; idx <= toIdx; idx++) add(idx, maxSize);
    };
    for (const p of scoredLines) {
        if (chosen.size >= maxCruxLines) break;
        if (!isExcluded(start + p.idx)) chosen.add(p.idx);
        const lineText = (slice[p.idx] ?? "").trim();
        const isBranch = BRANCH_RE.test(lineText), opensTable = /\b(?:return|type|interface)\b/.test(lineText) && lineText.endsWith("{");
        if (slice.length > 200 && p.score >= 12.0) {
            addRange(maxCruxLines, p.idx - 11, p.idx + 5);
            continue;
        }
        if (p.score < 2.5 && !isBranch && !opensTable) continue;
        add(p.idx + 1);
        if (isBranch || opensTable) add(p.idx + 2);
        if (opensTable && p.score >= 3.0) {
            for (let off = 3; off <= 6 && p.idx + off < slice.length && chosen.size < maxCruxLines + 3; off++) {
                if (!isExcluded(start + p.idx + off)) chosen.add(p.idx + off);
                if ((slice[p.idx + off] ?? "").trim().startsWith("}")) break;
            }
        }
        if (p.score >= 3.0) {
            add(p.idx - 1);
            if (BRANCH_RE.test(slice[p.idx - 2] ?? "")) add(p.idx - 2);
        }
        if (p.score >= 12.0) addRange(maxCruxLines + 4, p.idx - 3, p.idx + 5);
    }
    if (lastReturnIdx < 0) return;
    if (!isExcluded(start + lastReturnIdx)) chosen.add(lastReturnIdx);
    const retLine = (slice[lastReturnIdx] ?? "").trim();
    if (retLine.endsWith("{")) {
        for (let off = 1; off <= 14 && lastReturnIdx + off < slice.length; off++) {
            if (!isExcluded(start + lastReturnIdx + off)) chosen.add(lastReturnIdx + off);
            if ((slice[lastReturnIdx + off] ?? "").trim().startsWith("}")) break;
        }
    } else if (/^return\s+[A-Za-z_]\w*$/.test(retLine)) {
        for (let i = lastReturnIdx - 1, added = 0; i >= Math.max(sigCount, lastReturnIdx - 30) && added < 5; i--) {
            if (!isExcluded(start + i) && /^\s*[A-Za-z_]\w*\.[A-Za-z_]\w*\s*=\s*[A-Za-z_]\w*\s*$/.test(slice[i] ?? "")) {
                chosen.add(i);
                added++;
            }
        }
    }
}

export function synthesizeCrux(lines, path, from, to, qTerms, qStems, maxContiguous = MAX_CONTIGUOUS_TOP_LINES, excludeRanges = null, maxCruxLines = MAX_CRUX_LINES, qExactCode = null, qLiterals = null) {
    if (!lines) return null;
    const start = Math.max(1, from), end = Math.min(lines.length, to), slice = lines.slice(start - 1, end);
    if (!slice.length) return null;
    const isExcluded = (ln) => Boolean(excludeRanges?.some((r) => ln >= r.start && ln <= r.end));
    const blockCommentLines = findCruxBlockCommentLines(slice);
    if (slice.length <= maxContiguous && !excludeRanges?.length && blockCommentLines.size <= 16) {
        return slice.map((line, idx) => fmtLine(start + idx, line)).join("\n");
    }
    const chosen = new Set([0]);
    if (slice.length > 1) {
        let parenDepth = countParenDelta(slice[0]);
        let sigIdx = 0;
        while (sigIdx + 1 < Math.min(slice.length, 6) && (parenDepth > 0 || (/[,(]$/.test(slice[sigIdx].trim()) && !/[{;]$/.test(slice[sigIdx].trim())))) {
            chosen.add(++sigIdx);
            parenDepth += countParenDelta(slice[sigIdx]);
        }
        if (sigIdx + 1 < slice.length && /^\s*(?:\)|\{|->|=>|:)\s*/.test(slice[sigIdx + 1])) chosen.add(sigIdx + 1);
    }
    const sigCount = chosen.size;
    const { scoredLines, lastReturnIdx } = scoreCruxInteriorLines(
        slice, { start, sigCount, blockCommentLines, qTerms, qStems, isExcluded, qExactCode, qLiterals },
    );
    expandCruxWindows(slice, start, sigCount, chosen, scoredLines, lastReturnIdx, maxCruxLines, isExcluded);
    for (let i = 0; i < slice.length && chosen.size < Math.min(maxCruxLines, slice.length); i++) {
        const t = (slice[i] ?? "").trim();
        if (!isExcluded(start + i) && !blockCommentLines.has(i) && t && !/^[{}()[\];,]+$/.test(t)) chosen.add(i);
    }
    const maxChosen = maxCruxLines + 8, preSorted = [...chosen].sort((a, b) => a - b);
    const maxGap = maxContiguous >= 50 ? 8 : (maxContiguous >= 40 ? 5 : 3);
    for (let k = 1; k < preSorted.length && chosen.size < maxChosen; k++) {
        const prev = preSorted[k - 1], curr = preSorted[k], gap = curr - prev - 1;
        if (gap < 1 || (gap > maxGap && !(prev === 0 && start === 1 && curr <= 8)) || chosen.size + gap > maxChosen) continue;
        let blocked = false;
        for (let g = prev + 1; g < curr; g++) if (isExcluded(start + g)) blocked = true;
        if (!blocked) for (let g = prev + 1; g < curr; g++) chosen.add(g);
    }
    if (preSorted.length && preSorted[preSorted.length - 1] >= slice.length - 7 && !isExcluded(end)) {
        for (let g = preSorted[preSorted.length - 1] + 1; g < slice.length && chosen.size < maxChosen; g++) {
            if (!isExcluded(start + g)) chosen.add(g);
        }
    }
    const sorted = [...chosen].sort((a, b) => a - b);
    const omitLine = (a, b) => (a === b ? `  … (L${a} omitted)` : `  … (L${a}-L${b} omitted)`);
    const out = sorted.flatMap((idx, k) => {
        const ln = fmtLine(start + idx, slice[idx]);
        return k > 0 && idx > sorted[k - 1] + 1 ? [omitLine(start + sorted[k - 1] + 1, start + idx - 1), ln] : [ln];
    });
    if (sorted[sorted.length - 1] < slice.length - 1) out.push(omitLine(start + sorted[sorted.length - 1] + 1, end));
    return `${out.join("\n")}\n… (excerpt of ${slice.length}L — --full for whole span)`;
}

export function sliceContiguousEditWindow(lines, path, from, to, qTerms, qLiterals, maxLines = 48, maxBytes = Infinity) {
    if (!lines) return null;
    const start = Math.max(1, from), end = Math.min(lines.length, to), len = end - start + 1;
    if (len <= 0) return null;
    let winStart = start;
    if (len > maxLines) {
        const terms = [...(qTerms ?? []), ...(qLiterals ?? [])].map((t) => String(t).toLowerCase()).filter((t) => t.length >= 3);
        if (terms.length) {
            const scores = new Float32Array(len);
            let bestLine = start, bestSingle = 0, curSum = 0;
            for (let i = 0; i < len; i++) {
                const lower = (lines[start - 1 + i] ?? "").toLowerCase();
                let sc = 0;
                for (const t of terms) if (lower.includes(t)) sc += t.length >= 6 ? 1.4 : 1.0;
                scores[i] = sc;
                if (i < maxLines) curSum += sc;
                if (i >= 1 && sc > bestSingle) {
                    bestSingle = sc;
                    bestLine = start + i;
                }
            }
            let bestSum = curSum, bestOff = 0;
            for (let off = 1; off + maxLines <= len; off++) {
                curSum += scores[off + maxLines - 1] - scores[off - 1];
                if (curSum > bestSum) {
                    bestSum = curSum;
                    bestOff = off;
                }
            }
            if (bestSingle > 0 && bestLine - start >= Math.floor(maxLines * 0.7)) {
                winStart = Math.max(start, Math.min(Math.max(bestLine - Math.floor(maxLines / 3), start + bestOff), end - maxLines + 1));
            }
        }
    }
    const winEnd = Math.min(end, winStart + maxLines - 1);
    const out = winStart > start ? [`// slice of ${path}:L${start}-L${end} (showing L${winStart}-L${winEnd})`] : [];
    for (let ln = winStart; ln <= winEnd; ln++) out.push(fmtLine(ln, lines[ln - 1]));
    if (winEnd < end) out.push(moreLinesNote(path, winEnd + 1, end));
    const rendered = out.join("\n");
    if (!Number.isFinite(maxBytes) || Buffer.byteLength(rendered, "utf8") <= maxBytes) return rendered;
    const cap = Math.max(300, maxBytes - 80), kept = [];
    let used = 0, lastLn = winStart - 1;
    for (const line of out) {
        const lb = Buffer.byteLength(line, "utf8") + 1;
        if (kept.length >= 6 && used + lb > cap) break;
        kept.push(line);
        used += lb;
        const m = LINE_PREFIX_RE.exec(line);
        if (m) lastLn = Number(m[1]);
    }
    if (lastLn < winStart + 3) return null;
    if (lastLn < end) kept.push(moreLinesNote(path, lastLn + 1, end));
    return kept.join("\n");
}
