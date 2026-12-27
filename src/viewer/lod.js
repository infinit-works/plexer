/**
 * Zoom-adaptive LOD, inter-cluster edge bundling, zero-alloc SoA visual transitions, and focus resolution.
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
import { computePortAnchoredCubic, evalCubic } from "./curves.js";
import { buildSpatialQuadtree } from "./quadtree.js";
import { rebuildClusterHulls, updateClusterHullsFast } from "./layout.js";

export function assignLabelZoomThresholds(nodes) {
    const N = nodes.length;
    if (N === 0) return;
    const isSymbols = state.activeTab === VIEWER_TABS.SYMBOLS;
    const ranked = [...nodes].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.id.localeCompare(b.id));
    const hubCutoff = Math.max(2, Math.min(isSymbols ? 8 : 10, Math.ceil(N * 0.1)));
    const alwaysShow = isSymbols && N > 90 ? 12 : 18;
    const midTier = isSymbols && N > 90 ? 45 : 65;
    for (let rank = 0; rank < N; rank++) {
        const n = ranked[rank];
        n.isHub = (n.degree ?? 0) >= 4 && rank < hubCutoff;
        if (N <= 45 || rank < alwaysShow || n.isHub) n.minZoomForLabel = 0;
        else if (rank < midTier || (n.degree ?? 0) >= (isSymbols ? 4 : 3)) n.minZoomForLabel = isSymbols ? 0.72 : 0.62;
        else n.minZoomForLabel = (isSymbols ? 1.02 : 0.95) + ((rank - midTier) / Math.max(1, N - midTier)) * 0.45;
    }
}

function resolveHighwayZone(n) {
    const ancs = n._containers;
    if (ancs?.length) {
        let best = null;
        for (let i = 0; i < ancs.length; i++) {
            const c = ancs[i];
            if (c.kind === "file") continue;
            if ((c.depth ?? 0) <= 1 && (!best || (c.depth ?? 0) > (best.depth ?? 0))) best = c;
        }
        if (best) return best;
        return ancs[ancs.length - 1];
    }
    return state.clusterContainerByKey?.get(n.containerKey) ?? null;
}

const highwayCubicScratch = { p0x: 0, p0y: 0, c1x: 0, c1y: 0, c2x: 0, c2y: 0, p3x: 0, p3y: 0, dist: 0 };

function populateHighwayCubic(b, cs, ct, isBidir) {
    const sHw = (cs.w ?? cs.r * 2) * 0.5,
        sHh = (cs.h ?? cs.r * 2) * 0.5;
    const tHw = (ct.w ?? ct.r * 2) * 0.5,
        tHh = (ct.h ?? ct.r * 2) * 0.5;
    const c = computePortAnchoredCubic(cs.cx, cs.cy, sHw, sHh, ct.cx, ct.cy, tHw, tHh, isBidir, highwayCubicScratch);
    b.sx = c.p0x;
    b.sy = c.p0y;
    b.c1x = c.c1x;
    b.c1y = c.c1y;
    b.c2x = c.c2x;
    b.c2y = c.c2y;
    b.tx = c.p3x;
    b.ty = c.p3y;
    b.cx = evalCubic(0.5, c.p0x, c.c1x, c.c2x, c.p3x);
    b.cy = evalCubic(0.5, c.p0y, c.c1y, c.c2y, c.p3y);
}

export function buildBundledEdges() {
    const edges = state.edges;
    if (!edges.length) {
        if (state.bundledEdges.length > 0) {
            state.bundledEdges = [];
            state.glEdgesVer++;
        }
        return;
    }
    const bundles = new Map();
    for (const e of edges) {
        const s = e.sourceNode,
            t = e.targetNode;
        if (!s || !t) continue;
        const cs = resolveHighwayZone(s),
            ct = resolveHighwayZone(t);
        if (!cs || !ct || cs.key === ct.key) continue;
        const key = `${cs.key}\0${ct.key}`;
        let b = bundles.get(key);
        if (!b) {
            b = {
                sx: 0,
                sy: 0,
                c1x: 0,
                c1y: 0,
                c2x: 0,
                c2y: 0,
                tx: 0,
                ty: 0,
                cx: 0,
                cy: 0,
                _cs: cs,
                _ct: ct,
                srcKey: cs.key,
                tgtKey: ct.key,
                srcColor: cs.color,
                weight: 0,
                brokenCount: 0,
                isPeripheral: Boolean(cs.isPeripheral || ct.isPeripheral),
            };
            bundles.set(key, b);
        }
        b.weight += e.weight ?? 1;
        if (e.broken) b.brokenCount++;
    }
    const list = [...bundles.values()].sort((a, b) => b.weight - a.weight).slice(0, 260);
    for (const b of list) {
        const isBidir = bundles.has(`${b.tgtKey}\0${b.srcKey}`);
        populateHighwayCubic(b, b._cs, b._ct, isBidir);
        b._cs = b._ct = null;
    }
    state.bundledEdges = list;
    state.glEdgesVer++;
}

export function resolveCanvasFocusIds(rawFocusId) {
    const focusIds = new Set();
    if (!rawFocusId) return focusIds;
    if (state.nodeById.has(rawFocusId)) {
        focusIds.add(rawFocusId);
        return focusIds;
    }
    const wNode = state.wiringById.get(rawFocusId);
    if (!wNode) return focusIds;
    if (state.activeTab === VIEWER_TABS.SYMBOLS) {
        if (isFileNodeKind(wNode.kind)) {
            for (const s of state.fileSymbols.get(wNode.path) ?? []) if (state.nodeById.has(s.id)) focusIds.add(s.id);
        } else if (wNode.path && state.nodeById.has(wNode.path)) focusIds.add(wNode.path);
    } else if (state.activeTab === VIEWER_TABS.FILES) {
        const fNode = wNode.path ? state.wiringFileByPath?.get(wNode.path) : null;
        if (fNode && state.nodeById.has(fNode.id)) focusIds.add(fNode.id);
        else if (wNode.path && state.nodeById.has(wNode.path)) focusIds.add(wNode.path);
    }
    return focusIds;
}

let cachedFocusKey = "",
    cachedFocusResult = null;
export function invalidateFocusCache() {
    cachedFocusKey = "";
    cachedFocusResult = null;
}

function collectBfsDistances(focusIds, adjMap, maxLimit) {
    const dist = new Map();
    let frontier = [...focusIds];
    for (let hop = 1; hop <= maxLimit && frontier.length > 0; hop++) {
        const next = [];
        for (const id of frontier) {
            for (const nb of adjMap.get(id) ?? []) {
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

function resolveFocusState() {
    const sel = state.selectedId;
    const key = `${sel ?? ""}::${sel ? state.hopDepth : 1}::${state.activeTab}::${state.nodes.length}`;
    if (key === cachedFocusKey && cachedFocusResult) return cachedFocusResult;
    cachedFocusKey = key;
    const focusIds = sel ? resolveCanvasFocusIds(sel) : null;
    if (!focusIds?.size) {
        return (cachedFocusResult = {
            hasFocus: false,
            isPinned: false,
            focusIds: null,
            inSet: null,
            outSet: null,
            inDist: null,
            outDist: null,
        });
    }
    const maxLimit = Number.isFinite(state.hopDepth) ? state.hopDepth : 25;
    const inDist = collectBfsDistances(focusIds, state.adjIn, maxLimit);
    const outDist = collectBfsDistances(focusIds, state.adjOut, maxLimit);
    return (cachedFocusResult = {
        hasFocus: true,
        isPinned: true,
        focusIds,
        inSet: new Set(inDist.keys()),
        outSet: new Set(outDist.keys()),
        inDist,
        outDist,
    });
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

function stepScalar(obj, key, target, rate, snap) {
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

function stepThemeTransition(snap, reduceMotion, now) {
    const tt = state.themeTransition;
    if (!tt) return false;
    if (snap || reduceMotion) {
        state.themeTransition = null;
        return false;
    }
    const p = Math.min(1, Math.max(0, (now - tt.startTime) / Math.max(1, tt.duration)));
    tt.progress = p;
    if (p >= 1) {
        state.themeTransition = null;
        return false;
    }
    return true;
}

function stepHoverFade(snap, dt) {
    let moving = false;
    const inRate = snap ? 1 : 1 - Math.exp(-dt / 42),
        outRate = snap ? 1 : 1 - Math.exp(-dt / 36);
    if (state.hoveredId) state.lastHoveredId = state.hoveredId;
    const nTarget = state.hoveredId ? 1 : 0;
    if (stepScalar(state, "hoverNodeMix", nTarget, nTarget ? inRate : outRate, snap)) moving = true;
    else if (!state.hoveredId) state.lastHoveredId = null;

    if (state.hoveredClusterKey) state.lastHoveredClusterKey = state.hoveredClusterKey;
    const cTarget = state.hoveredClusterKey ? 1 : 0;
    if (stepScalar(state, "hoverClusterMix", cTarget, cTarget ? inRate : outRate, snap)) moving = true;
    else if (!state.hoveredClusterKey) state.lastHoveredClusterKey = null;
    return moving;
}

function stepEdgeReveal(snap, reduceMotion, now) {
    if (!state.edgeRevealStart) return false;
    if (snap || reduceMotion) {
        state.edgeRevealMix = 1;
        state.edgeRevealStart = 0;
        return false;
    }
    const raw = Math.min(1, Math.max(0, (now - state.edgeRevealStart) / 320));
    state.edgeRevealMix = 1 - (1 - raw) ** 3;
    if (raw >= 1) {
        state.edgeRevealMix = 1;
        state.edgeRevealStart = 0;
        return false;
    }
    return true;
}

function stepSpring1D(val, target, vel, omega, zeta, dtSec) {
    const half = dtSec * 0.5,
        k = omega * omega,
        c = 2 * zeta * omega;
    let x = val,
        v = vel;
    v += (-k * (x - target) - c * v) * half;
    x += v * half;
    v += (-k * (x - target) - c * v) * half;
    x += v * half;
    return [x, v];
}

function stepCameraSpring(snap, dt) {
    if (!state.camTarget.active) return false;
    const ct = state.camTarget;
    if (snap) {
        state.cam.x = ct.x;
        state.cam.y = ct.y;
        state.cam.k = ct.k;
        ct.vx = ct.vy = ct.vk = 0;
        ct.active = false;
        updateZoomHudReadout();
        return false;
    }
    const dtSec = Math.min(0.032, Math.max(0.004, dt * 0.001));
    const isFast = (ct.tau || 90) <= 50;
    const omega = isFast ? 28 : 13.5,
        zeta = isFast ? 0.99 : 0.94;
    const [nx, nvx] = stepSpring1D(state.cam.x, ct.x, ct.vx || 0, omega, zeta, dtSec);
    const [ny, nvy] = stepSpring1D(state.cam.y, ct.y, ct.vy || 0, omega, zeta, dtSec);
    const [nk, nvk] = stepSpring1D(state.cam.k, ct.k, ct.vk || 0, omega, zeta, dtSec);
    const settled =
        Math.abs(ct.x - nx) < 0.25 &&
        Math.abs(nvx) < 4 &&
        Math.abs(ct.y - ny) < 0.25 &&
        Math.abs(nvy) < 4 &&
        Math.abs(ct.k - nk) < 0.0005 &&
        Math.abs(nvk) < 0.01;
    if (settled) {
        state.cam.x = ct.x;
        state.cam.y = ct.y;
        state.cam.k = ct.k;
        ct.vx = ct.vy = ct.vk = 0;
        ct.active = false;
    } else {
        state.cam.x = nx;
        state.cam.y = ny;
        state.cam.k = Math.max(0.02, nk);
        ct.vx = nvx;
        ct.vy = nvy;
        ct.vk = nvk;
    }
    updateZoomHudReadout();
    return !settled;
}

function stepCameraAndEffects(snap, dt, now) {
    const selIdx = state.selectedId ? (state.nodeIndexById.get(state.selectedId) ?? -1) : -1;
    const selHasEdges = selIdx >= 0 && (state.nodeEdgeIndices[selIdx]?.length ?? 0) > 0;
    const hasPath = state.pathNodeIds.size > 0;
    const reduceMotion = prefersReducedMotion();
    const themeRunning = stepThemeTransition(snap, reduceMotion, now);
    const hoverRunning = stepHoverFade(snap, dt);
    const revealRunning = stepEdgeReveal(snap, reduceMotion, now);
    let flowRunning = false,
        ripplesRunning = false;

    if (!reduceMotion && hasPath) {
        state.flowPhase = (state.flowPhase + dt * 0.00046) % 1;
        state.flowIntensity = Math.min(0.95, (state.flowIntensity || 0) + dt * 0.0035);
        flowRunning = true;
    } else if (!reduceMotion && selHasEdges && now < state.flowUntil) {
        state.flowPhase = (state.flowPhase + dt * 0.0005) % 1;
        state.flowIntensity = Math.min(1, (state.flowUntil - now) / 650);
        flowRunning = true;
    } else state.flowIntensity = 0;

    if (reduceMotion) state.selectionRipples.length = 0;
    else if (state.selectionRipples.length > 0) {
        for (let i = state.selectionRipples.length - 1; i >= 0; i--) {
            if (now - state.selectionRipples[i].startTime >= state.selectionRipples[i].duration)
                state.selectionRipples.splice(i, 1);
        }
        ripplesRunning = state.selectionRipples.length > 0;
    }

    const camRunning = stepCameraSpring(snap, dt);
    state.ambientFlowOnly = Boolean(
        hasPath &&
            !reduceMotion &&
            now >= (state.pathFlowFastUntil || 0) &&
            !ripplesRunning &&
            !camRunning &&
            !themeRunning &&
            !hoverRunning &&
            !revealRunning,
    );
    return flowRunning || ripplesRunning || camRunning || themeRunning || hoverRunning || revealRunning;
}

function stepScaleSpring(soa, i, target, snap, dtSec) {
    if (snap) {
        soa.scaleOffset[i] = target;
        soa.scaleVel[i] = 0;
        return false;
    }
    if (soa.scaleOffset[i] === target && soa.scaleVel[i] === 0) return false;
    const nextVel = soa.scaleVel[i] + (-420 * (soa.scaleOffset[i] - target) - 22 * soa.scaleVel[i]) * dtSec;
    const nextScale = soa.scaleOffset[i] + nextVel * dtSec;
    if (Math.abs(nextScale - target) > 0.002 || Math.abs(nextVel) > 0.01) {
        soa.scaleOffset[i] = nextScale;
        soa.scaleVel[i] = nextVel;
        return true;
    }
    soa.scaleOffset[i] = target;
    soa.scaleVel[i] = 0;
    return false;
}

const nodeEv = {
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

function evalNodeMembership(n, fc) {
    const nid = n.id,
        hf = fc.hasFocus;
    nodeEv.isFocus = hf && fc.focusIds.has(nid);
    nodeEv.isIn = hf && fc.inSet.has(nid);
    nodeEv.isOut = hf && fc.outSet.has(nid);
    nodeEv.isNeighbor = nodeEv.isIn || nodeEv.isOut;
    nodeEv.hopIn = nodeEv.isIn ? (fc.inDist?.get(nid) ?? Infinity) : Infinity;
    nodeEv.hopOut = nodeEv.isOut ? (fc.outDist?.get(nid) ?? Infinity) : Infinity;
    nodeEv.minHop = Math.min(nodeEv.hopIn, nodeEv.hopOut);
    nodeEv.isSearchHit = fc.hasSearch && state.searchMatchIds.has(nid);
    nodeEv.isPathNode = fc.hasPath && state.pathNodeIds.has(nid);
    nodeEv.isCycleNode = fc.hasCycleMode && state.cycleNodeIds.has(nid);
    nodeEv.isBrokenNode = fc.hasBrokenMode && (n.isMissing || state.brokenNodeIds?.has(nid));
}

function computeBodyTarget(fc, ev) {
    if (fc.hasPath) return ev.isPathNode ? 1.0 : 0.15;
    if (fc.hasFocus) {
        if (ev.isFocus) return 1.0;
        if (ev.isNeighbor) return ev.minHop === 1 ? 0.96 : Math.max(0.6, 0.95 - (ev.minHop - 1) * 0.14);
        return ev.isSearchHit ? 0.78 : fc.focusPinned ? 0.18 : 0.48;
    }
    if (fc.hasSearch) return ev.isSearchHit ? 1.0 : 0.15;
    if (fc.hasBrokenMode) return ev.isBrokenNode ? 1.0 : 0.18;
    if (fc.hasCycleMode) return ev.isCycleNode ? 1.0 : 0.18;
    return 1.0;
}

function computeLabelTarget(fc, ev, mz, k) {
    if (ev.isFocus) return 1.0;
    if (fc.hasPath) return ev.isPathNode ? 1.0 : 0.04;
    if (fc.hasSearch) return ev.isSearchHit ? 0.98 : ev.isNeighbor ? 0.84 : 0.0;
    if (fc.hasBrokenMode) return ev.isBrokenNode ? 0.96 : 0.05;
    if (fc.hasCycleMode) return ev.isCycleNode ? 0.95 : 0.06;
    if (ev.isNeighbor) return ev.minHop === 1 ? 0.94 : Math.max(0.56, 0.92 - (ev.minHop - 1) * 0.15);
    const base = mz <= 0 ? 0.9 : smoothstep(mz, mz + 0.35, k) * 0.88;
    return fc.hasFocus ? base * (fc.focusPinned ? 0.12 : 0.38) : base;
}

function stepSingleNodeChannels(i, cfg) {
    const { soa, fc, k, snap, blend, dtSec } = cfg,
        ev = nodeEv;
    const scaleT = ev.isFocus ? 0.18 : ev.isNeighbor && ev.minHop === 1 ? 0.05 : 0.0;
    let vis = stepScaleSpring(soa, i, scaleT, snap, dtSec);
    vis = stepFloatArr(soa.renderAlpha, i, computeBodyTarget(fc, ev), blend, snap) || vis;
    const lbl = stepFloatArr(soa.labelAlpha, i, computeLabelTarget(fc, ev, soa.minZoomForLabel[i], k), blend, snap);
    vis = stepFloatArr(soa.focusMix, i, ev.isFocus || ev.isPathNode || ev.isSearchHit ? 1 : 0, blend, snap) || vis;
    vis = stepFloatArr(soa.inMix, i, !ev.isFocus && ev.isIn && ev.hopIn <= ev.hopOut ? 1 : 0, blend, snap) || vis;
    vis = stepFloatArr(soa.outMix, i, !ev.isFocus && ev.isOut && ev.hopOut < ev.hopIn ? 1 : 0, blend, snap) || vis;
    vis = stepFloatArr(soa.pathMix, i, ev.isPathNode ? 1 : 0, blend, snap) || vis;
    vis =
        stepFloatArr(soa.cycleMix, i, !ev.isPathNode && (ev.isCycleNode || ev.isBrokenNode) ? 1 : 0, blend, snap) ||
        vis;
    return (vis ? 2 : 0) | (vis || lbl ? 1 : 0);
}

function stepMorphNodeSpring(soa, nodes, i, snap, dtSec) {
    if (snap) {
        soa.x[i] = soa.targetX[i];
        soa.y[i] = soa.targetY[i];
        if (soa.velX) soa.velX[i] = 0;
        if (soa.velY) soa.velY[i] = 0;
        soa.hasTarget[i] = 0;
        nodes[i].targetX = undefined;
        nodes[i].targetY = undefined;
        return false;
    }
    const vx = soa.velX ? soa.velX[i] : 0,
        vy = soa.velY ? soa.velY[i] : 0;
    const [nx, nvx] = stepSpring1D(soa.x[i], soa.targetX[i], vx, 14.5, 0.96, dtSec);
    const [ny, nvy] = stepSpring1D(soa.y[i], soa.targetY[i], vy, 14.5, 0.96, dtSec);
    if (
        Math.abs(soa.targetX[i] - nx) < 0.25 &&
        Math.abs(nvx) < 4 &&
        Math.abs(soa.targetY[i] - ny) < 0.25 &&
        Math.abs(nvy) < 4
    ) {
        soa.x[i] = soa.targetX[i];
        soa.y[i] = soa.targetY[i];
        if (soa.velX) soa.velX[i] = 0;
        if (soa.velY) soa.velY[i] = 0;
        soa.hasTarget[i] = 0;
        nodes[i].targetX = undefined;
        nodes[i].targetY = undefined;
        return false;
    }
    soa.x[i] = nx;
    soa.y[i] = ny;
    if (soa.velX) soa.velX[i] = nvx;
    if (soa.velY) soa.velY[i] = nvy;
    return true;
}

function stepSoANodeVisuals(soa, fc, snap, blend, dtSec) {
    const N = soa.count,
        nodes = state.nodes;
    const cfg = { soa, fc, k: state.cam.k, snap, blend, dtSec };
    const checkMorph = state.isMorphingPositions;
    let channelsMoving = false,
        positionsMoved = false,
        stillMorphing = false,
        anyVisChanged = false;
    for (let i = 0; i < N; i++) {
        if (checkMorph && soa.hasTarget[i]) {
            positionsMoved = true;
            if (stepMorphNodeSpring(soa, nodes, i, snap, dtSec)) {
                stillMorphing = true;
                channelsMoving = true;
            }
        }
        evalNodeMembership(nodes[i], fc);
        const mask = stepSingleNodeChannels(i, cfg);
        if (mask & 2) anyVisChanged = true;
        if (mask & 1) channelsMoving = true;
    }
    if (positionsMoved) syncNodesPositionsFromSoA();
    if (anyVisChanged || snap) state.glNodesVisVer++;
    return { channelsMoving, positionsMoved, stillMorphing };
}

function resolveEdgeDirTargets(e, fc) {
    if (!fc.hasFocus || fc.hasPath) return [0, 0];
    const { focusIds, outSet, inSet, outDist, inDist } = fc;
    if (
        (focusIds.has(e.source) && focusIds.has(e.target)) ||
        ((focusIds.has(e.source) || outSet.has(e.source)) && outSet.has(e.target))
    ) {
        const hop = outDist?.get(e.target) ?? 1;
        return [hop <= 1 ? 1.0 : Math.max(0.55, 1.0 - (hop - 1) * 0.16), 0];
    }
    if (inSet.has(e.source) && (focusIds.has(e.target) || inSet.has(e.target))) {
        const hop = inDist?.get(e.source) ?? 1;
        return [0, hop <= 1 ? 1.0 : Math.max(0.55, 1.0 - (hop - 1) * 0.16)];
    }
    return [0, 0];
}

function stepSoAEdgeVisuals(soa, fc, snap, blend) {
    const edges = state.edges;
    let moved = false;
    for (let i = 0; i < soa.edgeCount; i++) {
        const e = edges[i],
            edgeKey = e.edgeKey ?? (e.edgeKey = `${e.source}→${e.target}`);
        const isPath = fc.hasPath && state.pathEdgeKeys.has(edgeKey);
        const isBroken =
            !fc.hasPath && fc.hasBrokenMode && ((soa.edgeFlags[i] & 8) !== 0 || e.broken || e.category === "broken");
        const isCycle = !fc.hasPath && !fc.hasBrokenMode && fc.hasCycleMode && state.cycleEdgeKeys.has(edgeKey);
        const [tOut, tIn] = resolveEdgeDirTargets(e, fc);
        moved = stepFloatArr(soa.edgePathMix, i, isPath ? 1 : 0, blend, snap) || moved;
        moved = stepFloatArr(soa.edgeCycleMix, i, isCycle ? 1 : 0, blend, snap) || moved;
        if (soa.edgeBrokenMix) moved = stepFloatArr(soa.edgeBrokenMix, i, isBroken ? 1 : 0, blend, snap) || moved;
        moved = stepFloatArr(soa.edgeOutMix, i, tOut, blend, snap) || moved;
        moved = stepFloatArr(soa.edgeInMix, i, tIn, blend, snap) || moved;
    }
    return moved;
}

const focusedHullKeysScratch = new Set();

function stepAllHullFocusChannels(focusIds, blend, snap) {
    const containers = state.clusterContainers;
    if (!containers?.length) return false;
    focusedHullKeysScratch.clear();
    if (focusIds?.size) {
        for (const fid of focusIds)
            for (const c of state.nodeById.get(fid)?._containers ?? []) focusedHullKeysScratch.add(c.key);
    }
    let moving = false,
        changed = false;
    for (const c of containers) {
        const prev = c.focusMix;
        if (stepScalar(c, "focusMix", focusedHullKeysScratch.has(c.key) ? 1.0 : 0, blend, snap)) {
            moving = true;
            changed = true;
        } else if (c.focusMix !== prev) changed = true;
        state.hullFocusByKey.set(c.key, c.focusMix);
    }
    if (changed || snap) state.glContainersVer++;
    return moving;
}

function syncMorphAndHulls(nodeStep, effectiveSnap) {
    if (nodeStep.stillMorphing) {
        state.isMorphingPositions = true;
        if (state.hullsDirty) rebuildClusterHulls();
        else updateClusterHullsFast();
    } else if (nodeStep.positionsMoved || state.isMorphingPositions) {
        state.isMorphingPositions = false;
        state.hullsDirty = true;
        buildSpatialQuadtree(state.nodes);
    }
    if (state.hullsDirty) rebuildClusterHulls();
    else if (nodeStep.channelsMoving || effectiveSnap) updateClusterHullsFast();
}

export function syncNodeVisualTargets(snap = false, dt = 16) {
    const effectiveSnap = snap || prefersReducedMotion();
    const effectsRunning = stepCameraAndEffects(effectiveSnap, dt, performance.now());
    if (
        !effectiveSnap &&
        !state.visualDirty &&
        state.channelsSettled &&
        !state.hullsDirty &&
        !state.isMorphingPositions
    )
        return effectsRunning;
    const soa = ensureSoABuffers();
    const { hasFocus, isPinned: focusPinned, focusIds, inSet, outSet, inDist, outDist } = resolveFocusState();
    const hasPath = state.pathNodeIds.size > 0,
        hasSearch = Boolean(state.search);
    const hasCycleMode = state.highlightCycles && state.cycleNodeIds.size > 0;
    const hasBrokenMode = state.activeTab === VIEWER_TABS.FILES && state.highlightBroken && state.brokenEdgeCount > 0;
    const isNeutral =
        !hasPath && !hasSearch && !hasCycleMode && !hasBrokenMode && !hasFocus && !state.isMorphingPositions;
    if (isNeutral && state.channelsAreNeutral && !effectiveSnap) {
        if (state.hullsDirty) rebuildClusterHulls();
        state.focusMix = 0;
        state.visualDirty = false;
        state.channelsSettled = true;
        return effectsRunning;
    }
    const fc = {
        hasPath,
        hasSearch,
        hasCycleMode,
        hasBrokenMode,
        hasFocus,
        focusPinned,
        focusIds,
        inSet,
        outSet,
        inDist,
        outDist,
    };
    const blend = effectiveSnap ? 1 : 1 - Math.exp(-dt / 95);
    const targetGlobal = hasPath || hasSearch || hasCycleMode || hasBrokenMode || (hasFocus && focusPinned) ? 1.0 : 0.0;
    let moving = stepScalar(state, "focusMix", targetGlobal, blend, effectiveSnap);
    const nodeStep = stepSoANodeVisuals(soa, fc, effectiveSnap, blend, Math.min(0.032, dt * 0.001));
    moving = nodeStep.channelsMoving || stepSoAEdgeVisuals(soa, fc, effectiveSnap, blend) || moving;
    syncMorphAndHulls(nodeStep, effectiveSnap);
    moving = stepAllHullFocusChannels(focusIds, blend, effectiveSnap) || moving;
    if (moving) state.ambientFlowOnly = false;
    state.channelsAreNeutral = isNeutral && !moving;
    state.visualDirty = false;
    state.channelsSettled = !moving;
    return moving || effectsRunning;
}
