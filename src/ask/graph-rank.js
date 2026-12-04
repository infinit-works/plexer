import { ARTIFACT_LINK_RELATIONS, isArtifactNode, WALK_RELATIONS } from "../context/symbol-query.js";
import { openSqliteStore, prepareArrayStmt, prepareStmt } from "../storage/sqlite-store.js";
import { isFileLikeNode } from "../util/fs.js";

const BASE_RELATION_WEIGHTS = new Map([
    ["calls", 1.0],
    ["reexports", 0.9],
    ["extends", 0.8],
    ["implements", 0.8],
    ["overrides", 0.75],
    ["interface_dispatch", 0.65],
    ["instantiates", 0.65],
    ["schema_link", 0.6],
    ["references", 0.5],
    ["decorates", 0.45],
    ["imports", 0.35],
    ["types", 0.25],
]);
const TYPE_ONLY_SCALE = 0.35;
const REVERSE_EDGE_SCALE = 0.45;

function relationBaseWeight(relation, typeOnly) {
    if (ARTIFACT_LINK_RELATIONS.has(relation))
        return 0;
    let base = BASE_RELATION_WEIGHTS.get(relation);
    if (base === undefined) {
        if (!WALK_RELATIONS.has(relation))
            return 0;
        base = 0.5;
    }
    return typeOnly ? base * TYPE_ONLY_SCALE : base;
}

function iterateGraphWalkEdges(graph, onEdge) {
    if (graph?._sqliteOutDir && typeof Object.getOwnPropertyDescriptor(graph, "edges")?.get === "function") {
        const store = openSqliteStore(graph._sqliteOutDir, { create: false, readOnly: true });
        if (store) {
            const sql = "SELECT source, target, relation, type_only FROM graph_edges";
            const arrStmt = prepareArrayStmt(store, sql);
            if (arrStmt) {
                for (const r of arrStmt.iterate()) {
                    onEdge(r[0], r[1], r[2], Boolean(r[3]));
                }
                return;
            }
            for (const r of prepareStmt(store, sql).iterate()) {
                onEdge(r.source, r.target, r.relation, Boolean(r.type_only));
            }
            return;
        }
    }
    const edges = graph?.edges ?? [];
    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        onEdge(e.source, e.target, e.relation, Boolean(e.typeOnly));
    }
}

const emptyTopology = () => ({
    ids: new Set(),
    adjacency: new Map(),
    inDegree: new Map(),
});
function parseSpanBoundsPacked(span) {
    if (!span)
        return -1;
    let i = span.charCodeAt(0) === 76 ? 1 : 0; // 'L'
    const n = span.length;
    if (i >= n) return -1;
    let a = 0;
    let sawA = false;
    while (i < n) {
        const c = span.charCodeAt(i);
        if (c >= 48 && c <= 57) {
            a = a * 10 + (c - 48);
            sawA = true;
            i++;
        } else {
            break;
        }
    }
    if (!sawA) return -1;
    if (i === n) return a * 1048576 + a;
    if (span.charCodeAt(i) !== 45) return -1; // '-'
    i++;
    if (i < n && span.charCodeAt(i) === 76) i++;
    let b = 0;
    let sawB = false;
    while (i < n) {
        const c = span.charCodeAt(i);
        if (c >= 48 && c <= 57) {
            b = b * 10 + (c - 48);
            sawB = true;
            i++;
        } else {
            return -1;
        }
    }
    if (!sawB) return -1;
    return a * 1048576 + b;
}
function isContainedSymbolEdge(nodeById, srcId, tgtId) {
    const u = nodeById.get(srcId);
    const v = nodeById.get(tgtId);
    if (!u || !v || isFileLikeNode(u) || isFileLikeNode(v) || !u.path || u.path !== v.path)
        return false;
    const pu = parseSpanBoundsPacked(u.span);
    if (pu < 0) return false;
    const pv = parseSpanBoundsPacked(v.span);
    if (pv < 0) return false;
    const ua = Math.trunc(pu / 1048576);
    const ub = pu - ua * 1048576;
    const va = Math.trunc(pv / 1048576);
    const vb = pv - va * 1048576;
    return (ua <= va && ub >= vb) || (va <= ua && vb >= ub);
}
function finalizeCsrBuffers(nodeIds, indexOfId, inDegArr, offsets, targets, weights, rawWeights) {
    const n = nodeIds.length;
    const outWeightSum = new Float32Array(n);
    for (let u = 0; u < n; u++) {
        const rowStart = offsets[u];
        const rowEnd = offsets[u + 1];
        let sum = 0;
        for (let e = rowStart; e < rowEnd; e++) {
            const w = rawWeights[e] / Math.sqrt(1 + inDegArr[targets[e]]);
            weights[e] = w;
            sum += w;
        }
        if (sum > 0) {
            const invSum = 1 / sum;
            for (let e = rowStart; e < rowEnd; e++)
                weights[e] *= invSum;
            outWeightSum[u] = 1;
        }
    }
    return {
        nodeIds,
        indexOfId,
        offsets,
        targets,
        weights,
        outWeightSum,
        rankBuf: new Float32Array(n),
        nextBuf: new Float32Array(n),
        activeBuf: new Int32Array(n),
        nextActiveBuf: new Int32Array(n),
        inActive: new Uint8Array(n),
        inNext: new Uint8Array(n),
        edgeTotal: targets.length,
        dirtyDense: false,
    };
}

function buildCsrFromIndexedEdges(nodeIds, indexOfId, edges, nodeById, graphForStream = null) {
    const n = nodeIds.length;
    const inDegArr = new Int32Array(n);
    const outDeg = new Int32Array(n);
    let cap = edges
        ? Math.max(64, edges.length)
        : Math.max(256, graphForStream?._sqliteEdgeCount ?? graphForStream?.meta?.edgeCount ?? 1024);
    let validSrc = new Int32Array(cap);
    let validTgt = new Int32Array(cap);
    let validWt = new Float32Array(cap);
    let validLen = 0;
    const recordEdge = (source, target, relation, typeOnly) => {
        const rawWeight = relationBaseWeight(relation, typeOnly);
        if (rawWeight <= 0)
            return;
        const u = indexOfId.get(source);
        const v = indexOfId.get(target);
        if (u === undefined || v === undefined)
            return;
        if (isContainedSymbolEdge(nodeById, source, target))
            return;
        inDegArr[v]++;
        outDeg[u]++;
        outDeg[v]++;
        if (validLen >= cap) {
            cap <<= 1;
            const ns = new Int32Array(cap); ns.set(validSrc); validSrc = ns;
            const nt = new Int32Array(cap); nt.set(validTgt); validTgt = nt;
            const nw = new Float32Array(cap); nw.set(validWt); validWt = nw;
        }
        validSrc[validLen] = u;
        validTgt[validLen] = v;
        validWt[validLen] = rawWeight;
        validLen++;
    };
    if (graphForStream) {
        iterateGraphWalkEdges(graphForStream, recordEdge);
    }
    else {
        for (let i = 0; i < edges.length; i++) {
            const edge = edges[i];
            recordEdge(edge.source, edge.target, edge.relation, Boolean(edge.typeOnly));
        }
    }
    const offsets = new Int32Array(n + 1);
    let edgeTotal = 0;
    for (let u = 0; u < n; u++) {
        offsets[u] = edgeTotal;
        edgeTotal += outDeg[u];
    }
    offsets[n] = edgeTotal;
    const cursor = new Int32Array(offsets);
    const targets = new Int32Array(edgeTotal);
    const weights = new Float32Array(edgeTotal);
    const rawWeights = new Float32Array(edgeTotal);
    for (let i = 0; i < validLen; i++) {
        const u = validSrc[i];
        const v = validTgt[i];
        const w = validWt[i];
        const pu = cursor[u]++;
        targets[pu] = v;
        rawWeights[pu] = w;
        const pv = cursor[v]++;
        targets[pv] = u;
        rawWeights[pv] = w * REVERSE_EDGE_SCALE;
    }
    return finalizeCsrBuffers(nodeIds, indexOfId, inDegArr, offsets, targets, weights, rawWeights);
}

function attachCsr(topology) {
    if (topology._csr)
        return topology._csr;
    const nodeIds = [...topology.ids];
    const n = nodeIds.length;
    const indexOfId = new Map();
    for (let i = 0; i < n; i++)
        indexOfId.set(nodeIds[i], i);
    const offsets = new Int32Array(n + 1);
    let edgeTotal = 0;
    for (let i = 0; i < n; i++) {
        offsets[i] = edgeTotal;
        const nbrs = topology.adjacency.get(nodeIds[i]);
        if (nbrs)
            edgeTotal += nbrs.length;
    }
    offsets[n] = edgeTotal;
    const targets = new Int32Array(edgeTotal);
    const weights = new Float32Array(edgeTotal);
    const outWeightSum = new Float32Array(n);
    const inDegree = topology.inDegree;
    let cursor = 0;
    for (let i = 0; i < n; i++) {
        const nbrs = topology.adjacency.get(nodeIds[i]);
        if (!nbrs)
            continue;
        const rowStart = cursor;
        let sum = 0;
        for (let j = 0; j < nbrs.length; j++) {
            const nbr = nbrs[j];
            const targetId = Array.isArray(nbr) ? nbr[0] : nbr;
            const rawWeight = Array.isArray(nbr) ? nbr[1] : 1;
            const deg = inDegree ? (inDegree.get(targetId) ?? 0) : 0;
            // Inverse-in-degree hub damping curbs utility/logging/type mega-hub dominance.
            const w = rawWeight / Math.sqrt(1 + deg);
            targets[cursor] = indexOfId.get(targetId);
            weights[cursor] = w;
            sum += w;
            cursor++;
        }
        if (sum > 0) {
            const invSum = 1 / sum;
            for (let e = rowStart; e < cursor; e++)
                weights[e] *= invSum;
            outWeightSum[i] = 1;
        }
    }
    const csr = {
        nodeIds,
        indexOfId,
        offsets,
        targets,
        weights,
        outWeightSum,
        rankBuf: new Float32Array(n),
        nextBuf: new Float32Array(n),
        activeBuf: new Int32Array(n),
        nextActiveBuf: new Int32Array(n),
        inActive: new Uint8Array(n),
        inNext: new Uint8Array(n),
        edgeTotal: targets.length,
        dirtyDense: false,
    };
    Object.defineProperty(topology, "_csr", { value: csr, enumerable: false, configurable: true });
    return csr;
}
/** Build independent PageRank topologies in one node pass and one edge pass.
 * Edges crossing partitions are excluded, exactly like applying a nodeFilter
 * for each partition independently. Returning `undefined` omits a node. */
export function preparePageRankPartitions(graph, partitionOfId) {
    const nodeById = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const partitionById = new Map();
    const parts = new Map();
    for (const node of graph.nodes) {
        if (isArtifactNode(node))
            continue;
        const partition = partitionOfId(node.id);
        if (partition === undefined)
            continue;
        partitionById.set(node.id, partition);
        let p = parts.get(partition);
        if (!p) {
            p = { nodeIds: [], indexOfId: new Map(), edges: [] };
            parts.set(partition, p);
        }
        p.indexOfId.set(node.id, p.nodeIds.length);
        p.nodeIds.push(node.id);
    }
    iterateGraphWalkEdges(graph, (source, target, relation, typeOnly) => {
        const partition = partitionById.get(source);
        if (partition === undefined || partitionById.get(target) !== partition)
            return;
        parts.get(partition).edges.push({ source, target, relation, typeOnly });
    });
    const out = new Map();
    for (const [partition, p] of parts) {
        const ids = new Set(p.nodeIds);
        const csr = buildCsrFromIndexedEdges(p.nodeIds, p.indexOfId, p.edges, nodeById);
        const topology = { ids };
        Object.defineProperty(topology, "_csr", { value: csr, enumerable: false, configurable: true });
        out.set(partition, topology);
    }
    return out;
}
/** Prepare one optionally filtered topology. Kept public for callers/tests that
 * reuse the same graph across multiple seed sets. */
export function preparePageRankTopology(graph, nodeFilter) {
    if (!nodeFilter && graph._csrTopology)
        return graph._csrTopology;
    const nodeById = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const nodeIds = [];
    const indexOfId = new Map();
    for (const node of graph.nodes) {
        if (isArtifactNode(node))
            continue;
        if (nodeFilter && !nodeFilter(node.id))
            continue;
        if (indexOfId.has(node.id))
            continue;
        indexOfId.set(node.id, nodeIds.length);
        nodeIds.push(node.id);
    }
    if (nodeIds.length === 0)
        return emptyTopology();
    const csr = buildCsrFromIndexedEdges(nodeIds, indexOfId, null, nodeById, graph);
    const topology = { ids: indexOfId };
    Object.defineProperty(topology, "_csr", { value: csr, enumerable: false, configurable: true });
    if (!nodeFilter) {
        Object.defineProperty(graph, "_csrTopology", {
            value: topology,
            enumerable: false,
            configurable: true,
        });
    }
    return topology;
}
/**
 * Personalized PageRank over the wiring graph.
 *
 * `seeds` maps node id → restart weight (a node's lexical score; only positive
 * weights matter). Transitions are directed and relation-weighted (`calls`,
 * `reexports`, `extends`, `implements`, `interface_dispatch`, `references`,
 * `imports`, `types`, with `typeOnly` scaled down), lightly reverse-weighted
 * (~0.45) for caller context, and damped by inverse sqrt in-degree so utility
 * or logging hubs do not siphon probability away from domain modules.
 * Returns a score per node normalized so the top node is 1; untouched nodes
 * are absent.
 *
 * Edges whose endpoints aren't both real nodes (e.g. an unresolved import
 * module string) are ignored, so only genuine symbol-to-symbol wiring counts.
 */
export function personalizedPageRank(graph, seeds, opts = {}) {
    return personalizedPageRankPrepared(preparePageRankTopology(graph, opts.nodeFilter), seeds, opts);
}
/** Run PageRank on an already prepared topology. This is numerically identical
 * to {@link personalizedPageRank}; it only removes repeated topology scans. */
function preparePprSeedVectors(seeds, indexOfId) {
    const seedIdx = [];
    const seedWeight = [];
    let seedTotal = 0;
    for (const [id, w] of seeds) {
        if (w <= 0)
            continue;
        const idx = indexOfId.get(id);
        if (idx !== undefined) {
            seedIdx.push(idx);
            seedWeight.push(w);
            seedTotal += w;
        }
    }
    if (seedTotal <= 0)
        return null;
    for (let k = 0; k < seedIdx.length; k++)
        seedWeight[k] /= seedTotal;
    return { seedIdx, seedWeight };
}

function stepPprIteration(csr, rank, next, seedIdx, seedWeight, alpha) {
    const { nodeIds, offsets, targets, weights, outWeightSum } = csr;
    const n = nodeIds.length;
    const oneMinusAlpha = 1 - alpha;
    next.fill(0);
    for (let k = 0; k < seedIdx.length; k++)
        next[seedIdx[k]] = alpha * seedWeight[k];
    let dangling = 0;
    for (let u = 0; u < n; u++) {
        const mass = rank[u];
        if (mass === 0)
            continue;
        const start = offsets[u];
        const end = offsets[u + 1];
        const wSum = outWeightSum[u];
        if (start === end || wSum <= 0) {
            dangling += mass;
            continue;
        }
        const factor = oneMinusAlpha * mass;
        for (let e = start; e < end; e++)
            next[targets[e]] += factor * weights[e];
    }
    if (dangling > 0) {
        const dm = oneMinusAlpha * dangling;
        for (let k = 0; k < seedIdx.length; k++)
            next[seedIdx[k]] += dm * seedWeight[k];
    }
    let l1Delta = 0;
    for (let u = 0; u < n; u++)
        l1Delta += Math.abs(next[u] - rank[u]);
    return l1Delta;
}

function normalizePprRankMap(rank, nodeIds, seeds = null, rescueFloor = 0) {
    let max = 0;
    for (let u = 0; u < nodeIds.length; u++) {
        if (rank[u] > max)
            max = rank[u];
    }
    if (max <= 0)
        return new Map();
    const out = new Map();
    const minVal = rescueFloor > 0 ? max * rescueFloor : 0;
    for (let u = 0; u < nodeIds.length; u++) {
        const r = rank[u];
        if (r <= 0)
            continue;
        const id = nodeIds[u];
        if (rescueFloor > 0 && r < minVal && !(seeds && (seeds.get(id) ?? 0) > 0))
            continue;
        out.set(id, r / max);
    }
    return out;
}

function normalizePprRankMapSparse(rank, nodeIds, activeBuf, activeCount, seeds, rescueFloor) {
    let max = 0;
    for (let i = 0; i < activeCount; i++) {
        const r = rank[activeBuf[i]];
        if (r > max)
            max = r;
    }
    if (max <= 0)
        return new Map();
    const out = new Map();
    const minVal = rescueFloor > 0 ? max * rescueFloor : 0;
    for (let i = 0; i < activeCount; i++) {
        const u = activeBuf[i];
        const r = rank[u];
        if (r <= 0)
            continue;
        const id = nodeIds[u];
        if (rescueFloor > 0 && r < minVal && !(seeds && (seeds.get(id) ?? 0) > 0))
            continue;
        out.set(id, r / max);
    }
    return out;
}

function computeSparsePprDelta(rank, next, activeBuf, activeCount, nextActiveBuf, nextCount, inActive) {
    let l1Delta = 0;
    for (let i = 0; i < activeCount; i++) {
        const u = activeBuf[i];
        l1Delta += Math.abs(next[u] - rank[u]);
    }
    for (let j = 0; j < nextCount; j++) {
        const v = nextActiveBuf[j];
        if (!inActive[v]) l1Delta += Math.abs(next[v]);
    }
    return l1Delta;
}

function finalizeSparseActiveSet(csr, rank, next, state, nextCount) {
    const { activeBuf, nextActiveBuf, inActive, inNext } = csr;
    for (let i = 0; i < state.activeCount; i++) {
        const u = activeBuf[i];
        rank[u] = 0;
        inActive[u] = 0;
    }
    const maxActive = state.maxActive ?? 0;
    if (maxActive > 0 && nextCount > maxActive) {
        const picked = new Array(nextCount);
        for (let j = 0; j < nextCount; j++) {
            const v = nextActiveBuf[j];
            picked[j] = v;
            inNext[v] = 0;
        }
        picked.sort((a, b) => next[b] - next[a]);
        for (let j = 0; j < maxActive; j++) {
            activeBuf[j] = picked[j];
            inActive[picked[j]] = 1;
        }
        for (let j = maxActive; j < picked.length; j++) next[picked[j]] = 0;
        state.activeCount = maxActive;
        return;
    }
    for (let j = 0; j < nextCount; j++) {
        const v = nextActiveBuf[j];
        activeBuf[j] = v;
        inActive[v] = 1;
        inNext[v] = 0;
    }
    state.activeCount = nextCount;
}

function stepPprIterationSparse(csr, rank, next, seedIdx, seedWeight, alpha, state, computeDelta) {
    const { offsets, targets, weights, outWeightSum, activeBuf, nextActiveBuf, inActive, inNext } = csr;
    const oneMinusAlpha = 1 - alpha;
    let nextCount = 0;
    for (let k = 0; k < seedIdx.length; k++) {
        const v = seedIdx[k];
        if (!inNext[v]) { inNext[v] = 1; nextActiveBuf[nextCount++] = v; }
        next[v] += alpha * seedWeight[k];
    }
    let dangling = 0;
    for (let i = 0; i < state.activeCount; i++) {
        const u = activeBuf[i];
        const mass = rank[u];
        if (mass === 0) continue;
        const start = offsets[u];
        const end = offsets[u + 1];
        if (start === end || outWeightSum[u] <= 0) { dangling += mass; continue; }
        const factor = oneMinusAlpha * mass;
        for (let e = start; e < end; e++) {
            const v = targets[e];
            if (!inNext[v]) { inNext[v] = 1; nextActiveBuf[nextCount++] = v; }
            next[v] += factor * weights[e];
        }
    }
    if (dangling > 0) {
        const dm = oneMinusAlpha * dangling;
        for (let k = 0; k < seedIdx.length; k++) next[seedIdx[k]] += dm * seedWeight[k];
    }
    const l1Delta = computeDelta ? computeSparsePprDelta(rank, next, activeBuf, state.activeCount, nextActiveBuf, nextCount, inActive) : 1;
    finalizeSparseActiveSet(csr, rank, next, state, nextCount);
    return l1Delta;
}

function runDensePprLoop(csr, rank, next, seedIdx, seedWeight, alpha, iters) {
    csr.dirtyDense = true;
    rank.fill(0);
    for (let k = 0; k < seedIdx.length; k++) rank[seedIdx[k]] = seedWeight[k];
    for (let iter = 0; iter < iters; iter++) {
        const l1Delta = stepPprIteration(csr, rank, next, seedIdx, seedWeight, alpha);
        const tmp = rank; rank = next; next = tmp;
        if (l1Delta < 1e-6) break;
    }
    return rank;
}

function seedSparsePprState(csr, rank, seedIdx, seedWeight, maxActive) {
    const { activeBuf, inActive } = csr;
    let activeCount = 0;
    for (let k = 0; k < seedIdx.length; k++) {
        const u = seedIdx[k];
        if (!inActive[u]) {
            inActive[u] = 1;
            activeBuf[activeCount++] = u;
        }
        rank[u] = seedWeight[k];
    }
    return { activeCount, maxActive };
}

function runSparseToDensePprLoop(csr, rank, next, seedIdx, seedWeight, alpha, iters, state) {
    const n = csr.nodeIds.length;
    const { activeBuf, inActive } = csr;
    let curRank = rank;
    let curNext = next;
    let isDense = false;
    for (let iter = 0; iter < iters; iter++) {
        if (!isDense && (state.maxActive > 0 || state.activeCount * 3 < n)) {
            const l1Delta = stepPprIterationSparse(csr, curRank, curNext, seedIdx, seedWeight, alpha, state, iter >= 6);
            const tmp = curRank; curRank = curNext; curNext = tmp;
            if (l1Delta < 1e-6) break;
            continue;
        }
        if (!isDense) {
            isDense = true;
            csr.dirtyDense = true;
            for (let i = 0; i < state.activeCount; i++) inActive[activeBuf[i]] = 0;
        }
        const l1Delta = stepPprIteration(csr, curRank, curNext, seedIdx, seedWeight, alpha);
        const tmp = curRank; curRank = curNext; curNext = tmp;
        if (l1Delta < 1e-6) break;
    }
    return { finalRank: curRank, isDense };
}

export function personalizedPageRankPrepared(topology, seeds, opts = {}) {
    const alpha = opts.alpha ?? 0.25;
    const rescueFloor = opts.rescueFloor ?? 0;
    if (topology.ids.size === 0) return new Map();
    const csr = attachCsr(topology);
    const prepared = preparePprSeedVectors(seeds, csr.indexOfId);
    if (!prepared) return new Map();
    const { seedIdx, seedWeight } = prepared;
    const n = csr.nodeIds.length;
    const iters = opts.iters ?? (n > 4096 ? 12 : 25);
    const maxActive = opts.maxActive ?? (n > 4096 ? 2048 : 0);
    const { rankBuf: rank, nextBuf: next } = csr;
    if (csr.dirtyDense) { rank.fill(0); next.fill(0); csr.dirtyDense = false; }
    if (!((maxActive > 0 || seedIdx.length * 3 < n) && csr.activeBuf)) {
        const finalRank = runDensePprLoop(csr, rank, next, seedIdx, seedWeight, alpha, iters);
        return normalizePprRankMap(finalRank, csr.nodeIds, seeds, rescueFloor);
    }
    const state = seedSparsePprState(csr, rank, seedIdx, seedWeight, maxActive);
    const { finalRank, isDense } = csr.edgeTotal > 0
        ? runSparseToDensePprLoop(csr, rank, next, seedIdx, seedWeight, alpha, iters, state)
        : { finalRank: rank, isDense: false };
    if (isDense) return normalizePprRankMap(finalRank, csr.nodeIds, seeds, rescueFloor);
    const { activeBuf, inActive } = csr;
    const out = normalizePprRankMapSparse(finalRank, csr.nodeIds, activeBuf, state.activeCount, seeds, rescueFloor);
    for (let i = 0; i < state.activeCount; i++) { finalRank[activeBuf[i]] = 0; inActive[activeBuf[i]] = 0; }
    return out;
}
