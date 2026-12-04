/**
 * Zoom-adaptive Level-of-Detail (LOD), inter-cluster edge bundling,
 * zero-allocation SoA visual channel transitions, and focus resolution.
 */
import {
  state,
  VIEWER_TABS,
  isFileNodeKind,
  smoothstep,
  updateZoomHudReadout,
  ensureSoABuffers,
  syncNodesPositionsFromSoA,
  prefersReducedMotion,
} from "./state.js";
import {
  buildSpatialQuadtree,
  rebuildClusterHulls,
  updateClusterHullsFast,
} from "./spatial.js";

export function assignLabelZoomThresholds(nodes) {
  const N = nodes.length;
  if (N === 0) return;
  const isSymbols = state.activeTab === VIEWER_TABS.SYMBOLS;
  const ranked = [...nodes].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.id.localeCompare(b.id));
  const hubCutoff = Math.max(2, Math.min(isSymbols ? 8 : 10, Math.ceil(N * 0.10)));
  const alwaysShowCount = isSymbols && N > 90 ? 12 : 18;
  const midTierCount = isSymbols && N > 90 ? 45 : 65;
  for (let rank = 0; rank < N; rank++) {
    const n = ranked[rank];
    n.isHub = (n.degree ?? 0) >= 4 && rank < hubCutoff;
    if (N <= 45 || rank < alwaysShowCount || n.isHub) {
      n.minZoomForLabel = 0;
    } else if (rank < midTierCount || (n.degree ?? 0) >= (isSymbols ? 4 : 3)) {
      n.minZoomForLabel = isSymbols ? 0.72 : 0.62;
    } else {
      n.minZoomForLabel = (isSymbols ? 1.02 : 0.95) + ((rank - midTierCount) / Math.max(1, N - midTierCount)) * 0.45;
    }
  }
}

function buildClusterBundleAnchors(nodes) {
  const clusterMap = new Map();
  const isSymbols = state.activeTab === VIEWER_TABS.SYMBOLS;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const g = isSymbols ? (n.dirGroup ?? n.fileGroup ?? "root") : (n.dirGroup ?? "root");
    const deg = n.degree ?? 0;
    const c = clusterMap.get(g);
    if (!c) {
      clusterMap.set(g, { key: g, x: n.x, y: n.y, bestDeg: deg });
    } else if (deg > c.bestDeg) {
      c.x = n.x;
      c.y = n.y;
      c.bestDeg = deg;
    }
  }
  return clusterMap;
}

function createInterClusterBundle(cs, ct) {
  const dx = ct.x - cs.x;
  const dy = ct.y - cs.y;
  const dist = Math.hypot(dx, dy) || 1;
  const bend = Math.min(48, dist * 0.14);
  return {
    sx: cs.x,
    sy: cs.y,
    tx: ct.x,
    ty: ct.y,
    cx: (cs.x + ct.x) * 0.5 - (dy / dist) * bend,
    cy: (cs.y + ct.y) * 0.5 + (dx / dist) * bend,
    weight: 0,
  };
}

/**
 * Precompute cluster-level bundled edges (`state.bundledEdges`) for overview LOD rendering
 * so dense graphs render clean macro bundles instead of tens of thousands of overlapping lines.
 */
export function buildBundledEdges() {
  const edges = state.edges;
  if (edges.length <= 800) {
    if (state.bundledEdges.length > 0) {
      state.bundledEdges = [];
      state.glEdgesVer++;
    }
    return;
  }
  const clusterMap = buildClusterBundleAnchors(state.nodes);
  const bundles = new Map();
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const s = e.sourceNode;
    const t = e.targetNode;
    if (!s || !t) continue;
    const gs = s.dirGroup ?? s.fileGroup ?? "root";
    const gt = t.dirGroup ?? t.fileGroup ?? "root";
    if (gs === gt) continue;
    const key = `${gs}\0${gt}`;
    let b = bundles.get(key);
    if (!b) {
      const cs = clusterMap.get(gs);
      const ct = clusterMap.get(gt);
      if (!cs || !ct) continue;
      b = createInterClusterBundle(cs, ct);
      bundles.set(key, b);
    }
    b.weight += e.weight ?? 1;
  }
  state.bundledEdges = [...bundles.values()]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 900);
  state.glEdgesVer++;
}

export function resolveCanvasFocusIds(rawFocusId) {
  const focusIds = new Set();
  if (!rawFocusId) return focusIds;
  if (state.nodeById.has(rawFocusId)) {
    focusIds.add(rawFocusId);
  } else if (state.activeTab === VIEWER_TABS.SYMBOLS) {
    const wNode = state.wiringById.get(rawFocusId);
    if (isFileNodeKind(wNode?.kind)) {
      for (const s of state.fileSymbols.get(wNode.path) ?? []) {
        if (state.nodeById.has(s.id)) focusIds.add(s.id);
      }
    } else if (wNode?.path && state.nodeById.has(wNode.path)) {
      focusIds.add(wNode.path);
    }
  } else if (state.activeTab === VIEWER_TABS.FILES) {
    const wNode = state.wiringById.get(rawFocusId);
    const fileNode = wNode?.path ? state.wiringFileByPath?.get(wNode.path) : null;
    if (fileNode && state.nodeById.has(fileNode.id)) {
      focusIds.add(fileNode.id);
    } else if (wNode?.path && state.nodeById.has(wNode.path)) {
      focusIds.add(wNode.path);
    }
  }
  return focusIds;
}

let cachedFocusKey = "";
let cachedFocusResult = null;

export function invalidateFocusCache() {
  cachedFocusKey = "";
  cachedFocusResult = null;
}

function collectFocusBfsDistances(focusIds, adjMap, maxLimit) {
  const dist = new Map();
  let frontier = [...focusIds];
  for (let hop = 1; hop <= maxLimit && frontier.length > 0; hop++) {
    const next = [];
    for (let i = 0; i < frontier.length; i++) {
      for (const nb of adjMap.get(frontier[i]) ?? []) {
        if (!focusIds.has(nb) && !dist.has(nb)) {
          dist.set(nb, hop);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  return dist;
}

export function resolveFocusState() {
  const sel = state.selectedId;
  const key = `${sel ?? ""}::${sel ? state.hopDepth : 1}::${state.activeTab}::${state.nodes.length}`;
  if (key === cachedFocusKey && cachedFocusResult) return cachedFocusResult;
  cachedFocusKey = key;
  const focusIds = sel ? resolveCanvasFocusIds(sel) : null;
  if (!focusIds || focusIds.size === 0) {
    cachedFocusResult = { hasFocus: false, isPinned: false, focusIds: null, inSet: null, outSet: null, inDist: null, outDist: null };
    return cachedFocusResult;
  }
  const maxHops = state.hopDepth;
  const maxLimit = Number.isFinite(maxHops) ? maxHops : 25;
  const inDist = collectFocusBfsDistances(focusIds, state.adjIn, maxLimit);
  const outDist = collectFocusBfsDistances(focusIds, state.adjOut, maxLimit);
  cachedFocusResult = {
    hasFocus: true,
    isPinned: true,
    focusIds,
    inSet: new Set(inDist.keys()),
    outSet: new Set(outDist.keys()),
    inDist,
    outDist,
  };
  return cachedFocusResult;
}

function stepFloatArr(arr, idx, target, rate, snap) {
  const curr = arr[idx];
  if (snap) {
    arr[idx] = target;
    return false;
  }
  const diff = target - curr;
  if (diff > 0.004 || diff < -0.004) {
    arr[idx] = curr + diff * rate;
    return true;
  }
  arr[idx] = target;
  return false;
}

function stepScalarChannel(obj, key, target, rate, snap) {
  const curr = obj[key];
  if (snap || curr === undefined) {
    obj[key] = target;
    return false;
  }
  const diff = target - curr;
  if (Math.abs(diff) > 0.004) {
    obj[key] = curr + diff * rate;
    return true;
  }
  obj[key] = target;
  return false;
}

function stepCameraAndEffects(snap, dt, now) {
  const hasPath = state.pathNodeIds.size > 0;
  const selIdx = state.selectedId ? (state.nodeIndexById.get(state.selectedId) ?? -1) : -1;
  const selHasEdges = selIdx >= 0 && (state.nodeEdgeIndices[selIdx]?.length ?? 0) > 0;
  const reduceMotion = prefersReducedMotion();

  let flowRunning = false;
  if (!reduceMotion && (selHasEdges || hasPath) && now < state.flowUntil) {
    state.flowPhase = (state.flowPhase + dt * 0.00052) % 1;
    state.flowIntensity = Math.min(1, (state.flowUntil - now) / 600);
    flowRunning = true;
  } else {
    state.flowIntensity = 0;
  }

  let ripplesRunning = false;
  if (reduceMotion) {
    state.selectionRipples.length = 0;
  } else if (state.selectionRipples.length > 0) {
    for (let i = state.selectionRipples.length - 1; i >= 0; i--) {
      if (now - state.selectionRipples[i].startTime >= state.selectionRipples[i].duration) {
        state.selectionRipples.splice(i, 1);
      }
    }
    ripplesRunning = state.selectionRipples.length > 0;
  }

  let camRunning = false;
  if (state.camTarget.active) {
    const camTau = state.camTarget.tau || 90;
    const camBlend = snap ? 1 : 1 - Math.exp(-dt / camTau);
    const dx = state.camTarget.x - state.cam.x;
    const dy = state.camTarget.y - state.cam.y;
    const dk = state.camTarget.k - state.cam.k;
    if (Math.abs(dx) > 0.2 || Math.abs(dy) > 0.2 || Math.abs(dk) > 0.0006) {
      state.cam.x += dx * camBlend;
      state.cam.y += dy * camBlend;
      state.cam.k += dk * camBlend;
      camRunning = true;
    } else {
      state.cam.x = state.camTarget.x;
      state.cam.y = state.camTarget.y;
      state.cam.k = state.camTarget.k;
      state.camTarget.active = false;
    }
    updateZoomHudReadout();
  }

  return { flowRunning, ripplesRunning, camRunning };
}

function stepSoANodeScaleSpring(soa, i, scaleTarget, snap, dtSec) {
  if (snap) { soa.scaleOffset[i] = scaleTarget; soa.scaleVel[i] = 0; return false; }
  if (soa.scaleOffset[i] === scaleTarget && soa.scaleVel[i] === 0) return false;
  const disp = soa.scaleOffset[i] - scaleTarget;
  const nextVel = soa.scaleVel[i] + (-420 * disp - 22 * soa.scaleVel[i]) * dtSec;
  const nextScale = soa.scaleOffset[i] + nextVel * dtSec;
  if (Math.abs(nextScale - scaleTarget) > 0.002 || Math.abs(nextVel) > 0.01) {
    soa.scaleOffset[i] = nextScale; soa.scaleVel[i] = nextVel; return true;
  }
  soa.scaleOffset[i] = scaleTarget; soa.scaleVel[i] = 0; return false;
}

function stepSoANodePositionMorph(soa, nodes, i, snap, posBlend) {
  const dx = soa.targetX[i] - soa.x[i], dy = soa.targetY[i] - soa.y[i];
  if (snap || (Math.abs(dx) < 0.2 && Math.abs(dy) < 0.2)) {
    soa.x[i] = soa.targetX[i]; soa.y[i] = soa.targetY[i];
    soa.hasTarget[i] = 0; nodes[i].targetX = undefined; nodes[i].targetY = undefined;
    return 1; // moved, done morphing
  }
  soa.x[i] += dx * posBlend; soa.y[i] += dy * posBlend;
  return 2; // moved, still morphing
}

// Reusable scratch record for zero-allocation SoA hot-loop evaluation.
const nodeEvalScratch = {
  isFocus: false,
  isIn: false,
  isOut: false,
  isNeighbor: false,
  hopIn: Infinity,
  hopOut: Infinity,
  minHop: Infinity,
  isSearchHit: false,
  isPathNode: false,
  isCycleNode: false,
  isBrokenNode: false,
};

function evaluateSoANodeMembership(n, focusCtx, out) {
  const nid = n.id;
  const hasFocus = focusCtx.hasFocus;
  const isFocus = hasFocus && focusCtx.focusIds.has(nid);
  const isIn = hasFocus && focusCtx.inSet.has(nid);
  const isOut = hasFocus && focusCtx.outSet.has(nid);
  const hopIn = isIn ? (focusCtx.inDist?.get(nid) ?? Infinity) : Infinity;
  const hopOut = isOut ? (focusCtx.outDist?.get(nid) ?? Infinity) : Infinity;
  out.isFocus = isFocus;
  out.isIn = isIn;
  out.isOut = isOut;
  out.isNeighbor = isIn || isOut;
  out.hopIn = hopIn;
  out.hopOut = hopOut;
  out.minHop = hopIn < hopOut ? hopIn : hopOut;
  out.isSearchHit = focusCtx.hasSearch && state.searchMatchIds.has(nid);
  out.isPathNode = focusCtx.hasPath && state.pathNodeIds.has(nid);
  out.isCycleNode = focusCtx.hasCycleMode && state.cycleNodeIds.has(nid);
  out.isBrokenNode = focusCtx.hasBrokenMode && (n.isMissing || state.brokenNodeIds?.has(nid));
}

function computeSoANodeBodyTarget(focusCtx, ev) {
  if (focusCtx.hasPath) return ev.isPathNode ? 1.0 : 0.15;
  if (focusCtx.hasFocus) {
    if (ev.isFocus) return 1.0;
    if (ev.isNeighbor) return ev.minHop === 1 ? 0.96 : Math.max(0.60, 0.95 - (ev.minHop - 1) * 0.14);
    if (ev.isSearchHit) return 0.78;
    return focusCtx.focusPinned ? 0.18 : 0.48;
  }
  if (focusCtx.hasSearch) return ev.isSearchHit ? 1.0 : 0.15;
  if (focusCtx.hasBrokenMode) return ev.isBrokenNode ? 1.0 : 0.18;
  if (focusCtx.hasCycleMode) return ev.isCycleNode ? 1.0 : 0.18;
  return 1.0;
}

function computeSoANodeLabelTarget(focusCtx, ev, mz, k) {
  if (ev.isFocus) return 1.0;
  if (focusCtx.hasPath) return ev.isPathNode ? 1.0 : 0.04;
  if (focusCtx.hasSearch) return ev.isSearchHit ? 0.98 : ev.isNeighbor ? 0.84 : 0.0;
  if (focusCtx.hasBrokenMode) return ev.isBrokenNode ? 0.96 : 0.05;
  if (focusCtx.hasCycleMode) return ev.isCycleNode ? 0.95 : 0.06;
  if (ev.isNeighbor) return ev.minHop === 1 ? 0.94 : Math.max(0.56, 0.92 - (ev.minHop - 1) * 0.15);
  const base = mz <= 0 ? 0.9 : smoothstep(mz, mz + 0.35, k) * 0.88;
  if (!focusCtx.hasFocus) return base;
  return focusCtx.focusPinned ? base * 0.12 : base * 0.38;
}

function stepSoANodeChannels(soa, i, ev, targetBody, targetLabel, snap, blend, dtSec) {
  const scaleTarget = ev.isFocus ? 0.18 : ev.isNeighbor && ev.minHop === 1 ? 0.05 : 0.0;
  let visChanged = false;
  if (stepSoANodeScaleSpring(soa, i, scaleTarget, snap, dtSec)) visChanged = true;
  if (stepFloatArr(soa.renderAlpha, i, targetBody, blend, snap)) visChanged = true;
  const labelMoved = stepFloatArr(soa.labelAlpha, i, targetLabel, blend, snap);
  if (stepFloatArr(soa.focusMix, i, (ev.isFocus || ev.isPathNode || ev.isSearchHit) ? 1.0 : 0.0, blend, snap)) visChanged = true;
  if (stepFloatArr(soa.inMix, i, (!ev.isFocus && ev.isIn && ev.hopIn <= ev.hopOut) ? 1.0 : 0.0, blend, snap)) visChanged = true;
  if (stepFloatArr(soa.outMix, i, (!ev.isFocus && ev.isOut && ev.hopOut < ev.hopIn) ? 1.0 : 0.0, blend, snap)) visChanged = true;
  if (stepFloatArr(soa.pathMix, i, ev.isPathNode ? 1.0 : 0.0, blend, snap)) visChanged = true;
  if (stepFloatArr(soa.cycleMix, i, (!ev.isPathNode && (ev.isCycleNode || ev.isBrokenNode)) ? 1.0 : 0.0, blend, snap)) visChanged = true;
  return (visChanged ? 2 : 0) | (visChanged || labelMoved ? 1 : 0);
}

function stepSoANodeVisuals(soa, focusCtx, snap, blend, posBlend, dtSec) {
  const N = soa.count, k = state.cam.k, dragIdx = state.draggingNode?._idx ?? -1, nodes = state.nodes;
  const minZoomArr = soa.minZoomForLabel;
  const hasTarget = soa.hasTarget;
  const checkMorph = state.alpha === 0 && state.isMorphingPositions;
  let channelsMoving = false, positionsMoved = false, stillMorphing = false, anyVisChanged = false;
  for (let i = 0; i < N; i++) {
    if (checkMorph && hasTarget[i] && i !== dragIdx) {
      const mState = stepSoANodePositionMorph(soa, nodes, i, snap, posBlend);
      if (mState > 0) positionsMoved = true;
      if (mState === 2) { stillMorphing = true; channelsMoving = true; }
    }
    evaluateSoANodeMembership(nodes[i], focusCtx, nodeEvalScratch);
    const targetBody = computeSoANodeBodyTarget(focusCtx, nodeEvalScratch);
    const targetLabel = computeSoANodeLabelTarget(focusCtx, nodeEvalScratch, minZoomArr[i], k);
    const mask = stepSoANodeChannels(soa, i, nodeEvalScratch, targetBody, targetLabel, snap, blend, dtSec);
    if (mask & 1) channelsMoving = true;
    if (mask & 2) anyVisChanged = true;
  }
  if (positionsMoved) syncNodesPositionsFromSoA();
  if (anyVisChanged || snap) state.glNodesVisVer++;
  return { channelsMoving, positionsMoved, stillMorphing };
}

function resolveSoAEdgeDirTargets(e, focusCtx) {
  const { focusIds, outSet, inSet, outDist, inDist } = focusCtx;
  const isInternal = focusIds.has(e.source) && focusIds.has(e.target);
  const isOutEdge = (focusIds.has(e.source) || outSet.has(e.source)) && outSet.has(e.target);
  if (isOutEdge || isInternal) {
    const hop = outDist?.get(e.target) ?? 1;
    return { targetOut: hop <= 1 ? 1.0 : Math.max(0.55, 1.0 - (hop - 1) * 0.16), targetIn: 0 };
  }
  if (inSet.has(e.source) && (focusIds.has(e.target) || inSet.has(e.target))) {
    const hop = inDist?.get(e.source) ?? 1;
    return { targetOut: 0, targetIn: hop <= 1 ? 1.0 : Math.max(0.55, 1.0 - (hop - 1) * 0.16) };
  }
  return { targetOut: 0, targetIn: 0 };
}

function stepSingleSoAEdge(soa, i, e, focusCtx, snap, blend) {
  const edgeKey = e.edgeKey ?? (e.edgeKey = `${e.source}→${e.target}`);
  const isPathEdge = focusCtx.hasPath && state.pathEdgeKeys.has(edgeKey);
  const isBrokenEdge = !focusCtx.hasPath && focusCtx.hasBrokenMode && ((soa.edgeFlags[i] & 8) !== 0 || e.broken || e.category === "broken");
  const isCycleEdge = !focusCtx.hasPath && !focusCtx.hasBrokenMode && focusCtx.hasCycleMode && state.cycleEdgeKeys.has(edgeKey);
  const dir = (focusCtx.hasFocus && !focusCtx.hasPath) ? resolveSoAEdgeDirTargets(e, focusCtx) : null;
  let moved = false;
  if (stepFloatArr(soa.edgePathMix, i, isPathEdge ? 1 : 0, blend, snap)) moved = true;
  if (stepFloatArr(soa.edgeCycleMix, i, isCycleEdge ? 1 : 0, blend, snap)) moved = true;
  if (soa.edgeBrokenMix && stepFloatArr(soa.edgeBrokenMix, i, isBrokenEdge ? 1 : 0, blend, snap)) moved = true;
  if (stepFloatArr(soa.edgeOutMix, i, dir ? dir.targetOut : 0, blend, snap)) moved = true;
  if (stepFloatArr(soa.edgeInMix, i, dir ? dir.targetIn : 0, blend, snap)) moved = true;
  return moved;
}

function stepSoAEdgeVisuals(soa, focusCtx, snap, blend) {
  const edges = state.edges;
  let channelsMoving = false;
  for (let i = 0; i < soa.edgeCount; i++) {
    if (stepSingleSoAEdge(soa, i, edges[i], focusCtx, snap, blend)) channelsMoving = true;
  }
  return channelsMoving;
}

const focusedHullKeysScratch = new Set();

function stepAllHullFocusChannels(focusIds, blend, snap) {
  const containers = state.clusterContainers;
  if (!containers || containers.length === 0) return false;

  focusedHullKeysScratch.clear();
  if (focusIds && focusIds.size > 0) {
    for (const fid of focusIds) {
      const n = state.nodeById.get(fid);
      if (n?._containers) {
        for (let j = 0; j < n._containers.length; j++) focusedHullKeysScratch.add(n._containers[j].key);
      }
    }
  }
  const hasFocusedKeys = focusedHullKeysScratch.size > 0;

  let channelsMoving = false;
  let anyChanged = false;
  for (let i = 0; i < containers.length; i++) {
    const c = containers[i];
    const targetHullFocus = hasFocusedKeys && focusedHullKeysScratch.has(c.key) ? 1.0 : 0;
    const prev = c.focusMix;
    if (stepScalarChannel(c, "focusMix", targetHullFocus, blend, snap)) {
      channelsMoving = true;
      anyChanged = true;
    } else if (c.focusMix !== prev) {
      anyChanged = true;
    }
    state.hullFocusByKey.set(c.key, c.focusMix);
  }
  if (anyChanged || snap) state.glContainersVer++;
  return channelsMoving;
}

function handleNeutralRestVisuals() {
  if (state.hullsDirty) {
    rebuildClusterHulls();
  }
  state.focusMix = 0;
  state.visualDirty = false;
  state.channelsSettled = true;
}

function buildVisualFocusContext() {
  const { hasFocus, isPinned: focusPinned, focusIds, inSet, outSet, inDist, outDist } = resolveFocusState();
  const hasPath = state.pathNodeIds.size > 0;
  const hasSearch = Boolean(state.search);
  const hasCycleMode = state.highlightCycles && state.cycleNodeIds.size > 0;
  const hasBrokenMode = state.activeTab === VIEWER_TABS.FILES && state.highlightBroken && state.brokenEdgeCount > 0;
  const isNeutral = !hasPath && !hasSearch && !hasCycleMode && !hasBrokenMode && !hasFocus && !state.isMorphingPositions;
  const targetGlobalFocus = (hasPath || hasSearch || hasCycleMode || hasBrokenMode || (hasFocus && focusPinned)) ? 1.0 : 0.0;
  return {
    focusCtx: { hasPath, hasSearch, hasCycleMode, hasBrokenMode, hasFocus, focusPinned, focusIds, inSet, outSet, inDist, outDist },
    isNeutral,
    targetGlobalFocus,
  };
}

function updateMorphAndHullState(nodeStep, effectiveSnap) {
  if (nodeStep.stillMorphing) {
    state.isMorphingPositions = true;
    if (state.hullsDirty) rebuildClusterHulls(); else updateClusterHullsFast();
  } else if (nodeStep.positionsMoved || state.isMorphingPositions) {
    state.isMorphingPositions = false;
    state.hullsDirty = true;
    buildSpatialQuadtree(state.nodes);
  }
  if (state.hullsDirty) {
    rebuildClusterHulls();
  } else if (nodeStep.channelsMoving || effectiveSnap) {
    updateClusterHullsFast();
  }
}

export function syncNodeVisualTargets(snap = false, dt = 16) {
  const effectiveSnap = snap || prefersReducedMotion();
  const { flowRunning, ripplesRunning, camRunning } = stepCameraAndEffects(effectiveSnap, dt, performance.now());
  const effectsRunning = flowRunning || ripplesRunning || camRunning;
  if (!effectiveSnap && !state.visualDirty && state.channelsSettled && !state.hullsDirty && !state.isMorphingPositions) {
    return effectsRunning;
  }
  const soa = ensureSoABuffers();
  const { focusCtx, isNeutral, targetGlobalFocus } = buildVisualFocusContext();
  if (isNeutral && state.channelsAreNeutral && !effectiveSnap) {
    handleNeutralRestVisuals();
    return effectsRunning;
  }
  const blend = effectiveSnap ? 1 : 1 - Math.exp(-dt / 95);
  const posBlend = effectiveSnap ? 1 : 1 - Math.exp(-dt / 76);
  let channelsMoving = stepScalarChannel(state, "focusMix", targetGlobalFocus, blend, effectiveSnap);
  const nodeStep = stepSoANodeVisuals(soa, focusCtx, effectiveSnap, blend, posBlend, Math.min(0.032, dt * 0.001));
  if (nodeStep.channelsMoving) channelsMoving = true;
  if (stepSoAEdgeVisuals(soa, focusCtx, effectiveSnap, blend)) channelsMoving = true;
  updateMorphAndHullState(nodeStep, effectiveSnap);
  if (stepAllHullFocusChannels(focusCtx.focusIds, blend, effectiveSnap)) channelsMoving = true;
  state.channelsAreNeutral = isNeutral && !channelsMoving;
  state.visualDirty = false;
  state.channelsSettled = !channelsMoving;
  return channelsMoving || effectsRunning;
}
