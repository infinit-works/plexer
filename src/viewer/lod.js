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
  if (edges.length <= 1500) {
    state.bundledEdges = [];
    return;
  }
  const clusterMap = new Map();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const g = state.activeTab === "symbols" ? (n.dirGroup ?? n.fileGroup ?? "root") : (n.dirGroup ?? "root");
    let c = clusterMap.get(g);
    if (!c) {
      c = { key: g, sx: 0, sy: 0, count: 0 };
      clusterMap.set(g, c);
    }
    c.sx += n.x;
    c.sy += n.y;
    c.count++;
  }
  for (const c of clusterMap.values()) {
    c.x = c.sx / c.count;
    c.y = c.sy / c.count;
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
  const selectedFocusIds = state.selectedId ? resolveCanvasFocusIds(state.selectedId) : null;
  const hasPinnedFocus = Boolean(selectedFocusIds && selectedFocusIds.size > 0);
  const rawFocusId = hasPinnedFocus ? state.selectedId : state.activeHoverId;
  const key = `${rawFocusId ?? ""}::${hasPinnedFocus ? state.hopDepth : 1}::${state.activeTab}::${state.nodes.length}`;
  if (key === cachedFocusKey && cachedFocusResult) return cachedFocusResult;
  cachedFocusKey = key;
  const focusIds = rawFocusId ? (hasPinnedFocus ? selectedFocusIds : resolveCanvasFocusIds(rawFocusId)) : null;
  if (!focusIds || focusIds.size === 0) {
    cachedFocusResult = { hasFocus: false, isPinned: false, focusIds: null, inSet: null, outSet: null, inDist: null, outDist: null };
    return cachedFocusResult;
  }
  const maxHops = hasPinnedFocus ? state.hopDepth : 1;
  const maxLimit = Number.isFinite(maxHops) ? maxHops : 25;
  const inDist = collectFocusBfsDistances(focusIds, state.adjIn, maxLimit);
  const outDist = collectFocusBfsDistances(focusIds, state.adjOut, maxLimit);
  cachedFocusResult = {
    hasFocus: true,
    isPinned: hasPinnedFocus,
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
  const isPinned = Boolean(state.selectedId);

  let flowRunning = false;
  if ((isPinned || hasPath) && now < state.flowUntil) {
    state.flowPhase = (state.flowPhase + dt * 0.00052) % 1;
    state.flowIntensity = Math.min(1, (state.flowUntil - now) / 600);
    flowRunning = true;
  } else {
    state.flowIntensity = 0;
  }

  let ripplesRunning = false;
  if (state.selectionRipples.length > 0) {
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

  const zoomBucket = Math.round(state.cam.k * 25);
  if (zoomBucket !== state.lastZoomBucket) {
    state.lastZoomBucket = zoomBucket;
    state.visualDirty = true;
  }

  return { flowRunning, ripplesRunning, camRunning };
}

function computeSoANodeBodyAndLabelTargets(flags, focusCtx, k, minZoomForLabel) {
  const { isFocus, isHovered, isClusterHovered, isNeighbor, minHop, isSearchHit, isPathNode, isCycleNode } = flags;
  const { hasPath, hasSearch, hasCycleMode, hasFocus, focusPinned, hoveredId, hoverConnectedIds, nid } = focusCtx;
  let targetBody = 1.0;
  if (hasPath) targetBody = isPathNode ? 1.0 : isHovered ? 0.88 : 0.15;
  else if (hasFocus) {
    if (isFocus || isHovered || isClusterHovered) targetBody = 1.0;
    else if (isNeighbor) targetBody = minHop === 1 ? 0.96 : Math.max(0.60, 0.95 - (minHop - 1) * 0.14);
    else if (hoveredId && hoverConnectedIds.has(nid)) targetBody = Math.max(focusPinned ? 0.62 : 0.78, 0.5);
    else if (isSearchHit) targetBody = 0.78;
    else targetBody = focusPinned ? 0.18 : 0.48;
  } else if (hasSearch) targetBody = isSearchHit || isHovered || isClusterHovered ? 1.0 : 0.15;
  else if (hasCycleMode) targetBody = isCycleNode || isHovered ? 1.0 : 0.18;

  let targetLabel;
  if (isHovered || isClusterHovered || isFocus) targetLabel = 1.0;
  else if (hasPath) targetLabel = isPathNode ? 1.0 : 0.04;
  else if (hasSearch) targetLabel = isSearchHit ? 0.98 : isNeighbor ? 0.84 : 0.0;
  else if (hasCycleMode) targetLabel = isCycleNode ? 0.95 : 0.06;
  else if (isNeighbor) targetLabel = minHop === 1 ? 0.94 : Math.max(0.56, 0.92 - (minHop - 1) * 0.15);
  else {
    const base = minZoomForLabel <= 0 ? 0.9 : smoothstep(minZoomForLabel, minZoomForLabel + 0.35, k) * 0.88;
    targetLabel = !hasFocus ? base : (focusPinned ? base * 0.12 : base * 0.38);
  }
  return { targetBody, targetLabel };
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
    return { moved: true, morphing: false };
  }
  soa.x[i] += dx * posBlend; soa.y[i] += dy * posBlend;
  return { moved: true, morphing: true };
}

function stepSoANodeVisuals(soa, focusCtx, snap, blend, fastBlend, posBlend, dtSec) {
  const N = soa.count, k = state.cam.k, dragIdx = state.draggingNode?._idx ?? -1, activeHullKey = state.hoveredClusterKey, nodes = state.nodes;
  const { hasPath, hasSearch, hasCycleMode, hasFocus, focusIds, inSet, outSet, inDist, outDist, hoveredId } = focusCtx;
  let channelsMoving = false, positionsMoved = false, stillMorphing = false;
  const checkMorph = state.alpha === 0 && state.isMorphingPositions;
  for (let i = 0; i < N; i++) {
    if (checkMorph && soa.hasTarget[i] && i !== dragIdx) {
      const res = stepSoANodePositionMorph(soa, nodes, i, snap, posBlend);
      if (res.moved) positionsMoved = true;
      if (res.morphing) { stillMorphing = true; channelsMoving = true; }
    }
    const n = nodes[i], nid = n.id;
    const isFocus = hasFocus && focusIds.has(nid), isHovered = hoveredId === nid;
    const isIn = hasFocus && inSet.has(nid), isOut = hasFocus && outSet.has(nid);
    const hopIn = isIn ? (inDist?.get(nid) ?? Infinity) : Infinity, hopOut = isOut ? (outDist?.get(nid) ?? Infinity) : Infinity;
    const minHop = hopIn < hopOut ? hopIn : hopOut;
    const isSearchHit = hasSearch && state.searchMatchIds.has(nid), isPathNode = hasPath && state.pathNodeIds.has(nid);
    const isCycleNode = hasCycleMode && state.cycleNodeIds.has(nid);
    const isClusterHovered = Boolean(activeHullKey) && (n.fileGroup === activeHullKey || n.dirGroup === activeHullKey);
    const { targetBody, targetLabel } = computeSoANodeBodyAndLabelTargets(
      { isFocus, isHovered, isClusterHovered, isNeighbor: isIn || isOut, minHop, isSearchHit, isPathNode, isCycleNode },
      { ...focusCtx, nid }, k, soa.minZoomForLabel[i],
    );
    const scaleTarget = isFocus ? 0.18 : isHovered ? 0.12 : (isIn || isOut) && minHop === 1 ? 0.05 : 0.0;
    if (stepSoANodeScaleSpring(soa, i, scaleTarget, snap, dtSec)) channelsMoving = true;
    if (stepFloatArr(soa.renderAlpha, i, targetBody, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.labelAlpha, i, targetLabel, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.focusMix, i, (isFocus || isPathNode || isSearchHit) ? 1.0 : 0.0, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.hoverMix, i, (isHovered || isClusterHovered) ? 1.0 : 0.0, fastBlend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.inMix, i, (!isFocus && isIn && hopIn <= hopOut) ? 1.0 : 0.0, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.outMix, i, (!isFocus && isOut && hopOut < hopIn) ? 1.0 : 0.0, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.pathMix, i, isPathNode ? 1.0 : 0.0, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.cycleMix, i, (!isPathNode && isCycleNode) ? 1.0 : 0.0, blend, snap)) channelsMoving = true;
  }
  if (positionsMoved) syncNodesPositionsFromSoA();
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

function stepSoAEdgeVisuals(soa, focusCtx, snap, blend, fastBlend) {
  const { hasPath, hasCycleMode, hasFocus, focusPinned, hoveredId } = focusCtx;
  const edges = state.edges;
  let channelsMoving = false;
  for (let i = 0; i < soa.edgeCount; i++) {
    const e = edges[i];
    const edgeKey = e.edgeKey ?? (e.edgeKey = `${e.source}→${e.target}`);
    const isPathEdge = hasPath && state.pathEdgeKeys.has(edgeKey);
    const isCycleEdge = !hasPath && hasCycleMode && state.cycleEdgeKeys.has(edgeKey);
    const { targetOut, targetIn } = (hasFocus && !hasPath) ? resolveSoAEdgeDirTargets(e, focusCtx) : { targetOut: 0, targetIn: 0 };
    const isHoverEdge = hoveredId && (e.source === hoveredId || e.target === hoveredId) && !isPathEdge && targetOut === 0 && targetIn === 0;
    const targetHover = isHoverEdge ? (focusPinned ? 0.58 : 0.78) : 0;
    if (stepFloatArr(soa.edgePathMix, i, isPathEdge ? 1 : 0, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.edgeCycleMix, i, isCycleEdge ? 1 : 0, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.edgeOutMix, i, targetOut, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.edgeInMix, i, targetIn, blend, snap)) channelsMoving = true;
    if (stepFloatArr(soa.edgeHoverMix, i, targetHover, fastBlend, snap)) channelsMoving = true;
  }
  return channelsMoving;
}

function stepAllHullFocusChannels(focusIds, hoveredId, blend, snap) {
  let channelsMoving = false;
  for (let i = 0; i < state.clusterHulls.length; i++) {
    const h = state.clusterHulls[i];
    let targetHullFocus = state.hoveredClusterKey === h.key ? 0.95 : 0;
    if (focusIds && targetHullFocus < 1.0) {
      for (const fid of focusIds) {
        if (h.memberIds.has(fid)) {
          targetHullFocus = 1.0;
          break;
        }
      }
    }
    if (targetHullFocus < 0.65 && hoveredId && h.memberIds.has(hoveredId)) {
      targetHullFocus = 0.65;
    }
    if (stepScalarChannel(h, "focusMix", targetHullFocus, blend, snap)) {
      channelsMoving = true;
    }
    state.hullFocusByKey.set(h.key, h.focusMix);
  }
  return channelsMoving;
}

function buildHoverConnectedIds(hoveredId) {
  const hoverConnectedIds = new Set();
  if (!hoveredId) return hoverConnectedIds;
  hoverConnectedIds.add(hoveredId);
  for (const s of state.adjIn.get(hoveredId) ?? []) hoverConnectedIds.add(s);
  for (const t of state.adjOut.get(hoveredId) ?? []) hoverConnectedIds.add(t);
  return hoverConnectedIds;
}

function handleNeutralRestVisuals() {
  if (state.hullsDirty && state.clusterHulls.length === 0 && state.hullGroups.length > 0 && state.hullGroups.length <= 250) {
    rebuildClusterHulls();
  } else {
    state.hullsDirty = false;
  }
  state.focusMix = 0;
  state.visualDirty = false;
  state.channelsSettled = true;
}

export function syncNodeVisualTargets(snap = false, dt = 16) {
  const { flowRunning, ripplesRunning, camRunning } = stepCameraAndEffects(snap, dt, performance.now());
  if (!snap && !state.visualDirty && state.channelsSettled && !state.hullsDirty && !state.isMorphingPositions) {
    return flowRunning || ripplesRunning || camRunning;
  }
  const soa = ensureSoABuffers();
  const { hasFocus, isPinned: focusPinned, focusIds, inSet, outSet, inDist, outDist } = resolveFocusState();
  const hasPath = state.pathNodeIds.size > 0;
  const hasSearch = Boolean(state.search);
  const hasCycleMode = state.highlightCycles && state.cycleNodeIds.size > 0;
  const hoveredId = state.hoveredId;
  const isNeutral = !hasPath && !hasSearch && !hasCycleMode && !hasFocus && !hoveredId && !state.hoveredClusterKey && !state.isMorphingPositions;
  if (isNeutral && state.channelsAreNeutral && !snap) {
    handleNeutralRestVisuals();
    return flowRunning || ripplesRunning || camRunning;
  }
  const blend = snap ? 1 : 1 - Math.exp(-dt / 95);
  const fastBlend = snap ? 1 : 1 - Math.exp(-dt / 52);
  const posBlend = snap ? 1 : 1 - Math.exp(-dt / 76);
  const targetGlobalFocus = (hasPath || hasSearch || hasCycleMode || (hasFocus && focusPinned)) ? 1.0 : (hasFocus ? 0.52 : 0.0);
  let channelsMoving = stepScalarChannel(state, "focusMix", targetGlobalFocus, blend, snap);
  const focusCtx = {
    hasPath, hasSearch, hasCycleMode, hasFocus, focusPinned,
    focusIds, inSet, outSet, inDist, outDist, hoveredId,
    hoverConnectedIds: buildHoverConnectedIds(hoveredId),
  };
  const nodeStep = stepSoANodeVisuals(soa, focusCtx, snap, blend, fastBlend, posBlend, Math.min(0.032, dt * 0.001));
  if (nodeStep.channelsMoving) channelsMoving = true;
  if (stepSoAEdgeVisuals(soa, focusCtx, snap, blend, fastBlend)) channelsMoving = true;
  if (nodeStep.stillMorphing) {
    state.isMorphingPositions = true; state.edgeCacheDirty = true;
    if (state.hullsDirty) rebuildClusterHulls(); else updateClusterHullsFast();
  } else if (nodeStep.positionsMoved || state.isMorphingPositions) {
    state.isMorphingPositions = false; state.hullsDirty = true; state.edgeCacheDirty = true;
    buildSpatialQuadtree(state.nodes);
  }
  if (state.hullsDirty) {
    if (state.hullGroups.length <= 250) rebuildClusterHulls(); else state.hullsDirty = false;
  }
  if (stepAllHullFocusChannels(focusIds, hoveredId, blend, snap)) channelsMoving = true;
  state.channelsAreNeutral = isNeutral && !channelsMoving;
  state.visualDirty = false;
  state.channelsSettled = !channelsMoving;
  return channelsMoving || flowRunning || ripplesRunning || camRunning;
}
