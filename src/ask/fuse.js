/** Scope-aware ranking and cross-scope fusion for `plexer ask` and workspace federation. */
import { pushMap } from "../util/paths.js";

export const RRF_K = 60;
const PARTICIPATION_RATIO = 0.25;
export const STRONG_FLOOR = 0.1;
export const HIGH_FLOOR = 0.5;

function partitionAndGateScopes(docs) {
    const byScope = new Map();
    for (const d of docs) if (d.score > 0) pushMap(byScope, d.scope, d);
    for (const list of byScope.values()) list.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    if (byScope.size === 0) return { passthrough: { ranked: [], federated: [], alsoMatched: [] } };
    if (byScope.size === 1) {
        const [scope, list] = byScope.entries().next().value;
        return { passthrough: { ranked: list.map((d) => ({ id: d.id, scope, score: d.score })), federated: [scope], alsoMatched: [] } };
    }
    const scopesByBest = [...byScope.entries()].sort((a, b) => b[1][0].score - a[1][0].score || a[0].localeCompare(b[0]));
    const gate = PARTICIPATION_RATIO * scopesByBest[0][1][0].score;
    const federated = [];
    const alsoMatched = [];
    for (const [scope, list] of scopesByBest) {
        if (list[0].score >= gate) federated.push(scope);
        else alsoMatched.push({ scope, bestId: list[0].id });
    }
    return { byScope, federated, alsoMatched };
}

function mergeScopes(docs, normalizeSingle, accumulate) {
    const gated = partitionAndGateScopes(docs);
    if (gated.passthrough) {
        const { ranked } = gated.passthrough;
        const max = normalizeSingle ? (ranked[0]?.score ?? 0) : 0;
        return max > 0
            ? { ...gated.passthrough, ranked: ranked.map((r) => ({ ...r, score: r.score / max })) }
            : gated.passthrough;
    }
    const acc = new Map();
    for (const scope of gated.federated) accumulate(acc, scope, gated.byScope.get(scope));
    let max = 0;
    for (const e of acc.values()) if (e.score > max) max = e.score;
    const ranked = [...acc.entries()]
        .map(([id, e]) => ({ id, scope: e.scope, score: max > 0 ? e.score / max : 0 }))
        .sort((a, b) => b.score - a.score || a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id));
    return { ranked, federated: gated.federated, alsoMatched: gated.alsoMatched };
}

export function fuseScopes(docs) {
    return mergeScopes(docs, false, (acc, scope, list) => {
        list.forEach((d, i) => {
            const contrib = 1 / (RRF_K + i + 1);
            const prev = acc.get(d.id);
            if (!prev) acc.set(d.id, { scope, score: contrib, bestRank: i });
            else {
                prev.score += contrib;
                if (i < prev.bestRank) {
                    prev.scope = scope;
                    prev.bestRank = i;
                }
            }
        });
    });
}

export function combineComparableScopes(docs) {
    return mergeScopes(docs, true, (acc, scope, list) => {
        for (const d of list) {
            const prev = acc.get(d.id);
            if (!prev || d.score > prev.score) acc.set(d.id, { scope, score: d.score });
        }
    });
}

export function rankScopesAndFuse(scopes, ops, graphWeight, rescueFloor) {
    const meta = new Map();
    for (const scope of scopes) {
        const lex = ops.lex(scope);
        if (!lex.size) continue;
        let maxLex = 0;
        let bestId = "";
        for (const [id, v] of lex) {
            if (v > maxLex || (v === maxLex && (!bestId || id < bestId))) {
                maxLex = v;
                bestId = id;
            }
        }
        if (maxLex > 0) meta.set(scope, { lex, maxLex, bestId });
    }
    const alsoMatched = [];
    if (ops.hasIdentifierMatch) {
        const named = new Map([...meta.keys()].map((s) => [s, ops.hasIdentifierMatch(s)]));
        if ([...named.values()].some(Boolean)) {
            for (const [scope, ok] of named) {
                if (!ok) {
                    alsoMatched.push({ scope, bestId: meta.get(scope).bestId });
                    meta.delete(scope);
                }
            }
        }
    }
    let globalMaxLex = 0;
    for (const { maxLex } of meta.values()) if (maxLex > globalMaxLex) globalMaxLex = maxLex;

    const candidates = [];
    for (const [scope, { lex, maxLex }] of meta) {
        const pr = ops.walk(scope, lex);
        const scopeScale = globalMaxLex > 0 ? maxLex / globalMaxLex : 0;
        const ids = new Set(lex.keys());
        for (const [id, p] of pr) if (p * scopeScale >= rescueFloor) ids.add(id);
        for (const id of ids) {
            const lexN = globalMaxLex > 0 ? (lex.get(id) ?? 0) / globalMaxLex : 0;
            const graph = (pr.get(id) ?? 0) * scopeScale;
            const rankFactor = ops.rankFactor?.(scope, id) ?? 1;
            const score = (lexN + graphWeight * graph) * rankFactor;
            if (score > 0) candidates.push({ id, scope, score, lexical: lexN, graph, rankFactor });
        }
    }
    const scoped = ops.collapseCandidates
        ? [...ops.collapseCandidates(candidates)]
        : candidates.map(({ id, scope, score }) => ({ id, scope, score }));
    const combined = combineComparableScopes(scoped);
    return {
        ranked: combined.ranked,
        federated: combined.federated,
        alsoMatched: [...alsoMatched, ...combined.alsoMatched],
    };
}
