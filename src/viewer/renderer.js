/**
 * Zoom-adaptive Canvas2D batched renderer with optional WebGL2 instanced fast-path
 * and automatic Canvas2D fallback if WebGL2 context is unavailable or lost.
 */
import {
  el,
  ctx,
  state,
  getCanvasTheme,
  getLruMap,
  setLruMap,
  MAX_LABEL_WIDTH_CACHE,
  smoothstep,
  ensureSoABuffers,
} from "./state.js";
import { buildSpatialQuadtree, rebuildClusterHulls } from "./spatial.js";
import { buildBundledEdges } from "./lod.js";

const labelWidthCache = new Map();

export function measureCachedLabelWidth(text, fontSize, weight = 600) {
  if (!text) return 0;
  const key = `${weight}:${text}`;
  let baseW = getLruMap(labelWidthCache, key);
  if (baseW === undefined) {
    ctx.save();
    ctx.font = `${weight} 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    baseW = ctx.measureText(text).width;
    ctx.restore();
    setLruMap(labelWidthCache, key, baseW, MAX_LABEL_WIDTH_CACHE);
  }
  return baseW * (fontSize / 11);
}

// Optional WebGL2 instanced node/edge pass with safe automatic Canvas2D fallback
const glState = {
  initialized: false,
  available: false,
  lost: false,
  gl: null,
};

export function initOptionalWebGL2Pass() {
  if (glState.initialized) return glState.available && !glState.lost;
  glState.initialized = true;
  const canvas = el.glCanvas;
  if (!canvas || typeof canvas.getContext !== "function") return false;
  try {
    const gl = canvas.getContext("webgl2", { antialias: true, alpha: true, powerPreference: "high-performance" });
    if (!gl) return false;
    canvas.addEventListener("webglcontextlost", (ev) => {
      ev.preventDefault();
      glState.lost = true;
      canvas.classList.add("hidden");
    });
    canvas.addEventListener("webglcontextrestored", () => {
      glState.lost = false;
    });
    glState.gl = gl;
    glState.available = true;
    return true;
  } catch {
    glState.available = false;
    return false;
  }
}

function drawWorldGrid(viewMinX, viewMaxX, viewMinY, viewMaxY, k) {
  if (k <= 0.28) return;
  let gridStep = k < 0.72 ? 96 : 48;
  while (gridStep * k < 32) gridStep *= 2;
  const gridAlpha = smoothstep(0.28, 0.65, k) * 0.14 * (1 - state.focusMix * 0.35);
  if (gridAlpha <= 0.01) return;

  const startX = Math.floor(viewMinX / gridStep) * gridStep;
  const endX = Math.ceil(viewMaxX / gridStep) * gridStep;
  const startY = Math.floor(viewMinY / gridStep) * gridStep;
  const endY = Math.ceil(viewMaxY / gridStep) * gridStep;
  const dotR = Math.max(0.7, 1.05 / Math.sqrt(k));

  ctx.fillStyle = getCanvasTheme().gridDot;
  ctx.globalAlpha = gridAlpha;
  ctx.beginPath();
  for (let x = startX; x <= endX; x += gridStep) {
    for (let y = startY; y <= endY; y += gridStep) {
      ctx.moveTo(x + dotR, y);
      ctx.arc(x, y, dotR, 0, Math.PI * 2);
    }
  }
  ctx.fill();
}

function drawRoundedPill(x, y, w, h, r) {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function appendSmoothHullSubpath(pts) {
  const len = pts.length;
  if (len < 3) return;
  const last = pts[len - 1];
  const first = pts[0];
  ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
  for (let j = 0; j < len; j++) {
    const curr = pts[j];
    const next = pts[(j + 1) % len];
    ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5);
  }
  ctx.closePath();
}

const restingHullBuckets = new Map();
const activeHullsScratch = [];
const headerHullsScratch = [];

function partitionVisibleClusterHulls(hulls, viewMinX, viewMaxX, viewMinY, viewMaxY, k, isSymbols, labelZoomFade) {
  for (const bucket of restingHullBuckets.values()) bucket.length = 0;
  activeHullsScratch.length = 0;
  headerHullsScratch.length = 0;
  for (const h of hulls) {
    h.headerBox = null;
    if (h.maxX < viewMinX || h.minX > viewMaxX || h.maxY < viewMinY || h.minY > viewMaxY) continue;
    const screenHullW = (h.maxX - h.minX) * k;
    const baseAlpha = h.alpha ?? 1;
    if (screenHullW < 14 || baseAlpha <= 0.02) continue;
    const fMix = h.focusMix ?? 0;
    const isHoveredHull = state.hoveredClusterKey === h.key;
    if (fMix <= 0.01 && !isHoveredHull) {
      let bucket = restingHullBuckets.get(h.color);
      if (!bucket) restingHullBuckets.set(h.color, (bucket = []));
      if (bucket.length === 0 || Math.abs(baseAlpha - (bucket[0].alpha ?? 1)) < 0.02) bucket.push(h);
      else activeHullsScratch.push(h);
    } else {
      activeHullsScratch.push(h);
    }
    if (isSymbols && fMix < 0.1 && !isHoveredHull && (k < 0.35 || screenHullW < 56)) continue;
    const textAlpha = (labelZoomFade * 0.74 + fMix * Math.max(0.28, 0.94 - labelZoomFade * 0.68)) * baseAlpha;
    if (textAlpha > 0.05) { h._textAlpha = textAlpha; headerHullsScratch.push(h); }
  }
}

function drawClusterHullHeaderPills(headerFontSize, invSqrtK) {
  const theme = getCanvasTheme();
  const maxHeaderPills = Math.min(headerHullsScratch.length, 48);
  for (let i = 0; i < maxHeaderPills; i++) {
    const h = headerHullsScratch[i];
    const fMix = h.focusMix ?? 0;
    const isHoveredHull = state.hoveredClusterKey === h.key;
    const textAlpha = h._textAlpha;
    const textW = measureCachedLabelWidth(h.label, headerFontSize, 600);
    const padX = 6.5 * invSqrtK, padY = 2.6 * invSqrtK;
    const pillW = textW + padX * 2, pillH = headerFontSize + padY * 2;
    const pillX = h.labelX - pillW * 0.5, pillY = h.minY - pillH - 2 * invSqrtK;
    h.headerBox = { minX: pillX, maxX: pillX + pillW, minY: pillY, maxY: pillY + pillH };
    ctx.globalAlpha = textAlpha * (0.76 + fMix * 0.22);
    ctx.fillStyle = isHoveredHull ? theme.hullHoverBg : theme.hullBg;
    drawRoundedPill(pillX, pillY, pillW, pillH, 999);
    ctx.fill();
    ctx.globalAlpha = textAlpha * (0.35 + fMix * 0.55);
    ctx.strokeStyle = h.color;
    ctx.lineWidth = (isHoveredHull ? 1.35 : 0.95) * invSqrtK;
    ctx.stroke();
    ctx.globalAlpha = Math.min(1, textAlpha * 1.12);
    ctx.fillStyle = isHoveredHull ? theme.hullHoverText : h.color;
    ctx.fillText(h.label, h.labelX, pillY + pillH * 0.52);
  }
}

function drawClusterHulls(viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK) {
  if (state.hullsDirty && state.hullGroups.length <= 250) rebuildClusterHulls();
  const hulls = state.clusterHulls;
  if (!hulls.length || (k < 0.3 && hulls.length > 120)) return;
  const isSymbols = state.activeTab === "symbols";
  const labelZoomFade = smoothstep(isSymbols ? 0.32 : 0.18, isSymbols ? 0.58 : 0.44, k) * (1 - smoothstep(1.75, 2.55, k));
  const headerFontSize = Math.max(9.5, Math.min(13, 10.6 / Math.pow(k, 0.35)));
  ctx.font = `600 ${headerFontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.lineJoin = "round";
  partitionVisibleClusterHulls(hulls, viewMinX, viewMaxX, viewMinY, viewMaxY, k, isSymbols, labelZoomFade);
  ctx.lineWidth = 1.1 * invSqrtK;
  for (const [color, bucket] of restingHullBuckets) {
    if (bucket.length === 0) continue;
    const baseAlpha = bucket[0].alpha ?? 1;
    ctx.beginPath();
    for (const b of bucket) appendSmoothHullSubpath(b.hull);
    ctx.fillStyle = color; ctx.globalAlpha = 0.036 * baseAlpha; ctx.fill();
    ctx.strokeStyle = color; ctx.globalAlpha = 0.14 * baseAlpha; ctx.stroke();
  }
  for (const h of activeHullsScratch) {
    const fMix = h.focusMix ?? 0, baseAlpha = h.alpha ?? 1;
    ctx.beginPath();
    appendSmoothHullSubpath(h.hull);
    ctx.fillStyle = h.color; ctx.globalAlpha = (0.036 + fMix * 0.068) * baseAlpha; ctx.fill();
    ctx.strokeStyle = h.color; ctx.lineWidth = (1.1 + fMix * 0.75) * invSqrtK; ctx.globalAlpha = (0.14 + fMix * 0.28) * baseAlpha; ctx.stroke();
  }
  drawClusterHullHeaderPills(headerFontSize, invSqrtK);
}

function solveBezierCircleParam(sx, sy, cx, cy, tx, ty, centerX, centerY, targetR, fromEnd) {
  const tanX = fromEnd ? tx - cx : cx - sx;
  const tanY = fromEnd ? ty - cy : cy - sy;
  const tanSpeed = 2 * (Math.sqrt(tanX * tanX + tanY * tanY) || 1);
  let u = fromEnd
    ? Math.max(0.05, Math.min(0.996, 1 - targetR / tanSpeed))
    : Math.max(0.004, Math.min(0.95, targetR / tanSpeed));

  if (state.isMorphingPositions) return u;

  const inv = 1 - u;
  const bx = inv * inv * sx + 2 * inv * u * cx + u * u * tx;
  const by = inv * inv * sy + 2 * inv * u * cy + u * u * ty;
  const rx = bx - centerX;
  const ry = by - centerY;
  const r = Math.sqrt(rx * rx + ry * ry) || 0.0001;
  const err = r - targetR;
  if (Math.abs(err) >= 0.02) {
    const dBx = 2 * inv * (cx - sx) + 2 * u * (tx - cx);
    const dBy = 2 * inv * (cy - sy) + 2 * u * (ty - cy);
    const drDu = (rx * dBx + ry * dBy) / r;
    if (Math.abs(drDu) >= 0.001) {
      u = Math.max(0.004, Math.min(0.996, u - err / drDu));
    }
  }
  return u;
}

function computeSingleEdgeClipped(e, sIdx, tIdx, soa, arrowLen) {
  const sx0 = soa.x[sIdx];
  const sy0 = soa.y[sIdx];
  const tx0 = soa.x[tIdx];
  const ty0 = soa.y[tIdx];
  const dx = tx0 - sx0;
  const dy = ty0 - sy0;
  const dist = Math.sqrt(dx * dx + dy * dy) || 1;
  const invDist = 1 / dist;
  const isBidir = (soa.edgeFlags[e._idx ?? 0] & 4) !== 0;
  const offset = isBidir
    ? Math.min(20, Math.max(6.5, dist * 0.105))
    : Math.min(14, Math.max(3.5, dist * 0.062));
  const cx = (sx0 + tx0) * 0.5 - dy * invDist * offset;
  const cy = (sy0 + ty0) * 0.5 + dx * invDist * offset;

  const sOuterR = soa.outerR[sIdx];
  const tOuterR = soa.outerR[tIdx];
  const u0 = solveBezierCircleParam(sx0, sy0, cx, cy, tx0, ty0, sx0, sy0, sOuterR, false);
  const uTip = solveBezierCircleParam(sx0, sy0, cx, cy, tx0, ty0, tx0, ty0, tOuterR, true);

  const invTip = 1 - uTip;
  const tipX = invTip * invTip * sx0 + 2 * invTip * uTip * cx + uTip * uTip * tx0;
  const tipY = invTip * invTip * sy0 + 2 * invTip * uTip * cy + uTip * uTip * ty0;
  const dTipX = 2 * invTip * (cx - sx0) + 2 * uTip * (tx0 - cx);
  const dTipY = 2 * invTip * (cy - sy0) + 2 * uTip * (ty0 - cy);
  const tipSpeed = Math.sqrt(dTipX * dTipX + dTipY * dTipY) || 1;

  const hasArrow = dist > sOuterR + tOuterR + arrowLen * 0.75 && uTip > u0 + 0.03;
  const u1 = hasArrow ? Math.max(u0 + 0.01, uTip - (arrowLen * 0.80) / tipSpeed) : Math.max(u0 + 0.01, uTip);

  const inv0 = 1 - u0;
  const sx = inv0 * inv0 * sx0 + 2 * inv0 * u0 * cx + u0 * u0 * tx0;
  const sy = inv0 * inv0 * sy0 + 2 * inv0 * u0 * cy + u0 * u0 * ty0;
  const inv1 = 1 - u1;
  const bx = inv1 * inv1 * sx0 + 2 * inv1 * u1 * cx + u1 * u1 * tx0;
  const by = inv1 * inv1 * sy0 + 2 * inv1 * u1 * cy + u1 * u1 * ty0;

  const scx = inv0 * inv1 * sx0 + (u0 + u1 - 2 * u0 * u1) * cx + u0 * u1 * tx0;
  const scy = inv0 * inv1 * sy0 + (u0 + u1 - 2 * u0 * u1) * cy + u0 * u1 * ty0;

  let ux = tipX - bx;
  let uy = tipY - by;
  const secDist = Math.sqrt(ux * ux + uy * uy);
  if (secDist > 0.001) {
    ux /= secDist;
    uy /= secDist;
  } else {
    ux = dTipX / tipSpeed;
    uy = dTipY / tipSpeed;
  }

  e._cx = cx;
  e._cy = cy;
  e._dist = dist;
  e._sx = sx;
  e._sy = sy;
  e._scx = scx;
  e._scy = scy;
  e._bx = bx;
  e._by = by;
  e._tipX = tipX;
  e._tipY = tipY;
  e._ux = ux;
  e._uy = uy;
  e._uStart = u0;
  e._uTip = uTip;
  e._hasArrow = hasArrow;
}

function appendCurveArrowhead(e, arrowLen) {
  if (!e._hasArrow) return;
  const ax = e._tipX;
  const ay = e._tipY;
  const ux = e._ux;
  const uy = e._uy;
  const wing = arrowLen * 0.46;
  const notch = arrowLen * 0.82;
  ctx.moveTo(ax, ay);
  ctx.lineTo(ax - ux * arrowLen - uy * wing, ay - uy * arrowLen + ux * wing);
  ctx.lineTo(ax - ux * notch, ay - uy * notch);
  ctx.lineTo(ax - ux * arrowLen + uy * wing, ay - uy * arrowLen - ux * wing);
  ctx.closePath();
}

const activeEdgeIdxScratch = [];
const bgHeavyEdgeIdxScratch = [];
const bgArrowEdgeScratch = [];
const visibleNodeIdxScratch = [];
const macroNodeIdxScratch = [];
const restingColorBuckets = new Map();
const featuredIdxScratch = [];
const restingLabelIdxScratch = [];
const activeLabelIdxScratch = [];
const severeHealthIdxScratch = [];
const warnHealthIdxScratch = [];

function drawBundledMacroEdges(viewMinX, viewMaxX, viewMinY, viewMaxY, theme, invSqrtK, bgEdgeAlpha) {
  if (state.bundledEdges.length === 0) buildBundledEdges();
  const bundles = state.bundledEdges;
  if (bundles.length === 0) return;
  ctx.beginPath();
  for (let i = 0; i < bundles.length; i++) {
    const b = bundles[i];
    if (
      (b.sx < viewMinX && b.tx < viewMinX && b.cx < viewMinX) ||
      (b.sx > viewMaxX && b.tx > viewMaxX && b.cx > viewMaxX) ||
      (b.sy < viewMinY && b.ty < viewMinY && b.cy < viewMinY) ||
      (b.sy > viewMaxY && b.ty > viewMaxY && b.cy > viewMaxY)
    ) {
      continue;
    }
    ctx.moveTo(b.sx, b.sy);
    ctx.quadraticCurveTo(b.cx, b.cy, b.tx, b.ty);
  }
  ctx.strokeStyle = theme.edgeBase;
  ctx.lineWidth = 1.15 * invSqrtK;
  ctx.globalAlpha = bgEdgeAlpha * 0.85;
  ctx.stroke();
}

function flushBackgroundEdgeBatches(soa, theme, invSqrtK, arrowLen, bgEdgeAlpha) {
  const xs = soa.x, ys = soa.y, eSrc = soa.edgeSrcIdx, eTgt = soa.edgeTgtIdx;
  if (bgHeavyEdgeIdxScratch.length > 0) {
    ctx.beginPath();
    for (const i of bgHeavyEdgeIdxScratch) {
      ctx.moveTo(xs[eSrc[i]], ys[eSrc[i]]);
      ctx.lineTo(xs[eTgt[i]], ys[eTgt[i]]);
    }
    ctx.strokeStyle = theme.edgeHeavy;
    ctx.lineWidth = 1.3 * invSqrtK;
    ctx.globalAlpha = Math.min(0.52, bgEdgeAlpha * 1.18);
    ctx.stroke();
  }
  if (bgArrowEdgeScratch.length > 0) {
    ctx.beginPath();
    for (const e of bgArrowEdgeScratch) appendCurveArrowhead(e, arrowLen);
    ctx.fillStyle = theme.edgeHeavy;
    ctx.globalAlpha = Math.min(0.55, bgEdgeAlpha * 1.15);
    ctx.fill();
  }
}

function drawVisibleEdgesLOD(soa, viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, arrowLen, bgEdgeAlpha, drawBgArrows) {
  activeEdgeIdxScratch.length = 0; bgHeavyEdgeIdxScratch.length = 0; bgArrowEdgeScratch.length = 0;
  const theme = getCanvasTheme();
  const M = soa.edgeCount, xs = soa.x, ys = soa.y, eSrc = soa.edgeSrcIdx, eTgt = soa.edgeTgtIdx, eWeight = soa.edgeWeight;
  if (M > 2500 && k < 0.72 && state.channelsAreNeutral) {
    drawBundledMacroEdges(viewMinX, viewMaxX, viewMinY, viewMaxY, theme, invSqrtK, bgEdgeAlpha);
    return;
  }
  const maxBgEdges = M > 3000 ? 1500 : M;
  const minScreenEdgeLen2 = k < 0.85 ? (3.0 / k) * (3.0 / k) : 0;
  const stride = M > 4000 && k < 1.0 ? Math.max(1, Math.floor(M / 2500)) : 1;
  let bgDrawn = 0;
  ctx.beginPath();
  for (let i = 0; i < M; i++) {
    const sIdx = eSrc[i], tIdx = eTgt[i];
    if (sIdx < 0 || tIdx < 0) continue;
    const sx = xs[sIdx], sy = ys[sIdx], tx = xs[tIdx], ty = ys[tIdx];
    if ((sx < viewMinX && tx < viewMinX) || (sx > viewMaxX && tx > viewMaxX) || (sy < viewMinY && ty < viewMinY) || (sy > viewMaxY && ty > viewMaxY)) continue;
    const maxCh = Math.max(soa.edgePathMix[i], soa.edgeCycleMix[i], soa.edgeOutMix[i], soa.edgeInMix[i], soa.edgeHoverMix[i]);
    if (maxCh > 0.01) activeEdgeIdxScratch.push(i);
    if (maxCh >= 0.96 || (stride > 1 && (i % stride) !== 0) || bgDrawn >= maxBgEdges) continue;
    const dx = tx - sx, dy = ty - sy, d2 = dx * dx + dy * dy;
    if (d2 < minScreenEdgeLen2) continue;
    bgDrawn++;
    if (eWeight[i] > 1) { bgHeavyEdgeIdxScratch.push(i); continue; }
    if (k < 0.65 && !drawBgArrows) { ctx.moveTo(sx, sy); ctx.lineTo(tx, ty); continue; }
    const dist = Math.sqrt(d2) || 1, off = Math.min(12, Math.max(3, dist * 0.055));
    ctx.moveTo(sx, sy);
    ctx.quadraticCurveTo((sx + tx) * 0.5 - (dy / dist) * off, (sy + ty) * 0.5 + (dx / dist) * off, tx, ty);
    if (drawBgArrows && maxCh <= 0.35 && dist * k > 18 && bgArrowEdgeScratch.length < 320) {
      const e = state.edges[i]; e._idx = i;
      computeSingleEdgeClipped(e, sIdx, tIdx, soa, arrowLen);
      bgArrowEdgeScratch.push(e);
    }
  }
  ctx.strokeStyle = theme.edgeBase; ctx.lineWidth = 1.0 * invSqrtK; ctx.globalAlpha = bgEdgeAlpha; ctx.stroke();
  flushBackgroundEdgeBatches(soa, theme, invSqrtK, arrowLen, bgEdgeAlpha);
}

function strokeHighlightedEdge(i, mix, color, widthBoost, drawFlow, arrowLen, invSqrtK, soa) {
  if (mix <= 0.01) return;
  const sIdx = soa.edgeSrcIdx[i];
  const tIdx = soa.edgeTgtIdx[i];
  if (sIdx < 0 || tIdx < 0) return;
  const endAlpha = Math.min(soa.renderAlpha[sIdx], soa.renderAlpha[tIdx]);
  const alpha = mix * 0.94 * endAlpha;
  if (alpha <= 0.01) return;

  const e = state.edges[i];
  e._idx = i;
  const activeArrowLen = arrowLen * (1.02 + mix * 0.14);
  computeSingleEdgeClipped(e, sIdx, tIdx, soa, activeArrowLen);

  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.min(3.4, (1.22 + Math.log2(soa.edgeWeight[i] + 1) * 0.42) * (0.88 + mix * 0.24) * widthBoost) * invSqrtK;

  ctx.beginPath();
  ctx.moveTo(e._sx, e._sy);
  ctx.quadraticCurveTo(e._scx, e._scy, e._bx, e._by);
  ctx.stroke();

  if (e._hasArrow) {
    ctx.beginPath();
    appendCurveArrowhead(e, activeArrowLen);
    ctx.fill();

    if (drawFlow && mix > 0.15 && state.flowIntensity > 0.01) {
      const pulseCount = e._dist > 110 ? 2 : 1;
      const dotR = Math.min(3.4, Math.max(1.8, 2.35 * invSqrtK));
      const uSpan = Math.max(0.05, e._uTip - e._uStart);
      const sx = soa.x[sIdx];
      const sy = soa.y[sIdx];
      const tx = soa.x[tIdx];
      const ty = soa.y[tIdx];
      for (let p = 0; p < pulseCount; p++) {
        const rawT = (state.flowPhase + p * (1 / pulseCount)) % 1;
        const u = e._uStart + rawT * uSpan;
        const invU = 1 - u;
        const px = invU * invU * sx + 2 * invU * u * e._cx + u * u * tx;
        const py = invU * invU * sy + 2 * invU * u * e._cy + u * u * ty;
        const edgeFade = Math.sin(rawT * Math.PI) * state.flowIntensity;

        ctx.globalAlpha = alpha * edgeFade * 0.36;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(px, py, dotR * 2.1, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = alpha * edgeFade * 0.95;
        ctx.fillStyle = getCanvasTheme().flowCore;
        ctx.beginPath();
        ctx.arc(px, py, dotR * 0.85, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

function drawSelectionRipple(rip, now, theme, invSqrtK) {
  const n = rip.node;
  if (!n) return;
  const p = Math.min(1, Math.max(0, (now - rip.startTime) / rip.duration));
  const easeOut = 1 - Math.pow(1 - p, 3);
  const alpha1 = (1 - p) * 0.62;
  if (alpha1 > 0.01) {
    ctx.globalAlpha = alpha1; ctx.strokeStyle = rip.color; ctx.lineWidth = (2.1 - p * 1.2) * invSqrtK;
    ctx.beginPath(); ctx.arc(n.x, n.y, n.radius + easeOut * 38 * invSqrtK, 0, Math.PI * 2); ctx.stroke();
  }
  if (p <= 0.16) return;
  const p2 = (p - 0.16) / 0.84;
  ctx.globalAlpha = (1 - p2) * 0.42; ctx.strokeStyle = theme.rippleInner; ctx.lineWidth = 1.2 * invSqrtK;
  ctx.beginPath(); ctx.arc(n.x, n.y, n.radius + (1 - Math.pow(1 - p2, 3)) * 24 * invSqrtK, 0, Math.PI * 2); ctx.stroke();
}

function drawActiveEdgesAndRipples(soa, arrowLen, invSqrtK) {
  const flowActive = state.flowIntensity > 0.01 && (Boolean(state.selectedId) || state.pathNodeIds.size > 0);
  const theme = getCanvasTheme();
  for (const i of activeEdgeIdxScratch) {
    const e = state.edges[i];
    if (soa.edgeHoverMix[i] > 0.01) strokeHighlightedEdge(i, soa.edgeHoverMix[i], e.source === state.hoveredId ? "#fbbf24" : "#7dd3fc", 1.0, false, arrowLen, invSqrtK, soa);
    if (soa.edgeInMix[i] > 0.01) strokeHighlightedEdge(i, soa.edgeInMix[i], "#38bdf8", 1.05, flowActive, arrowLen, invSqrtK, soa);
    if (soa.edgeOutMix[i] > 0.01) strokeHighlightedEdge(i, soa.edgeOutMix[i], "#f59e0b", 1.05, flowActive, arrowLen, invSqrtK, soa);
    if (soa.edgeCycleMix[i] > 0.01) strokeHighlightedEdge(i, soa.edgeCycleMix[i], "#f43f5e", 1.2, false, arrowLen, invSqrtK, soa);
    if (soa.edgePathMix[i] > 0.01) strokeHighlightedEdge(i, soa.edgePathMix[i], "#34d399", 1.35, flowActive, arrowLen, invSqrtK, soa);
  }
  if (state.selectionRipples.length === 0) return;
  const now = performance.now();
  for (const rip of state.selectionRipples) drawSelectionRipple(rip, now, theme, invSqrtK);
}

function drawBatchedHealthRingsSoA(idxList, strokeColor, invSqrtK, soa) {
  if (idxList.length === 0) return;
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 1.35 * invSqrtK;
  const ringPad = 2.2 * invSqrtK;
  const xs = soa.x;
  const ys = soa.y;
  const drawR = soa.drawR;
  ctx.beginPath();
  for (let j = 0; j < idxList.length; j++) {
    const i = idxList[j];
    const r = drawR[i] + ringPad;
    ctx.moveTo(xs[i] + r, ys[i]);
    ctx.arc(xs[i], ys[i], r, 0, Math.PI * 2);
  }
  ctx.stroke();
}

function classifyVisibleNodeForDraw(i, isMacro, soa, k, invSqrtK) {
  const bodyAlpha = soa.renderAlpha[i];
  if (bodyAlpha <= 0.01) return;
  const fm = soa.focusMix[i], hm = soa.hoverMix[i], pm = soa.pathMix[i], cm = soa.cycleMix[i];
  const lift = Math.max(fm, hm * 0.75, pm);
  const dr = Math.max(3, soa.radius[i] * (1 + soa.scaleOffset[i]) + lift * 1.15) * (isMacro ? 1.45 : 1);
  soa.drawR[i] = dr;
  soa.outerR[i] = dr + (0.65 + lift * 0.55) * invSqrtK;
  const haloMix = Math.max(pm, fm, hm * 0.85, cm * 0.75);
  const roleMix = Math.max(pm, fm, hm, cm, soa.inMix[i], soa.outMix[i]);
  const isHub = (soa.flags[i] & 1) !== 0;
  if (haloMix > 0.02 || roleMix > 0.02 || isHub) {
    featuredIdxScratch.push(i);
  } else {
    const ci = soa.colorIdx[i];
    let bucket = restingColorBuckets.get(ci);
    if (!bucket) restingColorBuckets.set(ci, (bucket = []));
    if (bucket.length > 0 && Math.abs(bodyAlpha - soa.renderAlpha[bucket[0]]) >= 0.02) {
      featuredIdxScratch.push(i);
    } else {
      bucket.push(i);
      if (bodyAlpha > 0.3) {
        if (soa.flags[i] & 2) severeHealthIdxScratch.push(i);
        else if (soa.flags[i] & 4) warnHealthIdxScratch.push(i);
      }
    }
  }
  if (soa.labelAlpha[i] > 0.02 || isHub) {
    if (Math.max(fm, hm, pm) > 0.06 || isHub) activeLabelIdxScratch.push(i);
    else if (k >= soa.minZoomForLabel[i] && restingLabelIdxScratch.length < 120) restingLabelIdxScratch.push(i);
  }
}

function drawRestingNodeBuckets(soa, theme, k, invSqrtK, isDenseSymbols) {
  const { x: xs, y: ys, drawR, renderAlpha, paletteColors: palette } = soa;
  const drawStroke = k > 0.35;
  const drawRestingSpecular = !isDenseSymbols && k > 0.55;
  ctx.lineWidth = 1.15 * invSqrtK;
  ctx.strokeStyle = theme.nodeStroke;
  for (const [ci, bucket] of restingColorBuckets) {
    if (bucket.length === 0) continue;
    const groupAlpha = renderAlpha[bucket[0]];
    ctx.globalAlpha = groupAlpha;
    ctx.fillStyle = palette[ci] ?? "#5b73e8";
    ctx.beginPath();
    for (const i of bucket) { const r = drawR[i]; ctx.moveTo(xs[i] + r, ys[i]); ctx.arc(xs[i], ys[i], r, 0, Math.PI * 2); }
    ctx.fill();
    if (drawStroke) ctx.stroke();
    if (!drawRestingSpecular) continue;
    ctx.globalAlpha = groupAlpha * 0.20;
    ctx.fillStyle = theme.specular;
    ctx.beginPath();
    for (const i of bucket) {
      const r = drawR[i];
      if (r * k <= 4) continue;
      ctx.moveTo(xs[i] - r * 0.24 + r * 0.46, ys[i] - r * 0.24);
      ctx.arc(xs[i] - r * 0.24, ys[i] - r * 0.24, r * 0.46, 0, Math.PI * 2);
    }
    ctx.fill();
  }
}

function drawFeaturedNodeItem(i, soa, theme, k, invSqrtK) {
  const { x: xs, y: ys, drawR, renderAlpha, focusMix, hoverMix, inMix, outMix, pathMix, cycleMix, flags, colorIdx, paletteColors } = soa;
  const bodyAlpha = renderAlpha[i], fm = focusMix[i], hm = hoverMix[i], im = inMix[i], om = outMix[i], pm = pathMix[i], cm = cycleMix[i];
  const dr = drawR[i], color = paletteColors[colorIdx[i]] ?? "#5b73e8", activeLift = Math.max(fm, hm * 0.75, pm);
  if ((flags[i] & 1) && bodyAlpha > 0.35) {
    ctx.globalAlpha = bodyAlpha * (0.22 + fm * 0.25); ctx.strokeStyle = color; ctx.lineWidth = 1.05 * invSqrtK;
    ctx.beginPath(); ctx.arc(xs[i], ys[i], dr + 3.2 * invSqrtK, 0, Math.PI * 2); ctx.stroke();
  }
  if (bodyAlpha > 0.3 && (flags[i] & 6)) {
    ctx.globalAlpha = bodyAlpha * 0.82; ctx.strokeStyle = (flags[i] & 2) ? theme.healthSevere : theme.healthWarn; ctx.lineWidth = 1.35 * invSqrtK;
    ctx.beginPath(); ctx.arc(xs[i], ys[i], dr + 2.2 * invSqrtK, 0, Math.PI * 2); ctx.stroke();
  }
  const haloMix = Math.max(pm, fm, hm * 0.85, cm * 0.75);
  if (haloMix > 0.02) {
    const haloColor = pm >= fm && pm >= hm && pm > 0.1 ? "#34d399" : cm > fm && cm > hm && cm > 0.1 ? "#f43f5e" : fm >= hm ? color : theme.haloHover;
    ctx.globalAlpha = bodyAlpha * haloMix * 0.26; ctx.fillStyle = haloColor;
    ctx.beginPath(); ctx.arc(xs[i], ys[i], dr + (3.6 + haloMix * 2.8) * invSqrtK, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = bodyAlpha; ctx.beginPath(); ctx.arc(xs[i], ys[i], dr, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
  if (k > 0.42 && dr > 5) {
    ctx.globalAlpha = bodyAlpha * 0.22; ctx.fillStyle = theme.specular;
    ctx.beginPath(); ctx.arc(xs[i] - dr * 0.24, ys[i] - dr * 0.24, dr * 0.46, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = bodyAlpha; ctx.lineWidth = (1.15 + activeLift * 1.1) * invSqrtK; ctx.strokeStyle = theme.nodeStroke;
  ctx.beginPath(); ctx.arc(xs[i], ys[i], dr, 0, Math.PI * 2); ctx.stroke();
  const roleMix = Math.max(pm, fm, hm, cm, im, om);
  if (roleMix > 0.02) {
    ctx.globalAlpha = bodyAlpha * roleMix;
    ctx.strokeStyle = pm >= roleMix - 0.01 ? "#34d399" : (fm >= roleMix - 0.01 || hm >= roleMix - 0.01) ? theme.activeRingFocus : cm >= roleMix - 0.01 ? "#f43f5e" : im >= om ? "#38bdf8" : "#f59e0b";
    ctx.stroke();
  }
}

function drawVisibleNodeLabels(soa, theme, k, invSqrtK) {
  const { x: xs, y: ys, drawR, renderAlpha, labelAlpha, focusMix, hoverMix, pathMix } = soa;
  ctx.textAlign = "center"; ctx.textBaseline = "top";
  const baseFontSize = Math.max(9.5, Math.min(12.5, 10.8 / Math.pow(k, 0.35)));
  const nodes = state.nodes;
  if (restingLabelIdxScratch.length > 0) {
    ctx.font = `500 ${baseFontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.fillStyle = theme.labelText;
    const yOffset = 4.5 * invSqrtK;
    for (const i of restingLabelIdxScratch) {
      const alpha = (labelAlpha[i] || 0.78) * Math.min(1, renderAlpha[i] * 1.35);
      if (alpha > 0.02) { ctx.globalAlpha = alpha; ctx.fillText(nodes[i].label, xs[i], ys[i] + drawR[i] + yOffset); }
    }
  }
  for (const i of activeLabelIdxScratch) {
    const alpha = Math.max(labelAlpha[i], 0.85) * Math.min(1, renderAlpha[i] * 1.35);
    if (alpha <= 0.02) continue;
    const pillMix = Math.max(focusMix[i], hoverMix[i], pathMix[i]);
    const fontSize = baseFontSize * (pillMix > 0.35 ? 1.06 : 1.03);
    const labelY = ys[i] + drawR[i] + (4.5 + pillMix * 1.2) * invSqrtK;
    const n = nodes[i];
    ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    if (pillMix > 0.06) {
      const pillW = measureCachedLabelWidth(n.label, fontSize, 600) + 11.6 * invSqrtK;
      const pillH = fontSize + 4.8 * invSqrtK;
      ctx.globalAlpha = alpha * pillMix * 0.9; ctx.fillStyle = theme.pillBg;
      drawRoundedPill(xs[i] - pillW * 0.5, labelY - 2.4 * invSqrtK, pillW, pillH, 5 * invSqrtK); ctx.fill();
      ctx.globalAlpha = alpha * pillMix * 0.55; ctx.strokeStyle = pathMix[i] > 0.5 ? "#34d399" : n.color;
      ctx.lineWidth = 1.05 * invSqrtK; ctx.stroke();
    }
    ctx.globalAlpha = alpha;
    ctx.fillStyle = pillMix > 0.35 ? theme.activeLabelText : theme.brightLabelText;
    ctx.fillText(n.label, xs[i], labelY);
  }
}

function drawVisibleNodesAndLabels(soa, viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, isDenseSymbols) {
  if (!state.quadtree || state.quadtree.nodeCount !== soa.count) buildSpatialQuadtree(state.nodes);
  const minCellPx = soa.count > 2500 && k < 0.72 && state.channelsAreNeutral ? 14 : 0;
  state.quadtree.queryViewport(viewMinX, viewMaxX, viewMinY, viewMaxY, k, soa.x, soa.y, soa.radius, minCellPx, visibleNodeIdxScratch, macroNodeIdxScratch);
  for (const bucket of restingColorBuckets.values()) bucket.length = 0;
  featuredIdxScratch.length = 0; restingLabelIdxScratch.length = 0; activeLabelIdxScratch.length = 0;
  severeHealthIdxScratch.length = 0; warnHealthIdxScratch.length = 0;
  for (const i of visibleNodeIdxScratch) classifyVisibleNodeForDraw(i, false, soa, k, invSqrtK);
  for (const i of macroNodeIdxScratch) classifyVisibleNodeForDraw(i, true, soa, k, invSqrtK);
  const theme = getCanvasTheme();
  drawRestingNodeBuckets(soa, theme, k, invSqrtK, isDenseSymbols);
  ctx.globalAlpha = 0.78;
  drawBatchedHealthRingsSoA(severeHealthIdxScratch, theme.healthSevere, invSqrtK, soa);
  drawBatchedHealthRingsSoA(warnHealthIdxScratch, theme.healthWarn, invSqrtK, soa);
  for (const i of featuredIdxScratch) drawFeaturedNodeItem(i, soa, theme, k, invSqrtK);
  drawVisibleNodeLabels(soa, theme, k, invSqrtK);
}

export function drawCanvas() {
  const rect = el.canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round(rect.width * dpr);
  const targetH = Math.round(rect.height * dpr);
  if (el.canvas.width !== targetW || el.canvas.height !== targetH) {
    el.canvas.width = targetW;
    el.canvas.height = targetH;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const { x: tx, y: ty, k } = state.cam;
  ctx.translate(tx, ty);
  ctx.scale(k, k);

  const padWorld = 85 / k;
  const viewMinX = -tx / k - padWorld;
  const viewMaxX = (rect.width - tx) / k + padWorld;
  const viewMinY = -ty / k - padWorld;
  const viewMaxY = (rect.height - ty) / k + padWorld;

  const invSqrtK = 1 / Math.sqrt(k);
  const arrowLen = Math.min(8.2, Math.max(4.5, 5.8 * invSqrtK));
  const isDenseSymbols = state.activeTab === "symbols" && state.edges.length > 350;
  const baseBgAlpha = isDenseSymbols ? 0.24 : 0.34;
  const bgEdgeAlpha = Math.max(0.06, baseBgAlpha - state.focusMix * (baseBgAlpha - 0.08));
  const drawBgArrows = !isDenseSymbols
    ? (state.focusMix < 0.92 && k > 0.22) || k > 0.72
    : state.focusMix < 0.85 && k > 0.85;

  const soa = ensureSoABuffers();
  state.edgeCacheDirty = false;
  state.lastClippedArrowLen = arrowLen;

  drawWorldGrid(viewMinX, viewMaxX, viewMinY, viewMaxY, k);
  drawClusterHulls(viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK);
  drawVisibleEdgesLOD(soa, viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, arrowLen, bgEdgeAlpha, drawBgArrows);
  drawActiveEdgesAndRipples(soa, arrowLen, invSqrtK);
  drawVisibleNodesAndLabels(soa, viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, isDenseSymbols);

  ctx.restore();
}
