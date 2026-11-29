/**
 * Flat typed-array Viewport Quadtree (`O(log N)` frustum culling & hit-testing),
 * hierarchical circle-packing (`O(M)` spatial-hashed at scale), cluster hulls,
 * and physics driver delegating to `layout-worker.js`.
 */
import {
  el,
  state,
  dirGroupOf,
  colorForDir,
  getLruMap,
  setLruMap,
  MAX_LAYOUT_CACHE,
  ensureSoABuffers,
  syncSoAPositionsFromNodes,
  syncNodesPositionsFromSoA,
  requestDraw,
} from "./state.js";
import {
  stepBarnesHutForceAtlas2,
  loadWarmLayoutFromDb,
  saveWarmLayoutToDb,
} from "./layout-worker.js";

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
      if (minCellPx > 0 && cnt > 2 && halfW[cid] * 2 * k < minCellPx && child0[cid] >= 0) {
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
   * O(log N) point hit-test against node circles in world coordinates.
   */
  hitTest(x, y, pad, xs, ys, radii) {
    if (this.cellCount === 0) return -1;
    const { cx, cy, halfW, halfH, child0, start, end, maxR, count, order, _qStack } = this;
    let sp = 1, bestIdx = -1;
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
        if (idx <= bestIdx) continue;
        const r = radii[idx] + pad, dx = x - xs[idx], dy = y - ys[idx];
        if (dx <= r && dx >= -r && dy <= r && dy >= -r && dx * dx + dy * dy <= r * r) bestIdx = idx;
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

export function populateSpatialGrid() {
  buildSpatialQuadtree(state.nodes);
}

export function screenToWorld(clientX, clientY) {
  const rect = el.canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return {
    x: (sx - state.cam.x) / state.cam.k,
    y: (sy - state.cam.y) / state.cam.k,
  };
}

function pointHitsNode(n, x, y, pad) {
  const r = n.radius + pad;
  const dx = x - n.x;
  if (dx > r || dx < -r) return false;
  const dy = y - n.y;
  if (dy > r || dy < -r) return false;
  return dx * dx + dy * dy <= r * r;
}

export function hitTestNode(clientX, clientY, worldPos) {
  const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
  const pad = 4 / state.cam.k;

  if (state.quadtree && state.quadtree.cellCount > 0 && state.soa) {
    const idx = state.quadtree.hitTest(x, y, pad, state.soa.x, state.soa.y, state.soa.radius);
    return idx >= 0 ? state.nodes[idx] ?? null : null;
  }

  for (let i = state.nodes.length - 1; i >= 0; i--) {
    const n = state.nodes[i];
    if (pointHitsNode(n, x, y, pad)) return n;
  }
  return null;
}

export function hitTestClusterHeader(clientX, clientY, worldPos) {
  const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
  for (let i = state.clusterHulls.length - 1; i >= 0; i--) {
    const h = state.clusterHulls[i];
    const box = h.headerBox;
    if (!box) continue;
    if (x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY) {
      return h;
    }
  }
  return null;
}

function findBestCirclePlacement(items, k, pad, overlapsAny) {
  const item = items[k];
  const r = item.r;
  let bestX = 0;
  let bestY = 0;
  let bestScore = Infinity;
  let found = false;

  const startIdx = Math.max(0, k - 16);
  for (let i = startIdx; i < k; i++) {
    const a = items[i];
    const ra = a.r + r + pad;
    for (let j = i + 1; j < k; j++) {
      const b = items[j];
      const rb = b.r + r + pad;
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
        const score = cx * cx + cy * cy;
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
    const angle = k * 2.399963229728653;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    let stepR = items[0].r + r + pad;
    while (overlapsAny(ux * stepR, uy * stepR, r, k)) {
      stepR += Math.max(6, r * 0.55);
    }
    bestX = ux * stepR;
    bestY = uy * stepR;
  }

  item.x = bestX;
  item.y = bestY;
}

function centerPackedCircles(items, pad) {
  const M = items.length;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < M; i++) {
    const it = items[i];
    minX = Math.min(minX, it.x - it.r);
    maxX = Math.max(maxX, it.x + it.r);
    minY = Math.min(minY, it.y - it.r);
    maxY = Math.max(maxY, it.y + it.r);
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
  return { enclosingRadius: maxExtent + pad * 0.5 };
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
          const minD = r + other.r + pad - 0.1;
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
  items[1].x = items[0].r + items[1].r + pad;
  items[1].y = 0;
  insertItem(1);

  let ringR = items[0].r + pad;
  for (let k = 2; k < M; k++) {
    const item = items[k];
    const r = item.r;
    const angle = k * 2.399963229728653;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    let stepR = Math.max(ringR * 0.72, items[0].r + r + pad);
    while (overlapsGrid(ux * stepR, uy * stepR, r)) {
      stepR += Math.max(8, r * 0.65);
    }
    item.x = ux * stepR;
    item.y = uy * stepR;
    if (stepR > ringR) ringR = stepR;
    insertItem(k);
  }
  return centerPackedCircles(items, pad);
}

/**
 * Hierarchical circle packing: exact front-chain tangent placement for M <= 64
 * and O(M) spatial-hash spiral packing for large cluster counts.
 */
export function packCircles(items, pad = 12) {
  const M = items.length;
  if (M === 0) return { enclosingRadius: 0 };

  items.sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || (b.r ?? 0) - (a.r ?? 0));

  if (M === 1) {
    items[0].x = 0;
    items[0].y = 0;
    return { enclosingRadius: items[0].r + pad * 0.5 };
  }

  if (M > 64) {
    return packCirclesGridSpiral(items, pad);
  }

  items[0].x = 0;
  items[0].y = 0;
  items[1].x = items[0].r + items[1].r + pad;
  items[1].y = 0;

  const overlapsAny = (cx, cy, r, count) => {
    for (let i = count - 1; i >= 0; i--) {
      const other = items[i];
      const minD = r + other.r + pad - 0.1;
      const dx = cx - other.x;
      const dy = cy - other.y;
      if (dx * dx + dy * dy < minD * minD) return true;
    }
    return false;
  };

  for (let k = 2; k < M; k++) {
    findBestCirclePlacement(items, k, pad, overlapsAny);
  }

  return centerPackedCircles(items, pad);
}

function groupNodesByDirAndFile(nodes) {
  const dirMap = new Map();
  for (const n of nodes) {
    const d = n.dirGroup ?? n.sublabel ?? "default";
    let fileMap = dirMap.get(d);
    if (!fileMap) {
      fileMap = new Map();
      dirMap.set(d, fileMap);
    }
    const f = n.fileGroup ?? n.path ?? n.id;
    let list = fileMap.get(f);
    if (!list) {
      list = [];
      fileMap.set(f, list);
    }
    list.push(n);
  }
  return dirMap;
}

function applyPackedClusterLayout(dirClusters) {
  for (const dCluster of dirClusters) {
    for (const fCluster of dCluster.fileClusters) {
      const fCx = dCluster.x + fCluster.x;
      const fCy = dCluster.y + fCluster.y;
      for (const n of fCluster.members) {
        n.x = fCx + (n.homeOffsetX ?? 0);
        n.y = fCy + (n.homeOffsetY ?? 0);
        n.anchorX = fCx;
        n.anchorY = fCy;
        n.dirAnchorX = dCluster.x;
        n.dirAnchorY = dCluster.y;
        n.clusterRadius = fCluster.r;
        n.dirRadius = dCluster.r;
        n.vx = 0;
        n.vy = 0;
      }
    }
  }
}

export function layoutGraph(nodes) {
  const N = nodes.length;
  if (N === 0) return;

  const dirMap = groupNodesByDirAndFile(nodes);
  const isSymbols = state.activeTab === "symbols";
  const nodePad = N > 150 ? 10 : 14;
  const dirClusters = [];

  for (const [dKey, fileMap] of dirMap) {
    const fileClusters = [];
    let dirWeight = 0;

    for (const [fKey, members] of fileMap) {
      let fileDegree = 0;
      const symItems = members.map((n) => {
        const deg = n.degree ?? 0;
        fileDegree += deg;
        return {
          node: n,
          r: n.radius + (isSymbols ? nodePad : 12),
          weight: deg * 2 + n.radius,
          x: 0,
          y: 0,
        };
      });

      const packedSyms = packCircles(symItems, isSymbols ? 10 : 14);
      for (const item of symItems) {
        item.node.homeOffsetX = item.x;
        item.node.homeOffsetY = item.y;
      }

      const filePackR = Math.max(20, packedSyms.enclosingRadius + (isSymbols ? 14 : 8));
      const fWeight = fileDegree * 1.5 + members.length * 3;
      dirWeight += fWeight;
      fileClusters.push({
        key: fKey,
        members,
        r: filePackR,
        weight: fWeight,
        x: 0,
        y: 0,
      });
    }

    const packedFiles = packCircles(fileClusters, isSymbols ? 24 : 18);
    const dirPackR = Math.max(36, packedFiles.enclosingRadius + 22);
    dirClusters.push({
      key: dKey,
      fileClusters,
      r: dirPackR,
      weight: dirWeight,
      x: 0,
      y: 0,
    });
  }

  packCircles(dirClusters, isSymbols ? 48 : 36);
  applyPackedClusterLayout(dirClusters);

  state.hullsDirty = true;
  state.edgeCacheDirty = true;
  syncSoAPositionsFromNodes();
  rebuildPhysicsClusters();
  buildSpatialQuadtree(nodes);
}

function attachNodePhysicsCluster(n, idx, isSymbols, clusterByKey, clusters, soa) {
  const g = isSymbols ? (n.fileGroup ?? n.dirGroup) : (n.dirGroup ?? n.fileGroup);
  if (!g) {
    n._physCluster = null;
    if (soa) soa.clusterIdx[idx] = -1;
    return;
  }
  let c = clusterByKey.get(g);
  if (!c) {
    c = {
      idx: clusters.length,
      key: g,
      members: [],
      memberIndices: [],
      ax: n.anchorX ?? 0,
      ay: n.anchorY ?? 0,
      radius: isSymbols ? (n.clusterRadius ?? 32) : (n.dirRadius ?? 48),
      cx: 0,
      cy: 0,
      pushX: 0,
      pushY: 0,
    };
    clusterByKey.set(g, c);
    clusters.push(c);
  }
  c.members.push(n);
  c.memberIndices.push(idx);
  n._physCluster = c;
  if (soa) soa.clusterIdx[idx] = c.idx;
}

function attachNodeHullGroup(n, isSymbols, hullGroupMap) {
  const hullKey = isSymbols ? n.fileGroup : n.dirGroup;
  if (!hullKey || hullKey === "(root)" || hullKey === "root") return;
  let hg = hullGroupMap.get(hullKey);
  if (!hg) {
    const dir = isSymbols ? dirGroupOf(hullKey) : hullKey;
    hg = {
      key: hullKey,
      label: isSymbols ? hullKey.split("/").pop() : `${hullKey}/`,
      color: colorForDir(dir),
      members: [],
      memberIds: new Set(),
    };
    hullGroupMap.set(hullKey, hg);
  }
  hg.members.push(n);
  hg.memberIds.add(n.id);
}

export function rebuildPhysicsClusters() {
  const nodes = state.nodes;
  const soa = ensureSoABuffers();
  const isSymbols = state.activeTab === "symbols";
  const clusterByKey = new Map();
  const clusters = [];
  const hullGroupMap = new Map();
  for (let i = 0; i < nodes.length; i++) {
    attachNodePhysicsCluster(nodes[i], i, isSymbols, clusterByKey, clusters, soa);
    attachNodeHullGroup(nodes[i], isSymbols, hullGroupMap);
  }
  state.physicsClusters = clusters;
  state.hullGroups = [];
  for (const hg of hullGroupMap.values()) {
    if (hg.members.length >= 2) state.hullGroups.push(hg);
  }
}

const clusterGrid = new Map();
const clusterBucketPool = [];

function applyClusterPairSeparation(cA, cB, i, j, clusterGap, alpha) {
  let dx = cB.cx - cA.cx;
  let dy = cB.cy - cA.cy;
  const d2 = dx * dx + dy * dy;
  const minD = cA.radius + cB.radius + clusterGap;
  if (d2 >= minD * minD) return;
  let dist = Math.sqrt(d2);
  if (dist < 0.1) {
    dx = i % 2 === 0 ? 1 : -1;
    dy = j % 2 === 0 ? 1 : -1;
    dist = Math.SQRT2;
  }
  const push = ((minD - dist) / dist) * 0.36 * alpha;
  const px = dx * push;
  const py = dy * push;
  cA.pushX -= px;
  cA.pushY -= py;
  cB.pushX += px;
  cB.pushY += py;
}

function separateClustersInSpatialGrid(clusters, maxRadius, clusterGap, alpha) {
  const C = clusters.length;
  const cellSize = Math.max(80, maxRadius * 2 + clusterGap);
  for (const bucket of clusterGrid.values()) { bucket.length = 0; clusterBucketPool.push(bucket); }
  clusterGrid.clear();
  for (let i = 0; i < C; i++) {
    const gx = Math.floor(clusters[i].cx / cellSize), gy = Math.floor(clusters[i].cy / cellSize);
    const key = ((gx & 0xffff) << 16) | (gy & 0xffff);
    let bucket = clusterGrid.get(key);
    if (!bucket) clusterGrid.set(key, (bucket = clusterBucketPool.pop() ?? []));
    bucket.push(i);
  }
  for (let i = 0; i < C; i++) {
    const cA = clusters[i], gx = Math.floor(cA.cx / cellSize), gy = Math.floor(cA.cy / cellSize);
    for (let dxCell = -1; dxCell <= 1; dxCell++) {
      const nx = (gx + dxCell) & 0xffff;
      for (let dyCell = -1; dyCell <= 1; dyCell++) {
        const bucket = clusterGrid.get((nx << 16) | ((gy + dyCell) & 0xffff));
        if (!bucket) continue;
        for (const j of bucket) if (j > i) applyClusterPairSeparation(cA, clusters[j], i, j, clusterGap, alpha);
      }
    }
  }
}

function prepareClusterStats(clusters, xs, ys, isSymbols, alpha) {
  const C = clusters.length;
  const cCx = new Float32Array(C), cCy = new Float32Array(C), cAx = new Float32Array(C), cAy = new Float32Array(C), cPx = new Float32Array(C), cPy = new Float32Array(C);
  if (C === 0) return { cCx, cCy, cAx, cAy, cPx, cPy, C };
  let maxRadius = 0;
  for (let i = 0; i < C; i++) {
    const c = clusters[i], mIdx = c.memberIndices;
    let sx = 0, sy = 0;
    for (const ni of mIdx) { sx += xs[ni]; sy += ys[ni]; }
    c.cx = sx / mIdx.length; c.cy = sy / mIdx.length; c.pushX = 0; c.pushY = 0;
    cAx[i] = c.ax; cAy[i] = c.ay;
    if (c.radius > maxRadius) maxRadius = c.radius;
  }
  const clusterGap = isSymbols ? 26 : 34;
  if (C <= 32) {
    for (let i = 0; i < C; i++) for (let j = i + 1; j < C; j++) applyClusterPairSeparation(clusters[i], clusters[j], i, j, clusterGap, alpha);
  } else {
    separateClustersInSpatialGrid(clusters, maxRadius, clusterGap, alpha);
  }
  for (let i = 0; i < C; i++) {
    cCx[i] = clusters[i].cx; cCy[i] = clusters[i].cy; cPx[i] = clusters[i].pushX; cPy[i] = clusters[i].pushY;
  }
  return { cCx, cCy, cAx, cAy, cPx, cPy, C };
}

export function stepPhysics() {
  const nodes = state.nodes;
  const N = nodes.length;
  if (N <= 1 || state.alpha <= 0.005) {
    state.alpha = 0;
    return false;
  }

  const soa = ensureSoABuffers();
  const isSymbols = state.activeTab === "symbols";
  const dragIdx = state.draggingNode?._idx ?? -1;
  const { cCx, cCy, cAx, cAy, cPx, cPy, C } = prepareClusterStats(
    state.physicsClusters,
    soa.x,
    soa.y,
    isSymbols,
    state.alpha
  );

  const nextAlpha = stepBarnesHutForceAtlas2({
    xs: soa.x,
    ys: soa.y,
    vxs: soa.vx,
    vys: soa.vy,
    radii: soa.radius,
    anchorXs: soa.anchorX,
    anchorYs: soa.anchorY,
    homeOffXs: soa.homeOffsetX,
    homeOffYs: soa.homeOffsetY,
    degs: soa.degree,
    edgeSrc: soa.edgeSrcIdx,
    edgeTgt: soa.edgeTgtIdx,
    edgeFlags: soa.edgeFlags,
    clusterIdx: soa.clusterIdx,
    clusterCx: cCx,
    clusterCy: cCy,
    clusterAx: cAx,
    clusterAy: cAy,
    clusterPushX: cPx,
    clusterPushY: cPy,
    clusterCount: C,
    N: soa.count,
    E: soa.edgeCount,
    alpha: state.alpha,
    isSymbols,
    dragIdx,
  });

  syncNodesPositionsFromSoA();
  state.hullsDirty = true;
  state.alpha = nextAlpha;
  const stillMoving = state.alpha > 0.005;
  if (!stillMoving) {
    state.alpha = 0;
    buildSpatialQuadtree(nodes);
  }
  return stillMoving;
}

export function computeConvexHull(pts) {
  if (pts.length <= 2) return pts;
  const sorted = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i];
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

const OCTANT_DIRS = [
  [1, 0],
  [0.7071, 0.7071],
  [0, 1],
  [-0.7071, 0.7071],
  [-1, 0],
  [-0.7071, -0.7071],
  [0, -1],
  [0.7071, -0.7071],
];

export function rebuildClusterHulls() {
  state.hullsDirty = false;
  state.clusterHulls = [];
  if (state.activeTab !== "symbols" && state.activeTab !== "modules") return;

  const isSymbols = state.activeTab === "symbols";
  const pad = isSymbols ? 16 : 22;
  const hullGroups = state.hullGroups;

  for (let g = 0; g < hullGroups.length; g++) {
    const hg = hullGroups[g];
    const members = hg.members;
    const mLen = members.length;
    if (mLen < 2) continue;

    const samplePts = [];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let alphaSum = 0;
    let cxSum = 0;
    let cySum = 0;
    for (let i = 0; i < mLen; i++) {
      const m = members[i];
      alphaSum += m.renderAlpha ?? 1;
      cxSum += m.x;
      cySum += m.y;
      const r = m.radius + pad;
      minX = Math.min(minX, m.x - r);
      maxX = Math.max(maxX, m.x + r);
      minY = Math.min(minY, m.y - r);
      maxY = Math.max(maxY, m.y + r);
      for (let d = 0; d < OCTANT_DIRS.length; d++) {
        samplePts.push({
          x: m.x + OCTANT_DIRS[d][0] * r,
          y: m.y + OCTANT_DIRS[d][1] * r,
        });
      }
    }
    const hull = computeConvexHull(samplePts);
    if (hull.length < 3) continue;
    state.clusterHulls.push({
      key: hg.key,
      label: hg.label,
      color: hg.color,
      hull,
      members,
      memberIds: hg.memberIds,
      cx: cxSum / mLen,
      cy: cySum / mLen,
      minX,
      maxX,
      minY,
      maxY,
      labelX: (minX + maxX) * 0.5,
      labelY: minY + 4,
      headerBox: null,
      alpha: alphaSum / mLen,
      focusMix: state.hullFocusByKey.get(hg.key) ?? 0,
    });
  }
}

export function updateClusterHullsFast() {
  const hulls = state.clusterHulls;
  if (hulls.length === 0) {
    rebuildClusterHulls();
    return;
  }
  const pad = state.activeTab === "symbols" ? 16 : 22;
  for (let i = 0; i < hulls.length; i++) {
    const h = hulls[i];
    const members = h.members;
    const mLen = members.length;
    let cxSum = 0;
    let cySum = 0;
    let alphaSum = 0;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let m = 0; m < mLen; m++) {
      const node = members[m];
      cxSum += node.x;
      cySum += node.y;
      alphaSum += node.renderAlpha ?? 1;
      const r = node.radius + pad;
      if (node.x - r < minX) minX = node.x - r;
      if (node.x + r > maxX) maxX = node.x + r;
      if (node.y - r < minY) minY = node.y - r;
      if (node.y + r > maxY) maxY = node.y + r;
    }
    const newCx = cxSum / mLen;
    const newCy = cySum / mLen;
    const dx = newCx - h.cx;
    const dy = newCy - h.cy;
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
      const pts = h.hull;
      for (let p = 0; p < pts.length; p++) {
        pts[p].x += dx;
        pts[p].y += dy;
      }
      h.cx = newCx;
      h.cy = newCy;
    }
    h.minX = minX;
    h.maxX = maxX;
    h.minY = minY;
    h.maxY = maxY;
    h.labelX = (minX + maxX) * 0.5;
    h.labelY = minY + 4;
    h.alpha = alphaSum / mLen;
  }
}

export function getLayoutCacheKey() {
  return `${state.activeTab}::${state.scopeFilter || ""}::${state.legendFilter || ""}::${state.nodes.length}::${state.edges.length}`;
}

export function snapshotLayoutToCache() {
  const key = getLayoutCacheKey();
  const snap = new Map();
  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    snap.set(n.id, {
      x: n.targetX ?? n.x,
      y: n.targetY ?? n.y,
      anchorX: n.anchorX,
      anchorY: n.anchorY,
      dirAnchorX: n.dirAnchorX,
      dirAnchorY: n.dirAnchorY,
      homeOffsetX: n.homeOffsetX,
      homeOffsetY: n.homeOffsetY,
      clusterRadius: n.clusterRadius,
      dirRadius: n.dirRadius,
    });
  }
  setLruMap(state.layoutCache, key, snap, MAX_LAYOUT_CACHE);
  if (state.soa && state.soa.count > 0) {
    void saveWarmLayoutToDb(key, state.soa.x, state.soa.y);
  }
}

export function runWarmLayout(workerClient = null) {
  layoutGraph(state.nodes);
  const warmSteps = state.activeTab === "symbols" ? (state.nodes.length > 180 ? 6 : 12) : 22;
  state.alpha = 1.0;
  for (let i = 0; i < Math.min(4, warmSteps); i++) stepPhysics();
  state.alpha = 0;
  snapshotLayoutToCache();

  if (workerClient && state.nodes.length > 120 && state.soa) {
    const cacheKey = getLayoutCacheKey();
    workerClient.runSteps(state.soa, warmSteps, state.activeTab === "symbols", (xs, ys) => {
      if (getLayoutCacheKey() !== cacheKey || !state.soa || state.soa.count !== xs.length) return;
      state.soa.x.set(xs);
      state.soa.y.set(ys);
      syncNodesPositionsFromSoA();
      state.hullsDirty = true;
      state.edgeCacheDirty = true;
      state.bundledEdges = [];
      buildSpatialQuadtree(state.nodes);
      snapshotLayoutToCache();
      requestDraw(false);
    });
  }
}

export function restoreOrComputeLayout(forceRelayout, workerClient = null) {
  const cacheKey = getLayoutCacheKey();
  const cachedLayout = !forceRelayout ? getLruMap(state.layoutCache, cacheKey) : null;
  if (cachedLayout && cachedLayout.size === state.nodes.length) {
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      const saved = cachedLayout.get(n.id);
      if (saved) {
        n.x = saved.x;
        n.y = saved.y;
        n.anchorX = saved.anchorX;
        n.anchorY = saved.anchorY;
        n.dirAnchorX = saved.dirAnchorX;
        n.dirAnchorY = saved.dirAnchorY;
        n.homeOffsetX = saved.homeOffsetX;
        n.homeOffsetY = saved.homeOffsetY;
        n.clusterRadius = saved.clusterRadius;
        n.dirRadius = saved.dirRadius;
        n.vx = 0;
        n.vy = 0;
      }
    }
    state.alpha = 0;
    syncSoAPositionsFromNodes();
    rebuildPhysicsClusters();
    buildSpatialQuadtree(state.nodes);
    return;
  }

  runWarmLayout(workerClient);

  if (!forceRelayout && typeof indexedDB !== "undefined") {
    void loadWarmLayoutFromDb(cacheKey, state.nodes.length).then((dbSnap) => {
      if (!dbSnap || getLayoutCacheKey() !== cacheKey || !state.soa || state.soa.count !== dbSnap.xs.length) return;
      state.soa.x.set(dbSnap.xs);
      state.soa.y.set(dbSnap.ys);
      syncNodesPositionsFromSoA();
      state.hullsDirty = true;
      state.edgeCacheDirty = true;
      state.bundledEdges = [];
      buildSpatialQuadtree(state.nodes);
      requestDraw(false);
    });
  }
}
