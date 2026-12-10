/**
 * Multi-channel BM25F lexical scoring, multi-hop graph neighborhood co-matching,
 * test-to-implementation linking, and opt-in semantic hybrid fusion for `plexer ask`.
 */
import { scopeOf, scopesHereClause, scopesOfGraph } from "../context/scopes.js";
import { linkTestsForGraph } from "../context/test-links.js";
import { isFileLikeNode } from "../util/fs.js";
import { isDependencyPath, isTestPath, pathUnderPrefix, pushMap } from "../util/paths.js";
import { spanRange, spanStart } from "../util/spans.js";
import {
    BM25F_EXACT_IDENT_B, BM25F_EXACT_IDENT_W, BM25F_K1, DEPENDENCY_RANK_FACTOR, DOC_RANK_FACTOR,
    GENERATED_RANK_PENALTY, PROSE_STOPWORDS, RAW_FILE_NAME_RE, TEST_RANK_PENALTY,
    buildSymbolDocRecord, cachedGenPath, cachedTestPath, computeBm25fTermScore, computeFallbackCorpusIdf,
    countFallbackFieldIdf, createLayeredMapView, fastTermCount, getBareSymbolNameLower, getOrCacheFallbackAvgLens,
    getSqliteEdgeList, graphEdgeCount, hasLazyUnloadedEdges, hasTerm, hydrateFallbackLiteralsForQuery,
    matchedIdfShare, normalizedQueryWeights, prepareLexicalSymbolDocs, strongShare,
} from "./corpus.js";
import { scanMarkdownDocNodes } from "./docs-md.js";
import { rankFilesBounded } from "./file-rank.js";
import { fileFirstRoundRobin, roundRobinQueues } from "./file-selection.js";
import { combineComparableScopes, rankScopesAndFuse } from "./fuse.js";
import { personalizedPageRank, personalizedPageRankPrepared, preparePageRankPartitions, preparePageRankTopology } from "./graph-rank.js";
import * as indexFile from "./index-file.js";
import { DEFAULT_SEMANTIC_MODEL, fuseLexicalAndSemanticCandidates, querySemanticCandidates } from "./semantic.js";
import { stemCounts, stemToken, tokenize, tokenizeExact } from "./tokenize.js";

const { counts, extractLiterals, queryAskPostings, queryAskPostingsFast } = indexFile;
const GRAPH_WEIGHT = 0.5;
const RESCUE_FLOOR = 0.15;
const EMPTY_TF_MAP = new Map();
const EMPTY_TERM_SET = new Set();
const ALL_CHANS = ["name", "path", "sig", "summary", "literals", "body", "stem", "exact_ident"];
const CALLER_INTENT_RE = /\b(calling|callers?|invoking|calls?\s+into)\b/i;
const CO_MATCH_EDGE_RELS = new Set(["calls", "interface_dispatch", "implements", "overrides", "reexports", "imports", "instantiates"]);
const COMPACT_EDGE_OUT_RELS = new Set(["calls", "interface_dispatch", "reexports", "implements"]);
const COMPACT_EDGE_IN_RELS = new Set(["calls", "interface_dispatch", "references", "reexports"]);
const DELEGATED_CALLEE_RE = /\b(?:via|using|through|calling|invoking|wraps?|delegat(?:es?|ing)\s+to)\s+[`'"]?([A-Za-z_][A-Za-z0-9_]{3,})/gi;
const COMPOUND_STEM_TARGETS = new Set(["variabl", "integ", "integer", "unsign", "sign", "bit", "binary", "width", "coordin", "fram", "modify", "time", "property"]);
const DEP_MARKER_SEGMENT_RE = /^(?:vendor|third_party|third-party|external|submodules|packages|serverpackages|devpackages|robloxpackages|roblox_packages|luau_packages|_index)$/i;
const GENERIC_DEP_SUBSEGMENTS = new Set(["src", "lib", "libs", "dist", "build", "core", "ui", "init", "index", "types", "util", "utils"]);

const pathLexCache = new Map();
const DEP_CANDIDATES_CACHE = new Map();
let fastPhase1ScoreBuf = new Float64Array(0);
let fastPhase1SeenBuf = new Uint8Array(0);
let fastPhase1Touched = new Int32Array(4096);
let topKHeapIds = new Int32Array(0);
let topKHeapScores = new Float64Array(0);
let packedSelectMaskBuf = new Uint8Array(0);
let packedSelectSortedBuf = new Int32Array(0);

export const sameHit = (a, b) => a.kind === b.kind && a.pointer === b.pointer && a.title === b.title;
const hasMaterializedProp = (obj, prop) => Boolean(obj && Object.getOwnPropertyDescriptor(obj, prop)?.get === undefined && obj[prop]);

function applyLexicalCompoundBoosts(cand, out, qState) {
    const { n, baseNameLower, fileStemLower, ownerLower } = cand;
    let nameScore = out.nameHintScore, pathScore = out.pathHintScore;
    const { matchedInName, matchedInPath, matchedCount } = out;
    let exactCompoundName = false;
    const fl = isFileLikeNode(n);
    if (nameScore > 0 && !fl) {
        if (matchedInName >= 2) {
            const corrob = qState.qLen < 5 || matchedCount > matchedInName || matchedInPath > 0 || (matchedInName >= 3 && matchedInName * 2 >= qState.qLen);
            nameScore *= 1 + (corrob ? 0.35 : 0.12) * Math.min(3, matchedInName - 1);
        }
        if (qState.rawIdentifiers.size > 0) {
            const bare = getBareSymbolNameLower(n.name);
            const isQual = Boolean((ownerLower && qState.rawIdentifiers.has(`${ownerLower}.${bare}`)) || (fileStemLower && qState.rawIdentifiers.has(`${fileStemLower}.${bare}`)));
            if (isQual || (bare.length >= 4 && qState.rawIdentifiers.has(bare))) {
                const isSingleTok = tokenize(bare).length === 1;
                const isCodeIdent = !isSingleTok || Boolean(qState.identLikeWords?.has(bare));
                exactCompoundName = isQual || matchedInName >= 2 || (isSingleTok && isCodeIdent && (qState.qLen <= 3 || matchedCount * 2 >= qState.qLen));
                nameScore *= isQual ? 2.15 : exactCompoundName ? 1.65 : isCodeIdent ? 1.25 : 1.08;
                if (!qState.wantsErrorType && bare.endsWith("error") && (matchedInName >= 3 || (matchedInName >= 2 && n.kind === "class" && qState.qLen >= 8))) nameScore *= 0.62;
            }
        }
    }
    if (pathScore > 0) {
        if (matchedInPath >= 2) pathScore *= 1 + 0.25 * Math.min(2, matchedInPath - 1);
        if (baseNameLower) {
            if (qState.rawFileNames.has(baseNameLower)) { pathScore *= 4.0; exactCompoundName = true; }
            else if (qState.rawIdentifiers.size > 0) {
                const dot = baseNameLower.lastIndexOf(".");
                const fileStem = dot >= 0 ? baseNameLower.slice(0, dot) : baseNameLower;
                const stemRoot = stemToken(fileStem);
                if ((fileStem.length >= 4 && qState.rawIdentifiers.has(fileStem)) || (fileStem.length >= 3 && stemRoot.length >= 3 && Boolean(qState.qStems?.includes(stemRoot)))) {
                    const bareLow = n.name.toLowerCase();
                    const isPrimary = !fl
                        ? (bareLow === fileStem || (stemRoot.length >= 4 && stemToken(bareLow) === stemRoot))
                        : (matchedInPath >= 1 && matchedCount >= 3 && !/[a-z][A-Z]|[._]/.test(qState.query));
                    if (isPrimary && fl) nameScore *= 1.5;
                    pathScore *= isPrimary ? 2.1 : 1.25;
                    if (fileStem.length >= 4 && isPrimary && matchedCount >= 3) exactCompoundName = true;
                }
            }
        }
    }
    return { nameScore, pathScore, exactCompoundName };
}

function recordLexMatch(matchState, term, isStrong) {
    if (!matchState) return;
    (matchState.matched ??= new Set()).add(term);
    if (isStrong) (matchState.strong ??= new Set()).add(term);
}

const lexScoreScratch = {
    fl: false, effBodyLen: 0, matchState: null,
    fieldScoreTotal: 0, nameHintScore: 0, pathHintScore: 0, matchedCount: 0, matchedIdf: 0,
    matchedInName: 0, matchedInPath: 0, matchedInSig: 0, matchedInSummary: 0,
    hasLiteralAnchor: false, literalScore: 0,
    hasExactIdentAnchor: false, matchedDelegatedInBody: false, exactIdentScore: 0,
};

function resetLexScoreScratch(cand, ctx) {
    const out = lexScoreScratch;
    const fl = isFileLikeNode(cand.n);
    const avgBody = ctx.avgLens.body ?? 1;
    out.fl = fl;
    out.effBodyLen = fl
        ? Math.max(avgBody * 0.85, Math.min(cand.fieldLens.body * 0.35, 420))
        : Math.max(cand.fieldLens.body, avgBody * 0.85, (cand.spanLines ?? 1) * 3.5);
    out.matchState = ctx.fileComplement ? { matched: null, strong: null } : null;
    out.fieldScoreTotal = 0; out.nameHintScore = 0; out.pathHintScore = 0; out.matchedCount = 0; out.matchedIdf = 0;
    out.matchedInName = 0; out.matchedInPath = 0; out.matchedInSig = 0; out.matchedInSummary = 0;
    out.hasLiteralAnchor = false; out.literalScore = 0;
    out.hasExactIdentAnchor = false; out.matchedDelegatedInBody = false; out.exactIdentScore = 0;
    return out;
}

function matchesSingleWordOwner(ownerLower, t, alt, stem) {
    return ownerLower === t || ownerLower === alt || Boolean(stem && ownerLower === stem) || (t.length >= 4 && ownerLower.endsWith(t));
}

function pathHintWeight(dirOnly, inFileStem, nTf) {
    if (dirOnly) return 0.55;
    if (!inFileStem && nTf === 0) return 0.85;
    return nTf > 0 ? 1.1 : 2;
}

function scoreLexicalQueryTerms(cand, ctx, out) {
    const { qState, avgLens } = ctx;
    const { fieldLens, fileStemLower, ownerLower, singleWordMethod } = cand;
    const { qTerms, qAlts, qStems, qIdfs, qLen } = qState;
    const isIndexFile = cand.isIndexFile ?? /^(?:init|index|mod)$/.test(fileStemLower);
    for (let i = 0; i < qLen; i++) {
        const t = qTerms[i], alt = qAlts[i], stem = qStems[i], wIdf = qIdfs[i];
        const rawNTf = cand.getFieldTf("name", t, alt, stem);
        const nTf = rawNTf || (singleWordMethod && matchesSingleWordOwner(ownerLower, t, alt, stem) ? 0.85 : 0);
        const pTf = cand.getFieldTf("path", t, alt, stem), sTf = cand.getFieldTf("sig", t, alt, stem);
        const sumTf = cand.getFieldTf("summary", t, alt, stem), bTf = cand.getFieldTf("body", t, alt, stem);
        if (nTf === 0 && pTf === 0 && sTf === 0 && sumTf === 0 && bTf === 0) continue;
        const inFileStem = isIndexFile || fileStemLower.includes(t) || Boolean(stem && fileStemLower.includes(stem));
        const dirOnly = pTf > 0 && nTf === 0 && sTf === 0 && sumTf === 0 && bTf === 0 && !inFileStem;
        const w = dirOnly ? 0.45 : 1;
        out.matchedCount += w; out.matchedIdf += wIdf * w;
        if (nTf > 0) { out.matchedInName++; out.nameHintScore += Math.min(1, nTf) * 3 * wIdf; }
        if (pTf > 0) {
            if (inFileStem) out.matchedInPath++;
            out.pathHintScore += Math.min(1, pTf) * pathHintWeight(dirOnly, inFileStem, nTf) * wIdf;
        }
        if (sTf > 0) out.matchedInSig++;
        if (sumTf > 0) out.matchedInSummary++;
        const weightedPTf = pTf > 0 ? pTf * (dirOnly ? 0.45 : inFileStem ? 1.15 : 0.85) : 0;
        out.fieldScoreTotal += computeBm25fTermScore(nTf, weightedPTf, sTf, sumTf, 0, bTf, fieldLens, out.effBodyLen, avgLens, wIdf);
        recordLexMatch(out.matchState, t, nTf > 0 && !out.fl);
    }
}

function scoreLexicalLiterals(cand, ctx, out) {
    const { qLiterals, qLiteralIdfs } = ctx.qState;
    let literalScore = 0, litMatched = 0;
    for (let i = 0; i < qLiterals.length; i++) {
        const lTf = cand.getFieldTf("literals", qLiterals[i], null, null);
        if (lTf <= 0) continue;
        out.hasLiteralAnchor = true; litMatched++;
        literalScore += computeBm25fTermScore(0, 0, 0, 0, lTf * 1.4, 0, cand.fieldLens, out.effBodyLen, ctx.avgLens, qLiteralIdfs[i]);
        recordLexMatch(out.matchState, qLiterals[i], true);
    }
    if (litMatched > 0 && !out.fl) {
        literalScore = Math.max(literalScore, 3.6 * (litMatched / Math.max(1, qLiterals.length))) + literalScore * 0.35;
    }
    out.literalScore = literalScore;
}

function scoreLexicalExactIdents(cand, ctx, out) {
    const { qState, avgLens } = ctx;
    const { qTerms, qLen, totalQueryIdf, qActiveExact, qExactIdfs, rawCodeIdents, delegatedCalleeIdents } = qState;
    if (qActiveExact.length > 0) {
        const qTermsSet = (qState.qTermsSet ??= new Set(qTerms));
        const exactNorm = (1 - BM25F_EXACT_IDENT_B) + BM25F_EXACT_IDENT_B * ((cand.fieldLens.exact_ident ?? 0) / Math.max(1, avgLens.exact_ident ?? 1));
        let nameExactReady = false, nameExactSet = null;
        for (let i = 0; i < qActiveExact.length; i++) {
            const ex = qActiveExact[i];
            if (qLen > 0 && qTermsSet.has(ex)) continue;
            const exTf = cand.getFieldTf("exact_ident", ex, null, null, out.effBodyLen);
            if (exTf <= 0) continue;
            if (!nameExactReady) { nameExactReady = true; nameExactSet = out.fl ? null : (cand.nameExact ?? new Set(tokenizeExact(cand.n.name ?? ""))); }
            const inSym = Boolean(nameExactSet?.has(ex)), isDelegated = Boolean(delegatedCalleeIdents?.has(ex));
            const pseudo = BM25F_EXACT_IDENT_W * (exTf / Math.max(0.45, exactNorm)) * (inSym ? 1.85 : 0.45);
            out.exactIdentScore += qExactIdfs[i] * ((pseudo * (BM25F_K1 + 1)) / (pseudo + BM25F_K1));
            if (inSym && !isDelegated) { out.hasExactIdentAnchor = true; out.matchedInName = Math.max(out.matchedInName, 1); recordLexMatch(out.matchState, ex, true); }
            else { if (!inSym && isDelegated) out.matchedDelegatedInBody = true; recordLexMatch(out.matchState, ex, false); }
        }
    }
    if (!out.fl && rawCodeIdents.size > 0) {
        const bareLow = cand.bareLower ?? getBareSymbolNameLower(cand.n.name);
        if (rawCodeIdents.has(bareLow) && !delegatedCalleeIdents?.has(bareLow)) {
            out.hasExactIdentAnchor = true;
            out.exactIdentScore = qLen === 0 ? Math.max(out.exactIdentScore * 1.65, 6.5) : Math.max(out.exactIdentScore * 1.35, totalQueryIdf * 0.2);
            out.matchedInName = Math.max(out.matchedInName, 1);
        }
    }
}

function finalizeLexicalCandidateScore(cand, ctx, out) {
    const { qState, testFactor, rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById } = ctx;
    const { n, proseHeavy, baseNameLower, fileStemLower, ownerLower, nameTokenCount } = cand;
    const { qLen, totalQueryIdf, rawFileNames, wantsDocs } = qState;
    if (out.matchedCount === 0 && out.literalScore === 0 && out.exactIdentScore === 0) return null;
    const hasIdentMatch = out.matchedInName > 0 || out.matchedInPath > 0 || out.matchedInSig > 0 || out.hasLiteralAnchor || out.hasExactIdentAnchor;
    let fieldScoreTotal = out.fieldScoreTotal;
    if (!hasIdentMatch && proseHeavy) {
        fieldScoreTotal = Math.min(fieldScoreTotal * 0.3, (totalQueryIdf / Math.max(1, qLen)) * 1.8);
        if (!out.fl && out.matchState) out.matchState.matched = null;
    }
    const boosted = applyLexicalCompoundBoosts(cand, out, qState);
    const nameMult = out.nameHintScore > 0 ? boosted.nameScore / out.nameHintScore : 1;
    const pathMult = out.pathHintScore > 0 ? boosted.pathScore / out.pathHintScore : 1;
    const hintMult = out.nameHintScore > 0 || out.pathHintScore > 0 ? Math.max(1, nameMult * 0.65 + pathMult * 0.35) : 1;
    let raw = fieldScoreTotal * hintMult + out.literalScore + out.exactIdentScore;
    if (!out.fl) {
        if (nameTokenCount >= 2 && out.matchedInName >= nameTokenCount && out.matchedCount > out.matchedInName) raw *= 1.25;
        if (out.matchedInName === 0 && out.matchedInPath >= 1 && out.matchedInSummary >= 2) raw *= 1.45;
        if (out.matchedDelegatedInBody && out.matchedCount >= 3) raw *= 1.30;
    }
    if (qLen >= 2) {
        const rawCov = 0.5 * (out.matchedCount / qLen) + 0.5 * (out.matchedIdf / totalQueryIdf);
        const cov = (boosted.exactCompoundName || out.hasLiteralAnchor || out.hasExactIdentAnchor) ? Math.max(rawCov, 0.72) : rawCov;
        raw *= 0.2 + 0.8 * Math.pow(cov, 1.35);
    } else if (qLen === 1 && out.hasLiteralAnchor && out.exactIdentScore > 0) raw *= 1.15;
    const total = raw * testFactor(n.path, n) * (n.kind === "doc" && !wantsDocs ? DOC_RANK_FACTOR : 1);
    if (total <= 0) return null;
    if (out.matchState) {
        rawLexicalById.set(n.id, total);
        if (out.matchState.matched) matchedTermsById.set(n.id, out.matchState.matched);
        if (out.matchState.strong) matchedStrongTermsById.set(n.id, out.matchState.strong);
    }
    anchorInfoById.set(n.id, {
        hasFileMatch: rawFileNames.has(baseNameLower), hasLiteralAnchor: out.hasLiteralAnchor, hasExactIdentAnchor: out.hasExactIdentAnchor,
        hasIdentMatch,
        hasStrongAnchor: out.hasLiteralAnchor || out.hasExactIdentAnchor || boosted.exactCompoundName || (out.matchedInName >= 1 && out.matchedInName >= Math.min(2, Math.max(1, qLen))),
    });
    return total;
}

function scoreLexicalCandidate(cand, ctx) {
    const out = resetLexScoreScratch(cand, ctx);
    scoreLexicalQueryTerms(cand, ctx, out);
    scoreLexicalLiterals(cand, ctx, out);
    scoreLexicalExactIdents(cand, ctx, out);
    const total = finalizeLexicalCandidateScore(cand, ctx, out);
    out.matchState = null;
    return total;
}

function scoreLexicalSymbolDocs(docs, ctx) {
    const out = new Map();
    for (const d of docs) {
        const total = scoreLexicalCandidate({
            n: d.n, fieldLens: d.fieldLens, nameTokenCount: d.name.size, spanLines: d.spanLines, proseHeavy: d.proseHeavy,
            baseNameLower: d.baseNameLower, fileStemLower: d.fileStemLower, ownerLower: d.ownerLower, singleWordMethod: d.singleWordMethod, nameExact: d.nameExact,
            getFieldTf(chan, t, alt, stem, effBodyLen) {
                if (chan === "literals") return d.literals.get(t) ?? 0;
                if (chan === "exact_ident") {
                    const ex = d.exactIdent.get(t) ?? 0;
                    if (ex > 0) return ex;
                    if (!PROSE_STOPWORDS.has(t)) {
                        const bt = d.body.get(t) ?? 0;
                        if (bt > 0) return bt / Math.max(1, effBodyLen ? (0.25 + 0.75 * (effBodyLen / Math.max(1, ctx.avgLens.body ?? 1))) : 1);
                    }
                    return 0;
                }
                return d[chan] ? fastTermCount(d[chan], d[`${chan}Stems`], t, alt, stem) : 0;
            },
        }, ctx);
        if (total !== null) out.set(d.n.id, total);
    }
    return out;
}

function appendLexicalFileQueueGroup(ctx, file, leaderScore, scoreFor, scopeFor) {
    const { includeRankingMetadata, makeSymbolHit, baselineHitById, fileQueueHitsByGroup, baselineQueueHitsByGroup, fileGroups, symbolHits } = ctx;
    const firstNonFile = !includeRankingMetadata && isFileLikeNode(file.queue[0]) ? file.queue.find((m) => !isFileLikeNode(m)) : null;
    const effQueue = firstNonFile ? [firstNonFile, ...file.queue.filter((m) => !isFileLikeNode(m) && m.id !== firstNonFile.id)] : file.queue;
    const materializeFileQueue = () => effQueue.flatMap((member, index) => {
        if (includeRankingMetadata && index > 0) { const bh = baselineHitById.get(member.id); if (bh) return [bh]; }
        const hit = makeSymbolHit(member.id, index === 0 ? leaderScore : scoreFor(member), scopeFor?.(member.id));
        return hit ? [hit] : [];
    });
    const materializeBaselineQueue = () => effQueue.flatMap((m) => { const h = makeSymbolHit(m.id, scoreFor(m), scopeFor?.(m.id)); return h ? [h] : []; });
    const hits = includeRankingMetadata ? materializeFileQueue() : (effQueue[0] ? [makeSymbolHit(effQueue[0].id, leaderScore, scopeFor?.(effQueue[0].id))].filter(Boolean) : []);
    if (!hits.length) return;
    const group = { key: `file:${file.file}`, hits, coverage: file.unionCoverage, coverageStrong: file.unionStrongCoverage };
    fileQueueHitsByGroup.set(group.key, materializeFileQueue);
    baselineQueueHitsByGroup.set(group.key, materializeBaselineQueue);
    fileGroups.push(group);
    symbolHits.push(hits[0]);
}

function getOrBuildMultiScopeCache(corpus, graph, inPrefix, hydratedById, symbolDocs, scopes) {
    const edgeLen = graph ? graphEdgeCount(graph) : 0;
    if (!symbolDocs.length && graph) {
        const cached = graph._multiScopeGraphCache;
        if (!inPrefix && cached?.nodeLen === graph.nodes.length && cached?.edgeLen === edgeLen) {
            return { byScope: new Map(), scopeById: cached.scopeById, pageRankByScope: cached.pageRankByScope };
        }
        const scopeById = new Map();
        for (const n of graph.nodes) if (n.path && (!inPrefix || pathUnderPrefix(n.path, inPrefix))) scopeById.set(n.id, scopeOf(n.path, scopes).prefix);
        let pageRankByScope;
        if (!inPrefix) {
            pageRankByScope = preparePageRankPartitions(graph, (id) => scopeById.get(id));
            Object.defineProperty(graph, "_multiScopeGraphCache", { value: { nodeLen: graph.nodes.length, edgeLen, scopeById, pageRankByScope }, enumerable: false, configurable: true, writable: true });
        }
        return { byScope: new Map(), scopeById, pageRankByScope };
    }
    if (!inPrefix && graph && hydratedById && graph._multiScopeCache?.askIndex === corpus.askIndex && graph._multiScopeCache?.edgeLen === edgeLen) return graph._multiScopeCache;
    const byScope = new Map(), scopeById = new Map();
    for (const d of symbolDocs) { const s = scopeOf(d.n.path, scopes).prefix; scopeById.set(d.n.id, s); pushMap(byScope, s, d); }
    let pageRankByScope;
    if (!inPrefix && graph && hydratedById) {
        pageRankByScope = preparePageRankPartitions(graph, (id) => scopeById.get(id));
        Object.defineProperty(graph, "_multiScopeCache", { value: { askIndex: corpus.askIndex, edgeLen, byScope, scopeById, pageRankByScope }, enumerable: false, configurable: true, writable: true });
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

function rankMultiScopeLexical(ctx, scopes) {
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
    if (!cache || cache.edgeLen !== edgeLen) {
        cache = { edgeLen, inMap: new Map(), outMap: new Map() };
        Object.defineProperty(graph, "_incidentEdgeNodeCache", { value: cache, enumerable: false, configurable: true, writable: true });
    }
    return cache;
}

function prefillIncidentCacheForIds(graph, ids) {
    if (!graph || !ids?.length || hasMaterializedProp(graph, "_inEdges") || hasLazyUnloadedEdges(graph)) return;
    const cache = getOrBuildIncidentCache(graph), want = new Set();
    for (const id of ids) if (id && !cache.inMap.has(id)) { want.add(id); cache.inMap.set(id, []); cache.outMap.set(id, []); }
    if (!want.size) return;
    for (const e of graph.edges ?? []) {
        if (want.has(e.target)) cache.inMap.get(e.target).push(e);
        if (want.has(e.source)) cache.outMap.get(e.source).push(e);
    }
}

function getIncidentEdgeLists(nodeId, graph) {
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

function applyNeighborhoodAndTestLinking(singleCandidates, ctx) {
    if (!singleCandidates.length || !ctx.graph) return singleCandidates;
    const { graph, byId, testFactor, qState, wantsTests, anchorInfoById, matchedTermsById } = ctx;
    const hasCallerIntent = CALLER_INTENT_RE.test(qState.query);
    const sortedSeeds = [...singleCandidates].sort((a, b) => b.baseline - a.baseline || a.id.localeCompare(b.id));
    if (!hasCallerIntent && !wantsTests && !sortedSeeds.slice(0, 4).some((s) => isTestPath(s.n.path))) return singleCandidates;
    const byCandId = new Map(singleCandidates.map((c) => [c.id, c]));
    const addLinked = (node, boostCap, boostFrac, gFrac, baseCap, baseFrac, seedBase) => {
        const existing = byCandId.get(node.id);
        if (existing) { existing.baseline += Math.min(boostCap, seedBase * boostFrac); return; }
        const rf = testFactor(node.path, node);
        const rec = { id: node.id, n: node, lexical: 0, graph: seedBase * gFrac, rankFactor: rf, baseline: Math.min(baseCap, seedBase * baseFrac) * rf };
        byCandId.set(node.id, rec);
        singleCandidates.push(rec);
    };
    for (let i = 0, cap = Math.min(hasCallerIntent ? 10 : 4, sortedSeeds.length); i < cap; i++) {
        const seed = sortedSeeds[i];
        if (hasCallerIntent && anchorInfoById.get(seed.id)?.hasStrongAnchor) {
            const seedMatched = matchedTermsById.get(seed.id)?.size ?? 0;
            for (const e of getSingleDirectionEdgeList(seed.id, graph, false)) {
                if (!CO_MATCH_EDGE_RELS.has(e.relation)) continue;
                const cc = byCandId.get(e.source);
                if (!cc || cc.lexical <= 0 || (!wantsTests && isTestPath(cc.n.path)) || (matchedTermsById.get(cc.id)?.size ?? 0) <= seedMatched) continue;
                let nb = cc.baseline + Math.min(0.42, seed.baseline * 0.48);
                if (!isFileLikeNode(cc.n)) { nb = Math.max(nb, seed.baseline * 1.15); cc.lexical = Math.max(cc.lexical, seed.lexical * 1.15); }
                cc.baseline = nb;
            }
        }
        const isTestNode = isTestPath(seed.n.path);
        if (isTestNode && !wantsTests && i < 4) {
            for (const e of getSingleDirectionEdgeList(seed.id, graph, true)) {
                if (e.relation !== "calls" && e.relation !== "references" && e.relation !== "imports" && e.relation !== "instantiates") continue;
                const tn = byId.get(e.target);
                if (tn && !isFileLikeNode(tn) && !isTestPath(tn.path)) addLinked(tn, 0.28, 0.4, 0.45, 0.58, 0.55, seed.baseline);
            }
        } else if (wantsTests && !isTestNode && i < 4) {
            let linkedTests = [];
            if (!hasLazyUnloadedEdges(graph) && graph.nodes.length <= 8000) {
                linkedTests = (graph._testLinks ??= linkTestsForGraph(graph)).testsForSymbol(seed.id, seed.n.path, false) ?? [];
            } else {
                for (const e of getSingleDirectionEdgeList(seed.id, graph, false)) {
                    const sn = byId.get(e.source);
                    if (sn && isTestPath(sn.path)) linkedTests.push(sn);
                }
            }
            for (const tn of linkedTests.slice(0, 6)) addLinked(tn, 0.32, 0.38, 0.4, 0.55, 0.52, seed.baseline);
        }
    }
    let maxB = 0, maxL = 0;
    for (const c of singleCandidates) { if (c.baseline > maxB) maxB = c.baseline; if (c.lexical > maxL) maxL = c.lexical; }
    if (maxB > 0 || maxL > 1) for (const c of singleCandidates) { if (maxB > 0) c.baseline /= maxB; if (maxL > 1) c.lexical /= maxL; }
    return singleCandidates;
}

function getOrBuildInPrefixTopology(graph, inPrefix, byId) {
    const edgeLen = graphEdgeCount(graph);
    let cache = graph._inPrefixCsrCache;
    if (!cache || cache.nodeLen !== graph.nodes.length || cache.edgeLen !== edgeLen) {
        cache = { nodeLen: graph.nodes.length, edgeLen, byPrefix: new Map() };
        Object.defineProperty(graph, "_inPrefixCsrCache", { value: cache, enumerable: false, configurable: true, writable: true });
    }
    const hit = cache.byPrefix.get(inPrefix);
    if (hit) { cache.byPrefix.delete(inPrefix); cache.byPrefix.set(inPrefix, hit); return hit; }
    const topo = preparePageRankTopology(graph, (id) => pathUnderPrefix(byId.get(id)?.path ?? "", inPrefix));
    if (cache.byPrefix.size >= 8) cache.byPrefix.delete(cache.byPrefix.keys().next().value);
    cache.byPrefix.set(inPrefix, topo);
    return topo;
}

function rankSingleScopeLexical(ctx, limit = 8) {
    const { symbolDocs, sqliteAllLex, graphRank, graph, inPrefix, byId, testFactor, fileComplement, toFileCandidate, fileQueryWeights, needsFileQueues, includeRankingMetadata, makeSymbolHit, baselineSymbolHits, baselineHitById, idOfHit, symbolHits } = ctx;
    const lex = sqliteAllLex ?? scoreLexicalSymbolDocs(symbolDocs, ctx);
    let pr = new Map();
    if (graphRank && graph && lex.size > 0) {
        const seeds = selectTopPprSeeds(lex);
        pr = inPrefix ? personalizedPageRankPrepared(getOrBuildInPrefixTopology(graph, inPrefix, byId), seeds, { rescueFloor: RESCUE_FLOOR }) : personalizedPageRank(graph, seeds, { rescueFloor: RESCUE_FLOOR });
    }
    let maxLex = 0;
    for (const total of lex.values()) if (total > maxLex) maxLex = total;
    const candIds = new Set(lex.keys());
    for (const [id, p] of pr) if (p >= RESCUE_FLOOR) candIds.add(id);
    let singleCands = [], maxBase = 0;
    for (const id of candIds) {
        const n = byId.get(id);
        if (!n) continue;
        const lexicalScore = maxLex > 0 ? (lex.get(id) ?? 0) / maxLex : 0, graphScore = pr.get(id) ?? 0, rankFactor = testFactor(n.path, n);
        const baseline = (lexicalScore + GRAPH_WEIGHT * graphScore) * rankFactor;
        if (baseline > 0) { singleCands.push({ id, n, lexical: lexicalScore, graph: graphScore, rankFactor, baseline }); if (baseline > maxBase) maxBase = baseline; }
    }
    if (maxBase > 0) for (const c of singleCands) c.baseline /= maxBase;
    singleCands = applyNeighborhoodAndTestLinking(singleCands, ctx);
    if (ctx.semanticCandidates?.length) singleCands = fuseLexicalAndSemanticCandidates(singleCands, ctx.semanticCandidates, byId, testFactor, { ...ctx.askOpts, inPrefix });
    const candById = fileComplement ? new Map(singleCands.map((c) => [c.id, c])) : undefined;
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
            const c = candById?.get(f.representative.id);
            const hit = c ? makeSymbolHit(c.id, maxFileScore > 0 ? f.score / maxFileScore : f.score) : null;
            if (hit) symbolHits.push(hit);
        }
    } else {
        for (const c of singleCands) { const hit = makeSymbolHit(c.id, c.baseline); if (hit) symbolHits.push(hit); }
    }
}

function applyFileTopLockAndProjectGroups(ctx, unlockedGroups, baselineScored, limit) {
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

class LazyHitShareMap extends Map {
    constructor(compute) { super(); this._compute = compute; }
    get(hit) { return super.has(hit) ? super.get(hit) : (hit && this._compute ? this._compute(hit) : undefined); }
}

function createLexicalSymbolHitMaker({ byId, getDoc, q, effQ, idf, dfltIdf, qStemOf, matchedOf, matchedStrongOf, selectionGroupOf, idOfHit }) {
    const hitCache = new Map(), baseOfHit = new WeakMap(), useExact = q.size === 0 && effQ.size > 0;
    const computeHitShares = (hit, wantStrong) => {
        const base = baseOfHit.get(hit);
        if (!base) return undefined;
        if (!base.sharesReady) {
            base.sharesReady = true;
            const d = getDoc(base.id);
            if (d) {
                if (useExact) {
                    const exName = counts(tokenizeExact(base.n.name ?? ""));
                    base.matched = matchedIdfShare(effQ, [d.exactIdent ?? EMPTY_TF_MAP, d.literals ?? EMPTY_TF_MAP, d.name, d.path], idf, dfltIdf);
                    base.matchedStrong = isFileLikeNode(base.n) ? 0 : matchedIdfShare(effQ, [exName, d.literals ?? EMPTY_TF_MAP, d.name], idf, dfltIdf);
                } else {
                    base.matched = matchedIdfShare(q, [d.name, d.path, d.sig ?? EMPTY_TF_MAP, d.summary ?? EMPTY_TF_MAP, d.literals ?? EMPTY_TF_MAP, d.body], idf, dfltIdf, [d.nameStems, d.pathStems, d.sigStems ?? EMPTY_TF_MAP, d.summaryStems ?? EMPTY_TF_MAP, undefined, d.bodyStems], qStemOf);
                    base.matchedStrong = strongShare(q, base.n, d, idf, dfltIdf, qStemOf);
                }
            }
        }
        matchedOf.set(hit, base.matched); matchedStrongOf.set(hit, base.matchedStrong);
        return wantStrong ? base.matchedStrong : base.matched;
    };
    matchedOf._compute = (h) => computeHitShares(h, false);
    matchedStrongOf._compute = (h) => computeHitShares(h, true);
    return (id, score, scope) => {
        let base = hitCache.get(id);
        if (!base) {
            const n = byId.get(id);
            if (!n) return null;
            base = { id, n, title: `${n.name} · ${n.kind}`, pointer: n.span && (!isFileLikeNode(n) || n.kind === "doc") ? `${n.path}:${n.span}` : n.path, snippet: n.summary?.split("\n")[0].trim() || n.signature || "", sharesReady: false, matched: 0, matchedStrong: 0, group: `file:${n.path}` };
            hitCache.set(id, base);
        }
        const hit = { kind: "symbol", title: base.title, pointer: base.pointer, snippet: base.snippet, score, ...(scope === undefined ? {} : { scope }) };
        baseOfHit.set(hit, base); selectionGroupOf.set(hit, base.group); idOfHit.set(hit, id);
        return hit;
    };
}

function getOrCreatePathLexEntry(rawPath) {
    const key = rawPath ?? "";
    let entry = pathLexCache.get(key);
    if (entry !== undefined) return entry;
    const rawPathLower = key.toLowerCase();
    const slash = key.lastIndexOf("/"), baseNameLower = (slash >= 0 ? rawPathLower.slice(slash + 1) : rawPathLower);
    const dot = baseNameLower.lastIndexOf("."), fileStemLower = dot >= 0 ? baseNameLower.slice(0, dot) : baseNameLower;
    entry = { rawPath: key, rawPathLower, baseNameLower, fileStemLower, isIndexFile: /^(?:init|index|mod)$/.test(fileStemLower), pathBag: null, pathStems: null };
    if (pathLexCache.size >= 4096) pathLexCache.clear();
    pathLexCache.set(key, entry);
    return entry;
}

class SqliteDocLexStatic {
    constructor(docMeta, normSpan, node, owner) {
        const pe = getOrCreatePathLexEntry(docMeta.path), sp = spanRange(normSpan);
        this._docMeta = docMeta; this._pathEntry = pe; this.normSpan = normSpan; this.owner = owner;
        this.baseNameLower = pe.baseNameLower; this.fileStemLower = pe.fileStemLower; this.isIndexFile = pe.isIndexFile;
        this.ownerLower = owner ? owner.toLowerCase() : "";
        this.bareLower = getBareSymbolNameLower(docMeta.name ?? "");
        this.spanLines = sp ? sp.end - sp.start + 1 : 1;
        this.singleWordMethod = Boolean(this.ownerLower && !node.name.includes("_") && !/[A-Z]/.test(node.name.slice(1)));
        this._nameLower = this._sigLower = this._sumLower = this._nameBag = this._sigBag = this._sumBag = this._nameStems = this._sigStems = this._sumStems = this._fLens = null;
        this._nameExact = undefined;
    }
    get nameBag() { return (this._nameBag ??= counts(tokenize(this._docMeta.name ?? ""))); }
    get pathBag() { return (this._pathEntry.pathBag ??= counts(tokenize(this._pathEntry.rawPath))); }
    get sigBag() { return (this._sigBag ??= counts(tokenize(this._docMeta.signature ?? ""))); }
    get sumBag() { return (this._sumBag ??= counts(tokenize(this._docMeta.summary ?? ""))); }
    get nameStems() { return (this._nameStems ??= stemCounts(this.nameBag)); }
    get pathStems() { return (this._pathEntry.pathStems ??= stemCounts(this.pathBag)); }
    get sigStems() { return (this._sigStems ??= stemCounts(this.sigBag)); }
    get sumStems() { return (this._sumStems ??= stemCounts(this.sumBag)); }
    get fLens() { return (this._fLens ??= this._docMeta.fieldLens ?? { name: this.nameBag.size, path: this.pathBag.size, sig: this.sigBag.size, summary: this.sumBag.size, literals: 0, body: 1, exact_ident: 1 }); }
    get nameExact() { return this._nameExact !== undefined ? this._nameExact : (this._nameExact = isFileLikeNode(this._docMeta) ? null : new Set(tokenizeExact(this._docMeta.name ?? ""))); }
    get proseHeavy() { return this._docMeta.kind !== "doc" && (this.fLens.body ?? 0) >= 60 && ((this.fLens.body ?? 0) / Math.max(8, this.spanLines) >= 3.5); }
    hasFieldStem(chan, stem) {
        if (this._fLens && (this._fLens[chan] ?? 0) === 0) return false;
        const canPrefixSkip = stem.length >= 4 && !COMPOUND_STEM_TARGETS.has(stem);
        if (chan === "path") {
            const pe = this._pathEntry;
            if (!pe.rawPath) return false;
            let stems = pe.pathStems;
            if (!stems) {
                if (canPrefixSkip && !pe.rawPathLower.includes(stem.slice(0, 3))) return false;
                stems = this.pathStems;
            }
            return stems.has(stem);
        }
        if (chan === "name") {
            const raw = this._docMeta.name;
            if (!raw) return false;
            let stems = this._nameStems;
            if (!stems) {
                if (canPrefixSkip && !(this._nameLower ??= raw.toLowerCase()).includes(stem.slice(0, 3))) return false;
                stems = (this._nameStems = stemCounts(this.nameBag));
            }
            return stems.has(stem);
        }
        if (chan === "sig") {
            const raw = this._docMeta.signature;
            if (!raw) return false;
            let stems = this._sigStems;
            if (!stems) {
                if (canPrefixSkip && !(this._sigLower ??= raw.toLowerCase()).includes(stem.slice(0, 3))) return false;
                stems = (this._sigStems = stemCounts(this.sigBag));
            }
            return stems.has(stem);
        }
        if (chan === "summary") {
            const raw = this._docMeta.summary;
            if (!raw) return false;
            let stems = this._sumStems;
            if (!stems) {
                if (canPrefixSkip && !(this._sumLower ??= raw.toLowerCase()).includes(stem.slice(0, 3))) return false;
                stems = (this._sumStems = stemCounts(this.sumBag));
            }
            return stems.has(stem);
        }
        return false;
    }
}

class SqliteLexCandidate {
    reset(node, lex, docTfs) {
        this.n = node; this._lex = lex; this._docTfs = docTfs;
        if (lex) {
            this.spanLines = lex.spanLines; this.baseNameLower = lex.baseNameLower; this.fileStemLower = lex.fileStemLower;
            this.isIndexFile = lex.isIndexFile; this.ownerLower = lex.ownerLower; this.bareLower = lex.bareLower; this.singleWordMethod = lex.singleWordMethod;
        }
    }
    get fieldLens() { return this._lex.fLens; }
    get nameTokenCount() { return this._lex.fLens.name ?? this._lex.nameBag.size; }
    get proseHeavy() { return this._lex.proseHeavy; }
    get nameExact() { return this._lex.nameExact; }
    getFieldTf(chan, t, alt, stem) {
        const docTfs = this._docTfs;
        if (chan === "literals") return docTfs.literals?.get(t) ?? 0;
        if (chan === "exact_ident") return docTfs.exact_ident?.get(t) ?? 0;
        const chanMap = docTfs[chan];
        if (chanMap) {
            const exact = chanMap.get(t);
            if (exact > 0) return exact;
            if (alt) { const p = chanMap.get(alt); if (p > 0) return p * 0.9; }
        }
        if (!stem) return 0;
        if (chan === "body") { const st = docTfs.stem?.get(stem) ?? 0; return st > 0 ? st * 0.85 : 0; }
        return this._lex.hasFieldStem(chan, stem) ? 0.85 : 0;
    }
}

class SqliteDocRecord {
    constructor(lex, docTfs) {
        this._lex = lex;
        this.literals = docTfs.literals ?? EMPTY_TF_MAP; this.body = docTfs.body ?? EMPTY_TF_MAP;
        this.exactIdent = docTfs.exact_ident ?? EMPTY_TF_MAP; this.bodyStems = docTfs.stem ?? EMPTY_TF_MAP;
    }
    get name() { return this._lex.nameBag; }
    get path() { return this._lex.pathBag; }
    get sig() { return this._lex.sigBag; }
    get summary() { return this._lex.sumBag; }
    get nameStems() { return this._lex.nameStems; }
    get pathStems() { return this._lex.pathStems; }
    get sigStems() { return this._lex.sigStems; }
    get summaryStems() { return this._lex.sumStems; }
}

function pushTouchedDocId(touchedCount, docId) {
    if (touchedCount >= fastPhase1Touched.length) {
        const grown = new Int32Array(fastPhase1Touched.length * 2);
        grown.set(fastPhase1Touched);
        fastPhase1Touched = grown;
    }
    fastPhase1Touched[touchedCount] = docId;
    return touchedCount + 1;
}

function accumulatePackedChannel(packedMap, term, w, normBase, normSlope, lensArr, avgLen, docTables, touchedCount) {
    const packed = term && packedMap ? packedMap.get(term) : null;
    if (!packed?.length) return touchedCount;
    const { cap, valid } = docTables, invAvg = 1 / Math.max(1, avgLen || 1), k1p1 = BM25F_K1 + 1;
    const seenBuf = fastPhase1SeenBuf, scoreBuf = fastPhase1ScoreBuf;
    let touchedBuf = fastPhase1Touched, tLen = touchedBuf.length;
    for (let i = 0, n = packed.length; i < n; i += 2) {
        const docId = packed[i];
        if (docId <= 0 || docId >= cap || !valid[docId]) continue;
        if (!seenBuf[docId]) {
            seenBuf[docId] = 1;
            if (touchedCount >= tLen) {
                touchedCount = pushTouchedDocId(touchedCount, docId);
                touchedBuf = fastPhase1Touched; tLen = touchedBuf.length;
            } else {
                touchedBuf[touchedCount++] = docId;
            }
        }
        const norm = normBase + normSlope * (lensArr[docId] * invAvg);
        const pseudo = w * (packed[i + 1] / (norm > 0.75 ? norm : 0.75));
        scoreBuf[docId] += (pseudo * k1p1) / (pseudo + BM25F_K1);
    }
    return touchedCount;
}

function siftDownMinTopK(heapIds, heapScores, size, idx) {
    const id = heapIds[idx], s = heapScores[idx], half = size >>> 1;
    while (idx < half) {
        let child = (idx << 1) + 1, cId = heapIds[child], cS = heapScores[child], right = child + 1;
        if (right < size && (heapScores[right] < cS || (heapScores[right] === cS && heapIds[right] > cId))) { child = right; cId = heapIds[right]; cS = heapScores[right]; }
        if (s < cS || (s === cS && id > cId)) break;
        heapIds[idx] = cId; heapScores[idx] = cS; idx = child;
    }
    heapIds[idx] = id; heapScores[idx] = s;
}

function accumulatePackedBody(packed, mult, wIdf, docTables, invBodyAvg, touchedCount) {
    if (!packed?.length) return touchedCount;
    const { cap, valid, lenBody } = docTables, k1p1 = BM25F_K1 + 1, scale = 0.9 * mult;
    for (let i = 0; i < packed.length; i += 2) {
        const docId = packed[i];
        if (docId <= 0 || docId >= cap || !valid[docId]) continue;
        if (!fastPhase1SeenBuf[docId]) { fastPhase1SeenBuf[docId] = 1; touchedCount = pushTouchedDocId(touchedCount, docId); }
        const bNorm = Math.max(0.85, 0.25 + 0.75 * ((lenBody[docId] || 1) * invBodyAvg));
        const pseudo = (scale * packed[i + 1]) / bNorm;
        fastPhase1ScoreBuf[docId] += wIdf * ((pseudo * k1p1) / (pseudo + BM25F_K1));
    }
    return touchedCount;
}

function selectRankedDocIdsFromPacked(postingsData, qState, avgObj, topLimit = 0) {
    const { packedPostings, docTables } = postingsData;
    const { cap, lenName, lenPath, lenSig, lenSummary, lenLiterals, lenExact, pagerank, isDoc } = docTables;
    if (fastPhase1ScoreBuf.length < cap) { const nc = Math.max(cap, 1024); fastPhase1ScoreBuf = new Float64Array(nc); fastPhase1SeenBuf = new Uint8Array(nc); }
    let touchedCount = 0;
    const invBodyAvg = 1 / Math.max(1, avgObj.body || 1);
    const { qTerms, qAlts, qStems, qIdfs, qLiterals, qLiteralIdfs, qActiveExact, qExactIdfs, qLen } = qState;
    for (let qi = 0; qi < qLen; qi++) {
        const t = qTerms[qi], alt = qAlts[qi], stem = qStems[qi], wIdf = qIdfs[qi];
        touchedCount = accumulatePackedChannel(packedPostings.name, t, 5.5 * wIdf, 0.6, 0.4, lenName, avgObj.name, docTables, touchedCount);
        touchedCount = accumulatePackedChannel(packedPostings.path, t, 2.8 * wIdf, 0.5, 0.5, lenPath, avgObj.path, docTables, touchedCount);
        touchedCount = accumulatePackedChannel(packedPostings.sig, t, 2.0 * wIdf, 0.5, 0.5, lenSig, avgObj.sig, docTables, touchedCount);
        touchedCount = accumulatePackedChannel(packedPostings.summary, t, 1.1 * wIdf, 0.4, 0.6, lenSummary, avgObj.summary, docTables, touchedCount);
        if (alt) {
            touchedCount = accumulatePackedChannel(packedPostings.name, alt, 4.95 * wIdf, 0.6, 0.4, lenName, avgObj.name, docTables, touchedCount);
            touchedCount = accumulatePackedChannel(packedPostings.path, alt, 2.5 * wIdf, 0.5, 0.5, lenPath, avgObj.path, docTables, touchedCount);
        }
        touchedCount = accumulatePackedBody(packedPostings.body?.get(t), 1, wIdf, docTables, invBodyAvg, touchedCount);
        if (alt) touchedCount = accumulatePackedBody(packedPostings.body?.get(alt), 0.9, wIdf, docTables, invBodyAvg, touchedCount);
        if (stem) touchedCount = accumulatePackedBody(packedPostings.stem?.get(stem), 0.55, wIdf, docTables, invBodyAvg, touchedCount);
    }
    for (let li = 0; li < qLiterals.length; li++) touchedCount = accumulatePackedChannel(packedPostings.literals, qLiterals[li], 5.8 * qLiteralIdfs[li], 0.5, 0.5, lenLiterals, avgObj.literals, docTables, touchedCount);
    for (let ei = 0; ei < qActiveExact.length; ei++) touchedCount = accumulatePackedChannel(packedPostings.exact_ident, qActiveExact[ei], BM25F_EXACT_IDENT_W * qExactIdfs[ei], 0.65, 0.35, lenExact, avgObj.exact_ident, docTables, touchedCount);
    if (topLimit > 0 && touchedCount > topLimit) {
        if (topKHeapIds.length < topLimit) { topKHeapIds = new Int32Array(topLimit); topKHeapScores = new Float64Array(topLimit); }
        for (let i = 0; i < topLimit; i++) {
            const id = fastPhase1Touched[i];
            topKHeapIds[i] = id;
            topKHeapScores[i] = fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2));
            fastPhase1ScoreBuf[id] = fastPhase1SeenBuf[id] = 0;
        }
        for (let i = (topLimit >>> 1) - 1; i >= 0; i--) siftDownMinTopK(topKHeapIds, topKHeapScores, topLimit, i);
        for (let i = topLimit; i < touchedCount; i++) {
            const id = fastPhase1Touched[i];
            const s = fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2));
            fastPhase1ScoreBuf[id] = fastPhase1SeenBuf[id] = 0;
            if (s > topKHeapScores[0] || (s === topKHeapScores[0] && id < topKHeapIds[0])) { topKHeapIds[0] = id; topKHeapScores[0] = s; siftDownMinTopK(topKHeapIds, topKHeapScores, topLimit, 0); }
        }
        return Array.from({ length: topLimit }, (_, i) => ({ id: topKHeapIds[i], s: topKHeapScores[i] })).sort((a, b) => b.s - a.s || a.id - b.id);
    }
    const cands = new Array(touchedCount);
    for (let i = 0; i < touchedCount; i++) {
        const id = fastPhase1Touched[i];
        cands[i] = { id, s: fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2)) };
        fastPhase1ScoreBuf[id] = fastPhase1SeenBuf[id] = 0;
    }
    if (cands.length > 320) cands.sort((a, b) => b.s - a.s || a.id - b.id);
    return cands;
}

function recordSelectedDocTermTf(tfByDoc, docId, prop, term, tf) {
    let entry = tfByDoc.get(docId);
    if (!entry) tfByDoc.set(docId, (entry = { name: null, path: null, sig: null, summary: null, literals: null, body: null, stem: null, exact_ident: null }));
    (entry[prop] ??= new Map()).set(term, tf);
}

function prepareSelectedDocMask(selectedDocIds, docTablesCap, tfByDoc) {
    const selCount = selectedDocIds.size;
    let maxDocId = docTablesCap;
    if (maxDocId <= 0) for (const id of selectedDocIds.keys()) if (id >= maxDocId) maxDocId = id + 1;
    if (packedSelectMaskBuf.length < maxDocId) packedSelectMaskBuf = new Uint8Array(Math.max(maxDocId, 1024));
    if (packedSelectSortedBuf.length < selCount) packedSelectSortedBuf = new Int32Array(Math.max(selCount, 512));
    const mask = packedSelectMaskBuf, sortedIds = packedSelectSortedBuf.subarray(0, selCount);
    let si = 0;
    for (const id of selectedDocIds.keys()) { sortedIds[si++] = id; if (id >= 0 && id < mask.length) mask[id] = 1; }
    sortedIds.sort();
    return { sortedIds, selCount, minSel: sortedIds[0], maxSel: sortedIds[selCount - 1], mask, bsearchThresh: selCount * 16, tfByDoc };
}

function findPackedLowerBound(packed, pairCount, minSel) {
    let lo = 0, hi = pairCount - 1;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (packed[mid << 1] < minSel) lo = mid + 1;
        else hi = mid;
    }
    return lo << 1;
}

function scanPackedPostingByBinarySearch(packed, sel, prop, term) {
    const { sortedIds, selCount, tfByDoc } = sel;
    const pairCount = packed.length >>> 1;
    const firstId = packed[0], lastId = packed[(pairCount - 1) << 1];
    for (let k = 0, lo = 0; k < selCount && lo < pairCount; k++) {
        const target = sortedIds[k];
        if (target < firstId) continue;
        if (target > lastId) break;
        let hi = pairCount - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1, d = packed[mid << 1];
            if (d < target) lo = mid + 1;
            else if (d > target) hi = mid - 1;
            else { recordSelectedDocTermTf(tfByDoc, target, prop, term, packed[(mid << 1) + 1]); lo = mid + 1; break; }
        }
    }
}

function scanPackedPostingLinear(packed, sel, prop, term) {
    const { minSel, maxSel, mask, tfByDoc } = sel;
    const pairCount = packed.length >>> 1;
    const startIdx = packed[0] < minSel && pairCount >= 32 ? findPackedLowerBound(packed, pairCount, minSel) : 0;
    for (let i = startIdx; i < packed.length; i += 2) {
        const docId = packed[i];
        if (docId > maxSel) break;
        if (docId >= 0 && docId < mask.length && mask[docId]) recordSelectedDocTermTf(tfByDoc, docId, prop, term, packed[i + 1]);
    }
}

function groupPackedPostingsForSelectedDocs(packedPostings, selectedDocIds, docTablesCap = 0) {
    const tfByDoc = new Map();
    if (!packedPostings || !selectedDocIds.size) return tfByDoc;
    const sel = prepareSelectedDocMask(selectedDocIds, docTablesCap, tfByDoc);
    try {
        for (const prop of ALL_CHANS) {
            const chanMap = packedPostings[prop];
            if (!(chanMap instanceof Map) || !chanMap.size) continue;
            for (const [term, packed] of chanMap) {
                const pairCount = packed.length >>> 1;
                if (!pairCount) continue;
                if (packed[(pairCount - 1) << 1] < sel.minSel || packed[0] > sel.maxSel) continue;
                if (pairCount > sel.bsearchThresh) scanPackedPostingByBinarySearch(packed, sel, prop, term);
                else scanPackedPostingLinear(packed, sel, prop, term);
            }
        }
    } finally {
        const { sortedIds, selCount, mask } = sel;
        for (let k = 0; k < selCount; k++) { const id = sortedIds[k]; if (id >= 0 && id < mask.length) mask[id] = 0; }
    }
    return tfByDoc;
}

function populateSqliteQueryIdfs(postingsData, qState) {
    const { docCount, avgLens, df } = postingsData;
    const dfltIdf = Math.log(1 + docCount), idf = new Map();
    const dfVal = (ch, t) => df?.[ch]?.get(t) ?? 0;
    const idfVal = (d) => (d > 0 ? Math.log(1 + docCount / (1 + d)) : dfltIdf);
    qState.qIdfs = qState.qTerms.map((t, i) => {
        const alt = qState.qAlts[i], stem = qState.qStems[i];
        const d = Math.max(dfVal("name", t), dfVal("path", t), dfVal("sig", t), dfVal("summary", t), dfVal("body", t), dfVal("name", alt), dfVal("body", alt), stem ? Math.round(dfVal("stem", stem) * 0.65) : 0);
        const w = idfVal(d); idf.set(t, w); return w;
    });
    qState.totalQueryIdf = qState.qIdfs.reduce((a, w) => a + w, 0) || 1;
    qState.qLiteralIdfs = qState.qLiterals.map((l) => { const w = idfVal(dfVal("literals", l)); idf.set(l, w); return w; });
    qState.qExactIdfs = qState.qActiveExact.map((e) => { const w = idfVal(dfVal("exact_ident", e)); if (!idf.has(e)) idf.set(e, w); return w; });
    const avgObj = { name: Math.max(1, avgLens?.name ?? 1), path: Math.max(1, avgLens?.path ?? 1), sig: Math.max(4, avgLens?.sig ?? 4), summary: Math.max(6, avgLens?.summary ?? 6), literals: Math.max(3, avgLens?.literals ?? 3), body: Math.max(1, avgLens?.body ?? 1), exact_ident: Math.max(8, avgLens?.exact_ident ?? 8) };
    return { idf, dfltIdf, avgObj };
}

function hydrateAdditionalPrefixDocs(postingsData, ranked, kBase, inPrefix, docs) {
    let matched = 0;
    for (const d of docs.values()) if (pathUnderPrefix(d.path, inPrefix)) matched++;
    for (let cursor = kBase; matched < 96 && cursor < ranked.length && cursor < 2400;) {
        const nextEnd = Math.min(ranked.length, cursor + 480);
        for (const [docId, doc] of postingsData.hydrateDocs(ranked.slice(cursor, nextEnd).map((c) => c.id))) {
            docs.set(docId, doc);
            if (pathUnderPrefix(doc.path, inPrefix)) matched++;
        }
        cursor = nextEnd;
    }
}

function hydratePackedSqliteDocs(postingsData, inPrefix, scopes, qState, avgObj) {
    const { docCount } = postingsData;
    const isMultiScope = Boolean(scopes && scopes.length > 1);
    const isMegaSingle = !inPrefix && !isMultiScope && docCount >= 5000;
    const isLargeSingle = !inPrefix && !isMultiScope && docCount >= 2000;
    const isLargeMulti = !inPrefix && isMultiScope && docCount >= 2000;
    const kLimit = isMegaSingle ? 64 : (isLargeSingle ? 96 : (isLargeMulti ? 160 : null));
    const topLimit = inPrefix ? 2400 : (isLargeMulti ? 220 : (isMultiScope ? 450 : (isMegaSingle ? 88 : (isLargeSingle ? 128 : 321))));
    const ranked = selectRankedDocIdsFromPacked(postingsData, qState, avgObj, topLimit);
    const kBase = kLimit ?? (inPrefix ? 480 : (isMultiScope ? 450 : 280));
    let docs;
    if (ranked.length <= kBase + 40) {
        docs = postingsData.hydrateDocs(ranked.map((c) => c.id));
    } else {
        docs = postingsData.hydrateDocs(ranked.slice(0, kBase).map((c) => c.id));
        if (inPrefix) hydrateAdditionalPrefixDocs(postingsData, ranked, kBase, inPrefix, docs);
    }
    return { docs, tfByDoc: groupPackedPostingsForSelectedDocs(postingsData.packedPostings, docs, postingsData.docTables.cap) };
}

function groupUnpackedSqlitePostings(postingsData) {
    const tfByDoc = new Map();
    if (postingsData.postings) {
        for (const prop of ALL_CHANS) {
            const cm = postingsData.postings[prop];
            if (cm instanceof Map) for (const [term, arr] of cm) for (const pair of arr) recordSelectedDocTermTf(tfByDoc, pair[0], prop, term, pair[1]);
        }
    }
    return { docs: postingsData.docs, tfByDoc };
}

function ensureDocNormSpan(dm) {
    let normSpan = dm._normSpan;
    if (normSpan !== undefined) return normSpan;
    normSpan = /^\d+(?:-\d+)?$/.test(String(dm.span ?? "")) ? `L${String(dm.span).replace(/-/, "-L")}` : dm.span;
    if ("_normSpan" in dm) dm._normSpan = normSpan;
    else Object.defineProperty(dm, "_normSpan", { value: normSpan, enumerable: false, configurable: true, writable: true });
    return normSpan;
}

function ensureDocLexStatic(dm, normSpan, node) {
    const owner = node.owner ?? "";
    let lex = dm._lexStatic;
    if (lex && lex.normSpan === normSpan && lex.owner === owner) return lex;
    lex = new SqliteDocLexStatic(dm, normSpan, node, owner);
    if ("_lexStatic" in dm) dm._lexStatic = lex;
    else Object.defineProperty(dm, "_lexStatic", { value: lex, enumerable: false, configurable: true, writable: true });
    return lex;
}

function prepareSqlitePostingsScoring(opts) {
    const {
        postingsData, inPrefix, scopes, baseById, qState, testFactor, fileComplement,
        rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById,
    } = opts;
    const { idf, dfltIdf, avgObj } = populateSqliteQueryIdfs(postingsData, qState);
    const { docs, tfByDoc } = postingsData.packedPostings && postingsData.docTables
        ? hydratePackedSqliteDocs(postingsData, inPrefix, scopes, qState, avgObj)
        : groupUnpackedSqlitePostings(postingsData);
    const extraById = new Map(), extraNodes = [], sqliteLexById = new Map(), sqliteTfsById = new Map(), sqliteRecCache = new Map();
    const sqliteDocById = {
        get(id) {
            let rec = sqliteRecCache.get(id);
            if (rec !== undefined) return rec;
            const lex = sqliteLexById.get(id);
            if (!lex) return undefined;
            sqliteRecCache.set(id, (rec = new SqliteDocRecord(lex, sqliteTfsById.get(id))));
            return rec;
        },
    };
    const sqliteAllLex = new Map();
    const sqliteScoreByScope = scopes && scopes.length > 1 ? new Map() : null;
    const sqliteHasIdentByScope = scopes && scopes.length > 1 ? new Map() : null;
    const scoreCtx = { qState, avgLens: avgObj, testFactor, fileComplement, rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById };
    const cand = new SqliteLexCandidate();
    for (const [docId, docTfs] of tfByDoc) {
        const dm = docs?.get(docId);
        if (!dm || (inPrefix && !pathUnderPrefix(dm.path, inPrefix))) continue;
        const normSpan = ensureDocNormSpan(dm);
        const id = dm.nodeId ?? String(dm.id ?? docId ?? "");
        let node = baseById.get(id) ?? extraById.get(id);
        if (!node) { node = { id, path: dm.path, kind: dm.kind, name: dm.name, span: normSpan, signature: dm.signature, summary: dm.summary, exported: dm.exported }; extraById.set(id, node); extraNodes.push(node); }
        const lex = ensureDocLexStatic(dm, normSpan, node);
        cand.reset(node, lex, docTfs);
        const total = scoreLexicalCandidate(cand, scoreCtx);
        if (total === null) continue;
        sqliteAllLex.set(id, total); sqliteLexById.set(id, lex); sqliteTfsById.set(id, docTfs);
        if (sqliteScoreByScope && scopes) {
            const sc = scopeOf(node.path, scopes).prefix;
            let m = sqliteScoreByScope.get(sc); if (!m) sqliteScoreByScope.set(sc, (m = new Map())); m.set(id, total);
            if (anchorInfoById.get(id)?.hasIdentMatch) sqliteHasIdentByScope.set(sc, true);
        }
    }
    return { effectiveById: createLayeredMapView(baseById, extraById), extraNodes, sqliteDocById, sqliteAllLex, sqliteScoreByScope, sqliteHasIdentByScope, idf, nDocs: postingsData.docCount, dfltIdf, avgLens: avgObj };
}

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
        let factor = (node?.dependency || isDependencyPath(path)) && !wantsDep(path) ? DEPENDENCY_RANK_FACTOR : 1;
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
        });
    }
    let data;
    if (postingsData?.docCount > 0) {
        const sq = prepareSqlitePostingsScoring({
            postingsData, inPrefix, scopes, baseById, qState, testFactor, fileComplement,
            rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById,
        });
        data = { byId: sq.effectiveById, extraNodes: sq.extraNodes, symbolDocs: [], baseGraphDocs: [], mdDocRecords: [], hydratedById: null, sqliteScoreByScope: sq.sqliteScoreByScope, sqliteHasIdentByScope: sq.sqliteHasIdentByScope, sqliteAllLex: sq.sqliteAllLex, sqliteDocById: sq.sqliteDocById, idf: sq.idf, dfltIdf: sq.dfltIdf, avgLens: sq.avgLens };
    } else {
        const mdAll = scanMarkdownDocNodes(corpus.root, graph);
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
                id, file: n?.path ?? "", kind: fl ? "file" : "symbol", dependency: Boolean(n?.dependency || isDependencyPath(n?.path ?? "")),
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
    const picked = [], seenPtr = new Set(), targetIds = [];
    const pushHit = (h) => {
        if (!h || seenPtr.has(h.pointer) || picked.length >= cap) return;
        seenPtr.add(h.pointer); picked.push(h);
        const nid = idOfHit.get(h); if (nid) targetIds.push(nid);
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
            if (!COMPACT_EDGE_OUT_RELS.has(e.relation)) continue;
            calleeCount++;
            const tn = byId.get(e.target);
            if (tn && !isFileLikeNode(tn) && !seen.has(tn.id) && rel.length < 3) { seen.add(tn.id); rel.push(`→ ${tn.name}`); }
        }
        for (const e of inArr) {
            if (!COMPACT_EDGE_IN_RELS.has(e.relation)) continue;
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
    const top4 = scored[3]?.score ?? 0, topRatio = top4 > 0 ? (scored[0]?.score ?? 0) / top4 : Infinity;
    const raw1 = topId ? (rawLexicalById.get(topId) ?? 0) : 0, raw4 = scored[3] && idOfHit.get(scored[3]) ? (rawLexicalById.get(idOfHit.get(scored[3])) ?? 0) : 0;
    return topRatio >= 1.65 && (raw1 > 0 && raw4 > 0 ? raw1 / raw4 : Infinity) >= 1.35 ? "high" : "exploratory";
}

function countActiveScopesForPrefix(graph, inPrefix, scopes) {
    if (!inPrefix || !graph || !scopes || scopes.length <= 1) return scopes?.length ?? 0;
    const active = new Set();
    for (const n of graph.nodes) {
        if (n.path && pathUnderPrefix(n.path, inPrefix)) {
            active.add(scopeOf(n.path, scopes).prefix);
            if (active.size > 1) return active.size;
        }
    }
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
