/**
 * Inline source index caching and file-level constant prepending (`src/ask/inline/constants.js`).
 */
import {
    MAX_CACHED_SOURCE_FILES, askSourceLinesCache, getSqliteEdgeList, graphCacheMatches, graphCacheStamp, graphEdgeCount, hasLazyUnloadedEdges,
} from "../graph-cache.js";
import { isFileLikeNode } from "../../util/fs.js";
import { isContextEdge } from "../../util/graph-types.js";
import { pushMap } from "../../util/paths.js";
import { fmtLine, hasInlinedLine } from "../../util/spans.js";
import { stemToken, tokenize } from "../tokenize.js";

export const SOURCE_TOP_HITS = 4;
export { MAX_CACHED_SOURCE_FILES, askSourceLinesCache };
const INLINE_INDEX_EDGE_RELS = new Set(["calls", "interface_dispatch", "reexports", "imports", "implements"]);
export const GENERIC_HELPER_VERB_TOKENS = new Set(["format", "get", "set", "run", "read", "write"]);
export const TINY_TYPE_OR_PROP_KINDS = new Set(["type", "interface", "property", "field", "enum_member"]);
export const HEADER_RE = /^\s*(?:async\s+)?(?:function\b|local\s+function\b|def\s+|fn\s+|if\b|else\b|elif\b|for\b|while\b|switch\b|match\b|try\b|catch\b|public\b|private\b|export\b)/;
export const GUARD_CONST_RE = /(?:LIMIT|MAX|MIN|PASS|PASSES|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD)/;
export const HEAVY_OMISSION_RE = /… \(\+(?:[2-9]\d|\d{3,}) more lines|… \(excerpt of \d+L/;
export const ANY_TRUNCATION_RE = /… \(\+\d+ more lines|… \(excerpt|… \(\d+ lines omitted\)|… \(continued at /;
export const ESC_RE = /[.*+?^${}()|[\]\\]/g;

export const isTypeKind = (k) => k === "type" || k === "interface" || k === "struct";
const edgeMatchesInline = (e, byId) => isContextEdge(e) && (
    INLINE_INDEX_EDGE_RELS.has(e.relation) || (e.relation === "references" && byId.get(e.target)?.kind === "field")
);
export const getInEdgesOf = (id, inCallEdgesById, inCallsById) => inCallEdgesById?.get(id) ?? (inCallsById.get(id) ?? []).map((source) => ({ source, sites: undefined }));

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

const createLayeredMapView = (baseMap, extraMap) =>
    !extraMap?.size ? baseMap : {
        get: (k) => baseMap.get(k) ?? extraMap.get(k),
        has: (k) => baseMap.has(k) || extraMap.has(k),
    };

export function getOrBuildInlineSourceIndex(graph, extraNodes = null) {
    if (!graph) {
        return {
            cruxByPointer: new Map(), fileSpanByPath: new Map(), nodeByPointer: new Map(), byId: new Map(),
            outCallsById: new Map(), inCallsById: new Map(), inCallEdgesById: new Map(), nodesByPath: new Map(),
        };
    }
    const edgeLen = graphEdgeCount(graph);
    const cached = graph._inlineSourceIndex;
    let baseIdx = graphCacheMatches(cached, graph, edgeLen) ? cached : null;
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
            value: { ...graphCacheStamp(graph, edgeLen), ...baseIdx }, enumerable: false, configurable: true, writable: true,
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
        const isPy = /\.pyi?$/i.test(path);
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const m = /^\s*(?:export\s+)?(?:local|const|let|var|pub(?:\([^)]*\))?\s+const|static)\s+([A-Z][A-Z0-9_]{2,})\b.*=/.exec(line)
                || (isPy ? /^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=\s*\S/.exec(line) : null);
            if (m) list.push({ name: m[1], lineNo: i + 1, text: line, re: new RegExp(`\\b${m[1]}\\b`) });
        }
    }
    constsByPath.set(path, list);
    return list;
}

export function prependFileConstants(targetCode, lines, path, constsByPath, inlinedLinesByPath, state, matchFn, chargeBudget = false) {
    const seenPathLines = inlinedLinesByPath?.get(path);
    const out = [];
    let bytes = 0;
    for (const c of getFileConstantsList(path, lines, constsByPath)) {
        if (out.length >= 4) break;
        if (seenPathLines?.has(c.lineNo) || hasInlinedLine(targetCode, c.lineNo)) continue;
        if (!matchFn(c, c.re)) continue;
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

export function prependMatchingFileConstants(code, lines, path, effStart, effEnd, constsByPath, qTerms, qStems, inlinedLinesByPath, state) {
    const spanSlice = lines.slice(Math.max(0, effStart - 1), Math.min(lines.length, effEnd)).join("\n");
    return prependFileConstants(code, lines, path, constsByPath, inlinedLinesByPath, state, (c, re) =>
        re.test(code) || (re.test(spanSlice) && (/(?:LIMIT|MAX|MIN|PASS|GUARD|BOUND|SIZE|TIMEOUT|RETRY|COUNT|CAP|THRESHOLD|SYMBOL)/.test(c.name) || tokenize(c.name).some((t) => qTerms.has(t) || qStems.has(stemToken(t))))),
    );
}
