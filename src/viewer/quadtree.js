/**
 * Flat typed-array Viewport Quadtree and rectangular node/container hit-testing.
 */
import { state, ensureSoABuffers, getCanvasRect } from "./state.js";

const QT_LEAF_CAP = 16;
const QT_MAX_DEPTH = 12;

export class Quadtree {
    constructor(nodeCount) {
        const maxCells = Math.max(64, Math.min(131072, nodeCount * 2 + 16));
        this.nodeCount = nodeCount;
        this.cellCount = 0;
        this.cx = new Float32Array(maxCells);
        this.cy = new Float32Array(maxCells);
        this.halfW = new Float32Array(maxCells);
        this.halfH = new Float32Array(maxCells);
        this.maxR = new Float32Array(maxCells);
        this.child0 = new Int32Array(maxCells);
        this.start = new Int32Array(maxCells);
        this.end = new Int32Array(maxCells);
        this.repIdx = new Int32Array(maxCells);
        this.count = new Int32Array(maxCells);
        this.order = new Int32Array(nodeCount);
        this._scratch = new Int32Array(nodeCount);
        this._stack = new Int32Array(256);
        this._qStack = new Int32Array(256);
    }

    _partition(cid, xs, ys, depthArr, spRef) {
        const { cx, cy, halfW, halfH, child0, start, end, count, order, _scratch, _stack } = this;
        const s = start[cid],
            e = end[cid],
            cnt = e - s,
            qx = cx[cid],
            qy = cy[cid],
            qhw = halfW[cid] * 0.5,
            qhh = halfH[cid] * 0.5;
        const counts = [0, 0, 0, 0];
        for (let k = s; k < e; k++) counts[(xs[order[k]] >= qx ? 1 : 0) | (ys[order[k]] >= qy ? 2 : 0)]++;
        if (qhw < 4 && counts.includes(cnt)) return;
        const pos = [s, s + counts[0], s + counts[0] + counts[1], s + counts[0] + counts[1] + counts[2]],
            cur = pos.slice();
        for (let k = s; k < e; k++) {
            const idx = order[k];
            _scratch[cur[(xs[idx] >= qx ? 1 : 0) | (ys[idx] >= qy ? 2 : 0)]++] = idx;
        }
        for (let k = s; k < e; k++) order[k] = _scratch[k];
        const base = this._nextCell;
        this._nextCell += 4;
        child0[cid] = base;
        const dNext = depthArr[cid] + 1,
            ends = [pos[1], pos[2], pos[3], e];
        for (let q = 0; q < 4; q++) {
            const ch = base + q;
            cx[ch] = qx + (q & 1 ? qhw : -qhw);
            cy[ch] = qy + (q & 2 ? qhh : -qhh);
            halfW[ch] = qhw;
            halfH[ch] = qhh;
            start[ch] = pos[q];
            end[ch] = ends[q];
            count[ch] = ends[q] - pos[q];
            child0[ch] = -1;
            depthArr[ch] = dNext;
            if (ends[q] > pos[q]) _stack[spRef.sp++] = ch;
        }
    }

    _initRoot(xs, ys, N) {
        let minX = Infinity,
            maxX = -Infinity,
            minY = Infinity,
            maxY = -Infinity;
        for (let i = 0; i < N; i++) {
            if (xs[i] < minX) minX = xs[i];
            if (xs[i] > maxX) maxX = xs[i];
            if (ys[i] < minY) minY = ys[i];
            if (ys[i] > maxY) maxY = ys[i];
            this.order[i] = i;
        }
        if (!Number.isFinite(minX)) {
            minX = -100;
            maxX = 100;
            minY = -100;
            maxY = 100;
        }
        this.cx[0] = (minX + maxX) * 0.5;
        this.cy[0] = (minY + maxY) * 0.5;
        this.halfW[0] = Math.max(50, (maxX - minX) * 0.5 + 16);
        this.halfH[0] = Math.max(50, (maxY - minY) * 0.5 + 16);
        this.child0[0] = -1;
        this.start[0] = 0;
        this.end[0] = N;
        this.count[0] = N;
    }

    build(xs, ys, radii, degrees, N) {
        this.nodeCount = N;
        if (N === 0) {
            this.cellCount = 0;
            return;
        }
        this._initRoot(xs, ys, N);
        const { halfW, halfH, start, end, maxR, repIdx, count, order, _stack } = this;
        const maxCells = halfW.length,
            depthArr = new Uint8Array(maxCells),
            spRef = { sp: 1 };
        this._nextCell = 1;
        _stack[0] = 0;
        while (spRef.sp > 0) {
            const cid = _stack[--spRef.sp],
                s = start[cid],
                e = end[cid],
                cnt = e - s;
            count[cid] = cnt;
            if (cnt <= 0) {
                maxR[cid] = 0;
                repIdx[cid] = -1;
                continue;
            }
            let localMaxR = 0,
                bestDeg = -1,
                bestIdx = order[s];
            for (let k = s; k < e; k++) {
                const idx = order[k];
                if (radii[idx] > localMaxR) localMaxR = radii[idx];
                if (degrees[idx] > bestDeg) {
                    bestDeg = degrees[idx];
                    bestIdx = idx;
                }
            }
            maxR[cid] = localMaxR;
            repIdx[cid] = bestIdx;
            if (
                cnt > QT_LEAF_CAP &&
                depthArr[cid] < QT_MAX_DEPTH &&
                this._nextCell + 4 <= maxCells &&
                halfW[cid] >= 2 &&
                halfH[cid] >= 2
            ) {
                this._partition(cid, xs, ys, depthArr, spRef);
            }
        }
        this.cellCount = this._nextCell;
    }

    queryViewport(minX, maxX, minY, maxY, k, xs, ys, radii, minCellPx, outNodeIndices, outMacroIndices) {
        outNodeIndices.length = 0;
        outMacroIndices.length = 0;
        if (this.cellCount === 0) return;
        const { cx, cy, halfW, halfH, child0, start, end, maxR, repIdx, count, order, _qStack } = this;
        let sp = 1;
        _qStack[0] = 0;
        while (sp > 0) {
            const cid = _qStack[--sp],
                pad = maxR[cid],
                cnt = count[cid];
            if (
                cnt <= 0 ||
                cx[cid] + halfW[cid] + pad < minX ||
                cx[cid] - halfW[cid] - pad > maxX ||
                cy[cid] + halfH[cid] + pad < minY ||
                cy[cid] - halfH[cid] - pad > maxY
            )
                continue;
            if (minCellPx > 0 && cnt > 2 && halfW[cid] * 2 * k < minCellPx) {
                if (repIdx[cid] >= 0) outMacroIndices.push(repIdx[cid]);
                continue;
            }
            const ch0 = child0[cid];
            if (ch0 >= 0) {
                for (let q = 0; q < 4; q++) if (count[ch0 + q] > 0 && sp < _qStack.length) _qStack[sp++] = ch0 + q;
                continue;
            }
            for (let i = start[cid], e = end[cid]; i < e; i++) {
                const idx = order[i],
                    nr = radii[idx];
                if (xs[idx] + nr >= minX && xs[idx] - nr <= maxX && ys[idx] + nr >= minY && ys[idx] - nr <= maxY)
                    outNodeIndices.push(idx);
            }
        }
    }

    _hitLeaf(cid, x, y, pad, xs, ys, radii, halfWs, halfHs, best) {
        const useRect = Boolean(halfWs && halfHs);
        for (let i = this.start[cid], e = this.end[cid]; i < e; i++) {
            const idx = this.order[i],
                dx = x - xs[idx],
                dy = y - ys[idx],
                d2 = dx * dx + dy * dy;
            const r = radii[idx] + pad;
            if (useRect ? Math.abs(dx) > halfWs[idx] + pad || Math.abs(dy) > halfHs[idx] + pad : d2 > r * r) continue;
            if (d2 < best.d2 - 1e-4 || (Math.abs(d2 - best.d2) <= 1e-4 && idx > best.idx)) {
                best.d2 = d2;
                best.idx = idx;
            }
        }
    }

    hitTest(x, y, pad, xs, ys, radii, halfWs = null, halfHs = null) {
        if (this.cellCount === 0) return -1;
        const { cx, cy, halfW, halfH, child0, maxR, count, _qStack } = this;
        const best = { idx: -1, d2: Infinity };
        let sp = 1;
        _qStack[0] = 0;
        while (sp > 0) {
            const cid = _qStack[--sp],
                rPad = maxR[cid] + pad;
            if (Math.abs(x - cx[cid]) > halfW[cid] + rPad || Math.abs(y - cy[cid]) > halfH[cid] + rPad) continue;
            const ch0 = child0[cid];
            if (ch0 >= 0) {
                for (let q = 0; q < 4; q++) if (count[ch0 + q] > 0 && sp < _qStack.length) _qStack[sp++] = ch0 + q;
                continue;
            }
            this._hitLeaf(cid, x, y, pad, xs, ys, radii, halfWs, halfHs, best);
        }
        return best.idx;
    }
}

export function buildSpatialQuadtree(nodes = state.nodes) {
    const list = Array.isArray(nodes) ? nodes : state.nodes;
    const soa = ensureSoABuffers();
    if (list.length > 0 && list === state.nodes) {
        for (let i = 0; i < list.length; i++) {
            if (Number.isFinite(list[i].x)) soa.x[i] = list[i].x;
            if (Number.isFinite(list[i].y)) soa.y[i] = list[i].y;
        }
    }
    if (!state.quadtree || state.quadtree.order.length < soa.count) state.quadtree = new Quadtree(soa.count);
    state.quadtree.build(soa.x, soa.y, soa.radius, soa.degree, soa.count);
    return state.quadtree;
}

export function screenToWorld(clientX, clientY) {
    const rect = getCanvasRect();
    return {
        x: (clientX - rect.left - state.cam.x) / state.cam.k,
        y: (clientY - rect.top - state.cam.y) / state.cam.k,
    };
}

export function hitTestNode(clientX, clientY, worldPos) {
    const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
    const pad = Math.min(18, 6 / Math.max(0.02, state.cam.k || 1));
    if (state.quadtree?.cellCount > 0 && state.soa) {
        const radii = state.soa.drawR?.length === state.soa.count ? state.soa.drawR : state.soa.radius;
        const idx = state.quadtree.hitTest(x, y, pad, state.soa.x, state.soa.y, radii, state.soa.hw, state.soa.hh);
        return idx >= 0 ? (state.nodes[idx] ?? null) : null;
    }
    let best = null,
        bestD2 = Infinity;
    for (let i = state.nodes.length - 1; i >= 0; i--) {
        const n = state.nodes[i],
            hw = (n.hw ?? n.radius ?? 6) + pad,
            hh = (n.hh ?? n.radius ?? 6) + pad;
        const dx = x - n.x,
            dy = y - n.y;
        if (Math.abs(dx) <= hw && Math.abs(dy) <= hh) {
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD2) {
                bestD2 = d2;
                best = n;
            }
        }
    }
    return best;
}

export function hitTestClusterHeader(clientX, clientY, worldPos) {
    const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
    const placed = state.placedPillContainers?.length > 0 ? state.placedPillContainers : state.clusterContainers;
    for (let i = placed.length - 1; i >= 0; i--) {
        const box = placed[i].headerBox;
        if (box && x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY) return placed[i];
    }
    return null;
}

export function hitTestClusterContainer(clientX, clientY, worldPos, minScreenDiam = 24) {
    const root = state.clusterTree;
    if (!root?.children?.length) return null;
    const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
    const k = state.cam.k || 1;
    let best = null,
        list = root.children;
    while (list?.length > 0) {
        let matched = null;
        for (let i = list.length - 1; i >= 0; i--) {
            const c = list[i];
            const sw = (c.w ?? c.r * 2) * k,
                sh = (c.h ?? c.r * 2) * k;
            if (Math.max(sw, sh) < minScreenDiam) continue;
            if (x >= c.minX && x <= c.maxX && y >= c.minY && y <= c.maxY) {
                matched = c;
                break;
            }
        }
        if (!matched) break;
        best = matched;
        list = matched.children;
    }
    return best;
}
