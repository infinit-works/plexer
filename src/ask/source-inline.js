/**
 * Source span inlining, direct SQLite v4 call-site quoting, helper expansion,
 * and Turn-0 edit-envelope context packing for `plexer ask`.
 */
import { basename, resolve } from "node:path";
import { registerGraphCacheClearer } from "../context/graph-store.js";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { isTestPath, pushMap } from "../util/paths.js";
import { LINE_PREFIX_RE, fileReader, fmtLine, hasInlinedLine, needlesForName, parseSpan, referenceLines, resolveSafeRepoFile, spanRange } from "../util/spans.js";
import { createLayeredMapView, getSqliteEdgeList, graphEdgeCount, hasLazyUnloadedEdges } from "./corpus.js";
import { MAX_CONTIGUOUS_SECONDARY_LINES, MAX_CONTIGUOUS_TOP_LINES, MAX_CRUX_LINES, MAX_SPAN_LINES, sliceContiguousEditWindow, sliceSpan, synthesizeCrux } from "./crux.js";
import * as indexFile from "./index-file.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";

const { extractLiterals } = indexFile;
const SOURCE_TOP_HITS = 4;
const MAX_CACHED_SOURCE_FILES = 256;
const INLINE_INDEX_EDGE_RELS = new Set(["calls", "interface_dispatch", "reexports", "imports", "implements"]);
const GENERIC_HELPER_VERB_TOKENS = new Set(["format", "get", "set", "run", "read", "write"]);
const TINY_TYPE_OR_PROP_KINDS = new Set(["type", "interface", "property", "field", "enum_member"]);
const HEADER_RE = /^\s*(?:async\s+)?(?:function\b|local\s+function\b|def\s+|fn\s+|if\b|else\b|elif\b|for\b|while\b|switch\b|match\b|try\b|catch\b|public\b|private\b|export\b)/;
const GUARD_CONST_RE = /(?:LIMIT|MAX|MIN|PASS|PASSES|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD)/;
const HEAVY_OMISSION_RE = /… \(\+(?:[2-9]\d|\d{3,}) more lines|… \(excerpt of \d+L/;
const ANY_TRUNCATION_RE = /… \(\+\d+ more lines|… \(excerpt|… \(\d+ lines omitted\)|… \(continued at /;
const ESC_RE = /[.*+?^${}()|[\]\\]/g;

const askSourceLinesCache = new Map();
registerGraphCacheClearer(() => askSourceLinesCache.clear());

const isTypeKind = (k) => k === "type" || k === "interface" || k === "struct";
const edgeMatchesInline = (e, byId) => INLINE_INDEX_EDGE_RELS.has(e.relation) || (e.relation === "references" && byId.get(e.target)?.kind === "field");
const getInEdgesOf = (id, inCallEdgesById, inCallsById) => inCallEdgesById?.get(id) ?? (inCallsById.get(id) ?? []).map((source) => ({ source, sites: undefined }));

function buildLazyInlineSourceIndex(graph, byId, nodesByPath) {
    let inEdges = null, outEdges = null;
    const outCache = new Map(), inCache = new Map(), inEdgeCache = new Map(), ptrCache = new Map();
    const findByPtr = (ptr) => {
        if (!ptr) return undefined;
        if (ptrCache.has(ptr)) return ptrCache.get(ptr);
        const colon = ptr.indexOf(":");
        const pathKey = colon >= 0 ? ptr.slice(0, colon) : ptr;
        let picked;
        for (const n of nodesByPath.get(pathKey) ?? []) {
            const fl = isFileLikeNode(n);
            if ((fl ? n.path : `${n.path}:${n.span}`) === ptr && (!picked || !fl)) picked = n;
        }
        ptrCache.set(ptr, picked);
        return picked;
    };
    const getInFiltered = (id) => {
        let f = inEdgeCache.get(id);
        if (f !== undefined) return f;
        const list = hasLazyUnloadedEdges(graph) ? getSqliteEdgeList(graph, id, false) : ((inEdges ??= graph._inEdges)?.get(id) ?? []);
        inEdgeCache.set(id, (f = list.filter((e) => edgeMatchesInline(e, byId))));
        return f;
    };
    return {
        byId, nodesByPath,
        nodeByPointer: { has: (p) => findByPtr(p) !== undefined, get: findByPtr },
        cruxByPointer: { has: (p) => Boolean(findByPtr(p)?.crux?.code), get: (p) => findByPtr(p)?.crux?.code },
        fileSpanByPath: {
            has: (p) => (nodesByPath.get(p) ?? []).some(isFileLikeNode),
            get: (p) => (nodesByPath.get(p) ?? []).find(isFileLikeNode)?.span,
        },
        outCallsById: {
            get(id) {
                let out = outCache.get(id);
                if (out !== undefined) return out;
                const list = hasLazyUnloadedEdges(graph) ? getSqliteEdgeList(graph, id, true) : ((outEdges ??= graph._outEdges)?.get(id) ?? []);
                outCache.set(id, (out = list.filter((e) => edgeMatchesInline(e, byId)).map((e) => e.target)));
                return out;
            },
        },
        inCallsById: {
            get(id) {
                let inc = inCache.get(id);
                if (inc === undefined) inCache.set(id, (inc = getInFiltered(id).map((e) => e.source)));
                return inc;
            },
        },
        inCallEdgesById: { get: getInFiltered },
    };
}

function getOrBuildInlineSourceIndex(graph, extraNodes = null) {
    if (!graph) {
        return {
            cruxByPointer: new Map(), fileSpanByPath: new Map(), nodeByPointer: new Map(), byId: new Map(),
            outCallsById: new Map(), inCallsById: new Map(), inCallEdgesById: new Map(), nodesByPath: new Map(),
        };
    }
    const edgeLen = graphEdgeCount(graph);
    const cached = graph._inlineSourceIndex;
    let baseIdx = cached && cached.nodeLen === graph.nodes.length && cached.edgeLen === edgeLen ? cached : null;
    if (!baseIdx) {
        const byId = graph._byId ?? new Map();
        if (graph._nodesByPath && graph._byId && "_outEdges" in graph && "_inEdges" in graph) {
            baseIdx = buildLazyInlineSourceIndex(graph, byId, graph._nodesByPath);
        } else {
            const cruxByPointer = new Map(), fileSpanByPath = new Map(), nodeByPointer = new Map();
            const outCallsById = new Map(), inCallsById = new Map(), inCallEdgesById = new Map(), nodesByPath = new Map();
            for (const n of graph.nodes) {
                if (!byId.has(n.id)) byId.set(n.id, n);
                const fl = isFileLikeNode(n);
                const ptr = fl ? n.path : `${n.path}:${n.span}`;
                if (!nodeByPointer.has(ptr) || !fl) nodeByPointer.set(ptr, n);
                if (n.crux?.code) cruxByPointer.set(`${n.path}:${n.span}`, n.crux.code);
                if (fl && n.span) fileSpanByPath.set(n.path, n.span);
                if (!fl && n.path) pushMap(nodesByPath, n.path, n);
            }
            for (const e of graph.edges) {
                if (!edgeMatchesInline(e, byId)) continue;
                pushMap(outCallsById, e.source, e.target);
                pushMap(inCallsById, e.target, e.source);
                pushMap(inCallEdgesById, e.target, e);
            }
            baseIdx = { cruxByPointer, fileSpanByPath, nodeByPointer, byId, outCallsById, inCallsById, inCallEdgesById, nodesByPath };
        }
        Object.defineProperty(graph, "_inlineSourceIndex", {
            value: { nodeLen: graph.nodes.length, edgeLen, ...baseIdx }, enumerable: false, configurable: true, writable: true,
        });
    }
    if (!extraNodes?.length) return baseIdx;
    const extraById = new Map(), extraPtr = new Map();
    for (const n of extraNodes) {
        if (!baseIdx.byId.has(n.id) && !extraById.has(n.id)) extraById.set(n.id, n);
        const ptr = isFileLikeNode(n) ? n.path : `${n.path}:${n.span}`;
        if (!baseIdx.nodeByPointer.has(ptr) && !extraPtr.has(ptr)) extraPtr.set(ptr, n);
    }
    return {
        ...baseIdx,
        nodeByPointer: createLayeredMapView(baseIdx.nodeByPointer, extraPtr),
        byId: createLayeredMapView(baseIdx.byId, extraById),
    };
}

function getFileConstantsList(path, lines, constsByPath) {
    if (constsByPath.has(path)) return constsByPath.get(path);
    const list = [];
    if (lines) {
        for (let i = 0; i < lines.length; i++) {
            const m = /^\s*(?:export\s+)?(?:local|const|let|var|pub\s+const|static)\s+([A-Z][A-Z0-9_]{2,})\b.*=/.exec(lines[i]);
            if (m) list.push({ name: m[1], lineNo: i + 1, text: lines[i] });
        }
    }
    constsByPath.set(path, list);
    return list;
}

function prependFileConstants(targetCode, lines, path, constsByPath, inlinedLinesByPath, state, matchFn, chargeBudget = false) {
    const seenPathLines = inlinedLinesByPath?.get(path);
    const out = [];
    let bytes = 0;
    for (const c of getFileConstantsList(path, lines, constsByPath)) {
        if (out.length >= 4) break;
        if (seenPathLines?.has(c.lineNo) || hasInlinedLine(targetCode, c.lineNo)) continue;
        if (!matchFn(c, new RegExp(`\\b${c.name}\\b`))) continue;
        const line = fmtLine(c.lineNo, c.text);
        const lBytes = Buffer.byteLength(line, "utf8") + 1;
        if (bytes + lBytes > 320) continue;
        if (state && !state.full && (chargeBudget || state.inlinedHitCount > 0) && state.totalInlinedBytes + bytes + lBytes > state.maxTotalBytes) break;
        out.push(line);
        bytes += lBytes;
    }
    if (chargeBudget && state && bytes > 0) state.totalInlinedBytes += bytes;
    return out.length ? `${out.join("\n")}\n${targetCode}` : targetCode;
}

function prependMatchingFileConstants(code, lines, path, effStart, effEnd, constsByPath, qTerms, qStems, inlinedLinesByPath, state) {
    const spanSlice = lines.slice(Math.max(0, effStart - 1), Math.min(lines.length, effEnd)).join("\n");
    return prependFileConstants(code, lines, path, constsByPath, inlinedLinesByPath, state, (c, re) =>
        re.test(code) || (re.test(spanSlice) && (/(?:LIMIT|MAX|MIN|PASS|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD|SYMBOL)/.test(c.name) || tokenize(c.name).some((t) => qTerms.has(t) || qStems.has(stemToken(t))))),
    );
}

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

function recordInlinedCode(defaultPath, code, inlinedLinesByPath) {
    if (!code) return;
    let curPath = defaultPath;
    for (const line of code.split("\n")) {
        const hdr = /^\/\/ (?:same-file (?:helper|caller)|cross-file (?:callee|caller)|exported type): .+ \(([^():]+):L\d+/.exec(line)
            ?? /^\/\/ module (?:context|return) \(([^():]+)(?::L\d+[^)]*)?\):/.exec(line);
        if (hdr?.[1]) { curPath = hdr[1]; continue; }
        const lm = LINE_PREFIX_RE.exec(line);
        if (lm && curPath) {
            let set = inlinedLinesByPath.get(curPath);
            if (!set) { set = new Set(); inlinedLinesByPath.set(curPath, set); }
            set.add(Number(lm[1]));
        }
    }
}

function isSpanFullyInlined(path, start, end, inlinedLinesByPath) {
    const set = path && end >= start ? inlinedLinesByPath.get(path) : null;
    if (!set || set.size < end - start + 1) return false;
    for (let ln = start; ln <= end; ln++) if (!set.has(ln)) return false;
    return true;
}

function dedupeSubsequentInlinedHits(hits, afterHitRef, state) {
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
        }
    }
}

function isAntiDoublePayEnabled(opts) {
    if (opts?.antiDoublePay === false || opts?.antiDoublePayTurn0 === false) return false;
    if (opts?.antiDoublePay === true || opts?.antiDoublePayTurn0 === true) return true;
    return process.env.PLEXER_NO_ANTI_DOUBLE_PAY !== "1";
}

function buildPrimaryHitRenderParams(hits, node, spanLen, effSpanLen, state) {
    const { opts, isMultiQuery, editEnvelope, inlinedHitCount, totalInlinedBytes, maxTotalBytes, geminiProfile } = state;
    const isSubSec = isMultiQuery && (opts.subQueryIndex ?? 0) > 0;
    const isDomTop = !isSubSec && inlinedHitCount === 0 && (hits.length === 1 || (hits[0]?.score ?? 0) >= 1.15 * (hits[1]?.score ?? 0) || opts.maxHitsToInline === 1);
    const isTopOrAfterTiny = inlinedHitCount === 0 || (editEnvelope && totalInlinedBytes < 500);
    const adp = isAntiDoublePayEnabled(opts);
    const remBytes = Math.max(0, maxTotalBytes - totalInlinedBytes);
    let maxContiguous;
    if (isTopOrAfterTiny) {
        if (editEnvelope) maxContiguous = geminiProfile ? (effSpanLen <= (adp && !isMultiQuery ? 120 : 80) ? (adp && !isMultiQuery ? 120 : 80) : (isMultiQuery ? 56 : 78)) : (effSpanLen <= 56 ? 56 : (isMultiQuery ? 44 : 52));
        else if (isSubSec) maxContiguous = geminiProfile ? 42 : 30;
        else if (isDomTop) maxContiguous = geminiProfile ? (adp && effSpanLen <= 125 ? 125 : 95) : 80;
        else if (isMultiQuery) maxContiguous = 60;
        else maxContiguous = geminiProfile ? (adp && effSpanLen <= 105 ? 105 : 75) : MAX_CONTIGUOUS_TOP_LINES;
    } else {
        const secCap = Number.isFinite(remBytes) && remBytes < 1200 ? 24 : MAX_CONTIGUOUS_SECONDARY_LINES;
        maxContiguous = editEnvelope ? (geminiProfile ? (effSpanLen <= 54 ? 54 : Math.max(44, secCap)) : (effSpanLen <= secCap ? secCap : 34)) : secCap;
    }
    const maxCrux = isFileLikeNode(node) ? (spanLen > 200 ? 22 : 16) : inlinedHitCount !== 0 ? 18 : editEnvelope ? 26 : isSubSec ? 16 : (isMultiQuery ? 28 : MAX_CRUX_LINES);
    return { isTopOrAfterTiny, maxSpan: inlinedHitCount < 2 ? MAX_SPAN_LINES : 40, maxContiguous, maxCrux };
}

function shouldDropAntiDoublePayExcerpt(code, effSpanLen, state) {
    if (!isAntiDoublePayEnabled(state.opts) || state.inlinedHitCount <= 0 || state.full) return false;
    if (state.geminiProfile && effSpanLen > 75 && HEAVY_OMISSION_RE.test(code)) return true;
    if (ANY_TRUNCATION_RE.test(code)) {
        let emitted = 0;
        for (const line of String(code ?? "").split("\n")) if (LINE_PREFIX_RE.test(line)) emitted++;
        if (emitted < 35 && effSpanLen > Math.max(45, emitted + 15)) return true;
    }
    return false;
}

function fitPrimaryCodeWithinBudget(code, state, { lines, s, effStart, effEnd, hitQTerms, isTopOrAfterTiny }) {
    const { full, editEnvelope, isMultiQuery, maxHitsToInline, maxTotalBytes, qStems } = state;
    const effSpanLen = effEnd - effStart + 1;
    const helperReserve = state.inlinedHitCount > 0
        ? ((editEnvelope || state.geminiProfile) && effSpanLen <= MAX_CONTIGUOUS_SECONDARY_LINES ? 0
            : (isMultiQuery && maxHitsToInline >= 2 && state.inlinedHitCount === 1 ? 250 : Math.min(950, Math.floor(maxTotalBytes * 0.28))))
        : 0;
    const effectiveBudget = isTopOrAfterTiny && editEnvelope && effSpanLen <= 52 ? Math.max(maxTotalBytes, 2550) : maxTotalBytes - helperReserve;
    if ((state.inlinedHitCount === 0 && !isMultiQuery) || state.totalInlinedBytes + Buffer.byteLength(code, "utf8") <= effectiveBudget) {
        return shouldDropAntiDoublePayExcerpt(code, effSpanLen, state) ? null : code;
    }
    let shrunk = code;
    if (editEnvelope && !full) shrunk = sliceContiguousEditWindow(lines, s.path, effStart, effEnd, hitQTerms, state.qLiterals, state.inlinedHitCount === 0 ? 34 : 24, Math.max(0, effectiveBudget - state.totalInlinedBytes));
    else if (state.inlinedHitCount === 0) shrunk = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, 34, null, 20, state.qExactCode, state.qLiterals);
    else if (!full) shrunk = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, editEnvelope ? 26 : 16, null, editEnvelope ? 18 : 12, state.qExactCode, state.qLiterals);
    if (!shrunk || (state.inlinedHitCount > 0 && state.totalInlinedBytes + Buffer.byteLength(shrunk, "utf8") > effectiveBudget)) return null;
    return shouldDropAntiDoublePayExcerpt(shrunk, effSpanLen, state) ? null : shrunk;
}

function inlinePrimaryHitSpan(h, hitIdx, hits, state) {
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
    if (!full && !editEnvelope && !(state.neonHighProfile && rawSpanLen <= 120)) {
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
    shownPointers.add(h.pointer);
    state.totalInlinedBytes += Buffer.byteLength(code, "utf8");
    primaryMeta.set(state.inlinedHitCount, { h, node, s, lines, spanLen, effStart, effEnd, maxContiguous: params.maxContiguous, maxCrux: params.maxCrux, hitQTerms });
    state.inlinedHitCount++;
}

function addGraphHelperNeighbours(fromId, hop, allowCallers, viaTinyCallee, node, sPath, srcIdx, shownPointers, sameFileCands, allowCrossCallers = false) {
    const outIds = srcIdx.outCallsById.get(fromId) ?? [];
    const inIds = allowCallers ? (srcIdx.inCallsById.get(fromId) ?? []) : [];
    for (const nid of [...outIds, ...inIds]) {
        if (nid === node.id || sameFileCands.has(nid)) continue;
        const nn = srcIdx.byId.get(nid);
        if (!nn || isFileLikeNode(nn)) continue;
        const isSameFile = nn.path === sPath, isCallee = outIds.includes(nid);
        if (!isSameFile && !isCallee && !(allowCrossCallers && hop === 1 && !isTestPath(nn.path))) continue;
        const ptr = `${nn.path}:${nn.span}`;
        if (shownPointers.has(ptr)) continue;
        sameFileCands.set(nid, { node: nn, ptr, hop, isSameFile, isCallee, allowCrossCaller: Boolean(allowCrossCallers && !isCallee && hop === 1), viaTinyCallee: viaTinyCallee && isCallee, fromGraph: true });
    }
}

function ensureNodeHelperMatcher(nn) {
    if (nn._helperMatcher !== undefined) return nn._helperMatcher;
    const rawName = nn.name ?? "", escaped = rawName.replace(ESC_RE, "\\$&");
    let matcher = null;
    if (escaped) {
        const rawBare = rawName.split(/[.:]/).pop() ?? "", bareEsc = rawBare.replace(ESC_RE, "\\$&");
        matcher = {
            needle: rawBare || rawName,
            directRe: new RegExp(`\\b${escaped}\\s*\\(`),
            bareRe: bareEsc.length >= 4 && bareEsc !== escaped ? new RegExp(`[:.]${bareEsc}\\s*\\(`) : null,
            dottedRe: rawName.includes(".") ? new RegExp(`\\b${escaped}\\b`) : null,
        };
    }
    Object.defineProperty(nn, "_helperMatcher", { value: matcher, enumerable: false, configurable: true, writable: true });
    return matcher;
}

function countQueryTokMatches(text, qTerms, qStems, nn = null) {
    let pairs;
    if (nn) {
        if (nn._nameTokPairs === undefined) {
            const p = [];
            for (const t of new Set(tokenize(nn.name))) { const st = stemToken(t); p.push([t, st.length >= 4 ? st : ""]); }
            Object.defineProperty(nn, "_nameTokPairs", { value: p, enumerable: false, configurable: true, writable: true });
        }
        pairs = nn._nameTokPairs;
    } else {
        pairs = [...new Set(tokenize(text))].map((t) => { const st = stemToken(t); return [t, st.length >= 4 ? st : ""]; });
    }
    let count = 0;
    for (const [t, st] of pairs) if (qTerms.has(t) || (st && qStems.has(st))) count++;
    return count;
}

function scanTextHelperCalls(lines, sPath, nodeId, startLine, endLine, hop, viaTinyCallee, nodesByPath, shownPointers, sameFileCands) {
    const text = lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine)).map((l) => l.replace(/(?:--|\s\/\/|\/\/).*$/, "")).join("\n");
    for (const nn of nodesByPath.get(sPath) ?? []) {
        if (nn.id === nodeId || isFileLikeNode(nn) || sameFileCands.get(nn.id)?.fromGraph) continue;
        const m = ensureNodeHelperMatcher(nn);
        if (!m || !text.includes(m.needle)) continue;
        const ptr = `${nn.path}:${nn.span}`;
        if (shownPointers.has(ptr)) continue;
        if (m.directRe.test(text) || Boolean(m.bareRe?.test(text)) || Boolean(m.dottedRe?.test(text))) {
            const existing = sameFileCands.get(nn.id);
            sameFileCands.set(nn.id, { node: nn, ptr, hop: existing?.fromGraph ? Math.min(existing.hop, hop) : hop, isSameFile: true, isCallee: true, viaTinyCallee: Boolean(existing?.viaTinyCallee || viaTinyCallee), fromGraph: true });
        }
    }
}

function collectSameFileCandidatesForHit(meta, hitIdx, srcIdx, shownPointers, qTerms, qStems, wantsCallSites, isSmallLeafCallerTopHit) {
    const { node, s, lines, spanLen } = meta, { nodesByPath } = srcIdx;
    const sameFileCands = new Map();
    const allowCallers = isSmallLeafCallerTopHit || Boolean(lines?.length > 200) || (wantsCallSites ? spanLen <= 35 : spanLen <= 55);
    addGraphHelperNeighbours(node.id, 1, allowCallers, false, node, s.path, srcIdx, shownPointers, sameFileCands, isSmallLeafCallerTopHit);
    scanTextHelperCalls(lines, s.path, node.id, s.start, s.end, 1, false, nodesByPath, shownPointers, sameFileCands);
    const isT = isTypeKind(node.kind);
    if (!sameFileCands.size || isT || hitIdx === 0) {
        const hadGraph = sameFileCands.size > 0;
        const typeBodyToks = isT ? new Set(tokenize(lines.slice(Math.max(0, s.start - 1), Math.min(lines.length, s.end)).join(" "))) : null;
        const structLitRe = isT && node.name?.length >= 4 ? new RegExp(`\\b${node.name.replace(ESC_RE, "\\$&")}\\s*\\{`) : null;
        for (const nn of nodesByPath.get(s.path) ?? []) {
            if (nn.id === node.id || sameFileCands.has(nn.id)) continue;
            const ptr = `${nn.path}:${nn.span}`;
            if (shownPointers.has(ptr)) continue;
            const nameMatch = countQueryTokMatches(null, qTerms, qStems, nn);
            if (hadGraph && !isT && nameMatch === 0) continue;
            const m = !hadGraph || isT ? countQueryTokMatches(`${nn.name} ${nn.signature ?? ""} ${nn.summary ?? ""}`, qTerms, qStems) : nameMatch;
            let constructsTypeLit = false, isTypeMemberOrCtor = false;
            if (isT && (nn.kind === "function" || nn.kind === "method")) {
                if (structLitRe) {
                    const ns = parseSpan(ptr);
                    if (ns && ns.end - ns.start <= 36) constructsTypeLit = structLitRe.test(lines.slice(Math.max(0, ns.start - 1), Math.min(lines.length, ns.end)).join("\n"));
                }
                isTypeMemberOrCtor = Boolean(constructsTypeLit || typeBodyToks?.has(nn.name.toLowerCase()) || /^(?:new|create)$/.test(nn.name) || (node.name && nn.signature?.includes(node.name)));
            }
            if (m >= 1 || isTypeMemberOrCtor) {
                sameFileCands.set(nn.id, { node: nn, ptr, hop: 1, isSameFile: true, isCallee: !hadGraph || isTypeMemberOrCtor, viaTinyCallee: isTypeMemberOrCtor, constructsTypeLit, fromGraph: isTypeMemberOrCtor });
            }
        }
    }
    if (hitIdx <= 2) {
        for (const [nid, cand] of [...sameFileCands]) {
            if (!cand.isSameFile) continue;
            const cs = parseSpan(`${cand.node.path}:${cand.node.span}`), cLen = cs ? cs.end - cs.start + 1 : 999;
            const isNested = Boolean(cs && cs.start >= s.start && cs.end <= s.end);
            if (cand.hop !== 1 || (!isNested && (!cand.isCallee || !cand.fromGraph))) continue;
            const nextHop = isNested || (cLen <= 16 && spanLen <= 20) ? 1 : 2, isViaTiny = isNested || cLen <= 16;
            addGraphHelperNeighbours(nid, nextHop, isViaTiny, isViaTiny, node, s.path, srcIdx, shownPointers, sameFileCands);
            if (cs && cLen <= 90) scanTextHelperCalls(lines, s.path, node.id, cs.start, cs.end, nextHop, isViaTiny, nodesByPath, shownPointers, sameFileCands);
        }
    }
    return sameFileCands;
}

function ensureHelperBodyTokenData(cand, candLines, cs) {
    let cache = candLines._helperTokBySpan;
    if (!cache) {
        cache = new Map();
        Object.defineProperty(candLines, "_helperTokBySpan", { value: cache, enumerable: false, configurable: true, writable: true });
    }
    const key = `${cand.node.id}:${cs.start}:${cs.end}`;
    let entry = cache.get(key);
    if (entry) return entry;
    const bodySlice = candLines.slice(Math.max(0, cs.start - 1), Math.min(candLines.length, cs.end)).join(" ");
    const hasGuardConst = /\b(?:[A-Z0-9_]*(?:LIMIT|MAX|MIN|PASS|PASSES|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD)[A-Z0-9_]*)\b/.test(bodySlice);
    const pairs = [...new Set(tokenize(`${cand.node.owner ?? ""} ${cand.node.name} ${cand.node.summary ?? ""} ${bodySlice}`))]
        .map((tok) => { const st = stemToken(tok); return [tok, st.length >= 4 ? st : ""]; });
    cache.set(key, (entry = { hasGuardConst, pairs }));
    return entry;
}

function resolveEligibleHelperSpan(cand, meta, readLines, wantsCallSites) {
    const { node, lines, spanLen, effStart, effEnd, maxContiguous } = meta;
    if (cand.isSameFile && isFileLikeNode(cand.node)) return null;
    const cs = parseSpan(`${cand.node.path}:${cand.node.span}`);
    if (!cs) return null;
    const hSpanLen = cs.end - cs.start + 1;
    const isTypedFactory = (node.kind === "type" || node.kind === "interface") && /^(?:new|create)$/.test(cand.node.name);
    const maxSpan = cand.isSameFile ? (isTypedFactory ? 260 : 120) : (cand.allowCrossCaller ? 95 : 28);
    if (hSpanLen > maxSpan) return null;
    const overlapLen = cand.isSameFile ? Math.max(0, Math.min(cs.end, effEnd) - Math.max(cs.start, effStart) + 1) : 0;
    const isNested = Boolean(cand.isSameFile && node.id !== cand.node.id && ((cs.start >= effStart && cs.end <= effEnd) || overlapLen / hSpanLen >= 0.85));
    if (isNested && spanLen <= maxContiguous) return null;
    const candLines = cand.isSameFile ? lines : readLines(cand.node.path);
    if (!candLines || (wantsCallSites && !cand.isCallee && hSpanLen < 14 && spanLen > 10)) return null;
    return { cs, candLines, hSpanLen };
}

function scoreSameFileHelper(cand, meta, hSpanLen) {
    const { node, lines, spanLen } = meta;
    const isLargeFile = Boolean(lines?.length > 200);
    const isTinyTP = TINY_TYPE_OR_PROP_KINDS.has(cand.node.kind) && hSpanLen <= 3;
    let score = 2.0;
    if (cand.fromGraph) {
        score += cand.hop === 1 ? 8.5 : 4.5;
        if (cand.hop === 1) {
            if (cand.isCallee) score += 4.5;
            else {
                if (hSpanLen >= 18 && hSpanLen <= 90) score += 4.5;
                if (cand.node.exported && !node.exported) score += 8.0;
            }
        }
        if (cand.viaTinyCallee && cand.isCallee && hSpanLen <= 32 && spanLen <= 20) score += 14.0;
    } else if (cand.node.exported && node.exported && hSpanLen >= 10 && hSpanLen <= 55) {
        const nodeToks = new Set(tokenize(node.name).filter((t) => !GENERIC_HELPER_VERB_TOKENS.has(t)));
        score += nodeToks.size > 0 && tokenize(cand.node.name).some((t) => nodeToks.has(t)) ? 18.0 : -6.0;
    } else if (hSpanLen > 18) {
        score -= 12.0;
    }
    if (cand.constructsTypeLit) score += 12.0;
    if (isLargeFile) {
        if (cand.fromGraph && cand.hop === 1 && (cand.node.kind === "function" || cand.node.kind === "method") && hSpanLen >= 6) score += 11.0;
        else if (isTinyTP) score -= 10.0;
    }
    return score;
}

function scoreHelperStructure(cand, meta, hSpanLen) {
    const { node, lines, spanLen } = meta;
    const isLargeFile = Boolean(lines?.length > 200);
    const isTinyTP = TINY_TYPE_OR_PROP_KINDS.has(cand.node.kind) && hSpanLen <= 3;
    let score = (cand.hop === 1 ? 2 : 0) + (cand.fromGraph ? 3 : 0);
    if (hSpanLen <= 22 && (cand.isCallee || spanLen <= 10) && !(isLargeFile && isTinyTP)) score += hSpanLen <= 8 ? 5.5 : 2;
    if (cand.isSameFile) score += scoreSameFileHelper(cand, meta, hSpanLen);
    else if (cand.isCallee && cand.hop === 1 && (hSpanLen <= 20 || (cand.node.name === node.name && hSpanLen <= 28))) {
        score += cand.node.name === node.name ? 11.5 : (hSpanLen <= 12 ? 6.5 : 5.0);
    }
    if (cand.allowCrossCaller && !cand.isCallee && cand.fromGraph && cand.hop === 1) score += 9.0;
    return score;
}

function scoreHelperQueryRelevance(cand, sourcePath, spanInfo, qTerms, qStems) {
    const { cs, candLines, hSpanLen } = spanInfo;
    let score = 0;
    const canScoreName = cand.fromGraph && cand.isCallee && cand.hop === 1
        && (cand.isSameFile || cand.node.name.length >= 4 || hSpanLen <= 12);
    if (canScoreName) {
        const fileStem = basename(sourcePath).replace(/\.[a-z0-9]+$/i, "").toLowerCase();
        for (const nTok of new Set(tokenize(`${cand.node.owner ?? ""} ${cand.node.name}`))) {
            if (cand.isSameFile && nTok === fileStem) continue;
            if (qTerms.has(nTok)) score += 8;
            else if (stemToken(nTok).length >= 4 && qStems.has(stemToken(nTok))) score += 6;
        }
    }
    if (!cand.isSameFile && cand.isCallee && hSpanLen <= 12 && cand.node.summary) {
        for (const sTok of new Set(tokenize(cand.node.summary))) {
            if (qTerms.has(sTok) || (stemToken(sTok).length >= 4 && qStems.has(stemToken(sTok)))) score += 2.5;
        }
    }
    const { hasGuardConst, pairs } = ensureHelperBodyTokenData(cand, candLines, cs);
    if (hasGuardConst) score += hSpanLen <= 14 ? 7.5 : 2.5;
    let qMatchCount = 0;
    for (const [tok, st] of pairs) {
        if (qTerms.has(tok)) { score += 3; qMatchCount++; }
        else if (st && qStems.has(st)) { score += 2.5; qMatchCount++; }
    }
    return { score, qMatchCount };
}

function evaluateHelperCandidate(cand, meta, readLines, qTerms, qStems, wantsCallSites) {
    const spanInfo = resolveEligibleHelperSpan(cand, meta, readLines, wantsCallSites);
    if (!spanInfo) return null;
    const { cs, candLines, hSpanLen } = spanInfo;
    const structScore = scoreHelperStructure(cand, meta, hSpanLen);
    const { score: queryScore, qMatchCount } = scoreHelperQueryRelevance(cand, meta.s.path, spanInfo, qTerms, qStems);
    const hScore = structScore + queryScore;
    if (cand.isSameFile && hSpanLen > 52 && (cand.hop !== 1 || (!cand.allowCrossCaller && qMatchCount < 2 && !cand.viaTinyCallee && !(cand.fromGraph && cand.isCallee && qMatchCount >= 1)))) return null;
    if (qMatchCount === 0 && !cand.allowCrossCaller && !(cand.fromGraph && cand.isSameFile) && !(cand.isSameFile && (hSpanLen <= 12 || (cand.viaTinyCallee && hSpanLen <= 90)))) return null;
    return { ...cand, cs, candLines, hSpanLen, hScore };
}

function attachScoredHelpersToHit(meta, hitIdx, scoredHelpers, state) {
    const { h, node, s, lines, spanLen, effStart, effEnd, maxContiguous, maxCrux, hitQTerms } = meta;
    const { full, editEnvelope, wantsCallSites, shownPointers, constsByPath, qTerms, qStems, maxTotalBytes } = state;
    const isLargeFile = Boolean(lines?.length > 200);
    const top = scoredHelpers[0], second = scoredHelpers[1];
    const hasSecondTiny = Boolean(second && second.hSpanLen <= 12 && second.isSameFile && second.fromGraph && (second.hScore ?? 0) >= 16);
    const singleHelperBonus = (top?.hSpanLen >= 40 || (top?.node?.exported && !top?.isCallee)) ? 250 : 0;
    let maxHelpers, maxHelperBytesForHit;
    if (!editEnvelope) { maxHelpers = hitIdx === 0 ? 3 : 1; maxHelperBytesForHit = hitIdx === 0 ? 2250 : 1150; }
    else if (isTypeKind(node.kind) && spanLen <= 12 && hitIdx <= 2) { maxHelpers = 5; maxHelperBytesForHit = 1500; }
    else {
        const isLargeLogicSib = Boolean(isLargeFile && hitIdx === 0 && top?.isSameFile && top.fromGraph && top.hop === 1 && (top.node.kind === "function" || top.node.kind === "method") && top.hSpanLen >= 6 && top.hSpanLen <= 48);
        const topOk = isLargeLogicSib || (hitIdx <= 1 && spanLen <= 45 && (top?.hScore ?? 0) >= 16 && (top?.hSpanLen ?? 99) <= 36);
        maxHelpers = topOk ? (hasSecondTiny ? 2 : 1) : 0;
        maxHelperBytesForHit = hitIdx <= 1 ? (hasSecondTiny ? 1050 : (isLargeLogicSib ? 1100 : 750)) : 0;
    }
    let hitHelperBytes = 0, hIdx = 0;
    const helperBlocks = [], nestedRanges = [], attachedSameFileSpans = [];
    for (let sIdx = 0; sIdx < scoredHelpers.length; sIdx++) {
        const hCand = scoredHelpers[sIdx];
        if (hIdx >= maxHelpers && !(hIdx === maxHelpers && !editEnvelope && hCand.hSpanLen <= 12 && hCand.isSameFile && hCand.hScore >= 16)) break;
        if (hCand.hScore < 3.5 || shownPointers.has(hCand.ptr) || isSpanFullyInlined(hCand.node.path, hCand.cs.start, hCand.cs.end, state.inlinedLinesByPath)) continue;
        if (wantsCallSites && (h.callSites?.length ?? 0) >= 8 && hCand.hop > 1 && hIdx >= 2) continue;
        const hStart = hCand.hSpanLen <= 18 && hCand.isSameFile ? Math.max(1, hCand.cs.start - (hCand.node.summary ? Math.min(5, hCand.node.summary.split("\n").length + 1) : 2)) : hCand.cs.start;
        const hContig = hCand.constructsTypeLit && hCand.hSpanLen > 16 ? 12 : (hCand.allowCrossCaller ? 24 : (hIdx === 0 && hCand.hSpanLen <= 48 ? 48 : 26));
        const hCode = full ? sliceSpan(hCand.candLines, hCand.node.path, hStart, hCand.cs.end, 48)
            : synthesizeCrux(hCand.candLines, hCand.node.path, hStart, hCand.cs.end, hitQTerms, qStems, hContig, null, hCand.constructsTypeLit && hCand.hSpanLen > 16 ? 10 : 22, state.qExactCode, state.qLiterals);
        if (!hCode) continue;
        const label = `${hCand.isSameFile ? "same-file" : "cross-file"} ${hCand.isCallee === false ? "caller" : (hCand.isSameFile ? "helper" : "callee")}`;
        const dispName = hCand.node.owner && !hCand.node.name.includes(".") ? `${hCand.node.owner}.${hCand.node.name}` : hCand.node.name;
        let block = `// ${label}: ${dispName} (${hCand.ptr})\n${hCode}`, bLen = Buffer.byteLength(block, "utf8");
        const effMaxTotal = (full || editEnvelope) && hIdx === 0 ? maxTotalBytes + singleHelperBonus : maxTotalBytes;
        const effMaxHit = hCand.allowCrossCaller ? Math.min(1150, maxHelperBytesForHit) : (hIdx === 0 ? maxHelperBytesForHit + singleHelperBonus : maxHelperBytesForHit);
        if (!full && (state.totalInlinedBytes + bLen > effMaxTotal || hitHelperBytes + bLen > effMaxHit)) {
            const compactH = synthesizeCrux(hCand.candLines, hCand.node.path, hStart, hCand.cs.end, hitQTerms, qStems, 16, null, 16, state.qExactCode, state.qLiterals);
            if (compactH) { block = `// ${label}: ${dispName} (${hCand.ptr})\n${compactH}`; bLen = Buffer.byteLength(block, "utf8"); }
        }
        if (state.totalInlinedBytes + bLen > effMaxTotal || hitHelperBytes + bLen > effMaxHit) continue;
        helperBlocks.push(block);
        recordInlinedCode(hCand.node.path, block, state.inlinedLinesByPath);
        shownPointers.add(hCand.ptr);
        (h.helperPointers ??= []).push(hCand.ptr);
        state.totalInlinedBytes += bLen; hitHelperBytes += bLen; hIdx++;
        if (hCand.isSameFile) {
            attachedSameFileSpans.push({ start: hCand.cs.start, end: hCand.cs.end });
            if (node.id !== hCand.node.id && hCand.cs.start >= effStart && hCand.cs.end <= effEnd) nestedRanges.push({ start: hCand.cs.start, end: hCand.cs.end });
        }
    }
    meta.attachedSameFileSpans = attachedSameFileSpans;
    let baseCode = h.code;
    if (nestedRanges.length && !full) {
        const deduped = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, maxContiguous, nestedRanges, maxCrux, state.qExactCode, state.qLiterals);
        if (deduped) baseCode = prependMatchingFileConstants(deduped, lines, s.path, effStart, effEnd, constsByPath, qTerms, qStems, state.inlinedLinesByPath, state);
    }
    if (helperBlocks.length) {
        const helperJoined = helperBlocks.join("\n\n");
        const noComments = helperJoined.split("\n").map((l) => l.replace(/(?:--|\s\/\/).*$/, "")).join("\n");
        const fullHelperText = attachedSameFileSpans.map((sp) => lines.slice(Math.max(0, sp.start - 1), Math.min(lines.length, sp.end)).join("\n")).join("\n");
        h.code = prependFileConstants(`${baseCode}\n\n${helperJoined}`, lines, s.path, constsByPath, state.inlinedLinesByPath, state,
            (c, re) => re.test(noComments) || (GUARD_CONST_RE.test(c.name) && re.test(fullHelperText)), true);
    }
}

function prependEditEnvelopeBestType(h, hitIdx, node, s, lines, fileNodes, state, hasLogicSibling) {
    if (hitIdx > 1 || isTypeKind(node.kind)) return;
    const baseFileLower = s.path.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "").toLowerCase() ?? "";
    let best = null, bestScore = 0;
    for (const tn of fileNodes) {
        if ((tn.kind !== "type" && tn.kind !== "interface") || tn.id === node.id) continue;
        const tPtr = `${tn.path}:${tn.span}`;
        const ts = state.shownPointers.has(tPtr) ? null : parseSpan(tPtr);
        if (!ts || ts.end - ts.start + 1 > 32) continue;
        const nameLow = (tn.name ?? "").toLowerCase();
        let sc = state.qTerms.has(nameLow) ? 10 : 0;
        for (const tk of tokenize(tn.name ?? "")) {
            if (state.qTerms.has(tk)) sc += 4;
            else if (stemToken(tk).length >= 4 && state.qStems.has(stemToken(tk))) sc += 3;
        }
        if (sc === 0 && nameLow === baseFileLower && ts.end - ts.start + 1 <= 20) sc = 2;
        if (sc > bestScore) { bestScore = sc; best = { tn, tPtr, ts }; }
    }
    if (!best || bestScore < 2 || (lines?.length > 200 && hasLogicSibling && (best.ts.end - best.ts.start + 1) <= 2)) return;
    const tSlice = sliceSpan(lines, s.path, best.ts.start, best.ts.end, 30);
    if (!tSlice || hasInlinedLine(h.code, best.ts.start)) return;
    const tBlock = `// exported type: ${best.tn.name} (${best.tPtr})\n${tSlice}`;
    const tbLen = Buffer.byteLength(tBlock, "utf8");
    if (state.totalInlinedBytes + tbLen <= (state.full ? state.maxTotalBytes + 350 : state.maxTotalBytes)) {
        state.shownPointers.add(best.tPtr);
        h.code = `${tBlock}\n\n${h.code}`;
        state.totalInlinedBytes += tbLen;
    }
}

function appendEditEnvelopeModuleReturn(h, hitIdx, s, lines, fileNodes, state) {
    if (hitIdx > 2 || hasInlinedLine(h.code, lines.length)) return;
    let retLineIdx = -1;
    for (let i = lines.length - 1, stop = Math.max(0, lines.length - 21); i >= stop; i--) {
        const raw = lines[i] ?? "", t = raw.trim();
        if (t === "return {" || (!/^\s/.test(raw) && /^(?:return\b|module\.exports\b|export\s+(?:default\b|\{))/.test(t))) {
            retLineIdx = i + 1;
            if (t === "return {" || t.endsWith("{")) break;
        }
    }
    const isCjsFactory = retLineIdx <= 0 && lines.slice(0, 30).some((l) => /^module\.exports\s*=\s*function\b/.test(l.trim())) && lines.slice(-4).some((l) => l.trim() === "};");
    if (retLineIdx <= 0 && !isCjsFactory) return;
    let envStart = retLineIdx > 0 ? retLineIdx : Math.max(1, lines.length - 18);
    const lastFn = fileNodes.map((fn) => (!isFileLikeNode(fn) ? parseSpan(`${fn.path}:${fn.span}`) : null)).filter(Boolean).sort((a, b) => b.end - a.end)[0];
    if (lastFn && lastFn.end >= lines.length - 4 && lastFn.end - lastFn.start + 1 <= 36 && lastFn.start < envStart) envStart = lastFn.start;
    else if (retLineIdx > 0 && /^return\s+[A-Za-z_]\w*$/.test((lines[retLineIdx - 1] ?? "").trim())) {
        for (let p = retLineIdx - 2; p >= Math.max(0, retLineIdx - 26); p--) {
            const pt = (lines[p] ?? "").trim();
            if (/^(?:self|M|[A-Za-z_]\w*)\.[A-Za-z_]\w*\s*=/.test(pt) || pt === "return self") envStart = p + 1;
        }
    }
    const tailSlice = sliceSpan(lines, s.path, envStart, lines.length, isCjsFactory ? 45 : 28);
    if (!tailSlice || hasInlinedLine(h.code, envStart)) return;
    const tailBlock = `// module return (${s.path}:L${envStart}-L${lines.length}):\n${tailSlice}`;
    const tbLen = Buffer.byteLength(tailBlock, "utf8");
    const bonus = isCjsFactory ? 1100 : (envStart < retLineIdx ? 680 : 350);
    if (state.totalInlinedBytes + tbLen <= state.maxTotalBytes + bonus) {
        h.code = `${h.code}\n\n${tailBlock}`;
        state.totalInlinedBytes += tbLen;
    }
}

function collectOtherSymbolsInFile(fileNodes, excludeId, excludePointer, shownPointers, qTerms, qStems, qualifyDupOwners, maxItems, coveredRanges = []) {
    const out = [], seen = new Set();
    const candidates = fileNodes.filter((fn) => {
        if (!fn.span || (excludeId ? fn.id === excludeId : `${fn.path}:${fn.span}` === excludePointer) || shownPointers.has(`${fn.path}:${fn.span}`)) return false;
        if (coveredRanges.length) {
            const sp = parseSpan(`${fn.path}:${fn.span}`);
            if (sp && coveredRanges.some((r) => sp.start >= r.start && sp.end <= r.end)) return false;
        }
        return true;
    }).sort((a, b) => {
        const df = ((b.kind === "function" || b.kind === "method") ? 1 : 0) - ((a.kind === "function" || a.kind === "method") ? 1 : 0);
        if (df) return df;
        const dm = (tokenize(b.name ?? "").some((t) => qTerms.has(t) || qStems.has(stemToken(t))) ? 1 : 0)
            - (tokenize(a.name ?? "").some((t) => qTerms.has(t) || qStems.has(stemToken(t))) ? 1 : 0);
        return dm || (Number(Boolean(b.exported)) - Number(Boolean(a.exported)));
    });
    for (const fn of candidates) {
        const disp = qualifyDupOwners && fn.owner && fileNodes.filter((x) => x.name === fn.name).length > 1 ? `${fn.owner}.${fn.name}` : fn.name;
        if (seen.has(disp)) continue;
        seen.add(disp);
        out.push(`${disp}(${fn.span})`);
        if (out.length >= maxItems) break;
    }
    return out;
}

function createStatVerifiedFileReader(root) {
    const perCall = new Map();
    const absRoot = root !== undefined ? resolve(root) : null;
    const realRoot = absRoot ? (tryRealpath(absRoot) ?? absRoot) : null;
    let baseReader = null;
    return (relPath) => {
        if (!absRoot || !realRoot || typeof relPath !== "string" || !relPath) return null;
        if (perCall.has(relPath)) return perCall.get(relPath);
        const safe = resolveSafeRepoFile(absRoot, realRoot, relPath);
        if (!safe) { perCall.set(relPath, null); return null; }
        const cached = askSourceLinesCache.get(safe.realFile);
        if (cached && cached.mtimeMs === safe.stat.mtimeMs && cached.size === safe.stat.size) { perCall.set(relPath, cached.lines); return cached.lines; }
        const lines = (baseReader ??= fileReader(root))(relPath);
        if (lines) {
            if (askSourceLinesCache.size >= MAX_CACHED_SOURCE_FILES) askSourceLinesCache.delete(askSourceLinesCache.keys().next().value);
            askSourceLinesCache.set(safe.realFile, { mtimeMs: safe.stat.mtimeMs, size: safe.stat.size, lines });
        }
        perCall.set(relPath, lines);
        return lines;
    };
}

/**
 * Inline source excerpts, direct call sites, helpers, and edit-envelope context onto top hits.
 */
export function inlineSource(root, hits, graph, full, query = "", opts = {}) {
    const qTerms = new Set(tokenize(query));
    const qStems = new Set([...qTerms].map(stemToken).filter((s) => s.length >= 4));
    const shownPointers = opts.seenPointers ?? new Set();
    const state = {
        srcIdx: getOrBuildInlineSourceIndex(graph, opts.extraNodes),
        readLines: createStatVerifiedFileReader(root),
        shownPointers,
        inlinedLinesByPath: opts.seenPointers ? (opts.seenPointers._inlinedLinesByPath ??= new Map()) : new Map(),
        constsByPath: new Map(), qTerms, qStems,
        qExactCode: opts.qExactCode instanceof Set ? opts.qExactCode : new Set(tokenizeExact(query)),
        qLiterals: opts.qLiterals instanceof Set ? opts.qLiterals : new Set(extractLiterals(query)),
        full, opts,
        isMultiQuery: Boolean(opts.maxHitsToInline && opts.maxHitsToInline <= 2),
        editEnvelope: Boolean(opts.editEnvelope),
        geminiProfile: Boolean(opts.geminiProfile),
        neonHighProfile: Boolean(opts.neonHighProfile),
        wantsCallSites: Boolean(opts.wantsCallSites) || /\b(callers?|called|calls|invokes?|invoked|who\s+uses|used\s+by|blast\s+radius|refactor|references?|where\s+is\b.*\bused)\b/i.test(query),
        maxHitsToInline: opts.maxHitsToInline ?? SOURCE_TOP_HITS,
        maxTotalBytes: opts.maxSourceBytes ?? (full ? 5200 : 3800),
        primaryMeta: new Map(), deferredFourthHits: [], totalInlinedBytes: 0, inlinedHitCount: 0,
    };
    for (let i = 0; i < hits.length; i++) inlinePrimaryHitSpan(hits[i], i, hits, state);
    for (const [i, meta] of state.primaryMeta) {
        if (i > 2) break;
        const { h, node, s, lines } = meta;
        if (!node || isFileLikeNode(node) || !lines || !h.code) continue;
        const isTinyType = isTypeKind(node.kind) && meta.spanLen <= 12;
        const directCallers = (state.geminiProfile && !opts.subQueryIndex && i === 0 && !state.editEnvelope && meta.spanLen <= 50)
            ? (state.srcIdx.inCallsById.get(node.id) ?? []).filter((cid) => !isTestPath(state.srcIdx.byId.get(cid)?.path ?? ""))
            : [];
        if (state.totalInlinedBytes < state.maxTotalBytes + (isTinyType ? 1400 : 0)) {
            const cands = collectSameFileCandidatesForHit(meta, i, state.srcIdx, shownPointers, qTerms, qStems, state.wantsCallSites, directCallers.length >= 1 && directCallers.length <= 3);
            if (cands.size) {
                const scored = [];
                for (const c of cands.values()) { const ev = evaluateHelperCandidate(c, meta, state.readLines, qTerms, qStems, state.wantsCallSites); if (ev) scored.push(ev); }
                scored.sort((a, b) => b.hScore - a.hScore || a.cs.start - b.cs.start);
                for (const hc of scored.slice(0, 3)) for (const t of tokenize(hc.node.name)) meta.hitQTerms.add(t);
                attachScoredHelpersToHit(meta, i, scored, state);
            }
        }
        if (state.editEnvelope && h.code) {
            const fileNodes = state.srcIdx.nodesByPath.get(s.path) ?? [];
            prependEditEnvelopeBestType(h, i, node, s, lines, fileNodes, state, Boolean(meta.attachedSameFileSpans?.some((sp) => sp.end - sp.start + 1 >= 6)));
            appendEditEnvelopeModuleReturn(h, i, s, lines, fileNodes, state);
            const otherSyms = collectOtherSymbolsInFile(fileNodes, node.id, null, shownPointers, qTerms, qStems, true, 10, [{ start: meta.effStart, end: meta.effEnd }, ...(meta.attachedSameFileSpans ?? [])]);
            if (otherSyms.length && !h.code.includes(`// other symbols in ${s.path}:`)) {
                const footer = `\n// other symbols in ${s.path}: ${otherSyms.join(", ")}`;
                const fBytes = Buffer.byteLength(footer, "utf8");
                if (full || state.totalInlinedBytes + fBytes <= state.maxTotalBytes) { h.code += footer; state.totalInlinedBytes += fBytes; }
            }
        }
        recordInlinedCode(s.path, h.code, state.inlinedLinesByPath);
        dedupeSubsequentInlinedHits(hits, h, state);
    }
    if (state.editEnvelope) {
        for (const h of hits.slice(0, 4)) {
            if (h.code || h.otherSymbols) continue;
            const fp = parseSpan(h.pointer)?.path ?? (h.pointer || "").split(":")[0];
            if (!fp) continue;
            const otherSyms = collectOtherSymbolsInFile(state.srcIdx.nodesByPath.get(fp) ?? [], null, h.pointer, shownPointers, qTerms, qStems, false, 8);
            if (otherSyms.length) h.otherSymbols = otherSyms.join(", ");
        }
    }
    for (const { h, code } of state.deferredFourthHits) {
        const sp = parseSpan(h.pointer);
        if (sp && isSpanFullyInlined(sp.path, sp.start, sp.end, state.inlinedLinesByPath)) continue;
        const cBytes = Buffer.byteLength(code, "utf8");
        if (state.totalInlinedBytes + cBytes <= state.maxTotalBytes) {
            h.code = code;
            if (sp) recordInlinedCode(sp.path, code, state.inlinedLinesByPath);
            shownPointers.add(h.pointer);
            state.totalInlinedBytes += cBytes;
        }
    }
    return state.totalInlinedBytes;
}
