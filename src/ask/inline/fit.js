/**
 * Primary hit span sizing, call-site quoting, and anti-double-pay fitting (`src/ask/inline/fit.js`).
 */
import { isFileLikeNode } from "../../util/fs.js";
import { isTestPath, pushMap } from "../../util/paths.js";
import { LINE_PREFIX_RE, needlesForName, parseSpan, referenceLines, spanRange } from "../../util/spans.js";
import { MAX_CONTIGUOUS_SECONDARY_LINES, MAX_CONTIGUOUS_TOP_LINES, MAX_CRUX_LINES, MAX_SPAN_LINES, sliceContiguousEditWindow, sliceSpan, synthesizeCrux } from "../crux.js";
import { tokenize } from "../tokenize.js";
import { ANY_TRUNCATION_RE, HEADER_RE, HEAVY_OMISSION_RE, getInEdgesOf, prependMatchingFileConstants } from "./constants.js";

function collectCallersIntoQueue(inEdges, activeCallers, seenRel, byId, maxLen, viaNode, acceptCaller) {
    for (const e of inEdges ?? []) {
        if (seenRel.has(e.source) || activeCallers.length >= maxLen) continue;
        const sn = byId.get(e.source);
        if (!sn || isTestPath(sn.path) || !acceptCaller(sn)) continue;
        seenRel.add(e.source);
        activeCallers.push({ caller: sn, via: viaNode, sites: e.sites });
    }
}

function expandTransitiveCallSiteCallers(node, activeCallers, seenRel, srcIdx) {
    const { outCallsById, inCallEdgesById, inCallsById, byId } = srcIdx;
    const getEdges = (id) => getInEdgesOf(id, inCallEdgesById, inCallsById);
    for (const tid of outCallsById.get(node.id) ?? []) {
        const tn = byId.get(tid);
        if (tn && !isFileLikeNode(tn) && tn.name === node.name) collectCallersIntoQueue(getEdges(tn.id), activeCallers, seenRel, byId, 14, null, (sn) => !isFileLikeNode(sn));
    }
    for (const { caller } of [...activeCallers]) {
        if (!isFileLikeNode(caller)) collectCallersIntoQueue(getEdges(caller.id), activeCallers, seenRel, byId, 16, caller, () => true);
    }
    for (const { caller, via } of [...activeCallers]) {
        const cr = via && !isFileLikeNode(caller) ? spanRange(caller.span) : null;
        if (cr && cr.end - cr.start <= 20) collectCallersIntoQueue(getEdges(caller.id), activeCallers, seenRel, byId, 22, caller, () => true);
    }
    for (const { caller, via } of [...activeCallers]) {
        const cr = via && !isFileLikeNode(caller) && !caller.exported ? spanRange(caller.span) : null;
        if (cr && cr.end - cr.start <= 30) collectCallersIntoQueue(getEdges(caller.id), activeCallers, seenRel, byId, 22, caller, (sn) => sn.path === caller.path);
    }
}

function findEnclosingHeaderForSite(lines, minLine, lineNo) {
    const targetIndent = (lines[lineNo - 1] ?? "").search(/\S/);
    if (targetIndent <= 0) return null;
    for (let ln = lineNo - 1, stopAt = Math.max(minLine, lineNo - 60); ln >= stopAt; ln--) {
        const raw = lines[ln - 1] ?? "";
        const indent = raw.search(/\S/);
        if (indent >= 0 && indent < targetIndent && HEADER_RE.test(raw)) return { n: `L${ln}`, text: raw };
    }
    return null;
}

function resolveQuotesFromEdgeSites(caller, sites, excludeRanges, cLen, readLines) {
    if (!Array.isArray(sites) || !sites.length) return null;
    const lines = readLines(caller.path);
    if (!lines?.length) return null;
    const cRange = spanRange(caller.span);
    const minLine = cRange ? Math.max(1, cRange.start) : 1;
    const maxLine = cRange ? Math.min(lines.length, cRange.end) : lines.length;
    const maxMatches = isFileLikeNode(caller) ? 4 : cLen > 120 ? 6 : 2;
    const seen = new Set(), quotes = [];
    for (const ln of sites) {
        if (!Number.isInteger(ln) || ln < minLine || ln > maxLine || seen.has(ln)) continue;
        if (excludeRanges.some((r) => ln >= r.start && ln <= r.end)) continue;
        const text = lines[ln - 1];
        if (!text?.trim()) continue;
        seen.add(ln);
        quotes.push({ n: `L${ln}`, text, header: cLen > 120 ? findEnclosingHeaderForSite(lines, minLine, ln) : null });
        if (quotes.length >= maxMatches) break;
    }
    return quotes;
}

function collectHitCallSiteQuotes(node, activeCallers, readLines, wantsCallSites, isMultiQuery) {
    const targetNeedles = needlesForName(node.name), targetSpan = spanRange(node.span);
    const maxQuotesTotal = wantsCallSites ? 26 : (isMultiQuery ? 3 : 5);
    const callerSpansByPath = new Map();
    for (const { caller } of activeCallers) {
        if (!isFileLikeNode(caller)) { const sr = spanRange(caller.span); if (sr) pushMap(callerSpansByPath, caller.path, sr); }
    }
    const callSites = [];
    for (const { caller, via, sites } of activeCallers.slice(0, maxQuotesTotal)) {
        const excludeRanges = [];
        if (caller.path === node.path && targetSpan && caller.id !== node.id) excludeRanges.push(targetSpan);
        if (via && caller.path === via.path && caller.id !== via.id) { const vr = spanRange(via.span); if (vr) excludeRanges.push(vr); }
        const cRange = spanRange(caller.span), cLen = cRange ? cRange.end - cRange.start : 0;
        const fl = isFileLikeNode(caller);
        for (const sr of callerSpansByPath.get(caller.path) ?? []) {
            if (fl || (cRange && sr.start >= cRange.start && sr.end <= cRange.end && sr.end - sr.start < cLen)) excludeRanges.push(sr);
        }
        const needles = via ? [...needlesForName(via.name), ...targetNeedles] : targetNeedles;
        const quotes = resolveQuotesFromEdgeSites(caller, sites, excludeRanges, cLen, readLines) ?? referenceLines(caller.path, caller.span, needles, readLines, {
            excludeRanges, maxMatches: fl ? 4 : cLen > 120 ? 6 : 2, includeHeaderContext: cLen > 120,
        }).filter((q) => { const t = q.text.trim(); return !t.startsWith("--") && !t.startsWith("//") && !t.startsWith("*"); });
        const viaTag = via ? ` [via ${via.name}]` : "";
        const label = fl ? `${caller.path} (module)` : `${caller.name} (${caller.path}:${caller.span})`;
        if (!quotes.length) { if (!fl) callSites.push(`${label}${viaTag}`); }
        else {
            for (const q of quotes) {
                const txt = q.text.trim();
                const hdr = q.header && q.header.n !== q.n ? ` [in ${q.header.n}: ${q.header.text.trim().slice(0, 48)}]` : "";
                callSites.push(`${label}${viaTag}${hdr} → ${q.n}: ${txt.length > 110 ? `${txt.slice(0, 107)}…` : txt}`);
            }
        }
        if (callSites.length >= maxQuotesTotal) break;
    }
    return callSites;
}

function populateHitRelationsAndCallSites(h, hitIdx, node, srcIdx, readLines, wantsCallSites, isMultiQuery) {
    const { outCallsById, inCallEdgesById, inCallsById, byId } = srcIdx;
    const rel = [], seenRel = new Set([node.id]);
    const maxOutRel = hitIdx === 0 ? 4 : 2, maxTotalRel = hitIdx === 0 ? 8 : hitIdx === 1 ? 4 : 2;
    for (const tid of outCallsById.get(node.id) ?? []) {
        if (rel.length >= maxOutRel || seenRel.has(tid)) continue;
        const tn = byId.get(tid);
        if (!tn || isFileLikeNode(tn)) continue;
        seenRel.add(tid);
        rel.push(`→ ${tn.name} (${tn.path}:${tn.span})`);
    }
    const directCallers = [];
    for (const e of getInEdgesOf(node.id, inCallEdgesById, inCallsById)) {
        if (seenRel.has(e.source)) continue;
        const sn = byId.get(e.source);
        if (!sn) continue;
        seenRel.add(e.source);
        if (isTestPath(sn.path)) continue;
        directCallers.push({ caller: sn, via: null, sites: e.sites });
        if (!isFileLikeNode(sn) && rel.length < maxTotalRel) rel.push(`← ${sn.name} (${sn.path}:${sn.span})`);
    }
    if (rel.length) h.related = rel;
    const activeCallers = wantsCallSites ? directCallers : directCallers.filter((c) => !isFileLikeNode(c.caller));
    if (hitIdx !== 0 || !activeCallers.length || activeCallers.length > 20) return;
    if (wantsCallSites && activeCallers.length <= 12) expandTransitiveCallSiteCallers(node, activeCallers, seenRel, srcIdx);
    const callSites = collectHitCallSiteQuotes(node, activeCallers, readLines, wantsCallSites, isMultiQuery);
    if (callSites.length) { h.callSites = callSites; if (wantsCallSites) h.wantsCallSites = true; }
}

function resolveEditEnvelopePrimarySpan(h, node, rawSpan, lines, nodesByPath, editEnvelope) {
    let s = rawSpan, spanLen = s.end - s.start + 1;
    if (editEnvelope && lines && spanLen <= 14 && node?.kind === "function") {
        const enc = (nodesByPath.get(s.path) ?? []).find((pn) => {
            if (pn.id === node.id || (pn.kind !== "function" && pn.kind !== "method")) return false;
            const ps = parseSpan(`${pn.path}:${pn.span}`);
            const pLen = ps ? ps.end - ps.start + 1 : 0;
            return Boolean(ps && ps.start <= s.start && ps.end >= s.end && pLen > spanLen && pLen <= 60);
        });
        const ps = enc ? parseSpan(`${enc.path}:${enc.span}`) : null;
        if (ps && enc) { h.pointer = `${enc.path}:${enc.span}`; h.title = `${enc.name} · ${enc.kind}`; s = ps; spanLen = ps.end - ps.start + 1; }
    }
    const effStart = lines && spanLen <= 6 ? Math.max(1, s.start - 3) : (editEnvelope && s.start <= 25 && s.end <= 52 ? 1 : s.start);
    let effEnd = lines && spanLen <= 6 ? Math.min(lines.length, s.end + 3) : s.end;
    if (editEnvelope && lines && spanLen <= 48) {
        const nextTiny = (nodesByPath.get(s.path) ?? []).find((nn) => {
            if (nn.id === node?.id || isFileLikeNode(nn)) return false;
            const ns = parseSpan(`${nn.path}:${nn.span}`);
            return Boolean(ns && ns.start >= s.end + 1 && ns.start <= s.end + 3 && ns.end - ns.start + 1 <= 10 && ns.end - effStart + 1 <= 54);
        });
        const ns = nextTiny ? parseSpan(`${nextTiny.path}:${nextTiny.span}`) : null;
        if (ns) effEnd = ns.end;
    }
    return { s, spanLen, effStart, effEnd };
}

export function recordInlinedCode(defaultPath, code, inlinedLinesByPath) {
    if (!code) return;
    let curPath = defaultPath;
    for (const line of code.split("\n")) {
        if (line.startsWith("// ")) {
            const hdr = /^\/\/ (?:same-file (?:helper|caller)|cross-file (?:callee|caller)|exported type): .+ \(([^():]+):L\d+/.exec(line)
                ?? /^\/\/ module (?:context|return) \(([^():]+)(?::L\d+[^)]*)?\):/.exec(line);
            if (hdr?.[1]) { curPath = hdr[1]; continue; }
        }
        const lm = LINE_PREFIX_RE.exec(line);
        if (lm && curPath) {
            let set = inlinedLinesByPath.get(curPath);
            if (!set) { set = new Set(); inlinedLinesByPath.set(curPath, set); }
            set.add(Number(lm[1]));
        }
    }
}

export function isSpanFullyInlined(path, start, end, inlinedLinesByPath) {
    const set = path && end >= start ? inlinedLinesByPath.get(path) : null;
    if (!set || set.size < end - start + 1) return false;
    for (let ln = start; ln <= end; ln++) if (!set.has(ln)) return false;
    return true;
}

export function dedupeSubsequentInlinedHits(hits, afterHitRef, state) {
    const startIdx = hits.indexOf(afterHitRef);
    if (startIdx < 0) return;
    const prior = new Map();
    for (let k = 0; k <= startIdx; k++) {
        if (!hits[k]?.code) continue;
        const spk = parseSpan(hits[k].pointer);
        recordInlinedCode(spk?.path ?? (hits[k].pointer?.split(":")[0] || ""), hits[k].code, prior);
    }
    for (let j = startIdx + 1; j < hits.length; j++) {
        const hj = hits[j];
        if (!hj?.code) continue;
        const sp = parseSpan(hj.pointer);
        if (sp && isSpanFullyInlined(sp.path, sp.start, sp.end, prior)) {
            state.totalInlinedBytes = Math.max(0, state.totalInlinedBytes - Buffer.byteLength(hj.code, "utf8"));
            delete hj.code;
            delete hj.fileLines;
            delete hj.completeSpan;
        }
    }
}

function isAntiDoublePayEnabled(opts) {
    if (opts?.antiDoublePay === false || opts?.antiDoublePayTurn0 === false) return false;
    if (opts?.antiDoublePay === true || opts?.antiDoublePayTurn0 === true) return true;
    return process.env.PLEXER_NO_ANTI_DOUBLE_PAY !== "1";
}

function buildPrimaryHitRenderParams(hits, node, spanLen, effSpanLen, state) {
    const {
        opts, isMultiQuery, editEnvelope, inlinedHitCount, totalInlinedBytes, maxTotalBytes,
        maxTopSpanLines, maxSecondarySpanLines, maxSubQuerySpanLines, maxDominantSpanLines,
    } = state;
    const isSubSec = isMultiQuery && (opts.subQueryIndex ?? 0) > 0;
    const isDomTop = !isSubSec && inlinedHitCount === 0 && (hits.length === 1 || (hits[0]?.score ?? 0) >= 1.15 * (hits[1]?.score ?? 0) || opts.maxHitsToInline === 1);
    const isTopOrAfterTiny = inlinedHitCount === 0 || (editEnvelope && totalInlinedBytes < 500);
    const adp = isAntiDoublePayEnabled(opts);
    const remBytes = Math.max(0, maxTotalBytes - totalInlinedBytes);
    let maxContiguous;
    if (isTopOrAfterTiny) {
        if (editEnvelope) {
            if (maxTopSpanLines !== null) {
                const envCap = adp && !isMultiQuery ? maxTopSpanLines : Math.min(maxTopSpanLines, 80);
                maxContiguous = effSpanLen <= envCap ? envCap : (isMultiQuery ? Math.min(maxTopSpanLines, 56) : Math.min(maxTopSpanLines, 78));
            } else {
                maxContiguous = effSpanLen <= 56 ? 56 : (isMultiQuery ? 44 : 52);
            }
        } else if (isSubSec) {
            maxContiguous = maxSubQuerySpanLines ?? 30;
        } else if (isDomTop) {
            const domCap = maxDominantSpanLines ?? 80;
            maxContiguous = maxDominantSpanLines !== null && adp && effSpanLen <= domCap ? domCap : Math.min(domCap, 95);
        } else if (isMultiQuery) {
            maxContiguous = maxTopSpanLines !== null ? Math.min(maxTopSpanLines, 60) : 60;
        } else if (maxTopSpanLines !== null) {
            maxContiguous = adp && effSpanLen <= maxTopSpanLines ? maxTopSpanLines : Math.min(maxTopSpanLines, 75);
        } else {
            maxContiguous = MAX_CONTIGUOUS_TOP_LINES;
        }
    } else {
        const baseSec = maxSecondarySpanLines ?? MAX_CONTIGUOUS_SECONDARY_LINES;
        const secCap = Number.isFinite(remBytes) && remBytes < 1200 ? Math.min(24, baseSec) : baseSec;
        maxContiguous = editEnvelope
            ? (maxSecondarySpanLines !== null ? (effSpanLen <= baseSec ? baseSec : Math.max(Math.min(44, baseSec), secCap)) : (effSpanLen <= secCap ? secCap : 34))
            : secCap;
    }
    const maxCrux = isFileLikeNode(node) ? (spanLen > 200 ? 22 : 16) : inlinedHitCount !== 0 ? 18 : editEnvelope ? 26 : isSubSec ? 16 : (isMultiQuery ? 28 : MAX_CRUX_LINES);
    return { isTopOrAfterTiny, maxSpan: inlinedHitCount < 2 ? MAX_SPAN_LINES : 40, maxContiguous, maxCrux };
}

function shouldDropAntiDoublePayExcerpt(code, effSpanLen, state) {
    if (!isAntiDoublePayEnabled(state.opts) || state.inlinedHitCount <= 0 || state.full) return false;
    if (state.dropHeavyOmissionOverLines > 0 && effSpanLen > state.dropHeavyOmissionOverLines && HEAVY_OMISSION_RE.test(code)) return true;
    if (ANY_TRUNCATION_RE.test(code)) {
        let emitted = 0;
        for (const line of String(code ?? "").split("\n")) if (LINE_PREFIX_RE.test(line)) emitted++;
        if (emitted < 35 && effSpanLen > Math.max(45, emitted + 15)) return true;
    }
    return false;
}

function fitPrimaryCodeWithinBudget(code, state, { lines, s, effStart, effEnd, hitQTerms, isTopOrAfterTiny }) {
    const { full, editEnvelope, isMultiQuery, maxHitsToInline, maxTotalBytes, explicitMaxBytes, zeroReserveUnderLines, qStems } = state;
    const effSpanLen = effEnd - effStart + 1;
    const helperReserve = state.inlinedHitCount > 0
        ? ((editEnvelope || (zeroReserveUnderLines > 0 && effSpanLen <= zeroReserveUnderLines)) && effSpanLen <= MAX_CONTIGUOUS_SECONDARY_LINES ? 0
            : (isMultiQuery && maxHitsToInline >= 2 && state.inlinedHitCount === 1 ? 250 : Math.min(950, Math.floor(maxTotalBytes * 0.28))))
        : 0;
    const effectiveBudget = !explicitMaxBytes && isTopOrAfterTiny && editEnvelope && effSpanLen <= 52 ? Math.max(maxTotalBytes, 2550) : maxTotalBytes - helperReserve;
    if ((state.inlinedHitCount === 0 && !isMultiQuery && !explicitMaxBytes) || state.totalInlinedBytes + Buffer.byteLength(code, "utf8") <= effectiveBudget) {
        return shouldDropAntiDoublePayExcerpt(code, effSpanLen, state) ? null : code;
    }
    let shrunk = code;
    if (editEnvelope && !full) shrunk = sliceContiguousEditWindow(lines, s.path, effStart, effEnd, hitQTerms, state.qLiterals, state.inlinedHitCount === 0 ? 34 : 24, Math.max(0, effectiveBudget - state.totalInlinedBytes));
    else if (state.inlinedHitCount === 0) shrunk = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, 34, null, 20, state.qExactCode, state.qLiterals);
    else if (!full) shrunk = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, editEnvelope ? 26 : 16, null, editEnvelope ? 18 : 12, state.qExactCode, state.qLiterals);
    if (!shrunk || (state.inlinedHitCount > 0 && state.totalInlinedBytes + Buffer.byteLength(shrunk, "utf8") > effectiveBudget)) return null;
    return shouldDropAntiDoublePayExcerpt(shrunk, effSpanLen, state) ? null : shrunk;
}

export function inlinePrimaryHitSpan(h, hitIdx, hits, state) {
    const { srcIdx, readLines, shownPointers, qTerms, qStems, full, isMultiQuery, editEnvelope, wantsCallSites, maxHitsToInline, maxTotalBytes, primaryMeta, deferredFourthHits } = state;
    const { cruxByPointer, fileSpanByPath, nodeByPointer, nodesByPath } = srcIdx;
    const node = nodeByPointer.get(h.pointer), nodeFileLike = isFileLikeNode(node);
    if (node && !nodeFileLike && !h.related) populateHitRelationsAndCallSites(h, hitIdx, node, srcIdx, readLines, wantsCallSites, isMultiQuery);
    if (shownPointers.has(h.pointer)) { if (hitIdx === 0) state.inlinedHitCount++; return; }
    const effMaxHits = (!full && state.opts.maxHitsToInline !== undefined) ? Math.min(3, maxHitsToInline) : (nodeFileLike && !wantsCallSites ? maxHitsToInline + 1 : maxHitsToInline);
    if (state.inlinedHitCount >= effMaxHits || state.totalInlinedBytes >= maxTotalBytes) return;
    const rawSpan = parseSpan(h.pointer) ?? (fileSpanByPath.has(h.pointer) ? parseSpan(`${h.pointer}:${fileSpanByPath.get(h.pointer)}`) : null);
    if (!rawSpan) return;
    const rawSpanLen = rawSpan.end - rawSpan.start + 1;
    if (!full && !editEnvelope && !(state.bypassCruxUnderLines > 0 && rawSpanLen <= state.bypassCruxUnderLines)) {
        const crux = cruxByPointer.get(h.pointer);
        if (crux) {
            const cruxCode = `${crux}\n… (excerpt — full definition at ${h.pointer}; rerun with --full)`;
            const cBytes = Buffer.byteLength(cruxCode, "utf8");
            if (state.inlinedHitCount === 0 || state.totalInlinedBytes + cBytes <= maxTotalBytes) {
                h.code = cruxCode; state.totalInlinedBytes += cBytes; shownPointers.add(h.pointer); state.inlinedHitCount++;
            }
            return;
        }
    }
    const origPointer = h.pointer;
    const lines = readLines(rawSpan.path);
    const { s, spanLen, effStart, effEnd } = resolveEditEnvelopePrimarySpan(h, node, rawSpan, lines, nodesByPath, editEnvelope);
    const skip = isSpanFullyInlined(s.path, s.start, s.end, state.inlinedLinesByPath)
        || (node?.kind === "type" && spanLen > 24 && !qTerms.has("type") && !qTerms.has((node.name ?? "").toLowerCase()))
        || (isMultiQuery && wantsCallSites && spanLen > 300 && !nodeFileLike)
        || (isMultiQuery && hitIdx > 0 && (h.score ?? 0) < (wantsCallSites && maxHitsToInline >= 2 ? 0.45 : 0.86))
        || (state.inlinedHitCount > 0 && ((wantsCallSites && nodeFileLike) || (spanLen > 500 && !nodeFileLike) || (node?.kind === "type" && spanLen > 20)));
    if (skip) return;
    const params = buildPrimaryHitRenderParams(hits, node, spanLen, effEnd - effStart + 1, state);
    const hitQTerms = new Set(qTerms);
    for (const oh of hits.slice(0, 6)) if (oh.pointer.startsWith(`${s.path}:`)) for (const t of tokenize(oh.title.split(" · ")[0] ?? "")) hitQTerms.add(t);
    let code = full
        ? sliceSpan(lines, s.path, effStart, effEnd, params.maxSpan)
        : editEnvelope
            ? sliceContiguousEditWindow(lines, s.path, effStart, effEnd, hitQTerms, state.qLiterals, params.maxContiguous, maxTotalBytes)
            : synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, params.maxContiguous, null, params.maxCrux, state.qExactCode, state.qLiterals);
    if (!code) return;
    if (!full && lines && spanLen <= 3 && lines.length > 15) {
        if (editEnvelope) {
            const exp = sliceSpan(lines, s.path, Math.max(1, effStart - 4), Math.min(lines.length, effEnd + 8), 16);
            if (exp) code = exp;
        } else {
            const fc = synthesizeCrux(lines, s.path, 1, lines.length, hitQTerms, qStems, 18, [{ start: effStart, end: effEnd }], MAX_CRUX_LINES, state.qExactCode, state.qLiterals);
            if (fc && fc !== code) code = `${code}\n// module context (${s.path}):\n${fc}`;
        }
    }
    if (lines) code = prependMatchingFileConstants(code, lines, s.path, effStart, effEnd, state.constsByPath, qTerms, qStems, state.inlinedLinesByPath, state);
    if (state.inlinedHitCount >= 3) { deferredFourthHits.push({ h, code }); state.inlinedHitCount++; return; }
    code = fitPrimaryCodeWithinBudget(code, state, { lines, s, effStart, effEnd, hitQTerms, isTopOrAfterTiny: params.isTopOrAfterTiny });
    if (!code) return;
    h.code = code;
    if (lines) {
        h.fileLines = lines.length;
        h.completeSpan = !code.includes("… (+") && !code.includes("… (") && !/^…$/m.test(code) && !code.startsWith("// slice of ");
    }
    recordInlinedCode(s.path, code, state.inlinedLinesByPath);
    if (origPointer) shownPointers.add(origPointer);
    shownPointers.add(h.pointer);
    state.totalInlinedBytes += Buffer.byteLength(code, "utf8");
    primaryMeta.set(state.inlinedHitCount, { h, node, s, lines, spanLen, effStart, effEnd, maxContiguous: params.maxContiguous, maxCrux: params.maxCrux, hitQTerms });
    state.inlinedHitCount++;
}
