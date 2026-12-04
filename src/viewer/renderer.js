/**
 * Hybrid WebGL2 instanced SDF renderer + lightweight Canvas2D overlay
 * (crisp text pills, labels, O(1) container hover, O(deg) node hover, active edges)
 * with automatic optimized Canvas2D fallback when WebGL2 is unavailable.
 */
import {
  el,
  ctx,
  state,
  VIEWER_TABS,
  getCanvasTheme,
  getEdgeCategoryColor,
  getCanvasRect,
  getLruMap,
  setLruMap,
  MAX_LABEL_WIDTH_CACHE,
  smoothstep,
  ensureSoABuffers,
  shouldUseBundledEdges,
} from "./state.js";
import { buildSpatialQuadtree, rebuildClusterHulls } from "./spatial.js";
import { buildBundledEdges } from "./lod.js";
import { initWebGL2Renderer, isWebGL2Active, renderWebGL2Frame } from "./gl-renderer.js";

const UI_FONT_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const labelWidthCache = new Map();

export function measureCachedLabelWidth(text, fontSize, weight = 600) {
  if (!text) return 0;
  const key = `${weight}:${text}`;
  let baseW = getLruMap(labelWidthCache, key);
  if (baseW === undefined) {
    ctx.save();
    ctx.font = `${weight} 11px ${UI_FONT_STACK}`;
    baseW = ctx.measureText(text).width;
    ctx.restore();
    setLruMap(labelWidthCache, key, baseW, MAX_LABEL_WIDTH_CACHE);
  }
  return baseW * (fontSize / 11);
}

export function initOptionalWebGL2Pass() {
  return initWebGL2Renderer();
}

function drawWorldGrid(viewMinX, viewMaxX, viewMinY, viewMaxY, k, theme) {
  if (k <= 0.34) return;
  let gridStep = k < 0.72 ? 96 : 48;
  while (gridStep * k < 34) gridStep *= 2;
  const gridAlpha = smoothstep(0.34, 0.72, k) * 0.14 * (1 - state.focusMix * 0.35);
  if (gridAlpha <= 0.01) return;

  const startX = Math.floor(viewMinX / gridStep) * gridStep;
  const endX = Math.ceil(viewMaxX / gridStep) * gridStep;
  const startY = Math.floor(viewMinY / gridStep) * gridStep;
  const endY = Math.ceil(viewMaxY / gridStep) * gridStep;
  const dotR = Math.max(0.7, 1.05 / Math.sqrt(k));
  const dotSize = dotR * 2;

  ctx.fillStyle = theme.gridDot;
  ctx.globalAlpha = gridAlpha;
  for (let x = startX; x <= endX; x += gridStep) {
    for (let y = startY; y <= endY; y += gridStep) {
      ctx.fillRect(x - dotR, y - dotR, dotSize, dotSize);
    }
  }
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

const restingContainerBuckets = new Map();
const activeContainersScratch = [];
const pillCandidatesScratch = [];
const containerTraversalStack = [];
let prevLabeledContainers = [];
const placedPillBoxes = [];

function clearPreviousHeaderBoxes() {
  for (let i = 0; i < prevLabeledContainers.length; i++) {
    prevLabeledContainers[i].headerBox = null;
  }
  prevLabeledContainers.length = 0;
}

function bucketVisibleContainerRing(c, isFile, baseAlpha, fMix, screenDiam) {
  const lodAlpha = isFile ? smoothstep(14, 34, screenDiam) : smoothstep(6, 18, screenDiam);
  const effAlpha = Math.max(fMix > 0.15 ? 0.85 : 0, baseAlpha * lodAlpha);
  if (effAlpha <= 0.02) return;
  c._effAlpha = effAlpha;
  c._screenDiam = screenDiam;
  if (fMix <= 0.01 && Math.abs(baseAlpha - 1) < 0.04) {
    const qAlpha = lodAlpha > 0.92 ? 4 : Math.max(1, Math.round(lodAlpha * 4));
    const depthBucket = isFile ? 4 : Math.min(2, c.depth);
    const bKey = `${depthBucket}:${qAlpha}:${c.color}`;
    let bucket = restingContainerBuckets.get(bKey);
    if (!bucket) {
      bucket = { color: c.color, isFile, depthBucket, alphaScale: qAlpha * 0.25, items: [] };
      restingContainerBuckets.set(bKey, bucket);
    }
    bucket.items.push(c);
  } else {
    activeContainersScratch.push(c);
  }
}

function computeContainerPillAlpha(c, isFile, isHovered, baseAlpha, fMix, screenDiam, isSymbols) {
  if (isHovered || fMix > 0.12) return Math.max(0.82, fMix) * Math.max(0.55, baseAlpha);
  if (isFile) {
    if (screenDiam < 44) return 0;
    return smoothstep(44, 78, screenDiam) * (1 - smoothstep(1200, 1900, screenDiam)) * baseAlpha * 0.92;
  }
  if (screenDiam < 52) return 0;
  const hasNestedChildren = c.children && c.children.length > 0;
  const fadeOutDeep = hasNestedChildren ? (1 - smoothstep(820, 1450, screenDiam)) : (1 - smoothstep(1300, 2100, screenDiam));
  return smoothstep(52, 88, screenDiam) * fadeOutDeep * baseAlpha * (isSymbols ? 0.88 : 0.92);
}

function ensureHoveredContainerPill(hoveredKey, viewMinX, viewMaxX, viewMinY, viewMaxY, k) {
  const hc = state.clusterContainerByKey.get(hoveredKey);
  if (!hc || hc.maxX < viewMinX || hc.minX > viewMaxX || hc.maxY < viewMinY || hc.minY > viewMaxY) return;
  hc._pillAlpha = 0.96;
  hc._pillPriority = 1e7 + hc.r * 2 * k;
  pillCandidatesScratch.push(hc);
}

function registerContainerPillCandidate(c, isFile, isHovered, baseAlpha, fMix, screenDiam, isSymbols) {
  const pillAlpha = computeContainerPillAlpha(c, isFile, isHovered, baseAlpha, fMix, screenDiam, isSymbols);
  if (pillAlpha <= 0.06) return false;
  c._pillAlpha = pillAlpha;
  const focusBoost = isHovered ? 1e7 : fMix > 0.12 ? 5e6 + fMix * 1e6 : 0;
  const depthBoost = isFile ? 2000 : (3 - Math.min(3, c.depth)) * 4000;
  c._pillPriority = focusBoost + depthBoost + screenDiam;
  pillCandidatesScratch.push(c);
  return isHovered;
}

function shouldTraverseContainerChildren(c, screenDiam, fMix, collectRings) {
  if (!c.children || c.children.length === 0) return false;
  return screenDiam >= (collectRings ? 22 : 44) || (fMix > 0.12 && screenDiam >= 18);
}

function collectVisibleContainers(viewMinX, viewMaxX, viewMinY, viewMaxY, k, isSymbols, collectRings) {
  if (collectRings) {
    for (const bucket of restingContainerBuckets.values()) bucket.items.length = 0;
    activeContainersScratch.length = 0;
  }
  pillCandidatesScratch.length = 0;
  clearPreviousHeaderBoxes();

  const root = state.clusterTree;
  if (!root || !root.children || root.children.length === 0) return;

  const hoveredKey = state.hoveredClusterKey;
  let hoveredAddedToPills = false;
  let sp = 0;
  for (let i = root.children.length - 1; i >= 0; i--) containerTraversalStack[sp++] = root.children[i];

  while (sp > 0) {
    const c = containerTraversalStack[--sp];
    if (c.maxX < viewMinX || c.minX > viewMaxX || c.maxY < viewMinY || c.minY > viewMaxY) continue;
    const screenDiam = c.r * 2 * k;
    if (screenDiam < 6) continue;

    const isFile = c.kind === "file";
    const baseAlpha = c.alpha ?? 1;
    const fMix = c.focusMix ?? 0;
    if (collectRings) bucketVisibleContainerRing(c, isFile, baseAlpha, fMix, screenDiam);
    if (registerContainerPillCandidate(c, isFile, hoveredKey === c.key, baseAlpha, fMix, screenDiam, isSymbols)) {
      hoveredAddedToPills = true;
    }
    if (shouldTraverseContainerChildren(c, screenDiam, fMix, collectRings)) {
      for (let i = c.children.length - 1; i >= 0; i--) containerTraversalStack[sp++] = c.children[i];
    }
  }

  if (hoveredKey && !hoveredAddedToPills) {
    ensureHoveredContainerPill(hoveredKey, viewMinX, viewMaxX, viewMinY, viewMaxY, k);
  }
}

function fitClusterPillLabel(rawLabel, fontSize, fontWeight, isHovered, radius, invK) {
  let label = rawLabel;
  let textW = measureCachedLabelWidth(label, fontSize, fontWeight);
  const maxTextWorld = isHovered ? 260 * invK : Math.min(220 * invK, Math.max(96 * invK, radius * 1.75));
  if (textW > maxTextWorld && label.length > 5) {
    const keep = Math.max(4, Math.floor((label.length * maxTextWorld) / textW) - 1);
    label = `${label.slice(0, keep)}…`;
    textW = measureCachedLabelWidth(label, fontSize, fontWeight);
  }
  return { label, textW };
}

function paintClusterHeaderPill(c, label, pillX, pillY, pillW, pillH, isFile, isHovered, invK, theme) {
  const fMix = c.focusMix ?? 0;
  const pillAlpha = c._pillAlpha;
  ctx.globalAlpha = pillAlpha * (0.86 + fMix * 0.14);
  ctx.fillStyle = isHovered ? theme.hullHoverBg : theme.hullBg;
  drawRoundedPill(pillX, pillY, pillW, pillH, pillH * 0.5);
  ctx.fill();

  ctx.globalAlpha = pillAlpha * (isFile ? 0.36 : 0.44) + (isHovered ? 0.42 : fMix * 0.42);
  ctx.strokeStyle = c.color;
  ctx.lineWidth = (isHovered ? 1.45 : isFile ? 0.9 : 1.05) * invK;
  ctx.stroke();

  ctx.globalAlpha = Math.min(1, pillAlpha * 1.08);
  ctx.fillStyle = isHovered ? theme.hullHoverText : (isFile || theme.isLight) ? theme.labelText : c.color;
  ctx.fillText(label, c.cx, pillY + pillH * 0.52);
}

function drawClusterHeaderPills(k, theme) {
  state.placedPillContainers.length = 0;
  const count = pillCandidatesScratch.length;
  placedPillBoxes.length = 0;
  if (count === 0) return;
  if (count > 1) pillCandidatesScratch.sort((a, b) => b._pillPriority - a._pillPriority);

  const invK = 1 / k;
  const marginWorld = 4 * invK;
  const maxPills = 48;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  let lastFont = "";

  for (let i = 0; i < count && prevLabeledContainers.length < maxPills; i++) {
    const c = pillCandidatesScratch[i];
    const isFile = c.kind === "file";
    const isHovered = state.hoveredClusterKey === c.key;
    const fontSize = (isFile ? 10.4 : 11.2) * invK;
    const fontWeight = isFile ? 500 : 600;
    const { label, textW } = fitClusterPillLabel(c.label, fontSize, fontWeight, isHovered, c.r, invK);
    const pillW = textW + (isFile ? 13.0 : 15.0) * invK;
    const pillH = fontSize + (isFile ? 5.2 : 6.0) * invK;
    const pillX = c.cx - pillW * 0.5;
    const pillY = c.cy - c.r - pillH * 0.62;
    const minX = pillX, maxX = pillX + pillW, minY = pillY, maxY = pillY + pillH;

    if (!isHovered && overlapsPlacedBox(placedPillBoxes, minX, maxX, minY, maxY, marginWorld)) continue;
    placedPillBoxes.push(minX, maxX, minY, maxY);
    c.headerBox = { minX, maxX, minY, maxY };
    prevLabeledContainers.push(c);
    state.placedPillContainers.push(c);

    const fontStr = `${fontWeight} ${fontSize}px ${UI_FONT_STACK}`;
    if (fontStr !== lastFont) { ctx.font = fontStr; lastFont = fontStr; }
    paintClusterHeaderPill(c, label, pillX, pillY, pillW, pillH, isFile, isHovered, invK, theme);
  }
}

function drawHoveredContainerOverlay(invSqrtK, theme) {
  const key = state.hoveredClusterKey;
  if (!key) return;
  const c = state.clusterContainerByKey.get(key);
  if (!c) return;
  const isFile = c.kind === "file";
  const lightBoost = theme.isLight ? 1.35 : 1.0;

  // Outer soft glow ring
  ctx.beginPath();
  ctx.arc(c.cx, c.cy, c.r + 3 * invSqrtK, 0, Math.PI * 2);
  ctx.strokeStyle = c.color;
  ctx.lineWidth = 2.6 * invSqrtK;
  ctx.globalAlpha = Math.min(0.24, 0.16 * lightBoost);
  ctx.stroke();

  // Crisp highlight border + gentle tint
  ctx.beginPath();
  ctx.arc(c.cx, c.cy, c.r, 0, Math.PI * 2);
  ctx.fillStyle = c.color;
  ctx.globalAlpha = Math.min(0.12, 0.045 * lightBoost);
  ctx.fill();
  ctx.strokeStyle = c.color;
  ctx.lineWidth = (isFile ? 1.45 : 1.65) * invSqrtK;
  ctx.globalAlpha = Math.min(0.85, 0.56 * lightBoost);
  ctx.stroke();
}

function drawRestingContainerBuckets(invSqrtK, lightBoost) {
  for (const bucket of restingContainerBuckets.values()) {
    const items = bucket.items;
    if (items.length === 0) continue;
    const isFile = bucket.isFile;
    const aScale = bucket.alphaScale ?? 1;
    const fillAlpha = (isFile ? 0.044 : bucket.depthBucket === 0 ? 0.028 : 0.036) * lightBoost * aScale;
    const strokeAlpha = (isFile ? 0.24 : bucket.depthBucket === 0 ? 0.21 : 0.24) * lightBoost * aScale;
    const strokeW = (isFile ? 0.9 : bucket.depthBucket === 0 ? 1.2 : 1.0) * invSqrtK;

    ctx.beginPath();
    for (let i = 0; i < items.length; i++) {
      const c = items[i];
      ctx.moveTo(c.cx + c.r, c.cy);
      ctx.arc(c.cx, c.cy, c.r, 0, Math.PI * 2);
    }
    ctx.fillStyle = bucket.color;
    ctx.globalAlpha = Math.min(0.18, fillAlpha);
    ctx.fill();
    ctx.strokeStyle = bucket.color;
    ctx.lineWidth = strokeW;
    ctx.globalAlpha = Math.min(0.45, strokeAlpha);
    ctx.stroke();
  }
}

function drawActiveContainerRings(invSqrtK, lightBoost) {
  for (let i = 0; i < activeContainersScratch.length; i++) {
    const c = activeContainersScratch[i];
    const isFile = c.kind === "file";
    const fMix = c.focusMix ?? 0;
    const effAlpha = c._effAlpha ?? 1;
    const baseFill = (isFile ? 0.044 : c.depth === 0 ? 0.028 : 0.036) * lightBoost;
    const baseStroke = (isFile ? 0.24 : 0.22) * lightBoost;

    if (fMix > 0.35) {
      ctx.beginPath();
      ctx.arc(c.cx, c.cy, c.r + 3 * invSqrtK, 0, Math.PI * 2);
      ctx.strokeStyle = c.color;
      ctx.lineWidth = 2.6 * invSqrtK;
      ctx.globalAlpha = Math.min(0.22, fMix * 0.14 * effAlpha);
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(c.cx, c.cy, c.r, 0, Math.PI * 2);
    ctx.fillStyle = c.color;
    ctx.globalAlpha = Math.min(0.24, (baseFill + fMix * 0.055) * effAlpha);
    ctx.fill();
    ctx.strokeStyle = c.color;
    ctx.lineWidth = ((isFile ? 0.95 : 1.15) + fMix * 0.75) * invSqrtK;
    ctx.globalAlpha = Math.min(0.85, (baseStroke + fMix * 0.36) * effAlpha);
    ctx.stroke();
  }
}

function drawClusterHulls(viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, glActive) {
  if (state.hullsDirty) rebuildClusterHulls();
  if (!state.clusterTree || !state.clusterTree.children?.length) {
    pillCandidatesScratch.length = 0;
    clearPreviousHeaderBoxes();
    return;
  }
  const isSymbols = state.activeTab === VIEWER_TABS.SYMBOLS;
  collectVisibleContainers(viewMinX, viewMaxX, viewMinY, viewMaxY, k, isSymbols, !glActive);
  if (glActive) return;

  const lightBoost = getCanvasTheme().isLight ? 1.45 : 1.0;
  drawRestingContainerBuckets(invSqrtK, lightBoost);
  drawActiveContainerRings(invSqrtK, lightBoost);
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
const bgCategoryEdgeBuckets = [[], [], [], [], [], []];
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
  for (let cat = 1; cat <= 5; cat++) {
    const bucket = bgCategoryEdgeBuckets[cat];
    if (bucket.length === 0) continue;
    const isBroken = cat === 5;
    ctx.beginPath();
    for (let j = 0; j < bucket.length; j++) {
      const i = bucket[j];
      const sx = xs[eSrc[i]], sy = ys[eSrc[i]], tx = xs[eTgt[i]], ty = ys[eTgt[i]];
      const dx = tx - sx, dy = ty - sy;
      const dist = Math.hypot(dx, dy) || 1;
      const off = Math.min(12, Math.max(3, dist * 0.055));
      ctx.moveTo(sx, sy);
      ctx.quadraticCurveTo((sx + tx) * 0.5 - (dy / dist) * off, (sy + ty) * 0.5 + (dx / dist) * off, tx, ty);
    }
    ctx.strokeStyle = getEdgeCategoryColor(cat, theme);
    ctx.lineWidth = (isBroken ? 1.35 : 1.15) * invSqrtK;
    ctx.globalAlpha = isBroken
      ? Math.min(0.84, Math.max(0.52, bgEdgeAlpha * 2.05))
      : Math.min(0.72, bgEdgeAlpha * 1.48);
    if (isBroken) ctx.setLineDash?.([5 * invSqrtK, 3.5 * invSqrtK]);
    ctx.stroke();
    if (isBroken) ctx.setLineDash?.([]);
  }
  if (bgArrowEdgeScratch.length > 0) {
    ctx.beginPath();
    for (const e of bgArrowEdgeScratch) appendCurveArrowhead(e, arrowLen);
    ctx.fillStyle = theme.edgeHeavy;
    ctx.globalAlpha = Math.min(0.55, bgEdgeAlpha * 1.15);
    ctx.fill();
  }
}

function collectActiveEdgesOnly(soa, viewMinX, viewMaxX, viewMinY, viewMaxY) {
  activeEdgeIdxScratch.length = 0;
  if (state.channelsAreNeutral) return;
  const M = soa.edgeCount, xs = soa.x, ys = soa.y, eSrc = soa.edgeSrcIdx, eTgt = soa.edgeTgtIdx;
  const ePath = soa.edgePathMix, eCycle = soa.edgeCycleMix, eBroken = soa.edgeBrokenMix, eOut = soa.edgeOutMix, eIn = soa.edgeInMix;
  for (let i = 0; i < M; i++) {
    if (ePath[i] <= 0.01 && eCycle[i] <= 0.01 && (!eBroken || eBroken[i] <= 0.01) && eOut[i] <= 0.01 && eIn[i] <= 0.01) continue;
    const sIdx = eSrc[i], tIdx = eTgt[i];
    if (sIdx < 0 || tIdx < 0) continue;
    const sx = xs[sIdx], sy = ys[sIdx], tx = xs[tIdx], ty = ys[tIdx];
    if ((sx < viewMinX && tx < viewMinX) || (sx > viewMaxX && tx > viewMaxX) || (sy < viewMinY && ty < viewMinY) || (sy > viewMaxY && ty > viewMaxY)) continue;
    activeEdgeIdxScratch.push(i);
  }
}

function appendBgEdgePathAndArrow(i, sIdx, tIdx, sx, sy, tx, ty, d2, maxCh, straightFallback, drawBgArrows, k, arrowLen, soa) {
  const cat = soa.edgeKind ? soa.edgeKind[i] : 0;
  if (cat >= 1 && cat <= 5) { bgCategoryEdgeBuckets[cat].push(i); return; }
  if (soa.edgeWeight[i] > 1) { bgHeavyEdgeIdxScratch.push(i); return; }
  if (straightFallback && !drawBgArrows) { ctx.moveTo(sx, sy); ctx.lineTo(tx, ty); return; }
  const dx = tx - sx, dy = ty - sy;
  const dist = Math.sqrt(d2) || 1;
  const off = Math.min(12, Math.max(3, dist * 0.055));
  ctx.moveTo(sx, sy);
  ctx.quadraticCurveTo((sx + tx) * 0.5 - (dy / dist) * off, (sy + ty) * 0.5 + (dx / dist) * off, tx, ty);
  if (drawBgArrows && maxCh <= 0.35 && dist * k > 22 && bgArrowEdgeScratch.length < 180) {
    const e = state.edges[i]; e._idx = i;
    if (e._clipVer !== state.glNodesPosVer || Math.abs((e._clipArrow ?? 0) - arrowLen) > 0.4) {
      computeSingleEdgeClipped(e, sIdx, tIdx, soa, arrowLen);
      e._clipVer = state.glNodesPosVer;
      e._clipArrow = arrowLen;
    }
    bgArrowEdgeScratch.push(e);
  }
}

function isSegmentInViewport(sx, sy, tx, ty, viewMinX, viewMaxX, viewMinY, viewMaxY) {
  return !(
    (sx < viewMinX && tx < viewMinX) ||
    (sx > viewMaxX && tx > viewMaxX) ||
    (sy < viewMinY && ty < viewMinY) ||
    (sy > viewMaxY && ty > viewMaxY)
  );
}

function edgeMaxActiveMix(soa, i) {
  if (state.channelsAreNeutral) return 0;
  const brokenMix = soa.edgeBrokenMix ? soa.edgeBrokenMix[i] : 0;
  return Math.max(soa.edgePathMix[i], soa.edgeCycleMix[i], brokenMix, soa.edgeOutMix[i], soa.edgeInMix[i]);
}

function drawVisibleEdgesLOD(soa, viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, arrowLen, bgEdgeAlpha, drawBgArrows, glActive, theme) {
  if (glActive) {
    collectActiveEdgesOnly(soa, viewMinX, viewMaxX, viewMinY, viewMaxY);
    return;
  }
  activeEdgeIdxScratch.length = 0; bgHeavyEdgeIdxScratch.length = 0; bgArrowEdgeScratch.length = 0;
  for (let c = 1; c <= 5; c++) bgCategoryEdgeBuckets[c].length = 0;
  const M = soa.edgeCount, xs = soa.x, ys = soa.y, eSrc = soa.edgeSrcIdx, eTgt = soa.edgeTgtIdx;
  if (shouldUseBundledEdges(M, k, state.channelsAreNeutral)) {
    drawBundledMacroEdges(viewMinX, viewMaxX, viewMinY, viewMaxY, theme, invSqrtK, bgEdgeAlpha);
    return;
  }
  const maxBgEdges = M > 3000 ? 1500 : M;
  const minScreenEdgeLen2 = k < 0.85 ? (3.0 / k) * (3.0 / k) : 0;
  const stride = M > 4000 && k < 1.0 ? Math.max(1, Math.floor(M / 2500)) : 1;
  const straightFallback = k < 0.65 || M > 600;
  let bgDrawn = 0;
  ctx.beginPath();
  for (let i = 0; i < M; i++) {
    const sIdx = eSrc[i], tIdx = eTgt[i];
    if (sIdx < 0 || tIdx < 0) continue;
    const sx = xs[sIdx], sy = ys[sIdx], tx = xs[tIdx], ty = ys[tIdx];
    if (!isSegmentInViewport(sx, sy, tx, ty, viewMinX, viewMaxX, viewMinY, viewMaxY)) continue;
    const maxCh = edgeMaxActiveMix(soa, i);
    if (maxCh > 0.01) activeEdgeIdxScratch.push(i);
    if (maxCh >= 0.96 || (stride > 1 && (i % stride) !== 0) || bgDrawn >= maxBgEdges) continue;
    const d2 = (tx - sx) * (tx - sx) + (ty - sy) * (ty - sy);
    if (d2 < minScreenEdgeLen2) continue;
    bgDrawn++;
    appendBgEdgePathAndArrow(i, sIdx, tIdx, sx, sy, tx, ty, d2, maxCh, straightFallback, drawBgArrows, k, arrowLen, soa);
  }
  ctx.strokeStyle = theme.edgeBase; ctx.lineWidth = 1.0 * invSqrtK; ctx.globalAlpha = bgEdgeAlpha; ctx.stroke();
  flushBackgroundEdgeBatches(soa, theme, invSqrtK, arrowLen, bgEdgeAlpha);
}

function resolveIncidentEdgeStyle(eIdx, defaultDirColor, soa, theme) {
  const cat = soa.edgeKind ? soa.edgeKind[eIdx] : 0;
  const isBroken = cat === 5 || (soa.edgeFlags[eIdx] & 8) !== 0;
  if (isBroken) return { color: theme.edgeBroken ?? "#f43f5e", dashed: true };
  if (state.activeTab === VIEWER_TABS.FILES || cat > 0) {
    return { color: getEdgeCategoryColor(cat, theme), dashed: false };
  }
  return { color: defaultDirColor, dashed: false };
}

function strokeHighlightedEdge(i, mix, color, widthBoost, drawFlow, arrowLen, invSqrtK, soa, theme, alphaScale = 1, isDashed = false) {
  if (mix <= 0.01) return;
  const sIdx = soa.edgeSrcIdx[i];
  const tIdx = soa.edgeTgtIdx[i];
  if (sIdx < 0 || tIdx < 0) return;
  const endAlpha = Math.min(soa.renderAlpha[sIdx], soa.renderAlpha[tIdx]);
  const alpha = mix * 0.94 * endAlpha * alphaScale;
  if (alpha <= 0.01) return;

  const e = state.edges[i];
  e._idx = i;
  const activeArrowLen = arrowLen * (1.02 + mix * 0.14);
  computeSingleEdgeClipped(e, sIdx, tIdx, soa, activeArrowLen);

  const dashed = isDashed || (soa.edgeFlags[i] & 8) !== 0;
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.min(3.4, (1.22 + Math.log2(soa.edgeWeight[i] + 1) * 0.42) * (0.88 + mix * 0.24) * widthBoost) * invSqrtK;

  if (dashed) ctx.setLineDash?.([5 * invSqrtK, 3.5 * invSqrtK]);
  ctx.beginPath();
  ctx.moveTo(e._sx, e._sy);
  ctx.quadraticCurveTo(e._scx, e._scy, e._bx, e._by);
  ctx.stroke();
  if (dashed) ctx.setLineDash?.([]);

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
        ctx.fillStyle = theme.flowCore;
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

const hoverNeighborSetScratch = new Set();

function drawDraggedNodeEdgesOverlay(soa, theme, invSqrtK, arrowLen) {
  const dn = state.draggingNode;
  if (!dn) return;
  const dIdx = dn._idx;
  if (dIdx === undefined || dIdx < 0 || dIdx >= soa.count) return;
  const inc = state.nodeEdgeIndices[dIdx];
  if (!inc || inc.length === 0) return;
  const cap = Math.min(inc.length, 80);
  const atten = cap > 24 ? Math.max(0.26, Math.min(1, 14 / Math.sqrt(cap))) : 1;
  for (let j = 0; j < cap; j++) {
    const eIdx = inc[j];
    const sIdx = soa.edgeSrcIdx[eIdx];
    const { color, dashed } = resolveIncidentEdgeStyle(eIdx, sIdx === dIdx ? "#f59e0b" : "#38bdf8", soa, theme);
    strokeHighlightedEdge(eIdx, 0.85, color, 1.0, false, arrowLen, invSqrtK, soa, theme, atten, dashed);
  }
}

function drawHoveredNodeIncidentEdges(hIdx, soa, theme, invSqrtK, arrowLen) {
  hoverNeighborSetScratch.clear();
  const inc = state.nodeEdgeIndices[hIdx];
  if (!inc || inc.length === 0) return;
  const rad = soa.radius;
  const cap = Math.min(inc.length, 80);
  const atten = cap > 24 ? Math.max(0.28, Math.min(1, 14 / Math.sqrt(cap))) : 1;
  const wScale = cap > 40 ? 0.85 : 1.08;
  for (let j = 0; j < cap; j++) {
    const eIdx = inc[j];
    const sIdx = soa.edgeSrcIdx[eIdx];
    const tIdx = soa.edgeTgtIdx[eIdx];
    if (sIdx < 0 || tIdx < 0) continue;
    const otherIdx = sIdx === hIdx ? tIdx : sIdx;
    const otherR = Math.max(3, rad[otherIdx]);
    soa.drawR[otherIdx] = otherR;
    soa.outerR[otherIdx] = otherR + 0.8 * invSqrtK;
    hoverNeighborSetScratch.add(otherIdx);
    const { color, dashed } = resolveIncidentEdgeStyle(eIdx, sIdx === hIdx ? "#f59e0b" : "#38bdf8", soa, theme);
    strokeHighlightedEdge(eIdx, 0.9, color, wScale, false, arrowLen, invSqrtK, soa, theme, atten, dashed);
  }
}

function drawHoveredNeighborRings(soa, theme, invSqrtK) {
  if (hoverNeighborSetScratch.size === 0) return;
  const xs = soa.x, ys = soa.y, rad = soa.radius;
  ctx.lineWidth = 1.5 * invSqrtK;
  ctx.globalAlpha = 0.85;
  ctx.strokeStyle = theme.activeRingFocus;
  ctx.beginPath();
  for (const ni of hoverNeighborSetScratch) {
    const nr = soa.drawR[ni] || rad[ni];
    ctx.moveTo(xs[ni] + nr, ys[ni]);
    ctx.arc(xs[ni], ys[ni], nr, 0, Math.PI * 2);
  }
  ctx.stroke();
}

function drawHoveredNodeLabelPill(label, hx, hy, hR, color, k, invSqrtK, theme) {
  const baseFontSize = Math.max(9.5, Math.min(12.5, 10.8 / Math.pow(k, 0.35))) * 1.06;
  const labelY = hy + hR + 5.7 * invSqrtK;
  const pillW = measureCachedLabelWidth(label, baseFontSize, 600) + 11.6 * invSqrtK;
  const pillH = baseFontSize + 4.8 * invSqrtK;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.font = `600 ${baseFontSize}px ${UI_FONT_STACK}`;
  ctx.globalAlpha = 0.94;
  ctx.fillStyle = theme.pillBg;
  drawRoundedPill(hx - pillW * 0.5, labelY - 2.4 * invSqrtK, pillW, pillH, 5 * invSqrtK);
  ctx.fill();
  ctx.globalAlpha = 0.65;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.05 * invSqrtK;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = theme.activeLabelText;
  ctx.fillText(label, hx, labelY);
}

function drawHoveredNodeOverlay(soa, theme, k, invSqrtK, arrowLen) {
  const hoveredId = state.hoveredId;
  if (!hoveredId) return;
  const hIdx = state.nodeIndexById.get(hoveredId);
  if (hIdx === undefined || hIdx < 0 || hIdx >= soa.count) return;

  const hR = Math.max(3, soa.radius[hIdx] * 1.12 + 0.85);
  soa.drawR[hIdx] = hR;
  soa.outerR[hIdx] = hR + 1.1 * invSqrtK;

  drawHoveredNodeIncidentEdges(hIdx, soa, theme, invSqrtK, arrowLen);
  drawHoveredNeighborRings(soa, theme, invSqrtK);

  const hx = soa.x[hIdx], hy = soa.y[hIdx];
  const isMissingHover = (soa.flags[hIdx] & 8) !== 0;
  const color = isMissingHover ? (theme.edgeBroken ?? "#f43f5e") : (soa.paletteColors[soa.colorIdx[hIdx]] ?? "#5b73e8");
  ctx.globalAlpha = 0.28;
  ctx.fillStyle = isMissingHover ? color : theme.haloHover;
  ctx.beginPath();
  ctx.arc(hx, hy, hR + 5.8 * invSqrtK, 0, Math.PI * 2);
  ctx.fill();

  ctx.globalAlpha = isMissingHover ? 0.18 : 1;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(hx, hy, hR, 0, Math.PI * 2);
  ctx.fill();

  ctx.globalAlpha = 1;
  ctx.lineWidth = 2.1 * invSqrtK;
  ctx.strokeStyle = isMissingHover ? color : theme.activeRingFocus;
  if (isMissingHover) ctx.setLineDash?.([4 * invSqrtK, 3 * invSqrtK]);
  ctx.stroke();
  if (isMissingHover) ctx.setLineDash?.([]);

  const label = state.nodes[hIdx]?.label;
  if (label) drawHoveredNodeLabelPill(label, hx, hy, hR, color, k, invSqrtK, theme);
}

function syncActiveEdgeEndpointRadii(soa, invSqrtK) {
  const rad = soa.radius, sc = soa.scaleOffset, fm = soa.focusMix, pm = soa.pathMix;
  const drawR = soa.drawR, outerR = soa.outerR, eSrc = soa.edgeSrcIdx, eTgt = soa.edgeTgtIdx;
  for (let j = 0; j < activeEdgeIdxScratch.length; j++) {
    const ei = activeEdgeIdxScratch[j];
    const sIdx = eSrc[ei], tIdx = eTgt[ei];
    if (sIdx >= 0) {
      const lift = fm[sIdx] > pm[sIdx] ? fm[sIdx] : pm[sIdx];
      const dr = Math.max(3, rad[sIdx] * (1 + sc[sIdx]) + lift * 1.15);
      drawR[sIdx] = dr;
      outerR[sIdx] = dr + (0.65 + lift * 0.55) * invSqrtK;
    }
    if (tIdx >= 0) {
      const lift = fm[tIdx] > pm[tIdx] ? fm[tIdx] : pm[tIdx];
      const dr = Math.max(3, rad[tIdx] * (1 + sc[tIdx]) + lift * 1.15);
      drawR[tIdx] = dr;
      outerR[tIdx] = dr + (0.65 + lift * 0.55) * invSqrtK;
    }
  }
}

function drawSingleActiveEdgeLayers(i, soa, widthScale, alphaScale, flowActive, arrowLen, invSqrtK, theme) {
  if (soa.edgeInMix[i] > 0.01) {
    const st = resolveIncidentEdgeStyle(i, "#38bdf8", soa, theme);
    strokeHighlightedEdge(i, soa.edgeInMix[i], st.color, 1.05 * widthScale, flowActive, arrowLen, invSqrtK, soa, theme, alphaScale, st.dashed);
  }
  if (soa.edgeOutMix[i] > 0.01) {
    const st = resolveIncidentEdgeStyle(i, "#f59e0b", soa, theme);
    strokeHighlightedEdge(i, soa.edgeOutMix[i], st.color, 1.05 * widthScale, flowActive, arrowLen, invSqrtK, soa, theme, alphaScale, st.dashed);
  }
  if (soa.edgeBrokenMix && soa.edgeBrokenMix[i] > 0.01) {
    strokeHighlightedEdge(i, soa.edgeBrokenMix[i], theme.edgeBroken ?? "#f43f5e", 1.25 * widthScale, false, arrowLen, invSqrtK, soa, theme, Math.max(alphaScale, 0.55), true);
  }
  if (soa.edgeCycleMix[i] > 0.01) strokeHighlightedEdge(i, soa.edgeCycleMix[i], "#f43f5e", 1.2 * widthScale, false, arrowLen, invSqrtK, soa, theme, Math.max(alphaScale, 0.45));
  if (soa.edgePathMix[i] > 0.01) strokeHighlightedEdge(i, soa.edgePathMix[i], "#34d399", 1.35, flowActive, arrowLen, invSqrtK, soa, theme, 1.0);
}

function drawActiveEdgesAndRipples(soa, arrowLen, invSqrtK, theme) {
  const activeCount = activeEdgeIdxScratch.length;
  if (activeCount > 0) {
    syncActiveEdgeEndpointRadii(soa, invSqrtK);
    const alphaScale = activeCount > 24 ? Math.max(0.20, Math.min(1, 16 / Math.sqrt(activeCount))) : 1.0;
    const widthScale = activeCount > 45 ? 0.78 : activeCount > 24 ? 0.90 : 1.0;
    const flowActive = state.flowIntensity > 0.01 && activeCount <= 120 && (Boolean(state.selectedId) || state.pathNodeIds.size > 0);
    for (let j = 0; j < activeCount; j++) {
      drawSingleActiveEdgeLayers(activeEdgeIdxScratch[j], soa, widthScale, alphaScale, flowActive, arrowLen, invSqrtK, theme);
    }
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

function bucketVisibleNodeBody(i, bodyAlpha, fm, pm, cm, isHub, isMissing, soa) {
  const roleMix = Math.max(pm, fm, cm, soa.inMix[i], soa.outMix[i]);
  if (roleMix > 0.02 || isHub || isMissing) {
    featuredIdxScratch.push(i);
    return;
  }
  const ci = soa.colorIdx[i];
  let bucket = restingColorBuckets.get(ci);
  if (!bucket) restingColorBuckets.set(ci, (bucket = []));
  if (bucket.length > 0 && Math.abs(bodyAlpha - soa.renderAlpha[bucket[0]]) >= 0.02) {
    featuredIdxScratch.push(i);
    return;
  }
  bucket.push(i);
  if (bodyAlpha <= 0.3) return;
  if (soa.flags[i] & 2) severeHealthIdxScratch.push(i);
  else if (soa.flags[i] & 4) warnHealthIdxScratch.push(i);
}

function enqueueVisibleNodeLabel(i, fm, pm, isHub, soa, k) {
  if (state.hoveredId && state.nodes[i]?.id === state.hoveredId) return;
  if (Math.max(fm, pm) > 0.06 || isHub) {
    if (activeLabelIdxScratch.length < 512) activeLabelIdxScratch.push(i);
    return;
  }
  const mz = soa.minZoomForLabel[i];
  if (k < mz || restingLabelIdxScratch.length >= 512) return;
  const zoomAlpha = mz <= 0 ? 0.9 : smoothstep(mz, mz + 0.35, k) * 0.88;
  if (zoomAlpha > 0.04) restingLabelIdxScratch.push(i);
}

function classifyVisibleNodeForDraw(i, isMacro, soa, k, invSqrtK, collectBodies) {
  const bodyAlpha = soa.renderAlpha[i];
  if (bodyAlpha <= 0.01) return;
  const fm = soa.focusMix[i], pm = soa.pathMix[i], cm = soa.cycleMix[i];
  const lift = fm > pm ? fm : pm;
  const dr = Math.max(3, soa.radius[i] * (1 + soa.scaleOffset[i]) + lift * 1.15) * (isMacro && collectBodies ? 1.45 : 1);
  soa.drawR[i] = dr;
  soa.outerR[i] = dr + (0.65 + lift * 0.55) * invSqrtK;
  const isHub = (soa.flags[i] & 1) !== 0;
  const isMissing = (soa.flags[i] & 8) !== 0;
  if (collectBodies) bucketVisibleNodeBody(i, bodyAlpha, fm, pm, cm, isHub, isMissing, soa);
  enqueueVisibleNodeLabel(i, fm, pm, isHub, soa, k);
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
  const { x: xs, y: ys, drawR, renderAlpha, focusMix, inMix, outMix, pathMix, cycleMix, flags, colorIdx, paletteColors } = soa;
  const bodyAlpha = renderAlpha[i], fm = focusMix[i], im = inMix[i], om = outMix[i], pm = pathMix[i], cm = cycleMix[i];
  const dr = drawR[i], color = paletteColors[colorIdx[i]] ?? "#5b73e8", activeLift = Math.max(fm, pm);
  if ((flags[i] & 8) !== 0) {
    const brokenCol = theme.edgeBroken ?? "#f43f5e";
    if (fm > 0.02 || cm > 0.02) {
      ctx.globalAlpha = bodyAlpha * Math.max(fm, cm) * 0.22;
      ctx.fillStyle = brokenCol;
      ctx.beginPath();
      ctx.arc(xs[i], ys[i], dr + 4.2 * invSqrtK, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = bodyAlpha * 0.14;
    ctx.fillStyle = brokenCol;
    ctx.beginPath();
    ctx.arc(xs[i], ys[i], dr, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = bodyAlpha * 0.95;
    ctx.strokeStyle = fm > 0.35 ? theme.activeRingFocus : brokenCol;
    ctx.lineWidth = (1.55 + activeLift * 0.85) * invSqrtK;
    ctx.setLineDash?.([4 * invSqrtK, 3 * invSqrtK]);
    ctx.beginPath();
    ctx.arc(xs[i], ys[i], dr, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash?.([]);
    return;
  }
  if ((flags[i] & 1) && bodyAlpha > 0.35) {
    ctx.globalAlpha = bodyAlpha * (0.22 + fm * 0.25); ctx.strokeStyle = color; ctx.lineWidth = 1.05 * invSqrtK;
    ctx.beginPath(); ctx.arc(xs[i], ys[i], dr + 3.2 * invSqrtK, 0, Math.PI * 2); ctx.stroke();
  }
  if (bodyAlpha > 0.3 && (flags[i] & 6)) {
    ctx.globalAlpha = bodyAlpha * 0.82; ctx.strokeStyle = (flags[i] & 2) ? theme.healthSevere : theme.healthWarn; ctx.lineWidth = 1.35 * invSqrtK;
    ctx.beginPath(); ctx.arc(xs[i], ys[i], dr + 2.2 * invSqrtK, 0, Math.PI * 2); ctx.stroke();
  }
  const haloMix = Math.max(pm, fm, cm * 0.75);
  if (haloMix > 0.02) {
    const haloColor = pm >= fm && pm > 0.1 ? "#34d399" : cm > fm && cm > 0.1 ? "#f43f5e" : color;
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
  const roleMix = Math.max(pm, fm, cm, im, om);
  if (roleMix > 0.02) {
    ctx.globalAlpha = bodyAlpha * roleMix;
    ctx.strokeStyle = pm >= roleMix - 0.01 ? "#34d399" : fm >= roleMix - 0.01 ? theme.activeRingFocus : cm >= roleMix - 0.01 ? "#f43f5e" : im >= om ? "#38bdf8" : "#f59e0b";
    ctx.stroke();
  }
}

const placedLabelBoxesScratch = [];
export const lastDrawnNodeLabelBoxes = [];

function overlapsPlacedBox(boxes, minX, maxX, minY, maxY, margin) {
  for (let b = 0; b < boxes.length; b += 4) {
    if (
      maxX + margin > boxes[b] &&
      minX - margin < boxes[b + 1] &&
      maxY + margin > boxes[b + 2] &&
      minY - margin < boxes[b + 3]
    ) {
      return true;
    }
  }
  return false;
}

function sortActiveNodeLabelsByPriority(soa) {
  if (activeLabelIdxScratch.length <= 1) return;
  const { focusMix, pathMix, degree } = soa;
  const nodes = state.nodes;
  const selId = state.selectedId;
  activeLabelIdxScratch.sort((a, b) => {
    const aSel = nodes[a]?.id === selId ? 1 : 0;
    const bSel = nodes[b]?.id === selId ? 1 : 0;
    if (aSel !== bSel) return bSel - aSel;
    const diffHot = Math.max(focusMix[b], pathMix[b]) - Math.max(focusMix[a], pathMix[a]);
    return Math.abs(diffHot) > 0.05 ? diffHot : degree[b] - degree[a];
  });
}

function paintActiveLabelPillAndText(i, n, alpha, pillMix, fontSize, labelY, minX, maxX, minY, maxY, x, soa, theme, invSqrtK) {
  if (pillMix > 0.06) {
    ctx.globalAlpha = alpha * pillMix * 0.9;
    ctx.fillStyle = theme.pillBg;
    drawRoundedPill(minX, minY, maxX - minX, maxY - minY, 5 * invSqrtK);
    ctx.fill();
    ctx.globalAlpha = alpha * pillMix * 0.55;
    ctx.strokeStyle = soa.pathMix[i] > 0.5 ? "#34d399" : n.color;
    ctx.lineWidth = 1.05 * invSqrtK;
    ctx.stroke();
  }
  ctx.globalAlpha = alpha;
  ctx.fillStyle = pillMix > 0.35 ? theme.activeLabelText : theme.brightLabelText;
  ctx.fillText(n.label, x, labelY);
}

function drawActiveNodeLabelList(soa, theme, baseFontSize, invSqrtK, margin) {
  const { x: xs, y: ys, drawR, renderAlpha, labelAlpha, focusMix, pathMix } = soa;
  const nodes = state.nodes;
  sortActiveNodeLabelsByPriority(soa);
  let lastFont = "", placed = 0;
  for (let idx = 0; idx < activeLabelIdxScratch.length && placed < 64; idx++) {
    const i = activeLabelIdxScratch[idx];
    const alpha = Math.max(labelAlpha[i], 0.85) * Math.min(1, renderAlpha[i] * 1.35);
    const n = nodes[i];
    if (alpha <= 0.02 || !n?.label) continue;
    const pillMix = Math.max(focusMix[i], pathMix[i]);
    const fontSize = baseFontSize * (pillMix > 0.35 ? 1.06 : 1.03);
    const labelY = ys[i] + drawR[i] + (4.5 + pillMix * 1.2) * invSqrtK;
    const textW = measureCachedLabelWidth(n.label, fontSize, 600);
    const padX = (pillMix > 0.06 ? 5.8 : 2) * invSqrtK;
    const padY = (pillMix > 0.06 ? 2.4 : 1) * invSqrtK;
    const minX = xs[i] - textW * 0.5 - padX, maxX = xs[i] + textW * 0.5 + padX;
    const minY = labelY - padY, maxY = labelY + fontSize + padY;
    if (n.id !== state.selectedId && overlapsPlacedBox(placedLabelBoxesScratch, minX, maxX, minY, maxY, margin)) continue;
    placedLabelBoxesScratch.push(minX, maxX, minY, maxY);
    lastDrawnNodeLabelBoxes.push({ id: n.id, minX, maxX, minY, maxY });
    placed++;

    const aFont = `600 ${fontSize}px ${UI_FONT_STACK}`;
    if (aFont !== lastFont) { ctx.font = aFont; lastFont = aFont; }
    paintActiveLabelPillAndText(i, n, alpha, pillMix, fontSize, labelY, minX, maxX, minY, maxY, xs[i], soa, theme, invSqrtK);
  }
  return lastFont;
}

function drawRestingNodeLabelList(soa, theme, k, baseFontSize, invSqrtK, margin, prevFont) {
  if (restingLabelIdxScratch.length === 0) return;
  const { x: xs, y: ys, drawR, renderAlpha, labelAlpha, minZoomForLabel, degree } = soa;
  const nodes = state.nodes;
  if (restingLabelIdxScratch.length > 1) {
    restingLabelIdxScratch.sort((a, b) => degree[b] - degree[a] || minZoomForLabel[a] - minZoomForLabel[b]);
  }
  const rFont = `500 ${baseFontSize}px ${UI_FONT_STACK}`;
  if (rFont !== prevFont) ctx.font = rFont;
  ctx.fillStyle = theme.labelText;
  const yOffset = 4.5 * invSqrtK;
  let placed = 0;
  for (let idx = 0; idx < restingLabelIdxScratch.length && placed < 84; idx++) {
    const i = restingLabelIdxScratch[idx];
    const mz = minZoomForLabel[i];
    const zoomFade = mz <= 0 ? 0.9 : smoothstep(mz, mz + 0.35, k) * 0.88;
    const baseA = state.channelsAreNeutral ? zoomFade : Math.max(labelAlpha[i], zoomFade * (1 - state.focusMix * 0.8));
    const alpha = baseA * Math.min(1, renderAlpha[i] * 1.35);
    const n = nodes[i];
    if (alpha <= 0.02 || !n?.label) continue;
    const labelY = ys[i] + drawR[i] + yOffset;
    const textW = measureCachedLabelWidth(n.label, baseFontSize, 500);
    const minX = xs[i] - textW * 0.5 - 2 * invSqrtK, maxX = xs[i] + textW * 0.5 + 2 * invSqrtK;
    const minY = labelY - invSqrtK, maxY = labelY + baseFontSize + invSqrtK;
    if (overlapsPlacedBox(placedLabelBoxesScratch, minX, maxX, minY, maxY, margin)) continue;
    placedLabelBoxesScratch.push(minX, maxX, minY, maxY);
    lastDrawnNodeLabelBoxes.push({ id: n.id, minX, maxX, minY, maxY });
    placed++;
    ctx.globalAlpha = alpha;
    ctx.fillText(n.label, xs[i], labelY);
  }
}

function drawVisibleNodeLabels(soa, theme, k, invSqrtK) {
  ctx.textAlign = "center"; ctx.textBaseline = "top";
  const baseFontSize = Math.max(9.5, Math.min(12.5, 10.8 / Math.pow(k, 0.35)));
  const margin = 3 * (1 / k);
  placedLabelBoxesScratch.length = 0;
  lastDrawnNodeLabelBoxes.length = 0;
  for (let b = 0; b < placedPillBoxes.length; b++) placedLabelBoxesScratch.push(placedPillBoxes[b]);
  const lastFont = drawActiveNodeLabelList(soa, theme, baseFontSize, invSqrtK, margin);
  drawRestingNodeLabelList(soa, theme, k, baseFontSize, invSqrtK, margin, lastFont);
}

function drawVisibleNodesAndLabels(soa, viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, isDenseSymbols, glActive, theme) {
  restingLabelIdxScratch.length = 0;
  activeLabelIdxScratch.length = 0;

  // Fast path: in zoomed-out neutral WebGL2 mode on large graphs, only hubs can show labels — skip quadtree traversal
  if (glActive && k < 0.35 && state.channelsAreNeutral && soa.count > 1000) {
    const xs = soa.x, ys = soa.y, flags = soa.flags;
    for (let i = 0; i < soa.count; i++) {
      if ((flags[i] & 1) === 0) continue;
      const x = xs[i], y = ys[i];
      if (x < viewMinX || x > viewMaxX || y < viewMinY || y > viewMaxY) continue;
      classifyVisibleNodeForDraw(i, false, soa, k, invSqrtK, false);
    }
    drawVisibleNodeLabels(soa, theme, k, invSqrtK);
    return;
  }

  if (!state.quadtree || state.quadtree.nodeCount !== soa.count) buildSpatialQuadtree(state.nodes);
  const minCellPx = soa.count > 2500 && k < 0.72 && state.channelsAreNeutral ? (k < 0.28 ? 36 : 18) : 0;
  state.quadtree.queryViewport(viewMinX, viewMaxX, viewMinY, viewMaxY, k, soa.x, soa.y, soa.radius, minCellPx, visibleNodeIdxScratch, macroNodeIdxScratch);
  if (!glActive) {
    for (const bucket of restingColorBuckets.values()) bucket.length = 0;
    featuredIdxScratch.length = 0;
    severeHealthIdxScratch.length = 0;
    warnHealthIdxScratch.length = 0;
  }
  for (const i of visibleNodeIdxScratch) classifyVisibleNodeForDraw(i, false, soa, k, invSqrtK, !glActive);
  for (const i of macroNodeIdxScratch) classifyVisibleNodeForDraw(i, true, soa, k, invSqrtK, !glActive);
  if (!glActive) {
    drawRestingNodeBuckets(soa, theme, k, invSqrtK, isDenseSymbols);
    ctx.globalAlpha = 0.78;
    drawBatchedHealthRingsSoA(severeHealthIdxScratch, theme.healthSevere, invSqrtK, soa);
    drawBatchedHealthRingsSoA(warnHealthIdxScratch, theme.healthWarn, invSqrtK, soa);
    for (const i of featuredIdxScratch) drawFeaturedNodeItem(i, soa, theme, k, invSqrtK);
  }
  drawVisibleNodeLabels(soa, theme, k, invSqrtK);
}

export function drawCanvas() {
  const rect = getCanvasRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetW = Math.round(rect.width * dpr);
  const targetH = Math.round(rect.height * dpr);
  if (el.canvas.width !== targetW || el.canvas.height !== targetH) {
    el.canvas.width = targetW;
    el.canvas.height = targetH;
  }

  const { x: tx, y: ty, k } = state.cam;
  const padWorld = 85 / k;
  const viewMinX = -tx / k - padWorld;
  const viewMaxX = (rect.width - tx) / k + padWorld;
  const viewMinY = -ty / k - padWorld;
  const viewMaxY = (rect.height - ty) / k + padWorld;

  const invSqrtK = 1 / Math.sqrt(k);
  const arrowLen = Math.min(8.2, Math.max(4.5, 5.8 * invSqrtK));
  const isDenseSymbols = state.activeTab === VIEWER_TABS.SYMBOLS && state.edges.length > 350;
  const baseBgAlpha = isDenseSymbols ? 0.24 : 0.34;
  const bgEdgeAlpha = Math.max(0.06, baseBgAlpha - state.focusMix * (baseBgAlpha - 0.08));
  const drawBgArrows = !isDenseSymbols
    ? (state.focusMix < 0.92 && k > 0.55) || k > 0.72
    : state.focusMix < 0.85 && k > 0.85;

  const theme = getCanvasTheme();
  const soa = ensureSoABuffers();
  if (state.hullsDirty) rebuildClusterHulls();

  // 1. Hardware-accelerated WebGL2 instanced pass (containers + resting/curved edges + nodes in 3 draw calls)
  const glActive = isWebGL2Active() && renderWebGL2Frame(rect, dpr, soa, k, invSqrtK, bgEdgeAlpha, isDenseSymbols, theme);

  // 2. Crisp Canvas2D overlay (or full optimized Canvas2D fallback when WebGL2 is unavailable)
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, rect.width, rect.height);
  ctx.translate(tx, ty);
  ctx.scale(k, k);

  drawWorldGrid(viewMinX, viewMaxX, viewMinY, viewMaxY, k, theme);
  drawClusterHulls(viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, glActive);
  drawVisibleEdgesLOD(soa, viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, arrowLen, bgEdgeAlpha, drawBgArrows, glActive, theme);
  drawActiveEdgesAndRipples(soa, arrowLen, invSqrtK, theme);
  if (glActive && state.draggingNode) drawDraggedNodeEdgesOverlay(soa, theme, invSqrtK, arrowLen);
  drawHoveredContainerOverlay(invSqrtK, theme);
  drawClusterHeaderPills(k, theme);
  drawVisibleNodesAndLabels(soa, viewMinX, viewMaxX, viewMinY, viewMaxY, k, invSqrtK, isDenseSymbols, glActive, theme);
  drawHoveredNodeOverlay(soa, theme, k, invSqrtK, arrowLen);

  ctx.restore();
}
