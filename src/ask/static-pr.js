/** Build-time static PageRank prior over `WALK_RELATIONS` edges using a flat typed-array CSR. */
import { WALK_RELATIONS } from "../context/symbol-query.js";

export function computeStaticPagerankArray(nodes, edges) {
    const n = nodes.length;
    if (!n || !Array.isArray(edges) || !edges.length) return null;
    const idxById = new Map();
    for (let i = 0; i < n; i++) idxById.set(nodes[i].id, i);
    const outDeg = new Int32Array(n);
    const validTgt = [];
    let lastSource = -1, sources = null;
    for (const e of edges) {
        if (!WALK_RELATIONS.has(e.relation)) continue;
        const u = idxById.get(e.source);
        const v = idxById.get(e.target);
        if (u === undefined || v === undefined || u === v) continue;
        if (!sources && u < lastSource) {
            // Before the first inversion, degrees describe the entire source sequence.
            sources = [];
            for (let i = 0; i <= lastSource; i++) {
                for (let j = 0; j < outDeg[i]; j++) sources.push(i);
            }
        }
        outDeg[u]++;
        lastSource = u;
        if (sources) sources.push(u);
        validTgt.push(v);
    }
    if (!validTgt.length) return null;
    const offsets = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) offsets[i + 1] = offsets[i] + outDeg[i];
    let targets = validTgt;
    if (sources) {
        const cursor = offsets.slice(0, n);
        targets = new Int32Array(validTgt.length);
        for (let i = 0; i < validTgt.length; i++) targets[cursor[sources[i]]++] = validTgt[i];
    }

    const invN = 1 / n;
    let rank = new Float64Array(n).fill(invN);
    let next = new Float64Array(n);
    for (let iter = 0; iter < 15; iter++) {
        let sinkMass = 0;
        next.fill(0);
        for (let i = 0; i < n; i++) {
            const deg = outDeg[i];
            if (deg === 0) {
                sinkMass += rank[i];
                continue;
            }
            const share = (0.85 * rank[i]) / deg;
            for (let e = offsets[i], end = offsets[i + 1]; e < end; e++) next[targets[e]] += share;
        }
        const teleport = 0.15 * invN + 0.85 * sinkMass * invN;
        for (let i = 0; i < n; i++) next[i] += teleport;
        [rank, next] = [next, rank];
    }
    let maxRank = 0;
    for (let i = 0; i < n; i++) if (rank[i] > maxRank) maxRank = rank[i];
    if (maxRank <= 0) return null;
    const invMax = 1 / maxRank;
    for (let i = 0; i < n; i++) rank[i] = Math.round(rank[i] * invMax * 1e6) / 1e6;
    return rank;
}

export function computeStaticPageranks(nodes, edges) {
    const rank = computeStaticPagerankArray(nodes, edges);
    const scores = new Map();
    if (rank) for (let i = 0; i < nodes.length; i++) scores.set(nodes[i].id, rank[i]);
    return scores;
}
