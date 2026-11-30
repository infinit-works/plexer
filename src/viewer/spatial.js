/**
 * Flat typed-array Viewport Quadtree (`O(log N)` frustum culling & hit-testing),
 * deterministic edge-aware nested circle packing over a path-compressed folder tree,
 * container circle hit-testing, and bounded node drag clamping.
 */
import {
  el,
  state,
  KIND_COLORS,
  dirGroupOf,
  colorForDir,
  getLruMap,
  setLruMap,
  MAX_LAYOUT_CACHE,
  ensureSoABuffers,
  syncSoAPositionsFromNodes,
  getCanvasRect,
} from "./state.js";

const QT_LEAF_CAP = 16;
const QT_MAX_DEPTH = 12;

function summarizeQuadtreeCell(order, start, end, radii, degrees) {
  let localMaxR = 0, bestDeg = -1, bestIdx = order[start];
  for (let k = start; k < end; k++) {
    const idx = order[k];
    if (radii[idx] > localMaxR) localMaxR = radii[idx];
    if (degrees[idx] > bestDeg) { bestDeg = degrees[idx]; bestIdx = idx; }
  }
  return { localMaxR, bestIdx };
}

function partitionViewportQuadtreeCell(cid, qt, xs, ys, qx, qy, qhw, qhh, depthArr, spRef) {
  const { cx, cy, halfW, halfH, child0, start, end, count, order, _scratch, _stack } = qt;
  const s = start[cid], e = end[cid], cnt = e - s;
  let c0 = 0, c1 = 0, c2 = 0, c3 = 0;
  for (let k = s; k < e; k++) {
    const q = (xs[order[k]] >= qx ? 1 : 0) | (ys[order[k]] >= qy ? 2 : 0);
    if (q === 0) c0++; else if (q === 1) c1++; else if (q === 2) c2++; else c3++;
  }
  if ((c0 === cnt || c1 === cnt || c2 === cnt || c3 === cnt) && qhw < 4) return 0;
  const p0 = s, p1 = p0 + c0, p2 = p1 + c1, p3 = p2 + c2;
  let o0 = p0, o1 = p1, o2 = p2, o3 = p3;
  for (let k = s; k < e; k++) {
    const idx = order[k];
    const q = (xs[idx] >= qx ? 1 : 0) | (ys[idx] >= qy ? 2 : 0);
    if (q === 0) _scratch[o0++] = idx; else if (q === 1) _scratch[o1++] = idx; else if (q === 2) _scratch[o2++] = idx; else _scratch[o3++] = idx;
  }
  for (let k = s; k < e; k++) order[k] = _scratch[k];
  const base = qt._nextCell;
  qt._nextCell += 4;
  child0[cid] = base;
  const dNext = depthArr[cid] + 1;
  const specs = [[-qhw, -qhh, p0, p1], [qhw, -qhh, p1, p2], [-qhw, qhh, p2, p3], [qhw, qhh, p3, e]];
  for (let q = 0; q < 4; q++) {
    const ch = base + q;
    cx[ch] = qx + specs[q][0]; cy[ch] = qy + specs[q][1]; halfW[ch] = qhw; halfH[ch] = qhh;
    start[ch] = specs[q][2]; end[ch] = specs[q][3]; count[ch] = specs[q][3] - specs[q][2];
    child0[ch] = -1; depthArr[ch] = dNext;
    if (end[ch] > start[ch]) _stack[spRef.sp++] = ch;
  }
  return 4;
}

export class Quadtree {
  constructor(nodeCount) {
    const maxCells = Math.max(64, Math.min(131072, nodeCount * 2 + 16));
    this.nodeCount = nodeCount;
    this.cellCount = 0;
    this.cx = new Float32Array(maxCells);
    this.cy = new Float32Array(maxCells);
    this.halfW = new Float32Array(maxCells);
    this.halfH = new Float32Array(maxCells);
    this.child0 = new Int32Array(maxCells);
    this.start = new Int32Array(maxCells);
    this.end = new Int32Array(maxCells);
    this.maxR = new Float32Array(maxCells);
    this.repIdx = new Int32Array(maxCells);
    this.count = new Int32Array(maxCells);
    this.order = new Int32Array(nodeCount);
    this._scratch = new Int32Array(nodeCount);
    this._stack = new Int32Array(256);
    this._qStack = new Int32Array(256);
  }

  build(xs, ys, radii, degrees, N) {
    this.nodeCount = N;
    if (N === 0) { this.cellCount = 0; return; }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < N; i++) {
      if (xs[i] < minX) minX = xs[i]; if (xs[i] > maxX) maxX = xs[i];
      if (ys[i] < minY) minY = ys[i]; if (ys[i] > maxY) maxY = ys[i];
      this.order[i] = i;
    }
    if (!Number.isFinite(minX)) { minX = -100; maxX = 100; minY = -100; maxY = 100; }
    const { cx, cy, halfW, halfH, child0, start, end, maxR, repIdx, count, order, _stack } = this;
    const maxCells = cx.length;
    cx[0] = (minX + maxX) * 0.5; cy[0] = (minY + maxY) * 0.5;
    halfW[0] = Math.max(50, (maxX - minX) * 0.5 + 16); halfH[0] = Math.max(50, (maxY - minY) * 0.5 + 16);
    child0[0] = -1; start[0] = 0; end[0] = N; count[0] = N;
    this._nextCell = 1;
    const spRef = { sp: 1 };
    _stack[0] = 0;
    const depthArr = new Uint8Array(maxCells);
    while (spRef.sp > 0) {
      const cid = _stack[--spRef.sp];
      const s = start[cid], e = end[cid], cnt = e - s;
      count[cid] = cnt;
      if (cnt <= 0) { maxR[cid] = 0; repIdx[cid] = -1; continue; }
      const sum = summarizeQuadtreeCell(order, s, e, radii, degrees);
      maxR[cid] = sum.localMaxR; repIdx[cid] = sum.bestIdx;
      const qhw = halfW[cid] * 0.5, qhh = halfH[cid] * 0.5;
      if (cnt > QT_LEAF_CAP && depthArr[cid] < QT_MAX_DEPTH && this._nextCell + 4 <= maxCells && qhw >= 1 && qhh >= 1) {
        partitionViewportQuadtreeCell(cid, this, xs, ys, cx[cid], cy[cid], qhw, qhh, depthArr, spRef);
      }
    }
    this.cellCount = this._nextCell;
  }

  /**
   * O(log N) viewport frustum query with zoom-adaptive sub-pixel cell aggregation.
   */
  queryViewport(minX, maxX, minY, maxY, k, xs, ys, radii, minCellPx, outNodeIndices, outMacroIndices) {
    outNodeIndices.length = 0; outMacroIndices.length = 0;
    if (this.cellCount === 0) return;
    const { cx, cy, halfW, halfH, child0, start, end, maxR, repIdx, count, order, _qStack } = this;
    let sp = 1;
    _qStack[0] = 0;
    while (sp > 0) {
      const cid = _qStack[--sp], pad = maxR[cid], cnt = count[cid];
      if (cnt <= 0 || cx[cid] + halfW[cid] + pad < minX || cx[cid] - halfW[cid] - pad > maxX || cy[cid] + halfH[cid] + pad < minY || cy[cid] - halfH[cid] - pad > maxY) continue;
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
        const idx = order[i], nr = radii[idx];
        if (xs[idx] + nr >= minX && xs[idx] - nr <= maxX && ys[idx] + nr >= minY && ys[idx] - nr <= maxY) outNodeIndices.push(idx);
      }
    }
  }

  /**
   * O(log N) nearest-node point hit-test against node circles in world coordinates.
   */
  hitTest(x, y, pad, xs, ys, radii) {
    if (this.cellCount === 0) return -1;
    const { cx, cy, halfW, halfH, child0, start, end, maxR, count, order, _qStack } = this;
    let sp = 1, bestIdx = -1, bestD2 = Infinity;
    _qStack[0] = 0;
    while (sp > 0) {
      const cid = _qStack[--sp], rPad = maxR[cid] + pad;
      if (x < cx[cid] - halfW[cid] - rPad || x > cx[cid] + halfW[cid] + rPad || y < cy[cid] - halfH[cid] - rPad || y > cy[cid] + halfH[cid] + rPad) continue;
      const ch0 = child0[cid];
      if (ch0 >= 0) {
        for (let q = 0; q < 4; q++) if (count[ch0 + q] > 0 && sp < _qStack.length) _qStack[sp++] = ch0 + q;
        continue;
      }
      for (let i = start[cid], e = end[cid]; i < e; i++) {
        const idx = order[i];
        const r = radii[idx] + pad, dx = x - xs[idx], dy = y - ys[idx];
        if (dx > r || dx < -r || dy > r || dy < -r) continue;
        const d2 = dx * dx + dy * dy;
        if (d2 <= r * r && (d2 < bestD2 - 1e-4 || (Math.abs(d2 - bestD2) <= 1e-4 && idx > bestIdx))) {
          bestD2 = d2;
          bestIdx = idx;
        }
      }
    }
    return bestIdx;
  }
}

export function buildSpatialQuadtree(nodes = state.nodes) {
  const list = Array.isArray(nodes) ? nodes : state.nodes;
  const soa = ensureSoABuffers();
  if (list.length > 0 && list === state.nodes) {
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (Number.isFinite(n.x)) soa.x[i] = n.x;
      if (Number.isFinite(n.y)) soa.y[i] = n.y;
    }
  }
  if (!state.quadtree || state.quadtree.order.length < soa.count) {
    state.quadtree = new Quadtree(soa.count);
  }
  state.quadtree.build(soa.x, soa.y, soa.radius, soa.degree, soa.count);
  return state.quadtree;
}

export function screenToWorld(clientX, clientY) {
  const rect = getCanvasRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return {
    x: (sx - state.cam.x) / state.cam.k,
    y: (sy - state.cam.y) / state.cam.k,
  };
}

export function hitTestNode(clientX, clientY, worldPos) {
  const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
  const k = Math.max(0.02, state.cam.k || 1);
  const pad = Math.min(18, 6 / k);

  if (state.quadtree && state.quadtree.cellCount > 0 && state.soa) {
    const radii = state.soa.drawR?.length === state.soa.count ? state.soa.drawR : state.soa.radius;
    const idx = state.quadtree.hitTest(x, y, pad, state.soa.x, state.soa.y, radii);
    return idx >= 0 ? state.nodes[idx] ?? null : null;
  }

  let best = null;
  let bestD2 = Infinity;
  for (let i = state.nodes.length - 1; i >= 0; i--) {
    const n = state.nodes[i];
    const r = (n.radius ?? 6) + pad;
    const dx = x - n.x, dy = y - n.y;
    if (dx > r || dx < -r || dy > r || dy < -r) continue;
    const d2 = dx * dx + dy * dy;
    if (d2 <= r * r && d2 < bestD2) {
      bestD2 = d2;
      best = n;
    }
  }
  return best;
}

export function hitTestClusterHeader(clientX, clientY, worldPos) {
  const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
  const placed = state.placedPillContainers?.length > 0 ? state.placedPillContainers : state.clusterContainers;
  for (let i = placed.length - 1; i >= 0; i--) {
    const c = placed[i];
    const box = c.headerBox;
    if (!box) continue;
    if (x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY) {
      return c;
    }
  }
  return null;
}

/**
 * Hierarchical O(depth) point hit-test against nested circular containers.
 * Returns the deepest visible container whose circle encloses `(x, y)`.
 */
export function hitTestClusterContainer(clientX, clientY, worldPos, minScreenDiam = 24) {
  const root = state.clusterTree;
  if (!root || !root.children?.length) return null;
  const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
  const k = state.cam.k || 1;

  let best = null;
  let list = root.children;
  while (list && list.length > 0) {
    let matched = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i];
      if (c.r * 2 * k < minScreenDiam) continue;
      const dx = x - c.cx;
      const dy = y - c.cy;
      if (dx * dx + dy * dy <= c.r * c.r) {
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

/**
 * Clamp a dragged node's world position strictly inside its immediate enclosing container circle.
 */
export function clampNodeToContainer(node, x, y) {
  if (!node || !Number.isFinite(node.containerCx) || !Number.isFinite(node.containerCy) || !Number.isFinite(node.containerR)) {
    return { x, y };
  }
  const cx = node.containerCx;
  const cy = node.containerCy;
  const maxDist = Math.max(0, node.containerR - (node.radius ?? 6) - 4);
  const dx = x - cx;
  const dy = y - cy;
  const d2 = dx * dx + dy * dy;
  if (d2 <= maxDist * maxDist) return { x, y };
  const d = Math.sqrt(d2) || 1;
  return {
    x: cx + (dx / d) * maxDist,
    y: cy + (dy / d) * maxDist,
  };
}

// ---------------------------------------------------------------------------
// Deterministic Edge-Aware Circle Packing
// ---------------------------------------------------------------------------

function orderItemsByEdgeAffinity(items, adjMap) {
  const M = items.length;
  if (M <= 2 || !adjMap || adjMap.size === 0) {
    items.sort(
      (a, b) =>
        (b.weight ?? 0) - (a.weight ?? 0) ||
        (b.r ?? 0) - (a.r ?? 0) ||
        String(a.sortKey ?? "").localeCompare(String(b.sortKey ?? ""))
    );
    return items;
  }

  const idxById = new Map();
  const totalCoupling = new Float64Array(M);
  for (let i = 0; i < M; i++) {
    const id = items[i].packId;
    if (id !== undefined) idxById.set(id, i);
  }
  for (let i = 0; i < M; i++) {
    const nbs = adjMap.get(items[i].packId);
    if (!nbs) continue;
    let sum = 0;
    for (const [nbId, w] of nbs) {
      if (idxById.has(nbId)) sum += w;
    }
    totalCoupling[i] = sum;
  }

  // Greedy max-affinity ordering for small/medium sibling sets (exact O(M^2) <= 128)
  if (M <= 128) {
    const used = new Uint8Array(M);
    const affinity = new Float64Array(M);
    const ordered = new Array(M);

    let seed = 0;
    for (let i = 1; i < M; i++) {
      const diffC = totalCoupling[i] - totalCoupling[seed];
      if (
        diffC > 1e-6 ||
        (Math.abs(diffC) <= 1e-6 &&
          ((items[i].weight ?? 0) > (items[seed].weight ?? 0) ||
            ((items[i].weight ?? 0) === (items[seed].weight ?? 0) && (items[i].r ?? 0) > (items[seed].r ?? 0))))
      ) {
        seed = i;
      }
    }

    for (let step = 0; step < M; step++) {
      let pick = seed;
      if (step > 0) {
        pick = -1;
        for (let i = 0; i < M; i++) {
          if (used[i]) continue;
          if (pick === -1) { pick = i; continue; }
          const diffA = affinity[i] - affinity[pick];
          if (diffA > 1e-6) {
            pick = i;
          } else if (Math.abs(diffA) <= 1e-6) {
            const diffW = (items[i].weight ?? 0) - (items[pick].weight ?? 0);
            if (diffW > 1e-6 || (Math.abs(diffW) <= 1e-6 && (items[i].r ?? 0) > (items[pick].r ?? 0))) {
              pick = i;
            }
          }
        }
      }
      used[pick] = 1;
      ordered[step] = items[pick];
      const nbs = adjMap.get(items[pick].packId);
      if (nbs) {
        for (const [nbId, w] of nbs) {
          const j = idxById.get(nbId);
          if (j !== undefined && !used[j]) affinity[j] += w;
        }
      }
    }
    for (let i = 0; i < M; i++) items[i] = ordered[i];
    return items;
  }

  // Fast O(M log M + E) degree-seeded BFS clustering for large sibling sets (M > 128)
  const rankIdx = new Array(M);
  for (let i = 0; i < M; i++) rankIdx[i] = i;
  rankIdx.sort(
    (a, b) =>
      totalCoupling[b] * 2 + (items[b].weight ?? 0) - (totalCoupling[a] * 2 + (items[a].weight ?? 0)) ||
      (items[b].r ?? 0) - (items[a].r ?? 0) ||
      String(items[a].sortKey ?? "").localeCompare(String(items[b].sortKey ?? ""))
  );
  const visited = new Uint8Array(M);
  const ordered = [];
  const queue = [];
  for (let r = 0; r < M; r++) {
    const start = rankIdx[r];
    if (visited[start]) continue;
    visited[start] = 1;
    queue.length = 0;
    queue.push(start);
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      ordered.push(items[cur]);
      const nbs = adjMap.get(items[cur].packId);
      if (!nbs) continue;
      for (const [nbId] of nbs) {
        const j = idxById.get(nbId);
        if (j !== undefined && !visited[j]) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
  }
  for (let i = 0; i < M; i++) items[i] = ordered[i];
  return items;
}

function findBestCirclePlacement(items, k, pad, overlapsAny, adjMap, placedIdxById) {
  const item = items[k];
  const r = item.r;
  let bestX = 0;
  let bestY = 0;
  let bestScore = Infinity;
  let found = false;

  // Compute edge-weighted preferred centroid among already-placed siblings
  let prefX = 0;
  let prefY = 0;
  let prefW = 0;
  if (adjMap && placedIdxById && item.packId !== undefined) {
    const nbs = adjMap.get(item.packId);
    if (nbs) {
      for (const [nbId, w] of nbs) {
        const j = placedIdxById.get(nbId);
        if (j !== undefined && j < k) {
          prefX += items[j].x * w;
          prefY += items[j].y * w;
          prefW += w;
        }
      }
    }
  }
  const hasPref = prefW > 0;
  if (hasPref) {
    prefX /= prefW;
    prefY /= prefW;
  }

  // Candidate reference indices: all placed for k <= 14, otherwise core hubs + recent frontier
  const candIndices = [];
  if (k <= 14) {
    for (let i = 0; i < k; i++) candIndices.push(i);
  } else {
    const coreEnd = 4;
    const frontierStart = Math.max(coreEnd, k - 10);
    for (let i = 0; i < coreEnd; i++) candIndices.push(i);
    for (let i = frontierStart; i < k; i++) candIndices.push(i);
  }

  const cLen = candIndices.length;
  const epsPad = pad + 0.05;
  for (let ai = 0; ai < cLen; ai++) {
    const a = items[candIndices[ai]];
    const ra = a.r + r + epsPad;
    for (let bi = ai + 1; bi < cLen; bi++) {
      const b = items[candIndices[bi]];
      const rb = b.r + r + epsPad;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d2 = dx * dx + dy * dy;
      const d = Math.sqrt(d2);
      if (d <= 0.001 || d > ra + rb || d < Math.abs(ra - rb)) continue;

      const u = (ra * ra - rb * rb + d2) / (2 * d);
      const h2 = Math.max(0, ra * ra - u * u);
      const h = Math.sqrt(h2);
      const mx = a.x + (u * dx) / d;
      const my = a.y + (u * dy) / d;
      const ox = (-dy * h) / d;
      const oy = (dx * h) / d;

      for (let sign = -1; sign <= 1; sign += 2) {
        const cx = mx + sign * ox;
        const cy = my + sign * oy;
        const originD2 = cx * cx + cy * cy;
        const score = hasPref
          ? 0.62 * ((cx - prefX) * (cx - prefX) + (cy - prefY) * (cy - prefY)) + 0.38 * originD2
          : originD2;
        if (score < bestScore && !overlapsAny(cx, cy, r, k)) {
          bestScore = score;
          bestX = cx;
          bestY = cy;
          found = true;
        }
      }
    }
  }

  if (!found) {
    const angle = hasPref ? Math.atan2(prefY, prefX) : k * 2.399963229728653;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    let stepR = items[0].r + r + epsPad;
    while (overlapsAny(ux * stepR, uy * stepR, r, k)) {
      stepR += Math.max(4, r * 0.45);
    }
    bestX = ux * stepR;
    bestY = uy * stepR;
  }

  item.x = bestX;
  item.y = bestY;
}

function centerPackedCircles(items) {
  const M = items.length;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < M; i++) {
    const it = items[i];
    if (it.x - it.r < minX) minX = it.x - it.r;
    if (it.x + it.r > maxX) maxX = it.x + it.r;
    if (it.y - it.r < minY) minY = it.y - it.r;
    if (it.y + it.r > maxY) maxY = it.y + it.r;
  }
  const shiftX = (minX + maxX) * 0.5;
  const shiftY = (minY + maxY) * 0.5;
  let maxExtent = 0;
  for (let i = 0; i < M; i++) {
    const it = items[i];
    it.x -= shiftX;
    it.y -= shiftY;
    const ext = Math.hypot(it.x, it.y) + it.r;
    if (ext > maxExtent) maxExtent = ext;
  }
  return { enclosingRadius: maxExtent };
}

function packCirclesGridSpiral(items, pad) {
  const M = items.length;
  let maxR = 16;
  for (let i = 0; i < M; i++) {
    if (items[i].r > maxR) maxR = items[i].r;
  }
  const cellSize = Math.max(32, maxR * 2 + pad);
  const grid = new Map();
  const insertItem = (idx) => {
    const it = items[idx];
    const gx = Math.floor(it.x / cellSize);
    const gy = Math.floor(it.y / cellSize);
    const key = ((gx & 0xffff) << 16) | (gy & 0xffff);
    let list = grid.get(key);
    if (!list) {
      list = [];
      grid.set(key, list);
    }
    list.push(idx);
  };
  const overlapsGrid = (cx, cy, r) => {
    const gx = Math.floor(cx / cellSize);
    const gy = Math.floor(cy / cellSize);
    const span = Math.ceil((r + maxR + pad) / cellSize);
    for (let dx = -span; dx <= span; dx++) {
      const nx = (gx + dx) & 0xffff;
      for (let dy = -span; dy <= span; dy++) {
        const list = grid.get((nx << 16) | ((gy + dy) & 0xffff));
        if (!list) continue;
        for (let b = 0; b < list.length; b++) {
          const other = items[list[b]];
          const minD = r + other.r + pad;
          const ddx = cx - other.x;
          const ddy = cy - other.y;
          if (ddx * ddx + ddy * ddy < minD * minD) return true;
        }
      }
    }
    return false;
  };

  items[0].x = 0;
  items[0].y = 0;
  insertItem(0);
  items[1].x = items[0].r + items[1].r + pad + 0.05;
  items[1].y = 0;
  insertItem(1);

  let ringR = items[0].r + pad;
  for (let k = 2; k < M; k++) {
    const item = items[k];
    const r = item.r;
    const angle = k * 2.399963229728653;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const step = Math.max(8, r * 0.65);
    let hi = Math.max(ringR * 0.55, items[0].r + r + pad + 0.05);
    let lo = 0;
    while (overlapsGrid(ux * hi, uy * hi, r)) {
      lo = hi;
      hi += step;
    }
    // Tight binary-search pull-in while preserving strict non-overlap
    if (lo > 0) {
      for (let iter = 0; iter < 5; iter++) {
        const mid = (lo + hi) * 0.5;
        if (overlapsGrid(ux * mid, uy * mid, r)) lo = mid;
        else hi = mid;
      }
    }
    item.x = ux * hi;
    item.y = uy * hi;
    if (hi > ringR) ringR = hi;
    insertItem(k);
  }
  return centerPackedCircles(items);
}

/**
 * Deterministic circle packing: exact edge-aware tangent placement for M <= 64
 * and binary-search-tightened spatial-hash golden-angle spiral for M > 64.
 */
export function packCircles(items, pad = 12, adjMap = null) {
  const M = items.length;
  if (M === 0) return { enclosingRadius: 0 };

  orderItemsByEdgeAffinity(items, adjMap);

  if (M === 1) {
    items[0].x = 0;
    items[0].y = 0;
    return { enclosingRadius: items[0].r };
  }

  if (M > 36) {
    return packCirclesGridSpiral(items, pad);
  }

  items[0].x = 0;
  items[0].y = 0;
  items[1].x = items[0].r + items[1].r + pad + 0.05;
  items[1].y = 0;

  const placedIdxById = adjMap ? new Map() : null;
  if (placedIdxById) {
    if (items[0].packId !== undefined) placedIdxById.set(items[0].packId, 0);
    if (items[1].packId !== undefined) placedIdxById.set(items[1].packId, 1);
  }

  const overlapsAny = (cx, cy, r, count) => {
    for (let i = count - 1; i >= 0; i--) {
      const other = items[i];
      const minD = r + other.r + pad;
      const dx = cx - other.x;
      const dy = cy - other.y;
      if (dx * dx + dy * dy < minD * minD) return true;
    }
    return false;
  };

  for (let k = 2; k < M; k++) {
    findBestCirclePlacement(items, k, pad, overlapsAny, adjMap, placedIdxById);
    if (placedIdxById && items[k].packId !== undefined) {
      placedIdxById.set(items[k].packId, k);
    }
  }

  return centerPackedCircles(items);
}

// ---------------------------------------------------------------------------
// Path-Compressed Folder Tree & Nested Circle Hierarchy
// ---------------------------------------------------------------------------

function normalizeRelPath(raw) {
  return String(raw || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function makeTreeDir(key, label, parent) {
  return {
    packId: 0,
    kind: "dir",
    key,
    label,
    parent,
    childrenDirs: new Map(),
    childrenFiles: new Map(),
    leafNodes: [],
    packedChildren: [],
    r: 0,
    x: 0,
    y: 0,
    worldX: 0,
    worldY: 0,
    weight: 0,
    depth: 0,
  };
}

function makeTreeFile(key, label, parent) {
  return {
    packId: 0,
    kind: "file",
    key,
    label,
    parent,
    childrenDirs: null,
    childrenFiles: null,
    leafNodes: [],
    packedChildren: [],
    r: 0,
    x: 0,
    y: 0,
    worldX: 0,
    worldY: 0,
    weight: 0,
    depth: 0,
  };
}

function compressDirTree(dir) {
  for (const childDir of dir.childrenDirs.values()) {
    compressDirTree(childDir);
  }
  if (dir.kind !== "dir" || !dir.parent) return;
  while (
    dir.leafNodes.length === 0 &&
    dir.childrenFiles.size === 0 &&
    dir.childrenDirs.size === 1
  ) {
    const onlyChild = dir.childrenDirs.values().next().value;
    dir.key = onlyChild.key;
    dir.label = `${dir.label}/${onlyChild.label}`;
    dir.childrenDirs = onlyChild.childrenDirs;
    dir.childrenFiles = onlyChild.childrenFiles;
    dir.leafNodes = onlyChild.leafNodes;
    for (const sub of dir.childrenDirs.values()) sub.parent = dir;
    for (const f of dir.childrenFiles.values()) f.parent = dir;
  }
}

export function buildHierarchyTree(nodes, activeTab = state.activeTab) {
  const root = makeTreeDir("", "", null);
  root.kind = "root";
  const isSymbols = activeTab === "symbols";
  const isContext = activeTab === "context";

  if (isContext) {
    for (const n of nodes) {
      const gKey = n.dirGroup ?? n.kind ?? "concept";
      let dir = root.childrenDirs.get(gKey);
      if (!dir) {
        dir = makeTreeDir(gKey, gKey, root);
        root.childrenDirs.set(gKey, dir);
      }
      dir.leafNodes.push(n);
    }
    return root;
  }

  for (const n of nodes) {
    const norm = normalizeRelPath(n.path ?? n.fileGroup ?? n.id);
    const parts = norm.split("/").filter(Boolean);
    const dirParts = parts.length > 1 ? parts.slice(0, -1) : ["(root)"];
    const fileName = parts.length > 0 ? parts[parts.length - 1] : n.label || n.id;

    let cur = root;
    let prefix = "";
    for (let i = 0; i < dirParts.length; i++) {
      const seg = dirParts[i];
      prefix = seg === "(root)" ? "(root)" : (prefix ? `${prefix}/${seg}` : seg);
      let next = cur.childrenDirs.get(seg);
      if (!next) {
        next = makeTreeDir(prefix, seg, cur);
        cur.childrenDirs.set(seg, next);
      }
      cur = next;
    }

    if (isSymbols) {
      const fileKey = norm || fileName;
      let fNode = cur.childrenFiles.get(fileKey);
      if (!fNode) {
        fNode = makeTreeFile(fileKey, fileName, cur);
        cur.childrenFiles.set(fileKey, fNode);
      }
      fNode.leafNodes.push(n);
    } else {
      cur.leafNodes.push(n);
    }
  }

  compressDirTree(root);
  return root;
}

function assignTreeIdsAndAncestors(root, nodeLeafParentMap) {
  let nextId = 1;
  const assign = (treeNode, depth) => {
    treeNode.packId = nextId++;
    treeNode.depth = depth;
    if (treeNode.childrenDirs) {
      for (const ch of treeNode.childrenDirs.values()) assign(ch, depth + 1);
    }
    if (treeNode.childrenFiles) {
      for (const f of treeNode.childrenFiles.values()) assign(f, depth + 1);
    }
    for (const leaf of treeNode.leafNodes) {
      leaf._packId = nextId++;
      nodeLeafParentMap.set(leaf.id, treeNode);
    }
  };
  assign(root, -1);
}

function buildSiblingEdgeCoupling(edges, nodeById, nodeLeafParentMap) {
  // Maps parentTreeNode.packId -> Map<childPackIdA, Map<childPackIdB, weight>>
  const couplingByParent = new Map();
  if (!edges || edges.length === 0) return couplingByParent;

  const addPair = (parentId, aId, bId, w) => {
    if (aId === bId) return;
    let adj = couplingByParent.get(parentId);
    if (!adj) {
      adj = new Map();
      couplingByParent.set(parentId, adj);
    }
    let mapA = adj.get(aId);
    if (!mapA) { mapA = new Map(); adj.set(aId, mapA); }
    mapA.set(bId, (mapA.get(bId) ?? 0) + w);

    let mapB = adj.get(bId);
    if (!mapB) { mapB = new Map(); adj.set(bId, mapB); }
    mapB.set(aId, (mapB.get(aId) ?? 0) + w);
  };

  const chainA = [];
  const chainB = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const s = e.sourceNode ?? nodeById?.get(e.source);
    const t = e.targetNode ?? nodeById?.get(e.target);
    if (!s || !t || s === t) continue;
    const pA = nodeLeafParentMap.get(s.id);
    const pB = nodeLeafParentMap.get(t.id);
    if (!pA || !pB) continue;
    const w = e.weight ?? 1;

    if (pA === pB) {
      addPair(pA.packId, s._packId, t._packId, w);
      continue;
    }

    // Build root->leaf chains of { treeNode, childPackId }
    chainA.length = 0;
    chainB.length = 0;
    let curA = pA;
    let childAId = s._packId;
    while (curA) {
      chainA.push({ node: curA, childId: childAId });
      childAId = curA.packId;
      curA = curA.parent;
    }
    let curB = pB;
    let childBId = t._packId;
    while (curB) {
      chainB.push({ node: curB, childId: childBId });
      childBId = curB.packId;
      curB = curB.parent;
    }

    let ia = chainA.length - 1;
    let ib = chainB.length - 1;
    let lcaEntryA = null;
    let lcaEntryB = null;
    while (ia >= 0 && ib >= 0 && chainA[ia].node === chainB[ib].node) {
      lcaEntryA = chainA[ia];
      lcaEntryB = chainB[ib];
      ia--;
      ib--;
    }
    if (lcaEntryA && lcaEntryB) {
      addPair(lcaEntryA.node.packId, lcaEntryA.childId, lcaEntryB.childId, w);
    }
  }
  return couplingByParent;
}

function packHierarchyNode(treeNode, isSymbols, leafPad, couplingByParent) {
  const items = [];
  let totalWeight = 0;

  if (treeNode.childrenDirs) {
    for (const subDir of treeNode.childrenDirs.values()) {
      packHierarchyNode(subDir, isSymbols, leafPad, couplingByParent);
      totalWeight += subDir.weight;
      items.push({
        packId: subDir.packId,
        sortKey: subDir.key,
        r: subDir.r,
        weight: subDir.weight,
        treeChild: subDir,
        leafNode: null,
        x: 0,
        y: 0,
      });
    }
  }

  if (treeNode.childrenFiles) {
    for (const fileNode of treeNode.childrenFiles.values()) {
      packHierarchyNode(fileNode, isSymbols, leafPad, couplingByParent);
      totalWeight += fileNode.weight;
      items.push({
        packId: fileNode.packId,
        sortKey: fileNode.key,
        r: fileNode.r,
        weight: fileNode.weight,
        treeChild: fileNode,
        leafNode: null,
        x: 0,
        y: 0,
      });
    }
  }

  for (let i = 0; i < treeNode.leafNodes.length; i++) {
    const n = treeNode.leafNodes[i];
    const deg = n.degree ?? 0;
    const w = deg * 2 + (n.radius ?? 6);
    totalWeight += w;
    items.push({
      packId: n._packId,
      sortKey: n.id,
      r: (n.radius ?? 6) + leafPad,
      weight: w,
      treeChild: null,
      leafNode: n,
      x: 0,
      y: 0,
    });
  }

  const isFile = treeNode.kind === "file";
  const isRoot = treeNode.kind === "root";
  const siblingPad = isFile ? 8 : isRoot ? 34 : isSymbols ? 18 : 16;
  const rimPad = isFile
    ? (items.length === 1 ? 8 : 12)
    : isRoot
      ? 24
      : (items.length === 1 ? 12 : 18);
  const minR = isFile ? 18 : 26;

  const adjMap = couplingByParent.get(treeNode.packId) ?? null;
  const packed = packCircles(items, siblingPad, adjMap);

  treeNode.packedChildren = items;
  treeNode.weight = totalWeight + items.length * 2;
  treeNode.r = Math.max(minR, packed.enclosingRadius + rimPad);
}

function finalizeNestedContainers(root, isSymbols) {
  const containers = [];
  const containerByKey = new Map();

  const buildContainer = (treeNode, offsetX, offsetY, parentContainer, topDirColor, topDirAnchor) => {
    const wx = offsetX + treeNode.x;
    const wy = offsetY + treeNode.y;
    treeNode.worldX = wx;
    treeNode.worldY = wy;

    let container = parentContainer;
    let curColor = topDirColor;
    let curTopAnchor = topDirAnchor;

    if (treeNode.kind !== "root") {
      if (treeNode.depth === 0) {
        curTopAnchor = { x: wx, y: wy, r: treeNode.r };
      }
      const isFile = treeNode.kind === "file";
      const isContext = state.activeTab === "context";
      const colorGroupKey =
        treeNode.key === "(root)"
          ? "(root)"
          : isFile
            ? dirGroupOf(treeNode.key)
            : dirGroupOf(`${treeNode.key}/_`);
      curColor = isContext
        ? (KIND_COLORS[treeNode.key] ?? colorForDir(treeNode.key))
        : colorForDir(colorGroupKey);
      const displayLabel = isFile || isContext
        ? treeNode.label
        : treeNode.key === "(root)"
          ? "(root)"
          : `${treeNode.label}/`;

      const uniqueKey = isFile && containerByKey.has(treeNode.key) ? `file:${treeNode.key}` : treeNode.key;
      container = {
        id: containers.length,
        key: uniqueKey,
        rawKey: treeNode.key,
        label: displayLabel,
        kind: treeNode.kind,
        depth: treeNode.depth,
        color: curColor || colorForDir(dirGroupOf(treeNode.key)),
        cx: wx,
        cy: wy,
        r: treeNode.r,
        minX: wx - treeNode.r,
        maxX: wx + treeNode.r,
        minY: wy - treeNode.r,
        maxY: wy + treeNode.r,
        labelX: wx,
        labelY: wy - treeNode.r,
        parent: parentContainer,
        children: [],
        members: [],
        memberIds: new Set(),
        memberCount: 0,
        headerBox: null,
        alpha: 1,
        focusMix: state.hullFocusByKey.get(uniqueKey) ?? 0,
      };
      containers.push(container);
      containerByKey.set(container.key, container);
      if (parentContainer) parentContainer.children.push(container);
    }

    for (let i = 0; i < treeNode.packedChildren.length; i++) {
      const it = treeNode.packedChildren[i];
      if (it.treeChild) {
        it.treeChild.x = it.x;
        it.treeChild.y = it.y;
        const childC = buildContainer(it.treeChild, wx, wy, container, curColor, curTopAnchor);
        if (container && childC) {
          for (let m = 0; m < childC.members.length; m++) {
            const mn = childC.members[m];
            container.members.push(mn);
            container.memberIds.add(mn.id);
          }
          container.memberCount = container.members.length;
        }
      } else if (it.leafNode) {
        const n = it.leafNode;
        n.x = wx + it.x;
        n.y = wy + it.y;
        n.containerKey = container ? container.key : null;
        n.containerCx = container ? container.cx : wx;
        n.containerCy = container ? container.cy : wy;
        n.containerR = container ? container.r : treeNode.r;

        const ancestors = [];
        let anc = container;
        while (anc) {
          ancestors.push(anc);
          anc = anc.parent;
        }
        n._containers = ancestors;

        if (container) {
          container.members.push(n);
          container.memberIds.add(n.id);
          container.memberCount = container.members.length;
        }
      }
    }

    return container;
  };

  const virtualRoot = {
    id: -1,
    key: "",
    label: "",
    kind: "root",
    depth: -1,
    cx: 0,
    cy: 0,
    r: root.r,
    children: [],
    members: [],
    memberIds: new Set(),
    memberCount: 0,
  };

  for (let i = 0; i < root.packedChildren.length; i++) {
    const it = root.packedChildren[i];
    if (it.treeChild) {
      it.treeChild.x = it.x;
      it.treeChild.y = it.y;
      const topC = buildContainer(it.treeChild, 0, 0, null, null, null);
      if (topC) virtualRoot.children.push(topC);
    } else if (it.leafNode) {
      const n = it.leafNode;
      n.x = it.x;
      n.y = it.y;
      n.containerKey = null;
      n.containerCx = 0;
      n.containerCy = 0;
      n.containerR = root.r;
      n._containers = [];
    }
  }

  // Keep top-level dir clusters consistent with color assignment in Modules view
  if (!isSymbols && state.activeTab === "modules") {
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      for (let m = 0; m < c.members.length; m++) {
        const mn = c.members[m];
        if (!mn.color) mn.color = c.color;
      }
    }
  }

  return { clusterTree: virtualRoot, clusterContainers: containers, clusterContainerByKey: containerByKey };
}

export function layoutGraph(nodes = state.nodes) {
  const N = nodes.length;
  if (N === 0) {
    state.clusterTree = null;
    state.clusterContainers = [];
    state.clusterContainerByKey = new Map();
    state.placedPillContainers = [];
    state.hullsDirty = false;
    state.glContainersVer++;
    state.glNodesPosVer++;
    state.glNodesVisVer++;
    state.glEdgesVer++;
    return;
  }

  const isSymbols = state.activeTab === "symbols";
  const leafPad = isSymbols ? (N > 300 ? 6 : 9) : (N > 150 ? 9 : 12);

  const treeRoot = buildHierarchyTree(nodes, state.activeTab);
  const nodeLeafParentMap = new Map();
  assignTreeIdsAndAncestors(treeRoot, nodeLeafParentMap);
  const couplingByParent = buildSiblingEdgeCoupling(state.edges, state.nodeById, nodeLeafParentMap);

  packHierarchyNode(treeRoot, isSymbols, leafPad, couplingByParent);

  const { clusterTree, clusterContainers, clusterContainerByKey } = finalizeNestedContainers(treeRoot, isSymbols);
  state.clusterTree = clusterTree;
  state.clusterContainers = clusterContainers;
  state.clusterContainerByKey = clusterContainerByKey;

  state.hullsDirty = false;
  state.glContainersVer++;
  syncSoAPositionsFromNodes();
  buildSpatialQuadtree(nodes);
}

/**
 * Deterministic nested circle packing keeps nodes accurately inside their containers
 * with zero post-pack physics drift. `stepPhysics` settles immediately and keeps the
 * spatial quadtree synchronized.
 */
export function stepPhysics() {
  const nodes = state.nodes;
  if (state.alpha <= 0.005 || nodes.length <= 1) {
    state.alpha = 0;
    return false;
  }
  state.alpha = 0;
  buildSpatialQuadtree(nodes);
  return false;
}

export function rebuildClusterHulls() {
  state.hullsDirty = false;
  if (state.activeTab !== "symbols" && state.activeTab !== "modules" && state.activeTab !== "context") {
    state.clusterContainers = [];
    state.glContainersVer++;
    return;
  }
  updateClusterHullsFast();
}

export function updateClusterHullsFast() {
  const containers = state.clusterContainers;
  const soa = state.soa;
  const alphas = soa?.renderAlpha;
  for (let i = 0; i < containers.length; i++) {
    const c = containers[i];
    const members = c.members;
    const mLen = members.length;
    if (mLen === 0) {
      c.alpha = 1;
      continue;
    }
    let alphaSum = 0;
    if (alphas) {
      for (let m = 0; m < mLen; m++) {
        const idx = members[m]._idx;
        alphaSum += idx !== undefined ? alphas[idx] : (members[m].renderAlpha ?? 1);
      }
    } else {
      for (let m = 0; m < mLen; m++) alphaSum += members[m].renderAlpha ?? 1;
    }
    c.alpha = alphaSum / mLen;
  }
  state.hullsDirty = false;
  state.glContainersVer++;
}

export function getLayoutCacheKey() {
  return `v2::${state.activeTab}::${state.scopeFilter || ""}::${state.legendFilter || ""}::${state.nodes.length}::${state.edges.length}`;
}

export function snapshotLayoutToCache() {
  const key = getLayoutCacheKey();
  const snap = new Map();
  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    snap.set(n.id, {
      x: n.targetX ?? n.x,
      y: n.targetY ?? n.y,
      containerKey: n.containerKey,
      containerCx: n.containerCx,
      containerCy: n.containerCy,
      containerR: n.containerR,
    });
  }
  setLruMap(
    state.layoutCache,
    key,
    {
      nodes: snap,
      clusterTree: state.clusterTree,
      clusterContainers: state.clusterContainers,
      clusterContainerByKey: state.clusterContainerByKey,
    },
    MAX_LAYOUT_CACHE
  );
}

export function runWarmLayout() {
  layoutGraph(state.nodes);
  state.alpha = 0;
  snapshotLayoutToCache();
}

export function restoreOrComputeLayout(forceRelayout) {
  const cacheKey = getLayoutCacheKey();
  const cached = !forceRelayout ? getLruMap(state.layoutCache, cacheKey) : null;
  let cacheValid = Boolean(cached && cached.nodes?.size === state.nodes.length && cached.clusterTree);
  if (cacheValid) {
    for (let i = 0; i < state.nodes.length; i++) {
      if (!cached.nodes.has(state.nodes[i].id)) {
        cacheValid = false;
        break;
      }
    }
  }
  if (cacheValid) {
    state.clusterTree = cached.clusterTree;
    state.clusterContainers = cached.clusterContainers;
    state.clusterContainerByKey = cached.clusterContainerByKey;

    // Refresh member node references on cached containers so new node objects stay linked
    for (let i = 0; i < state.clusterContainers.length; i++) {
      state.clusterContainers[i].members = [];
      state.clusterContainers[i].memberIds = new Set();
    }

    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      const saved = cached.nodes.get(n.id);
      if (saved) {
        n.x = saved.x;
        n.y = saved.y;
        n.containerKey = saved.containerKey;
        n.containerCx = saved.containerCx;
        n.containerCy = saved.containerCy;
        n.containerR = saved.containerR;

        const c = saved.containerKey ? state.clusterContainerByKey.get(saved.containerKey) : null;
        const ancestors = [];
        let anc = c;
        while (anc) {
          ancestors.push(anc);
          anc.members.push(n);
          anc.memberIds.add(n.id);
          anc.memberCount = anc.members.length;
          anc = anc.parent;
        }
        n._containers = ancestors;
      }
    }
    state.alpha = 0;
    state.hullsDirty = false;
    state.edgeCacheDirty = true;
    syncSoAPositionsFromNodes();
    state.glContainersVer++;
    buildSpatialQuadtree(state.nodes);
    return;
  }

  runWarmLayout();
}
