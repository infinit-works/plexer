/**
 * Flat typed-array Viewport Quadtree, dependency-flow nested compound architecture packing,
 * and rectangular container hit-testing.
 */
import {
  state, VIEWER_TABS, KIND_COLORS, dirGroupOf, colorForDir,
  getLruMap, setLruMap, MAX_LAYOUT_CACHE, ensureSoABuffers, syncSoAPositionsFromNodes, getCanvasRect,
} from "./state.js";
import { measureTextWidthFast } from "./text-layout.js";

const QT_LEAF_CAP = 16;
const QT_MAX_DEPTH = 12;

export class Quadtree {
  constructor(nodeCount) {
    const maxCells = Math.max(64, Math.min(131072, nodeCount * 2 + 16));
    this.nodeCount = nodeCount;
    this.cellCount = 0;
    this.cx = new Float32Array(maxCells); this.cy = new Float32Array(maxCells);
    this.halfW = new Float32Array(maxCells); this.halfH = new Float32Array(maxCells);
    this.maxR = new Float32Array(maxCells);
    this.child0 = new Int32Array(maxCells); this.start = new Int32Array(maxCells);
    this.end = new Int32Array(maxCells); this.repIdx = new Int32Array(maxCells);
    this.count = new Int32Array(maxCells);
    this.order = new Int32Array(nodeCount); this._scratch = new Int32Array(nodeCount);
    this._stack = new Int32Array(256); this._qStack = new Int32Array(256);
  }

  _partition(cid, xs, ys, depthArr, spRef) {
    const { cx, cy, halfW, halfH, child0, start, end, count, order, _scratch, _stack } = this;
    const s = start[cid], e = end[cid], cnt = e - s, qx = cx[cid], qy = cy[cid], qhw = halfW[cid] * 0.5, qhh = halfH[cid] * 0.5;
    const counts = [0, 0, 0, 0];
    for (let k = s; k < e; k++) counts[(xs[order[k]] >= qx ? 1 : 0) | (ys[order[k]] >= qy ? 2 : 0)]++;
    if (qhw < 4 && counts.includes(cnt)) return;
    const pos = [s, s + counts[0], s + counts[0] + counts[1], s + counts[0] + counts[1] + counts[2]], cur = pos.slice();
    for (let k = s; k < e; k++) { const idx = order[k]; _scratch[cur[(xs[idx] >= qx ? 1 : 0) | (ys[idx] >= qy ? 2 : 0)]++] = idx; }
    for (let k = s; k < e; k++) order[k] = _scratch[k];
    const base = this._nextCell; this._nextCell += 4; child0[cid] = base;
    const dNext = depthArr[cid] + 1, ends = [pos[1], pos[2], pos[3], e];
    for (let q = 0; q < 4; q++) {
      const ch = base + q;
      cx[ch] = qx + (q & 1 ? qhw : -qhw); cy[ch] = qy + (q & 2 ? qhh : -qhh);
      halfW[ch] = qhw; halfH[ch] = qhh; start[ch] = pos[q]; end[ch] = ends[q]; count[ch] = ends[q] - pos[q];
      child0[ch] = -1; depthArr[ch] = dNext;
      if (ends[q] > pos[q]) _stack[spRef.sp++] = ch;
    }
  }

  _initRoot(xs, ys, N) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < N; i++) {
      if (xs[i] < minX) minX = xs[i]; if (xs[i] > maxX) maxX = xs[i];
      if (ys[i] < minY) minY = ys[i]; if (ys[i] > maxY) maxY = ys[i];
      this.order[i] = i;
    }
    if (!Number.isFinite(minX)) { minX = -100; maxX = 100; minY = -100; maxY = 100; }
    this.cx[0] = (minX + maxX) * 0.5; this.cy[0] = (minY + maxY) * 0.5;
    this.halfW[0] = Math.max(50, (maxX - minX) * 0.5 + 16); this.halfH[0] = Math.max(50, (maxY - minY) * 0.5 + 16);
    this.child0[0] = -1; this.start[0] = 0; this.end[0] = N; this.count[0] = N;
  }

  build(xs, ys, radii, degrees, N) {
    this.nodeCount = N;
    if (N === 0) { this.cellCount = 0; return; }
    this._initRoot(xs, ys, N);
    const { halfW, halfH, start, end, maxR, repIdx, count, order, _stack } = this;
    const maxCells = halfW.length, depthArr = new Uint8Array(maxCells), spRef = { sp: 1 };
    this._nextCell = 1; _stack[0] = 0;
    while (spRef.sp > 0) {
      const cid = _stack[--spRef.sp], s = start[cid], e = end[cid], cnt = e - s;
      count[cid] = cnt;
      if (cnt <= 0) { maxR[cid] = 0; repIdx[cid] = -1; continue; }
      let localMaxR = 0, bestDeg = -1, bestIdx = order[s];
      for (let k = s; k < e; k++) {
        const idx = order[k];
        if (radii[idx] > localMaxR) localMaxR = radii[idx];
        if (degrees[idx] > bestDeg) { bestDeg = degrees[idx]; bestIdx = idx; }
      }
      maxR[cid] = localMaxR; repIdx[cid] = bestIdx;
      if (cnt > QT_LEAF_CAP && depthArr[cid] < QT_MAX_DEPTH && this._nextCell + 4 <= maxCells && halfW[cid] >= 2 && halfH[cid] >= 2) {
        this._partition(cid, xs, ys, depthArr, spRef);
      }
    }
    this.cellCount = this._nextCell;
  }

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

  _hitLeaf(cid, x, y, pad, xs, ys, radii, halfWs, halfHs, best) {
    const useRect = Boolean(halfWs && halfHs);
    for (let i = this.start[cid], e = this.end[cid]; i < e; i++) {
      const idx = this.order[i], dx = x - xs[idx], dy = y - ys[idx], d2 = dx * dx + dy * dy;
      const r = radii[idx] + pad;
      if (useRect ? (Math.abs(dx) > halfWs[idx] + pad || Math.abs(dy) > halfHs[idx] + pad) : (d2 > r * r)) continue;
      if (d2 < best.d2 - 1e-4 || (Math.abs(d2 - best.d2) <= 1e-4 && idx > best.idx)) { best.d2 = d2; best.idx = idx; }
    }
  }

  hitTest(x, y, pad, xs, ys, radii, halfWs = null, halfHs = null) {
    if (this.cellCount === 0) return -1;
    const { cx, cy, halfW, halfH, child0, maxR, count, _qStack } = this;
    const best = { idx: -1, d2: Infinity };
    let sp = 1;
    _qStack[0] = 0;
    while (sp > 0) {
      const cid = _qStack[--sp], rPad = maxR[cid] + pad;
      if (Math.abs(x - cx[cid]) > halfW[cid] + rPad || Math.abs(y - cy[cid]) > halfH[cid] + rPad) continue;
      const ch0 = child0[cid];
      if (ch0 >= 0) { for (let q = 0; q < 4; q++) if (count[ch0 + q] > 0 && sp < _qStack.length) _qStack[sp++] = ch0 + q; continue; }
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
  return { x: (clientX - rect.left - state.cam.x) / state.cam.k, y: (clientY - rect.top - state.cam.y) / state.cam.k };
}

export function hitTestNode(clientX, clientY, worldPos) {
  const { x, y } = worldPos ?? screenToWorld(clientX, clientY);
  const pad = Math.min(18, 6 / Math.max(0.02, state.cam.k || 1));
  if (state.quadtree?.cellCount > 0 && state.soa) {
    const radii = state.soa.drawR?.length === state.soa.count ? state.soa.drawR : state.soa.radius;
    const idx = state.quadtree.hitTest(x, y, pad, state.soa.x, state.soa.y, radii, state.soa.hw, state.soa.hh);
    return idx >= 0 ? state.nodes[idx] ?? null : null;
  }
  let best = null, bestD2 = Infinity;
  for (let i = state.nodes.length - 1; i >= 0; i--) {
    const n = state.nodes[i], hw = (n.hw ?? n.radius ?? 6) + pad, hh = (n.hh ?? n.radius ?? 6) + pad;
    const dx = x - n.x, dy = y - n.y;
    if (Math.abs(dx) <= hw && Math.abs(dy) <= hh) {
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) { bestD2 = d2; best = n; }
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
  let best = null, list = root.children;
  while (list?.length > 0) {
    let matched = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i];
      const sw = (c.w ?? c.r * 2) * k, sh = (c.h ?? c.r * 2) * k;
      if (Math.max(sw, sh) < minScreenDiam) continue;
      if (x >= c.minX && x <= c.maxX && y >= c.minY && y <= c.maxY) { matched = c; break; }
    }
    if (!matched) break;
    best = matched;
    list = matched.children;
  }
  return best;
}

// ── Deterministic Dependency-Flow Compound Architecture Packing ────────────

function isStrongerPackItem(items, a, b) {
  const diffW = (items[a].weight ?? 0) - (items[b].weight ?? 0);
  return diffW > 1e-6 || (Math.abs(diffW) <= 1e-6 && (items[a].r ?? 0) > (items[b].r ?? 0));
}

function pickGreedyAffinityIndex(items, used, metric) {
  let pick = -1;
  for (let i = 0; i < items.length; i++) {
    if (used?.[i]) continue;
    if (pick === -1) { pick = i; continue; }
    const diff = metric[i] - metric[pick];
    if (diff > 1e-6 || (Math.abs(diff) <= 1e-6 && isStrongerPackItem(items, i, pick))) pick = i;
  }
  return pick;
}

function orderItemsGreedyAffinity(items, adjMap, idxById, totalCoupling) {
  const M = items.length, used = new Uint8Array(M), affinity = new Float64Array(M), ordered = new Array(M);
  const seed = pickGreedyAffinityIndex(items, null, totalCoupling);
  for (let step = 0; step < M; step++) {
    const pick = step === 0 ? seed : pickGreedyAffinityIndex(items, used, affinity);
    used[pick] = 1;
    ordered[step] = items[pick];
    const nbs = adjMap.get(items[pick].packId);
    if (!nbs) continue;
    for (const [nbId, w] of nbs) {
      const j = idxById.get(nbId);
      if (j !== undefined && !used[j]) affinity[j] += w;
    }
  }
  for (let i = 0; i < M; i++) items[i] = ordered[i];
  return items;
}

function orderItemsBfsAffinity(items, adjMap, idxById, totalCoupling) {
  const M = items.length, rankIdx = Array.from({ length: M }, (_, i) => i);
  rankIdx.sort((a, b) =>
    totalCoupling[b] * 2 + (items[b].weight ?? 0) - (totalCoupling[a] * 2 + (items[a].weight ?? 0)) ||
    (items[b].r ?? 0) - (items[a].r ?? 0) ||
    String(items[a].sortKey ?? "").localeCompare(String(items[b].sortKey ?? "")));
  const visited = new Uint8Array(M), ordered = [], queue = [];
  for (let r = 0; r < M; r++) {
    const start = rankIdx[r];
    if (visited[start]) continue;
    visited[start] = 1; queue.length = 0; queue.push(start);
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      ordered.push(items[cur]);
      for (const [nbId] of adjMap.get(items[cur].packId) ?? []) {
        const j = idxById.get(nbId);
        if (j !== undefined && !visited[j]) { visited[j] = 1; queue.push(j); }
      }
    }
  }
  for (let i = 0; i < M; i++) items[i] = ordered[i];
  return items;
}

function orderItemsByEdgeAffinity(items, adjMap) {
  const M = items.length;
  if (M <= 2 || !adjMap?.size) {
    items.sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || (b.r ?? 0) - (a.r ?? 0) || String(a.sortKey ?? "").localeCompare(String(b.sortKey ?? "")));
    return items;
  }
  const idxById = new Map(), totalCoupling = new Float64Array(M);
  for (let i = 0; i < M; i++) if (items[i].packId !== undefined) idxById.set(items[i].packId, i);
  for (let i = 0; i < M; i++) {
    let sum = 0;
    for (const [nbId, w] of adjMap.get(items[i].packId) ?? []) if (idxById.has(nbId)) sum += w;
    totalCoupling[i] = sum;
  }
  return M <= 128 ? orderItemsGreedyAffinity(items, adjMap, idxById, totalCoupling) : orderItemsBfsAffinity(items, adjMap, idxById, totalCoupling);
}

const PERIPHERAL_DIR_NAMES = new Set([
  "test", "tests", "__tests__", "bench", "benchmarks", "fixtures", "fixture",
  "docs", "doc", ".github", "archive", "examples", "example", "scripts",
  "skills", "rules", "agents", "(missing)",
]);
const FLOW_COLUMN_ROOTS = new Set(["src", "packages", "apps", "libs", "services", "crates", "modules", "plugins", "sidecars"]);

function isPeripheralKey(key) {
  if (!key) return false;
  const parts = String(key).toLowerCase().split("/").filter(Boolean);
  return parts.length > 0 && (PERIPHERAL_DIR_NAMES.has(parts[0]) || parts.some((p) => p === "fixtures" || p === "__tests__" || p === "benchmarks"));
}

function computeNodeCardSize(n, isSymbols, isPeripheral) {
  const deg = n.degree ?? 0, syms = n.symCount ?? 0;
  const textW = !isPeripheral && n.label ? measureTextWidthFast(n.label, isSymbols ? 8.6 : 9.4, 600) : 0;
  let w, h;
  if (isSymbols) {
    w = isPeripheral ? 48 : Math.round(Math.min(132, Math.max(68, 58 + Math.sqrt(deg) * 5.8, textW * 0.78 + 18)));
    h = isPeripheral ? 19 : 28;
  } else {
    w = isPeripheral ? 62 : Math.round(Math.min(152, Math.max(88, 76 + Math.sqrt(syms) * 7.2 + Math.sqrt(deg) * 4.2, textW + 22)));
    h = isPeripheral ? 23 : Math.round(Math.min(44, Math.max(34, 31 + Math.sqrt(deg) * 1.8)));
  }
  n.w = w; n.h = h; n.hw = w * 0.5; n.hh = h * 0.5; n.radius = Math.max(n.hw, n.hh);
  n.isPeripheral = isPeripheral;
  return { w, h };
}

function packRectShelf(items, gap, targetAspect = 1.48) {
  const M = items.length;
  if (M === 0) return { w: 0, h: 0 };
  if (M === 1) { items[0].x = 0; items[0].y = 0; return { w: items[0].w, h: items[0].h }; }
  let totalArea = 0, maxW = 0;
  for (let i = 0; i < M; i++) {
    totalArea += (items[i].w + gap) * (items[i].h + gap);
    if (items[i].w > maxW) maxW = items[i].w;
  }
  const targetW = Math.max(maxW, Math.sqrt(totalArea * targetAspect));
  const rows = [];
  let row = [], rowW = 0, rowH = 0;
  for (let i = 0; i < M; i++) {
    const it = items[i], nextW = row.length ? rowW + gap + it.w : it.w;
    if (row.length > 0 && nextW > targetW) {
      rows.push({ items: row, w: rowW, h: rowH });
      row = [it]; rowW = it.w; rowH = it.h;
    } else {
      row.push(it); rowW = nextW; if (it.h > rowH) rowH = it.h;
    }
  }
  if (row.length > 0) rows.push({ items: row, w: rowW, h: rowH });

  let totalW = 0, totalH = 0;
  for (let r = 0; r < rows.length; r++) {
    if (rows[r].w > totalW) totalW = rows[r].w;
    totalH += rows[r].h + (r > 0 ? gap : 0);
  }
  let curY = -totalH * 0.5;
  for (let r = 0; r < rows.length; r++) {
    const rw = rows[r];
    let curX = -totalW * 0.5;
    for (let j = 0; j < rw.items.length; j++) {
      const it = rw.items[j];
      it.x = curX + it.w * 0.5;
      it.y = curY + rw.h * 0.5;
      curX += it.w + gap;
    }
    curY += rw.h + gap;
  }
  return { w: totalW, h: totalH };
}

function packDependencyColumns(items, flowByPackId, colGap, tierGap) {
  const M = items.length;
  const scored = items.map((it) => {
    const f = flowByPackId?.get(it.packId);
    const outW = f?.outW ?? 0, inW = f?.inW ?? 0;
    return { it, score: (outW - inW) / (outW + inW + 1), total: outW + inW };
  });
  scored.sort((a, b) => (b.score - a.score) || (b.total - a.total) || ((b.it.weight ?? 0) - (a.it.weight ?? 0)) || String(a.it.sortKey ?? "").localeCompare(String(b.it.sortKey ?? "")));

  const numCols = M <= 3 ? M : M <= 6 ? 3 : 4;
  let totalH = 0;
  for (const s of scored) totalH += s.it.h + colGap;
  const targetColH = totalH / numCols;
  const cols = Array.from({ length: numCols }, () => ({ items: [], w: 0, h: 0 }));
  let cIdx = 0;
  for (let i = 0; i < M; i++) {
    const remItems = M - i, remEmptyCols = numCols - 1 - cIdx;
    const col = cols[cIdx];
    if (remEmptyCols > 0 && col.items.length > 0 && (remItems <= remEmptyCols || col.h + scored[i].it.h * 0.5 > targetColH)) {
      cIdx++;
    }
    const target = cols[cIdx], it = scored[i].it;
    target.items.push(it);
    if (it.w > target.w) target.w = it.w;
    target.h += it.h + (target.items.length > 1 ? colGap : 0);
  }
  const activeCols = cols.filter((c) => c.items.length > 0);
  let totalW = 0, maxH = 0;
  for (let i = 0; i < activeCols.length; i++) {
    totalW += activeCols[i].w + (i > 0 ? tierGap : 0);
    if (activeCols[i].h > maxH) maxH = activeCols[i].h;
  }
  let curX = -totalW * 0.5;
  for (let i = 0; i < activeCols.length; i++) {
    const col = activeCols[i];
    let curY = -col.h * 0.5;
    for (let j = 0; j < col.items.length; j++) {
      const it = col.items[j];
      it.x = curX + col.w * 0.5;
      it.y = curY + it.h * 0.5;
      curY += it.h + colGap;
    }
    curX += col.w + tierGap;
  }
  for (let i = 0; i < M; i++) items[i] = scored[i].it;
  return { w: totalW, h: maxH };
}

function packArchitecturalChildren(items, gap, adjMap, flowByPackId, useFlowColumns, splitPeripheral) {
  if (items.length === 0) return { w: 0, h: 0 };
  const core = splitPeripheral ? items.filter((it) => !it.isPeripheral) : items;
  const periph = splitPeripheral ? items.filter((it) => it.isPeripheral) : [];
  if (core.length === 0 || periph.length === 0) {
    if (useFlowColumns && items.length >= 3 && flowByPackId?.size > 0) return packDependencyColumns(items, flowByPackId, gap, Math.round(gap * 1.55));
    orderItemsByEdgeAffinity(items, adjMap);
    return packRectShelf(items, gap, 1.48);
  }
  const coreBox = useFlowColumns && core.length >= 3 && flowByPackId?.size > 0
    ? packDependencyColumns(core, flowByPackId, gap, Math.round(gap * 1.55))
    : (orderItemsByEdgeAffinity(core, adjMap), packRectShelf(core, gap, 1.55));
  orderItemsByEdgeAffinity(periph, adjMap);
  const periphBox = packRectShelf(periph, Math.max(12, Math.round(gap * 0.72)), 3.2);
  const bandGap = Math.max(32, Math.round(gap * 1.4));
  const totalW = Math.max(coreBox.w, periphBox.w);
  const totalH = coreBox.h + bandGap + periphBox.h;
  const coreOffsetY = -totalH * 0.5 + coreBox.h * 0.5;
  const periphOffsetY = totalH * 0.5 - periphBox.h * 0.5;
  for (const it of core) it.y += coreOffsetY;
  for (const it of periph) it.y += periphOffsetY;
  return { w: totalW, h: totalH };
}

// ── Path-Compressed Folder Tree & Nested Architecture Hierarchy ────────────

function makeTreeNode(kind, key, label, parent) {
  return {
    packId: 0, kind, key, label, parent, isPeripheral: isPeripheralKey(key),
    childrenDirs: kind === "file" ? null : new Map(),
    childrenFiles: kind === "file" ? null : new Map(),
    leafNodes: [], packedChildren: [], w: 0, h: 0, headerH: 0, r: 0, x: 0, y: 0, worldX: 0, worldY: 0, weight: 0, depth: 0,
  };
}

function compressDirTree(dir) {
  for (const childDir of dir.childrenDirs.values()) compressDirTree(childDir);
  if (dir.kind !== "dir" || !dir.parent) return;
  while (dir.leafNodes.length === 0 && dir.childrenFiles.size === 0 && dir.childrenDirs.size === 1) {
    const only = dir.childrenDirs.values().next().value;
    dir.key = only.key; dir.label = `${dir.label}/${only.label}`; dir.isPeripheral = isPeripheralKey(dir.key);
    dir.childrenDirs = only.childrenDirs; dir.childrenFiles = only.childrenFiles; dir.leafNodes = only.leafNodes;
    for (const sub of dir.childrenDirs.values()) sub.parent = dir;
    for (const f of dir.childrenFiles.values()) f.parent = dir;
  }
}

function insertNodeIntoDirTree(root, n, isSymbols) {
  const norm = String(n.path ?? n.fileGroup ?? n.id ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const parts = norm.split("/").filter(Boolean);
  const dirParts = parts.length > 1 ? parts.slice(0, -1) : [n.isMissing ? "(missing)" : "(root)"];
  let cur = root, prefix = "";
  for (const seg of dirParts) {
    prefix = (seg === "(root)" || seg === "(missing)") ? seg : (prefix ? `${prefix}/${seg}` : seg);
    let next = cur.childrenDirs.get(seg);
    if (!next) cur.childrenDirs.set(seg, (next = makeTreeNode("dir", prefix, seg, cur)));
    cur = next;
  }
  if (!isSymbols) { cur.leafNodes.push(n); return; }
  const fileName = parts.at(-1) || n.label || n.id, fileKey = norm || fileName;
  let fNode = cur.childrenFiles.get(fileKey);
  if (!fNode) cur.childrenFiles.set(fileKey, (fNode = makeTreeNode("file", fileKey, fileName, cur)));
  fNode.leafNodes.push(n);
}

function buildHierarchyTree(nodes, activeTab = state.activeTab) {
  const root = makeTreeNode("root", "", "", null);
  if (activeTab === VIEWER_TABS.CONTEXT) {
    for (const n of nodes) {
      const gKey = n.dirGroup ?? n.kind ?? "concept";
      let dir = root.childrenDirs.get(gKey);
      if (!dir) root.childrenDirs.set(gKey, (dir = makeTreeNode("dir", gKey, gKey, root)));
      dir.leafNodes.push(n);
    }
    return root;
  }
  const isSymbols = activeTab === VIEWER_TABS.SYMBOLS;
  for (const n of nodes) insertNodeIntoDirTree(root, n, isSymbols);
  compressDirTree(root);
  return root;
}

function assignTreeIdsAndAncestors(root, nodeLeafParentMap) {
  let nextId = 1;
  const assign = (tn, depth) => {
    tn.packId = nextId++; tn.depth = depth;
    for (const ch of tn.childrenDirs?.values() ?? []) assign(ch, depth + 1);
    for (const f of tn.childrenFiles?.values() ?? []) assign(f, depth + 1);
    for (const leaf of tn.leafNodes) { leaf._packId = nextId++; nodeLeafParentMap.set(leaf.id, tn); }
  };
  assign(root, -1);
}

function addSiblingCouplingPair(couplingByParent, parentId, aId, bId, w) {
  if (aId === bId) return;
  let adj = couplingByParent.get(parentId);
  if (!adj) couplingByParent.set(parentId, (adj = new Map()));
  const addDir = (u, v) => { let m = adj.get(u); if (!m) adj.set(u, (m = new Map())); m.set(v, (m.get(v) ?? 0) + w); };
  addDir(aId, bId); addDir(bId, aId);
}

function buildSiblingEdgeCoupling(edges, nodeById, nodeLeafParentMap) {
  const couplingByParent = new Map(), flowByParent = new Map();
  if (!edges?.length) return { couplingByParent, flowByParent };
  const chainA = [], chainB = [];
  const fillChain = (chain, startParent, leafPackId) => {
    chain.length = 0;
    for (let cur = startParent, cid = leafPackId; cur; cid = cur.packId, cur = cur.parent) chain.push({ node: cur, childId: cid });
  };
  const addFlow = (parentId, srcId, tgtId, w) => {
    let fm = flowByParent.get(parentId);
    if (!fm) flowByParent.set(parentId, (fm = new Map()));
    let s = fm.get(srcId); if (!s) fm.set(srcId, (s = { outW: 0, inW: 0 })); s.outW += w;
    let t = fm.get(tgtId); if (!t) fm.set(tgtId, (t = { outW: 0, inW: 0 })); t.inW += w;
  };
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i], s = e.sourceNode ?? nodeById?.get(e.source), t = e.targetNode ?? nodeById?.get(e.target);
    if (!s || !t || s === t) continue;
    const pA = nodeLeafParentMap.get(s.id), pB = nodeLeafParentMap.get(t.id);
    if (!pA || !pB) continue;
    const w = e.weight ?? 1;
    if (pA === pB) {
      addSiblingCouplingPair(couplingByParent, pA.packId, s._packId, t._packId, w);
      addFlow(pA.packId, s._packId, t._packId, w);
      continue;
    }
    fillChain(chainA, pA, s._packId); fillChain(chainB, pB, t._packId);
    let ia = chainA.length - 1, ib = chainB.length - 1, lcaA = null, lcaB = null;
    while (ia >= 0 && ib >= 0 && chainA[ia].node === chainB[ib].node) { lcaA = chainA[ia--]; lcaB = chainB[ib--]; }
    if (lcaA && lcaB) {
      addSiblingCouplingPair(couplingByParent, lcaA.node.packId, lcaA.childId, lcaB.childId, w);
      addFlow(lcaA.node.packId, lcaA.childId, lcaB.childId, w);
    }
  }
  return { couplingByParent, flowByParent };
}

function collectHierarchyPackItems(treeNode, isSymbols, couplingByParent, flowByParent) {
  const items = [], periphParent = treeNode.isPeripheral;
  let totalWeight = 0;
  for (const childMap of [treeNode.childrenDirs, treeNode.childrenFiles]) {
    if (!childMap) continue;
    for (const child of childMap.values()) {
      packHierarchyNode(child, isSymbols, couplingByParent, flowByParent);
      totalWeight += child.weight;
      items.push({ packId: child.packId, sortKey: child.key, w: child.w, h: child.h, r: child.r, weight: child.weight, isPeripheral: child.isPeripheral, treeChild: child, leafNode: null, x: 0, y: 0 });
    }
  }
  for (const n of treeNode.leafNodes) {
    const isPeriph = periphParent || isPeripheralKey(n.path || n.dirGroup);
    const { w, h } = computeNodeCardSize(n, isSymbols, isPeriph);
    const wt = (n.degree ?? 0) * 2 + (n.symCount ?? 0) + 4;
    totalWeight += wt;
    items.push({ packId: n._packId, sortKey: n.id, w, h, r: n.radius, weight: wt, isPeripheral: isPeriph, treeChild: null, leafNode: n, x: 0, y: 0 });
  }
  return { items, totalWeight };
}

function packHierarchyNode(treeNode, isSymbols, couplingByParent, flowByParent) {
  const { items, totalWeight } = collectHierarchyPackItems(treeNode, isSymbols, couplingByParent, flowByParent);
  const isFile = treeNode.kind === "file", isRoot = treeNode.kind === "root", periph = treeNode.isPeripheral;
  const useFlowCols = isRoot || ((treeNode.childrenDirs?.size ?? 0) >= 3 && FLOW_COLUMN_ROOTS.has(treeNode.key));
  const gap = isRoot ? 26 : isFile ? 8 : periph ? 8 : isSymbols ? 12 : 14;
  const packed = packArchitecturalChildren(items, gap, couplingByParent.get(treeNode.packId) ?? null, flowByParent.get(treeNode.packId) ?? null, useFlowCols, isRoot);
  const headerH = isRoot ? 0 : isFile ? 20 : periph ? 22 : 28;
  const padX = isRoot ? 0 : isFile ? 8 : periph ? 10 : 14;
  const padTop = isRoot ? 0 : isFile ? 6 : 10, padBot = isRoot ? 0 : isFile ? 8 : 12;
  const contentShiftY = isRoot ? 0 : (headerH + padTop - padBot) * 0.5;
  for (const it of items) it.y += contentShiftY;
  treeNode.packedChildren = items;
  treeNode.weight = totalWeight + items.length * 2;
  treeNode.headerH = headerH;
  treeNode.w = Math.max(isFile ? 76 : 108, packed.w + padX * 2);
  treeNode.h = Math.max(isFile ? 44 : 64, packed.h + headerH + padTop + padBot);
  treeNode.r = Math.hypot(treeNode.w, treeNode.h) * 0.5;
}

function resolveContainerColorAndLabel(treeNode) {
  const isFile = treeNode.kind === "file", isContext = state.activeTab === VIEWER_TABS.CONTEXT;
  const isSpecial = treeNode.key === "(root)" || treeNode.key === "(missing)";
  const colorGroupKey = isSpecial ? treeNode.key : isFile ? dirGroupOf(treeNode.key) : dirGroupOf(`${treeNode.key}/_`);
  const color = treeNode.key === "(missing)" ? (KIND_COLORS.missing ?? "#f43f5e")
    : isContext ? (KIND_COLORS[treeNode.key] ?? colorForDir(treeNode.key)) : colorForDir(colorGroupKey);
  const label = isFile || isContext || isSpecial ? (isSpecial ? treeNode.key : treeNode.label) : `${treeNode.label}/`;
  return { color: color || colorForDir(dirGroupOf(treeNode.key)), label, isFile };
}

function linkNodeToContainerAncestors(n, container) {
  const ancestors = [];
  for (let anc = container; anc; anc = anc.parent) {
    ancestors.push(anc);
    anc.members.push(n);
    anc.memberIds.add(n.id);
    anc.memberCount = anc.members.length;
  }
  n._containers = ancestors;
}

function buildNestedContainerTree(treeNode, offsetX, offsetY, parentContainer, containers, containerByKey) {
  const wx = offsetX + treeNode.x, wy = offsetY + treeNode.y;
  treeNode.worldX = wx; treeNode.worldY = wy;
  let container = parentContainer;
  if (treeNode.kind !== "root") {
    const { color, label, isFile } = resolveContainerColorAndLabel(treeNode);
    const key = isFile && containerByKey.has(treeNode.key) ? `file:${treeNode.key}` : treeNode.key;
    const hw = treeNode.w * 0.5, hh = treeNode.h * 0.5;
    container = {
      id: containers.length, key, rawKey: treeNode.key, label, kind: treeNode.kind, depth: treeNode.depth,
      isPeripheral: Boolean(treeNode.isPeripheral),
      color, cx: wx, cy: wy, w: treeNode.w, h: treeNode.h, r: treeNode.r,
      headerH: treeNode.headerH, cornerR: isFile ? 8 : Math.max(10, 16 - Math.min(3, treeNode.depth) * 2),
      minX: wx - hw, maxX: wx + hw, minY: wy - hh, maxY: wy + hh,
      contentMinY: wy - hh + treeNode.headerH,
      labelX: wx - hw + 10, labelY: wy - hh + treeNode.headerH * 0.5,
      parent: parentContainer, children: [],
      members: [], memberIds: new Set(), memberCount: 0, headerBox: null, alpha: 1,
      focusMix: state.hullFocusByKey.get(key) ?? 0,
    };
    containers.push(container);
    containerByKey.set(key, container);
    if (parentContainer) parentContainer.children.push(container);
  }
  for (const it of treeNode.packedChildren) {
    if (it.treeChild) {
      it.treeChild.x = it.x; it.treeChild.y = it.y;
      buildNestedContainerTree(it.treeChild, wx, wy, container, containers, containerByKey);
    } else if (it.leafNode) {
      const n = it.leafNode;
      n.x = wx + it.x; n.y = wy + it.y;
      n.containerKey = container?.key ?? null;
      linkNodeToContainerAncestors(n, container);
    }
  }
  return container;
}

function syncLayoutSoADimensions(nodes) {
  const soa = ensureSoABuffers();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i], r = n.radius ?? 6;
    if (soa.hw) soa.hw[i] = n.hw ?? r;
    if (soa.hh) soa.hh[i] = n.hh ?? r;
    soa.radius[i] = r; soa.drawR[i] = r;
    if (n.isPeripheral) soa.flags[i] |= 16;
  }
}

export function layoutGraph(nodes = state.nodes) {
  const N = nodes.length;
  if (N === 0) {
    state.clusterTree = null; state.clusterContainers = []; state.clusterContainerByKey = new Map();
    state.placedPillContainers = []; state.hullsDirty = false;
    state.glContainersVer++; state.glNodesPosVer++; state.glNodesVisVer++; state.glEdgesVer++;
    return;
  }
  const isSymbols = state.activeTab === VIEWER_TABS.SYMBOLS;
  const treeRoot = buildHierarchyTree(nodes, state.activeTab);
  const nodeLeafParentMap = new Map();
  assignTreeIdsAndAncestors(treeRoot, nodeLeafParentMap);
  const { couplingByParent, flowByParent } = buildSiblingEdgeCoupling(state.edges, state.nodeById, nodeLeafParentMap);
  packHierarchyNode(treeRoot, isSymbols, couplingByParent, flowByParent);

  const containers = [], containerByKey = new Map(), rw = treeRoot.w, rh = treeRoot.h;
  const virtualRoot = {
    id: -1, key: "", label: "", kind: "root", depth: -1, cx: 0, cy: 0, w: rw, h: rh, r: treeRoot.r,
    minX: -rw * 0.5, maxX: rw * 0.5, minY: -rh * 0.5, maxY: rh * 0.5, children: [], members: [], memberIds: new Set(), memberCount: 0,
  };
  for (const it of treeRoot.packedChildren) {
    if (it.treeChild) {
      it.treeChild.x = it.x; it.treeChild.y = it.y;
      const topC = buildNestedContainerTree(it.treeChild, 0, 0, null, containers, containerByKey);
      if (topC) virtualRoot.children.push(topC);
    } else if (it.leafNode) {
      Object.assign(it.leafNode, { x: it.x, y: it.y, containerKey: null, _containers: [] });
    }
  }
  if (!isSymbols && state.activeTab === VIEWER_TABS.FILES) {
    for (const c of containers) for (const m of c.members) if (!m.color) m.color = c.color;
  }
  state.clusterTree = virtualRoot; state.clusterContainers = containers; state.clusterContainerByKey = containerByKey;
  state.hullsDirty = false; state.glContainersVer++;
  syncLayoutSoADimensions(nodes);
  syncSoAPositionsFromNodes();
  buildSpatialQuadtree(nodes);
}

export function rebuildClusterHulls() {
  state.hullsDirty = false;
  if (state.activeTab !== VIEWER_TABS.SYMBOLS && state.activeTab !== VIEWER_TABS.FILES && state.activeTab !== VIEWER_TABS.CONTEXT) {
    state.clusterContainers = []; state.glContainersVer++; return;
  }
  updateClusterHullsFast();
}

export function updateClusterHullsFast() {
  const alphas = state.soa?.renderAlpha;
  for (const c of state.clusterContainers) {
    const members = c.members, mLen = members.length;
    if (mLen === 0) { c.alpha = 1; continue; }
    let sum = 0;
    for (let m = 0; m < mLen; m++) {
      const idx = members[m]._idx;
      sum += alphas && idx !== undefined ? alphas[idx] : (members[m].renderAlpha ?? 1);
    }
    c.alpha = sum / mLen;
  }
  state.hullsDirty = false;
  state.glContainersVer++;
}

const getLayoutCacheKey = () =>
  `v5::${state.activeTab}::${state.scopeFilter || ""}::${state.legendFilter || ""}::${state.hideOrphans ? 1 : 0}::${state.fileColorBy || "dir"}::${state.edgeKindFilter?.broken !== false ? 1 : 0}::${state.nodes.length}::${state.edges.length}`;

function snapshotLayoutToCache() {
  const snap = new Map();
  for (const n of state.nodes) {
    snap.set(n.id, {
      x: n.targetX ?? n.x, y: n.targetY ?? n.y, w: n.w, h: n.h, hw: n.hw, hh: n.hh, radius: n.radius, isPeripheral: n.isPeripheral,
      containerKey: n.containerKey,
    });
  }
  setLruMap(state.layoutCache, getLayoutCacheKey(), {
    nodes: snap, clusterTree: state.clusterTree, clusterContainers: state.clusterContainers, clusterContainerByKey: state.clusterContainerByKey,
  }, MAX_LAYOUT_CACHE);
}

export function runWarmLayout() { layoutGraph(state.nodes); snapshotLayoutToCache(); }

export function rebindContainerMembers(nodes = state.nodes) {
  for (const c of state.clusterContainers) { c.members = []; c.memberIds = new Set(); c.memberCount = 0; }
  for (const n of nodes) {
    linkNodeToContainerAncestors(n, n.containerKey ? state.clusterContainerByKey.get(n.containerKey) : null);
  }
}

export function restoreOrComputeLayout() {
  const cached = getLruMap(state.layoutCache, getLayoutCacheKey());
  const cacheValid = Boolean(cached?.nodes?.size === state.nodes.length && cached.clusterTree && state.nodes.every((n) => cached.nodes.has(n.id)));
  if (!cacheValid) { runWarmLayout(); return; }
  state.clusterTree = cached.clusterTree; state.clusterContainers = cached.clusterContainers; state.clusterContainerByKey = cached.clusterContainerByKey;
  for (const n of state.nodes) { const saved = cached.nodes.get(n.id); if (saved) Object.assign(n, saved); }
  rebindContainerMembers(state.nodes);
  state.hullsDirty = false; state.edgeCacheDirty = true;
  syncLayoutSoADimensions(state.nodes);
  syncSoAPositionsFromNodes();
  state.glContainersVer++;
  buildSpatialQuadtree(state.nodes);
}
