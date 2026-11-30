/**
 * Zoom-adaptive Level-of-Detail (LOD), inter-cluster edge bundling,
 * zero-allocation SoA visual channel transitions, and focus resolution.
 */
import {
  state,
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
  const isSymbols = state.activeTab === "symbols";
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

/**
 * Precompute cluster-level bundled edges (`state.bundledEdges`) for overview LOD rendering
 * so dense graphs render clean macro bundles instead of tens of thousands of overlapping lines.
 */
export function buildBundledEdges() {
  const edges = state.edges;
  const nodes = state.nodes;
  if (edges.length <= 800) {
    if (state.bundledEdges.length > 0) {
      state.bundledEdges = [];
      state.glEdgesVer++;
    }
    return;
  }
  const clusterMap = new Map();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const g = state.activeTab === "symbols" ? (n.dirGroup ?? n.fileGroup ?? "root") : (n.dirGroup ?? "root");
    let c = clusterMap.get(g);
    if (!c) {
      c = { key: g, x: n.x, y: n.y, bestDeg: n.degree ?? 0 };
      clusterMap.set(g, c);
    } else if ((n.degree ?? 0) > c.bestDeg) {
      c.x = n.x;
      c.y = n.y;
      c.bestDeg = n.degree ?? 0;
    }
  }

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
      const dx = ct.x - cs.x;
      const dy = ct.y - cs.y;
      const dist = Math.hypot(dx, dy) || 1;
      const bend = Math.min(48, dist * 0.14);
      b = {
        sx: cs.x,
        sy: cs.y,
        tx: ct.x,
        ty: ct.y,
        cx: (cs.x + ct.x) * 0.5 - (dy / dist) * bend,
        cy: (cs.y + ct.y) * 0.5 + (dx / dist) * bend,
        weight: 0,
      };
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
  } else if (state.activeTab === "symbols") {
    const wNode = state.wiringById.get(rawFocusId);
    if (wNode?.kind === "file") {
      for (const s of state.fileSymbols.get(wNode.path) ?? []) {
        if (state.nodeById.has(s.id)) focusIds.add(s.id);
      }
    } else if (wNode?.path && state.nodeById.has(wNode.path)) {
      focusIds.add(wNode.path);
    }
  } else if (state.activeTab === "modules") {
    const wNode = state.wiringById.get(rawFocusId);
    if (wNode?.path && state.nodeById.has(wNode.path)) {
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

function stepSoANodeVisuals(soa, focusCtx, snap, blend, fastBlend, posBlend, dtSec) {
  const N = soa.count, k = state.cam.k, dragIdx = state.draggingNode?._idx ?? -1, nodes = state.nodes;
  const { hasPath, hasSearch, hasCycleMode, hasFocus, focusPinned, focusIds, inSet, outSet, inDist, outDist } = focusCtx;
  const searchMatchIds = state.searchMatchIds;
  const pathNodeIds = state.pathNodeIds;
  const cycleNodeIds = state.cycleNodeIds;
  const renderAlpha = soa.renderAlpha;
  const labelAlpha = soa.labelAlpha;
  const focusMix = soa.focusMix;
  const inMix = soa.inMix;
  const outMix = soa.outMix;
  const pathMix = soa.pathMix;
  const cycleMix = soa.cycleMix;
  const minZoomArr = soa.minZoomForLabel;
  const hasTarget = soa.hasTarget;
  let channelsMoving = false, positionsMoved = false, stillMorphing = false, anyVisChanged = false;
  const checkMorph = state.alpha === 0 && state.isMorphingPositions;
  for (let i = 0; i < N; i++) {
    if (checkMorph && hasTarget[i] && i !== dragIdx) {
      const mState = stepSoANodePositionMorph(soa, nodes, i, snap, posBlend);
      if (mState > 0) positionsMoved = true;
      if (mState === 2) { stillMorphing = true; channelsMoving = true; }
    }
    const n = nodes[i], nid = n.id;
    const isFocus = hasFocus && focusIds.has(nid);
    const isIn = hasFocus && inSet.has(nid);
    const isOut = hasFocus && outSet.has(nid);
    const isNeighbor = isIn || isOut;
    const hopIn = isIn ? (inDist?.get(nid) ?? Infinity) : Infinity;
    const hopOut = isOut ? (outDist?.get(nid) ?? Infinity) : Infinity;
    const minHop = hopIn < hopOut ? hopIn : hopOut;
    const isSearchHit = hasSearch && searchMatchIds.has(nid);
    const isPathNode = hasPath && pathNodeIds.has(nid);
    const isCycleNode = hasCycleMode && cycleNodeIds.has(nid);

    let targetBody = 1.0;
    if (hasPath) targetBody = isPathNode ? 1.0 : 0.15;
    else if (hasFocus) {
      if (isFocus) targetBody = 1.0;
      else if (isNeighbor) targetBody = minHop === 1 ? 0.96 : Math.max(0.60, 0.95 - (minHop - 1) * 0.14);
      else if (isSearchHit) targetBody = 0.78;
      else targetBody = focusPinned ? 0.18 : 0.48;
    } else if (hasSearch) targetBody = isSearchHit ? 1.0 : 0.15;
    else if (hasCycleMode) targetBody = isCycleNode ? 1.0 : 0.18;

    let targetLabel;
    if (isFocus) targetLabel = 1.0;
    else if (hasPath) targetLabel = isPathNode ? 1.0 : 0.04;
    else if (hasSearch) targetLabel = isSearchHit ? 0.98 : isNeighbor ? 0.84 : 0.0;
    else if (hasCycleMode) targetLabel = isCycleNode ? 0.95 : 0.06;
    else if (isNeighbor) targetLabel = minHop === 1 ? 0.94 : Math.max(0.56, 0.92 - (minHop - 1) * 0.15);
    else {
      const mz = minZoomArr[i];
      const base = mz <= 0 ? 0.9 : smoothstep(mz, mz + 0.35, k) * 0.88;
      targetLabel = !hasFocus ? base : (focusPinned ? base * 0.12 : base * 0.38);
    }

    const scaleTarget = isFocus ? 0.18 : isNeighbor && minHop === 1 ? 0.05 : 0.0;
    if (stepSoANodeScaleSpring(soa, i, scaleTarget, snap, dtSec)) { channelsMoving = true; anyVisChanged = true; }
    if (stepFloatArr(renderAlpha, i, targetBody, blend, snap)) { channelsMoving = true; anyVisChanged = true; }
    if (stepFloatArr(labelAlpha, i, targetLabel, blend, snap)) channelsMoving = true;
    if (stepFloatArr(focusMix, i, (isFocus || isPathNode || isSearchHit) ? 1.0 : 0.0, blend, snap)) { channelsMoving = true; anyVisChanged = true; }
    if (stepFloatArr(inMix, i, (!isFocus && isIn && hopIn <= hopOut) ? 1.0 : 0.0, blend, snap)) { channelsMoving = true; anyVisChanged = true; }
    if (stepFloatArr(outMix, i, (!isFocus && isOut && hopOut < hopIn) ? 1.0 : 0.0, blend, snap)) { channelsMoving = true; anyVisChanged = true; }
    if (stepFloatArr(pathMix, i, isPathNode ? 1.0 : 0.0, blend, snap)) { channelsMoving = true; anyVisChanged = true; }
    if (stepFloatArr(cycleMix, i, (!isPathNode && isCycleNode) ? 1.0 : 0.0, blend, snap)) { channelsMoving = true; anyVisChanged = true; }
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

function stepSoAEdgeVisuals(soa, focusCtx, snap, blend) {
  const { hasPath, hasCycleMode, hasFocus } = focusCtx;
  const edges = state.edges;
  const pathEdgeKeys = state.pathEdgeKeys;
  const cycleEdgeKeys = state.cycleEdgeKeys;
  const ePath = soa.edgePathMix, eCycle = soa.edgeCycleMix, eOut = soa.edgeOutMix, eIn = soa.edgeInMix;
  let channelsMoving = false;
  for (let i = 0; i < soa.edgeCount; i++) {
    const e = edges[i];
    const edgeKey = e.edgeKey ?? (e.edgeKey = `${e.source}→${e.target}`);
    const isPathEdge = hasPath && pathEdgeKeys.has(edgeKey);
    const isCycleEdge = !hasPath && hasCycleMode && cycleEdgeKeys.has(edgeKey);
    let targetOut = 0, targetIn = 0;
    if (hasFocus && !hasPath) {
      const dir = resolveSoAEdgeDirTargets(e, focusCtx);
      targetOut = dir.targetOut;
      targetIn = dir.targetIn;
    }
    if (stepFloatArr(ePath, i, isPathEdge ? 1 : 0, blend, snap)) channelsMoving = true;
    if (stepFloatArr(eCycle, i, isCycleEdge ? 1 : 0, blend, snap)) channelsMoving = true;
    if (stepFloatArr(eOut, i, targetOut, blend, snap)) channelsMoving = true;
    if (stepFloatArr(eIn, i, targetIn, blend, snap)) channelsMoving = true;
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

export function syncNodeVisualTargets(snap = false, dt = 16) {
  const effectiveSnap = snap || prefersReducedMotion();
  const { flowRunning, ripplesRunning, camRunning } = stepCameraAndEffects(effectiveSnap, dt, performance.now());
  if (!effectiveSnap && !state.visualDirty && state.channelsSettled && !state.hullsDirty && !state.isMorphingPositions) {
    return flowRunning || ripplesRunning || camRunning;
  }
  const soa = ensureSoABuffers();
  const { hasFocus, isPinned: focusPinned, focusIds, inSet, outSet, inDist, outDist } = resolveFocusState();
  const hasPath = state.pathNodeIds.size > 0;
  const hasSearch = Boolean(state.search);
  const hasCycleMode = state.highlightCycles && state.cycleNodeIds.size > 0;
  const isNeutral = !hasPath && !hasSearch && !hasCycleMode && !hasFocus && !state.isMorphingPositions;
  if (isNeutral && state.channelsAreNeutral && !effectiveSnap) {
    handleNeutralRestVisuals();
    return flowRunning || ripplesRunning || camRunning;
  }
  const blend = effectiveSnap ? 1 : 1 - Math.exp(-dt / 95);
  const fastBlend = effectiveSnap ? 1 : 1 - Math.exp(-dt / 52);
  const posBlend = effectiveSnap ? 1 : 1 - Math.exp(-dt / 76);
  const targetGlobalFocus = (hasPath || hasSearch || hasCycleMode || (hasFocus && focusPinned)) ? 1.0 : 0.0;
  let channelsMoving = stepScalarChannel(state, "focusMix", targetGlobalFocus, blend, effectiveSnap);
  const focusCtx = {
    hasPath, hasSearch, hasCycleMode, hasFocus, focusPinned,
    focusIds, inSet, outSet, inDist, outDist,
  };
  const nodeStep = stepSoANodeVisuals(soa, focusCtx, effectiveSnap, blend, fastBlend, posBlend, Math.min(0.032, dt * 0.001));
  if (nodeStep.channelsMoving) channelsMoving = true;
  if (stepSoAEdgeVisuals(soa, focusCtx, effectiveSnap, blend)) channelsMoving = true;
  if (nodeStep.stillMorphing) {
    state.isMorphingPositions = true;
    if (state.hullsDirty) rebuildClusterHulls(); else updateClusterHullsFast();
  } else if (nodeStep.positionsMoved || state.isMorphingPositions) {
    state.isMorphingPositions = false; state.hullsDirty = true;
    buildSpatialQuadtree(state.nodes);
  }
  if (state.hullsDirty) {
    rebuildClusterHulls();
  } else if (nodeStep.channelsMoving || effectiveSnap) {
    updateClusterHullsFast();
  }
  if (stepAllHullFocusChannels(focusIds, blend, effectiveSnap)) channelsMoving = true;
  state.channelsAreNeutral = isNeutral && !channelsMoving;
  state.visualDirty = false;
  state.channelsSettled = !channelsMoving;
  return channelsMoving || flowRunning || ripplesRunning || camRunning;
}
