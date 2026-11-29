/**
 * Off-main-thread Barnes-Hut Quadtree / ForceAtlas2 force solver (`layout-worker.js`)
 * using transferable `Float32Array` buffers, plus IndexedDB / in-memory warm layout cache.
 *
 * Self-contained module: runs as a native ESM Web Worker (`/layout-worker.js`), as an
 * inlined Blob Worker in `exportViz`, OR synchronously on the main thread / Node VM.
 */

const BH_LEAF_CAP = 16;
const BH_MAX_DEPTH = 12;

let cachedBhScratch = null;

function acquireBhBuffers(N) {
  const maxCells = Math.max(64, Math.min(65536, N * 2 + 16));
  if (!cachedBhScratch || cachedBhScratch.N < N || cachedBhScratch.maxCells < maxCells) {
    cachedBhScratch = {
      N,
      maxCells,
      cx: new Float32Array(maxCells),
      cy: new Float32Array(maxCells),
      half: new Float32Array(maxCells),
      comX: new Float32Array(maxCells),
      comY: new Float32Array(maxCells),
      mass: new Float32Array(maxCells),
      child0: new Int32Array(maxCells),
      start: new Int32Array(maxCells),
      end: new Int32Array(maxCells),
      depth: new Uint8Array(maxCells),
      order: new Int32Array(N),
      scratch: new Int32Array(N),
      qStack: new Int32Array(256),
    };
  }
  return cachedBhScratch;
}

/**
 * Build a flat typed-array Barnes-Hut quadtree for `N` bodies (`xs`, `ys`).
 * Stores center-of-mass (`comX`, `comY`) and total mass (`mass`) per internal cell.
 */
function partitionQuadTreeCell(cid, xs, ys, qx, qy, qh, buf, stack, cellCountRef) {
  const { cx, cy, half, start, end, depth, order, scratch, child0 } = buf;
  const s = start[cid], e = end[cid], cnt = e - s;
  let c0 = 0, c1 = 0, c2 = 0, c3 = 0;
  for (let k = s; k < e; k++) {
    const q = (xs[order[k]] >= qx ? 1 : 0) | (ys[order[k]] >= qy ? 2 : 0);
    if (q === 0) c0++; else if (q === 1) c1++; else if (q === 2) c2++; else c3++;
  }
  if ((c0 === cnt || c1 === cnt || c2 === cnt || c3 === cnt) && qh < 2) return;
  const p0 = s, p1 = p0 + c0, p2 = p1 + c1, p3 = p2 + c2;
  let o0 = p0, o1 = p1, o2 = p2, o3 = p3;
  for (let k = s; k < e; k++) {
    const idx = order[k];
    const q = (xs[idx] >= qx ? 1 : 0) | (ys[idx] >= qy ? 2 : 0);
    if (q === 0) scratch[o0++] = idx; else if (q === 1) scratch[o1++] = idx; else if (q === 2) scratch[o2++] = idx; else scratch[o3++] = idx;
  }
  for (let k = s; k < e; k++) order[k] = scratch[k];
  const base = cellCountRef.val;
  cellCountRef.val += 4;
  child0[cid] = base;
  const dNext = depth[cid] + 1;
  const offs = [[-qh, -qh, p0, p1], [qh, -qh, p1, p2], [-qh, qh, p2, p3], [qh, qh, p3, e]];
  for (let q = 0; q < 4; q++) {
    const ch = base + q;
    cx[ch] = qx + offs[q][0]; cy[ch] = qy + offs[q][1]; half[ch] = qh;
    start[ch] = offs[q][2]; end[ch] = offs[q][3]; depth[ch] = dNext; child0[ch] = -1;
    if (end[ch] > start[ch]) stack.push(ch);
  }
}

export function buildBarnesHutTree(xs, ys, N) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < N; i++) {
    const x = xs[i], y = ys[i];
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) { minX = -100; maxX = 100; minY = -100; maxY = 100; }
  const buf = acquireBhBuffers(N);
  const { cx, cy, half, comX, comY, mass, child0, start, end, depth, order } = buf;
  for (let i = 0; i < N; i++) order[i] = i;
  child0[0] = -1; cx[0] = (minX + maxX) * 0.5; cy[0] = (minY + maxY) * 0.5;
  half[0] = Math.max(50, (maxX - minX) * 0.5, (maxY - minY) * 0.5) + 16;
  start[0] = 0; end[0] = N; depth[0] = 0;
  const cellCountRef = { val: 1 };
  const stack = [0];
  while (stack.length > 0) {
    const cid = stack.pop();
    const s = start[cid], e = end[cid], cnt = e - s;
    if (cnt <= 0) continue;
    let sx = 0, sy = 0;
    for (let k = s; k < e; k++) { sx += xs[order[k]]; sy += ys[order[k]]; }
    mass[cid] = cnt; comX[cid] = sx / cnt; comY[cid] = sy / cnt;
    const qh = half[cid] * 0.5;
    if (cnt > BH_LEAF_CAP && depth[cid] < BH_MAX_DEPTH && cellCountRef.val + 4 <= buf.maxCells && qh >= 0.5) {
      partitionQuadTreeCell(cid, xs, ys, cx[cid], cy[cid], qh, buf, stack, cellCountRef);
    }
  }
  return { cellCount: cellCountRef.val, cx, cy, half, comX, comY, mass, child0, start, end, order, qStack: buf.qStack };
}

function accumulateNodeRepulsion(i, p, tree, alpha, kRepel, theta2) {
  const { xs, ys, vxs, vys, radii } = p;
  const { comX, comY, mass, half, child0, start, end, order, qStack } = tree;
  const ax = xs[i], ay = ys[i], ar = radii[i];
  let fx = 0, fy = 0, sp = 1;
  qStack[0] = 0;
  while (sp > 0) {
    const cid = qStack[--sp];
    const m = mass[cid];
    if (m <= 0) continue;
    let dx = comX[cid] - ax, dy = comY[cid] - ay, d2 = dx * dx + dy * dy;
    const cellSpan = half[cid] * 2;
    if (child0[cid] < 0) {
      for (let k = start[cid], e = end[cid]; k < e; k++) {
        const j = order[k];
        if (j === i) continue;
        let pdx = xs[j] - ax, pdy = ys[j] - ay, pd2 = pdx * pdx + pdy * pdy;
        if (pd2 > 25600) continue;
        if (pd2 < 1) { pdx = (i & 1 ? -0.5 : 0.5); pdy = (j & 1 ? -0.5 : 0.5); pd2 = 1; }
        const dist = Math.sqrt(pd2);
        const minGap = ar + radii[j] + 16;
        const mag = ((kRepel * alpha) / pd2) / dist + (dist < minGap ? ((minGap - dist) / dist) * 0.45 : 0);
        fx -= pdx * mag; fy -= pdy * mag;
      }
    } else if ((cellSpan * cellSpan) / Math.max(1, d2) < theta2) {
      if (d2 < 65536) {
        if (d2 < 1) d2 = 1;
        const force = (kRepel * m * 0.45 * alpha) / (d2 * Math.sqrt(d2));
        fx -= dx * force; fy -= dy * force;
      }
    } else {
      for (let q = 0, ch0 = child0[cid]; q < 4; q++) {
        if (mass[ch0 + q] > 0 && sp < 255) qStack[sp++] = ch0 + q;
      }
    }
  }
  vxs[i] += fx; vys[i] += fy;
}

function integrateForceAtlasVelocities(p, alpha, kCenter, kHome) {
  const { xs, ys, vxs, vys, anchorXs, anchorYs, homeOffXs, homeOffYs, degs, clusterIdx, clusterCx, clusterCy, clusterAx, clusterAy, clusterPushX, clusterPushY, clusterCount, N, isSymbols, dragIdx } = p;
  for (let i = 0; i < N; i++) {
    if (i === dragIdx) { vxs[i] = 0; vys[i] = 0; continue; }
    const ci = clusterIdx ? clusterIdx[i] : -1;
    if (ci >= 0 && ci < clusterCount) {
      vxs[i] += clusterPushX[ci]; vys[i] += clusterPushY[ci];
      const tx = clusterCx[ci] * 0.55 + clusterAx[ci] * 0.45 + (isSymbols ? homeOffXs[i] : 0);
      const ty = clusterCy[ci] * 0.55 + clusterAy[ci] * 0.45 + (isSymbols ? homeOffYs[i] : 0);
      const pull = (degs[i] === 0 ? kHome * 1.25 : kHome) * alpha;
      vxs[i] += (tx - xs[i]) * pull; vys[i] += (ty - ys[i]) * pull;
    } else if (anchorXs && anchorYs) {
      vxs[i] += (anchorXs[i] - xs[i]) * kHome * alpha;
      vys[i] += (anchorYs[i] - ys[i]) * kHome * alpha;
    }
    vxs[i] = (vxs[i] - xs[i] * kCenter * alpha) * 0.70;
    vys[i] = (vys[i] - ys[i] * kCenter * alpha) * 0.70;
    xs[i] += vxs[i]; ys[i] += vys[i];
  }
}

/**
 * Execute one O(N log N) Barnes-Hut / ForceAtlas2 physics tick over typed-array SoA buffers.
 */
export function stepBarnesHutForceAtlas2(p) {
  const { xs, ys, vxs, vys, radii, edgeSrc, edgeTgt, edgeFlags, N, E, alpha, isSymbols, dragIdx } = p;
  if (N <= 1 || alpha <= 0.005) return 0;
  const tree = buildBarnesHutTree(xs, ys, N);
  const theta2 = 0.85 * 0.85;
  for (let i = 0; i < N; i++) if (i !== dragIdx) accumulateNodeRepulsion(i, p, tree, alpha, 920, theta2);
  for (let i = 0; i < E; i++) {
    const s = edgeSrc[i], t = edgeTgt[i];
    if (s < 0 || t < 0) continue;
    const dx = xs[t] - xs[s], dy = ys[t] - ys[s], dist = Math.sqrt(dx * dx + dy * dy) || 1;
    const ef = edgeFlags[i], sameFile = (ef & 1) !== 0, sameDir = (ef & 2) !== 0;
    const targetLen = (sameFile ? 38 : sameDir ? 72 : 115) + radii[s] + radii[t];
    const f = (dist - targetLen) * 0.036 * (sameFile ? 0.65 : sameDir ? 0.26 : 0.12) * alpha;
    const fx = (dx / dist) * f, fy = (dy / dist) * f;
    vxs[s] += fx; vys[s] += fy; vxs[t] -= fx; vys[t] -= fy;
  }
  integrateForceAtlasVelocities(p, alpha, 0.006, isSymbols ? 0.068 : 0.048);
  return alpha * 0.92;
}

// IndexedDB warm layout cache (memory + persistent IndexedDB when running in browser)
const MEMORY_WARM_LAYOUTS = new Map();
const DB_NAME = "plexer-viz-layouts-v1";
const STORE_NAME = "layouts";

function openWarmLayoutDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadWarmLayoutFromDb(key, expectedCount) {
  const mem = MEMORY_WARM_LAYOUTS.get(key);
  if (mem && mem.xs.length === expectedCount) return mem;
  const db = await openWarmLayoutDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const val = req.result;
        if (val && val.xs?.length === expectedCount && val.ys?.length === expectedCount) {
          MEMORY_WARM_LAYOUTS.set(key, val);
          resolve(val);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveWarmLayoutToDb(key, xs, ys) {
  const copy = { xs: new Float32Array(xs), ys: new Float32Array(ys), ts: Date.now() };
  MEMORY_WARM_LAYOUTS.set(key, copy);
  const db = await openWarmLayoutDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(copy, key);
  } catch { /* ignore quota/private-mode errors */ }
}

/**
 * Create a Web Worker handle for offloading Barnes-Hut force layout with transferable
 * `Float32Array` buffers, falling back cleanly when `Worker` is unavailable.
 */
export function createLayoutWorkerClient() {
  let worker = null;
  let blobUrl = null;
  if (typeof Worker !== "undefined") {
    try {
      if (typeof window !== "undefined" && window.__PLEXER_DATA__?.workerSrc && typeof Blob !== "undefined") {
        blobUrl = URL.createObjectURL(new Blob([window.__PLEXER_DATA__.workerSrc], { type: "text/javascript" }));
        worker = new Worker(blobUrl);
      } else {
        worker = new Worker("/layout-worker.js", { type: "module" });
      }
    } catch {
      worker = null;
    }
  }

  return {
    isWorkerBacked: Boolean(worker),
    runSteps(soa, steps, isSymbols, onComplete) {
      if (!worker) {
        let a = 1.0;
        for (let s = 0; s < steps && a > 0.005; s++) {
          a = stepBarnesHutForceAtlas2({
            xs: soa.x, ys: soa.y, vxs: soa.vx, vys: soa.vy,
            radii: soa.radius, anchorXs: soa.anchorX, anchorYs: soa.anchorY,
            homeOffXs: soa.homeOffsetX, homeOffYs: soa.homeOffsetY,
            degs: soa.degree, edgeSrc: soa.edgeSrcIdx, edgeTgt: soa.edgeTgtIdx, edgeFlags: soa.edgeFlags,
            clusterIdx: null, clusterCount: 0,
            N: soa.count, E: soa.edgeCount, alpha: a, isSymbols, dragIdx: -1,
          });
        }
        onComplete?.(soa.x, soa.y);
        return;
      }

      const xs = new Float32Array(soa.x);
      const ys = new Float32Array(soa.y);
      const vxs = new Float32Array(soa.vx);
      const vys = new Float32Array(soa.vy);
      const radii = new Float32Array(soa.radius);
      const anchorXs = new Float32Array(soa.anchorX);
      const anchorYs = new Float32Array(soa.anchorY);
      const homeOffXs = new Float32Array(soa.homeOffsetX);
      const homeOffYs = new Float32Array(soa.homeOffsetY);
      const degs = new Uint32Array(soa.degree);
      const edgeSrc = new Int32Array(soa.edgeSrcIdx);
      const edgeTgt = new Int32Array(soa.edgeTgtIdx);
      const edgeFlags = new Uint8Array(soa.edgeFlags);

      worker.onmessage = (ev) => {
        if (ev.data?.type === "done") {
          onComplete?.(new Float32Array(ev.data.xs), new Float32Array(ev.data.ys));
        }
      };
      worker.postMessage(
        {
          type: "run",
          steps,
          isSymbols,
          N: soa.count,
          E: soa.edgeCount,
          xs, ys, vxs, vys, radii, anchorXs, anchorYs, homeOffXs, homeOffYs,
          degs, edgeSrc, edgeTgt, edgeFlags,
        },
        [
          xs.buffer, ys.buffer, vxs.buffer, vys.buffer,
          radii.buffer, anchorXs.buffer, anchorYs.buffer,
          homeOffXs.buffer, homeOffYs.buffer, degs.buffer,
          edgeSrc.buffer, edgeTgt.buffer, edgeFlags.buffer,
        ]
      );
    },
    terminate() {
      worker?.terminate();
      worker = null;
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        blobUrl = null;
      }
    },
  };
}

// Worker entrypoint when executed inside dedicated WorkerGlobalScope
if (typeof self !== "undefined" && typeof self.postMessage === "function" && typeof window === "undefined") {
  self.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg || msg.type !== "run") return;
    let alpha = 1.0;
    const steps = msg.steps ?? 16;
    for (let s = 0; s < steps && alpha > 0.005; s++) {
      alpha = stepBarnesHutForceAtlas2({
        xs: msg.xs, ys: msg.ys, vxs: msg.vxs, vys: msg.vys,
        radii: msg.radii, anchorXs: msg.anchorXs, anchorYs: msg.anchorYs,
        homeOffXs: msg.homeOffXs, homeOffYs: msg.homeOffYs,
        degs: msg.degs, edgeSrc: msg.edgeSrc, edgeTgt: msg.edgeTgt, edgeFlags: msg.edgeFlags,
        clusterIdx: null, clusterCount: 0,
        N: msg.N, E: msg.E, alpha, isSymbols: Boolean(msg.isSymbols), dragIdx: -1,
      });
    }
    self.postMessage(
      { type: "done", xs: msg.xs, ys: msg.ys, alpha },
      [msg.xs.buffer, msg.ys.buffer]
    );
  };
}
