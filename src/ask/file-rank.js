/** Pure bounded file ranking via binary IDF coverage residual on one lexical anchor. */
const TIE_EPSILON = 1e-9;
const finitePositive = (v) => Number.isFinite(v) && v > 0;
const clamp01 = (v) => (!Number.isFinite(v) || v <= 0 ? 0 : Math.min(1, v));
const finiteNonNeg = (v) => (Number.isFinite(v) && v >= 0 ? v : Number.POSITIVE_INFINITY);
const boundedResidual = (cov, unionCov) =>
    unionCov > 0 && cov > 0 ? clamp01((cov * Math.max(0, unionCov - cov)) / unionCov) : 0;
const poolLexical = (baseLex, res) => clamp01(baseLex + (1 - clamp01(baseLex)) * res);

function sumTermWeights(terms, queryWeights) {
    let share = 0;
    for (const term of terms) {
        const w = queryWeights.get(term);
        if (finitePositive(w ?? 0)) share += w;
    }
    return clamp01(share);
}

function baselineOrder(a, b) {
    const scoreOrder = b.baselineScore - a.baselineScore;
    if (Math.abs(scoreOrder) > TIE_EPSILON) return scoreOrder;
    const depOrder = Number(Boolean(a.dependency)) - Number(Boolean(b.dependency));
    if (depOrder !== 0) return depOrder;
    if (a.baselineTieKey !== undefined && b.baselineTieKey !== undefined) {
        return a.baselineTieKey.localeCompare(b.baselineTieKey);
    }
    return (
        b.rawLexical - a.rawLexical ||
        finiteNonNeg(a.emittedTokens) - finiteNonNeg(b.emittedTokens) ||
        finiteNonNeg(a.spanStart) - finiteNonNeg(b.spanStart) ||
        a.id.localeCompare(b.id)
    );
}

function lexicalAnchorOrder(a, b, queryWeights) {
    return (
        b.rawLexical - a.rawLexical ||
        sumTermWeights(b.matchedTerms, queryWeights) - sumTermWeights(a.matchedTerms, queryWeights) ||
        finiteNonNeg(a.emittedTokens) - finiteNonNeg(b.emittedTokens) ||
        finiteNonNeg(a.spanStart) - finiteNonNeg(b.spanStart) ||
        a.id.localeCompare(b.id)
    );
}

function scoreBoundedFileGroup(file, members, queryWeights) {
    const allLexical = members.filter((c) => finitePositive(c.rawLexical) && finitePositive(c.lexical));
    if (allLexical.length > 1) allLexical.sort((a, b) => lexicalAnchorOrder(a, b, queryWeights));
    const lexicalAnchor = allLexical.find((c) => c.kind === "symbol" && c.eligible) ?? allLexical[0];

    let unionCoverage = 0, unionStrongCoverage = 0, anchorCoverage = 0, residual = 0;
    let pooledLexical = lexicalAnchor ? clamp01(lexicalAnchor.lexical) : 0;
    if (allLexical.length === 1 && lexicalAnchor.matchedTerms instanceof Set) {
        unionCoverage = anchorCoverage = sumTermWeights(lexicalAnchor.matchedTerms, queryWeights);
        if (lexicalAnchor.kind === "symbol" && lexicalAnchor.eligible && lexicalAnchor.matchedStrongTerms) {
            const strong = lexicalAnchor.matchedStrongTerms;
            unionStrongCoverage = sumTermWeights(strong instanceof Set ? strong : new Set(strong), queryWeights);
        }
    } else if (lexicalAnchor) {
        const unionTerms = new Set();
        const strongTerms = new Set();
        for (const c of allLexical) {
            for (const t of c.matchedTerms) unionTerms.add(t);
            if (c.kind === "symbol" && c.eligible && c.matchedStrongTerms) {
                for (const t of c.matchedStrongTerms) strongTerms.add(t);
            }
        }
        unionCoverage = sumTermWeights(unionTerms, queryWeights);
        unionStrongCoverage = sumTermWeights(strongTerms, queryWeights);
        anchorCoverage = sumTermWeights(lexicalAnchor.matchedTerms, queryWeights);
        residual = boundedResidual(anchorCoverage, unionCoverage);
        pooledLexical = poolLexical(lexicalAnchor.lexical, residual);
    }
    const ordered = members.length === 1 ? members : members.sort(baselineOrder);
    const rep = ordered[0];
    const coverageBonus = unionCoverage > 0.5 ? 0.22 * (unionCoverage - 0.5) * (0.6 + 0.4 * unionStrongCoverage) : 0;
    const graphScale = 0.5 * (0.35 + 0.65 * Math.max(unionCoverage, unionStrongCoverage));
    const scorePooled = (cand, lex, graph) =>
        cand ? clamp01(cand.rankFactor) * (lex + graphScale * graph + coverageBonus) : 0;

    const pooledAnchorScore = scorePooled(lexicalAnchor, pooledLexical, clamp01(lexicalAnchor?.graph ?? 0));
    const pooledRepLex = rep ? poolLexical(rep.lexical, boundedResidual(sumTermWeights(rep.matchedTerms, queryWeights), unionCoverage)) : 0;
    const repGraph = rep
        ? (rep.kind === "file" ? Math.max(clamp01(rep.graph), clamp01(lexicalAnchor?.graph ?? 0)) : clamp01(rep.graph))
        : 0;
    const effectiveRepScore = Math.max(scorePooled(rep, pooledRepLex, repGraph), rep?.baselineScore ?? 0);
    const pooledWins = Boolean(lexicalAnchor && pooledAnchorScore > effectiveRepScore);
    const representative = pooledWins ? lexicalAnchor : rep;
    const representativeReason = pooledWins
        ? "pooled-anchor"
        : representative.kind === "file" ? "baseline-residual" : "baseline-symbol";

    return {
        file,
        representative,
        representativeReason,
        lexicalAnchor,
        queue: ordered.length === 1 ? ordered : [representative, ...ordered.filter((c) => c.id !== representative.id)],
        unionCoverage,
        unionStrongCoverage,
        anchorCoverage,
        boundedResidual: residual,
        pooledLexical,
        lexicalDelta: lexicalAnchor ? Math.max(0, pooledLexical - clamp01(lexicalAnchor.lexical)) : 0,
        score: pooledWins ? pooledAnchorScore : effectiveRepScore,
    };
}

export function rankFilesBounded(candidates, queryWeights) {
    const groups = new Map();
    for (const c of candidates) {
        if (!c.file || !finitePositive(c.baselineScore)) continue;
        const list = groups.get(c.file);
        if (list) list.push(c);
        else groups.set(c.file, [c]);
    }
    return [...groups.entries()]
        .map(([file, members]) => scoreBoundedFileGroup(file, members, queryWeights))
        .sort((a, b) => {
            const diff = b.score - a.score;
            if (Math.abs(diff) > TIE_EPSILON) return diff;
            const depOrder = Number(Boolean(a.representative?.dependency)) - Number(Boolean(b.representative?.dependency));
            return depOrder || baselineOrder(a.representative, b.representative) || a.file.localeCompare(b.file);
        });
}
