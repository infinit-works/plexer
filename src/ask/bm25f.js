/**
 * Multi-channel BM25F lexical scoring, multi-hop graph neighborhood co-matching,
 * test-to-implementation linking, and opt-in semantic hybrid fusion for `plexer ask`.
 */
import { scopeOf, scopesHereClause, scopesOfGraph } from "../context/scopes.js";
import { linkTestsForGraph } from "../graph/test-links.js";
import { isFileLikeNode } from "../util/fs.js";
import { isDependencyPath, isTestPath, pathUnderPrefix, pushMap } from "../util/paths.js";
import { spanRange, spanStart } from "../util/span.js";
import {
    BM25F_EXACT_IDENT_B,
    BM25F_EXACT_IDENT_W,
    BM25F_K1,
    DEPENDENCY_RANK_FACTOR,
    DOC_RANK_FACTOR,
    GENERATED_RANK_PENALTY,
    PROSE_STOPWORDS,
    RAW_FILE_NAME_RE,
    TEST_RANK_PENALTY,
    buildSymbolDocRecord,
    cachedGenPath,
    cachedTestPath,
    computeBm25fTermScore,
    computeFallbackCorpusIdf,
    countFallbackFieldIdf,
    createLayeredMapView,
    fastTermCount,
    getBareSymbolNameLower,
    getOrCacheFallbackAvgLens,
    getSqliteEdgeList,
    graphEdgeCount,
    hasLazyUnloadedEdges,
    hasTerm,
    hydrateFallbackLiteralsForQuery,
    matchedIdfShare,
    normalizedQueryWeights,
    prepareLexicalSymbolDocs,
    strongShare,
} from "./corpus.js";
import { scanMarkdownDocNodes } from "./docs-md.js";
import { rankFilesBounded } from "./file-rank.js";
import { fileFirstRoundRobin, roundRobinQueues } from "./file-selection.js";
import { combineComparableScopes, rankScopesAndFuse } from "./fuse.js";
import {
    personalizedPageRank,
    personalizedPageRankPrepared,
    preparePageRankPartitions,
    preparePageRankTopology,
} from "./graph-rank.js";
import * as indexFile from "./index-file.js";
import { DEFAULT_SEMANTIC_MODEL, fuseLexicalAndSemanticCandidates, querySemanticCandidates } from "./semantic.js";
import { stemCounts, stemToken, tokenize, tokenizeExact } from "./tokenize.js";

const { counts, extractLiterals, queryAskPostings, queryAskPostingsFast } = indexFile;

const GRAPH_WEIGHT = 0.5;
const RESCUE_FLOOR = 0.15;
const EMPTY_TF_MAP = new Map();
const EMPTY_TERM_SET = new Set();

export const sameHit = (a, b) => a.kind === b.kind && a.pointer === b.pointer && a.title === b.title;

function getExactNameIdentMultiplier(isQualMatch, isExactFullName, isCodeIdent) {
    if (isQualMatch)
        return 2.15;
    if (isExactFullName)
        return 1.65;
    return isCodeIdent ? 1.25 : 1.08;
}

function scoreExactIdentifierNameMatch(n, bare, isQualMatch, nameScore, matchedInName, matchedCount, qState) {
    const isSingleTokenBare = tokenize(bare).length === 1;
    const isCodeIdent = !isSingleTokenBare || Boolean(qState.identLikeWords?.has(bare));
    const isExactFullName = isQualMatch || matchedInName >= 2 ||
        (isSingleTokenBare && isCodeIdent && (qState.qLen <= 3 || matchedCount * 2 >= qState.qLen));
    let updated = nameScore * getExactNameIdentMultiplier(isQualMatch, isExactFullName, isCodeIdent);
    const suppressErrorType = !qState.wantsErrorType && bare.endsWith("error") &&
        (matchedInName >= 3 || (matchedInName >= 2 && n.kind === "class" && qState.qLen >= 8));
    if (suppressErrorType)
        updated *= 0.62;
    return { nameScore: updated, exactCompoundName: isExactFullName };
}

function boostNameByRawIdentifiers(n, nameScore, matchedInName, matchedCount, fileStemLower, ownerLower, qState) {
    const rawIdentifiers = qState.rawIdentifiers;
    if (rawIdentifiers.size === 0)
        return { nameScore, exactCompoundName: false };
    const bare = getBareSymbolNameLower(n.name);
    const qual = ownerLower ? `${ownerLower}.${bare}` : "";
    const qualFile = fileStemLower ? `${fileStemLower}.${bare}` : "";
    const isQualMatch = Boolean((qual && rawIdentifiers.has(qual)) || (qualFile && rawIdentifiers.has(qualFile)));
    if (!isQualMatch && !(bare.length >= 4 && rawIdentifiers.has(bare)))
        return { nameScore, exactCompoundName: false };
    return scoreExactIdentifierNameMatch(n, bare, isQualMatch, nameScore, matchedInName, matchedCount, qState);
}

function isPrimaryFileStemMatch(n, fileStem, fileStemRoot, matchedInPath, matchedCount, query) {
    const bareLower = n.name.toLowerCase();
    if (!isFileLikeNode(n)) {
        if (bareLower === fileStem)
            return true;
        return fileStemRoot.length >= 4 && stemToken(bareLower) === fileStemRoot;
    }
    return matchedInPath >= 1 && matchedCount >= 3 && !/[a-z][A-Z]|[._]/.test(query);
}

function boostPathByFileStem(n, nameScore, pathScore, baseNameLower, matchedInPath, matchedCount, qState) {
    if (qState.rawIdentifiers.size === 0)
        return { nameScore, pathScore, exactCompoundName: false };
    const dotIdx = baseNameLower.lastIndexOf(".");
    const fileStem = dotIdx >= 0 ? baseNameLower.slice(0, dotIdx) : baseNameLower;
    const fileStemRoot = stemToken(fileStem);
    const hasFileStem = (fileStem.length >= 4 && qState.rawIdentifiers.has(fileStem)) ||
        (fileStem.length >= 3 && fileStemRoot.length >= 3 && Boolean(qState.qStems?.includes(fileStemRoot)));
    if (!hasFileStem)
        return { nameScore, pathScore, exactCompoundName: false };
    const isPrimary = isPrimaryFileStemMatch(n, fileStem, fileStemRoot, matchedInPath, matchedCount, qState.query);
    return {
        nameScore: isPrimary && isFileLikeNode(n) ? nameScore * 1.5 : nameScore,
        pathScore: pathScore * (isPrimary ? 2.1 : 1.25),
        exactCompoundName: fileStem.length >= 4 && isPrimary && matchedCount >= 3,
    };
}

function boostLexicalPathCompound(n, nameScore, pathScore, matchedInPath, matchedCount, baseNameLower, qState) {
    if (pathScore <= 0)
        return { nameScore, pathScore, exactCompoundName: false };
    let nextPath = pathScore;
    if (matchedInPath >= 2)
        nextPath *= 1 + 0.25 * Math.min(2, matchedInPath - 1);
    if (!baseNameLower)
        return { nameScore, pathScore: nextPath, exactCompoundName: false };
    if (qState.rawFileNames.has(baseNameLower))
        return { nameScore, pathScore: nextPath * 4.0, exactCompoundName: true };
    return boostPathByFileStem(n, nameScore, nextPath, baseNameLower, matchedInPath, matchedCount, qState);
}

function applyLexicalCompoundBoosts(n, nameScore, pathScore, matchedInName, matchedInPath, matchedCount, baseNameLower, fileStemLower, ownerLower, qState) {
    let exactCompoundName = false;
    if (nameScore > 0 && !isFileLikeNode(n)) {
        if (matchedInName >= 2) {
            const corrob = qState.qLen < 5 || matchedCount > matchedInName || matchedInPath > 0 || (matchedInName >= 3 && matchedInName * 2 >= qState.qLen);
            nameScore *= 1 + (corrob ? 0.35 : 0.12) * Math.min(3, matchedInName - 1);
        }
        const identRes = boostNameByRawIdentifiers(n, nameScore, matchedInName, matchedCount, fileStemLower, ownerLower, qState);
        nameScore = identRes.nameScore;
        exactCompoundName = identRes.exactCompoundName;
    }
    const pathRes = boostLexicalPathCompound(n, nameScore, pathScore, matchedInPath, matchedCount, baseNameLower, qState);
    return {
        nameScore: pathRes.nameScore,
        pathScore: pathRes.pathScore,
        exactCompoundName: exactCompoundName || pathRes.exactCompoundName,
    };
}

function recordLexicalMatchTerm(matchState, term, isStrong) {
    if (!matchState)
        return;
    matchState.matched ??= new Set();
    matchState.matched.add(term);
    if (isStrong) {
        matchState.strong ??= new Set();
        matchState.strong.add(term);
    }
}

function matchOwnerFallbackTf(singleWordMethod, ownerLower, t, alt, stem) {
    if (!singleWordMethod)
        return 0;
    const hit = ownerLower === t || ownerLower === alt || Boolean(stem && ownerLower === stem) || (t.length >= 4 && ownerLower.endsWith(t));
    return hit ? 0.85 : 0;
}

function computePathHintMult(dirOnlyMatch, inFileStem, nTf) {
    if (dirOnlyMatch)
        return 0.55;
    if (!inFileStem && nTf === 0)
        return 0.85;
    return nTf > 0 ? 1.1 : 2;
}

function scoreSingleQueryTerm(i, cand, qState, isIndexFile, avgLens, effBodyLen, matchState, acc) {
    const t = qState.qTerms[i];
    const alt = qState.qAlts[i];
    const stem = qState.qStems[i];
    const wIdf = qState.qIdfs[i];
    const { n, fieldLens, fileStemLower, ownerLower, singleWordMethod } = cand;
    const rawNTf = cand.getFieldTf("name", t, alt, stem);
    const nTf = rawNTf || matchOwnerFallbackTf(singleWordMethod, ownerLower, t, alt, stem);
    const pTf = cand.getFieldTf("path", t, alt, stem);
    const sTf = cand.getFieldTf("sig", t, alt, stem);
    const sumTf = cand.getFieldTf("summary", t, alt, stem);
    const bTf = cand.getFieldTf("body", t, alt, stem);
    if (nTf === 0 && pTf === 0 && sTf === 0 && sumTf === 0 && bTf === 0)
        return;
    const inFileStem = isIndexFile || fileStemLower.includes(t) || Boolean(stem && fileStemLower.includes(stem));
    const dirOnlyMatch = pTf > 0 && nTf === 0 && sTf === 0 && sumTf === 0 && bTf === 0 && !inFileStem;
    acc.matchedCount += dirOnlyMatch ? 0.45 : 1;
    acc.matchedIdf += wIdf * (dirOnlyMatch ? 0.45 : 1);
    if (nTf > 0) {
        acc.matchedInName++;
        acc.nameHintScore += Math.min(1, nTf) * 3 * wIdf;
    }
    if (pTf > 0) {
        if (inFileStem)
            acc.matchedInPath++;
        acc.pathHintScore += Math.min(1, pTf) * computePathHintMult(dirOnlyMatch, inFileStem, nTf) * wIdf;
    }
    if (sTf > 0)
        acc.matchedInSig++;
    const adjPTf = pTf > 0 ? pTf * (dirOnlyMatch ? 0.45 : inFileStem ? 1.15 : 0.85) : 0;
    acc.fieldScoreTotal += computeBm25fTermScore(nTf, adjPTf, sTf, sumTf, 0, bTf, fieldLens, effBodyLen, avgLens, wIdf);
    recordLexicalMatchTerm(matchState, t, nTf > 0 && !isFileLikeNode(n));
}

function scoreLexicalQueryTerms(cand, qState, avgLens, effBodyLen, matchState) {
    const isIndexFile = cand.isIndexFile ?? /^(?:init|index|mod)$/.test(cand.fileStemLower);
    const acc = {
        fieldScoreTotal: 0, nameHintScore: 0, pathHintScore: 0,
        matchedCount: 0, matchedIdf: 0, matchedInName: 0, matchedInPath: 0, matchedInSig: 0,
    };
    for (let i = 0; i < qState.qLen; i++)
        scoreSingleQueryTerm(i, cand, qState, isIndexFile, avgLens, effBodyLen, matchState, acc);
    return acc;
}

function scoreLexicalLiterals(cand, qState, avgLens, effBodyLen, matchState) {
    const { n, fieldLens } = cand;
    const { qLiterals, qLiteralIdfs } = qState;
    let hasLiteralAnchor = false;
    let literalScore = 0;
    let litMatchedCount = 0;
    for (let i = 0; i < qLiterals.length; i++) {
        const lit = qLiterals[i];
        const lTf = cand.getFieldTf("literals", lit, null, null);
        if (lTf <= 0)
            continue;
        hasLiteralAnchor = true;
        litMatchedCount++;
        literalScore += computeBm25fTermScore(0, 0, 0, 0, lTf * 1.4, 0, fieldLens, effBodyLen, avgLens, qLiteralIdfs[i]);
        recordLexicalMatchTerm(matchState, lit, true);
    }
    if (litMatchedCount > 0 && !isFileLikeNode(n))
        literalScore = Math.max(literalScore, 3.6 * (litMatchedCount / Math.max(1, qLiterals.length))) + literalScore * 0.35;
    return { hasLiteralAnchor, literalScore };
}

function resolveCandidateNameExactSet(cand, state) {
    if (state.nameExactReady)
        return state.nameExactSet;
    state.nameExactReady = true;
    const { n } = cand;
    state.nameExactSet = isFileLikeNode(n) ? null : (cand.nameExact ?? new Set(tokenizeExact(n.name ?? "")));
    return state.nameExactSet;
}

function scoreSingleExactIdent(i, cand, qState, qTermsSet, exactNorm, effBodyLen, matchState, state) {
    const ex = qState.qActiveExact[i];
    if (qState.qLen > 0 && qTermsSet.has(ex))
        return;
    const exTf = cand.getFieldTf("exact_ident", ex, null, null, effBodyLen);
    if (exTf <= 0)
        return;
    const inSymName = Boolean(resolveCandidateNameExactSet(cand, state)?.has(ex));
    const pseudoTf = BM25F_EXACT_IDENT_W * (exTf / Math.max(0.45, exactNorm)) * (inSymName ? 1.85 : 0.45);
    state.exactIdentScore += qState.qExactIdfs[i] * ((pseudoTf * (BM25F_K1 + 1)) / (pseudoTf + BM25F_K1));
    if (inSymName) {
        state.hasExactIdentAnchor = true;
        state.matchedInName = Math.max(state.matchedInName, 1);
        recordLexicalMatchTerm(matchState, ex, true);
    }
    else {
        recordLexicalMatchTerm(matchState, ex, false);
    }
}

function scoreLexicalExactIdents(cand, qState, qTermsSet, avgLens, effBodyLen, matchedInName, matchState) {
    const { n, fieldLens } = cand;
    const { qActiveExact, qLen, totalQueryIdf, rawCodeIdents } = qState;
    const state = { hasExactIdentAnchor: false, exactIdentScore: 0, matchedInName, nameExactReady: false, nameExactSet: null };
    if (qActiveExact.length > 0) {
        const exactNorm = (1 - BM25F_EXACT_IDENT_B) + BM25F_EXACT_IDENT_B * ((fieldLens.exact_ident ?? 0) / Math.max(1, avgLens.exact_ident ?? 1));
        for (let i = 0; i < qActiveExact.length; i++)
            scoreSingleExactIdent(i, cand, qState, qTermsSet, exactNorm, effBodyLen, matchState, state);
    }
    if (!isFileLikeNode(n) && rawCodeIdents.size > 0) {
        const bareLower = cand.bareLower ?? getBareSymbolNameLower(n.name);
        if (rawCodeIdents.has(bareLower)) {
            state.hasExactIdentAnchor = true;
            state.exactIdentScore = qLen === 0
                ? Math.max(state.exactIdentScore * 1.65, 6.5)
                : Math.max(state.exactIdentScore * 1.35, totalQueryIdf * 0.2);
            state.matchedInName = Math.max(state.matchedInName, 1);
        }
    }
    return state;
}

function computeCompoundAndCoverageRaw(cand, qState, fieldScoreTotal, literalScore, exactIdentScore, matchedInName, matchedCount, matchedIdf, boosted, hasLiteralAnchor, hasExactIdentAnchor, nameHintScore, pathHintScore) {
    const { n, nameTokenCount } = cand;
    const { qLen, totalQueryIdf } = qState;
    const nameMult = nameHintScore > 0 ? boosted.nameScore / nameHintScore : 1;
    const pathMult = pathHintScore > 0 ? boosted.pathScore / pathHintScore : 1;
    const compoundScale = nameHintScore > 0 || pathHintScore > 0 ? Math.max(1, nameMult * 0.65 + pathMult * 0.35) : 1;
    let raw = fieldScoreTotal * compoundScale + literalScore + exactIdentScore;
    if (!isFileLikeNode(n) && nameTokenCount >= 2 && matchedInName >= nameTokenCount && matchedCount > matchedInName)
        raw *= 1.25;
    if (qLen >= 2) {
        const rawCov = 0.5 * (matchedCount / qLen) + 0.5 * (matchedIdf / totalQueryIdf);
        const cov = (boosted.exactCompoundName || hasLiteralAnchor || hasExactIdentAnchor) ? Math.max(rawCov, 0.72) : rawCov;
        raw *= 0.2 + 0.8 * Math.pow(cov, 1.35);
    }
    else if (qLen === 1 && hasLiteralAnchor && exactIdentScore > 0) {
        raw *= 1.15;
    }
    return raw;
}

function finalizeLexicalCandidateScore(cand, ctx, qStats, litStats, exactStats, matchState) {
    const { qState, testFactor, rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById } = ctx;
    const { n, proseHeavy, baseNameLower, fileStemLower, ownerLower } = cand;
    const { qLen, totalQueryIdf, rawFileNames, wantsDocs } = qState;
    let { fieldScoreTotal } = qStats;
    const { nameHintScore, pathHintScore, matchedCount, matchedIdf, matchedInPath, matchedInSig } = qStats;
    const { hasLiteralAnchor, literalScore } = litStats;
    const { hasExactIdentAnchor, exactIdentScore, matchedInName } = exactStats;
    if (matchedInName === 0 && matchedInPath === 0 && matchedInSig === 0 && !hasLiteralAnchor && !hasExactIdentAnchor && proseHeavy) {
        fieldScoreTotal = Math.min(fieldScoreTotal * 0.3, (totalQueryIdf / Math.max(1, qLen)) * 1.8);
        if (!isFileLikeNode(n) && matchState)
            matchState.matched = null;
    }
    const boosted = applyLexicalCompoundBoosts(n, nameHintScore, pathHintScore, matchedInName, matchedInPath, matchedCount, baseNameLower, fileStemLower, ownerLower, qState);
    const raw = computeCompoundAndCoverageRaw(cand, qState, fieldScoreTotal, literalScore, exactIdentScore, matchedInName, matchedCount, matchedIdf, boosted, hasLiteralAnchor, hasExactIdentAnchor, nameHintScore, pathHintScore);
    const total = raw * testFactor(n.path, n) * (n.kind === "doc" && !wantsDocs ? DOC_RANK_FACTOR : 1);
    if (total <= 0)
        return null;
    if (matchState) {
        rawLexicalById.set(n.id, total);
        if (matchState.matched)
            matchedTermsById.set(n.id, matchState.matched);
        if (matchState.strong)
            matchedStrongTermsById.set(n.id, matchState.strong);
    }
    const hasIdentMatch = Boolean(
        matchedInName > 0 ||
        matchedInPath > 0 ||
        matchedInSig > 0 ||
        hasLiteralAnchor ||
        hasExactIdentAnchor,
    );
    anchorInfoById.set(n.id, {
        hasFileMatch: rawFileNames.has(baseNameLower),
        hasLiteralAnchor,
        hasExactIdentAnchor,
        hasIdentMatch,
        hasStrongAnchor: hasLiteralAnchor || hasExactIdentAnchor || boosted.exactCompoundName || (matchedInName >= 1 && matchedInName >= Math.min(2, Math.max(1, qLen))),
    });
    return total;
}

function scoreLexicalCandidate(cand, ctx) {
    const { qState, avgLens, fileComplement } = ctx;
    const { n, fieldLens, spanLines } = cand;
    const qTermsSet = qState.qTermsSet ?? (qState.qTermsSet = new Set(qState.qTerms));
    const effBodyLen = isFileLikeNode(n)
        ? Math.max((avgLens.body ?? 1) * 0.85, Math.min(fieldLens.body * 0.35, 420))
        : Math.max(fieldLens.body, (avgLens.body ?? 1) * 0.85, (spanLines ?? 1) * 3.5);
    const matchState = fileComplement ? { matched: null, strong: null } : null;
    const qStats = scoreLexicalQueryTerms(cand, qState, avgLens, effBodyLen, matchState);
    const litStats = scoreLexicalLiterals(cand, qState, avgLens, effBodyLen, matchState);
    const exactStats = scoreLexicalExactIdents(cand, qState, qTermsSet, avgLens, effBodyLen, qStats.matchedInName, matchState);
    if (qStats.matchedCount === 0 && litStats.literalScore === 0 && exactStats.exactIdentScore === 0)
        return null;
    return finalizeLexicalCandidateScore(cand, ctx, qStats, litStats, exactStats, matchState);
}

function scoreLexicalSymbolDocs(docs, ctx) {
    const out = new Map();
    for (const d of docs) {
        const cand = {
            n: d.n,
            fieldLens: d.fieldLens,
            nameTokenCount: d.name.size,
            spanLines: d.spanLines,
            proseHeavy: d.proseHeavy,
            baseNameLower: d.baseNameLower,
            fileStemLower: d.fileStemLower,
            ownerLower: d.ownerLower,
            singleWordMethod: d.singleWordMethod,
            nameExact: d.nameExact,
            getFieldTf: (chan, t, alt, stem, effBodyLen) => {
                if (chan === "literals")
                    return d.literals.get(t) ?? 0;
                if (chan === "exact_ident") {
                    const ex = d.exactIdent.get(t) ?? 0;
                    if (ex > 0)
                        return ex;
                    if (!PROSE_STOPWORDS.has(t)) {
                        const bt = d.body.get(t) ?? 0;
                        if (bt > 0) {
                            const bNorm = effBodyLen ? (0.25 + 0.75 * (effBodyLen / Math.max(1, ctx.avgLens.body ?? 1))) : 1;
                            return bt / Math.max(1, bNorm);
                        }
                    }
                    return 0;
                }
                const map = d[chan];
                const stemMap = d[`${chan}Stems`];
                if (!map)
                    return 0;
                return fastTermCount(map, stemMap, t, alt, stem);
            },
        };
        const total = scoreLexicalCandidate(cand, ctx);
        if (total !== null)
            out.set(d.n.id, total);
    }
    return out;
}

function appendLexicalFileQueueGroup(ctx, file, leaderScore, scoreFor, scopeFor) {
    const { includeRankingMetadata, makeSymbolHit, baselineHitById, fileQueueHitsByGroup, baselineQueueHitsByGroup, fileGroups, symbolHits } = ctx;
    const effectiveQueue = !includeRankingMetadata && isFileLikeNode(file.queue[0]) && file.queue.some((m) => !isFileLikeNode(m))
        ? [
            file.queue.find((m) => !isFileLikeNode(m)),
            ...file.queue.filter((m) => !isFileLikeNode(m) && m.id !== file.queue.find((x) => !isFileLikeNode(x))?.id),
        ]
        : file.queue;
    const materializeFileQueue = () => effectiveQueue.flatMap((member, index) => {
        if (!includeRankingMetadata && index > 0) {
            const hit = makeSymbolHit(member.id, scoreFor(member), scopeFor?.(member.id));
            return hit ? [hit] : [];
        }
        if (index > 0) {
            const baselineHit = baselineHitById.get(member.id);
            if (baselineHit)
                return [baselineHit];
        }
        const hit = makeSymbolHit(member.id, index === 0 ? leaderScore : scoreFor(member), scopeFor?.(member.id));
        return hit ? [hit] : [];
    });
    const materializeBaselineQueue = () => effectiveQueue.flatMap((member) => {
        const hit = makeSymbolHit(member.id, scoreFor(member), scopeFor?.(member.id));
        return hit ? [hit] : [];
    });
    const hits = includeRankingMetadata
        ? materializeFileQueue()
        : (() => {
            const leader = effectiveQueue[0];
            if (!leader)
                return [];
            const hit = makeSymbolHit(leader.id, leaderScore, scopeFor?.(leader.id));
            return hit ? [hit] : [];
        })();
    if (hits.length === 0)
        return;
    const group = {
        key: `file:${file.file}`,
        hits,
        coverage: file.unionCoverage,
        coverageStrong: file.unionStrongCoverage,
    };
    fileQueueHitsByGroup.set(group.key, materializeFileQueue);
    baselineQueueHitsByGroup.set(group.key, materializeBaselineQueue);
    fileGroups.push(group);
    symbolHits.push(hits[0]);
}

function getOrBuildSqliteMultiScopeCache(graph, inPrefix, scopes) {
    const cached = graph._multiScopeGraphCache;
    const edgeLen = graphEdgeCount(graph);
    if (!inPrefix && cached?.nodeLen === graph.nodes.length && cached?.edgeLen === edgeLen) {
        return { byScope: new Map(), scopeById: cached.scopeById, pageRankByScope: cached.pageRankByScope };
    }
    const scopeById = new Map();
    for (const n of graph.nodes) {
        if (n.path && (!inPrefix || pathUnderPrefix(n.path, inPrefix)))
            scopeById.set(n.id, scopeOf(n.path, scopes).prefix);
    }
    let pageRankByScope;
    if (!inPrefix) {
        pageRankByScope = preparePageRankPartitions(graph, (id) => scopeById.get(id));
        Object.defineProperty(graph, "_multiScopeGraphCache", {
            value: { nodeLen: graph.nodes.length, edgeLen, scopeById, pageRankByScope },
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return { byScope: new Map(), scopeById, pageRankByScope };
}

function getOrBuildMultiScopeCache(corpus, graph, inPrefix, hydratedById, symbolDocs, scopes) {
    if (symbolDocs.length === 0 && graph)
        return getOrBuildSqliteMultiScopeCache(graph, inPrefix, scopes);
    const edgeLen = graph ? graphEdgeCount(graph) : 0;
    if (!inPrefix && graph && hydratedById && graph._multiScopeCache?.askIndex === corpus.askIndex && graph._multiScopeCache?.edgeLen === edgeLen) {
        return graph._multiScopeCache;
    }
    const byScope = new Map();
    const scopeById = new Map();
    for (const d of symbolDocs) {
        const s = scopeOf(d.n.path, scopes).prefix;
        scopeById.set(d.n.id, s);
        pushMap(byScope, s, d);
    }
    let pageRankByScope;
    if (!inPrefix && graph && hydratedById) {
        pageRankByScope = preparePageRankPartitions(graph, (id) => scopeById.get(id));
        Object.defineProperty(graph, "_multiScopeCache", {
            value: { askIndex: corpus.askIndex, edgeLen, byScope, scopeById, pageRankByScope },
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return { byScope, scopeById, pageRankByScope };
}

function mergeMdDocsByScope(byScope, mdDocs, scopes) {
    if (mdDocs.length === 0)
        return byScope;
    const mergedByScope = new Map(byScope);
    for (const d of mdDocs) {
        const s = scopeOf(d.n.path, scopes).prefix;
        const prev = mergedByScope.get(s) ?? [];
        mergedByScope.set(s, [...prev, d]);
    }
    return mergedByScope;
}

function docMatchesScopeQueryIdent(doc, q, qStemOf, qState) {
    for (const t of q.keys()) {
        if (hasTerm(doc.name, t, doc.nameStems, qStemOf) ||
            hasTerm(doc.path, t, doc.pathStems, qStemOf) ||
            hasTerm(doc.sig, t, doc.sigStems, qStemOf))
            return true;
    }
    for (const lit of qState.qLiterals) {
        if (doc.literals.has(lit))
            return true;
    }
    for (const ex of qState.qActiveExact) {
        if (doc.exactIdent.has(ex))
            return true;
    }
    return false;
}

function populateBaselineHitsFromItems(items, scoreOf, titleOf, includeRankingMetadata, buildHit, baselineSymbolHits, baselineHitById) {
    const compare = (a, b) => scoreOf(b) - scoreOf(a) || titleOf(a).localeCompare(titleOf(b));
    let topItem = items[0];
    for (let i = 1; i < items.length; i++) {
        if (topItem && compare(items[i], topItem) < 0)
            topItem = items[i];
    }
    const chosen = includeRankingMetadata ? [...items].sort(compare) : topItem ? [topItem] : [];
    for (const item of chosen) {
        const hit = buildHit(item);
        if (hit) {
            baselineSymbolHits.push(hit);
            baselineHitById.set(item.id, hit);
        }
    }
}

function fuseMultiScopeCandidatesWithSemantic(candidates, semanticCandidates, scopes, byId, testFactor, askOpts, inPrefix) {
    if (!semanticCandidates || semanticCandidates.length === 0)
        return candidates;
    const adapted = candidates.map((c) => ({ ...c, n: c.n ?? byId.get(c.id), baseline: c.score ?? 0 }));
    const fused = fuseLexicalAndSemanticCandidates(adapted, semanticCandidates, byId, testFactor, { ...askOpts, inPrefix });
    return fused.map((c) => ({
        ...c,
        scope: c.scope ?? scopeOf(c.n?.path ?? "", scopes).prefix,
        score: c.baseline,
    }));
}

function collapseMultiScopeFiles(candidates, collapseState, byId, toFileCandidate, fileQueryWeights, ctx, scopes) {
    const fusedCandidates = ctx?.semanticCandidates?.length > 0
        ? fuseMultiScopeCandidatesWithSemantic(candidates, ctx.semanticCandidates, scopes, byId, ctx.testFactor, ctx.askOpts, ctx.inPrefix)
        : candidates;
    collapseState.components = [...fusedCandidates];
    collapseState.byId = new Map(fusedCandidates.map((c) => [c.id, c]));
    const fileCandidates = fusedCandidates.map((c) => toFileCandidate(c.id, byId.get(c.id), c.lexical, c.graph, c.rankFactor, c.score));
    const rankedFiles = rankFilesBounded(fileCandidates, fileQueryWeights);
    collapseState.fileByRep = new Map(rankedFiles.map((file) => [file.representative.id, file]));
    return rankedFiles.map((file) => ({
        id: file.representative.id,
        scope: collapseState.byId.get(file.representative.id).scope,
        score: file.score,
    }));
}

function emitMultiScopeResults(ctx, fusion, collapseState) {
    const { symbolTitle, includeRankingMetadata, makeSymbolHit, baselineSymbolHits, baselineHitById, symbolHits, needsFileQueues } = ctx;
    if (!needsFileQueues) {
        for (const ranked of fusion.ranked) {
            const hit = makeSymbolHit(ranked.id, ranked.score, ranked.scope);
            if (hit)
                symbolHits.push(hit);
        }
        return;
    }
    const baselineFusion = combineComparableScopes(collapseState.components.map(({ id, scope, score }) => ({ id, scope, score })));
    const baselineScoreById = new Map(baselineFusion.ranked.map((ranked) => [ranked.id, ranked.score]));
    populateBaselineHitsFromItems(
        baselineFusion.ranked,
        (r) => r.score,
        (r) => symbolTitle(r.id),
        includeRankingMetadata,
        (r) => makeSymbolHit(r.id, r.score, r.scope),
        baselineSymbolHits,
        baselineHitById,
    );
    for (const ranked of fusion.ranked) {
        const file = collapseState.fileByRep?.get(ranked.id);
        if (!file)
            continue;
        appendLexicalFileQueueGroup(
            ctx,
            file,
            ranked.score,
            (member) => baselineScoreById.get(member.id) ?? member.baselineScore,
            (id) => collapseState.byId?.get(id)?.scope ?? ranked.scope,
        );
    }
}

function rankMultiScopeLexical(ctx, scopes) {
    const { corpus, graph, inPrefix, hydratedById, symbolDocs, sqliteScoreByScope, sqliteHasIdentByScope, q, qStemOf, qState, graphRank, byId, testFactor, fileComplement, toFileCandidate, fileQueryWeights } = ctx;
    const baseDocs = ctx.baseGraphDocs ?? symbolDocs;
    let { byScope, scopeById, pageRankByScope } = getOrBuildMultiScopeCache(corpus, graph, inPrefix, hydratedById, baseDocs, scopes);
    if (sqliteScoreByScope === null)
        byScope = mergeMdDocsByScope(byScope, ctx.mdDocRecords ?? [], scopes);
    const allScopes = new Set([...byScope.keys(), ...(sqliteScoreByScope ? sqliteScoreByScope.keys() : [])]);
    const collapseState = { components: [], byId: undefined, fileByRep: undefined };
    const fusion = rankScopesAndFuse([...allScopes].sort(), {
        lex: (s) => sqliteScoreByScope ? (sqliteScoreByScope.get(s) ?? new Map()) : scoreLexicalSymbolDocs(byScope.get(s) ?? [], ctx),
        hasIdentifierMatch: (s) => sqliteHasIdentByScope
            ? Boolean(sqliteHasIdentByScope.get(s))
            : (byScope.get(s) ?? []).some((doc) => docMatchesScopeQueryIdent(doc, q, qStemOf, qState)),
        walk: (s, seeds) => {
            if (!graphRank)
                return new Map();
            pageRankByScope ??= preparePageRankPartitions(graph, (id) => scopeById.get(id));
            const topology = pageRankByScope?.get(s);
            return topology ? personalizedPageRankPrepared(topology, selectTopPprSeeds(seeds), { rescueFloor: RESCUE_FLOOR }) : new Map();
        },
        rankFactor: (_s, id) => {
            const node = byId.get(id);
            return testFactor(node?.path ?? "", node);
        },
        collapseCandidates: fileComplement
            ? (candidates) => collapseMultiScopeFiles(candidates, collapseState, byId, toFileCandidate, fileQueryWeights, ctx, scopes)
            : ctx.semanticCandidates?.length > 0
                ? (candidates) => {
                    const fused = fuseMultiScopeCandidatesWithSemantic(candidates, ctx.semanticCandidates, scopes, byId, testFactor, ctx.askOpts, inPrefix);
                    return fused.map((c) => ({ id: c.id, scope: c.scope, score: c.score }));
                }
                : undefined,
    }, GRAPH_WEIGHT, RESCUE_FLOOR);
    if (fusion.ranked.length === 0 && ctx.semanticCandidates?.length > 0) {
        const semCands = fuseMultiScopeCandidatesWithSemantic([], ctx.semanticCandidates, scopes, byId, testFactor, ctx.askOpts, inPrefix);
        if (semCands.length > 0) {
            const scoped = fileComplement
                ? collapseMultiScopeFiles(semCands, collapseState, byId, toFileCandidate, fileQueryWeights, { ...ctx, semanticCandidates: null }, scopes)
                : semCands.map((c) => ({ id: c.id, scope: c.scope, score: c.score }));
            const semFusion = combineComparableScopes(scoped);
            emitMultiScopeResults(ctx, semFusion, collapseState);
            return semFusion.federated.length > 1 || semFusion.alsoMatched.length > 0
                ? { federated: semFusion.federated, alsoMatched: semFusion.alsoMatched }
                : undefined;
        }
    }
    emitMultiScopeResults(ctx, fusion, collapseState);
    return fusion.federated.length > 1 || fusion.alsoMatched.length > 0
        ? { federated: fusion.federated, alsoMatched: fusion.alsoMatched }
        : undefined;
}

function hasMaterializedProp(obj, prop) {
    return Boolean(obj && Object.getOwnPropertyDescriptor(obj, prop)?.get === undefined && obj[prop]);
}

function getOrBuildIncidentCache(graph) {
    const edgeLen = graphEdgeCount(graph);
    let cache = graph._incidentEdgeNodeCache;
    if (!cache || cache.edgeLen !== edgeLen) {
        cache = { edgeLen, inMap: new Map(), outMap: new Map() };
        Object.defineProperty(graph, "_incidentEdgeNodeCache", {
            value: cache,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return cache;
}

function prefillIncidentCacheForIds(graph, ids) {
    if (!graph || !ids || ids.length === 0 || hasMaterializedProp(graph, "_inEdges") || hasLazyUnloadedEdges(graph))
        return;
    const cache = getOrBuildIncidentCache(graph);
    const want = new Set();
    for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        if (id && !cache.inMap.has(id)) {
            want.add(id);
            cache.inMap.set(id, []);
            cache.outMap.set(id, []);
        }
    }
    if (want.size === 0)
        return;
    const edges = graph.edges ?? [];
    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (want.has(e.target))
            cache.inMap.get(e.target).push(e);
        if (want.has(e.source))
            cache.outMap.get(e.source).push(e);
    }
}

function getIncidentEdgeLists(nodeId, graph) {
    if (!graph)
        return { inArr: [], outArr: [] };
    if (hasMaterializedProp(graph, "_inEdges") || hasMaterializedProp(graph, "_outEdges"))
        return { inArr: graph._inEdges?.get(nodeId) ?? [], outArr: graph._outEdges?.get(nodeId) ?? [] };
    if (hasLazyUnloadedEdges(graph)) {
        return {
            inArr: getSqliteEdgeList(graph, nodeId, false),
            outArr: getSqliteEdgeList(graph, nodeId, true),
        };
    }
    const cache = getOrBuildIncidentCache(graph);
    let inArr = cache.inMap.get(nodeId);
    let outArr = cache.outMap.get(nodeId);
    if (inArr !== undefined && outArr !== undefined)
        return { inArr, outArr };
    inArr = [];
    outArr = [];
    const edges = graph.edges ?? [];
    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (e.target === nodeId)
            inArr.push(e);
        else if (e.source === nodeId)
            outArr.push(e);
    }
    if (cache.inMap.size >= 512) {
        cache.inMap.clear();
        cache.outMap.clear();
    }
    cache.inMap.set(nodeId, inArr);
    cache.outMap.set(nodeId, outArr);
    return { inArr, outArr };
}

function getSingleDirectionEdgeList(nodeId, graph, outgoing) {
    if (!graph)
        return [];
    const prop = outgoing ? "_outEdges" : "_inEdges";
    if (hasMaterializedProp(graph, prop))
        return graph[prop].get(nodeId) ?? [];
    if (hasLazyUnloadedEdges(graph))
        return getSqliteEdgeList(graph, nodeId, outgoing);
    const { inArr, outArr } = getIncidentEdgeLists(nodeId, graph);
    return outgoing ? outArr : inArr;
}

const CALLER_INTENT_RE = /\b(calling|callers?|invoking|calls?\s+into)\b/i;
const CO_MATCH_EDGE_RELS = new Set(["calls", "interface_dispatch", "implements", "overrides", "reexports", "imports", "instantiates"]);

/**
 * Multi-hop neighborhood co-match boost and test-to-implementation linking over top lexical seeds.
 * Bounded to top seeds and avoids full-graph edge hydration or unneeded edge queries on large graphs.
 */
function applyCallerIntentBoost(seed, seedMatchedCount, ctx, byCandId) {
    const { graph, wantsTests, matchedTermsById } = ctx;
    for (const e of getSingleDirectionEdgeList(seed.id, graph, false)) {
        if (!CO_MATCH_EDGE_RELS.has(e.relation)) continue;
        const callerCand = byCandId.get(e.source);
        if (!callerCand || callerCand.lexical <= 0 || (!wantsTests && isTestPath(callerCand.n.path))) continue;
        if ((matchedTermsById.get(callerCand.id)?.size ?? 0) <= seedMatchedCount) continue;
        let nextBaseline = callerCand.baseline + Math.min(0.42, seed.baseline * 0.48);
        if (!isFileLikeNode(callerCand.n)) {
            nextBaseline = Math.max(nextBaseline, seed.baseline * 1.15);
            callerCand.lexical = Math.max(callerCand.lexical, seed.lexical * 1.15);
        }
        callerCand.baseline = nextBaseline;
    }
}

function linkSeedImplementationCandidates(seed, ctx, byCandId, singleCandidates) {
    const { graph, byId, testFactor } = ctx;
    for (const e of getSingleDirectionEdgeList(seed.id, graph, true)) {
        if (e.relation !== "calls" && e.relation !== "references" && e.relation !== "imports" && e.relation !== "instantiates") continue;
        const tn = byId.get(e.target);
        if (!tn || isFileLikeNode(tn) || isTestPath(tn.path)) continue;
        const existing = byCandId.get(tn.id);
        if (existing) { existing.baseline += Math.min(0.28, seed.baseline * 0.4); continue; }
        const rf = testFactor(tn.path, tn);
        const rec = { id: tn.id, n: tn, lexical: 0, graph: seed.baseline * 0.45, rankFactor: rf, baseline: Math.min(0.58, seed.baseline * 0.55) * rf };
        byCandId.set(tn.id, rec);
        singleCandidates.push(rec);
    }
}

function linkSeedTestCandidates(seed, ctx, byCandId, singleCandidates) {
    const { graph, byId, testFactor } = ctx;
    let linkedTests = [];
    if (!hasLazyUnloadedEdges(graph) && graph.nodes.length <= 8000) {
        const links = graph._testLinks ?? (graph._testLinks = linkTestsForGraph(graph));
        linkedTests = links.testsForSymbol(seed.id, seed.n.path, false) ?? [];
    } else {
        for (const e of getSingleDirectionEdgeList(seed.id, graph, false)) {
            const sn = byId.get(e.source);
            if (sn && isTestPath(sn.path)) linkedTests.push(sn);
        }
    }
    for (const tNode of linkedTests.slice(0, 6)) {
        const existing = byCandId.get(tNode.id);
        if (existing) { existing.baseline += Math.min(0.32, seed.baseline * 0.38); continue; }
        const rf = testFactor(tNode.path, tNode);
        const rec = { id: tNode.id, n: tNode, lexical: 0, graph: seed.baseline * 0.4, rankFactor: rf, baseline: Math.min(0.55, seed.baseline * 0.52) * rf };
        byCandId.set(tNode.id, rec);
        singleCandidates.push(rec);
    }
}

function propagateSeedNeighborhoodLinks(sortedSeeds, seedCap, hasCallerIntent, wantsTests, ctx, byCandId, singleCandidates) {
    const { anchorInfoById, matchedTermsById } = ctx;
    for (let i = 0; i < seedCap; i++) {
        const seed = sortedSeeds[i];
        if (hasCallerIntent && Boolean(anchorInfoById.get(seed.id)?.hasStrongAnchor)) {
            applyCallerIntentBoost(seed, matchedTermsById.get(seed.id)?.size ?? 0, ctx, byCandId);
        }
        const isTestNode = isTestPath(seed.n.path);
        if (isTestNode && !wantsTests && i < 4)
            linkSeedImplementationCandidates(seed, ctx, byCandId, singleCandidates);
        else if (wantsTests && !isTestNode && i < 4)
            linkSeedTestCandidates(seed, ctx, byCandId, singleCandidates);
    }
}

function normalizeCandidateScores(singleCandidates) {
    let maxBaseline = 0;
    let maxLex = 0;
    for (const c of singleCandidates) {
        if (c.baseline > maxBaseline) maxBaseline = c.baseline;
        if (c.lexical > maxLex) maxLex = c.lexical;
    }
    if (maxBaseline <= 0 && maxLex <= 1)
        return;
    for (const c of singleCandidates) {
        if (maxBaseline > 0) c.baseline /= maxBaseline;
        if (maxLex > 1) c.lexical /= maxLex;
    }
}

function applyNeighborhoodAndTestLinking(singleCandidates, ctx) {
    if (singleCandidates.length === 0 || !ctx.graph) return singleCandidates;
    const { qState, wantsTests } = ctx;
    const hasCallerIntent = CALLER_INTENT_RE.test(qState.query);
    const sortedSeeds = [...singleCandidates].sort((a, b) => b.baseline - a.baseline || a.id.localeCompare(b.id));
    const hasTopTestSeed = !wantsTests && sortedSeeds.slice(0, 4).some((s) => isTestPath(s.n.path));
    if (!hasCallerIntent && !wantsTests && !hasTopTestSeed) return singleCandidates;

    const byCandId = new Map(singleCandidates.map((c) => [c.id, c]));
    const seedCap = Math.min(hasCallerIntent ? 10 : 4, sortedSeeds.length);
    propagateSeedNeighborhoodLinks(sortedSeeds, seedCap, hasCallerIntent, wantsTests, ctx, byCandId, singleCandidates);
    normalizeCandidateScores(singleCandidates);
    return singleCandidates;
}

function buildSingleScopeCandidates(lex, pr, byId, testFactor) {
    let maxLex = 0;
    for (const total of lex.values()) {
        if (total > maxLex)
            maxLex = total;
    }
    const candidates = new Set(lex.keys());
    for (const [id, p] of pr) {
        if (p >= RESCUE_FLOOR)
            candidates.add(id);
    }
    const singleCandidates = [];
    for (const id of candidates) {
        const n = byId.get(id);
        if (!n)
            continue;
        const lexicalScore = maxLex > 0 ? (lex.get(id) ?? 0) / maxLex : 0;
        const graphScore = pr.get(id) ?? 0;
        const rankFactor = testFactor(n.path, n);
        const baseline = (lexicalScore + GRAPH_WEIGHT * graphScore) * rankFactor;
        if (baseline > 0)
            singleCandidates.push({ id, n, lexical: lexicalScore, graph: graphScore, rankFactor, baseline });
    }
    let maxBaseline = 0;
    for (let i = 0; i < singleCandidates.length; i++) {
        if (singleCandidates[i].baseline > maxBaseline)
            maxBaseline = singleCandidates[i].baseline;
    }
    if (maxBaseline > 0) {
        for (let i = 0; i < singleCandidates.length; i++)
            singleCandidates[i].baseline /= maxBaseline;
    }
    return singleCandidates;
}

function emitSingleScopeFileQueues(ctx, singleCandidates, rankedFiles, maxFileScore, limit) {
    const { includeRankingMetadata, makeSymbolHit, baselineSymbolHits, baselineHitById, byId, idOfHit } = ctx;
    const normScore = (s) => (maxFileScore > 0 ? s / maxFileScore : s);
    populateBaselineHitsFromItems(
        singleCandidates,
        (c) => c.baseline,
        (c) => `${c.n.name} · ${c.n.kind}`,
        includeRankingMetadata,
        (c) => makeSymbolHit(c.id, c.baseline),
        baselineSymbolHits,
        baselineHitById,
    );
    const topBaseHit = baselineSymbolHits[0];
    const topBaseId = topBaseHit ? idOfHit.get(topBaseHit) : null;
    const topBaseFile = topBaseId ? byId.get(topBaseId)?.path : null;
    const sliceCount = Math.min(rankedFiles.length, !includeRankingMetadata ? Math.max(limit * 2 + 8, 28) : rankedFiles.length);
    let sawTopBaseFile = !topBaseFile || sliceCount === rankedFiles.length;
    for (let i = 0; i < sliceCount; i++) {
        const file = rankedFiles[i];
        if (file.file === topBaseFile) sawTopBaseFile = true;
        appendLexicalFileQueueGroup(ctx, file, normScore(file.score), (member) => member.baselineScore);
    }
    if (!sawTopBaseFile && topBaseFile) {
        const extra = rankedFiles.find((file) => file.file === topBaseFile);
        if (extra) appendLexicalFileQueueGroup(ctx, extra, normScore(extra.score), (member) => member.baselineScore);
    }
}

function emitSingleScopeResults(ctx, singleCandidates, candidateById, rankedFiles, limit = 8) {
    const { needsFileQueues, includeRankingMetadata, makeSymbolHit, symbolHits } = ctx;
    const maxFileScore = rankedFiles ? rankedFiles.reduce((m, f) => (f.score > m ? f.score : m), 0) : 0;
    if (needsFileQueues && rankedFiles) {
        emitSingleScopeFileQueues(ctx, singleCandidates, rankedFiles, maxFileScore, limit);
        return;
    }
    if (rankedFiles) {
        const fileCap = !includeRankingMetadata ? Math.max(limit * 2 + 8, 28) : rankedFiles.length;
        for (const file of rankedFiles.slice(0, fileCap)) {
            const candidate = candidateById?.get(file.representative.id);
            const hit = candidate ? makeSymbolHit(candidate.id, maxFileScore > 0 ? file.score / maxFileScore : file.score) : null;
            if (hit) symbolHits.push(hit);
        }
        return;
    }
    for (const candidate of singleCandidates) {
        const hit = makeSymbolHit(candidate.id, candidate.baseline);
        if (hit) symbolHits.push(hit);
    }
}

const MAX_IN_PREFIX_CSR_CACHE = 8;
function getOrBuildInPrefixTopology(graph, inPrefix, byId) {
    let cache = graph._inPrefixCsrCache;
    const edgeLen = graphEdgeCount(graph);
    if (!cache || cache.nodeLen !== graph.nodes.length || cache.edgeLen !== edgeLen) {
        cache = { nodeLen: graph.nodes.length, edgeLen, byPrefix: new Map() };
        Object.defineProperty(graph, "_inPrefixCsrCache", {
            value: cache,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    const hit = cache.byPrefix.get(inPrefix);
    if (hit) {
        cache.byPrefix.delete(inPrefix);
        cache.byPrefix.set(inPrefix, hit);
        return hit;
    }
    const topology = preparePageRankTopology(graph, (id) => pathUnderPrefix(byId.get(id)?.path ?? "", inPrefix));
    if (cache.byPrefix.size >= MAX_IN_PREFIX_CSR_CACHE) {
        const oldest = cache.byPrefix.keys().next().value;
        if (oldest !== undefined)
            cache.byPrefix.delete(oldest);
    }
    cache.byPrefix.set(inPrefix, topology);
    return topology;
}

function selectTopPprSeeds(lex, maxSeeds = 96, minRatio = 0.15) {
    if (!lex || lex.size <= maxSeeds)
        return lex;
    let maxLex = 0;
    for (const v of lex.values()) {
        if (v > maxLex)
            maxLex = v;
    }
    const floor = maxLex * minRatio;
    const filtered = [];
    for (const [id, v] of lex) {
        if (v >= floor)
            filtered.push([id, v]);
    }
    filtered.sort((a, b) => b[1] - a[1]);
    return new Map(filtered.slice(0, maxSeeds));
}

function rankSingleScopeLexical(ctx, limit = 8) {
    const { symbolDocs, sqliteAllLex, graphRank, graph, inPrefix, byId, testFactor, fileComplement, toFileCandidate, fileQueryWeights } = ctx;
    const lex = sqliteAllLex ?? scoreLexicalSymbolDocs(symbolDocs, ctx);
    let pr;
    if (graphRank && graph && lex.size > 0) {
        const pprSeeds = selectTopPprSeeds(lex);
        if (inPrefix) {
            const topology = getOrBuildInPrefixTopology(graph, inPrefix, byId);
            pr = personalizedPageRankPrepared(topology, pprSeeds, { rescueFloor: RESCUE_FLOOR });
        }
        else {
            pr = personalizedPageRank(graph, pprSeeds, { rescueFloor: RESCUE_FLOOR });
        }
    }
    else {
        pr = new Map();
    }
    let singleCandidates = buildSingleScopeCandidates(lex, pr, byId, testFactor);
    singleCandidates = applyNeighborhoodAndTestLinking(singleCandidates, ctx);
    if (ctx.semanticCandidates && ctx.semanticCandidates.length > 0) {
        singleCandidates = fuseLexicalAndSemanticCandidates(singleCandidates, ctx.semanticCandidates, byId, testFactor, { ...ctx.askOpts, inPrefix });
    }
    const candidateById = fileComplement ? new Map(singleCandidates.map((c) => [c.id, c])) : undefined;
    const rankedFiles = fileComplement
        ? rankFilesBounded(singleCandidates.map((c) => toFileCandidate(c.id, c.n, c.lexical, c.graph, c.rankFactor, c.baseline)), fileQueryWeights)
        : undefined;
    emitSingleScopeResults(ctx, singleCandidates, candidateById, rankedFiles, limit);
}

function promoteLockedTopLeader(baselineTop, fileQueue, includeRankingMetadata, key, matchedOf, matchedStrongOf, selectionGroupOf) {
    if (includeRankingMetadata || !baselineTop.title.endsWith(" · file") || !fileQueue[0] || fileQueue[0].title.endsWith(" · file"))
        return baselineTop;
    const lockedLeader = { ...fileQueue[0], score: baselineTop.score };
    matchedOf.set(lockedLeader, matchedOf.get(fileQueue[0]) ?? matchedOf.get(baselineTop) ?? 0);
    matchedStrongOf.set(lockedLeader, matchedStrongOf.get(fileQueue[0]) ?? matchedStrongOf.get(baselineTop) ?? 0);
    selectionGroupOf.set(lockedLeader, selectionGroupOf.get(fileQueue[0]) ?? key);
    return lockedLeader;
}

function tryLockTopBaselineGroup(ctx, unlockedGroups, baselineScored, limit) {
    const { fileTopLock, fileFirst, wantsTests, includeRankingMetadata, selectionGroupOf, matchedOf, matchedStrongOf, fileQueueHitsByGroup, baselineQueueHitsByGroup } = ctx;
    if (!fileTopLock || !fileFirst || !baselineScored[0])
        return { projectedGroups: unlockedGroups, lockedGroupKey: undefined };
    const baselineTop = baselineScored[0];
    const key = selectionGroupOf.get(baselineTop) ?? "locked:top";
    const existing = unlockedGroups.find((group) => group.key === key);
    const topUnlocked = unlockedGroups[0];
    const baselineCov = existing?.coverage ?? matchedOf.get(baselineTop) ?? 0;
    const unlockedCov = topUnlocked?.coverage ?? 0;
    const baselineGroupScore = existing?.hits[0]?.score ?? baselineTop.score;
    const unlockedTopScore = topUnlocked?.hits[0]?.score ?? 0;
    if ((!wantsTests && isTestPath(baselineTop.pointer)) || baselineCov < unlockedCov || baselineGroupScore < unlockedTopScore)
        return { projectedGroups: unlockedGroups, lockedGroupKey: undefined };
    const fileQueue = !includeRankingMetadata ? (fileQueueHitsByGroup.get(key)?.() ?? []) : [];
    const baselineQueue = includeRankingMetadata || limit > unlockedGroups.length
        ? baselineQueueHitsByGroup.get(key)?.() ?? baselineScored.filter((hit) => (selectionGroupOf.get(hit) ?? "") === key)
        : fileQueue;
    const lockedLeader = promoteLockedTopLeader(baselineTop, fileQueue, includeRankingMetadata, key, matchedOf, matchedStrongOf, selectionGroupOf);
    const locked = existing
        ? { ...existing, hits: [lockedLeader, ...baselineQueue.filter((hit) => !sameHit(hit, lockedLeader) && (includeRankingMetadata || !hit.title.endsWith(" · file")))] }
        : { key, hits: baselineQueue.length ? baselineQueue : [lockedLeader], coverage: matchedOf.get(baselineTop) ?? 0, coverageStrong: matchedStrongOf.get(baselineTop) ?? 0 };
    matchedOf.set(lockedLeader, locked.coverage);
    matchedStrongOf.set(lockedLeader, locked.coverageStrong);
    return {
        lockedGroupKey: key,
        projectedGroups: [locked, ...unlockedGroups.filter((group) => group.key !== key)],
    };
}

function applyFileTopLockAndProjectGroups(ctx, unlockedGroups, baselineScored, limit) {
    const { fileTopLock, fileFirst, includeRankingMetadata, fileQueueHitsByGroup } = ctx;
    const { projectedGroups, lockedGroupKey } = tryLockTopBaselineGroup(ctx, unlockedGroups, baselineScored, limit);
    if (!fileTopLock || !fileFirst || includeRankingMetadata)
        return projectedGroups;
    const materializeAll = limit > projectedGroups.length;
    return projectedGroups.map((group, idx) => {
        if (group.key === lockedGroupKey || (!materializeAll && idx >= 3))
            return group;
        const materialize = fileQueueHitsByGroup.get(group.key);
        if (!materialize)
            return group;
        const hits = materialize().filter((h, hIdx) => hIdx === 0 || !h.title.endsWith(" · file"));
        return { ...group, hits };
    });
}

function buildLexicalRankingMetadata(unlockedGroups, baselineScored, selectionGroupOf, matchedOf, matchedStrongOf, limit) {
    return {
        groups: unlockedGroups.slice(0, limit).map((group) => ({
            ...group,
            hits: group.hits.slice(0, limit),
            baselineHits: baselineScored
                .filter((hit) => selectionGroupOf.get(hit) === group.key)
                .slice(0, limit),
        })),
        baseline: baselineScored.slice(0, limit).map((hit, index) => ({
            group: selectionGroupOf.get(hit) ?? `ungrouped:${index}`,
            hit,
        })),
        baselineCoverage: baselineScored[0] ? matchedOf.get(baselineScored[0]) ?? 0 : undefined,
        baselineCoverageStrong: baselineScored[0] ? matchedStrongOf.get(baselineScored[0]) ?? 0 : undefined,
    };
}

class LazyHitShareMap extends Map {
    constructor(compute) {
        super();
        this._compute = compute;
    }

    get(hit) {
        if (super.has(hit))
            return super.get(hit);
        if (!hit || !this._compute)
            return undefined;
        return this._compute(hit);
    }
}

function createLexicalSymbolHitMaker(byId, getDoc, q, effQ, idf, dfltIdf, qStemOf, matchedOf, matchedStrongOf, selectionGroupOf, idOfHit) {
    const hitCache = new Map();
    const baseOfHit = new WeakMap();
    const useExactShare = q.size === 0 && effQ.size > 0;
    const ensureShares = (base) => {
        if (base.sharesReady)
            return;
        base.sharesReady = true;
        const d = getDoc(base.id);
        if (!d)
            return;
        if (useExactShare) {
            const exName = counts(tokenizeExact(base.n.name ?? ""));
            base.matched = matchedIdfShare(effQ, [d.exactIdent ?? EMPTY_TF_MAP, d.literals ?? EMPTY_TF_MAP, d.name, d.path], idf, dfltIdf);
            base.matchedStrong = isFileLikeNode(base.n) ? 0 : matchedIdfShare(effQ, [exName, d.literals ?? EMPTY_TF_MAP, d.name], idf, dfltIdf);
        }
        else {
            base.matched = matchedIdfShare(q, [d.name, d.path, d.sig ?? EMPTY_TF_MAP, d.summary ?? EMPTY_TF_MAP, d.literals ?? EMPTY_TF_MAP, d.body], idf, dfltIdf, [d.nameStems, d.pathStems, d.sigStems ?? EMPTY_TF_MAP, d.summaryStems ?? EMPTY_TF_MAP, undefined, d.bodyStems], qStemOf);
            base.matchedStrong = strongShare(q, base.n, d, idf, dfltIdf, qStemOf);
        }
    };
    const computeHitShares = (hit, wantStrong) => {
        const base = baseOfHit.get(hit);
        if (!base)
            return undefined;
        ensureShares(base);
        matchedOf.set(hit, base.matched);
        matchedStrongOf.set(hit, base.matchedStrong);
        return wantStrong ? base.matchedStrong : base.matched;
    };
    matchedOf._compute = (hit) => computeHitShares(hit, false);
    matchedStrongOf._compute = (hit) => computeHitShares(hit, true);
    return (id, hitScore, scope) => {
        let base = hitCache.get(id);
        if (!base) {
            const n = byId.get(id);
            if (!n)
                return null;
            base = {
                id,
                n,
                title: `${n.name} · ${n.kind}`,
                pointer: n.span && (!isFileLikeNode(n) || n.kind === "doc") ? `${n.path}:${n.span}` : n.path,
                snippet: n.summary?.split("\n")[0].trim() || n.signature || "",
                sharesReady: false,
                matched: 0,
                matchedStrong: 0,
                group: `file:${n.path}`,
            };
            hitCache.set(id, base);
        }
        const hit = {
            kind: "symbol",
            title: base.title,
            pointer: base.pointer,
            snippet: base.snippet,
            score: hitScore,
            ...(scope === undefined ? {} : { scope }),
        };
        baseOfHit.set(hit, base);
        selectionGroupOf.set(hit, base.group);
        idOfHit.set(hit, id);
        return hit;
    };
}

function recordExactQueryTokenMatch(tok, idx, query, rawCodeIdents, codeAnchoredExact) {
    const before = idx > 0 ? query[idx - 1] : "";
    const after = query[idx + tok.length] ?? "";
    const nextAfter = query[idx + tok.length + 1] ?? "";
    const hasAfterDot = after === "." && /[A-Za-z0-9_]/.test(nextAfter);
    const hasAfterColon = after === ":" && /[A-Za-z0-9_:]/.test(nextAfter);
    const hasBoundarySyntax = before === "`" || after === "`" || after === "(" || before === "." || hasAfterDot || before === ":" || hasAfterColon || before === "#" || after === "#";
    const isCodeShape = /[a-z][A-Z]|_|^[A-Z][a-z0-9]+[A-Z]|[A-Z]{2,}|[0-9]/.test(tok);
    if (!hasBoundarySyntax && !isCodeShape) return;
    if (tok.length >= 2) rawCodeIdents.add(tok.toLowerCase());
    for (const sub of tokenizeExact(tok)) codeAnchoredExact.add(sub);
}

function extractQueryExactState(query, qTerms) {
    const codeAnchoredExact = new Set();
    const rawCodeIdents = new Set();
    for (const m of query.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
        recordExactQueryTokenMatch(m[0], m.index ?? 0, query, rawCodeIdents, codeAnchoredExact);
    }
    for (const m of query.matchAll(/`([^`\n]+)`/g)) {
        for (const sub of tokenizeExact(m[1])) codeAnchoredExact.add(sub);
        const trimmed = m[1].trim().toLowerCase();
        if (/^[a-z_][a-z0-9_]*$/.test(trimmed) && trimmed.length >= 2) rawCodeIdents.add(trimmed);
    }
    const qActiveExact = qTerms.length === 0 ? [...new Set(tokenizeExact(query))] : [...codeAnchoredExact];
    if (qTerms.length === 0 && rawCodeIdents.size === 0) {
        for (const t of qActiveExact) rawCodeIdents.add(t);
    }
    return { qActiveExact, rawCodeIdents, codeAnchoredExact };
}

function sqliteIdfVal(d, docCount, dfltIdf) {
    return d > 0 ? Math.log(1 + docCount / (1 + d)) : dfltIdf;
}

function sqliteDfVal(df, chan, term) {
    return df?.[chan]?.get(term) ?? 0;
}

function computeSqliteQueryIdfs(docCount, df, qState) {
    const dfltIdf = Math.log(1 + docCount);
    const { qTerms, qAlts, qStems, qLiterals, qActiveExact } = qState;
    const idf = new Map();
    const qIdfs = qTerms.map((t, idx) => {
        const alt = qAlts[idx];
        const stem = qStems[idx];
        const d = Math.max(
            sqliteDfVal(df, "name", t), sqliteDfVal(df, "path", t), sqliteDfVal(df, "sig", t),
            sqliteDfVal(df, "summary", t), sqliteDfVal(df, "body", t),
            sqliteDfVal(df, "name", alt), sqliteDfVal(df, "body", alt),
            stem ? Math.round(sqliteDfVal(df, "stem", stem) * 0.65) : 0,
        );
        const w = sqliteIdfVal(d, docCount, dfltIdf);
        idf.set(t, w);
        return w;
    });
    const qLiteralIdfs = qLiterals.map((lit) => {
        const w = sqliteIdfVal(sqliteDfVal(df, "literals", lit), docCount, dfltIdf);
        idf.set(lit, w);
        return w;
    });
    const qExactIdfs = qActiveExact.map((ex) => {
        const w = sqliteIdfVal(sqliteDfVal(df, "exact_ident", ex), docCount, dfltIdf);
        if (!idf.has(ex))
            idf.set(ex, w);
        return w;
    });
    qState.qIdfs = qIdfs;
    qState.totalQueryIdf = qIdfs.reduce((a, w) => a + w, 0) || 1;
    qState.qLiteralIdfs = qLiteralIdfs;
    qState.qExactIdfs = qExactIdfs;
    return { idf, dfltIdf };
}

function getSqliteDocChanMap(docTfs, chan) {
    switch (chan) {
    case "name":
        return docTfs.name;
    case "path":
        return docTfs.path;
    case "sig":
        return docTfs.sig;
    case "summary":
        return docTfs.summary;
    case "body":
        return docTfs.body;
    case "literals":
        return docTfs.literals;
    case "exact_ident":
        return docTfs.exact_ident;
    case "stem":
        return docTfs.stem;
    default:
        return null;
    }
}

function groupSqlitePostingsByDoc(postings) {
    const tfByDoc = new Map();
    if (!postings)
        return tfByDoc;
    const addChan = (chanMap, prop) => {
        if (!(chanMap instanceof Map))
            return;
        for (const [term, arr] of chanMap) {
            for (let i = 0; i < arr.length; i++) {
                const pair = arr[i];
                const docId = pair[0];
                let entry = tfByDoc.get(docId);
                if (!entry) {
                    entry = { name: null, path: null, sig: null, summary: null, literals: null, body: null, stem: null, exact_ident: null };
                    tfByDoc.set(docId, entry);
                }
                let tMap = entry[prop];
                if (!tMap) {
                    tMap = new Map();
                    entry[prop] = tMap;
                }
                tMap.set(term, pair[1]);
            }
        }
    };
    addChan(postings.name, "name");
    addChan(postings.path, "path");
    addChan(postings.sig, "sig");
    addChan(postings.summary, "summary");
    addChan(postings.literals, "literals");
    addChan(postings.body, "body");
    addChan(postings.stem, "stem");
    addChan(postings.exact_ident, "exact_ident");
    return tfByDoc;
}

function buildSqliteAvgLensObj(avgLens) {
    return {
        name: Math.max(1, avgLens?.name ?? 1),
        path: Math.max(1, avgLens?.path ?? 1),
        sig: Math.max(4, avgLens?.sig ?? 4),
        summary: Math.max(6, avgLens?.summary ?? 6),
        literals: Math.max(3, avgLens?.literals ?? 3),
        body: Math.max(1, avgLens?.body ?? 1),
        exact_ident: Math.max(8, avgLens?.exact_ident ?? 8),
    };
}

const COMPOUND_STEM_TARGETS = new Set([
    "variabl", "integ", "integer", "unsign", "sign", "bit", "binary", "width", "coordin", "fram", "modify", "time", "property",
]);
const MAX_PATH_LEX_CACHE = 4096;
const pathLexCache = new Map();

function getOrCreatePathLexEntry(rawPath) {
    const key = rawPath ?? "";
    let entry = pathLexCache.get(key);
    if (entry !== undefined)
        return entry;
    const slashIdx = key ? key.lastIndexOf("/") : -1;
    const baseNameLower = (slashIdx >= 0 ? key.slice(slashIdx + 1) : key).toLowerCase();
    const extDotIdx = baseNameLower.lastIndexOf(".");
    const fileStemLower = extDotIdx >= 0 ? baseNameLower.slice(0, extDotIdx) : baseNameLower;
    entry = {
        rawPath: key,
        baseNameLower,
        fileStemLower,
        isIndexFile: /^(?:init|index|mod)$/.test(fileStemLower),
        pathBag: null,
        pathStems: null,
    };
    if (pathLexCache.size >= MAX_PATH_LEX_CACHE)
        pathLexCache.clear();
    pathLexCache.set(key, entry);
    return entry;
}

function getPathEntryBag(entry) {
    return (entry.pathBag ??= counts(tokenize(entry.rawPath)));
}

function getPathEntryStems(entry) {
    return (entry.pathStems ??= stemCounts(getPathEntryBag(entry)));
}

function canSkipStemByPrefix(stem, rawText, lex, lowerProp) {
    if (stem.length < 4 || COMPOUND_STEM_TARGETS.has(stem))
        return false;
    const low = lex[lowerProp] ?? (lex[lowerProp] = rawText.toLowerCase());
    return !low.includes(stem.slice(0, 3));
}

function checkFieldStemCached(lex, rawText, stemsProp, bagGetter, lowerProp, stem) {
    if (!rawText)
        return false;
    let stems = lex[stemsProp];
    if (!stems) {
        if (canSkipStemByPrefix(stem, rawText, lex, lowerProp))
            return false;
        stems = (lex[stemsProp] = stemCounts(lex[bagGetter]));
    }
    return stems.has(stem);
}

function matchSqliteStemTf(chan, stem, docTfs, lex) {
    if (!stem)
        return 0;
    if (chan === "body") {
        const st = docTfs.stem?.get(stem) ?? 0;
        return st > 0 ? st * 0.85 : 0;
    }
    return lex.hasFieldStem(chan, stem) ? 0.85 : 0;
}

function ensureSqliteNormSpan(docMeta) {
    if (docMeta._normSpan !== undefined)
        return docMeta._normSpan;
    const normSpan = /^\d+(?:-\d+)?$/.test(String(docMeta.span ?? ""))
        ? `L${String(docMeta.span).replace(/-/, "-L")}`
        : docMeta.span;
    if ("_normSpan" in docMeta) {
        docMeta._normSpan = normSpan;
    }
    else {
        Object.defineProperty(docMeta, "_normSpan", {
            value: normSpan,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return normSpan;
}

function ensureSqliteEffectiveNode(docId, docMeta, normSpan, baseById, extraById, extraNodes) {
    const id = docMeta.nodeId ?? String(docMeta.id ?? docId ?? "");
    let node = baseById.get(id) ?? extraById.get(id);
    if (!node) {
        node = {
            id,
            path: docMeta.path,
            kind: docMeta.kind,
            name: docMeta.name,
            span: normSpan,
            signature: docMeta.signature,
            summary: docMeta.summary,
            exported: docMeta.exported,
        };
        extraById.set(id, node);
        extraNodes.push(node);
    }
    return { id, node };
}

class SqliteDocLexStatic {
    constructor(docMeta, normSpan, node, owner) {
        const pathEntry = getOrCreatePathLexEntry(docMeta.path);
        const sp = spanRange(normSpan);
        const spanLines = sp ? sp.end - sp.start + 1 : 1;
        const ownerLower = owner ? owner.toLowerCase() : "";

        this._docMeta = docMeta;
        this._pathEntry = pathEntry;
        this.normSpan = normSpan;
        this.owner = owner;
        this.baseNameLower = pathEntry.baseNameLower;
        this.fileStemLower = pathEntry.fileStemLower;
        this.isIndexFile = pathEntry.isIndexFile;
        this.ownerLower = ownerLower;
        this.bareLower = getBareSymbolNameLower(docMeta.name ?? "");
        this.spanLines = spanLines;
        this.singleWordMethod = Boolean(ownerLower && !node.name.includes("_") && !/[A-Z]/.test(node.name.slice(1)));
        this._nameLower = null;
        this._sigLower = null;
        this._sumLower = null;
        this._nameBag = null;
        this._sigBag = null;
        this._sumBag = null;
        this._nameStems = null;
        this._sigStems = null;
        this._sumStems = null;
        this._fLens = null;
        this._nameExact = undefined;
    }

    get nameBag() { return (this._nameBag ??= counts(tokenize(this._docMeta.name ?? ""))); }
    get pathBag() { return getPathEntryBag(this._pathEntry); }
    get sigBag() { return (this._sigBag ??= counts(tokenize(this._docMeta.signature ?? ""))); }
    get sumBag() { return (this._sumBag ??= counts(tokenize(this._docMeta.summary ?? ""))); }
    get nameStems() { return (this._nameStems ??= stemCounts(this.nameBag)); }
    get pathStems() { return getPathEntryStems(this._pathEntry); }
    get sigStems() { return (this._sigStems ??= stemCounts(this.sigBag)); }
    get sumStems() { return (this._sumStems ??= stemCounts(this.sumBag)); }

    get fLens() {
        return (this._fLens ??= this._docMeta.fieldLens ?? {
            name: this.nameBag.size,
            path: this.pathBag.size,
            sig: this.sigBag.size,
            summary: this.sumBag.size,
            literals: 0,
            body: 1,
            exact_ident: 1,
        });
    }

    get nameExact() {
        if (this._nameExact !== undefined)
            return this._nameExact;
        return (this._nameExact = isFileLikeNode(this._docMeta) ? null : new Set(tokenizeExact(this._docMeta.name ?? "")));
    }

    get proseHeavy() {
        return this._docMeta.kind !== "doc" && (this.fLens.body ?? 0) >= 60 && ((this.fLens.body ?? 0) / Math.max(8, this.spanLines) >= 3.5);
    }

    hasFieldStem(chan, stem) {
        if (this._fLens && (this._fLens[chan] ?? 0) === 0)
            return false;
        switch (chan) {
        case "path":
            return this._docMeta.path ? getPathEntryStems(this._pathEntry).has(stem) : false;
        case "name":
            return checkFieldStemCached(this, this._docMeta.name, "_nameStems", "nameBag", "_nameLower", stem);
        case "sig":
            return checkFieldStemCached(this, this._docMeta.signature, "_sigStems", "sigBag", "_sigLower", stem);
        case "summary":
            return checkFieldStemCached(this, this._docMeta.summary, "_sumStems", "sumBag", "_sumLower", stem);
        default:
            return false;
        }
    }
}

class SqliteLexCandidate {
    constructor(node = null, lex = null, docTfs = null) {
        this.reset(node, lex, docTfs);
    }

    reset(node, lex, docTfs) {
        this.n = node;
        this._lex = lex;
        this._docTfs = docTfs;
        if (lex) {
            this.spanLines = lex.spanLines;
            this.baseNameLower = lex.baseNameLower;
            this.fileStemLower = lex.fileStemLower;
            this.isIndexFile = lex.isIndexFile;
            this.ownerLower = lex.ownerLower;
            this.bareLower = lex.bareLower;
            this.singleWordMethod = lex.singleWordMethod;
        }
    }

    get fieldLens() { return this._lex.fLens; }
    get nameTokenCount() { return this._lex.fLens.name ?? this._lex.nameBag.size; }
    get proseHeavy() { return this._lex.proseHeavy; }
    get nameExact() { return this._lex.nameExact; }

    getFieldTf(chan, t, alt, stem) {
        const docTfs = this._docTfs;
        if (chan === "literals")
            return docTfs.literals?.get(t) ?? 0;
        if (chan === "exact_ident")
            return docTfs.exact_ident?.get(t) ?? 0;
        const chanMap = getSqliteDocChanMap(docTfs, chan);
        if (chanMap) {
            const exact = chanMap.get(t);
            if (exact !== undefined && exact > 0)
                return exact;
            if (alt) {
                const p = chanMap.get(alt);
                if (p !== undefined && p > 0)
                    return p * 0.9;
            }
        }
        return matchSqliteStemTf(chan, stem, docTfs, this._lex);
    }
}

class SqliteDocRecord {
    constructor(lex, docTfs) {
        this._lex = lex;
        this.literals = docTfs.literals ?? EMPTY_TF_MAP;
        this.body = docTfs.body ?? EMPTY_TF_MAP;
        this.exactIdent = docTfs.exact_ident ?? EMPTY_TF_MAP;
        this.bodyStems = docTfs.stem ?? EMPTY_TF_MAP;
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

function ensureSqliteDocLexStatic(docMeta, normSpan, node) {
    const owner = node.owner ?? "";
    let lex = docMeta._lexStatic;
    if (!lex || lex.normSpan !== normSpan || lex.owner !== owner) {
        lex = new SqliteDocLexStatic(docMeta, normSpan, node, owner);
        if ("_lexStatic" in docMeta) {
            docMeta._lexStatic = lex;
        }
        else {
            Object.defineProperty(docMeta, "_lexStatic", {
                value: lex,
                enumerable: false,
                configurable: true,
                writable: true,
            });
        }
    }
    return lex;
}

function recordSqliteScopeHit(sqliteScoreByScope, sqliteHasIdentByScope, scopes, nodePath, id, total, hasIdentMatch) {
    if (!sqliteScoreByScope || !scopes)
        return;
    const sc = scopeOf(nodePath, scopes).prefix;
    let m = sqliteScoreByScope.get(sc);
    if (!m) {
        m = new Map();
        sqliteScoreByScope.set(sc, m);
    }
    m.set(id, total);
    if (hasIdentMatch)
        sqliteHasIdentByScope.set(sc, true);
}

let fastPhase1ScoreBuf = new Float64Array(0);
let fastPhase1SeenBuf = new Uint8Array(0);
let fastPhase1Touched = new Int32Array(4096);

function ensureFastPhase1Scratch(cap) {
    if (fastPhase1ScoreBuf.length < cap) {
        const nextCap = Math.max(cap, 1024);
        fastPhase1ScoreBuf = new Float64Array(nextCap);
        fastPhase1SeenBuf = new Uint8Array(nextCap);
    }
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

function accumulatePackedChannel(packedMap, term, w, normDenomBase, normSlope, lensArr, avgLen, docTables, touchedCount) {
    if (!term || !packedMap)
        return touchedCount;
    const packed = packedMap.get(term);
    if (!packed || packed.length === 0)
        return touchedCount;
    const { cap, valid } = docTables;
    const invAvg = 1 / Math.max(1, avgLen || 1);
    const k1Plus1 = BM25F_K1 + 1;
    for (let i = 0; i < packed.length; i += 2) {
        const docId = packed[i];
        if (docId <= 0 || docId >= cap || !valid[docId])
            continue;
        if (!fastPhase1SeenBuf[docId]) {
            fastPhase1SeenBuf[docId] = 1;
            touchedCount = pushTouchedDocId(touchedCount, docId);
        }
        const norm = Math.max(0.75, normDenomBase + normSlope * (lensArr[docId] * invAvg));
        const pseudo = w * (packed[i + 1] / norm);
        fastPhase1ScoreBuf[docId] += (pseudo * k1Plus1) / (pseudo + BM25F_K1);
    }
    return touchedCount;
}

function accumulatePackedBodyAndStem(packedPostings, t, alt, stem, wIdf, avgObj, docTables, touchedCount) {
    const { cap, valid, lenBody } = docTables;
    const invBodyAvg = 1 / Math.max(1, avgObj.body || 1);
    const k1Plus1 = BM25F_K1 + 1;
    const addPacked = (packed, mult) => {
        if (!packed || packed.length === 0)
            return;
        for (let i = 0; i < packed.length; i += 2) {
            const docId = packed[i];
            if (docId <= 0 || docId >= cap || !valid[docId])
                continue;
            if (!fastPhase1SeenBuf[docId]) {
                fastPhase1SeenBuf[docId] = 1;
                touchedCount = pushTouchedDocId(touchedCount, docId);
            }
            const lenB = lenBody[docId] || 1;
            const bNorm = Math.max(0.85, 0.25 + 0.75 * (lenB * invBodyAvg));
            const pseudo = (0.9 * (packed[i + 1] * mult)) / bNorm;
            fastPhase1ScoreBuf[docId] += wIdf * ((pseudo * k1Plus1) / (pseudo + BM25F_K1));
        }
    };
    addPacked(packedPostings.body?.get(t), 1);
    if (alt)
        addPacked(packedPostings.body?.get(alt), 0.9);
    if (stem)
        addPacked(packedPostings.stem?.get(stem), 0.55);
    return touchedCount;
}

let topKHeapIds = new Int32Array(0);
let topKHeapScores = new Float64Array(0);

function siftDownMinTopK(heapIds, heapScores, size, idx) {
    const id = heapIds[idx];
    const s = heapScores[idx];
    const half = size >>> 1;
    while (idx < half) {
        let child = (idx << 1) + 1;
        let cId = heapIds[child];
        let cS = heapScores[child];
        const right = child + 1;
        if (right < size) {
            const rS = heapScores[right];
            const rId = heapIds[right];
            if (rS < cS || (rS === cS && rId > cId)) {
                child = right;
                cId = rId;
                cS = rS;
            }
        }
        if (s < cS || (s === cS && id > cId))
            break;
        heapIds[idx] = cId;
        heapScores[idx] = cS;
        idx = child;
    }
    heapIds[idx] = id;
    heapScores[idx] = s;
}

function extractTopKDocCandidatesFromHeap(docTables, touchedCount, topLimit) {
    const { pagerank, isDoc } = docTables;
    if (topKHeapIds.length < topLimit) {
        topKHeapIds = new Int32Array(topLimit);
        topKHeapScores = new Float64Array(topLimit);
    }
    const hIds = topKHeapIds;
    const hScores = topKHeapScores;
    for (let i = 0; i < topLimit; i++) {
        const id = fastPhase1Touched[i];
        hIds[i] = id;
        hScores[i] = fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2));
        fastPhase1ScoreBuf[id] = 0;
        fastPhase1SeenBuf[id] = 0;
    }
    for (let i = (topLimit >>> 1) - 1; i >= 0; i--) siftDownMinTopK(hIds, hScores, topLimit, i);
    for (let i = topLimit; i < touchedCount; i++) {
        const id = fastPhase1Touched[i];
        const s = fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2));
        fastPhase1ScoreBuf[id] = 0;
        fastPhase1SeenBuf[id] = 0;
        if (s > hScores[0] || (s === hScores[0] && id < hIds[0])) {
            hIds[0] = id;
            hScores[0] = s;
            siftDownMinTopK(hIds, hScores, topLimit, 0);
        }
    }
    const candidates = Array.from({ length: topLimit }, (_, i) => ({ id: hIds[i], s: hScores[i] }));
    candidates.sort((a, b) => b.s - a.s || a.id - b.id);
    return candidates;
}

function selectRankedDocIdsFromPacked(postingsData, qState, avgObj, topLimit = 0) {
    const { packedPostings, docTables } = postingsData;
    ensureFastPhase1Scratch(docTables.cap);
    let touchedCount = 0;
    const { qTerms, qAlts, qStems, qIdfs, qLiterals, qLiteralIdfs, qActiveExact, qExactIdfs, qLen } = qState;
    const { lenName, lenPath, lenSig, lenSummary, lenLiterals, lenExact, pagerank, isDoc } = docTables;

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
        touchedCount = accumulatePackedBodyAndStem(packedPostings, t, alt, stem, wIdf, avgObj, docTables, touchedCount);
    }
    for (let li = 0; li < qLiterals.length; li++) {
        touchedCount = accumulatePackedChannel(packedPostings.literals, qLiterals[li], 5.8 * qLiteralIdfs[li], 0.5, 0.5, lenLiterals, avgObj.literals, docTables, touchedCount);
    }
    for (let ei = 0; ei < qActiveExact.length; ei++) {
        touchedCount = accumulatePackedChannel(packedPostings.exact_ident, qActiveExact[ei], BM25F_EXACT_IDENT_W * qExactIdfs[ei], 0.65, 0.35, lenExact, avgObj.exact_ident, docTables, touchedCount);
    }

    if (topLimit > 0 && touchedCount > topLimit) return extractTopKDocCandidatesFromHeap(docTables, touchedCount, topLimit);
    const candidates = new Array(touchedCount);
    for (let i = 0; i < touchedCount; i++) {
        const id = fastPhase1Touched[i];
        const s = fastPhase1ScoreBuf[id] * (isDoc[id] ? DOC_RANK_FACTOR : 1) * (1 + Math.min(0.2, pagerank[id] * 0.2));
        candidates[i] = { id, s };
        fastPhase1ScoreBuf[id] = 0;
        fastPhase1SeenBuf[id] = 0;
    }
    if (candidates.length > 320) candidates.sort((a, b) => b.s - a.s || a.id - b.id);
    return candidates;
}

function collectHydratedTopDocsForScoring(postingsData, rankedCandidates, inPrefix, scopes, kLimit = null) {
    const kBase = kLimit ?? (inPrefix ? 480 : (scopes && scopes.length > 1 ? 450 : 280));
    if (rankedCandidates.length <= kBase + 40)
        return postingsData.hydrateDocs(rankedCandidates.map((c) => c.id));
    let hydrated = postingsData.hydrateDocs(rankedCandidates.slice(0, kBase).map((c) => c.id));
    if (inPrefix) {
        let matched = 0;
        for (const doc of hydrated.values()) {
            if (pathUnderPrefix(doc.path, inPrefix))
                matched++;
        }
        let cursor = kBase;
        while (matched < 96 && cursor < rankedCandidates.length && cursor < 2400) {
            const nextEnd = Math.min(rankedCandidates.length, cursor + 480);
            const more = postingsData.hydrateDocs(rankedCandidates.slice(cursor, nextEnd).map((c) => c.id));
            for (const [docId, doc] of more) {
                hydrated.set(docId, doc);
                if (pathUnderPrefix(doc.path, inPrefix))
                    matched++;
            }
            cursor = nextEnd;
        }
    }
    return hydrated;
}

let packedSelectMaskBuf = new Uint8Array(0);
let packedSelectSortedBuf = new Int32Array(0);

function recordSelectedDocTermTf(tfByDoc, docId, prop, term, tf) {
    let entry = tfByDoc.get(docId);
    if (!entry) {
        entry = { name: null, path: null, sig: null, summary: null, literals: null, body: null, stem: null, exact_ident: null };
        tfByDoc.set(docId, entry);
    }
    let tMap = entry[prop];
    if (!tMap) entry[prop] = (tMap = new Map());
    tMap.set(term, tf);
}

function collectSelectedFromLargePosting(tfByDoc, prop, term, packed, sortedIds, selCount, firstId, lastId) {
    const pairCount = packed.length >>> 1;
    let lo = 0;
    for (let k = 0; k < selCount && lo < pairCount; k++) {
        const target = sortedIds[k];
        if (target < firstId) continue;
        if (target > lastId) break;
        let hi = pairCount - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            const d = packed[mid << 1];
            if (d < target) lo = mid + 1;
            else if (d > target) hi = mid - 1;
            else {
                recordSelectedDocTermTf(tfByDoc, target, prop, term, packed[(mid << 1) + 1]);
                lo = mid + 1;
                break;
            }
        }
    }
}

function collectSelectedFromScanPosting(tfByDoc, prop, term, packed, mask, minSelId, maxSelId) {
    const pairCount = packed.length >>> 1;
    let startIdx = 0;
    if (packed[0] < minSelId && pairCount >= 32) {
        let lo = 0;
        let hi = pairCount - 1;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (packed[mid << 1] < minSelId) lo = mid + 1;
            else hi = mid;
        }
        startIdx = lo << 1;
    }
    for (let i = startIdx; i < packed.length; i += 2) {
        const docId = packed[i];
        if (docId > maxSelId) break;
        if (docId >= 0 && docId < mask.length && mask[docId]) recordSelectedDocTermTf(tfByDoc, docId, prop, term, packed[i + 1]);
    }
}

function addChannelPostingsToSelectedDocs(chanMap, prop, tfByDoc, mask, sortedIds, selCount, minSelId, maxSelId) {
    if (!(chanMap instanceof Map) || chanMap.size === 0) return;
    const bsearchThreshold = selCount * 16;
    for (const [term, packed] of chanMap) {
        const pairCount = packed.length >>> 1;
        if (pairCount === 0) continue;
        const firstId = packed[0];
        const lastId = packed[(pairCount - 1) << 1];
        if (lastId < minSelId || firstId > maxSelId) continue;
        if (pairCount > bsearchThreshold) {
            collectSelectedFromLargePosting(tfByDoc, prop, term, packed, sortedIds, selCount, firstId, lastId);
        } else {
            collectSelectedFromScanPosting(tfByDoc, prop, term, packed, mask, minSelId, maxSelId);
        }
    }
}

function groupPackedPostingsForSelectedDocs(packedPostings, selectedDocIds, docTablesCap = 0) {
    const tfByDoc = new Map();
    const selCount = selectedDocIds.size;
    if (!packedPostings || selCount === 0) return tfByDoc;
    let maxDocId = docTablesCap;
    if (maxDocId <= 0) for (const id of selectedDocIds.keys()) if (id >= maxDocId) maxDocId = id + 1;
    if (packedSelectMaskBuf.length < maxDocId) packedSelectMaskBuf = new Uint8Array(Math.max(maxDocId, 1024));
    if (packedSelectSortedBuf.length < selCount) packedSelectSortedBuf = new Int32Array(Math.max(selCount, 512));
    const mask = packedSelectMaskBuf;
    const sortedIds = packedSelectSortedBuf.subarray(0, selCount);
    let si = 0;
    for (const id of selectedDocIds.keys()) {
        sortedIds[si++] = id;
        if (id >= 0 && id < mask.length) mask[id] = 1;
    }
    sortedIds.sort();
    const minSelId = sortedIds[0];
    const maxSelId = sortedIds[selCount - 1];
    try {
        for (const prop of ["name", "path", "sig", "summary", "literals", "body", "stem", "exact_ident"]) {
            addChannelPostingsToSelectedDocs(packedPostings[prop], prop, tfByDoc, mask, sortedIds, selCount, minSelId, maxSelId);
        }
    } finally {
        for (let k = 0; k < selCount; k++) {
            const id = sortedIds[k];
            if (id >= 0 && id < mask.length) mask[id] = 0;
        }
    }
    return tfByDoc;
}

function prepareSqlitePostingsScoring(postingsData, inPrefix, scopes, baseById, qState, _qStemOf, testFactor, fileComplement, rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById) {
    const { docCount, avgLens, df } = postingsData;
    const { idf, dfltIdf } = computeSqliteQueryIdfs(docCount, df, qState);
    const avgObj = buildSqliteAvgLensObj(avgLens);
    let docs;
    let tfByDoc;
    if (postingsData.packedPostings && postingsData.docTables) {
        const isLargeSingleScope = !inPrefix && (!scopes || scopes.length <= 1) && docCount >= 2000;
        const kLimit = isLargeSingleScope ? 96 : null;
        const topLimit = inPrefix ? 2400 : (scopes && scopes.length > 1 ? 450 : (isLargeSingleScope ? 128 : 321));
        const rankedCandidates = selectRankedDocIdsFromPacked(postingsData, qState, avgObj, topLimit);
        docs = collectHydratedTopDocsForScoring(postingsData, rankedCandidates, inPrefix, scopes, kLimit);
        tfByDoc = groupPackedPostingsForSelectedDocs(postingsData.packedPostings, docs, postingsData.docTables.cap);
    }
    else {
        docs = postingsData.docs;
        tfByDoc = groupSqlitePostingsByDoc(postingsData.postings);
    }
    const extraById = new Map();
    const extraNodes = [];
    const sqliteLexById = new Map();
    const sqliteTfsById = new Map();
    const sqliteRecordCache = new Map();
    const sqliteDocById = {
        get(id) {
            let rec = sqliteRecordCache.get(id);
            if (rec !== undefined)
                return rec;
            const lex = sqliteLexById.get(id);
            if (!lex)
                return undefined;
            rec = new SqliteDocRecord(lex, sqliteTfsById.get(id));
            sqliteRecordCache.set(id, rec);
            return rec;
        },
    };
    const sqliteAllLex = new Map();
    const sqliteScoreByScope = scopes && scopes.length > 1 ? new Map() : null;
    const sqliteHasIdentByScope = scopes && scopes.length > 1 ? new Map() : null;
    const scoreCtx = { qState, avgLens: avgObj, testFactor, fileComplement, rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById };
    const cand = new SqliteLexCandidate();
    for (const [docId, docTfs] of tfByDoc) {
        const docMeta = docs?.get(docId);
        if (!docMeta || (inPrefix && !pathUnderPrefix(docMeta.path, inPrefix)))
            continue;
        const normSpan = ensureSqliteNormSpan(docMeta);
        const { id, node } = ensureSqliteEffectiveNode(docId, docMeta, normSpan, baseById, extraById, extraNodes);
        const lex = ensureSqliteDocLexStatic(docMeta, normSpan, node);
        cand.reset(node, lex, docTfs);
        const total = scoreLexicalCandidate(cand, scoreCtx);
        if (total === null)
            continue;
        sqliteAllLex.set(id, total);
        sqliteLexById.set(id, lex);
        sqliteTfsById.set(id, docTfs);
        recordSqliteScopeHit(sqliteScoreByScope, sqliteHasIdentByScope, scopes, node.path, id, total, Boolean(anchorInfoById.get(id)?.hasIdentMatch));
    }
    return { effectiveById: createLayeredMapView(baseById, extraById), extraNodes, sqliteDocById, sqliteAllLex, sqliteScoreByScope, sqliteHasIdentByScope, idf, nDocs: docCount, dfltIdf, avgLens: avgObj };
}

function extractIdentLikeWordsFromQuery(query) {
    const identLikeWords = new Set();
    for (const m of query.matchAll(/`([^`\n]+)`/g)) {
        for (const w of m[1].toLowerCase().match(/[a-z0-9_.]+/g) ?? [])
            identLikeWords.add(w);
    }
    for (const m of query.matchAll(/\b[A-Za-z0-9_.:]+\b/g)) {
        const tok = m[0];
        if (/[a-z][A-Z]|^[A-Z][a-z0-9]+|[0-9_.:]/.test(tok))
            identLikeWords.add(tok.toLowerCase());
    }
    return identLikeWords;
}

const DEP_MARKER_SEGMENT_RE = /^(?:vendor|third_party|third-party|external|submodules|packages|serverpackages|devpackages|robloxpackages|roblox_packages|luau_packages|_index)$/i;
const GENERIC_DEP_SUBSEGMENTS = new Set(["src", "lib", "libs", "dist", "build", "core", "ui", "init", "index", "types", "util", "utils"]);
const DEP_CANDIDATES_CACHE = new Map();

function extractDependencyNameCandidates(relPath) {
    const raw = String(relPath || "");
    const cached = DEP_CANDIDATES_CACHE.get(raw);
    if (cached !== undefined)
        return cached;
    const norm = raw.indexOf("\\") >= 0 ? raw.replace(/\\/g, "/") : raw;
    const segs = norm.split("/").filter(Boolean);
    const out = [];
    for (let i = 0; i < segs.length; i++) {
        if (DEP_MARKER_SEGMENT_RE.test(segs[i])) {
            out.push(segs[i].toLowerCase());
            const next = segs[i + 1];
            if (next && !GENERIC_DEP_SUBSEGMENTS.has(next.toLowerCase()))
                out.push(next.replace(/\.[a-z0-9]+$/i, "").toLowerCase());
        }
    }
    if (out.length === 0 && segs.length >= 2) {
        const pkgSeg = segs[segs.length - 2].toLowerCase();
        if (!GENERIC_DEP_SUBSEGMENTS.has(pkgSeg))
            out.push(pkgSeg);
    }
    if (DEP_CANDIDATES_CACHE.size >= 4096)
        DEP_CANDIDATES_CACHE.clear();
    DEP_CANDIDATES_CACHE.set(raw, out);
    return out;
}

function buildInitialLexicalQueryState(query, inPrefix = null) {
    const q = new Map([...counts(tokenize(query)).keys()].map((t) => [t, 1]));
    const qStemOf = new Map([...q.keys()].map((t) => [t, stemToken(t)]));
    const lowerQ = query.toLowerCase();
    const rawIdentifiers = new Set([
        ...(lowerQ.match(/[a-z0-9_]+/g) ?? []).filter((w) => w.length >= 4),
        ...(lowerQ.match(/[a-z0-9_]+(?:\.[a-z0-9_]+)+/g) ?? []),
    ]);
    const rawQueryWords = new Set(lowerQ.match(/[a-z0-9_]+/g) ?? []);
    const identLikeWords = extractIdentLikeWordsFromQuery(query);
    const rawFileNames = new Set(lowerQ.match(RAW_FILE_NAME_RE) ?? []);
    const wantsTests = /\b(tests?|specs?|coverage|assert(?:ion)?s?|fixtures?|mocks?)\b/i.test(query);
    const wantsDocs = /\b(readme|docs?|documentation|guide|tutorial|install|installation|setup|architecture|overview|usage)\b/i.test(query);
    const inTargetsDep = Boolean(
        inPrefix && (Array.isArray(inPrefix) ? inPrefix.some((p) => isDependencyPath(`${p}/`)) : isDependencyPath(`${inPrefix}/`)),
    );
    const wantsDepCache = new Map();
    const wantsDependencyForPath = (path) => {
        if (inTargetsDep)
            return true;
        const cached = wantsDepCache.get(path);
        if (cached !== undefined)
            return cached;
        let hit = false;
        for (const depName of extractDependencyNameCandidates(path)) {
            if (rawQueryWords.has(depName) || rawIdentifiers.has(depName) || identLikeWords.has(depName)) {
                hit = true;
                break;
            }
        }
        wantsDepCache.set(path, hit);
        return hit;
    };
    const wantsSchemaFile = /\.(?:proto|graphql|gql|avsc)\b|\b(?:protobuf|graphql|schema)\b/i.test(query);
    const testFactor = (path, node = null) => {
        if (!wantsTests && cachedTestPath(path))
            return TEST_RANK_PENALTY;
        if (cachedGenPath(path))
            return GENERATED_RANK_PENALTY;
        let factor = 1;
        if ((node?.dependency || isDependencyPath(path)) && !wantsDependencyForPath(path))
            factor = DEPENDENCY_RANK_FACTOR;
        if (!wantsSchemaFile && node?.kind !== "function" && node?.kind !== "method" && /\.(?:proto|graphql|gql|avsc)$/i.test(path)) {
            factor = Math.min(factor, 0.78);
        }
        return factor;
    };
    const qTerms = [...q.keys()];
    const qAlts = qTerms.map((t) => (t.endsWith("s") ? t.slice(0, -1) : `${t}s`));
    const qStems = qTerms.map((t) => {
        const s = qStemOf.get(t) ?? stemToken(t);
        return s.length >= 4 ? s : "";
    });
    const qLiterals = extractLiterals(query);
    const { qActiveExact, rawCodeIdents, codeAnchoredExact } = extractQueryExactState(query, qTerms);
    const qState = {
        query, qTerms, qLen: qTerms.length, qAlts, qStems,
        qIdfs: [], totalQueryIdf: 1,
        qLiterals, qLiteralIdfs: [], qActiveExact, qExactIdfs: [],
        rawCodeIdents, codeAnchoredExact, rawIdentifiers, identLikeWords, rawFileNames, wantsDocs,
        wantsErrorType: /\b(?:errors?|err|exceptions?|invalid|fails?|failed|failure|throws?|thrown|throwing)\b/i.test(query),
    };
    return { q, qStemOf, wantsTests, testFactor, qTerms, qAlts, qStems, qLiterals, qActiveExact, qState };
}

function queryAskPostingsForQuery(corpus, _qState, qTerms, qAlts, qStems, qLiterals, qActiveExact) {
    const queryFn = queryAskPostingsFast ?? queryAskPostings;
    if (!queryFn || !corpus.outDir)
        return null;
    const qPluralTerms = [...new Set([...qTerms, ...qAlts])];
    let exactQueryTerms = qActiveExact;
    if (qTerms.length > 0 && qActiveExact.length > 0) {
        const qTermsSet = new Set(qTerms);
        exactQueryTerms = qActiveExact.filter((t) => !qTermsSet.has(t));
    }
    const termsByChannel = {
        name: qPluralTerms, path: qPluralTerms, sig: qPluralTerms, summary: qPluralTerms,
        literals: qLiterals, body: qPluralTerms,
        stem: [...new Set(qStems.filter(Boolean))],
        exact_ident: exactQueryTerms,
    };
    return queryFn(corpus.outDir, termsByChannel);
}

function buildFallbackLexicalData(corpus, graph, inPrefix, baseById, q, qStemOf, qState, qTerms, qLiterals, qActiveExact) {
    const mdDocsAll = scanMarkdownDocNodes(corpus.root, graph);
    const mdFiltered = inPrefix ? mdDocsAll.filter((n) => pathUnderPrefix(n.path, inPrefix)) : mdDocsAll;
    let byId = baseById;
    let extraNodes = [];
    if (mdFiltered.length > 0) {
        byId = new Map(baseById);
        for (const md of mdFiltered)
            byId.set(md.id, md);
        extraNodes = mdFiltered;
    }
    const prep = prepareLexicalSymbolDocs(corpus, graph, inPrefix, []);
    const baseGraphDocs = prep.symbolDocs;
    const mdDocRecords = mdFiltered.map((n) => buildSymbolDocRecord(n, null, null));
    const symbolDocs = mdDocRecords.length > 0 ? [...baseGraphDocs, ...mdDocRecords] : baseGraphDocs;
    if (qLiterals.length > 0)
        hydrateFallbackLiteralsForQuery(symbolDocs, corpus.root, qLiterals);
    const askIndex = prep.askIndex;
    const idf = computeFallbackCorpusIdf(askIndex, inPrefix, q, qStemOf, mdDocRecords, symbolDocs);
    const nDocs = (askIndex && !inPrefix ? askIndex.docCount : baseGraphDocs.length) + mdDocRecords.length;
    const dfltIdf = Math.log(1 + nDocs);
    const avgLens = getOrCacheFallbackAvgLens(graph, askIndex, inPrefix, qLiterals, mdDocRecords, baseGraphDocs, symbolDocs);
    qState.qIdfs = qTerms.map((t) => idf.get(t) ?? dfltIdf);
    qState.totalQueryIdf = qState.qIdfs.reduce((a, w) => a + w, 0) || 1;
    const litIdfMap = countFallbackFieldIdf(symbolDocs, "literals", qLiterals, nDocs);
    const exactIdfMap = countFallbackFieldIdf(symbolDocs, "exactIdent", qActiveExact, nDocs);
    qState.qLiteralIdfs = qLiterals.map((lit) => litIdfMap.get(lit) ?? dfltIdf);
    qState.qExactIdfs = qActiveExact.map((ex) => exactIdfMap.get(ex) ?? dfltIdf);
    return {
        byId, extraNodes, symbolDocs, baseGraphDocs, mdDocRecords,
        hydratedById: prep.hydratedById,
        sqliteScoreByScope: null, sqliteHasIdentByScope: null, sqliteAllLex: null, sqliteDocById: null,
        idf, dfltIdf, avgLens,
    };
}

function buildFileCandidateRecord(id, n, lexicalScore, graphScore, rankFactor, baselineScore, symbolTitle, rawLexicalById, matchedTermsById, matchedStrongTermsById) {
    const rawLexical = rawLexicalById.get(id) ?? 0;
    const fileLike = isFileLikeNode(n);
    return {
        id, file: n?.path ?? "", kind: fileLike ? "file" : "symbol",
        dependency: Boolean(n?.dependency || isDependencyPath(n?.path ?? "")),
        rawLexical, lexical: lexicalScore, graph: graphScore, rankFactor, baselineScore,
        baselineTieKey: symbolTitle(id),
        matchedTerms: matchedTermsById.get(id) ?? EMPTY_TERM_SET,
        matchedStrongTerms: matchedStrongTermsById.get(id) ?? EMPTY_TERM_SET,
        eligible: Boolean(n && !fileLike && rawLexical > 0),
        spanStart: n ? spanStart(n.span, Number.POSITIVE_INFINITY) : undefined,
    };
}

function buildLexicalRankingContext(query, corpus, graphRank, inPrefix, fileFirst, fileComplement, fileTopLock, includeRankingMetadata, askOpts = {}) {
    const { q, qStemOf, wantsTests, testFactor, qTerms, qAlts, qStems, qLiterals, qActiveExact, qState } = buildInitialLexicalQueryState(query, inPrefix);
    const graph = corpus.graph;
    const scopes = graph ? scopesOfGraph(graph) : null;
    const rawLexicalById = new Map();
    const matchedTermsById = new Map();
    const matchedStrongTermsById = new Map();
    const anchorInfoById = new Map();
    const baseById = graph?._byId ?? new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
    const postingsData = queryAskPostingsForQuery(corpus, qState, qTerms, qAlts, qStems, qLiterals, qActiveExact);
    let data;
    if (postingsData && postingsData.docCount > 0) {
        const sq = prepareSqlitePostingsScoring(postingsData, inPrefix, scopes, baseById, qState, qStemOf, testFactor, fileComplement, rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById);
        data = {
            byId: sq.effectiveById, extraNodes: sq.extraNodes,
            symbolDocs: [], baseGraphDocs: [], mdDocRecords: [], hydratedById: null,
            sqliteScoreByScope: sq.sqliteScoreByScope, sqliteHasIdentByScope: sq.sqliteHasIdentByScope,
            sqliteAllLex: sq.sqliteAllLex, sqliteDocById: sq.sqliteDocById,
            idf: sq.idf, dfltIdf: sq.dfltIdf, avgLens: sq.avgLens,
        };
    }
    else {
        data = buildFallbackLexicalData(corpus, graph, inPrefix, baseById, q, qStemOf, qState, qTerms, qLiterals, qActiveExact);
    }
    const { byId, extraNodes, symbolDocs, baseGraphDocs, mdDocRecords, hydratedById, sqliteScoreByScope, sqliteHasIdentByScope, sqliteAllLex, sqliteDocById, idf, dfltIdf, avgLens } = data;
    const semanticCandidates = askOpts?.semantic && corpus.outDir
        ? querySemanticCandidates(corpus.root, corpus.outDir, query, graph, { ...askOpts, inPrefix })
        : null;
    const matchedOf = new LazyHitShareMap(null);
    const matchedStrongOf = new LazyHitShareMap(null);
    const selectionGroupOf = new Map();
    const idOfHit = new Map();
    let fallbackDocsById = null;
    const effQ = q.size > 0 ? q : new Map([...qActiveExact, ...qLiterals].map((t) => [t, 1]));
    const fileQ = new Map(effQ);
    for (const lit of qLiterals) {
        if (!fileQ.has(lit))
            fileQ.set(lit, 1);
    }
    for (const ex of qActiveExact) {
        if (!q.has(ex) && !fileQ.has(ex))
            fileQ.set(ex, 1);
    }
    const getDoc = (id) => sqliteDocById?.get(id) ?? hydratedById?.get(id) ?? (fallbackDocsById ??= new Map(symbolDocs.map((d) => [d.n.id, d]))).get(id);
    const makeSymbolHit = createLexicalSymbolHitMaker(byId, getDoc, q, effQ, idf, dfltIdf, qStemOf, matchedOf, matchedStrongOf, selectionGroupOf, idOfHit);
    const symbolTitle = (id) => {
        const n = byId.get(id);
        return n ? `${n.name} · ${n.kind}` : id;
    };
    const toFileCandidate = (id, n, lexicalScore, graphScore, rankFactor, baselineScore) =>
        buildFileCandidateRecord(id, n, lexicalScore, graphScore, rankFactor, baselineScore, symbolTitle, rawLexicalById, matchedTermsById, matchedStrongTermsById);
    return {
        corpus, graph, inPrefix, hydratedById, symbolDocs, baseGraphDocs, mdDocRecords, extraNodes,
        sqliteScoreByScope, sqliteHasIdentByScope, sqliteAllLex,
        q, effQ, qStemOf, qState, avgLens, graphRank, byId, testFactor, wantsTests, fileFirst,
        fileComplement, fileTopLock, includeRankingMetadata, askOpts, semanticCandidates,
        needsFileQueues: fileComplement && (fileTopLock || includeRankingMetadata),
        fileQueryWeights: fileComplement ? normalizedQueryWeights(fileQ, idf, dfltIdf) : new Map(),
        rawLexicalById, matchedTermsById, matchedStrongTermsById, anchorInfoById,
        makeSymbolHit, symbolTitle, toFileCandidate,
        symbolHits: [], baselineSymbolHits: [], baselineHitById: new Map(),
        fileQueueHitsByGroup: new Map(), baselineQueueHitsByGroup: new Map(), fileGroups: [],
        matchedOf, matchedStrongOf, selectionGroupOf, idOfHit, scopes,
    };
}

const COMPACT_EDGE_OUT_RELS = new Set(["calls", "interface_dispatch", "reexports", "implements"]);
const COMPACT_EDGE_IN_RELS = new Set(["calls", "interface_dispatch", "references", "reexports"]);

function attachCompactEdgesMeta(hit, node, byId, graph) {
    if (!node || !graph || hit.related)
        return hit;
    const { inArr, outArr } = getIncidentEdgeLists(node.id, graph);
    const rel = [];
    const seen = new Set([node.id]);
    let callerCount = 0;
    let calleeCount = 0;
    for (const e of outArr) {
        if (!COMPACT_EDGE_OUT_RELS.has(e.relation))
            continue;
        calleeCount++;
        const tn = byId.get(e.target);
        if (tn && !isFileLikeNode(tn) && !seen.has(tn.id) && rel.length < 3) {
            seen.add(tn.id);
            rel.push(`→ ${tn.name}`);
        }
    }
    for (const e of inArr) {
        if (!COMPACT_EDGE_IN_RELS.has(e.relation))
            continue;
        callerCount++;
        const sn = byId.get(e.source);
        if (sn && !isFileLikeNode(sn) && !isTestPath(sn.path) && !seen.has(sn.id) && rel.length < 6) {
            seen.add(sn.id);
            rel.push(`← ${sn.name}`);
        }
    }
    return { ...hit, ...(rel.length ? { related: rel } : {}), callerCount, calleeCount };
}

function collectRoundRobinGroupHits(unlockedGroups, cap, pushHit, pickedHits) {
    for (let round = 1; pickedHits.length < cap && round < 4; round++) {
        let progressed = false;
        for (const g of unlockedGroups) {
            const h = g.hits?.[round];
            if (!h) continue;
            pushHit(h);
            progressed = true;
            if (pickedHits.length >= cap) return;
        }
        if (!progressed) return;
    }
}

function buildDiverseCandidateMap(scored, unlockedGroups, idOfHit, byId, graph, cap = 8) {
    const pickedHits = [];
    const seenPointers = new Set();
    const targetIds = [];
    const pushHit = (h) => {
        if (!h || seenPointers.has(h.pointer) || pickedHits.length >= cap) return;
        seenPointers.add(h.pointer);
        pickedHits.push(h);
        const nid = idOfHit.get(h);
        if (nid) targetIds.push(nid);
    };
    for (const h of scored) pushHit(h);
    if (pickedHits.length < cap && unlockedGroups.length > 0) {
        collectRoundRobinGroupHits(unlockedGroups, cap, pushHit, pickedHits);
    }
    prefillIncidentCacheForIds(graph, targetIds);
    return pickedHits.map((h) => {
        const nid = idOfHit.get(h);
        return attachCompactEdgesMeta(h, nid ? byId.get(nid) : null, byId, graph);
    });
}

function selectLexicalDisplayHits(scored, projectedGroups, selectionGroupOf, limit, fileFirst, fileTopLock) {
    if (fileTopLock && fileFirst)
        return roundRobinQueues(projectedGroups.map((group) => group.hits), limit);
    if (!fileFirst)
        return scored;
    return fileFirstRoundRobin(scored.map((hit, index) => ({
        group: selectionGroupOf.get(hit) ?? `ungrouped:${index}`,
        value: hit,
    })), limit);
}

function computeLexicalConfidenceTier(scored, selected, idOfHit, anchorInfoById, rawLexicalById, matchedOf, matchedStrongOf, effQ) {
    if (scored.length === 0)
        return "exploratory";
    const top = selected[0] ?? scored[0];
    const secondHit = selected[1] ?? scored[1];
    const topId = top ? idOfHit.get(top) : undefined;
    const secondId = secondHit ? idOfHit.get(secondHit) : undefined;
    const topAnchors = topId ? anchorInfoById.get(topId) : null;
    const secondAnchors = secondId ? anchorInfoById.get(secondId) : null;
    if (topAnchors?.hasFileMatch || secondAnchors?.hasFileMatch)
        return "high";
    const topHasStrongAnchor = Boolean(topAnchors?.hasStrongAnchor || secondAnchors?.hasStrongAnchor);
    const strongCov = top && effQ.size > 0 ? (matchedStrongOf.get(top) ?? 0) : 0;
    const broadCov = top && effQ.size > 0 ? (matchedOf.get(top) ?? 0) : 0;
    if (!topHasStrongAnchor && strongCov < 0.25 && !(scored.length < 4 && broadCov >= 0.65))
        return "exploratory";
    if (scored.length < 4)
        return "high";
    const top4Score = scored[3]?.score ?? 0;
    const topRatio = top4Score > 0 ? (scored[0]?.score ?? 0) / top4Score : Infinity;
    const fourthId = scored[3] ? idOfHit.get(scored[3]) : undefined;
    const rawLex1 = topId ? (rawLexicalById.get(topId) ?? 0) : 0;
    const rawLex4 = fourthId ? (rawLexicalById.get(fourthId) ?? 0) : 0;
    const rawLexRatio = rawLex1 > 0 && rawLex4 > 0 ? rawLex1 / rawLex4 : Infinity;
    return topRatio >= 1.65 && rawLexRatio >= 1.35 ? "high" : "exploratory";
}

function promoteTopHitScopeMeta(scopeMeta, top, fileTopLock) {
    if (!fileTopLock || !top?.scope || !scopeMeta)
        return scopeMeta;
    return {
        federated: [...new Set([top.scope, ...scopeMeta.federated])],
        alsoMatched: scopeMeta.alsoMatched.filter((match) => match.scope !== top.scope),
    };
}

function countActiveScopesForPrefix(graph, inPrefix, scopes) {
    if (!inPrefix || !graph || !scopes || scopes.length <= 1)
        return scopes?.length ?? 0;
    const active = new Set();
    for (const n of graph.nodes) {
        if (n.path && pathUnderPrefix(n.path, inPrefix)) {
            active.add(scopeOf(n.path, scopes).prefix);
            if (active.size > 1)
                return active.size;
        }
    }
    return active.size;
}

/**
 * Execute lexical BM25F + CSR PageRank + optional local semantic hybrid retrieval.
 */
export function lexical(query, corpus, limit, graphRank, inPrefix, fileFirst = true, fileComplement = false, fileTopLock = false, includeRankingMetadata = false, askOpts = {}) {
    const ctx = buildLexicalRankingContext(query, corpus, graphRank, inPrefix, fileFirst, fileComplement, fileTopLock, includeRankingMetadata, askOpts);
    const { scopes, effQ, matchedOf, matchedStrongOf, selectionGroupOf, idOfHit, anchorInfoById, rawLexicalById, byId, graph } = ctx;
    const useMultiScope = Boolean(scopes && scopes.length > 1 && (!inPrefix || countActiveScopesForPrefix(graph, inPrefix, scopes) > 1));
    let scopeMeta = useMultiScope ? rankMultiScopeLexical(ctx, scopes) : undefined;
    if (!useMultiScope)
        rankSingleScopeLexical(ctx, limit);
    const scored = [...ctx.symbolHits].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
    const baselineScored = ctx.needsFileQueues
        ? [...ctx.baselineSymbolHits].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
        : scored;
    const unlockedGroups = [...ctx.fileGroups].sort((a, b) => b.hits[0].score - a.hits[0].score || a.hits[0].title.localeCompare(b.hits[0].title));
    const projectedGroups = applyFileTopLockAndProjectGroups(ctx, unlockedGroups, baselineScored, limit);
    const selected = selectLexicalDisplayHits(scored, projectedGroups, selectionGroupOf, limit, fileFirst, fileTopLock);
    const top = selected[0] ?? scored[0];
    scopeMeta = promoteTopHitScopeMeta(scopeMeta, top, fileTopLock);
    const ranking = includeRankingMetadata && ctx.needsFileQueues
        ? buildLexicalRankingMetadata(unlockedGroups, baselineScored, selectionGroupOf, matchedOf, matchedStrongOf, limit)
        : undefined;
    const confidenceTier = computeLexicalConfidenceTier(scored, selected, idOfHit, anchorInfoById, rawLexicalById, matchedOf, matchedStrongOf, effQ);
    const candidateMap = buildDiverseCandidateMap(scored, projectedGroups, idOfHit, byId, graph, 8);
    const res = {
        query,
        mode: scored.length ? "lexical" : "empty",
        confidenceTier,
        hits: selected.slice(0, limit),
        candidateMap,
        scopes: scopeMeta,
        coverage: top && effQ.size > 0 ? matchedOf.get(top) ?? 0 : undefined,
        coverageStrong: top && effQ.size > 0 ? matchedStrongOf.get(top) ?? 0 : undefined,
        ...(askOpts?.semantic
            ? {
                semantic: {
                    enabled: true,
                    model: ctx.semanticCandidates?.[0]?.model ?? askOpts.semanticModel ?? DEFAULT_SEMANTIC_MODEL,
                    candidates: ctx.semanticCandidates?.length ?? 0,
                },
            }
            : {}),
        ...(ranking ? { ranking } : {}),
        note: scored.length
            ? undefined
            : `no matching nodes — try different words, or \`plexer build\` if plexer/ is empty${scopesHereClause(scopes ?? [])}`,
    };
    if (ctx.extraNodes.length > 0)
        Object.defineProperty(res, "_extraNodes", { value: ctx.extraNodes, enumerable: false, configurable: true });
    Object.defineProperty(res, "_qState", { value: ctx.qState, enumerable: false, configurable: true });
    return res;
}
