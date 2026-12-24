/**
 * Multi-scope & single-scope lexical ranking, PPR seeding, and neighborhood/test linking (`src/ask/rank/neighborhood.js`).
 */
import { scopeOf } from "../../context/scopes.js";
import { linkTestsForGraph } from "../../context/test-links.js";
import { isFileLikeNode } from "../../util/fs.js";
import { isContextEdge } from "../../util/graph-types.js";
import { isTestPath, pathUnderPrefix, pushMap } from "../../util/paths.js";
import { getSqliteEdgeList, graphEdgeCount, hasLazyUnloadedEdges, hasTerm } from "../corpus.js";
import { rankFilesBounded } from "../file-rank.js";
import { combineComparableScopes, rankScopesAndFuse } from "../fuse.js";
import { personalizedPageRank, personalizedPageRankPrepared, preparePageRankPartitions, preparePageRankTopology } from "../graph-rank.js";
import { fuseLexicalAndSemanticCandidates } from "../semantic.js";
import { appendLexicalFileQueueGroup, hasMaterializedProp, sameHit, scoreLexicalSymbolDocs } from "./lexical.js";

const GRAPH_WEIGHT = 0.5;
const RESCUE_FLOOR = 0.15;
const CALLER_INTENT_RE = /\b(calling|callers?|invoking|calls?\s+into)\b/i;
const CO_MATCH_EDGE_RELS = new Set(["calls", "interface_dispatch", "implements", "overrides", "reexports", "imports", "instantiates"]);
export const COMPACT_EDGE_OUT_RELS = new Set(["calls", "interface_dispatch", "reexports", "implements"]);
export const COMPACT_EDGE_IN_RELS = new Set(["calls", "interface_dispatch", "references", "reexports"]);

function getOrBuildMultiScopeCache(corpus, graph, inPrefix, hydratedById, symbolDocs, scopes) {
    const edgeLen = graph ? graphEdgeCount(graph) : 0;
    const edges = graph && !hasLazyUnloadedEdges(graph) ? graph.edges : undefined;
    if (!symbolDocs.length && graph) {
        const cached = graph._multiScopeGraphCache;
        if (!inPrefix && cached?.nodeLen === graph.nodes.length && cached.edges === edges && cached.edgeLen === edgeLen) {
            return { byScope: new Map(), scopeById: cached.scopeById, pageRankByScope: cached.pageRankByScope };
        }
        const scopeById = new Map();
        for (const n of graph.nodes) if (n.path && (!inPrefix || pathUnderPrefix(n.path, inPrefix))) scopeById.set(n.id, scopeOf(n.path, scopes).prefix);
        let pageRankByScope;
        if (!inPrefix) {
            pageRankByScope = preparePageRankPartitions(graph, (id) => scopeById.get(id));
            Object.defineProperty(graph, "_multiScopeGraphCache", { value: { nodeLen: graph.nodes.length, edgeLen, edges, scopeById, pageRankByScope }, enumerable: false, configurable: true, writable: true });
        }
        return { byScope: new Map(), scopeById, pageRankByScope };
    }
    if (!inPrefix && graph && hydratedById && graph._multiScopeCache?.askIndex === corpus.askIndex && graph._multiScopeCache?.edgeLen === edgeLen && graph._multiScopeCache.edges === edges) return graph._multiScopeCache;
    const byScope = new Map(), scopeById = new Map();
    for (const d of symbolDocs) { const s = scopeOf(d.n.path, scopes).prefix; scopeById.set(d.n.id, s); pushMap(byScope, s, d); }
    let pageRankByScope;
    if (!inPrefix && graph && hydratedById) {
        pageRankByScope = preparePageRankPartitions(graph, (id) => scopeById.get(id));
        Object.defineProperty(graph, "_multiScopeCache", { value: { askIndex: corpus.askIndex, edgeLen, edges, byScope, scopeById, pageRankByScope }, enumerable: false, configurable: true, writable: true });
    }
    return { byScope, scopeById, pageRankByScope };
}

function populateBaselineHitsFromItems(items, scoreOf, titleOf, includeRankingMetadata, buildHit, baselineSymbolHits, baselineHitById) {
    const compare = (a, b) => scoreOf(b) - scoreOf(a) || titleOf(a).localeCompare(titleOf(b));
    let topItem = items[0];
    for (let i = 1; i < items.length; i++) if (topItem && compare(items[i], topItem) < 0) topItem = items[i];
    for (const item of includeRankingMetadata ? [...items].sort(compare) : (topItem ? [topItem] : [])) {
        const hit = buildHit(item);
        if (hit) { baselineSymbolHits.push(hit); baselineHitById.set(item.id, hit); }
    }
}

function fuseMultiScopeCandidatesWithSemantic(candidates, semanticCandidates, scopes, byId, testFactor, askOpts, inPrefix) {
    if (!semanticCandidates?.length) return candidates;
    const adapted = candidates.map((c) => ({ ...c, n: c.n ?? byId.get(c.id), baseline: c.score ?? 0 }));
    return fuseLexicalAndSemanticCandidates(adapted, semanticCandidates, byId, testFactor, { ...askOpts, inPrefix })
        .map((c) => ({ ...c, scope: c.scope ?? scopeOf(c.n?.path ?? "", scopes).prefix, score: c.baseline }));
}

function collapseMultiScopeFiles(candidates, collapseState, byId, toFileCandidate, fileQueryWeights, ctx, scopes) {
    const fused = ctx?.semanticCandidates?.length ? fuseMultiScopeCandidatesWithSemantic(candidates, ctx.semanticCandidates, scopes, byId, ctx.testFactor, ctx.askOpts, ctx.inPrefix) : candidates;
    collapseState.components = [...fused];
    collapseState.byId = new Map(fused.map((c) => [c.id, c]));
    const rankedFiles = rankFilesBounded(fused.map((c) => toFileCandidate(c.id, byId.get(c.id), c.lexical, c.graph, c.rankFactor, c.score)), fileQueryWeights);
    collapseState.fileByRep = new Map(rankedFiles.map((f) => [f.representative.id, f]));
    return rankedFiles.map((f) => ({ id: f.representative.id, scope: collapseState.byId.get(f.representative.id).scope, score: f.score }));
}

function emitMultiScopeResults(ctx, fusion, collapseState) {
    const { symbolTitle, includeRankingMetadata, makeSymbolHit, baselineSymbolHits, baselineHitById, symbolHits, needsFileQueues } = ctx;
    if (!needsFileQueues) {
        for (const r of fusion.ranked) { const h = makeSymbolHit(r.id, r.score, r.scope); if (h) symbolHits.push(h); }
        return;
    }
    const baseFusion = combineComparableScopes(collapseState.components.map(({ id, scope, score }) => ({ id, scope, score })));
    const baseScoreById = new Map(baseFusion.ranked.map((r) => [r.id, r.score]));
    populateBaselineHitsFromItems(baseFusion.ranked, (r) => r.score, (r) => symbolTitle(r.id), includeRankingMetadata, (r) => makeSymbolHit(r.id, r.score, r.scope), baselineSymbolHits, baselineHitById);
    for (const r of fusion.ranked) {
        const file = collapseState.fileByRep?.get(r.id);
        if (file) appendLexicalFileQueueGroup(ctx, file, r.score, (m) => baseScoreById.get(m.id) ?? m.baselineScore, (id) => collapseState.byId?.get(id)?.scope ?? r.scope);
    }
}

function selectTopPprSeeds(lex, maxSeeds = 96, minRatio = 0.15) {
    if (!lex || lex.size <= maxSeeds) return lex;
    let maxLex = 0;
    for (const v of lex.values()) if (v > maxLex) maxLex = v;
    const floor = maxLex * minRatio, filtered = [];
    for (const [id, v] of lex) if (v >= floor) filtered.push([id, v]);
    filtered.sort((a, b) => b[1] - a[1]);
    return new Map(filtered.slice(0, maxSeeds));
}

export function rankMultiScopeLexical(ctx, scopes) {
    const { corpus, graph, inPrefix, hydratedById, symbolDocs, sqliteScoreByScope, sqliteHasIdentByScope, q, qStemOf, qState, graphRank, byId, testFactor, fileComplement, toFileCandidate, fileQueryWeights } = ctx;
    let { byScope, scopeById, pageRankByScope } = getOrBuildMultiScopeCache(corpus, graph, inPrefix, hydratedById, ctx.baseGraphDocs ?? symbolDocs, scopes);
    if (sqliteScoreByScope === null && ctx.mdDocRecords?.length) {
        byScope = new Map(byScope);
        for (const d of ctx.mdDocRecords) { const s = scopeOf(d.n.path, scopes).prefix; byScope.set(s, [...(byScope.get(s) ?? []), d]); }
    }
    const allScopes = new Set([...byScope.keys(), ...(sqliteScoreByScope ? sqliteScoreByScope.keys() : [])]);
    const collapseState = { components: [], byId: undefined, fileByRep: undefined };
    const docMatchesIdent = (doc) => {
        for (const t of q.keys()) if (hasTerm(doc.name, t, doc.nameStems, qStemOf) || hasTerm(doc.path, t, doc.pathStems, qStemOf) || hasTerm(doc.sig, t, doc.sigStems, qStemOf)) return true;
        return qState.qLiterals.some((l) => doc.literals.has(l)) || qState.qActiveExact.some((e) => doc.exactIdent.has(e));
    };
    let fusion = rankScopesAndFuse([...allScopes].sort(), {
        lex: (s) => sqliteScoreByScope ? (sqliteScoreByScope.get(s) ?? new Map()) : scoreLexicalSymbolDocs(byScope.get(s) ?? [], ctx),
        hasIdentifierMatch: (s) => sqliteHasIdentByScope ? Boolean(sqliteHasIdentByScope.get(s)) : (byScope.get(s) ?? []).some(docMatchesIdent),
        walk: (s, seeds) => {
            if (!graphRank) return new Map();
            pageRankByScope ??= preparePageRankPartitions(graph, (id) => scopeById.get(id));
            const topo = pageRankByScope?.get(s);
            return topo ? personalizedPageRankPrepared(topo, selectTopPprSeeds(seeds), { rescueFloor: RESCUE_FLOOR }) : new Map();
        },
        rankFactor: (_s, id) => { const n = byId.get(id); return testFactor(n?.path ?? "", n); },
        collapseCandidates: fileComplement
            ? (cands) => collapseMultiScopeFiles(cands, collapseState, byId, toFileCandidate, fileQueryWeights, ctx, scopes)
            : ctx.semanticCandidates?.length
                ? (cands) => fuseMultiScopeCandidatesWithSemantic(cands, ctx.semanticCandidates, scopes, byId, testFactor, ctx.askOpts, inPrefix).map((c) => ({ id: c.id, scope: c.scope, score: c.score }))
                : undefined,
    }, GRAPH_WEIGHT, RESCUE_FLOOR);
    if (!fusion.ranked.length && ctx.semanticCandidates?.length) {
        const semCands = fuseMultiScopeCandidatesWithSemantic([], ctx.semanticCandidates, scopes, byId, testFactor, ctx.askOpts, inPrefix);
        if (semCands.length) {
            const scoped = fileComplement ? collapseMultiScopeFiles(semCands, collapseState, byId, toFileCandidate, fileQueryWeights, { ...ctx, semanticCandidates: null }, scopes) : semCands.map((c) => ({ id: c.id, scope: c.scope, score: c.score }));
            fusion = combineComparableScopes(scoped);
        }
    }
    emitMultiScopeResults(ctx, fusion, collapseState);
    return fusion.federated.length > 1 || fusion.alsoMatched.length > 0 ? { federated: fusion.federated, alsoMatched: fusion.alsoMatched } : undefined;
}

function getOrBuildIncidentCache(graph) {
    const edgeLen = graphEdgeCount(graph);
    let cache = graph._incidentEdgeNodeCache;
    if (!cache || cache.edgeLen !== edgeLen || cache.edges !== graph.edges) {
        cache = { edgeLen, edges: graph.edges, inMap: new Map(), outMap: new Map() };
        Object.defineProperty(graph, "_incidentEdgeNodeCache", { value: cache, enumerable: false, configurable: true, writable: true });
    }
    return cache;
}

export function prefillIncidentCacheForIds(graph, ids) {
    if (!graph || !ids?.length || hasLazyUnloadedEdges(graph)) return;
    const hasIn = hasMaterializedProp(graph, "_inEdges"), hasOut = hasMaterializedProp(graph, "_outEdges");
    if (hasIn && hasOut) return;
    const cache = getOrBuildIncidentCache(graph), want = new Set();
    for (const id of ids) if (id && !cache.inMap.has(id)) want.add(id);
    if (!want.size) return;
    // Bound sparse lookups just like single-node fetches. Never force the
    // full adjacency indexes into memory for a handful of neighbors.
    if (cache.inMap.size + want.size > 512) {
        cache.inMap.clear();
        cache.outMap.clear();
        for (const id of ids) if (id) want.add(id);
    }
    for (const id of want) { cache.inMap.set(id, []); cache.outMap.set(id, []); }
    for (const e of graph.edges ?? []) {
        if (!hasIn && want.has(e.target)) cache.inMap.get(e.target).push(e);
        if (!hasOut && want.has(e.source)) cache.outMap.get(e.source).push(e);
    }
}

export function getIncidentEdgeLists(nodeId, graph) {
    if (!graph) return { inArr: [], outArr: [] };
    const hasIn = hasMaterializedProp(graph, "_inEdges"), hasOut = hasMaterializedProp(graph, "_outEdges");
    if (hasIn && hasOut) return { inArr: graph._inEdges?.get(nodeId) ?? [], outArr: graph._outEdges?.get(nodeId) ?? [] };
    if (hasLazyUnloadedEdges(graph)) {
        return {
            inArr: hasIn ? (graph._inEdges?.get(nodeId) ?? []) : getSqliteEdgeList(graph, nodeId, false),
            outArr: hasOut ? (graph._outEdges?.get(nodeId) ?? []) : getSqliteEdgeList(graph, nodeId, true),
        };
    }
    const cache = getOrBuildIncidentCache(graph);
    let inArr = hasIn ? (graph._inEdges?.get(nodeId) ?? []) : cache.inMap.get(nodeId);
    let outArr = hasOut ? (graph._outEdges?.get(nodeId) ?? []) : cache.outMap.get(nodeId);
    if (inArr !== undefined && outArr !== undefined) return { inArr, outArr };
    const needIn = inArr === undefined, needOut = outArr === undefined;
    if (needIn) inArr = []; if (needOut) outArr = [];
    for (const e of graph.edges ?? []) {
        if (needIn && e.target === nodeId) inArr.push(e);
        if (needOut && e.source === nodeId) outArr.push(e);
    }
    if (cache.inMap.size >= 512) { cache.inMap.clear(); cache.outMap.clear(); }
    if (needIn) cache.inMap.set(nodeId, inArr);
    if (needOut) cache.outMap.set(nodeId, outArr);
    return { inArr, outArr };
}

function getSingleDirectionEdgeList(nodeId, graph, outgoing) {
    if (!graph) return [];
    const prop = outgoing ? "_outEdges" : "_inEdges";
    if (hasMaterializedProp(graph, prop)) return graph[prop].get(nodeId) ?? [];
    if (hasLazyUnloadedEdges(graph)) return getSqliteEdgeList(graph, nodeId, outgoing);
    const { inArr, outArr } = getIncidentEdgeLists(nodeId, graph);
    return outgoing ? outArr : inArr;
}

function topNeighborhoodSeeds(candidates, limit) {
    const seeds = [];
    for (const candidate of candidates) {
        let i = seeds.length;
        while (i > 0) {
            const prev = seeds[i - 1];
            if (prev.baseline > candidate.baseline ||
                (prev.baseline === candidate.baseline && prev.id.localeCompare(candidate.id) <= 0)) break;
            i--;
        }
        if (i === limit) continue;
        if (seeds.length === limit) seeds.pop();
        seeds.splice(i, 0, candidate);
    }
    return seeds;
}

function boostCallerCoMatches(seed, seedSnap, byCandId, pendingDeltas, { graph, wantsTests, anchorInfoById, matchedTermsById }) {
    if (!anchorInfoById.get(seed.id)?.hasStrongAnchor) return;
    const seedMatched = matchedTermsById.get(seed.id)?.size ?? 0;
    for (const e of getSingleDirectionEdgeList(seed.id, graph, false)) {
        if (!CO_MATCH_EDGE_RELS.has(e.relation) || !isContextEdge(e)) continue;
        const cc = byCandId.get(e.source);
        if (!cc || cc.lexical <= 0 || (!wantsTests && isTestPath(cc.n.path)) || (matchedTermsById.get(cc.id)?.size ?? 0) <= seedMatched) continue;
        let patch = pendingDeltas.get(cc.id);
        if (!patch) pendingDeltas.set(cc.id, (patch = { addBase: 0, minBase: 0, minLex: 0 }));
        patch.addBase += Math.min(0.42, seedSnap.baseline * 0.48);
        if (!isFileLikeNode(cc.n)) {
            patch.minBase = Math.max(patch.minBase, seedSnap.baseline * 1.15);
            patch.minLex = Math.max(patch.minLex, seedSnap.lexical * 1.15);
        }
    }
}

function linkSeedTestsOrImpls(seed, seedSnap, addLinked, { graph, byId, wantsTests }) {
    const isTestNode = isTestPath(seed.n.path);
    if (isTestNode && !wantsTests) {
        for (const e of getSingleDirectionEdgeList(seed.id, graph, true)) {
            if (e.relation !== "calls" && e.relation !== "references" && e.relation !== "imports" && e.relation !== "instantiates") continue;
            const tn = byId.get(e.target);
            if (tn && !isFileLikeNode(tn) && !isTestPath(tn.path)) addLinked(tn, 0.28, 0.4, 0.45, 0.58, 0.55, seedSnap.baseline);
        }
        return;
    }
    if (!wantsTests || isTestNode) return;
    const linkedTests = (!hasLazyUnloadedEdges(graph) && graph.nodes.length <= 8000)
        ? ((graph._testLinks ??= linkTestsForGraph(graph)).testsForSymbol(seed.id, seed.n.path, false) ?? [])
        : getSingleDirectionEdgeList(seed.id, graph, false).map((e) => byId.get(e.source)).filter((sn) => sn && isTestPath(sn.path));
    for (const tn of linkedTests.slice(0, 6)) addLinked(tn, 0.32, 0.38, 0.4, 0.55, 0.52, seedSnap.baseline);
}

function applyNeighborhoodAndTestLinking(singleCandidates, ctx) {
    if (!singleCandidates.length || !ctx.graph) return singleCandidates;
    const { testFactor, qState, wantsTests } = ctx;
    const hasCallerIntent = CALLER_INTENT_RE.test(qState.query);
    const sortedSeeds = topNeighborhoodSeeds(singleCandidates, hasCallerIntent ? 10 : 4);
    if (!hasCallerIntent && !wantsTests && !sortedSeeds.some((s) => isTestPath(s.n.path))) return singleCandidates;
    const byCandId = new Map(singleCandidates.map((c) => [c.id, c]));
    const baseSnapshot = new Map(singleCandidates.map((c) => [c.id, { baseline: c.baseline, lexical: c.lexical }]));
    const pendingDeltas = new Map();
    const addedLinked = new Map();
    const addLinked = (node, boostCap, boostFrac, gFrac, baseCap, baseFrac, seedBase) => {
        const existing = byCandId.get(node.id);
        if (existing) {
            let patch = pendingDeltas.get(node.id);
            if (!patch) pendingDeltas.set(node.id, (patch = { addBase: 0, minBase: 0, minLex: 0 }));
            patch.addBase += Math.min(boostCap, seedBase * boostFrac);
            return;
        }
        const prevNew = addedLinked.get(node.id);
        if (prevNew) {
            prevNew.baseline += Math.min(boostCap, seedBase * boostFrac);
            return;
        }
        const rf = testFactor(node.path, node);
        const rec = { id: node.id, n: node, lexical: 0, graph: seedBase * gFrac, rankFactor: rf, baseline: Math.min(baseCap, seedBase * baseFrac) * rf };
        addedLinked.set(node.id, rec);
        byCandId.set(node.id, rec);
        singleCandidates.push(rec);
    };
    for (let i = 0; i < sortedSeeds.length; i++) {
        const seed = sortedSeeds[i];
        const seedSnap = baseSnapshot.get(seed.id) ?? { baseline: seed.baseline, lexical: seed.lexical };
        if (hasCallerIntent) boostCallerCoMatches(seed, seedSnap, byCandId, pendingDeltas, ctx);
        if (i < 4) linkSeedTestsOrImpls(seed, seedSnap, addLinked, ctx);
    }
    for (const [id, patch] of pendingDeltas) {
        const cc = byCandId.get(id);
        if (!cc) continue;
        cc.baseline = Math.max(cc.baseline + patch.addBase, patch.minBase);
        if (patch.minLex > cc.lexical) cc.lexical = patch.minLex;
    }
    let maxB = 0, maxL = 0;
    for (const c of singleCandidates) { if (c.baseline > maxB) maxB = c.baseline; if (c.lexical > maxL) maxL = c.lexical; }
    if (maxB > 0 || maxL > 1) for (const c of singleCandidates) { if (maxB > 0) c.baseline /= maxB; if (maxL > 1) c.lexical /= maxL; }
    return singleCandidates;
}

function getOrBuildInPrefixTopology(graph, inPrefix, byId) {
    const edgeLen = graphEdgeCount(graph);
    const edges = hasLazyUnloadedEdges(graph) ? undefined : graph.edges;
    let cache = graph._inPrefixCsrCache;
    if (!cache || cache.nodeLen !== graph.nodes.length || cache.edgeLen !== edgeLen || cache.edges !== edges) {
        cache = { nodeLen: graph.nodes.length, edgeLen, edges, byPrefix: new Map() };
        Object.defineProperty(graph, "_inPrefixCsrCache", { value: cache, enumerable: false, configurable: true, writable: true });
    }
    const prefixKey = Array.isArray(inPrefix) ? inPrefix.join("\0") : String(inPrefix ?? "");
    const hit = cache.byPrefix.get(prefixKey);
    if (hit) { cache.byPrefix.delete(prefixKey); cache.byPrefix.set(prefixKey, hit); return hit; }
    const topo = preparePageRankTopology(graph, (id) => pathUnderPrefix(byId.get(id)?.path ?? "", inPrefix));
    if (cache.byPrefix.size >= 8) cache.byPrefix.delete(cache.byPrefix.keys().next().value);
    cache.byPrefix.set(prefixKey, topo);
    return topo;
}

export function rankSingleScopeLexical(ctx, limit = 8) {
    const { symbolDocs, sqliteAllLex, graphRank, graph, inPrefix, byId, testFactor, fileComplement, toFileCandidate, fileQueryWeights, needsFileQueues, includeRankingMetadata, makeSymbolHit, baselineSymbolHits, baselineHitById, idOfHit, symbolHits } = ctx;
    const lex = sqliteAllLex ?? scoreLexicalSymbolDocs(symbolDocs, ctx);
    let pr = new Map();
    if (graphRank && graph && lex.size > 0) {
        const seeds = selectTopPprSeeds(lex);
        pr = inPrefix ? personalizedPageRankPrepared(getOrBuildInPrefixTopology(graph, inPrefix, byId), seeds, { rescueFloor: RESCUE_FLOOR }) : personalizedPageRank(graph, seeds, { rescueFloor: RESCUE_FLOOR });
    }
    let maxLex = 0;
    for (const total of lex.values()) if (total > maxLex) maxLex = total;
    let singleCands = [], maxBase = 0;
    const appendCandidate = (id, total, graphScore) => {
        const n = byId.get(id);
        if (!n) return;
        const lexicalScore = maxLex > 0 ? (total ?? 0) / maxLex : 0, rankFactor = testFactor(n.path, n);
        const baseline = (lexicalScore + GRAPH_WEIGHT * graphScore) * rankFactor;
        if (baseline > 0) { singleCands.push({ id, n, lexical: lexicalScore, graph: graphScore, rankFactor, baseline }); if (baseline > maxBase) maxBase = baseline; }
    };
    for (const [id, total] of lex) appendCandidate(id, total, pr.get(id) ?? 0);
    for (const [id, p] of pr) if (p >= RESCUE_FLOOR && !lex.has(id)) appendCandidate(id, 0, p);
    if (maxBase > 0) for (const c of singleCands) c.baseline /= maxBase;
    singleCands = applyNeighborhoodAndTestLinking(singleCands, ctx);
    if (ctx.semanticCandidates?.length) singleCands = fuseLexicalAndSemanticCandidates(singleCands, ctx.semanticCandidates, byId, testFactor, { ...ctx.askOpts, inPrefix });
    const rankedFiles = fileComplement ? rankFilesBounded(singleCands.map((c) => toFileCandidate(c.id, c.n, c.lexical, c.graph, c.rankFactor, c.baseline)), fileQueryWeights) : undefined;
    const maxFileScore = rankedFiles ? rankedFiles.reduce((m, f) => (f.score > m ? f.score : m), 0) : 0;
    if (needsFileQueues && rankedFiles) {
        const norm = (s) => (maxFileScore > 0 ? s / maxFileScore : s);
        populateBaselineHitsFromItems(singleCands, (c) => c.baseline, (c) => `${c.n.name} · ${c.n.kind}`, includeRankingMetadata, (c) => makeSymbolHit(c.id, c.baseline), baselineSymbolHits, baselineHitById);
        const topBaseFile = baselineSymbolHits[0] ? byId.get(idOfHit.get(baselineSymbolHits[0]))?.path : null;
        const sliceCount = Math.min(rankedFiles.length, !includeRankingMetadata ? Math.max(limit * 2 + 8, 28) : rankedFiles.length);
        let sawTop = !topBaseFile || sliceCount === rankedFiles.length;
        for (let i = 0; i < sliceCount; i++) {
            if (rankedFiles[i].file === topBaseFile) sawTop = true;
            appendLexicalFileQueueGroup(ctx, rankedFiles[i], norm(rankedFiles[i].score), (m) => m.baselineScore);
        }
        if (!sawTop && topBaseFile) {
            const extra = rankedFiles.find((f) => f.file === topBaseFile);
            if (extra) appendLexicalFileQueueGroup(ctx, extra, norm(extra.score), (m) => m.baselineScore);
        }
    } else if (rankedFiles) {
        for (const f of rankedFiles.slice(0, !includeRankingMetadata ? Math.max(limit * 2 + 8, 28) : rankedFiles.length)) {
            const hit = makeSymbolHit(f.representative.id, maxFileScore > 0 ? f.score / maxFileScore : f.score);
            if (hit) symbolHits.push(hit);
        }
    } else {
        for (const c of singleCands) { const hit = makeSymbolHit(c.id, c.baseline); if (hit) symbolHits.push(hit); }
    }
}

export function applyFileTopLockAndProjectGroups(ctx, unlockedGroups, baselineScored, limit) {
    const { fileTopLock, fileFirst, wantsTests, includeRankingMetadata, selectionGroupOf, matchedOf, matchedStrongOf, fileQueueHitsByGroup, baselineQueueHitsByGroup } = ctx;
    let projected = unlockedGroups, lockedKey;
    if (fileTopLock && fileFirst && baselineScored[0]) {
        const bTop = baselineScored[0], key = selectionGroupOf.get(bTop) ?? "locked:top";
        const existing = unlockedGroups.find((g) => g.key === key), topUnl = unlockedGroups[0];
        const bCov = existing?.coverage ?? matchedOf.get(bTop) ?? 0, uCov = topUnl?.coverage ?? 0;
        const bScore = existing?.hits[0]?.score ?? bTop.score, uScore = topUnl?.hits[0]?.score ?? 0;
        if ((wantsTests || !isTestPath(bTop.pointer)) && bCov >= uCov && bScore >= uScore) {
            const fileQ = !includeRankingMetadata ? (fileQueueHitsByGroup.get(key)?.() ?? []) : [];
            const baseQ = includeRankingMetadata || limit > unlockedGroups.length ? (baselineQueueHitsByGroup.get(key)?.() ?? baselineScored.filter((h) => (selectionGroupOf.get(h) ?? "") === key)) : fileQ;
            let leader = bTop;
            if (!includeRankingMetadata && bTop.title.endsWith(" · file") && fileQ[0] && !fileQ[0].title.endsWith(" · file")) {
                leader = { ...fileQ[0], score: bTop.score };
                matchedOf.set(leader, matchedOf.get(fileQ[0]) ?? matchedOf.get(bTop) ?? 0);
                matchedStrongOf.set(leader, matchedStrongOf.get(fileQ[0]) ?? matchedStrongOf.get(bTop) ?? 0);
                selectionGroupOf.set(leader, selectionGroupOf.get(fileQ[0]) ?? key);
            }
            const locked = existing
                ? { ...existing, hits: [leader, ...baseQ.filter((h) => !sameHit(h, leader) && (includeRankingMetadata || !h.title.endsWith(" · file")))] }
                : { key, hits: baseQ.length ? baseQ : [leader], coverage: matchedOf.get(bTop) ?? 0, coverageStrong: matchedStrongOf.get(bTop) ?? 0 };
            matchedOf.set(leader, locked.coverage);
            matchedStrongOf.set(leader, locked.coverageStrong);
            lockedKey = key;
            projected = [locked, ...unlockedGroups.filter((g) => g.key !== key)];
        }
    }
    if (!fileTopLock || !fileFirst || includeRankingMetadata) return projected;
    const matAll = limit > projected.length;
    return projected.map((g, idx) => {
        if (g.key === lockedKey || (!matAll && idx >= 3)) return g;
        const mat = fileQueueHitsByGroup.get(g.key);
        return mat ? { ...g, hits: mat().filter((h, hi) => hi === 0 || !h.title.endsWith(" · file")) } : g;
    });
}
