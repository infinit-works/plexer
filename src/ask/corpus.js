/** Corpus loading, lazy SQLite edge caching, and BM25F scoring primitives for `src/ask/*`. */
import { loadGraphCached } from "../context/graph-store.js";
import { openSqliteStore, queryIncomingEdgesFromSqlite, queryOutgoingEdgesFromSqlite } from "../storage/sqlite-store.js";
import { isFileLikeNode } from "../util/fs.js";
import { isDependencyPath, isGeneratedPath, isTestPath, pathUnderPrefix, pushMap } from "../util/paths.js";
import { fileReader, isSensitiveOrDotPath, spanRange } from "../util/spans.js";
import { setHiddenProps } from "./ask-cache.js";
import * as indexFile from "./index-file.js";

const { bagLen, counts, loadAskIndexCached, stemCounts, stemToken, tokenize, tokenizeExact } = indexFile;
export { isDependencyPath, isGeneratedPath, isTestPath };

export const RAW_FILE_NAME_RE = /\b[a-z0-9_.-]+\.(?:bb|c|cc|cjs|clj|cljc|cljs|cpp|cs|cts|cxx|dart|ex|exs|go|h|hh|hpp|java|js|jsx|kt|kts|lua|luau|mjs|ml|mli|mts|nix|php|py|pyi|r|rb|rs|sc|scala|sol|swift|ts|tsx|vue|zig|svelte|astro|md)\b/g;
export const BM25F_K1 = 2.2;
export const BM25F_EXACT_IDENT_B = 0.35;
export const BM25F_EXACT_IDENT_W = 2.0;
const LITERAL_FAST_HINT_RE = /['"`{/:_-]/;
export const DOC_RANK_FACTOR = 0.78;
export const TEST_RANK_PENALTY = 0.35;
export const GENERATED_RANK_PENALTY = 0.25;
export const DEPENDENCY_RANK_FACTOR = 0.88;
export const PROSE_STOPWORDS = new Set(
    "the a an of to in is are how does do what where which that this it for on and or with we get set use used using when why can from via into between based by as at be".split(" "),
);
const DOC_FIELDS = ["name", "path", "sig", "summary", "body"];
const AVG_LEN_SPEC = [
    ["name", 1, false], ["path", 1, false], ["sig", 4, true],
    ["summary", 6, true], ["literals", 3, true], ["body", 1, false], ["exact_ident", 8, false],
];
const altPlural = (t) => (t.endsWith("s") ? t.slice(0, -1) : `${t}s`);

function memoizePathFlag(pred) {
    const cache = new Map();
    return (p) => {
        let v = cache.get(p);
        if (v === undefined) {
            if (cache.size >= 8192) cache.clear();
            cache.set(p, (v = pred(p)));
        }
        return v;
    };
}
export const cachedTestPath = memoizePathFlag(isTestPath);
export const cachedGenPath = memoizePathFlag(isGeneratedPath);

const bm25fField = (tf, len, avg, a, b, w) =>
    tf > 0 ? w * (tf / Math.max(0.85, a + b * ((len ?? 0) / Math.max(1, avg ?? 1)))) : 0;

export function computeBm25fTermScore(nTf, pTf, sTf, sumTf, lTf, bTf, fl, effBodyLen, avg, idfVal) {
    const ptf =
        bm25fField(nTf, fl.name, avg.name, 0.6, 0.4, 5.5) +
        bm25fField(pTf, fl.path, avg.path, 0.5, 0.5, 2.8) +
        bm25fField(sTf, fl.sig, avg.sig, 0.5, 0.5, 2.0) +
        bm25fField(sumTf, fl.summary, avg.summary, 0.4, 0.6, 1.1) +
        bm25fField(lTf, fl.literals, avg.literals, 0.5, 0.5, 4.2) +
        bm25fField(bTf, effBodyLen, avg.body, 0.25, 0.75, 0.9);
    return ptf > 0 ? idfVal * ((ptf * (BM25F_K1 + 1)) / (ptf + BM25F_K1)) : 0;
}

export function loadCorpus(outDir, root = null) {
    const graph = loadGraphCached(outDir);
    let cachedIdx, loaded = false;
    return {
        root, outDir, graph,
        get askIndex() {
            if (!loaded) {
                cachedIdx = loadAskIndexCached(outDir);
                loaded = true;
            }
            return cachedIdx;
        },
    };
}

export const hasLazyUnloadedEdges = (graph) =>
    Boolean(graph?._sqliteOutDir && typeof Object.getOwnPropertyDescriptor(graph, "edges")?.get === "function");

export const graphEdgeCount = (graph) =>
    !graph ? 0 : hasLazyUnloadedEdges(graph) ? (graph._sqliteEdgeCount ?? graph.meta?.edgeCount ?? 0) : (graph.edges?.length ?? 0);

export function getSqliteEdgeList(graph, nodeId, outgoing) {
    if (!graph?._sqliteOutDir) return [];
    let cache = graph._sqliteEdgeQueryCache;
    const edgeLen = graphEdgeCount(graph);
    if (!cache || cache.edgeLen !== edgeLen) {
        cache = { edgeLen, inMap: new Map(), outMap: new Map() };
        setHiddenProps(graph, { _sqliteEdgeQueryCache: cache });
    }
    const targetMap = outgoing ? cache.outMap : cache.inMap;
    const hit = targetMap.get(nodeId);
    if (hit !== undefined) return hit;
    const store = openSqliteStore(graph._sqliteOutDir, { create: false, readOnly: true });
    if (!store) return [];
    const list = outgoing ? queryOutgoingEdgesFromSqlite(store, [nodeId]) : queryIncomingEdgesFromSqlite(store, [nodeId]);
    if (targetMap.size >= 1024) targetMap.delete(targetMap.keys().next().value);
    targetMap.set(nodeId, list);
    return list;
}

export const fastTermCount = (doc, docStems, t, alt, stem) =>
    doc.get(t) || (doc.get(alt) ?? 0) * 0.9 || (stem && docStems ? (docStems.get(stem) ?? 0) * 0.85 : 0);

const idfFromDf = (df, n) => new Map([...df].map(([t, d]) => [t, Math.log(1 + n / (1 + d))]));

export function hasTerm(f, t, fStems, qStemOf, preAlt = undefined) {
    if (f.size && (f.has(t) || f.has(preAlt ?? altPlural(t)))) return true;
    if (fStems?.size) {
        const stem = qStemOf?.get(t) ?? stemToken(t);
        if (stem.length >= 4 && fStems.has(stem)) return true;
    }
    return false;
}

export const strongShare = (q, node, doc, idf, dfltIdf, qStemOf) =>
    isFileLikeNode(node) ? 0 : matchedIdfShare(q, [doc.name], idf, dfltIdf, [doc.nameStems], qStemOf);

export function matchedIdfShare(q, fields, idf, dfltIdf, fieldStems, qStemOf) {
    let matched = 0, total = 0;
    for (const t of q.keys()) {
        const w = idf.get(t) ?? dfltIdf, alt = altPlural(t);
        total += w;
        if (fields.some((f, i) => hasTerm(f, t, fieldStems?.[i], qStemOf, alt))) matched += w;
    }
    return total > 0 ? matched / total : 0;
}

export function normalizedQueryWeights(q, idf, dfltIdf) {
    let total = 0;
    for (const t of q.keys()) total += idf.get(t) ?? dfltIdf;
    return total > 0 ? new Map([...q.keys()].map((term) => [term, (idf.get(term) ?? dfltIdf) / total])) : new Map();
}

export function getBareSymbolNameLower(name) {
    const sep = Math.max(name.lastIndexOf("#"), name.lastIndexOf("."), name.lastIndexOf(":"));
    return (sep >= 0 ? name.slice(sep + 1) : name).toLowerCase();
}

function isProseHeavyBody(n, body, bodyLen, spanLines) {
    if (bodyLen <= 0) return false;
    if (isFileLikeNode(n)) return body.size >= 400 && body.size / bodyLen >= 0.42;
    if (body.size < 60) return false;
    const sumLines = n.summary ? Math.min(4, n.summary.split("\n").length) : 0;
    return body.size / Math.max(8, spanLines + sumLines) >= 3.5 && body.size / bodyLen >= 0.46;
}

const tokCounts = (s) => (s ? counts(tokenize(s)) : new Map());

export function buildSymbolDocRecord(n, hydratedById, rawDocById) {
    const p = n.path ?? "", baseNameLower = p.slice(p.lastIndexOf("/") + 1).toLowerCase();
    const extDot = baseNameLower.lastIndexOf("."), ownerLower = n.owner ? n.owner.toLowerCase() : "";
    const sr = n.span ? spanRange(n.span) : null;
    const spanLines = sr && sr.end >= sr.start && sr.start > 0 ? sr.end - sr.start + 1 : 1;
    const sigText = n.signature ?? "", sumText = n.summary ?? "", bodyExt = n.body_text ?? "";
    const sig = tokCounts(sigText), summary = tokCounts(sumText);
    const rawExt = `${n.name ?? ""} ${sigText} ${sumText}${bodyExt ? ` ${bodyExt}` : ""}`;
    const literals = LITERAL_FAST_HINT_RE.test(rawExt) ? counts(indexFile.extractLiterals(rawExt)) : new Map();
    const exactIdent = counts(tokenizeExact(`${n.name ?? ""} ${sigText}${bodyExt ? ` ${bodyExt}` : ""}`));
    const hd = hydratedById?.get(n.id), d = hd ? null : rawDocById?.get(n.id);
    const name = hd ? hd.name : d ? new Map(d.name) : tokCounts(n.name);
    const path = hd ? hd.path : d ? new Map(d.path) : tokCounts(n.path);
    const body = hd ? hd.body : d ? new Map(d.body) : tokCounts(n.kind === "doc" || bodyExt ? bodyExt : `${sigText} ${sumText}`);
    const bodyLen = hd ? hd.bodyLen : bagLen(body);
    return {
        n, name, path, sig, summary, literals, body, exactIdent, bodyLen, spanLines, baseNameLower, ownerLower,
        nameExact: isFileLikeNode(n) ? null : new Set(tokenizeExact(n.name ?? "")),
        nameStems: hd ? hd.nameStems : stemCounts(name),
        pathStems: hd ? hd.pathStems : stemCounts(path),
        sigStems: sig.size ? stemCounts(sig) : new Map(),
        summaryStems: summary.size ? stemCounts(summary) : new Map(),
        bodyStems: hd ? hd.bodyStems : stemCounts(body),
        fieldLens: { name: bagLen(name), path: bagLen(path), sig: bagLen(sig), summary: bagLen(summary), literals: bagLen(literals), body: bodyLen, exact_ident: bagLen(exactIdent) },
        proseHeavy: !hd && n.kind === "doc" ? false : isProseHeavyBody(n, body, bodyLen, spanLines),
        fileStemLower: extDot >= 0 ? baseNameLower.slice(0, extDot) : baseNameLower,
        singleWordMethod: Boolean(ownerLower && !n.name.includes("_") && !/[A-Z]/.test(n.name.slice(1))),
    };
}

export function prepareLexicalSymbolDocs(corpus, graph, inPrefix, mdDocs = []) {
    let hydratedById = null, rawDocById = null;
    if (corpus.askIndex && graph && corpus.askIndex.docs.length === graph.nodes.length) {
        const hydrated = corpus.askIndex._hydrated;
        if (hydrated) {
            if (graph._askIndexIdCheck !== corpus.askIndex) {
                setHiddenProps(graph, { _askIndexIdCheckOk: graph.nodes.every((n) => hydrated.byId.has(n.id)), _askIndexIdCheck: corpus.askIndex });
            }
            if (graph._askIndexIdCheckOk) hydratedById = hydrated.byId;
        } else {
            const map = new Map(corpus.askIndex.docs.map((d) => [d.id, d]));
            if (graph.nodes.every((n) => map.has(n.id))) rawDocById = map;
        }
    }
    const askIndex = hydratedById || rawDocById ? corpus.askIndex : null;
    const filterPrefix = (arr) => (inPrefix ? arr.filter((n) => pathUnderPrefix(n.path, inPrefix)) : arr);
    const graphNodes = filterPrefix(graph?.nodes ?? []), filteredMdDocs = filterPrefix(mdDocs);
    const firstId = graphNodes[0]?.id ?? null;
    const cacheHit = !inPrefix && graph && graph._symbolDocsAskIndex === askIndex && graph._symbolDocsNodeLen === graphNodes.length && graph._symbolDocsFirstId === firstId;
    const baseDocs = cacheHit ? graph._symbolDocs : graphNodes.map((n) => buildSymbolDocRecord(n, hydratedById, rawDocById));
    if (!cacheHit && !inPrefix && graph) {
        setHiddenProps(graph, { _symbolDocs: baseDocs, _symbolDocsAskIndex: askIndex, _symbolDocsNodeLen: graphNodes.length, _symbolDocsFirstId: firstId });
    }
    return { hydratedById, askIndex, symbolDocs: filteredMdDocs.length ? [...baseDocs, ...filteredMdDocs.map((n) => buildSymbolDocRecord(n, null, null))] : baseDocs };
}

export function hydrateFallbackLiteralsForQuery(symbolDocs, root, qLiterals) {
    if (!root || !Array.isArray(qLiterals) || !qLiterals.length || !symbolDocs.length) return;
    const byPath = new Map();
    for (const d of symbolDocs) {
        const rel = d.n?.path;
        if (rel && !d._literalsHydrated && !d.n.body_text && d.n.kind !== "doc" && !isGeneratedPath(rel) && !isSensitiveOrDotPath(rel)) pushMap(byPath, rel, d);
    }
    if (!byPath.size || byPath.size > 2500) return;
    const readLines = fileReader(root), cache = (symbolDocs._linesByPath ??= new Map());
    for (const [rel, docs] of byPath) {
        let entry = cache.get(rel);
        if (entry === undefined) {
            const lines = readLines(rel), fullText = lines?.length ? lines.join("\n") : "";
            entry = fullText && LITERAL_FAST_HINT_RE.test(fullText) ? { lines, fullLower: fullText.toLowerCase() } : null;
            if (!entry && fullText) for (const d of docs) d._literalsHydrated = true;
            if (cache.size < 2500) cache.set(rel, entry);
        }
        if (!entry || !qLiterals.some((lit) => entry.fullLower.includes(lit))) continue;
        let fullText = null;
        for (const d of docs) {
            const sr = !isFileLikeNode(d.n) && d.n.span ? spanRange(d.n.span) : null;
            const slice = sr && sr.start >= 1 ? entry.lines.slice(sr.start - 1, sr.end).join("\n") : (fullText ??= entry.lines.join("\n"));
            const lits = counts(indexFile.extractLiterals(`${d.n.name ?? ""} ${d.n.signature ?? ""} ${d.n.summary ?? ""} ${slice}`));
            if (lits.size) {
                d.literals = lits;
                d.fieldLens.literals = bagLen(lits);
            }
            d._literalsHydrated = true;
        }
    }
}

export function computeFallbackCorpusIdf(askIndex, inPrefix, q, qStemOf, mdDocRecords, symbolDocs) {
    if (askIndex && !inPrefix) {
        const dfMap = askIndex._hydrated?.dfMap ?? new Map(askIndex.df);
        const stemDfMap = askIndex._hydrated?.stemDfMap;
        const idf = new Map(), totalDocs = askIndex.docCount + mdDocRecords.length;
        for (const t of q.keys()) {
            const stem = qStemOf.get(t) ?? stemToken(t);
            const stemDf = stem.length >= 4 && stemDfMap ? Math.round((stemDfMap.get(stem) ?? 0) * 0.65) : 0;
            const baseDf = Math.max(dfMap.get(t) ?? 0, dfMap.get(altPlural(t)) ?? 0, stemDf);
            const mdDf = mdDocRecords.reduce((acc, d) => acc + (DOC_FIELDS.some((k) => hasTerm(d[k], t, d[`${k}Stems`], qStemOf)) ? 1 : 0), 0);
            const dTot = mdDocRecords.length ? (askIndex._hydrated?.dfMap ? baseDf : 0) + mdDf : baseDf;
            if (dTot > 0) idf.set(t, Math.log(1 + totalDocs / (1 + dTot)));
            else if (baseDf > 0) idf.set(t, Math.log(1 + askIndex.docCount / (1 + baseDf)));
        }
        return idf;
    }
    const df = new Map();
    for (const t of q.keys()) {
        const c = symbolDocs.reduce((acc, d) => acc + (DOC_FIELDS.some((k) => d[k].has(t)) ? 1 : 0), 0);
        if (c > 0) df.set(t, c);
    }
    return idfFromDf(df, symbolDocs.length);
}

export function getOrCacheFallbackAvgLens(graph, askIndex, inPrefix, qLiterals, mdDocRecords, baseGraphDocs, symbolDocs) {
    const canCache = !inPrefix && graph && !qLiterals.length && !mdDocRecords.length;
    if (canCache && graph._baseAvgLensAskIdx === askIndex && graph._baseAvgLensNodeLen === baseGraphDocs.length) return graph._baseAvgLens;
    const avgLens = {};
    for (const [k, floor, nonZeroOnly] of AVG_LEN_SPEC) {
        let sum = 0, cnt = 0;
        for (const { fieldLens } of symbolDocs) {
            const v = fieldLens[k];
            if (!nonZeroOnly || v > 0) {
                sum += v;
                cnt++;
            }
        }
        avgLens[k] = Math.max(floor, cnt > 0 ? sum / cnt : floor);
    }
    if (askIndex && !inPrefix && askIndex.avgBodyLen) avgLens.body = Math.max(1, askIndex.avgBodyLen);
    if (canCache) setHiddenProps(graph, { _baseAvgLens: avgLens, _baseAvgLensAskIdx: askIndex, _baseAvgLensNodeLen: baseGraphDocs.length });
    return avgLens;
}

export function countFallbackFieldIdf(symbolDocs, fieldName, terms, nDocs) {
    const outDf = new Map();
    for (const t of terms) {
        const c = symbolDocs.reduce((acc, d) => acc + (d[fieldName].has(t) ? 1 : 0), 0);
        if (c > 0) outDf.set(t, c);
    }
    return idfFromDf(outDf, nDocs);
}

export const createLayeredMapView = (baseMap, extraMap) =>
    !extraMap?.size ? baseMap : {
        get: (k) => baseMap.get(k) ?? extraMap.get(k),
        has: (k) => baseMap.has(k) || extraMap.has(k),
    };
