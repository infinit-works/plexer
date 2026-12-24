/**
 * Multi-channel BM25F lexical candidate scoring and compound boosts (`src/ask/rank/lexical.js`).
 */
import { isFileLikeNode } from "../../util/fs.js";
import { BM25F_EXACT_IDENT_B, BM25F_EXACT_IDENT_W, BM25F_K1, DOC_RANK_FACTOR, PROSE_STOPWORDS, computeBm25fTermScore, fastTermCount, getBareSymbolNameLower } from "../corpus.js";
import { stemToken, tokenize, tokenizeExact } from "../tokenize.js";

export const EMPTY_TF_MAP = new Map();
export const EMPTY_TERM_SET = new Set();
export const sameHit = (a, b) => a.kind === b.kind && a.pointer === b.pointer && a.title === b.title;
export const hasMaterializedProp = (obj, prop) => Boolean(obj && Object.getOwnPropertyDescriptor(obj, prop)?.get === undefined && obj[prop]);

function boostSymbolNameMatches(cand, out, qState) {
    let nameScore = out.nameHintScore;
    let exactCompoundName = false;
    if (nameScore <= 0 || out.fl) return { nameScore, exactCompoundName };
    const { matchedInName, matchedInPath, matchedCount } = out;
    if (matchedInName >= 2) {
        const corrob = qState.qLen < 5 || matchedCount > matchedInName || matchedInPath > 0 || (matchedInName >= 3 && matchedInName * 2 >= qState.qLen);
        nameScore *= 1 + (corrob ? 0.35 : 0.12) * Math.min(3, matchedInName - 1);
    }
    if (qState.rawIdentifiers.size === 0) return { nameScore, exactCompoundName };
    const bare = getBareSymbolNameLower(cand.n.name);
    const isQual = Boolean((cand.ownerLower && qState.rawIdentifiers.has(`${cand.ownerLower}.${bare}`)) || (cand.fileStemLower && qState.rawIdentifiers.has(`${cand.fileStemLower}.${bare}`)));
    if (!isQual && (bare.length < 4 || !qState.rawIdentifiers.has(bare))) return { nameScore, exactCompoundName };
    const isSingleTok = tokenize(bare).length === 1;
    const isCodeIdent = !isSingleTok || Boolean(qState.identLikeWords?.has(bare));
    exactCompoundName = isQual || matchedInName >= 2 || (isSingleTok && isCodeIdent && (qState.qLen <= 3 || matchedCount * 2 >= qState.qLen));
    nameScore *= isQual ? 2.15 : exactCompoundName ? 1.65 : isCodeIdent ? 1.25 : 1.08;
    if (!qState.wantsErrorType && bare.endsWith("error") && (matchedInName >= 3 || (matchedInName >= 2 && cand.n.kind === "class" && qState.qLen >= 8))) nameScore *= 0.62;
    return { nameScore, exactCompoundName };
}

function boostSymbolPathMatches(cand, out, qState, nameScore, exactCompoundName) {
    let pathScore = out.pathHintScore;
    if (pathScore <= 0) return { nameScore, pathScore, exactCompoundName };
    const { matchedInPath, matchedCount, fl } = out;
    if (matchedInPath >= 2) pathScore *= 1 + 0.25 * Math.min(2, matchedInPath - 1);
    if (!cand.baseNameLower) return { nameScore, pathScore, exactCompoundName };
    if (qState.rawFileNames.has(cand.baseNameLower)) return { nameScore, pathScore: pathScore * 4.0, exactCompoundName: true };
    if (qState.rawIdentifiers.size === 0) return { nameScore, pathScore, exactCompoundName };
    const fileStem = cand.fileStemLower;
    const stemRoot = stemToken(fileStem);
    const matchesStem = (fileStem.length >= 4 && qState.rawIdentifiers.has(fileStem)) || (fileStem.length >= 3 && stemRoot.length >= 3 && Boolean(qState.qStems?.includes(stemRoot)));
    if (!matchesStem) return { nameScore, pathScore, exactCompoundName };
    const bareLow = cand.n.name.toLowerCase();
    const isPrimary = !fl
        ? (bareLow === fileStem || (stemRoot.length >= 4 && stemToken(bareLow) === stemRoot))
        : (matchedInPath >= 1 && matchedCount >= 3 && !/[a-z][A-Z]|[._]/.test(qState.query));
    if (isPrimary && fl) nameScore *= 1.5;
    pathScore *= isPrimary ? 2.1 : 1.25;
    if (fileStem.length >= 4 && isPrimary && matchedCount >= 3) exactCompoundName = true;
    return { nameScore, pathScore, exactCompoundName };
}

function applyLexicalCompoundBoosts(cand, out, qState) {
    const nameBoost = boostSymbolNameMatches(cand, out, qState);
    return boostSymbolPathMatches(cand, out, qState, nameBoost.nameScore, nameBoost.exactCompoundName);
}

function recordLexMatch(matchState, term, isStrong) {
    if (!matchState) return;
    (matchState.matched ??= new Set()).add(term);
    if (isStrong) (matchState.strong ??= new Set()).add(term);
}

function createLexScoreScratch(cand, ctx) {
    const fl = isFileLikeNode(cand.n);
    const avgBody = ctx.avgLens.body ?? 1;
    return {
        fl,
        effBodyLen: fl
            ? Math.max(avgBody * 0.85, Math.min(cand.fieldLens.body * 0.35, 420))
            : Math.max(cand.fieldLens.body, avgBody * 0.85, (cand.spanLines ?? 1) * 3.5),
        matchState: ctx.fileComplement ? { matched: null, strong: null } : null,
        fieldScoreTotal: 0, nameHintScore: 0, pathHintScore: 0, matchedCount: 0, matchedIdf: 0,
        matchedInName: 0, matchedInPath: 0, matchedInSig: 0, matchedInSummary: 0,
        hasLiteralAnchor: false, literalScore: 0,
        hasExactIdentAnchor: false, matchedDelegatedInBody: false, exactIdentScore: 0,
    };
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
        const prefix = qState.stemPrefixes[i];
        const rawNTf = cand.getFieldTf("name", t, alt, stem, prefix);
        const nTf = rawNTf || (singleWordMethod && matchesSingleWordOwner(ownerLower, t, alt, stem) ? 0.85 : 0);
        const pTf = cand.getFieldTf("path", t, alt, stem, prefix), sTf = cand.getFieldTf("sig", t, alt, stem, prefix);
        const sumTf = cand.getFieldTf("summary", t, alt, stem, prefix), bTf = cand.getFieldTf("body", t, alt, stem);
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
            const exTf = cand.getFieldTf("exact_ident", ex, null, null, null, out.effBodyLen);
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

export function scoreLexicalCandidate(cand, ctx) {
    const out = createLexScoreScratch(cand, ctx);
    scoreLexicalQueryTerms(cand, ctx, out);
    scoreLexicalLiterals(cand, ctx, out);
    scoreLexicalExactIdents(cand, ctx, out);
    return finalizeLexicalCandidateScore(cand, ctx, out);
}

export function scoreLexicalSymbolDocs(docs, ctx) {
    const out = new Map();
    for (const d of docs) {
        const total = scoreLexicalCandidate({
            n: d.n, fieldLens: d.fieldLens, nameTokenCount: d.name.size, spanLines: d.spanLines, proseHeavy: d.proseHeavy,
            baseNameLower: d.baseNameLower, fileStemLower: d.fileStemLower, ownerLower: d.ownerLower, singleWordMethod: d.singleWordMethod, nameExact: d.nameExact,
            getFieldTf(chan, t, alt, stem, _prefix, effBodyLen) {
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

export function appendLexicalFileQueueGroup(ctx, file, leaderScore, scoreFor, scopeFor) {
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
