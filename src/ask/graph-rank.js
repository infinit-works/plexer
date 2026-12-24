import { ARTIFACT_LINK_RELATIONS, isArtifactNode, WALK_RELATIONS } from "../context/symbol-query.js";
import { openSqliteStore, prepareArrayStmt, prepareStmt } from "../storage/sqlite-store.js";
import { isFileLikeNode } from "../util/fs.js";
import { graphCacheMatches, graphCacheStamp } from "./ask-cache.js";

const BASE_RELATION_WEIGHTS = new Map([
    ["calls", 1.0], ["reexports", 0.9], ["extends", 0.8], ["implements", 0.8],
    ["overrides", 0.75], ["interface_dispatch", 0.65], ["instantiates", 0.65], ["schema_link", 0.6],
    ["references", 0.5], ["decorates", 0.45], ["imports", 0.35], ["types", 0.25],
]);
const TYPE_ONLY_SCALE = 0.35;
const REVERSE_EDGE_SCALE = 0.45;

function relationBaseWeight(relation, typeOnly) {
    if (ARTIFACT_LINK_RELATIONS.has(relation)) return 0;
    let base = BASE_RELATION_WEIGHTS.get(relation);
    if (base === undefined) {
        if (!WALK_RELATIONS.has(relation)) return 0;
        base = 0.5;
    }
    return typeOnly ? base * TYPE_ONLY_SCALE : base;
}

function iterateGraphWalkEdges(graph, onEdge) {
    if (graph?._sqliteOutDir && typeof Object.getOwnPropertyDescriptor(graph, "edges")?.get === "function") {
        const store = openSqliteStore(graph._sqliteOutDir, { create: false, readOnly: true });
        if (store) {
            const sql = "SELECT source, target, relation, type_only FROM graph_edges WHERE relation != 'contains'";
            const arrStmt = prepareArrayStmt(store, sql);
            if (arrStmt) {
                for (const r of arrStmt.iterate()) onEdge(r[0], r[1], r[2], Boolean(r[3]));
                return;
            }
            for (const r of prepareStmt(store, sql).iterate()) onEdge(r.source, r.target, r.relation, Boolean(r.type_only));
            return;
        }
    }
    const edges = graph?.edges ?? [];
    for (let i = 0; i < edges.length; i++) onEdge(edges[i].source, edges[i].target, edges[i].relation, Boolean(edges[i].typeOnly));
}

function parseSpanBoundsPacked(span) {
    if (!span) return -1;
    let i = span.charCodeAt(0) === 76 ? 1 : 0;
    const n = span.length;
    if (i >= n) return -1;
    let a = 0, sawA = false;
    while (i < n) {
        const c = span.charCodeAt(i);
        if (c >= 48 && c <= 57) { a = a * 10 + (c - 48); sawA = true; i++; }
        else break;
    }
    if (!sawA) return -1;
    if (i === n) return a < 1048576 ? a * 1048576 + a : -1;
    if (span.charCodeAt(i++) !== 45) return -1;
    if (i < n && span.charCodeAt(i) === 76) i++;
    let b = 0, sawB = false;
    while (i < n) {
        const c = span.charCodeAt(i);
        if (c >= 48 && c <= 57) { b = b * 10 + (c - 48); sawB = true; i++; }
        else return -1;
    }
    return sawB && a < 1048576 && b < 1048576 ? a * 1048576 + b : -1;
}

const CONTAINER_KINDS = new Set(["class", "namespace", "module", "interface", "enum", "struct", "trait"]);

function isContainedSymbolEdge(nodeById, srcId, tgtId, relation) {
    if (relation === "contains") return true;
    const u = nodeById.get(srcId), v = nodeById.get(tgtId);
    if (!u || !v || isFileLikeNode(u) || isFileLikeNode(v) || !u.path || u.path !== v.path) return false;
    if (relation !== "references" && relation !== "types") return false;
    const uContainer = CONTAINER_KINDS.has(u.kind), vContainer = CONTAINER_KINDS.has(v.kind);
    if (!uContainer && !vContainer) return false;
    const pu = parseSpanBoundsPacked(u.span);
    if (pu < 0) return false;
    const pv = parseSpanBoundsPacked(v.span);
    if (pv < 0) return false;
    const ua = Math.trunc(pu / 1048576), ub = pu - ua * 1048576;
    const va = Math.trunc(pv / 1048576), vb = pv - va * 1048576;
    return (uContainer && ua <= va && ub >= vb && !(ua === va && ub === vb))
        || (vContainer && va <= ua && vb >= ub && !(ua === va && ub === vb));
}

function makeCsr(nodeIds, indexOfId, offsets, targets, weights, outWeightSum) {
    const n = nodeIds.length;
    return {
        nodeIds, indexOfId, offsets, targets, weights, outWeightSum,
        rankBuf: new Float32Array(n), nextBuf: new Float32Array(n),
        activeBuf: new Int32Array(n), nextActiveBuf: new Int32Array(n),
        inActive: new Uint8Array(n), inNext: new Uint8Array(n),
        edgeTotal: targets.length, dirtyDense: false,
    };
}

function buildCsrFromIndexedEdges(nodeIds, indexOfId, edges, nodeById, graphForStream = null) {
    const n = nodeIds.length;
    const inDegArr = new Int32Array(n), outDeg = new Int32Array(n);
    let cap = edges ? Math.max(64, edges.length) : Math.max(256, graphForStream?._sqliteEdgeCount ?? graphForStream?.meta?.edgeCount ?? 1024);
    let validSrc = new Int32Array(cap), validTgt = new Int32Array(cap), validWt = new Float32Array(cap), validLen = 0;
    const recordEdge = (source, target, relation, typeOnly) => {
        const rawWeight = relationBaseWeight(relation, typeOnly);
        if (rawWeight <= 0) return;
        const u = indexOfId.get(source), v = indexOfId.get(target);
        if (u === undefined || v === undefined || isContainedSymbolEdge(nodeById, source, target, relation)) return;
        inDegArr[v]++; outDeg[u]++; outDeg[v]++;
        if (validLen >= cap) {
            cap <<= 1;
            const ns = new Int32Array(cap); ns.set(validSrc); validSrc = ns;
            const nt = new Int32Array(cap); nt.set(validTgt); validTgt = nt;
            const nw = new Float32Array(cap); nw.set(validWt); validWt = nw;
        }
        validSrc[validLen] = u; validTgt[validLen] = v; validWt[validLen++] = rawWeight;
    };
    if (graphForStream) iterateGraphWalkEdges(graphForStream, recordEdge);
    else for (const edge of edges) recordEdge(edge.source, edge.target, edge.relation, Boolean(edge.typeOnly));

    const offsets = new Int32Array(n + 1);
    let edgeTotal = 0;
    for (let u = 0; u < n; u++) { offsets[u] = edgeTotal; edgeTotal += outDeg[u]; }
    offsets[n] = edgeTotal;
    const cursor = new Int32Array(offsets), targets = new Int32Array(edgeTotal), weights = new Float32Array(edgeTotal), rawWeights = new Float32Array(edgeTotal);
    for (let i = 0; i < validLen; i++) {
        const u = validSrc[i], v = validTgt[i], w = validWt[i];
        const pu = cursor[u]++; targets[pu] = v; rawWeights[pu] = w;
        const pv = cursor[v]++; targets[pv] = u; rawWeights[pv] = w * REVERSE_EDGE_SCALE;
    }
    const outWeightSum = new Float32Array(n);
    for (let u = 0; u < n; u++) {
        let sum = 0;
        for (let e = offsets[u], end = offsets[u + 1]; e < end; e++) {
            const w = rawWeights[e] / Math.sqrt(1 + inDegArr[targets[e]]);
            weights[e] = w; sum += w;
        }
        if (sum > 0) {
            const inv = 1 / sum;
            for (let e = offsets[u], end = offsets[u + 1]; e < end; e++) weights[e] *= inv;
            outWeightSum[u] = 1;
        }
    }
    return makeCsr(nodeIds, indexOfId, offsets, targets, weights, outWeightSum);
}

function attachCsr(topology) {
    if (topology._csr) return topology._csr;
    const nodeIds = [...topology.ids], n = nodeIds.length, indexOfId = new Map();
    for (let i = 0; i < n; i++) indexOfId.set(nodeIds[i], i);
    const offsets = new Int32Array(n + 1);
    let edgeTotal = 0;
    for (let i = 0; i < n; i++) { offsets[i] = edgeTotal; edgeTotal += topology.adjacency.get(nodeIds[i])?.length ?? 0; }
    offsets[n] = edgeTotal;
    const targets = new Int32Array(edgeTotal), weights = new Float32Array(edgeTotal), outWeightSum = new Float32Array(n);
    let cursor = 0;
    for (let i = 0; i < n; i++) {
        const nbrs = topology.adjacency.get(nodeIds[i]);
        if (!nbrs) continue;
        const rowStart = cursor;
        let sum = 0;
        for (const nbr of nbrs) {
            const targetId = Array.isArray(nbr) ? nbr[0] : nbr;
            const ti = indexOfId.get(targetId);
            if (ti === undefined) continue;
            const rawWeight = Array.isArray(nbr) ? nbr[1] : 1;
            const w = rawWeight / Math.sqrt(1 + (topology.inDegree?.get(targetId) ?? 0));
            targets[cursor] = ti; weights[cursor++] = w; sum += w;
        }
        offsets[i + 1] = cursor;
        if (sum > 0) {
            const inv = 1 / sum;
            for (let e = rowStart; e < cursor; e++) weights[e] *= inv;
            outWeightSum[i] = 1;
        }
    }
    const csr = makeCsr(nodeIds, indexOfId, offsets, targets, weights, outWeightSum);
    Object.defineProperty(topology, "_csr", { value: csr, enumerable: false, configurable: true });
    return csr;
}

export function preparePageRankPartitions(graph, partitionOfId) {
    const nodeById = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const partitionById = new Map(), parts = new Map();
    for (const node of graph.nodes) {
        if (isArtifactNode(node)) continue;
        const partition = partitionOfId(node.id);
        if (partition === undefined) continue;
        partitionById.set(node.id, partition);
        let p = parts.get(partition);
        if (!p) parts.set(partition, (p = { nodeIds: [], indexOfId: new Map(), edges: [] }));
        p.indexOfId.set(node.id, p.nodeIds.length);
        p.nodeIds.push(node.id);
    }
    iterateGraphWalkEdges(graph, (source, target, relation, typeOnly) => {
        const partition = partitionById.get(source);
        if (partition !== undefined && partitionById.get(target) === partition) parts.get(partition).edges.push({ source, target, relation, typeOnly });
    });
    const out = new Map();
    for (const [partition, p] of parts) {
        const topology = { ids: p.indexOfId };
        Object.defineProperty(topology, "_csr", { value: buildCsrFromIndexedEdges(p.nodeIds, p.indexOfId, p.edges, nodeById), enumerable: false, configurable: true });
        out.set(partition, topology);
    }
    return out;
}

export function preparePageRankTopology(graph, nodeFilter) {
    const edgeLen = graph?._sqliteEdgeCount ?? graph?.meta?.edgeCount ?? graph?.edges?.length ?? 0;
    if (!nodeFilter && graphCacheMatches(graph._csrTopologyStamp, graph, edgeLen) && graph._csrTopology) return graph._csrTopology;
    const nodeById = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const nodeIds = [], indexOfId = new Map();
    for (const node of graph.nodes) {
        if (isArtifactNode(node) || (nodeFilter && !nodeFilter(node.id)) || indexOfId.has(node.id)) continue;
        indexOfId.set(node.id, nodeIds.length);
        nodeIds.push(node.id);
    }
    if (!nodeIds.length) return { ids: new Set(), adjacency: new Map(), inDegree: new Map() };
    const topology = { ids: indexOfId };
    Object.defineProperty(topology, "_csr", { value: buildCsrFromIndexedEdges(nodeIds, indexOfId, null, nodeById, graph), enumerable: false, configurable: true });
    if (!nodeFilter) {
        Object.defineProperty(graph, "_csrTopology", { value: topology, enumerable: false, configurable: true });
        Object.defineProperty(graph, "_csrTopologyStamp", { value: graphCacheStamp(graph, edgeLen), enumerable: false, configurable: true });
    }
    return topology;
}

export function personalizedPageRank(graph, seeds, opts = {}) {
    return personalizedPageRankPrepared(preparePageRankTopology(graph, opts.nodeFilter), seeds, opts);
}

function stepPprDense(csr, rank, next, seedIdx, seedWeight, alpha) {
    const { nodeIds, offsets, targets, weights, outWeightSum } = csr;
    const n = nodeIds.length, oneMinusAlpha = 1 - alpha;
    next.fill(0);
    for (let k = 0; k < seedIdx.length; k++) next[seedIdx[k]] = alpha * seedWeight[k];
    let dangling = 0;
    for (let u = 0; u < n; u++) {
        const mass = rank[u];
        if (mass === 0) continue;
        const start = offsets[u], end = offsets[u + 1];
        if (start === end || outWeightSum[u] <= 0) { dangling += mass; continue; }
        const factor = oneMinusAlpha * mass;
        for (let e = start; e < end; e++) next[targets[e]] += factor * weights[e];
    }
    if (dangling > 0) {
        const dm = oneMinusAlpha * dangling;
        for (let k = 0; k < seedIdx.length; k++) next[seedIdx[k]] += dm * seedWeight[k];
    }
    let l1Delta = 0;
    for (let u = 0; u < n; u++) l1Delta += Math.abs(next[u] - rank[u]);
    return l1Delta;
}

function selectTopKDescending(buf, len, k, scores) {
    if (k <= 0 || k >= len) return;
    let left = 0, right = len - 1;
    while (left < right) {
        const mid = (left + right) >>> 1;
        const rawL = scores[buf[left]], rawM = scores[buf[mid]], rawR = scores[buf[right]];
        const sl = Number.isNaN(rawL) ? -Infinity : rawL;
        const sm = Number.isNaN(rawM) ? -Infinity : rawM;
        const sr = Number.isNaN(rawR) ? -Infinity : rawR;
        let pivot = sm;
        if ((sl >= sm && sl <= sr) || (sl <= sm && sl >= sr)) pivot = sl;
        else if ((sr >= sm && sr <= sl) || (sr <= sm && sr >= sl)) pivot = sr;
        let lt = left, i = left, gt = right;
        while (i <= gt) {
            const raw = scores[buf[i]], v = Number.isNaN(raw) ? -Infinity : raw;
            if (v > pivot) { const t = buf[lt]; buf[lt++] = buf[i]; buf[i++] = t; }
            else if (v < pivot) { const t = buf[i]; buf[i] = buf[gt]; buf[gt--] = t; }
            else i++;
        }
        if (k < lt) right = lt - 1;
        else if (k > gt) left = gt + 1;
        else return;
    }
}

function stepPprSparse(csr, rank, next, seedIdx, seedWeight, alpha, state, computeDelta) {
    const { offsets, targets, weights, outWeightSum, activeBuf, nextActiveBuf, inActive, inNext } = csr;
    const oneMinusAlpha = 1 - alpha;
    let nextCount = 0, dangling = 0;
    for (let k = 0; k < seedIdx.length; k++) {
        const v = seedIdx[k];
        if (!inNext[v]) { inNext[v] = 1; nextActiveBuf[nextCount++] = v; }
        next[v] += alpha * seedWeight[k];
    }
    for (let i = 0; i < state.activeCount; i++) {
        const u = activeBuf[i], mass = rank[u];
        if (mass < 1e-8) { dangling += mass; continue; }
        const start = offsets[u], end = offsets[u + 1];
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
    let l1Delta = 1;
    if (computeDelta) {
        l1Delta = 0;
        for (let i = 0; i < state.activeCount; i++) { const u = activeBuf[i]; l1Delta += Math.abs(next[u] - rank[u]); }
        for (let j = 0; j < nextCount; j++) { const v = nextActiveBuf[j]; if (!inActive[v]) l1Delta += Math.abs(next[v]); }
    }
    for (let i = 0; i < state.activeCount; i++) { const u = activeBuf[i]; rank[u] = 0; inActive[u] = 0; }
    const maxActive = state.maxActive ?? 0;
    if (maxActive > 0 && nextCount > maxActive) {
        for (let j = 0; j < nextCount; j++) inNext[nextActiveBuf[j]] = 0;
        selectTopKDescending(nextActiveBuf, nextCount, maxActive, next);
        for (let j = 0; j < maxActive; j++) { const v = nextActiveBuf[j]; activeBuf[j] = v; inActive[v] = 1; }
        for (let j = maxActive; j < nextCount; j++) next[nextActiveBuf[j]] = 0;
        state.activeCount = maxActive;
    } else {
        for (let j = 0; j < nextCount; j++) { const v = nextActiveBuf[j]; activeBuf[j] = v; inActive[v] = 1; inNext[v] = 0; }
        state.activeCount = nextCount;
    }
    return l1Delta;
}

function normalizePprRankMap(rank, nodeIds, seeds, rescueFloor, activeBuf = null, count = nodeIds.length) {
    let max = 0;
    for (let i = 0; i < count; i++) {
        const r = rank[activeBuf ? activeBuf[i] : i];
        if (r > max) max = r;
    }
    if (max <= 0) return new Map();
    const out = new Map(), minVal = rescueFloor > 0 ? max * rescueFloor : 0;
    for (let i = 0; i < count; i++) {
        const u = activeBuf ? activeBuf[i] : i, r = rank[u];
        if (r <= 0) continue;
        const id = nodeIds[u];
        if (rescueFloor > 0 && r < minVal && !(seeds && (seeds.get(id) ?? 0) > 0)) continue;
        out.set(id, r / max);
    }
    return out;
}

export function personalizedPageRankPrepared(topology, seeds, opts = {}) {
    const alpha = opts.alpha ?? 0.25, rescueFloor = opts.rescueFloor ?? 0;
    if (topology.ids.size === 0) return new Map();
    const csr = attachCsr(topology);
    const seedIdx = [], seedWeight = [];
    let seedTotal = 0;
    for (const [id, w] of seeds) {
        if (!Number.isFinite(w) || w <= 0) continue;
        const idx = csr.indexOfId.get(id);
        if (idx !== undefined) { seedIdx.push(idx); seedWeight.push(w); seedTotal += w; }
    }
    if (!Number.isFinite(seedTotal) || seedTotal <= 0) return new Map();
    for (let k = 0; k < seedIdx.length; k++) seedWeight[k] /= seedTotal;

    const n = csr.nodeIds.length;
    const iters = opts.iters ?? (n > 10000 ? 10 : n > 4096 ? 12 : 25);
    const maxActive = opts.maxActive ?? (n > 10000 ? 1024 : n > 4096 ? 2048 : 0);
    let rank = csr.rankBuf, next = csr.nextBuf;
    if (csr.dirtyDense) { rank.fill(0); next.fill(0); csr.dirtyDense = false; }

    if (!((maxActive > 0 || seedIdx.length * 3 < n) && csr.activeBuf)) {
        csr.dirtyDense = true;
        rank.fill(0);
        for (let k = 0; k < seedIdx.length; k++) rank[seedIdx[k]] = seedWeight[k];
        for (let iter = 0; iter < iters; iter++) {
            const delta = stepPprDense(csr, rank, next, seedIdx, seedWeight, alpha);
            const tmp = rank; rank = next; next = tmp;
            if (delta < 1e-6) break;
        }
        return normalizePprRankMap(rank, csr.nodeIds, seeds, rescueFloor);
    }

    const { activeBuf, inActive } = csr;
    let activeCount = 0;
    for (let k = 0; k < seedIdx.length; k++) {
        const u = seedIdx[k];
        if (!inActive[u]) { inActive[u] = 1; activeBuf[activeCount++] = u; }
        rank[u] = seedWeight[k];
    }
    const state = { activeCount, maxActive };
    let isDense = false;
    if (csr.edgeTotal > 0) {
        for (let iter = 0; iter < iters; iter++) {
            let delta;
            if (!isDense && (state.maxActive > 0 || state.activeCount * 3 < n)) {
                delta = stepPprSparse(csr, rank, next, seedIdx, seedWeight, alpha, state, iter >= 6);
            } else {
                if (!isDense) {
                    isDense = true; csr.dirtyDense = true;
                    for (let i = 0; i < state.activeCount; i++) inActive[activeBuf[i]] = 0;
                }
                delta = stepPprDense(csr, rank, next, seedIdx, seedWeight, alpha);
            }
            const tmp = rank; rank = next; next = tmp;
            if (delta < 1e-6) break;
        }
    }
    if (isDense) return normalizePprRankMap(rank, csr.nodeIds, seeds, rescueFloor);
    const out = normalizePprRankMap(rank, csr.nodeIds, seeds, rescueFloor, activeBuf, state.activeCount);
    for (let i = 0; i < state.activeCount; i++) { rank[activeBuf[i]] = 0; inActive[activeBuf[i]] = 0; }
    return out;
}
