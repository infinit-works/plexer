/**
 * Source span inlining, direct SQLite v4 call-site quoting, helper expansion,
 * and Turn-0 edit-envelope context packing for `plexer ask`.
 */
import { basename, resolve } from "node:path";
import { registerGraphCacheClearer } from "../context/graph-store.js";
import { isFileLikeNode, tryRealpath } from "../util/fs.js";
import { isTestPath, pushMap } from "../util/paths.js";
import { LINE_PREFIX_RE, fileReader, fmtLine, hasInlinedLine, needlesForName, parseSpan, referenceLines, resolveSafeRepoFile, spanRange } from "../util/span.js";
import { createLayeredMapView, getSqliteEdgeList, graphEdgeCount, hasLazyUnloadedEdges } from "./corpus.js";
import {
    MAX_CONTIGUOUS_SECONDARY_LINES,
    MAX_CONTIGUOUS_TOP_LINES,
    MAX_CRUX_LINES,
    MAX_SPAN_LINES,
    sliceContiguousEditWindow,
    sliceSpan,
    synthesizeCrux,
} from "./crux.js";
import * as indexFile from "./index-file.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";

const { extractLiterals } = indexFile;
const SOURCE_TOP_HITS = 4;

const INLINE_INDEX_EDGE_RELS = new Set(["calls", "interface_dispatch", "reexports", "imports", "implements"]);
const HEADER_RE = /^\s*(?:async\s+)?(?:function\b|local\s+function\b|def\s+|fn\s+|if\b|else\b|elif\b|for\b|while\b|switch\b|match\b|try\b|catch\b|public\b|private\b|export\b)/;

function indexGraphNodeForInlineSource(n, idx) {
    if (!idx.byId.has(n.id))
        idx.byId.set(n.id, n);
    const fileLike = isFileLikeNode(n);
    const ptr = fileLike ? n.path : `${n.path}:${n.span}`;
    if (!idx.nodeByPointer.has(ptr) || !fileLike)
        idx.nodeByPointer.set(ptr, n);
    if (n.crux?.code)
        idx.cruxByPointer.set(`${n.path}:${n.span}`, n.crux.code);
    if (fileLike && n.span)
        idx.fileSpanByPath.set(n.path, n.span);
    if (!fileLike && n.path)
        pushMap(idx.nodesByPath, n.path, n);
}

function emptyInlineSourceIndex() {
    return {
        cruxByPointer: new Map(),
        fileSpanByPath: new Map(),
        nodeByPointer: new Map(),
        byId: new Map(),
        outCallsById: new Map(),
        inCallsById: new Map(),
        inCallEdgesById: new Map(),
        nodesByPath: new Map(),
    };
}

function buildLazyInlineSourceIndex(graph, byId, nodesByPath) {
    let inEdges = null;
    let outEdges = null;
    const outCallsCache = new Map();
    const inCallsCache = new Map();
    const inCallEdgesCache = new Map();
    const ptrNodeCache = new Map();
    const findByPointer = (ptr) => {
        if (!ptr) return undefined;
        if (ptrNodeCache.has(ptr)) return ptrNodeCache.get(ptr);
        const colon = ptr.indexOf(":");
        const pathKey = colon >= 0 ? ptr.slice(0, colon) : ptr;
        let picked;
        for (const n of nodesByPath.get(pathKey) ?? []) {
            const fileLike = isFileLikeNode(n);
            const nPtr = fileLike ? n.path : `${n.path}:${n.span}`;
            if (nPtr === ptr && (!picked || !fileLike)) picked = n;
        }
        ptrNodeCache.set(ptr, picked);
        return picked;
    };
    const edgeMatchesInline = (e) =>
        INLINE_INDEX_EDGE_RELS.has(e.relation) ||
        (e.relation === "references" && byId.get(e.target)?.kind === "field");
    const getInFiltered = (id) => {
        let filtered = inCallEdgesCache.get(id);
        if (filtered !== undefined) return filtered;
        const list = hasLazyUnloadedEdges(graph) ? getSqliteEdgeList(graph, id, false) : ((inEdges ??= graph._inEdges)?.get(id) ?? []);
        filtered = list.filter(edgeMatchesInline);
        inCallEdgesCache.set(id, filtered);
        return filtered;
    };
    return {
        byId,
        nodesByPath,
        nodeByPointer: { has: (ptr) => findByPointer(ptr) !== undefined, get: (ptr) => findByPointer(ptr) },
        cruxByPointer: { has: (ptr) => Boolean(findByPointer(ptr)?.crux?.code), get: (ptr) => findByPointer(ptr)?.crux?.code },
        fileSpanByPath: {
            has: (p) => (nodesByPath.get(p) ?? []).some((n) => isFileLikeNode(n)),
            get: (p) => (nodesByPath.get(p) ?? []).find((n) => isFileLikeNode(n))?.span,
        },
        outCallsById: {
            get(id) {
                let out = outCallsCache.get(id);
                if (out !== undefined) return out;
                const list = hasLazyUnloadedEdges(graph) ? getSqliteEdgeList(graph, id, true) : ((outEdges ??= graph._outEdges)?.get(id) ?? []);
                out = list.filter(edgeMatchesInline).map((e) => e.target);
                outCallsCache.set(id, out);
                return out;
            },
        },
        inCallsById: {
            get(id) {
                let incoming = inCallsCache.get(id);
                if (incoming !== undefined) return incoming;
                incoming = getInFiltered(id).map((e) => e.source);
                inCallsCache.set(id, incoming);
                return incoming;
            },
        },
        inCallEdgesById: { get: getInFiltered },
    };
}

function buildBaseInlineSourceIndex(graph) {
    if (!graph) return emptyInlineSourceIndex();
    const byId = graph._byId ?? new Map();
    const nodesByPath = graph._nodesByPath;
    if (nodesByPath && graph._byId && "_outEdges" in graph && "_inEdges" in graph) {
        const baseIdx = buildLazyInlineSourceIndex(graph, byId, nodesByPath);
        Object.defineProperty(graph, "_inlineSourceIndex", {
            value: { nodeLen: graph.nodes.length, edgeLen: graphEdgeCount(graph), ...baseIdx },
            enumerable: false, configurable: true, writable: true,
        });
        return baseIdx;
    }
    const cruxByPointer = new Map();
    const fileSpanByPath = new Map();
    const nodeByPointer = new Map();
    const outCallsById = new Map();
    const inCallsById = new Map();
    const inCallEdgesById = new Map();
    const fallbackNodesByPath = new Map();
    const nodeIdx = { byId, nodeByPointer, cruxByPointer, fileSpanByPath, nodesByPath: fallbackNodesByPath };
    for (const n of graph.nodes) indexGraphNodeForInlineSource(n, nodeIdx);
    for (const e of graph.edges) {
        if (!INLINE_INDEX_EDGE_RELS.has(e.relation) && !(e.relation === "references" && byId.get(e.target)?.kind === "field")) continue;
        pushMap(outCallsById, e.source, e.target);
        pushMap(inCallsById, e.target, e.source);
        pushMap(inCallEdgesById, e.target, e);
    }
    const baseIdx = { cruxByPointer, fileSpanByPath, nodeByPointer, byId, outCallsById, inCallsById, inCallEdgesById, nodesByPath: fallbackNodesByPath };
    Object.defineProperty(graph, "_inlineSourceIndex", {
        value: { nodeLen: graph.nodes.length, edgeLen: graph.edges.length, ...baseIdx },
        enumerable: false, configurable: true, writable: true,
    });
    return baseIdx;
}

function getOrBuildInlineSourceIndex(graph, extraNodes = null) {
    const cached = graph ? graph._inlineSourceIndex : null;
    const edgeLen = graph ? graphEdgeCount(graph) : 0;
    const cacheValid = Boolean(cached && cached.nodeLen === graph.nodes.length && cached.edgeLen === edgeLen);
    const baseIdx = cacheValid ? cached : buildBaseInlineSourceIndex(graph);
    if (!extraNodes || extraNodes.length === 0)
        return baseIdx;
    const extraById = new Map();
    const extraNodeByPointer = new Map();
    for (const n of extraNodes) {
        if (!baseIdx.byId.has(n.id) && !extraById.has(n.id))
            extraById.set(n.id, n);
        const ptr = isFileLikeNode(n) ? n.path : `${n.path}:${n.span}`;
        if (!baseIdx.nodeByPointer.has(ptr) && !extraNodeByPointer.has(ptr))
            extraNodeByPointer.set(ptr, n);
    }
    return {
        ...baseIdx,
        nodeByPointer: createLayeredMapView(baseIdx.nodeByPointer, extraNodeByPointer),
        byId: createLayeredMapView(baseIdx.byId, extraById),
    };
}

function getFileConstantsList(path, lines, constsByPath) {
    if (constsByPath.has(path))
        return constsByPath.get(path);
    const list = [];
    if (lines) {
        for (let idx = 0; idx < lines.length; idx++) {
            const raw = lines[idx];
            const m = /^\s*(?:export\s+)?(?:local|const|let|var|pub\s+const|static)\s+([A-Z][A-Z0-9_]{2,})\b.*=/.exec(raw);
            if (m)
                list.push({ name: m[1], lineNo: idx + 1, text: raw });
        }
    }
    constsByPath.set(path, list);
    return list;
}

function prependMatchingFileConstants(code, lines, path, effStart, effEnd, constsByPath, qTerms, qStems, inlinedLinesByPath = null, state = null) {
    const fileConsts = getFileConstantsList(path, lines, constsByPath);
    const spanSliceText = lines.slice(Math.max(0, effStart - 1), Math.min(lines.length, effEnd)).join("\n");
    const seenPathLines = inlinedLinesByPath?.get(path);
    const prepended = [];
    let prependedBytes = 0;
    for (const c of fileConsts) {
        if (prepended.length >= 4)
            break;
        if (seenPathLines?.has(c.lineNo) || hasInlinedLine(code, c.lineNo))
            continue;
        const re = new RegExp(`\\b${c.name}\\b`);
        const inExcerpt = re.test(code);
        const inSpanAndImportant = !inExcerpt &&
            re.test(spanSliceText) &&
            (/(?:LIMIT|MAX|MIN|PASS|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD|SYMBOL)/.test(c.name) ||
                tokenize(c.name).some((t) => qTerms.has(t) || qStems.has(stemToken(t))));
        if (!inExcerpt && !inSpanAndImportant)
            continue;
        const line = fmtLine(c.lineNo, c.text);
        const lBytes = Buffer.byteLength(line, "utf8") + 1;
        if (prependedBytes + lBytes > 320)
            continue;
        if (state && !state.full && state.inlinedHitCount > 0 && state.totalInlinedBytes + prependedBytes + lBytes > state.maxTotalBytes)
            break;
        prepended.push(line);
        prependedBytes += lBytes;
    }
    return prepended.length > 0 ? `${prepended.join("\n")}\n${code}` : code;
}

function collectCallersIntoQueue(inEdges, activeCallers, seenRel, byId, maxLen, viaNode, acceptCaller) {
    for (const e of inEdges ?? []) {
        const sid = e.source;
        if (seenRel.has(sid) || activeCallers.length >= maxLen)
            continue;
        const sn = byId.get(sid);
        if (!sn || isTestPath(sn.path) || !acceptCaller(sn))
            continue;
        seenRel.add(sid);
        activeCallers.push({ caller: sn, via: viaNode, sites: e.sites });
    }
}

function expandTransitiveCallSiteCallers(node, activeCallers, seenRel, outCallsById, inCallEdgesById, inCallsById, byId) {
    const getEdges = (id) => inCallEdgesById?.get(id) ?? (inCallsById.get(id) ?? []).map((source) => ({ source, sites: undefined }));
    const outCallees = (outCallsById.get(node.id) ?? []).map((tid) => byId.get(tid)).filter((tn) => tn && !isFileLikeNode(tn) && tn.name === node.name);
    for (const callee of outCallees)
        collectCallersIntoQueue(getEdges(callee.id), activeCallers, seenRel, byId, 14, null, (sn) => !isFileLikeNode(sn));
    for (const { caller } of [...activeCallers]) {
        if (!isFileLikeNode(caller))
            collectCallersIntoQueue(getEdges(caller.id), activeCallers, seenRel, byId, 16, caller, () => true);
    }
    for (const { caller, via } of [...activeCallers]) {
        const cr = via && !isFileLikeNode(caller) ? spanRange(caller.span) : null;
        if (cr && cr.end - cr.start <= 20)
            collectCallersIntoQueue(getEdges(caller.id), activeCallers, seenRel, byId, 22, caller, () => true);
    }
    for (const { caller, via } of [...activeCallers]) {
        const cr = via && !isFileLikeNode(caller) && !caller.exported ? spanRange(caller.span) : null;
        if (cr && cr.end - cr.start <= 30)
            collectCallersIntoQueue(getEdges(caller.id), activeCallers, seenRel, byId, 22, caller, (sn) => sn.path === caller.path);
    }
}

function collectCallerSpansByPath(activeCallers) {
    const callerSpansByPath = new Map();
    for (const { caller } of activeCallers) {
        if (isFileLikeNode(caller))
            continue;
        const sr = spanRange(caller.span);
        if (sr)
            pushMap(callerSpansByPath, caller.path, sr);
    }
    return callerSpansByPath;
}

function buildCallSiteExcludeRanges(node, caller, via, targetSpan, callerSpansByPath) {
    const excludeRanges = [];
    if (caller.path === node.path && targetSpan && caller.id !== node.id)
        excludeRanges.push(targetSpan);
    if (via && caller.path === via.path && caller.id !== via.id) {
        const vr = spanRange(via.span);
        if (vr)
            excludeRanges.push(vr);
    }
    const cRange = spanRange(caller.span);
    const cLen = cRange ? cRange.end - cRange.start : 0;
    for (const sr of callerSpansByPath.get(caller.path) ?? []) {
        if (isFileLikeNode(caller) || (cRange && sr.start >= cRange.start && sr.end <= cRange.end && sr.end - sr.start < cLen))
            excludeRanges.push(sr);
    }
    return { excludeRanges, cLen };
}

function findEnclosingHeaderForSite(lines, minLine, lineNo) {
    const targetRaw = lines[lineNo - 1] ?? "";
    const targetIndent = targetRaw.search(/\S/);
    if (targetIndent <= 0)
        return null;
    const stopAt = Math.max(minLine, lineNo - 60);
    for (let ln = lineNo - 1; ln >= stopAt; ln--) {
        const raw = lines[ln - 1] ?? "";
        const indent = raw.search(/\S/);
        if (indent >= 0 && indent < targetIndent && HEADER_RE.test(raw))
            return { n: `L${ln}`, text: raw };
    }
    return null;
}

/**
 * Resolve call-site quotes directly from SQLite v4 / EdgeV1 `sites` line numbers
 * (eliminating runtime regex rescanning and comment/string false matches).
 * Falls back to `referenceLines` only when synthetic/unannotated edges lack `sites`.
 */
function resolveQuotesFromEdgeSites(caller, sites, excludeRanges, cLen, readLines) {
    if (!Array.isArray(sites) || sites.length === 0)
        return null;
    const lines = readLines(caller.path);
    if (!lines || lines.length === 0)
        return null;
    const cRange = spanRange(caller.span);
    const minLine = cRange ? Math.max(1, cRange.start) : 1;
    const maxLine = cRange ? Math.min(lines.length, cRange.end) : lines.length;
    const maxMatches = isFileLikeNode(caller) ? 4 : cLen > 120 ? 6 : 2;
    const includeHeaderContext = cLen > 120;
    const seen = new Set();
    const quotes = [];
    for (const ln of sites) {
        if (!Number.isInteger(ln) || ln < minLine || ln > maxLine || seen.has(ln))
            continue;
        if (excludeRanges.some((r) => ln >= r.start && ln <= r.end))
            continue;
        const text = lines[ln - 1];
        if (!text || !text.trim())
            continue;
        seen.add(ln);
        const header = includeHeaderContext ? findEnclosingHeaderForSite(lines, minLine, ln) : null;
        quotes.push({ n: `L${ln}`, text, header });
        if (quotes.length >= maxMatches)
            break;
    }
    return quotes;
}

function appendCallerCallSiteQuotes(caller, via, sites, needles, excludeRanges, cLen, readLines, callSites) {
    const callerFileLike = isFileLikeNode(caller);
    const directQuotes = resolveQuotesFromEdgeSites(caller, sites, excludeRanges, cLen, readLines);
    const quotes = directQuotes ?? referenceLines(caller.path, caller.span, needles, readLines, {
        excludeRanges,
        maxMatches: callerFileLike ? 4 : cLen > 120 ? 6 : 2,
        includeHeaderContext: cLen > 120,
    }).filter((q) => {
        const trimmed = q.text.trim();
        return !trimmed.startsWith("--") && !trimmed.startsWith("//") && !trimmed.startsWith("*");
    });
    const viaTag = via ? ` [via ${via.name}]` : "";
    const callerLabel = callerFileLike ? `${caller.path} (module)` : `${caller.name} (${caller.path}:${caller.span})`;
    if (quotes.length === 0) {
        if (!callerFileLike)
            callSites.push(`${callerLabel}${viaTag}`);
        return;
    }
    for (const q of quotes) {
        const txt = q.text.trim();
        const hdr = q.header && q.header.n !== q.n ? ` [in ${q.header.n}: ${q.header.text.trim().slice(0, 48)}]` : "";
        callSites.push(`${callerLabel}${viaTag}${hdr} → ${q.n}: ${txt.length > 110 ? `${txt.slice(0, 107)}…` : txt}`);
    }
}

function collectHitCallSiteQuotes(node, activeCallers, readLines, wantsCallSites, isMultiQuery) {
    const targetNeedles = needlesForName(node.name);
    const targetSpan = spanRange(node.span);
    const maxQuotesTotal = wantsCallSites ? 26 : (isMultiQuery ? 3 : 5);
    const callerSpansByPath = collectCallerSpansByPath(activeCallers);
    const callSites = [];
    for (const { caller, via, sites } of activeCallers.slice(0, maxQuotesTotal)) {
        const needles = via ? [...needlesForName(via.name), ...targetNeedles] : targetNeedles;
        const { excludeRanges, cLen } = buildCallSiteExcludeRanges(node, caller, via, targetSpan, callerSpansByPath);
        appendCallerCallSiteQuotes(caller, via, sites, needles, excludeRanges, cLen, readLines, callSites);
        if (callSites.length >= maxQuotesTotal)
            break;
    }
    return callSites;
}

function collectHitOutCalleeRelations(node, outCallsById, byId, seenRel, rel, maxOutRel) {
    for (const tid of outCallsById.get(node.id) ?? []) {
        if (rel.length >= maxOutRel || seenRel.has(tid))
            continue;
        const tn = byId.get(tid);
        if (!tn || isFileLikeNode(tn))
            continue;
        seenRel.add(tid);
        rel.push(`→ ${tn.name} (${tn.path}:${tn.span})`);
    }
}

function collectHitInCallerRelations(node, inCallEdgesById, inCallsById, byId, seenRel, rel, maxTotalRel) {
    const directCallerNodes = [];
    const edges = inCallEdgesById?.get(node.id) ?? (inCallsById.get(node.id) ?? []).map((source) => ({ source, sites: undefined }));
    for (const e of edges) {
        const sid = e.source;
        if (seenRel.has(sid))
            continue;
        const sn = byId.get(sid);
        if (!sn)
            continue;
        seenRel.add(sid);
        if (isTestPath(sn.path))
            continue;
        directCallerNodes.push({ caller: sn, via: null, sites: e.sites });
        if (!isFileLikeNode(sn) && rel.length < maxTotalRel)
            rel.push(`← ${sn.name} (${sn.path}:${sn.span})`);
    }
    return directCallerNodes;
}

function populateHitRelationsAndCallSites(h, hitIdx, node, srcIdx, readLines, wantsCallSites, isMultiQuery) {
    const { outCallsById, inCallEdgesById, inCallsById, byId } = srcIdx;
    const rel = [];
    const seenRel = new Set([node.id]);
    const maxOutRel = hitIdx === 0 ? 4 : 2;
    const maxTotalRel = hitIdx === 0 ? 8 : hitIdx === 1 ? 4 : 2;
    collectHitOutCalleeRelations(node, outCallsById, byId, seenRel, rel, maxOutRel);
    const directCallerNodes = collectHitInCallerRelations(node, inCallEdgesById, inCallsById, byId, seenRel, rel, maxTotalRel);
    if (rel.length > 0)
        h.related = rel;
    const activeCallers = wantsCallSites ? directCallerNodes : directCallerNodes.filter((c) => !isFileLikeNode(c.caller));
    if (hitIdx !== 0 || activeCallers.length === 0 || activeCallers.length > 20)
        return;
    if (wantsCallSites && activeCallers.length <= 12)
        expandTransitiveCallSiteCallers(node, activeCallers, seenRel, outCallsById, inCallEdgesById, inCallsById, byId);
    const callSites = collectHitCallSiteQuotes(node, activeCallers, readLines, wantsCallSites, isMultiQuery);
    if (callSites.length > 0) {
        h.callSites = callSites;
        if (wantsCallSites)
            h.wantsCallSites = true;
    }
}

function expandToEnclosingShortFunction(h, node, s, nodesByPath, spanLen) {
    if (spanLen > 14 || node?.kind !== "function")
        return { s, spanLen };
    const enclosing = (nodesByPath.get(s.path) ?? []).find((pn) => {
        if (pn.id === node.id || (pn.kind !== "function" && pn.kind !== "method"))
            return false;
        const ps = parseSpan(`${pn.path}:${pn.span}`);
        const pLen = ps ? ps.end - ps.start + 1 : 0;
        return Boolean(ps && ps.start <= s.start && ps.end >= s.end && pLen > spanLen && pLen <= 60);
    });
    const ps = enclosing ? parseSpan(`${enclosing.path}:${enclosing.span}`) : null;
    if (!ps || !enclosing)
        return { s, spanLen };
    h.pointer = `${enclosing.path}:${enclosing.span}`;
    h.title = `${enclosing.name} · ${enclosing.kind}`;
    return { s: ps, spanLen: ps.end - ps.start + 1 };
}

function resolveEditEnvelopePrimarySpan(h, node, rawSpan, lines, nodesByPath, editEnvelope) {
    let s = rawSpan;
    let spanLen = s.end - s.start + 1;
    if (editEnvelope && lines)
        ({ s, spanLen } = expandToEnclosingShortFunction(h, node, s, nodesByPath, spanLen));
    const effStart = lines && spanLen <= 6 ? Math.max(1, s.start - 3) : (editEnvelope && s.start <= 25 && s.end <= 52 ? 1 : s.start);
    let effEnd = lines && spanLen <= 6 ? Math.min(lines.length, s.end + 3) : s.end;
    if (editEnvelope && lines && spanLen <= 48) {
        const nextTiny = (nodesByPath.get(s.path) ?? []).find((nn) => {
            if (nn.id === node?.id || isFileLikeNode(nn))
                return false;
            const ns = parseSpan(`${nn.path}:${nn.span}`);
            return Boolean(ns && ns.start >= s.end + 1 && ns.start <= s.end + 3 && ns.end - ns.start + 1 <= 10 && ns.end - effStart + 1 <= 54);
        });
        const ns = nextTiny ? parseSpan(`${nextTiny.path}:${nextTiny.span}`) : null;
        if (ns)
            effEnd = ns.end;
    }
    return { s, spanLen, effStart, effEnd };
}

function recordInlinedCode(defaultPath, code, inlinedLinesByPath) {
    if (!code)
        return;
    let curPath = defaultPath;
    for (const line of code.split("\n")) {
        const hdr = /^\/\/ (?:same-file (?:helper|caller)|cross-file (?:callee|caller)|exported type): .+ \(([^():]+):L\d+/.exec(line) ??
            /^\/\/ module (?:context|return) \(([^():]+)(?::L\d+[^)]*)?\):/.exec(line);
        if (hdr?.[1]) {
            curPath = hdr[1];
            continue;
        }
        const lm = LINE_PREFIX_RE.exec(line);
        if (lm && curPath) {
            let set = inlinedLinesByPath.get(curPath);
            if (!set) {
                set = new Set();
                inlinedLinesByPath.set(curPath, set);
            }
            set.add(Number(lm[1]));
        }
    }
}

function isSpanFullyInlined(path, start, end, inlinedLinesByPath) {
    if (!path || end < start)
        return false;
    const set = inlinedLinesByPath.get(path);
    if (!set || set.size < end - start + 1)
        return false;
    for (let ln = start; ln <= end; ln++) {
        if (!set.has(ln))
            return false;
    }
    return true;
}

function dedupeSubsequentInlinedHits(hits, afterHitRef, _inlinedLinesByPath, state) {
    const startIdx = hits.indexOf(afterHitRef);
    if (startIdx < 0)
        return;
    const priorLinesByPath = new Map();
    for (let k = 0; k <= startIdx; k++) {
        const hk = hits[k];
        if (!hk?.code)
            continue;
        const spk = parseSpan(hk.pointer);
        const defaultPath = spk?.path ?? (hk.pointer ? hk.pointer.split(":")[0] : "");
        recordInlinedCode(defaultPath, hk.code, priorLinesByPath);
    }
    for (let j = startIdx + 1; j < hits.length; j++) {
        const hj = hits[j];
        if (!hj?.code)
            continue;
        const sp = parseSpan(hj.pointer);
        if (sp && isSpanFullyInlined(sp.path, sp.start, sp.end, priorLinesByPath)) {
            state.totalInlinedBytes = Math.max(0, state.totalInlinedBytes - Buffer.byteLength(hj.code, "utf8"));
            delete hj.code;
        }
    }
}

function tryCommitCruxHit(h, cruxByPointer, shownPointers, state) {
    const crux = cruxByPointer.get(h.pointer);
    if (!crux)
        return false;
    const cruxCode = `${crux}\n… (excerpt — full definition at ${h.pointer}; rerun with --full)`;
    const cBytes = Buffer.byteLength(cruxCode, "utf8");
    if (!state.full && state.inlinedHitCount > 0 && state.totalInlinedBytes + cBytes > state.maxTotalBytes)
        return true;
    h.code = cruxCode;
    state.totalInlinedBytes += cBytes;
    shownPointers.add(h.pointer);
    state.inlinedHitCount++;
    return true;
}

function shouldSkipPrimarySpanInlining(node, hitIdx, h, spanLen, qTerms, wantsCallSites, isMultiQuery, state) {
    const { maxHitsToInline, inlinedHitCount } = state;
    const fileLike = isFileLikeNode(node);
    if (node?.kind === "type" && spanLen > 24 && !qTerms.has("type") && !qTerms.has((node.name ?? "").toLowerCase()))
        return true;
    if (isMultiQuery && wantsCallSites && spanLen > 300 && !fileLike)
        return true;
    if (isMultiQuery && hitIdx > 0 && (h.score ?? 0) < (wantsCallSites && maxHitsToInline >= 2 ? 0.45 : 0.86))
        return true;
    return inlinedHitCount > 0 && ((wantsCallSites && fileLike) || (spanLen > 500 && !fileLike) || (node?.kind === "type" && spanLen > 20));
}

function isAntiDoublePayEnabled(opts) {
    if (opts?.antiDoublePay === false || opts?.antiDoublePayTurn0 === false) return false;
    if (opts?.antiDoublePay === true || opts?.antiDoublePayTurn0 === true) return true;
    if (process.env.PLEXER_NO_ANTI_DOUBLE_PAY === "1") return false;
    return true;
}

function computeSecondaryMaxContiguous(cfg) {
    const { editEnvelope, effSpanLen, geminiProfile, remainingBytes } = cfg;
    const tightBudget = Number.isFinite(remainingBytes) && remainingBytes < 1200;
    const secondaryCap = tightBudget ? 24 : MAX_CONTIGUOUS_SECONDARY_LINES;
    if (editEnvelope) {
        if (geminiProfile)
            return effSpanLen <= 54 ? 54 : Math.max(44, secondaryCap);
        return effSpanLen <= secondaryCap ? secondaryCap : 34;
    }
    return secondaryCap;
}

function computeTopMaxContiguous(cfg) {
    const { editEnvelope, effSpanLen, isSubQuerySecondary, isDominantTop, isMultiQuery, geminiProfile, antiDoublePay } = cfg;
    if (editEnvelope) {
        if (geminiProfile) {
            const completeCap = antiDoublePay && !isMultiQuery ? 120 : 80;
            return effSpanLen <= completeCap ? completeCap : (isMultiQuery ? 56 : 78);
        }
        return effSpanLen <= 56 ? 56 : (isMultiQuery ? 44 : 52);
    }
    if (isSubQuerySecondary)
        return geminiProfile ? 42 : 30;
    if (isDominantTop)
        return geminiProfile ? (antiDoublePay && effSpanLen <= 125 ? 125 : 95) : 80;
    if (isMultiQuery)
        return 60;
    return geminiProfile ? (antiDoublePay && effSpanLen <= 105 ? 105 : 75) : MAX_CONTIGUOUS_TOP_LINES;
}

function computePrimaryHitMaxContiguous(cfg) {
    return cfg.isTopOrAfterTiny ? computeTopMaxContiguous(cfg) : computeSecondaryMaxContiguous(cfg);
}

function computePrimaryHitMaxCrux(node, spanLen, editEnvelope, isSubQuerySecondary, isMultiQuery, inlinedHitCount) {
    if (isFileLikeNode(node))
        return spanLen > 200 ? 22 : 16;
    if (inlinedHitCount !== 0)
        return 18;
    if (editEnvelope)
        return 26;
    if (isSubQuerySecondary)
        return 16;
    return isMultiQuery ? 28 : MAX_CRUX_LINES;
}

function buildPrimaryHitRenderParams(hits, node, spanLen, effSpanLen, state) {
    const { opts, isMultiQuery, editEnvelope, inlinedHitCount, totalInlinedBytes, maxTotalBytes } = state;
    const isSubQuerySecondary = isMultiQuery && (opts.subQueryIndex ?? 0) > 0;
    const isDominantTop = !isSubQuerySecondary && inlinedHitCount === 0 &&
        (hits.length === 1 || (hits[0]?.score ?? 0) >= 1.15 * (hits[1]?.score ?? 0) || opts.maxHitsToInline === 1);
    const isTopOrAfterTiny = inlinedHitCount === 0 || (editEnvelope && totalInlinedBytes < 500);
    const antiDoublePay = isAntiDoublePayEnabled(opts);
    const remainingBytes = Math.max(0, maxTotalBytes - totalInlinedBytes);
    return {
        isTopOrAfterTiny,
        maxSpan: inlinedHitCount < 2 ? MAX_SPAN_LINES : 40,
        maxContiguous: computePrimaryHitMaxContiguous({
            isTopOrAfterTiny,
            editEnvelope,
            effSpanLen,
            isSubQuerySecondary,
            isDominantTop,
            isMultiQuery,
            geminiProfile: state.geminiProfile,
            antiDoublePay,
            remainingBytes,
        }),
        maxCrux: computePrimaryHitMaxCrux(node, spanLen, editEnvelope, isSubQuerySecondary, isMultiQuery, inlinedHitCount),
    };
}

const HEAVY_OMISSION_RE = /… \(\+(?:[2-9]\d|\d{3,}) more lines|… \(excerpt of \d+L/;
const ANY_TRUNCATION_RE = /… \(\+\d+ more lines|… \(excerpt|… \(\d+ lines omitted\)|… \(continued at /;

function countInlinedSourceLines(code) {
    let count = 0;
    for (const line of String(code ?? "").split("\n")) {
        if (LINE_PREFIX_RE.test(line)) count++;
    }
    return count;
}

function shouldDropAntiDoublePayExcerpt(code, effSpanLen, state) {
    if (!isAntiDoublePayEnabled(state.opts) || state.inlinedHitCount <= 0 || state.full)
        return false;
    if (state.geminiProfile && effSpanLen > 75 && HEAVY_OMISSION_RE.test(code))
        return true;
    // Drop half-truncated <35L secondary excerpts when the target span is substantially larger.
    if (ANY_TRUNCATION_RE.test(code)) {
        const emittedLines = countInlinedSourceLines(code);
        if (emittedLines < 35 && effSpanLen > Math.max(45, emittedLines + 15))
            return true;
    }
    return false;
}

function fitPrimaryCodeWithinBudget(code, lines, s, effStart, effEnd, hitQTerms, isTopOrAfterTiny, state) {
    const { full, editEnvelope, isMultiQuery, maxHitsToInline, maxTotalBytes, qStems } = state;
    const effSpanLen = effEnd - effStart + 1;
    const helperReserve = state.inlinedHitCount > 0
        ? ((editEnvelope && effSpanLen <= MAX_CONTIGUOUS_SECONDARY_LINES) || (state.geminiProfile && effSpanLen <= MAX_CONTIGUOUS_SECONDARY_LINES)
            ? 0
            : (isMultiQuery && maxHitsToInline >= 2 && state.inlinedHitCount === 1 ? 250 : Math.min(950, Math.floor(maxTotalBytes * 0.28))))
        : 0;
    const effectiveBudget = isTopOrAfterTiny && editEnvelope && effSpanLen <= 52 ? Math.max(maxTotalBytes, 2550) : maxTotalBytes - helperReserve;
    if ((state.inlinedHitCount === 0 && !isMultiQuery) || state.totalInlinedBytes + Buffer.byteLength(code, "utf8") <= effectiveBudget) {
        return shouldDropAntiDoublePayExcerpt(code, effSpanLen, state) ? null : code;
    }
    let shrunk = code;
    if (editEnvelope && !full) {
        const remaining = Math.max(0, effectiveBudget - state.totalInlinedBytes);
        shrunk = sliceContiguousEditWindow(lines, s.path, effStart, effEnd, hitQTerms, state.qLiterals, state.inlinedHitCount === 0 ? 34 : 24, remaining);
    }
    else if (state.inlinedHitCount === 0)
        shrunk = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, 34, null, 20, state.qExactCode, state.qLiterals);
    else if (!full)
        shrunk = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, editEnvelope ? 26 : 16, null, editEnvelope ? 18 : 12, state.qExactCode, state.qLiterals);
    if (!shrunk || (state.inlinedHitCount > 0 && state.totalInlinedBytes + Buffer.byteLength(shrunk, "utf8") > effectiveBudget))
        return null;
    // Anti-double-pay: avoid emitting heavily truncated secondary excerpts on Gemini that force a full read_file anyway
    if (shouldDropAntiDoublePayExcerpt(shrunk, effSpanLen, state)) {
        return null;
    }
    return shrunk;
}

function collectPrimaryHitQTerms(hits, filePath, baseQTerms) {
    const hitQTerms = new Set(baseQTerms);
    for (const oh of hits.slice(0, 6)) {
        if (!oh.pointer.startsWith(`${filePath}:`))
            continue;
        for (const t of tokenize(oh.title.split(" · ")[0] ?? ""))
            hitQTerms.add(t);
    }
    return hitQTerms;
}

function renderPrimaryHitSource(lines, s, effStart, effEnd, spanLen, hitQTerms, params, state) {
    const { full, editEnvelope, maxTotalBytes, qStems, qExactCode, qLiterals, constsByPath, inlinedLinesByPath } = state;
    let code = full
        ? sliceSpan(lines, s.path, effStart, effEnd, params.maxSpan)
        : editEnvelope
            ? sliceContiguousEditWindow(lines, s.path, effStart, effEnd, hitQTerms, qLiterals, params.maxContiguous, maxTotalBytes)
            : synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, params.maxContiguous, null, params.maxCrux, qExactCode, qLiterals);
    if (!code) return null;
    if (!full && !editEnvelope && lines && spanLen <= 3 && lines.length > 15) {
        const fileCrux = synthesizeCrux(lines, s.path, 1, lines.length, hitQTerms, qStems, 18, [{ start: effStart, end: effEnd }], MAX_CRUX_LINES, qExactCode, qLiterals);
        if (fileCrux && fileCrux !== code) code = `${code}\n// module context (${s.path}):\n${fileCrux}`;
    } else if (!full && editEnvelope && lines && spanLen <= 3 && lines.length > 15) {
        const expanded = sliceSpan(lines, s.path, Math.max(1, effStart - 4), Math.min(lines.length, effEnd + 8), 16);
        if (expanded) code = expanded;
    }
    return lines ? prependMatchingFileConstants(code, lines, s.path, effStart, effEnd, constsByPath, qTermsForConsts(state), qStems, inlinedLinesByPath, state) : code;
}

function qTermsForConsts(state) {
    return state.qTerms;
}

function inlinePrimaryHitSpan(h, hitIdx, hits, state) {
    const { srcIdx, readLines, shownPointers, qTerms, full, isMultiQuery, editEnvelope, wantsCallSites, maxHitsToInline, maxTotalBytes, primaryMeta, deferredFourthHits } = state;
    const { cruxByPointer, fileSpanByPath, nodeByPointer, nodesByPath } = srcIdx;
    const node = nodeByPointer.get(h.pointer);
    const nodeFileLike = isFileLikeNode(node);
    if (node && !nodeFileLike && !h.related)
        populateHitRelationsAndCallSites(h, hitIdx, node, srcIdx, readLines, wantsCallSites, isMultiQuery);
    if (shownPointers.has(h.pointer)) {
        if (hitIdx === 0) state.inlinedHitCount++;
        return;
    }
    const effectiveMaxHits = (!state.full && state.opts.maxHitsToInline !== undefined)
        ? Math.min(3, maxHitsToInline)
        : (nodeFileLike && !wantsCallSites ? maxHitsToInline + 1 : maxHitsToInline);
    if (state.inlinedHitCount >= effectiveMaxHits || state.totalInlinedBytes >= maxTotalBytes) return;
    const rawSpan = parseSpan(h.pointer) ?? (fileSpanByPath.has(h.pointer) ? parseSpan(`${h.pointer}:${fileSpanByPath.get(h.pointer)}`) : null);
    if (!rawSpan || (!full && !editEnvelope && tryCommitCruxHit(h, cruxByPointer, shownPointers, state))) return;
    const lines = readLines(rawSpan.path);
    const { s, spanLen, effStart, effEnd } = resolveEditEnvelopePrimarySpan(h, node, rawSpan, lines, nodesByPath, editEnvelope);
    if (isSpanFullyInlined(s.path, s.start, s.end, state.inlinedLinesByPath) || shouldSkipPrimarySpanInlining(node, hitIdx, h, spanLen, qTerms, wantsCallSites, isMultiQuery, state)) {
        return;
    }
    const params = buildPrimaryHitRenderParams(hits, node, spanLen, effEnd - effStart + 1, state);
    const hitQTerms = collectPrimaryHitQTerms(hits, s.path, qTerms);
    let code = renderPrimaryHitSource(lines, s, effStart, effEnd, spanLen, hitQTerms, params, state);
    if (!code) return;
    if (state.inlinedHitCount >= 3) {
        deferredFourthHits.push({ h, code });
        state.inlinedHitCount++;
        return;
    }
    code = fitPrimaryCodeWithinBudget(code, lines, s, effStart, effEnd, hitQTerms, params.isTopOrAfterTiny, state);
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
    const { outCallsById, inCallsById, byId } = srcIdx;
    const outIds = outCallsById.get(fromId) ?? [];
    const inIds = allowCallers ? (inCallsById.get(fromId) ?? []) : [];
    for (const nid of [...outIds, ...inIds]) {
        if (nid === node.id || sameFileCands.has(nid))
            continue;
        const nn = byId.get(nid);
        if (!nn || isFileLikeNode(nn))
            continue;
        const isSameFile = nn.path === sPath;
        const isCallee = outIds.includes(nid);
        if (!isSameFile && !isCallee && !(allowCrossCallers && hop === 1 && !isTestPath(nn.path)))
            continue;
        const ptr = `${nn.path}:${nn.span}`;
        if (shownPointers.has(ptr))
            continue;
        sameFileCands.set(nid, {
            node: nn,
            ptr,
            hop,
            isSameFile,
            isCallee,
            allowCrossCaller: Boolean(allowCrossCallers && !isCallee && hop === 1),
            viaTinyCallee: viaTinyCallee && isCallee,
            fromGraph: true,
        });
    }
}

function ensureNodeHelperMatcher(nn) {
    if (nn._helperMatcher !== undefined)
        return nn._helperMatcher;
    const rawName = nn.name ?? "";
    const escaped = rawName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let matcher = null;
    if (escaped) {
        const rawBare = rawName.split(/[.:]/).pop() ?? "";
        const bareEscaped = rawBare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const needle = rawBare.length > 0 ? rawBare : rawName;
        matcher = {
            needle,
            directRe: new RegExp(`\\b${escaped}\\s*\\(`),
            bareRe: bareEscaped && bareEscaped.length >= 4 && bareEscaped !== escaped
                ? new RegExp(`[:.]${bareEscaped}\\s*\\(`)
                : null,
            dottedRe: rawName.includes(".") ? new RegExp(`\\b${escaped}\\b`) : null,
        };
    }
    Object.defineProperty(nn, "_helperMatcher", {
        value: matcher,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return matcher;
}

function ensureNodeNameTokenPairs(nn) {
    if (nn._nameTokPairs !== undefined)
        return nn._nameTokPairs;
    const pairs = [];
    for (const t of new Set(tokenize(nn.name))) {
        const st = stemToken(t);
        pairs.push([t, st.length >= 4 ? st : ""]);
    }
    Object.defineProperty(nn, "_nameTokPairs", {
        value: pairs,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return pairs;
}

function countNodeNameTokenMatches(nn, qTerms, qStems) {
    let count = 0;
    for (const [t, st] of ensureNodeNameTokenPairs(nn)) {
        if (qTerms.has(t) || (st && qStems.has(st)))
            count++;
    }
    return count;
}

function scanTextHelperCalls(lines, sPath, nodeId, startLine, endLine, hop, viaTinyCallee, nodesByPath, shownPointers, sameFileCands) {
    const text = lines
        .slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine))
        .map((l) => l.replace(/(?:--|\s\/\/|\/\/).*$/, ""))
        .join("\n");
    for (const nn of nodesByPath.get(sPath) ?? []) {
        if (nn.id === nodeId || isFileLikeNode(nn))
            continue;
        const existing = sameFileCands.get(nn.id);
        if (existing?.fromGraph)
            continue;
        const matcher = ensureNodeHelperMatcher(nn);
        if (!matcher || !text.includes(matcher.needle))
            continue;
        const ptr = `${nn.path}:${nn.span}`;
        if (shownPointers.has(ptr))
            continue;
        const isDirectCall = matcher.directRe.test(text) || Boolean(matcher.bareRe && matcher.bareRe.test(text));
        const isDottedIdent = Boolean(matcher.dottedRe && matcher.dottedRe.test(text));
        if (isDirectCall || isDottedIdent) {
            sameFileCands.set(nn.id, {
                node: nn,
                ptr,
                hop: existing?.fromGraph ? Math.min(existing.hop, hop) : hop,
                isSameFile: true,
                isCallee: true,
                viaTinyCallee: Boolean(existing?.viaTinyCallee || viaTinyCallee),
                fromGraph: true,
            });
        }
    }
}

const GENERIC_HELPER_VERB_TOKENS = new Set(["format", "get", "set", "run", "read", "write"]);

function countHelperTokenMatches(text, qTerms, qStems) {
    let count = 0;
    for (const t of new Set(tokenize(text))) {
        if (qTerms.has(t) || (stemToken(t).length >= 4 && qStems.has(stemToken(t))))
            count++;
    }
    return count;
}

function detectTypeConstructedOrMemberHelper(nn, node, ptr, lines, typeBodyToks, structLitRe) {
    let constructsTypeLit = false;
    if (structLitRe && (nn.kind === "function" || nn.kind === "method")) {
        const ns = parseSpan(ptr);
        if (ns && ns.end - ns.start <= 36) {
            const fnBody = lines.slice(Math.max(0, ns.start - 1), Math.min(lines.length, ns.end)).join("\n");
            constructsTypeLit = structLitRe.test(fnBody);
        }
    }
    const isMemberName = Boolean(typeBodyToks && (typeBodyToks.has(nn.name.toLowerCase()) || /^(?:new|create)$/.test(nn.name)));
    const hasNodeSig = Boolean(node.name && nn.signature && nn.signature.includes(node.name));
    const isTypeMemberOrCtor = Boolean((nn.kind === "function" || nn.kind === "method") && (constructsTypeLit || isMemberName || hasNodeSig));
    return { constructsTypeLit, isTypeMemberOrCtor };
}

function addLexicalFallbackSameFileCands(meta, nodesByPath, shownPointers, qTerms, qStems, sameFileCands) {
    const { node, s, lines } = meta;
    const isTypeNode = node.kind === "type" || node.kind === "interface" || node.kind === "struct";
    const hadGraphCands = sameFileCands.size > 0;
    const typeBodyToks = isTypeNode ? new Set(tokenize(lines.slice(Math.max(0, s.start - 1), Math.min(lines.length, s.end)).join(" "))) : null;
    const structLitRe = isTypeNode && node.name && node.name.length >= 4
        ? new RegExp(`\\b${node.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`)
        : null;
    for (const nn of nodesByPath.get(s.path) ?? []) {
        if (nn.id === node.id || sameFileCands.has(nn.id))
            continue;
        const ptr = `${nn.path}:${nn.span}`;
        if (shownPointers.has(ptr))
            continue;
        const nameMatch = countNodeNameTokenMatches(nn, qTerms, qStems);
        if (hadGraphCands && !isTypeNode && nameMatch === 0)
            continue;
        const m = !hadGraphCands || isTypeNode
            ? countHelperTokenMatches(`${nn.name} ${nn.signature ?? ""} ${nn.summary ?? ""}`, qTerms, qStems)
            : nameMatch;
        const { constructsTypeLit, isTypeMemberOrCtor } = isTypeNode
            ? detectTypeConstructedOrMemberHelper(nn, node, ptr, lines, typeBodyToks, structLitRe)
            : { constructsTypeLit: false, isTypeMemberOrCtor: false };
        if (m >= 1 || isTypeMemberOrCtor) {
            sameFileCands.set(nn.id, { node: nn, ptr, hop: 1, isSameFile: true, isCallee: !hadGraphCands || isTypeMemberOrCtor, viaTinyCallee: isTypeMemberOrCtor, constructsTypeLit, fromGraph: isTypeMemberOrCtor });
        }
    }
}

function expandSecondHopSameFileHelpers(meta, srcIdx, shownPointers, sameFileCands) {
    const { node, s, lines, spanLen } = meta;
    const { nodesByPath } = srcIdx;
    for (const [nid, cand] of [...sameFileCands]) {
        if (!cand.isSameFile)
            continue;
        const cs = parseSpan(`${cand.node.path}:${cand.node.span}`);
        const cLen = cs ? cs.end - cs.start + 1 : 999;
        const isNested = Boolean(cs && cs.start >= s.start && cs.end <= s.end);
        if (cand.hop !== 1 || (!isNested && (!cand.isCallee || !cand.fromGraph)))
            continue;
        const nextHop = isNested || (cLen <= 16 && spanLen <= 20) ? 1 : 2;
        const isViaTiny = isNested || cLen <= 16;
        addGraphHelperNeighbours(nid, nextHop, isNested || cLen <= 16, isViaTiny, node, s.path, srcIdx, shownPointers, sameFileCands);
        if (cs && cLen <= 90)
            scanTextHelperCalls(lines, s.path, node.id, cs.start, cs.end, nextHop, isViaTiny, nodesByPath, shownPointers, sameFileCands);
    }
}

function collectSameFileCandidatesForHit(meta, hitIdx, srcIdx, shownPointers, qTerms, qStems, wantsCallSites = false, isSmallLeafCallerTopHit = false) {
    const { node, s, lines, spanLen } = meta;
    const { nodesByPath } = srcIdx;
    const sameFileCands = new Map();
    const isLargeFile = Boolean(lines && lines.length > 200);
    const allowCallers = isSmallLeafCallerTopHit || isLargeFile || (wantsCallSites ? spanLen <= 35 : spanLen <= 55);
    addGraphHelperNeighbours(node.id, 1, allowCallers, false, node, s.path, srcIdx, shownPointers, sameFileCands, isSmallLeafCallerTopHit);
    scanTextHelperCalls(lines, s.path, node.id, s.start, s.end, 1, false, nodesByPath, shownPointers, sameFileCands);
    if (sameFileCands.size === 0 || node.kind === "type" || node.kind === "interface" || node.kind === "struct" || hitIdx === 0)
        addLexicalFallbackSameFileCands(meta, nodesByPath, shownPointers, qTerms, qStems, sameFileCands);
    if (hitIdx <= 2)
        expandSecondHopSameFileHelpers(meta, srcIdx, shownPointers, sameFileCands);
    return sameFileCands;
}

function scoreSameFileHelperBonuses(cand, node, hSpanLen, spanLen) {
    let bonus = 2.0;
    if (cand.fromGraph) {
        bonus += cand.hop === 1 ? 8.5 : 4.5;
        if (cand.isCallee && cand.hop === 1)
            bonus += 4.5;
        if (!cand.isCallee && cand.hop === 1 && hSpanLen >= 18 && hSpanLen <= 90)
            bonus += 4.5;
        if (!cand.isCallee && cand.hop === 1 && cand.node.exported && !node.exported)
            bonus += 8.0;
        if (cand.viaTinyCallee && cand.isCallee && hSpanLen <= 32 && spanLen <= 20)
            bonus += 14.0;
    }
    if (cand.constructsTypeLit)
        bonus += 12.0;
    if (!cand.fromGraph && Boolean(cand.node.exported) && node.exported && hSpanLen >= 10 && hSpanLen <= 55) {
        const nodeToks = new Set(tokenize(node.name).filter((t) => !GENERIC_HELPER_VERB_TOKENS.has(t)));
        const sharesNameTok = nodeToks.size > 0 && tokenize(cand.node.name).some((t) => nodeToks.has(t));
        bonus += sharesNameTok ? 18.0 : -6.0;
    }
    else if (!cand.fromGraph && hSpanLen > 18) {
        bonus -= 12.0;
    }
    return bonus;
}

function scoreHelperNameAndSummaryBonuses(cand, node, sPath, hSpanLen, qTerms, qStems) {
    let bonus = 0;
    const eligibleNameBonus = (cand.isSameFile || cand.node.name.length >= 4 || (cand.isCallee && hSpanLen <= 12)) &&
        cand.fromGraph && cand.isCallee && cand.hop === 1;
    if (eligibleNameBonus) {
        const fileStem = basename(sPath).replace(/\.[a-z0-9]+$/i, "").toLowerCase();
        for (const nTok of new Set(tokenize(`${cand.node.owner ?? ""} ${cand.node.name}`))) {
            if (cand.isSameFile && nTok === fileStem)
                continue;
            if (qTerms.has(nTok))
                bonus += 8;
            else if (stemToken(nTok).length >= 4 && qStems.has(stemToken(nTok)))
                bonus += 6;
        }
    }
    if (!cand.isSameFile && cand.isCallee && hSpanLen <= 12 && cand.node.summary) {
        for (const sTok of new Set(tokenize(cand.node.summary))) {
            if (qTerms.has(sTok) || (stemToken(sTok).length >= 4 && qStems.has(stemToken(sTok))))
                bonus += 2.5;
        }
    }
    return bonus;
}

function ensureHelperBodyTokenData(cand, candLines, cs) {
    let cache = candLines._helperTokBySpan;
    if (!cache) {
        cache = new Map();
        Object.defineProperty(candLines, "_helperTokBySpan", { value: cache, enumerable: false, configurable: true, writable: true });
    }
    const key = `${cand.node.id}:${cs.start}:${cs.end}`;
    let entry = cache.get(key);
    if (entry)
        return entry;
    const bodySlice = candLines.slice(Math.max(0, cs.start - 1), Math.min(candLines.length, cs.end)).join(" ");
    const hasGuardConst = /\b(?:[A-Z0-9_]*(?:LIMIT|MAX|MIN|PASS|PASSES|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD)[A-Z0-9_]*)\b/.test(bodySlice);
    const helperText = `${cand.node.owner ?? ""} ${cand.node.name} ${cand.node.summary ?? ""} ${bodySlice}`;
    const pairs = [];
    for (const tok of new Set(tokenize(helperText))) {
        const st = stemToken(tok);
        pairs.push([tok, st.length >= 4 ? st : ""]);
    }
    entry = { hasGuardConst, pairs };
    cache.set(key, entry);
    return entry;
}

function scoreHelperBodyTokens(cand, candLines, cs, hSpanLen, qTerms, qStems) {
    let score = 0;
    let qMatchCount = 0;
    const { hasGuardConst, pairs } = ensureHelperBodyTokenData(cand, candLines, cs);
    if (hasGuardConst)
        score += hSpanLen <= 14 ? 7.5 : 2.5;
    for (const [tok, st] of pairs) {
        if (qTerms.has(tok)) {
            score += 3;
            qMatchCount++;
            continue;
        }
        if (st && qStems.has(st)) {
            score += 2.5;
            qMatchCount++;
        }
    }
    return { score, qMatchCount };
}

const TINY_TYPE_OR_PROP_KINDS = new Set(["type", "interface", "property", "field", "enum_member"]);

function scoreLargeFileSiblingPreference(cand, hSpanLen, isLargeFile) {
    if (!isLargeFile || !cand.isSameFile)
        return 0;
    const isLogicBodyMethod = (cand.node.kind === "function" || cand.node.kind === "method") && hSpanLen >= 6;
    if (cand.fromGraph && cand.hop === 1 && isLogicBodyMethod)
        return 11.0;
    if (TINY_TYPE_OR_PROP_KINDS.has(cand.node.kind) && hSpanLen <= 3)
        return -10.0;
    return 0;
}

function scoreHelperProximityAndRelation(cand, node, hSpanLen, spanLen, isLargeFile) {
    const isTinyTypeOrProp = TINY_TYPE_OR_PROP_KINDS.has(cand.node.kind) && hSpanLen <= 3;
    let hScore = (cand.hop === 1 ? 2 : 0) + (cand.fromGraph ? 3 : 0);
    if (hSpanLen <= 22 && (cand.isCallee || spanLen <= 10) && !(isLargeFile && isTinyTypeOrProp))
        hScore += hSpanLen <= 8 ? 5.5 : 2;
    if (cand.isSameFile)
        hScore += scoreSameFileHelperBonuses(cand, node, hSpanLen, spanLen);
    else if (cand.isCallee && cand.hop === 1 && (hSpanLen <= 20 || (cand.node.name === node.name && hSpanLen <= 28)))
        hScore += cand.node.name === node.name ? 11.5 : (hSpanLen <= 12 ? 6.5 : 5.0);
    if (cand.allowCrossCaller && !cand.isCallee && cand.fromGraph && cand.hop === 1)
        hScore += 9.0;
    return hScore;
}

function passesHelperCandidateThresholds(cand, hSpanLen, qMatchCount) {
    if (cand.isSameFile && hSpanLen > 52) {
        const strongLongCallee = cand.fromGraph && cand.isCallee && qMatchCount >= 1;
        if (cand.hop !== 1 || (!cand.allowCrossCaller && qMatchCount < 2 && !cand.viaTinyCallee && !strongLongCallee))
            return false;
    }
    if (qMatchCount === 0 && !cand.allowCrossCaller && !(cand.fromGraph && cand.isSameFile)) {
        const allowedSmallSameFile = cand.isSameFile && (hSpanLen <= 12 || (cand.viaTinyCallee && hSpanLen <= 90));
        if (!allowedSmallSameFile)
            return false;
    }
    return true;
}

function scoreSingleHelperCandidate(cand, meta, candLines, cs, hSpanLen, qTerms, qStems, wantsCallSites = false) {
    const { node, s, spanLen, lines } = meta;
    if (wantsCallSites && !cand.isCallee && hSpanLen < 14 && spanLen > 10)
        return null;
    const isLargeFile = Boolean(lines && lines.length > 200);
    let hScore = scoreHelperProximityAndRelation(cand, node, hSpanLen, spanLen, isLargeFile);
    hScore += scoreLargeFileSiblingPreference(cand, hSpanLen, isLargeFile);
    hScore += scoreHelperNameAndSummaryBonuses(cand, node, s.path, hSpanLen, qTerms, qStems);
    const bodyRes = scoreHelperBodyTokens(cand, candLines, cs, hSpanLen, qTerms, qStems);
    if (!passesHelperCandidateThresholds(cand, hSpanLen, bodyRes.qMatchCount))
        return null;
    return hScore + bodyRes.score;
}

function evaluateHelperCandidate(cand, meta, readLines, qTerms, qStems, wantsCallSites) {
    const { node, lines, spanLen, effStart, effEnd, maxContiguous } = meta;
    if (cand.isSameFile && isFileLikeNode(cand.node))
        return null;
    const cs = parseSpan(`${cand.node.path}:${cand.node.span}`);
    if (!cs)
        return null;
    const hSpanLen = cs.end - cs.start + 1;
    const isTypedFactory = (node.kind === "type" || node.kind === "interface") && /^(?:new|create)$/.test(cand.node.name);
    const maxSameFileHelperSpan = isTypedFactory ? 260 : 120;
    const maxCrossSpan = cand.allowCrossCaller ? 95 : 28;
    if (cand.isSameFile ? hSpanLen > maxSameFileHelperSpan : hSpanLen > maxCrossSpan)
        return null;
    const overlapLen = cand.isSameFile ? Math.max(0, Math.min(cs.end, effEnd) - Math.max(cs.start, effStart) + 1) : 0;
    const isNested = Boolean(cand.isSameFile && node.id !== cand.node.id && ((cs.start >= effStart && cs.end <= effEnd) || overlapLen / hSpanLen >= 0.85));
    if (isNested && spanLen <= maxContiguous)
        return null;
    const candLines = cand.isSameFile ? lines : readLines(cand.node.path);
    if (!candLines)
        return null;
    const hScore = scoreSingleHelperCandidate(cand, meta, candLines, cs, hSpanLen, qTerms, qStems, wantsCallSites);
    return hScore === null ? null : { ...cand, cs, candLines, hSpanLen, hScore };
}

function scoreHelperCandidatesForHit(sameFileCands, meta, readLines, qTerms, qStems, wantsCallSites = false) {
    const scoredHelpers = [];
    for (const cand of sameFileCands.values()) {
        const evaluated = evaluateHelperCandidate(cand, meta, readLines, qTerms, qStems, wantsCallSites);
        if (evaluated)
            scoredHelpers.push(evaluated);
    }
    scoredHelpers.sort((a, b) => b.hScore - a.hScore || a.cs.start - b.cs.start);
    for (const hCand of scoredHelpers.slice(0, 3)) {
        for (const t of tokenize(hCand.node.name))
            meta.hitQTerms.add(t);
    }
    return scoredHelpers;
}

function computeAttachHelperLimits(scoredHelpers, node, hitIdx, spanLen, editEnvelope, isLargeFile = false) {
    const isTinyTypeHit = (node.kind === "struct" || node.kind === "type" || node.kind === "interface") && spanLen <= 12;
    const top = scoredHelpers[0];
    const second = scoredHelpers[1];
    const hasSecondTinySameFileCallee = Boolean(second && second.hSpanLen <= 12 && second.isSameFile && second.fromGraph && (second.hScore ?? 0) >= 16);
    const singleHelperBonus = (top?.hSpanLen >= 40 || (top?.node?.exported && !top?.isCallee)) ? 250 : 0;
    if (!editEnvelope) {
        return {
            maxHelpers: hitIdx === 0 ? 3 : 1,
            maxHelperBytesForHit: hitIdx === 0 ? 2250 : 1150,
            singleHelperBonus,
        };
    }
    if (isTinyTypeHit && hitIdx <= 2)
        return { maxHelpers: 5, maxHelperBytesForHit: 1500, singleHelperBonus };
    const isLargeFileLogicSibling = Boolean(
        isLargeFile && hitIdx === 0 && top && top.isSameFile && top.fromGraph && top.hop === 1 &&
        (top.node.kind === "function" || top.node.kind === "method") && top.hSpanLen >= 6 && top.hSpanLen <= 48,
    );
    const topQualifies = isLargeFileLogicSibling ||
        (hitIdx <= 1 && spanLen <= 45 && (top?.hScore ?? 0) >= 16 && (top?.hSpanLen ?? 99) <= 36);
    const maxHelpers = topQualifies ? (hasSecondTinySameFileCallee ? 2 : 1) : 0;
    const maxHelperBytesForHit = hitIdx <= 1 ? (hasSecondTinySameFileCallee ? 1050 : (isLargeFileLogicSibling ? 1100 : 750)) : 0;
    return { maxHelpers, maxHelperBytesForHit, singleHelperBonus };
}

function canAttachAnotherHelper(hIdx, maxHelpers, editEnvelope, hCand) {
    if (hIdx < maxHelpers)
        return true;
    return hIdx === maxHelpers && !editEnvelope && Boolean(hCand && hCand.hSpanLen <= 12 && hCand.isSameFile && hCand.hScore >= 16);
}

function renderSingleHelperBlock(hCand, hIdx, _sStart, hitQTerms, maxHelperBytesForHit, singleHelperBonus, hitHelperBytes, state) {
    const { full, editEnvelope, maxTotalBytes, qStems } = state;
    const hStart = hCand.hSpanLen <= 18 && hCand.isSameFile
        ? Math.max(1, hCand.cs.start - (hCand.node.summary ? Math.min(5, hCand.node.summary.split("\n").length + 1) : 2))
        : hCand.cs.start;
    const hEnd = hCand.cs.end;
    const hContig = hCand.constructsTypeLit && hCand.hSpanLen > 16 ? 12 : (hCand.allowCrossCaller ? 24 : (hIdx === 0 && hCand.hSpanLen <= 48 ? 48 : 26));
    const hCrux = hCand.constructsTypeLit && hCand.hSpanLen > 16 ? 10 : 22;
    const hCode = full
        ? sliceSpan(hCand.candLines, hCand.node.path, hStart, hEnd, 48)
        : synthesizeCrux(hCand.candLines, hCand.node.path, hStart, hEnd, hitQTerms, qStems, hContig, null, hCrux, state.qExactCode, state.qLiterals);
    if (!hCode)
        return null;
    const label = hCand.isSameFile
        ? (hCand.isCallee === false ? "same-file caller" : "same-file helper")
        : (hCand.isCallee === false ? "cross-file caller" : "cross-file callee");
    const dispName = hCand.node.owner && !hCand.node.name.includes(".") ? `${hCand.node.owner}.${hCand.node.name}` : hCand.node.name;
    let block = `// ${label}: ${dispName} (${hCand.ptr})\n${hCode}`;
    let bLen = Buffer.byteLength(block, "utf8");
    const effMaxTotal = (full || editEnvelope) && hIdx === 0 ? maxTotalBytes + singleHelperBonus : maxTotalBytes;
    const effMaxHit = hCand.allowCrossCaller ? Math.min(1150, maxHelperBytesForHit) : (hIdx === 0 ? maxHelperBytesForHit + singleHelperBonus : maxHelperBytesForHit);
    if (!full && (state.totalInlinedBytes + bLen > effMaxTotal || hitHelperBytes + bLen > effMaxHit)) {
        const compactH = synthesizeCrux(hCand.candLines, hCand.node.path, hStart, hCand.cs.end, hitQTerms, qStems, 16, null, 16, state.qExactCode, state.qLiterals);
        if (compactH) {
            block = `// ${label}: ${dispName} (${hCand.ptr})\n${compactH}`;
            bLen = Buffer.byteLength(block, "utf8");
        }
    }
    if (state.totalInlinedBytes + bLen > effMaxTotal || hitHelperBytes + bLen > effMaxHit)
        return null;
    return { block, bLen };
}

function combineCodeWithHelperBlocks(baseCode, helperBlocks, attachedSameFileSpans, lines, sPath, constsByPath, inlinedLinesByPath = null, state = null) {
    const helperJoined = helperBlocks.join("\n\n");
    const helperCodeNoComments = helperJoined.split("\n").map((l) => l.replace(/(?:--|\s\/\/).*$/, "")).join("\n");
    const attachedFullHelperText = attachedSameFileSpans
        .map((sp) => lines.slice(Math.max(0, sp.start - 1), Math.min(lines.length, sp.end)).join("\n"))
        .join("\n");
    const combined = `${baseCode}\n\n${helperJoined}`;
    const seenPathLines = inlinedLinesByPath?.get(sPath);
    const fileConsts = getFileConstantsList(sPath, lines, constsByPath);
    const extraConsts = [];
    let extraBytes = 0;
    for (const c of fileConsts) {
        if (extraConsts.length >= 4)
            break;
        if (seenPathLines?.has(c.lineNo) || hasInlinedLine(combined, c.lineNo))
            continue;
        const matched = new RegExp(`\\b${c.name}\\b`).test(helperCodeNoComments) ||
            (/(?:LIMIT|MAX|MIN|PASS|PASSES|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD)/.test(c.name) &&
                new RegExp(`\\b${c.name}\\b`).test(attachedFullHelperText));
        if (!matched)
            continue;
        const line = fmtLine(c.lineNo, c.text);
        const lBytes = Buffer.byteLength(line, "utf8") + 1;
        if (extraBytes + lBytes > 320)
            continue;
        if (state && !state.full && state.totalInlinedBytes + extraBytes + lBytes > state.maxTotalBytes)
            break;
        extraConsts.push(line);
        extraBytes += lBytes;
    }
    if (state && extraBytes > 0)
        state.totalInlinedBytes += extraBytes;
    return extraConsts.length > 0 ? `${extraConsts.join("\n")}\n${combined}` : combined;
}

function attachScoredHelpersToHit(meta, hitIdx, scoredHelpers, state) {
    const { h, node, s, lines, spanLen, effStart, effEnd, maxContiguous, maxCrux, hitQTerms } = meta;
    const { full, wantsCallSites, shownPointers, constsByPath, qTerms, qStems } = state;
    const { maxHelpers, maxHelperBytesForHit, singleHelperBonus } = computeAttachHelperLimits(
        scoredHelpers, node, hitIdx, spanLen, state.editEnvelope, Boolean(lines && lines.length > 200),
    );
    let hitHelperBytes = 0;
    const helperBlocks = [];
    const nestedRanges = [];
    const attachedSameFileSpans = [];
    let hIdx = 0;
    for (let sIdx = 0; sIdx < scoredHelpers.length && canAttachAnotherHelper(hIdx, maxHelpers, state.editEnvelope, scoredHelpers[sIdx]); sIdx++) {
        const hCand = scoredHelpers[sIdx];
        if (hCand.hScore < 3.5 || shownPointers.has(hCand.ptr) || isSpanFullyInlined(hCand.node.path, hCand.cs.start, hCand.cs.end, state.inlinedLinesByPath))
            continue;
        if (wantsCallSites && (h.callSites?.length ?? 0) >= 8 && hCand.hop > 1 && hIdx >= 2)
            continue;
        const rendered = renderSingleHelperBlock(hCand, hIdx, s.start, hitQTerms, maxHelperBytesForHit, singleHelperBonus, hitHelperBytes, state);
        if (!rendered)
            continue;
        helperBlocks.push(rendered.block);
        recordInlinedCode(hCand.node.path, rendered.block, state.inlinedLinesByPath);
        shownPointers.add(hCand.ptr);
        (h.helperPointers ??= []).push(hCand.ptr);
        state.totalInlinedBytes += rendered.bLen;
        hitHelperBytes += rendered.bLen;
        hIdx++;
        if (hCand.isSameFile) {
            attachedSameFileSpans.push({ start: hCand.cs.start, end: hCand.cs.end });
            if (node.id !== hCand.node.id && hCand.cs.start >= effStart && hCand.cs.end <= effEnd)
                nestedRanges.push({ start: hCand.cs.start, end: hCand.cs.end });
        }
    }
    meta.attachedSameFileSpans = attachedSameFileSpans;
    let baseCode = h.code;
    if (nestedRanges.length > 0 && !full) {
        const dedupedParent = synthesizeCrux(lines, s.path, effStart, effEnd, hitQTerms, qStems, maxContiguous, nestedRanges, maxCrux, state.qExactCode, state.qLiterals);
        if (dedupedParent)
            baseCode = prependMatchingFileConstants(dedupedParent, lines, s.path, effStart, effEnd, constsByPath, qTerms, qStems, state.inlinedLinesByPath, state);
    }
    if (helperBlocks.length > 0)
        h.code = combineCodeWithHelperBlocks(baseCode, helperBlocks, attachedSameFileSpans, lines, s.path, constsByPath, state.inlinedLinesByPath, state);
}

function scoreEnvelopeTypeCandidate(tn, ts, baseFileLower, qTerms, qStems) {
    const typeNameLower = (tn.name ?? "").toLowerCase();
    let tScore = qTerms.has(typeNameLower) ? 10 : 0;
    for (const tk of tokenize(tn.name ?? "")) {
        if (qTerms.has(tk))
            tScore += 4;
        else if (stemToken(tk).length >= 4 && qStems.has(stemToken(tk)))
            tScore += 3;
    }
    if (tScore === 0 && typeNameLower === baseFileLower && ts.end - ts.start + 1 <= 20)
        return 2;
    return tScore;
}

function findBestEnvelopeTypeMatch(fileNodes, node, sPath, shownPointers, qTerms, qStems) {
    let bestType = null;
    let bestTypeScore = 0;
    const baseFileLower = sPath.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "").toLowerCase() ?? "";
    for (const tn of fileNodes) {
        if ((tn.kind !== "type" && tn.kind !== "interface") || tn.id === node.id)
            continue;
        const tPtr = `${tn.path}:${tn.span}`;
        const ts = shownPointers.has(tPtr) ? null : parseSpan(tPtr);
        if (!ts || ts.end - ts.start + 1 > 32)
            continue;
        const tScore = scoreEnvelopeTypeCandidate(tn, ts, baseFileLower, qTerms, qStems);
        if (tScore > bestTypeScore) {
            bestTypeScore = tScore;
            bestType = { tn, tPtr, ts };
        }
    }
    return bestTypeScore >= 2 ? bestType : null;
}

function prependEditEnvelopeBestType(h, hitIdx, node, s, lines, fileNodes, state, hasLogicSibling = false) {
    if (hitIdx > 1 || node.kind === "struct" || node.kind === "type" || node.kind === "interface")
        return;
    const bestType = findBestEnvelopeTypeMatch(fileNodes, node, s.path, state.shownPointers, state.qTerms, state.qStems);
    if (!bestType)
        return;
    const { tn, tPtr, ts } = bestType;
    if (lines && lines.length > 200 && hasLogicSibling && (ts.end - ts.start + 1) <= 2)
        return;
    const tSlice = sliceSpan(lines, s.path, ts.start, ts.end, 30);
    if (!tSlice || hasInlinedLine(h.code, ts.start))
        return;
    const tBlock = `// exported type: ${tn.name} (${tPtr})\n${tSlice}`;
    const tbLen = Buffer.byteLength(tBlock, "utf8");
    const limit = state.full ? state.maxTotalBytes + 350 : state.maxTotalBytes;
    if (state.totalInlinedBytes + tbLen <= limit) {
        state.shownPointers.add(tPtr);
        h.code = `${tBlock}\n\n${h.code}`;
        state.totalInlinedBytes += tbLen;
    }
}

function findModuleReturnLineIdx(lines, tailStart) {
    let retLineIdx = -1;
    for (let idx = lines.length - 1; idx >= tailStart - 1; idx--) {
        const rawLine = lines[idx] ?? "";
        const t = rawLine.trim();
        if (t === "return {" || (!/^\s/.test(rawLine) && /^(?:return\b|module\.exports\b|export\s+(?:default\b|\{))/.test(t))) {
            retLineIdx = idx + 1;
            if (t === "return {" || t.endsWith("{"))
                break;
        }
    }
    return retLineIdx;
}

function resolveModuleReturnEnvStart(lines, fileNodes, retLineIdx) {
    let envStart = retLineIdx > 0 ? retLineIdx : Math.max(1, lines.length - 18);
    const sortedEndFns = [...fileNodes]
        .map((fn) => (!isFileLikeNode(fn) ? parseSpan(`${fn.path}:${fn.span}`) : null))
        .filter(Boolean)
        .sort((a, b) => b.end - a.end);
    const lastFn = sortedEndFns[0];
    if (lastFn && lastFn.end >= lines.length - 4 && lastFn.end - lastFn.start + 1 <= 36 && lastFn.start < envStart)
        return lastFn.start;
    if (retLineIdx > 0 && /^return\s+[A-Za-z_]\w*$/.test((lines[retLineIdx - 1] ?? "").trim())) {
        for (let p = retLineIdx - 2; p >= Math.max(0, retLineIdx - 26); p--) {
            const pt = (lines[p] ?? "").trim();
            if (/^(?:self|M|[A-Za-z_]\w*)\.[A-Za-z_]\w*\s*=/.test(pt) || pt === "return self")
                envStart = p + 1;
        }
    }
    return envStart;
}

function appendEditEnvelopeModuleReturn(h, hitIdx, s, lines, fileNodes, state) {
    const tailStart = Math.max(1, lines.length - 20);
    if (hitIdx > 2 || hasInlinedLine(h.code, lines.length))
        return;
    const retLineIdx = findModuleReturnLineIdx(lines, tailStart);
    const isCjsFactoryWrapper = retLineIdx <= 0 &&
        lines.slice(0, 30).some((l) => /^module\.exports\s*=\s*function\b/.test(l.trim())) &&
        lines.slice(-4).some((l) => l.trim() === "};");
    if (retLineIdx <= 0 && !isCjsFactoryWrapper)
        return;
    const envStart = resolveModuleReturnEnvStart(lines, fileNodes, retLineIdx);
    const tailSlice = sliceSpan(lines, s.path, envStart, lines.length, isCjsFactoryWrapper ? 45 : 28);
    if (!tailSlice || hasInlinedLine(h.code, envStart))
        return;
    const tailBlock = `// module return (${s.path}:L${envStart}-L${lines.length}):\n${tailSlice}`;
    const tbLen = Buffer.byteLength(tailBlock, "utf8");
    const bonus = isCjsFactoryWrapper ? 1100 : (envStart < retLineIdx ? 680 : 350);
    if (state.totalInlinedBytes + tbLen <= state.maxTotalBytes + bonus) {
        h.code = `${h.code}\n\n${tailBlock}`;
        state.totalInlinedBytes += tbLen;
    }
}

function collectOtherSymbolsInFile(fileNodes, excludeId, excludePointer, shownPointers, qTerms, qStems, qualifyDupOwners, maxItems, coveredRanges = []) {
    const otherSyms = [];
    const seenOtherNames = new Map();
    const candidates = fileNodes
        .filter((fn) => {
            if (!fn.span || (excludeId ? fn.id === excludeId : `${fn.path}:${fn.span}` === excludePointer) || shownPointers.has(`${fn.path}:${fn.span}`))
                return false;
            if (coveredRanges.length > 0) {
                const sp = parseSpan(`${fn.path}:${fn.span}`);
                if (sp && coveredRanges.some((r) => sp.start >= r.start && sp.end <= r.end))
                    return false;
            }
            return true;
        })
        .sort((a, b) => {
            const aFn = a.kind === "function" || a.kind === "method" ? 1 : 0;
            const bFn = b.kind === "function" || b.kind === "method" ? 1 : 0;
            if (aFn !== bFn)
                return bFn - aFn;
            const aMatch = tokenize(a.name ?? "").some((t) => qTerms.has(t) || qStems.has(stemToken(t))) ? 1 : 0;
            const bMatch = tokenize(b.name ?? "").some((t) => qTerms.has(t) || qStems.has(stemToken(t))) ? 1 : 0;
            if (aMatch !== bMatch)
                return bMatch - aMatch;
            return Number(Boolean(b.exported)) - Number(Boolean(a.exported));
        });
    for (const fn of candidates) {
        const dispName = qualifyDupOwners && fn.owner && fileNodes.filter((x) => x.name === fn.name).length > 1
            ? `${fn.owner}.${fn.name}`
            : fn.name;
        const cnt = seenOtherNames.get(dispName) ?? 0;
        if (cnt >= 1)
            continue;
        seenOtherNames.set(dispName, cnt + 1);
        otherSyms.push(`${dispName}(${fn.span})`);
        if (otherSyms.length >= maxItems)
            break;
    }
    return otherSyms;
}

const MAX_CACHED_SOURCE_FILES = 256;
const askSourceLinesCache = new Map();
registerGraphCacheClearer(() => {
    askSourceLinesCache.clear();
});

function createStatVerifiedFileReader(root) {
    const perCall = new Map();
    const absRoot = root !== undefined ? resolve(root) : null;
    const realRoot = absRoot ? (tryRealpath(absRoot) ?? absRoot) : null;
    let baseReader = null;
    return (relPath) => {
        if (!absRoot || !realRoot || typeof relPath !== "string" || !relPath)
            return null;
        if (perCall.has(relPath))
            return perCall.get(relPath);
        const safe = resolveSafeRepoFile(absRoot, realRoot, relPath);
        if (!safe) {
            perCall.set(relPath, null);
            return null;
        }
        const cached = askSourceLinesCache.get(safe.realFile);
        if (cached && cached.mtimeMs === safe.stat.mtimeMs && cached.size === safe.stat.size) {
            perCall.set(relPath, cached.lines);
            return cached.lines;
        }
        baseReader ??= fileReader(root);
        const lines = baseReader(relPath);
        if (lines) {
            if (askSourceLinesCache.size >= MAX_CACHED_SOURCE_FILES) {
                const oldest = askSourceLinesCache.keys().next().value;
                if (oldest !== undefined)
                    askSourceLinesCache.delete(oldest);
            }
            askSourceLinesCache.set(safe.realFile, { mtimeMs: safe.stat.mtimeMs, size: safe.stat.size, lines });
        }
        perCall.set(relPath, lines);
        return lines;
    };
}

function createInlineSourceState(root, graph, full, query, opts) {
    const srcIdx = getOrBuildInlineSourceIndex(graph, opts.extraNodes);
    const qTerms = new Set(tokenize(query));
    const qStems = new Set([...qTerms].map(stemToken).filter((s) => s.length >= 4));
    const qExactCode = opts.qExactCode instanceof Set ? opts.qExactCode : new Set(tokenizeExact(query));
    const qLiterals = opts.qLiterals instanceof Set ? opts.qLiterals : new Set(extractLiterals(query));
    const shownPointers = opts.seenPointers ?? new Set();
    const inlinedLinesByPath = opts.seenPointers
        ? (opts.seenPointers._inlinedLinesByPath ??= new Map())
        : new Map();
    const wantsCallSites = Boolean(opts.wantsCallSites) ||
        /\b(callers?|called|calls|invokes?|invoked|who\s+uses|used\s+by|blast\s+radius|refactor|references?|where\s+is\b.*\bused)\b/i.test(query);
    return {
        srcIdx, readLines: createStatVerifiedFileReader(root), shownPointers, inlinedLinesByPath,
        constsByPath: new Map(), qTerms, qStems, qExactCode, qLiterals, full, opts,
        isMultiQuery: Boolean(opts.maxHitsToInline && opts.maxHitsToInline <= 2),
        editEnvelope: Boolean(opts.editEnvelope),
        geminiProfile: Boolean(opts.geminiProfile),
        wantsCallSites,
        maxHitsToInline: opts.maxHitsToInline ?? SOURCE_TOP_HITS,
        maxTotalBytes: opts.maxSourceBytes ?? (full ? 5200 : 3800),
        primaryMeta: new Map(), deferredFourthHits: [],
        totalInlinedBytes: 0, inlinedHitCount: 0,
    };
}

function attachHelpersAndEnvelopeForPrimaryHit(meta, i, hits, state) {
    const { srcIdx, readLines, shownPointers, qTerms, qStems, wantsCallSites, editEnvelope, maxTotalBytes, full, inlinedLinesByPath } = state;
    const { h, node, s, lines } = meta;
    if (!node || isFileLikeNode(node) || !lines || !h.code)
        return;
    const isTinyTypeHit = (node.kind === "struct" || node.kind === "type" || node.kind === "interface") && meta.spanLen <= 12;
    const directNonTestCallers = (state.geminiProfile && !state.opts.subQueryIndex && i === 0 && !editEnvelope && meta.spanLen <= 50)
        ? (srcIdx.inCallsById.get(node.id) ?? []).filter((cid) => !isTestPath(srcIdx.byId.get(cid)?.path ?? ""))
        : [];
    const isSmallLeafCallerTopHit = directNonTestCallers.length >= 1 && directNonTestCallers.length <= 3;
    if (state.totalInlinedBytes < maxTotalBytes + (isTinyTypeHit ? 1400 : 0)) {
        const sameFileCands = collectSameFileCandidatesForHit(meta, i, srcIdx, shownPointers, qTerms, qStems, wantsCallSites, isSmallLeafCallerTopHit);
        if (sameFileCands.size > 0) {
            const scoredHelpers = scoreHelperCandidatesForHit(sameFileCands, meta, readLines, qTerms, qStems, wantsCallSites);
            attachScoredHelpersToHit(meta, i, scoredHelpers, state);
        }
    }
    if (editEnvelope && lines && h.code) {
        const fileNodes = srcIdx.nodesByPath.get(s.path) ?? [];
        const hasLogicSibling = Boolean(meta.attachedSameFileSpans?.some((sp) => sp.end - sp.start + 1 >= 6));
        prependEditEnvelopeBestType(h, i, node, s, lines, fileNodes, state, hasLogicSibling);
        appendEditEnvelopeModuleReturn(h, i, s, lines, fileNodes, state);
        const coveredRanges = [{ start: meta.effStart, end: meta.effEnd }, ...(meta.attachedSameFileSpans ?? [])];
        const otherSyms = collectOtherSymbolsInFile(fileNodes, node.id, null, shownPointers, qTerms, qStems, true, 10, coveredRanges);
        if (otherSyms.length > 0 && !h.code.includes(`// other symbols in ${s.path}:`)) {
            const footer = `\n// other symbols in ${s.path}: ${otherSyms.join(", ")}`;
            const fBytes = Buffer.byteLength(footer, "utf8");
            if (full || state.totalInlinedBytes + fBytes <= maxTotalBytes) {
                h.code += footer;
                state.totalInlinedBytes += fBytes;
            }
        }
    }
    recordInlinedCode(s.path, h.code, inlinedLinesByPath);
    dedupeSubsequentInlinedHits(hits, h, inlinedLinesByPath, state);
}

function populateEditEnvelopeFallbackOtherSymbols(hits, srcIdx, shownPointers, qTerms, qStems) {
    for (const h of hits.slice(0, 4)) {
        if (h.code || h.otherSymbols)
            continue;
        const s = parseSpan(h.pointer);
        const filePath = s?.path ?? (h.pointer || "").split(":")[0];
        if (!filePath)
            continue;
        const fileNodes = srcIdx.nodesByPath.get(filePath) ?? [];
        const otherSyms = collectOtherSymbolsInFile(fileNodes, null, h.pointer, shownPointers, qTerms, qStems, false, 8);
        if (otherSyms.length > 0)
            h.otherSymbols = otherSyms.join(", ");
    }
}

function commitDeferredFourthInlinedHits(state) {
    const { deferredFourthHits, inlinedLinesByPath, shownPointers, maxTotalBytes } = state;
    for (const { h, code } of deferredFourthHits) {
        const sp = parseSpan(h.pointer);
        if (sp && isSpanFullyInlined(sp.path, sp.start, sp.end, inlinedLinesByPath))
            continue;
        const cBytes = Buffer.byteLength(code, "utf8");
        if (state.totalInlinedBytes + cBytes <= maxTotalBytes) {
            h.code = code;
            if (sp)
                recordInlinedCode(sp.path, code, inlinedLinesByPath);
            shownPointers.add(h.pointer);
            state.totalInlinedBytes += cBytes;
        }
    }
}

/**
 * Inline source excerpts, direct call sites, helpers, and edit-envelope context onto top hits.
 */
export function inlineSource(root, hits, graph, full, query = "", opts = {}) {
    const state = createInlineSourceState(root, graph, full, query, opts);
    for (let i = 0; i < hits.length; i++)
        inlinePrimaryHitSpan(hits[i], i, hits, state);
    for (const [i, meta] of state.primaryMeta) {
        if (i > 2)
            break;
        attachHelpersAndEnvelopeForPrimaryHit(meta, i, hits, state);
    }
    if (state.editEnvelope)
        populateEditEnvelopeFallbackOtherSymbols(hits, state.srcIdx, state.shownPointers, state.qTerms, state.qStems);
    commitDeferredFourthInlinedHits(state);
    return state.totalInlinedBytes;
}
