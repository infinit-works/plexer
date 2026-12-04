/**
 * Corpus loading, lazy SQLite edge caching, and BM25F scoring primitives for `src/ask/*`.
 */
import { loadGraphCached } from "../context/graph-store.js";
import { openSqliteStore, queryIncomingEdgesFromSqlite, queryOutgoingEdgesFromSqlite } from "../storage/sqlite-store.js";
import { isFileLikeNode } from "../util/fs.js";
import { isDependencyPath, isGeneratedPath, isTestPath, pathUnderPrefix } from "../util/paths.js";
import { fileReader, isSensitiveOrDotPath, spanRange } from "../util/span.js";
import * as indexFile from "./index-file.js";

const { bagLen, counts, loadAskIndexCached, stemCounts, stemToken, tokenize, tokenizeExact } = indexFile;

export { isDependencyPath, isGeneratedPath, isTestPath };

export const RAW_FILE_NAME_RE = /\b[a-z0-9_.-]+\.(?:bb|c|cc|cjs|clj|cljc|cljs|cpp|cs|cts|cxx|dart|ex|exs|go|h|hh|hpp|java|js|jsx|kt|kts|lua|luau|mjs|ml|mli|mts|nix|php|py|pyi|r|rb|rs|sc|scala|sol|swift|ts|tsx|vue|zig|svelte|astro|md)\b/g;

export const BM25F_K1 = 2.2;
export const BM25F_EXACT_IDENT_B = 0.35;
export const BM25F_EXACT_IDENT_W = 2.0;
export const LITERAL_FAST_HINT_RE = /['"`{/:_-]/;
export const DOC_RANK_FACTOR = 0.78;
export const TEST_RANK_PENALTY = 0.35;
export const GENERATED_RANK_PENALTY = 0.25;
export const DEPENDENCY_RANK_FACTOR = 0.88;

export const PROSE_STOPWORDS = new Set([
    "the", "a", "an", "of", "to", "in", "is", "are", "how", "does", "do", "what",
    "where", "which", "that", "this", "it", "for", "on", "and", "or", "with",
    "we", "get", "set", "use", "used", "using", "when", "why", "can",
    "from", "via", "into", "between", "based", "by", "as", "at", "be",
]);

function memoizePathFlag(predicate) {
    const cache = new Map();
    return (path) => {
        let v = cache.get(path);
        if (v === undefined) {
            v = predicate(path);
            if (cache.size >= 8192)
                cache.clear();
            cache.set(path, v);
        }
        return v;
    };
}

export const cachedTestPath = memoizePathFlag(isTestPath);
export const cachedGenPath = memoizePathFlag(isGeneratedPath);

export function computeBm25fTermScore(nTf, pTf, sTf, sumTf, lTf, bTf, fieldLens, effBodyLen, avgLens, idfVal) {
    let pseudoTf = 0;
    if (nTf > 0) {
        const norm = Math.max(0.85, 0.6 + 0.4 * ((fieldLens.name ?? 0) / Math.max(1, avgLens.name ?? 1)));
        pseudoTf += 5.5 * (nTf / norm);
    }
    if (pTf > 0) {
        const norm = Math.max(0.85, 0.5 + 0.5 * ((fieldLens.path ?? 0) / Math.max(1, avgLens.path ?? 1)));
        pseudoTf += 2.8 * (pTf / norm);
    }
    if (sTf > 0) {
        const norm = Math.max(0.85, 0.5 + 0.5 * ((fieldLens.sig ?? 0) / Math.max(1, avgLens.sig ?? 1)));
        pseudoTf += 2.0 * (sTf / norm);
    }
    if (sumTf > 0) {
        const norm = Math.max(0.85, 0.4 + 0.6 * ((fieldLens.summary ?? 0) / Math.max(1, avgLens.summary ?? 1)));
        pseudoTf += 1.1 * (sumTf / norm);
    }
    if (lTf > 0) {
        const norm = Math.max(0.85, 0.5 + 0.5 * ((fieldLens.literals ?? 0) / Math.max(1, avgLens.literals ?? 1)));
        pseudoTf += 4.2 * (lTf / norm);
    }
    if (bTf > 0) {
        const norm = Math.max(0.85, 0.25 + 0.75 * (effBodyLen / Math.max(1, avgLens.body ?? 1)));
        pseudoTf += 0.9 * (bTf / norm);
    }
    if (pseudoTf <= 0)
        return 0;
    return idfVal * ((pseudoTf * (BM25F_K1 + 1)) / (pseudoTf + BM25F_K1));
}

export function loadCorpus(outDir, root = null) {
    const graph = loadGraphCached(outDir);
    if (indexFile.queryAskPostings && indexFile.loadAskVocabCached) {
        let cachedIdx;
        let loaded = false;
        return {
            root,
            outDir,
            graph,
            get askIndex() {
                if (!loaded) {
                    cachedIdx = loadAskIndexCached(outDir);
                    loaded = true;
                }
                return cachedIdx;
            },
        };
    }
    return { root, outDir, graph, askIndex: loadAskIndexCached(outDir) };
}

export function hasLazyUnloadedEdges(graph) {
    return Boolean(graph?._sqliteOutDir && typeof Object.getOwnPropertyDescriptor(graph, "edges")?.get === "function");
}

export function graphEdgeCount(graph) {
    if (!graph)
        return 0;
    if (hasLazyUnloadedEdges(graph))
        return graph._sqliteEdgeCount ?? graph.meta?.edgeCount ?? 0;
    return graph.edges?.length ?? 0;
}

const MAX_GRAPH_EDGE_CACHE_ENTRIES = 1024;

/**
 * Bounded per-graph SQLite edge cache so repeated `ask()` calls on 25k+ graphs
 * never re-query `graph_edges` 16 times per query.
 */
export function getSqliteEdgeList(graph, nodeId, outgoing) {
    if (!graph?._sqliteOutDir)
        return [];
    let cache = graph._sqliteEdgeQueryCache;
    const edgeLen = graphEdgeCount(graph);
    if (!cache || cache.edgeLen !== edgeLen) {
        cache = { edgeLen, inMap: new Map(), outMap: new Map() };
        Object.defineProperty(graph, "_sqliteEdgeQueryCache", {
            value: cache,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    const targetMap = outgoing ? cache.outMap : cache.inMap;
    const hit = targetMap.get(nodeId);
    if (hit !== undefined)
        return hit;
    const store = openSqliteStore(graph._sqliteOutDir, { create: false, readOnly: true });
    if (!store)
        return [];
    const list = outgoing
        ? queryOutgoingEdgesFromSqlite(store, [nodeId])
        : queryIncomingEdgesFromSqlite(store, [nodeId]);
    if (targetMap.size >= MAX_GRAPH_EDGE_CACHE_ENTRIES) {
        const oldest = targetMap.keys().next().value;
        if (oldest !== undefined)
            targetMap.delete(oldest);
    }
    targetMap.set(nodeId, list);
    return list;
}

export function fastTermCount(doc, docStems, t, alt, stem) {
    const exact = doc.get(t);
    if (exact)
        return exact;
    const plural = doc.get(alt);
    if (plural)
        return plural * 0.9;
    if (stem && docStems) {
        const st = docStems.get(stem);
        if (st)
            return st * 0.85;
    }
    return 0;
}

export function termCount(doc, docStems, t, qStemOf) {
    const exact = doc.get(t);
    if (exact)
        return exact;
    const plural = t.endsWith("s") ? doc.get(t.slice(0, -1)) : doc.get(`${t}s`);
    if (plural)
        return plural * 0.9;
    if (docStems) {
        const stem = qStemOf?.get(t) ?? stemToken(t);
        if (stem.length >= 4) {
            const st = docStems.get(stem);
            if (st)
                return st * 0.85;
        }
    }
    return 0;
}

export function idfFromDf(df, n) {
    const idf = new Map();
    for (const [t, d] of df)
        idf.set(t, Math.log(1 + n / (1 + d)));
    return idf;
}

export function computeIdfFromIndex(index, queryTerms) {
    const dfMap = index._hydrated?.dfMap ?? new Map(index.df);
    const stemDfMap = index._hydrated?.stemDfMap;
    const n = index.docCount;
    const idf = new Map();
    const keys = queryTerms ?? dfMap.keys();
    for (const t of keys) {
        const alt = t.endsWith("s") ? t.slice(0, -1) : `${t}s`;
        const stem = stemToken(t);
        const stemDf = stem.length >= 4 && stemDfMap ? Math.round((stemDfMap.get(stem) ?? 0) * 0.65) : 0;
        const d = Math.max(dfMap.get(t) ?? 0, dfMap.get(alt) ?? 0, stemDf);
        if (d > 0)
            idf.set(t, Math.log(1 + n / (1 + d)));
    }
    return idf;
}

export function hasTerm(f, t, fStems, qStemOf, preAlt = undefined) {
    const fEmpty = f.size === 0;
    const sEmpty = !fStems || fStems.size === 0;
    if (fEmpty && sEmpty)
        return false;
    if (!fEmpty) {
        const alt = preAlt ?? (t.endsWith("s") ? t.slice(0, -1) : `${t}s`);
        if (f.has(t) || f.has(alt))
            return true;
    }
    if (!sEmpty) {
        const stem = qStemOf?.get(t) ?? stemToken(t);
        if (stem.length >= 4 && fStems.has(stem))
            return true;
    }
    return false;
}

export function strongShare(q, node, doc, idf, dfltIdf, qStemOf) {
    if (isFileLikeNode(node))
        return 0;
    return matchedIdfShare(q, [doc.name], idf, dfltIdf, [doc.nameStems], qStemOf);
}

export function matchedIdfShare(q, fields, idf, dfltIdf, fieldStems, qStemOf) {
    let matched = 0;
    let total = 0;
    for (const t of q.keys()) {
        const w = idf.get(t) ?? dfltIdf;
        total += w;
        const alt = t.endsWith("s") ? t.slice(0, -1) : `${t}s`;
        for (let i = 0; i < fields.length; i++) {
            if (hasTerm(fields[i], t, fieldStems?.[i], qStemOf, alt)) {
                matched += w;
                break;
            }
        }
    }
    return total > 0 ? matched / total : 0;
}

export function normalizedQueryWeights(q, idf, dfltIdf) {
    let total = 0;
    for (const t of q.keys())
        total += idf.get(t) ?? dfltIdf;
    if (total <= 0)
        return new Map();
    return new Map([...q.keys()].map((term) => [term, (idf.get(term) ?? dfltIdf) / total]));
}

export function getBareSymbolNameLower(name) {
    const sepIdx = Math.max(name.lastIndexOf("#"), name.lastIndexOf("."), name.lastIndexOf(":"));
    return (sepIdx >= 0 ? name.slice(sepIdx + 1) : name).toLowerCase();
}

function isProseHeavyBody(n, body, bodyLen, spanLines) {
    if (bodyLen <= 0)
        return false;
    if (isFileLikeNode(n))
        return body.size >= 400 && body.size / bodyLen >= 0.42;
    if (body.size < 60)
        return false;
    const summaryLines = n.summary ? Math.min(4, n.summary.split("\n").length) : 0;
    const uniqPerLine = body.size / Math.max(8, spanLines + summaryLines);
    return uniqPerLine >= 3.5 && body.size / bodyLen >= 0.46;
}

function parseDocSpanLineCount(span) {
    if (!span)
        return 1;
    const dash = span.indexOf("-");
    const a = Number(span.slice(span[0] === "L" ? 1 : 0, dash >= 0 ? dash : undefined));
    const b = dash >= 0 ? Number(span.slice(dash + (span[dash + 1] === "L" ? 2 : 1))) : a;
    return b >= a && a > 0 ? b - a + 1 : 1;
}

function resolveDocTokenFields(n, hydratedById, rawDocById, sigText, sumText, bodyTextForExt) {
    const hd = hydratedById?.get(n.id);
    if (hd) {
        return {
            name: hd.name,
            path: hd.path,
            body: hd.body,
            nameStems: hd.nameStems,
            pathStems: hd.pathStems,
            bodyStems: hd.bodyStems,
            bodyLen: hd.bodyLen,
            hydrated: true,
        };
    }
    const d = rawDocById?.get(n.id);
    const name = d ? new Map(d.name) : counts(tokenize(n.name));
    const path = d ? new Map(d.path) : counts(tokenize(n.path));
    const bodyText = n.kind === "doc" || bodyTextForExt ? bodyTextForExt : `${sigText} ${sumText}`;
    const body = d ? new Map(d.body) : counts(tokenize(bodyText));
    return {
        name,
        path,
        body,
        nameStems: stemCounts(name),
        pathStems: stemCounts(path),
        bodyStems: stemCounts(body),
        bodyLen: bagLen(body),
        hydrated: false,
    };
}

export function buildSymbolDocRecord(n, hydratedById, rawDocById) {
    const slashIdx = n.path ? n.path.lastIndexOf("/") : -1;
    const baseNameLower = (slashIdx >= 0 ? n.path.slice(slashIdx + 1) : (n.path ?? "")).toLowerCase();
    const extDotIdx = baseNameLower.lastIndexOf(".");
    const fileStemLower = extDotIdx >= 0 ? baseNameLower.slice(0, extDotIdx) : baseNameLower;
    const ownerLower = n.owner ? n.owner.toLowerCase() : "";
    const singleWordMethod = Boolean(ownerLower && !n.name.includes("_") && !/[A-Z]/.test(n.name.slice(1)));
    const spanLines = parseDocSpanLineCount(n.span);
    const sigText = n.signature ?? "";
    const sumText = n.summary ?? "";
    const sig = sigText ? counts(tokenize(sigText)) : new Map();
    const summary = sumText ? counts(tokenize(sumText)) : new Map();
    const bodyTextForExt = n.body_text ?? "";
    const rawExtText = bodyTextForExt ? `${n.name ?? ""} ${sigText} ${sumText} ${bodyTextForExt}` : `${n.name ?? ""} ${sigText} ${sumText}`;
    const literals = LITERAL_FAST_HINT_RE.test(rawExtText) ? counts(indexFile.extractLiterals(rawExtText)) : new Map();
    const nameExact = isFileLikeNode(n) ? null : new Set(tokenizeExact(n.name ?? ""));
    const exactIdent = counts(tokenizeExact(bodyTextForExt ? `${n.name ?? ""} ${sigText} ${bodyTextForExt}` : `${n.name ?? ""} ${sigText}`));
    const docFields = resolveDocTokenFields(n, hydratedById, rawDocById, sigText, sumText, bodyTextForExt);
    const proseHeavy = !docFields.hydrated && n.kind === "doc"
        ? false
        : isProseHeavyBody(n, docFields.body, docFields.bodyLen, spanLines);
    return {
        n,
        name: docFields.name,
        path: docFields.path,
        sig,
        summary,
        literals,
        body: docFields.body,
        exactIdent,
        nameExact,
        nameStems: docFields.nameStems,
        pathStems: docFields.pathStems,
        sigStems: sig.size > 0 ? stemCounts(sig) : new Map(),
        summaryStems: summary.size > 0 ? stemCounts(summary) : new Map(),
        bodyStems: docFields.bodyStems,
        fieldLens: {
            name: bagLen(docFields.name),
            path: bagLen(docFields.path),
            sig: bagLen(sig),
            summary: bagLen(summary),
            literals: bagLen(literals),
            body: docFields.bodyLen,
            exact_ident: bagLen(exactIdent),
        },
        bodyLen: docFields.bodyLen,
        spanLines,
        proseHeavy,
        baseNameLower,
        fileStemLower,
        ownerLower,
        singleWordMethod,
    };
}

function resolveAskIndexMaps(corpus, graph) {
    let hydratedById = null;
    let rawDocById = null;
    if (corpus.askIndex && graph && corpus.askIndex.docs.length === graph.nodes.length) {
        const hydrated = corpus.askIndex._hydrated;
        if (hydrated) {
            if (graph._askIndexIdCheck !== corpus.askIndex) {
                const ok = graph.nodes.every((n) => hydrated.byId.has(n.id));
                Object.defineProperty(graph, "_askIndexIdCheckOk", { value: ok, enumerable: false, configurable: true, writable: true });
                Object.defineProperty(graph, "_askIndexIdCheck", { value: corpus.askIndex, enumerable: false, configurable: true, writable: true });
            }
            if (graph._askIndexIdCheckOk)
                hydratedById = hydrated.byId;
        }
        else {
            const map = new Map(corpus.askIndex.docs.map((d) => [d.id, d]));
            if (graph.nodes.every((n) => map.has(n.id)))
                rawDocById = map;
        }
    }
    return { hydratedById, rawDocById, askIndex: hydratedById || rawDocById ? corpus.askIndex : null };
}

function getOrCacheBaseSymbolDocs(graph, graphNodes, askIndex, inPrefix, hydratedById, rawDocById) {
    const cacheKey = askIndex ?? null;
    const firstId = graphNodes[0]?.id ?? null;
    if (!inPrefix && graph && graph._symbolDocsAskIndex === cacheKey && graph._symbolDocsNodeLen === graphNodes.length && graph._symbolDocsFirstId === firstId)
        return graph._symbolDocs;
    const baseDocs = graphNodes.map((n) => buildSymbolDocRecord(n, hydratedById, rawDocById));
    if (!inPrefix && graph) {
        Object.defineProperty(graph, "_symbolDocs", { value: baseDocs, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(graph, "_symbolDocsAskIndex", { value: cacheKey, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(graph, "_symbolDocsNodeLen", { value: graphNodes.length, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(graph, "_symbolDocsFirstId", { value: firstId, enumerable: false, configurable: true, writable: true });
    }
    return baseDocs;
}

export function prepareLexicalSymbolDocs(corpus, graph, inPrefix, mdDocs = []) {
    const { hydratedById, rawDocById, askIndex } = resolveAskIndexMaps(corpus, graph);
    const allNodes = graph?.nodes ?? [];
    const graphNodes = inPrefix ? allNodes.filter((n) => pathUnderPrefix(n.path, inPrefix)) : allNodes;
    const filteredMdDocs = inPrefix ? mdDocs.filter((n) => pathUnderPrefix(n.path, inPrefix)) : mdDocs;
    const baseDocs = getOrCacheBaseSymbolDocs(graph, graphNodes, askIndex, inPrefix, hydratedById, rawDocById);
    const docRecords = filteredMdDocs.length > 0 ? [...baseDocs, ...filteredMdDocs.map((n) => buildSymbolDocRecord(n, null, null))] : baseDocs;
    return { hydratedById, askIndex, symbolDocs: docRecords };
}

export function computeFieldAvgLens(docs) {
    if (docs.length === 0)
        return { name: 1, path: 1, sig: 4, summary: 6, literals: 3, body: 1, exact_ident: 8 };
    let name = 0, path = 0, sig = 0, sigCount = 0, summary = 0, sumCount = 0, literals = 0, litCount = 0, body = 0, exactIdent = 0;
    for (const d of docs) {
        name += d.fieldLens.name;
        path += d.fieldLens.path;
        if (d.fieldLens.sig > 0) { sig += d.fieldLens.sig; sigCount++; }
        if (d.fieldLens.summary > 0) { summary += d.fieldLens.summary; sumCount++; }
        if (d.fieldLens.literals > 0) { literals += d.fieldLens.literals; litCount++; }
        body += d.fieldLens.body;
        exactIdent += d.fieldLens.exact_ident;
    }
    const inv = 1 / docs.length;
    return {
        name: Math.max(1, name * inv),
        path: Math.max(1, path * inv),
        sig: Math.max(4, sigCount > 0 ? sig / sigCount : 4),
        summary: Math.max(6, sumCount > 0 ? summary / sumCount : 6),
        literals: Math.max(3, litCount > 0 ? literals / litCount : 3),
        body: Math.max(1, body * inv),
        exact_ident: Math.max(8, exactIdent * inv),
    };
}

const MAX_FALLBACK_LITERAL_FILES = 2500;

function collectUnhydratedLiteralDocsByPath(symbolDocs) {
    const byPath = new Map();
    for (const d of symbolDocs) {
        const rel = d.n?.path;
        if (!rel || d._literalsHydrated || d.n.body_text || d.n.kind === "doc" || isGeneratedPath(rel) || isSensitiveOrDotPath(rel))
            continue;
        let list = byPath.get(rel);
        if (!list) {
            list = [];
            byPath.set(rel, list);
        }
        list.push(d);
    }
    return byPath;
}

function loadCachedLiteralPathEntry(rel, docs, readLines, cache) {
    let entry = cache.get(rel);
    if (entry !== undefined)
        return entry;
    const lines = readLines(rel);
    if (!lines || lines.length === 0) {
        if (cache.size < 2500) cache.set(rel, null);
        return null;
    }
    const fullText = lines.join("\n");
    if (!LITERAL_FAST_HINT_RE.test(fullText)) {
        for (const d of docs) d._literalsHydrated = true;
        if (cache.size < 2500) cache.set(rel, null);
        return null;
    }
    entry = { lines, fullLower: fullText.toLowerCase() };
    if (cache.size < 2500) cache.set(rel, entry);
    return entry;
}

function hydratePathDocsLiterals(docs, lines) {
    let fullText = null;
    for (const d of docs) {
        let slice;
        if (!isFileLikeNode(d.n) && d.n.span) {
            const sr = spanRange(d.n.span);
            slice = sr && sr.start >= 1 ? lines.slice(sr.start - 1, sr.end).join("\n") : (fullText ??= lines.join("\n"));
        }
        else {
            slice = (fullText ??= lines.join("\n"));
        }
        const raw = `${d.n.name ?? ""} ${d.n.signature ?? ""} ${d.n.summary ?? ""} ${slice}`;
        const lits = counts(indexFile.extractLiterals(raw));
        if (lits.size > 0) {
            d.literals = lits;
            d.fieldLens.literals = bagLen(lits);
        }
        d._literalsHydrated = true;
    }
}

export function hydrateFallbackLiteralsForQuery(symbolDocs, root, qLiterals) {
    if (!root || !Array.isArray(qLiterals) || qLiterals.length === 0 || symbolDocs.length === 0)
        return;
    const byPath = collectUnhydratedLiteralDocsByPath(symbolDocs);
    if (byPath.size === 0 || byPath.size > MAX_FALLBACK_LITERAL_FILES)
        return;
    const readLines = fileReader(root);
    const cache = symbolDocs._linesByPath ?? (symbolDocs._linesByPath = new Map());
    for (const [rel, docs] of byPath) {
        const entry = loadCachedLiteralPathEntry(rel, docs, readLines, cache);
        if (!entry || !qLiterals.some((lit) => entry.fullLower.includes(lit)))
            continue;
        hydratePathDocsLiterals(docs, entry.lines);
    }
}

function docMatchesFallbackTerm(d, t, qStemOf) {
    return hasTerm(d.name, t, d.nameStems, qStemOf) ||
        hasTerm(d.path, t, d.pathStems, qStemOf) ||
        hasTerm(d.sig, t, d.sigStems, qStemOf) ||
        hasTerm(d.summary, t, d.summaryStems, qStemOf) ||
        hasTerm(d.body, t, d.bodyStems, qStemOf);
}

function adjustIndexIdfForMdDocs(askIndex, idf, q, qStemOf, mdDocRecords) {
    if (mdDocRecords.length === 0)
        return;
    const dfMap = askIndex._hydrated?.dfMap;
    const stemDfMap = askIndex._hydrated?.stemDfMap;
    const totalDocs = askIndex.docCount + mdDocRecords.length;
    for (const t of q.keys()) {
        let mdDf = 0;
        const alt = t.endsWith("s") ? t.slice(0, -1) : `${t}s`;
        const stem = qStemOf.get(t) ?? stemToken(t);
        for (const d of mdDocRecords) {
            if (docMatchesFallbackTerm(d, t, qStemOf))
                mdDf++;
        }
        const baseDf = dfMap
            ? Math.max(dfMap.get(t) ?? 0, dfMap.get(alt) ?? 0, stem.length >= 4 && stemDfMap ? Math.round((stemDfMap.get(stem) ?? 0) * 0.65) : 0)
            : 0;
        const dTot = baseDf + mdDf;
        if (dTot > 0)
            idf.set(t, Math.log(1 + totalDocs / (1 + dTot)));
    }
}

export function computeFallbackCorpusIdf(askIndex, inPrefix, q, qStemOf, mdDocRecords, symbolDocs) {
    if (askIndex && !inPrefix) {
        const idf = computeIdfFromIndex(askIndex, q.keys());
        adjustIndexIdfForMdDocs(askIndex, idf, q, qStemOf, mdDocRecords);
        return idf;
    }
    const df = new Map();
    for (const t of q.keys()) {
        let c = 0;
        for (const d of symbolDocs) {
            if (d.name.has(t) || d.path.has(t) || d.sig.has(t) || d.summary.has(t) || d.body.has(t))
                c++;
        }
        if (c > 0)
            df.set(t, c);
    }
    return idfFromDf(df, symbolDocs.length);
}

export function getOrCacheFallbackAvgLens(graph, askIndex, inPrefix, qLiterals, mdDocRecords, baseGraphDocs, symbolDocs) {
    const canCache = !inPrefix && graph && qLiterals.length === 0 && mdDocRecords.length === 0;
    if (canCache && graph._baseAvgLensAskIdx === askIndex && graph._baseAvgLensNodeLen === baseGraphDocs.length)
        return graph._baseAvgLens;
    const avgLens = computeFieldAvgLens(symbolDocs);
    if (askIndex && !inPrefix && askIndex.avgBodyLen)
        avgLens.body = Math.max(1, askIndex.avgBodyLen);
    if (canCache) {
        Object.defineProperty(graph, "_baseAvgLens", { value: avgLens, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(graph, "_baseAvgLensAskIdx", { value: askIndex, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(graph, "_baseAvgLensNodeLen", { value: baseGraphDocs.length, enumerable: false, configurable: true, writable: true });
    }
    return avgLens;
}

export function countFallbackFieldIdf(symbolDocs, fieldName, terms, nDocs) {
    const outDf = new Map();
    if (terms.length === 0)
        return outDf;
    for (const t of terms) {
        let c = 0;
        for (const d of symbolDocs) {
            if (d[fieldName].has(t))
                c++;
        }
        if (c > 0)
            outDf.set(t, c);
    }
    return idfFromDf(outDf, nDocs);
}

/** Merged read-only Map view over a base map and an overlay map. */
export function createLayeredMapView(baseMap, extraMap) {
    if (!extraMap || extraMap.size === 0)
        return baseMap;
    return {
        get: (key) => baseMap.get(key) ?? extraMap.get(key),
        has: (key) => baseMap.has(key) || extraMap.has(key),
    };
}
