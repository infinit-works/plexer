/**
 * Multi-channel BM25F lexical scoring, multi-hop graph neighborhood co-matching,
 * test-to-implementation linking, and opt-in semantic hybrid fusion for `plexer ask` (`src/ask/bm25f.js`).
 */
import { scopeOf, scopesHereClause, scopesOfGraph } from "../context/scopes.js";
import { isFileLikeNode } from "../util/fs.js";
import { isContextEdge } from "../util/graph-types.js";
import { isDependencyPath, isTestPath, pathUnderPrefix } from "../util/paths.js";
import { spanStart } from "../util/spans.js";
import { graphCacheMatches, graphCacheStamp, setHiddenProps } from "./ask-cache.js";
import {
    DEPENDENCY_RANK_FACTOR, GENERATED_RANK_PENALTY, RAW_FILE_NAME_RE, TEST_RANK_PENALTY,
    buildSymbolDocRecord, cachedDependencyPath, cachedGenPath, cachedTestPath,
    computeFallbackCorpusIdf, countFallbackFieldIdf, getOrCacheFallbackAvgLens,
    hydrateFallbackLiteralsForQuery, normalizedQueryWeights, prepareLexicalSymbolDocs,
} from "./corpus.js";
import { scanMarkdownDocNodes } from "./docs-md.js";
import { fileFirstRoundRobin, roundRobinQueues } from "./file-selection.js";
import * as indexFile from "./index-file.js";
import { DEFAULT_SEMANTIC_MODEL, querySemanticCandidates } from "./semantic.js";
import { stemToken, tokenize, tokenizeExact } from "./tokenize.js";
import {
    COMPACT_EDGE_IN_RELS, COMPACT_EDGE_OUT_RELS, applyFileTopLockAndProjectGroups,
    getIncidentEdgeLists, prefillIncidentCacheForIds, rankMultiScopeLexical, rankSingleScopeLexical,
} from "./rank/neighborhood.js";
import { EMPTY_TERM_SET, sameHit } from "./rank/lexical.js";
import { LazyHitShareMap, createLexicalSymbolHitMaker, prepareSqlitePostingsScoring } from "./rank/sqlite-postings.js";

const { counts, extractLiterals, queryAskPostings, queryAskPostingsFast } = indexFile;
const DELEGATED_CALLEE_RE = /\b(?:via|using|through|calling|invoking|wraps?|delegat(?:es?|ing)\s+to)\s+[`'"]?([A-Za-z_][A-Za-z0-9_]{3,})/gi;
const COMPOUND_STEM_TARGETS = new Set(["unsign", "sign", "integ", "integer", "modify", "time", "property"]);
const DEP_MARKER_SEGMENT_RE = /^(?:vendor|third_party|third-party|external|submodules|packages|serverpackages|devpackages|robloxpackages|roblox_packages|luau_packages|_index)$/i;
const GENERIC_DEP_SUBSEGMENTS = new Set(["src", "lib", "libs", "dist", "build", "core", "ui", "init", "index", "types", "util", "utils"]);
const DEP_CANDIDATES_CACHE = new Map();

export { sameHit };

function extractDependencyNameCandidates(relPath) {
    const raw = String(relPath || "");
    const cached = DEP_CANDIDATES_CACHE.get(raw);
    if (cached !== undefined) return cached;
    const segs = (raw.includes("\\") ? raw.replace(/\\/g, "/") : raw).split("/").filter(Boolean);
    const out = [];
    for (let i = 0; i < segs.length; i++) {
        if (DEP_MARKER_SEGMENT_RE.test(segs[i])) {
            out.push(segs[i].toLowerCase());
            const next = segs[i + 1];
            if (next && !GENERIC_DEP_SUBSEGMENTS.has(next.toLowerCase())) out.push(next.replace(/\.[a-z0-9]+$/i, "").toLowerCase());
        }
    }
    if (!out.length && segs.length >= 2) { const p = segs[segs.length - 2].toLowerCase(); if (!GENERIC_DEP_SUBSEGMENTS.has(p)) out.push(p); }
    if (DEP_CANDIDATES_CACHE.size >= 4096) DEP_CANDIDATES_CACHE.clear();
    DEP_CANDIDATES_CACHE.set(raw, out);
    return out;
}

function buildInitialLexicalQueryState(query, inPrefix = null) {
    const q = new Map([...counts(tokenize(query)).keys()].map((t) => [t, 1]));
    const qStemOf = new Map([...q.keys()].map((t) => [t, stemToken(t)]));
    const lowerQ = query.toLowerCase();
    const rawIdentifiers = new Set([...(lowerQ.match(/[a-z0-9_]+/g) ?? []).filter((w) => w.length >= 4), ...(lowerQ.match(/[a-z0-9_]+(?:\.[a-z0-9_]+)+/g) ?? [])]);
    const rawQueryWords = new Set(lowerQ.match(/[a-z0-9_]+/g) ?? []);
    const identLikeWords = new Set();
    for (const m of query.matchAll(/`([^`\n]+)`/g)) for (const w of m[1].toLowerCase().match(/[a-z0-9_.]+/g) ?? []) identLikeWords.add(w);
    for (const m of query.matchAll(/\b[A-Za-z0-9_.:]+\b/g)) if (/[a-z][A-Z]|^[A-Z][a-z0-9]+|[0-9_.:]/.test(m[0])) identLikeWords.add(m[0].toLowerCase());
    const rawFileNames = new Set(lowerQ.match(RAW_FILE_NAME_RE) ?? []);
    const wantsTests = /\b(tests?|specs?|coverage|assert(?:ion)?s?|fixtures?|mocks?)\b/i.test(query);
    const wantsDocs = /\b(readme|docs?|documentation|guide|tutorial|install|installation|setup|architecture|overview|usage)\b/i.test(query);
    const inTargetsDep = Boolean(inPrefix && (Array.isArray(inPrefix) ? inPrefix.some((p) => isDependencyPath(`${p}/`)) : isDependencyPath(`${inPrefix}/`)));
    const wantsDepCache = new Map();
    const wantsDep = (p) => {
        if (inTargetsDep) return true;
        let hit = wantsDepCache.get(p);
        if (hit !== undefined) return hit;
        hit = extractDependencyNameCandidates(p).some((d) => rawQueryWords.has(d) || rawIdentifiers.has(d) || identLikeWords.has(d));
        wantsDepCache.set(p, hit);
        return hit;
    };
    const wantsSchemaFile = /\.(?:proto|graphql|gql|avsc)\b|\b(?:protobuf|graphql|schema)\b/i.test(query);
    const testFactor = (path, node = null) => {
        if (!wantsTests && cachedTestPath(path)) return TEST_RANK_PENALTY;
        if (cachedGenPath(path)) return GENERATED_RANK_PENALTY;
        let factor = (node?.dependency || cachedDependencyPath(path)) && !wantsDep(path) ? DEPENDENCY_RANK_FACTOR : 1;
        if (!wantsSchemaFile && node?.kind !== "function" && node?.kind !== "method" && /\.(?:proto|graphql|gql|avsc)$/i.test(path)) factor = Math.min(factor, 0.78);
        return factor;
    };
    const qTerms = [...q.keys()];
    const qAlts = qTerms.map((t) => (t.endsWith("s") ? t.slice(0, -1) : `${t}s`));
    const qStems = qTerms.map((t) => { const s = qStemOf.get(t) ?? stemToken(t); return s.length >= 4 ? s : ""; });
    const qLiterals = extractLiterals(query);
    const codeAnchoredExact = new Set(), rawCodeIdents = new Set(), delegatedCalleeIdents = new Set();
    for (const m of query.matchAll(DELEGATED_CALLEE_RE)) {
        if (m[1] && /[a-z][A-Z]|_/.test(m[1])) { delegatedCalleeIdents.add(m[1].toLowerCase()); for (const sub of tokenizeExact(m[1])) delegatedCalleeIdents.add(sub); }
    }
    for (const m of query.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
        const tok = m[0], idx = m.index ?? 0, before = idx > 0 ? query[idx - 1] : "", after = query[idx + tok.length] ?? "", nextAfter = query[idx + tok.length + 1] ?? "";
        const hasBound = before === "`" || after === "`" || after === "(" || before === "." || (after === "." && /[A-Za-z0-9_]/.test(nextAfter)) || before === ":" || (after === ":" && /[A-Za-z0-9_:]/.test(nextAfter)) || before === "#" || after === "#";
        if (!hasBound && !/[a-z][A-Z]|_|^[A-Z][a-z0-9]+[A-Z]|[A-Z]{2,}|[0-9]/.test(tok)) continue;
        if (tok.length >= 2) rawCodeIdents.add(tok.toLowerCase());
        for (const sub of tokenizeExact(tok)) codeAnchoredExact.add(sub);
    }
    for (const m of query.matchAll(/`([^`\n]+)`/g)) {
        for (const sub of tokenizeExact(m[1])) codeAnchoredExact.add(sub);
        const tr = m[1].trim().toLowerCase();
        if (/^[a-z_][a-z0-9_]*$/.test(tr) && tr.length >= 2) rawCodeIdents.add(tr);
    }
    const qActiveExact = qTerms.length === 0 ? [...new Set(tokenizeExact(query))] : [...codeAnchoredExact];
    if (!qTerms.length && !rawCodeIdents.size) for (const t of qActiveExact) rawCodeIdents.add(t);
    const qState = {
        stemPrefixes: qStems.map((stem) => stem.length >= 4 && !COMPOUND_STEM_TARGETS.has(stem) ? stem.slice(0, 3) : ""),
        query, qTerms, qLen: qTerms.length, qAlts, qStems, qIdfs: [], totalQueryIdf: 1, qLiterals, qLiteralIdfs: [], qActiveExact, qExactIdfs: [],
        rawCodeIdents, codeAnchoredExact, delegatedCalleeIdents, rawIdentifiers, identLikeWords, rawFileNames, wantsDocs,
        wantsErrorType: /\b(?:errors?|err|exceptions?|invalid|fails?|failed|failure|throws?|thrown|throwing)\b/i.test(query),
    };
    return { q, qStemOf, wantsTests, testFactor, qTerms, qAlts, qStems, qLiterals, qActiveExact, qState };
}

function buildLexicalRankingContext(query, corpus, graphRank, inPrefix, fileFirst, fileComplement, fileTopLock, includeRankingMetadata, askOpts = {}) {
    const { q, qStemOf, wantsTests, testFactor, qTerms, qAlts, qStems, qLiterals, qActiveExact, qState } = buildInitialLexicalQueryState(query, inPrefix);
    const graph = corpus.graph, scopes = graph ? scopesOfGraph(graph) : null;
    const rawLexicalById = new Map(), matchedTermsById = new Map(), matchedStrongTermsById = new Map(), anchorInfoById = new Map();
    const baseById = graph?._byId ?? new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
    const queryFn = queryAskPostingsFast ?? queryAskPostings;
    let postingsData = null;
    if (queryFn && corpus.outDir) {
        const qPlural = [...new Set([...qTerms, ...qAlts])];
        const qTermsSet = qTerms.length && qActiveExact.length ? new Set(qTerms) : null;
        postingsData = queryFn(corpus.outDir, {
            name: qPlural, path: qPlural, sig: qPlural, summary: qPlural, literals: qLiterals, body: qPlural,
            stem: [...new Set(qStems.filter(Boolean))], exact_ident: qTermsSet ? qActiveExact.filter((t) => !qTermsSet.has(t)) : qActiveExact,
        }, inPrefix);
    }
    let data;
    if (postingsData?.docCount > 0) {
        const sq = prepareSqlitePostingsScoring({
            postingsData, inPrefix, scopes, baseById, qState, testFactor, fileComplement,
            rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById,
        });
        data = { byId: sq.effectiveById, extraNodes: sq.extraNodes, symbolDocs: [], baseGraphDocs: [], mdDocRecords: [], hydratedById: null, sqliteScoreByScope: sq.sqliteScoreByScope, sqliteHasIdentByScope: sq.sqliteHasIdentByScope, sqliteAllLex: sq.sqliteAllLex, sqliteDocById: sq.sqliteDocById, idf: sq.idf, dfltIdf: sq.dfltIdf, avgLens: sq.avgLens };
    } else {
        const mdAll = scanMarkdownDocNodes(corpus.root, graph, { outDir: corpus.outDir });
        const mdFilt = inPrefix ? mdAll.filter((n) => pathUnderPrefix(n.path, inPrefix)) : mdAll;
        let byId = baseById, extraNodes = [];
        if (mdFilt.length) { byId = new Map(baseById); for (const md of mdFilt) byId.set(md.id, md); extraNodes = mdFilt; }
        const prep = prepareLexicalSymbolDocs(corpus, graph, inPrefix, []);
        const baseGraphDocs = prep.symbolDocs, mdDocRecords = mdFilt.map((n) => buildSymbolDocRecord(n, null, null));
        const symbolDocs = mdDocRecords.length ? [...baseGraphDocs, ...mdDocRecords] : baseGraphDocs;
        if (qLiterals.length) hydrateFallbackLiteralsForQuery(symbolDocs, corpus.root, qLiterals);
        const askIndex = prep.askIndex;
        const idf = computeFallbackCorpusIdf(askIndex, inPrefix, q, qStemOf, mdDocRecords, symbolDocs);
        const nDocs = (askIndex && !inPrefix ? askIndex.docCount : baseGraphDocs.length) + mdDocRecords.length;
        const dfltIdf = Math.log(1 + nDocs);
        const avgLens = getOrCacheFallbackAvgLens(graph, askIndex, inPrefix, qLiterals, mdDocRecords, baseGraphDocs, symbolDocs);
        qState.qIdfs = qTerms.map((t) => idf.get(t) ?? dfltIdf);
        qState.totalQueryIdf = qState.qIdfs.reduce((a, w) => a + w, 0) || 1;
        const litIdf = countFallbackFieldIdf(symbolDocs, "literals", qLiterals, nDocs), exIdf = countFallbackFieldIdf(symbolDocs, "exactIdent", qActiveExact, nDocs);
        qState.qLiteralIdfs = qLiterals.map((l) => litIdf.get(l) ?? dfltIdf);
        qState.qExactIdfs = qActiveExact.map((e) => exIdf.get(e) ?? dfltIdf);
        data = { byId, extraNodes, symbolDocs, baseGraphDocs, mdDocRecords, hydratedById: prep.hydratedById, sqliteScoreByScope: null, sqliteHasIdentByScope: null, sqliteAllLex: null, sqliteDocById: null, idf, dfltIdf, avgLens };
    }
    const { byId, extraNodes, symbolDocs, baseGraphDocs, mdDocRecords, hydratedById, sqliteScoreByScope, sqliteHasIdentByScope, sqliteAllLex, sqliteDocById, idf, dfltIdf, avgLens } = data;
    const semanticCandidates = askOpts?.semantic && corpus.outDir ? querySemanticCandidates(corpus.root, corpus.outDir, query, graph, { ...askOpts, inPrefix }) : null;
    const matchedOf = new LazyHitShareMap(null), matchedStrongOf = new LazyHitShareMap(null), selectionGroupOf = new Map(), idOfHit = new Map();
    let fallbackDocsById = null;
    const effQ = q.size > 0 ? q : new Map([...qActiveExact, ...qLiterals].map((t) => [t, 1]));
    const fileQ = new Map(effQ);
    for (const l of qLiterals) if (!fileQ.has(l)) fileQ.set(l, 1);
    for (const e of qActiveExact) if (!q.has(e) && !fileQ.has(e)) fileQ.set(e, 1);
    const getDoc = (id) => sqliteDocById?.get(id) ?? hydratedById?.get(id) ?? (fallbackDocsById ??= new Map(symbolDocs.map((d) => [d.n.id, d]))).get(id);
    const symbolTitle = (id) => { const n = byId.get(id); return n ? `${n.name} · ${n.kind}` : id; };
    return {
        corpus, graph, inPrefix, hydratedById, symbolDocs, baseGraphDocs, mdDocRecords, extraNodes,
        sqliteScoreByScope, sqliteHasIdentByScope, sqliteAllLex, q, effQ, qStemOf, qState, avgLens, graphRank, byId, testFactor,
        wantsTests, fileFirst, fileComplement, fileTopLock, includeRankingMetadata, askOpts, semanticCandidates,
        needsFileQueues: fileComplement && (fileTopLock || includeRankingMetadata),
        fileQueryWeights: fileComplement ? normalizedQueryWeights(fileQ, idf, dfltIdf) : new Map(),
        rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById,
        makeSymbolHit: createLexicalSymbolHitMaker({ byId, getDoc, q, effQ, idf, dfltIdf, qStemOf, matchedOf, matchedStrongOf, selectionGroupOf, idOfHit }),
        symbolTitle,
        toFileCandidate: (id, n, lexicalScore, graphScore, rankFactor, baselineScore) => {
            const rawLexical = rawLexicalById.get(id) ?? 0, fl = isFileLikeNode(n);
            return {
                id, file: n?.path ?? "", kind: fl ? "file" : "symbol", dependency: Boolean(n?.dependency || cachedDependencyPath(n?.path ?? "")),
                rawLexical, lexical: lexicalScore, graph: graphScore, rankFactor, baselineScore, baselineTieKey: symbolTitle(id),
                matchedTerms: matchedTermsById.get(id) ?? EMPTY_TERM_SET, matchedStrongTerms: matchedStrongTermsById.get(id) ?? EMPTY_TERM_SET,
                eligible: Boolean(n && !fl && rawLexical > 0), spanStart: n ? spanStart(n.span, Number.POSITIVE_INFINITY) : undefined,
            };
        },
        symbolHits: [], baselineSymbolHits: [], baselineHitById: new Map(),
        fileQueueHitsByGroup: new Map(), baselineQueueHitsByGroup: new Map(), fileGroups: [],
        matchedOf, matchedStrongOf, selectionGroupOf, idOfHit, scopes,
    };
}

function buildDiverseCandidateMap(scored, unlockedGroups, idOfHit, byId, graph, cap = 8) {
    if (!scored.length) return [];
    const picked = [], seenPtr = new Set(), targetIds = [];
    const pushHit = (h) => {
        if (!h || seenPtr.has(h.pointer) || picked.length >= cap) return;
        seenPtr.add(h.pointer); picked.push(h);
        const nid = idOfHit.get(h); if (nid && !h.related) targetIds.push(nid);
    };
    for (const h of scored) pushHit(h);
    for (let round = 1; picked.length < cap && round < 4 && unlockedGroups.length; round++) {
        let progressed = false;
        for (const g of unlockedGroups) {
            if (!g.hits?.[round]) continue;
            pushHit(g.hits[round]); progressed = true;
            if (picked.length >= cap) break;
        }
        if (!progressed) break;
    }
    prefillIncidentCacheForIds(graph, targetIds);
    return picked.map((hit) => {
        const nid = idOfHit.get(hit), node = nid ? byId.get(nid) : null;
        if (!node || !graph || hit.related) return hit;
        const { inArr, outArr } = getIncidentEdgeLists(node.id, graph);
        const rel = [], seen = new Set([node.id]);
        let callerCount = 0, calleeCount = 0;
        for (const e of outArr) {
            if (!COMPACT_EDGE_OUT_RELS.has(e.relation) || !isContextEdge(e)) continue;
            calleeCount++;
            const tn = byId.get(e.target);
            if (tn && !isFileLikeNode(tn) && !seen.has(tn.id) && rel.length < 3) { seen.add(tn.id); rel.push(`→ ${tn.name}`); }
        }
        for (const e of inArr) {
            if (!COMPACT_EDGE_IN_RELS.has(e.relation) || !isContextEdge(e)) continue;
            callerCount++;
            const sn = byId.get(e.source);
            if (sn && !isFileLikeNode(sn) && !isTestPath(sn.path) && !seen.has(sn.id) && rel.length < 6) { seen.add(sn.id); rel.push(`← ${sn.name}`); }
        }
        return { ...hit, ...(rel.length ? { related: rel } : {}), callerCount, calleeCount };
    });
}

function computeLexicalConfidenceTier(scored, selected, ctx) {
    if (!scored.length) return "exploratory";
    const { idOfHit, anchorInfoById, rawLexicalById, matchedOf, matchedStrongOf, effQ } = ctx;
    const top = selected[0] ?? scored[0], second = selected[1] ?? scored[1];
    const topId = top ? idOfHit.get(top) : undefined, secId = second ? idOfHit.get(second) : undefined;
    const topAnc = topId ? anchorInfoById.get(topId) : null, secAnc = secId ? anchorInfoById.get(secId) : null;
    if (topAnc?.hasFileMatch || secAnc?.hasFileMatch) return "high";
    const strongCov = top && effQ.size > 0 ? (matchedStrongOf.get(top) ?? 0) : 0;
    const broadCov = top && effQ.size > 0 ? (matchedOf.get(top) ?? 0) : 0;
    if (!topAnc?.hasStrongAnchor && !secAnc?.hasStrongAnchor && strongCov < 0.25 && !(scored.length < 4 && broadCov >= 0.65)) return "exploratory";
    if (scored.length < 4) return "high";
    const top4 = scored[3]?.score ?? 0, topRatio = top4 > 0 ? (top?.score ?? 0) / top4 : Infinity;
    const raw1 = topId ? (rawLexicalById.get(topId) ?? 0) : 0, raw4 = scored[3] && idOfHit.get(scored[3]) ? (rawLexicalById.get(idOfHit.get(scored[3])) ?? 0) : 0;
    return topRatio >= 1.65 && (raw1 > 0 && raw4 > 0 ? raw1 / raw4 : Infinity) >= 1.35 ? "high" : "exploratory";
}

function countActiveScopesForPrefix(graph, inPrefix, scopes) {
    if (!inPrefix || !graph || !scopes || scopes.length <= 1) return scopes?.length ?? 0;
    let cache = graph._activeScopePrefixCache;
    if (!graphCacheMatches(cache, graph, 0)) {
        cache = { ...graphCacheStamp(graph, 0), byPrefix: new Map() };
        setHiddenProps(graph, { _activeScopePrefixCache: cache });
    }
    const key = Array.isArray(inPrefix) ? inPrefix.join("\0") : String(inPrefix);
    const cached = cache.byPrefix.get(key);
    if (cached !== undefined) return cached;
    const active = new Set();
    for (const n of graph.nodes) {
        if (n.path && pathUnderPrefix(n.path, inPrefix)) {
            active.add(scopeOf(n.path, scopes).prefix);
            if (active.size > 1) break;
        }
    }
    if (cache.byPrefix.size >= 32) cache.byPrefix.clear();
    cache.byPrefix.set(key, active.size);
    return active.size;
}

export function lexical(query, corpus, limit, graphRank, inPrefix, fileFirst = true, fileComplement = false, fileTopLock = false, includeRankingMetadata = false, askOpts = {}) {
    const ctx = buildLexicalRankingContext(query, corpus, graphRank, inPrefix, fileFirst, fileComplement, fileTopLock, includeRankingMetadata, askOpts);
    const { scopes, effQ, matchedOf, matchedStrongOf, selectionGroupOf, idOfHit, anchorInfoById, rawLexicalById, byId, graph } = ctx;
    const useMultiScope = Boolean(scopes && scopes.length > 1 && (!inPrefix || countActiveScopesForPrefix(graph, inPrefix, scopes) > 1));
    let scopeMeta = useMultiScope ? rankMultiScopeLexical(ctx, scopes) : undefined;
    if (!useMultiScope) rankSingleScopeLexical(ctx, limit);
    const scored = [...ctx.symbolHits].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
    const baselineScored = ctx.needsFileQueues ? [...ctx.baselineSymbolHits].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)) : scored;
    const unlockedGroups = [...ctx.fileGroups].sort((a, b) => b.hits[0].score - a.hits[0].score || a.hits[0].title.localeCompare(b.hits[0].title));
    const projectedGroups = applyFileTopLockAndProjectGroups(ctx, unlockedGroups, baselineScored, limit);
    const selected = fileTopLock && fileFirst
        ? roundRobinQueues(projectedGroups.map((g) => g.hits), limit)
        : fileFirst ? fileFirstRoundRobin(scored.map((hit, i) => ({ group: selectionGroupOf.get(hit) ?? `ungrouped:${i}`, value: hit })), limit) : scored;
    const top = selected[0] ?? scored[0];
    if (fileTopLock && top?.scope && scopeMeta) {
        scopeMeta = { federated: [...new Set([top.scope, ...scopeMeta.federated])], alsoMatched: scopeMeta.alsoMatched.filter((m) => m.scope !== top.scope) };
    }
    const ranking = includeRankingMetadata && ctx.needsFileQueues ? {
        groups: unlockedGroups.slice(0, limit).map((g) => ({ ...g, hits: g.hits.slice(0, limit), baselineHits: baselineScored.filter((h) => selectionGroupOf.get(h) === g.key).slice(0, limit) })),
        baseline: baselineScored.slice(0, limit).map((hit, i) => ({ group: selectionGroupOf.get(hit) ?? `ungrouped:${i}`, hit })),
        baselineCoverage: baselineScored[0] ? matchedOf.get(baselineScored[0]) ?? 0 : undefined,
        baselineCoverageStrong: baselineScored[0] ? matchedStrongOf.get(baselineScored[0]) ?? 0 : undefined,
    } : undefined;
    const res = {
        query, mode: scored.length ? "lexical" : "empty",
        confidenceTier: computeLexicalConfidenceTier(scored, selected, ctx),
        hits: selected.slice(0, limit),
        candidateMap: buildDiverseCandidateMap(scored, projectedGroups, idOfHit, byId, graph, 8),
        scopes: scopeMeta,
        coverage: top && effQ.size > 0 ? matchedOf.get(top) ?? 0 : undefined,
        coverageStrong: top && effQ.size > 0 ? matchedStrongOf.get(top) ?? 0 : undefined,
        ...(askOpts?.semantic ? { semantic: { enabled: true, model: ctx.semanticCandidates?.[0]?.model ?? askOpts.semanticModel ?? DEFAULT_SEMANTIC_MODEL, candidates: ctx.semanticCandidates?.length ?? 0 } } : {}),
        ...(ranking ? { ranking } : {}),
        note: scored.length ? undefined : `no matching nodes — try different words, or \`plexer build\` if plexer/ is empty${scopesHereClause(scopes ?? [])}`,
    };
    if (ctx.extraNodes.length > 0) Object.defineProperty(res, "_extraNodes", { value: ctx.extraNodes, enumerable: false, configurable: true });
    Object.defineProperty(res, "_qState", { value: ctx.qState, enumerable: false, configurable: true });
    return res;
}
