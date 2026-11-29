/**
 * Build-time static PageRank prior over `WALK_RELATIONS` edges using a flat typed-array CSR.
 */
import { WALK_RELATIONS } from "../context/symbol-query.js";

function buildStaticWalkCsr(nodes, edges) {
    const n = nodes.length;
    const idxById = new Map();
    for (let i = 0; i < n; i++)
        idxById.set(nodes[i].id, i);
    const outDeg = new Int32Array(n);
    const validSrc = [];
    const validTgt = [];
    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (!WALK_RELATIONS.has(e.relation))
            continue;
        const u = idxById.get(e.source);
        const v = idxById.get(e.target);
        if (u === undefined || v === undefined || u === v)
            continue;
        outDeg[u]++;
        validSrc.push(u);
        validTgt.push(v);
    }
    if (validSrc.length === 0)
        return null;
    const offsets = new Int32Array(n + 1);
    let total = 0;
    for (let i = 0; i < n; i++) {
        offsets[i] = total;
        total += outDeg[i];
    }
    offsets[n] = total;
    const cursor = new Int32Array(offsets.subarray(0, n));
    const targets = new Int32Array(total);
    for (let i = 0; i < validSrc.length; i++) {
        const u = validSrc[i];
        targets[cursor[u]++] = validTgt[i];
    }
    return { offsets, targets, outDeg };
}

function stepStaticPagerankIter(csr, rank, next, n, d, invN) {
    const { offsets, targets, outDeg } = csr;
    let sinkMass = 0;
    next.fill(0);
    for (let i = 0; i < n; i++) {
        const deg = outDeg[i];
        if (deg === 0) {
            sinkMass += rank[i];
            continue;
        }
        const share = (d * rank[i]) / deg;
        const start = offsets[i];
        const end = offsets[i + 1];
        for (let e = start; e < end; e++)
            next[targets[e]] += share;
    }
    const teleport = (1 - d) * invN + d * sinkMass * invN;
    for (let i = 0; i < n; i++)
        next[i] += teleport;
}

/**
 * Lightweight normalized PageRank prior in `[0, 1]` over WALK_RELATIONS edges
 * using a flat typed-array CSR so build-time PageRank avoids allocating 25k+ JS arrays.
 */
export function computeStaticPagerankArray(nodes, edges) {
    const n = nodes.length;
    if (n === 0 || !Array.isArray(edges) || edges.length === 0)
        return null;
    const csr = buildStaticWalkCsr(nodes, edges);
    if (!csr)
        return null;
    let rank = new Float64Array(n).fill(1 / n);
    let next = new Float64Array(n);
    const invN = 1 / n;
    for (let iter = 0; iter < 15; iter++) {
        stepStaticPagerankIter(csr, rank, next, n, 0.85, invN);
        const tmp = rank;
        rank = next;
        next = tmp;
    }
    let maxRank = 0;
    for (let i = 0; i < n; i++) {
        if (rank[i] > maxRank)
            maxRank = rank[i];
    }
    if (maxRank <= 0)
        return null;
    const invMax = 1 / maxRank;
    for (let i = 0; i < n; i++)
        rank[i] = Math.round(rank[i] * invMax * 1e6) / 1e6;
    return rank;
}

export function computeStaticPageranks(nodes, edges) {
    const rank = computeStaticPagerankArray(nodes, edges);
    if (!rank)
        return new Map();
    const out = new Map();
    for (let i = 0; i < nodes.length; i++)
        out.set(nodes[i].id, rank[i]);
    return out;
}
