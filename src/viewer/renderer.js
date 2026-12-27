/**
 * Hybrid WebGL2 instanced SDF renderer + lightweight Canvas2D overlay (pills, labels,
 * O(1) container hover, O(deg) node hover, active edges) with full Canvas2D fallback.
 */
import {
    el,
    ctx,
    state,
    VIEWER_TABS,
    getCanvasTheme,
    resolveThemeAccentColor,
    getEdgeCategoryColor,
    getCanvasRect,
    smoothstep,
    ensureSoABuffers,
    computeHighwayMix,
} from "./state.js";
import {
    computePortAnchoredCubic,
    computePortSlotBias,
    ensureEdgeCubicGeom,
    appendTaperedArrowhead,
    splitCubicPrefix,
    resetTerminalBatches,
    queuePortDot,
    queueArrowhead,
    flushTerminalBatches,
    drawCubicFlowStreaks,
} from "./curves.js";
import {
    UI_FONT_STACK,
    getCachedLabelEntry,
    measureTextWidthFast,
    fitSingleLinePretext,
    fitAdaptiveTextPretext,
} from "./text-layout.js";
import { buildSpatialQuadtree } from "./quadtree.js";
import { rebuildClusterHulls } from "./layout.js";
import { buildBundledEdges } from "./lod.js";
import { initWebGL2Renderer, isWebGL2Active, renderWebGL2Frame } from "./gl-renderer.js";
export const initOptionalWebGL2Pass = initWebGL2Renderer;
const lastDrawnNodeLabelBoxes = [];
const restingContainerBuckets = new Map(),
    restingColorBuckets = new Map();
const activeContainersScratch = [],
    pillCandidatesScratch = [],
    containerStack = [],
    prevLabeledContainers = [],
    placedPillBoxes = [];
const activeEdgeIdxScratch = [],
    bgHeavyEdgeIdxScratch = [],
    bgArrowEdgeScratch = [],
    bgCategoryEdgeBuckets = [[], [], [], [], [], []];
const visibleNodeIdxScratch = [],
    macroNodeIdxScratch = [],
    featuredIdxScratch = [];
const restingLabelIdxScratch = [],
    activeLabelIdxScratch = [],
    severeHealthIdxScratch = [],
    warnHealthIdxScratch = [];
const placedLabelBoxesScratch = [],
    hoverNeighborDirScratch = new Map();
const edgeCubicScratch = { p0x: 0, p0y: 0, c1x: 0, c1y: 0, c2x: 0, c2y: 0, p3x: 0, p3y: 0, dist: 0 };
const subCubicScratch = { p0x: 0, p0y: 0, c1x: 0, c1y: 0, c2x: 0, c2y: 0, p3x: 0, p3y: 0 };
const F = {
    soa: null,
    theme: null,
    k: 1,
    invSqrtK: 1,
    frameT0: 0,
    arrowLen: 6,
    bgEdgeAlpha: 0.24,
    drawBgArrows: false,
    isDenseSymbols: false,
    glActive: false,
    x0: 0,
    x1: 0,
    y0: 0,
    y1: 0,
};
const inViewSeg = (sx, sy, tx, ty) =>
    !((sx < F.x0 && tx < F.x0) || (sx > F.x1 && tx > F.x1) || (sy < F.y0 && ty < F.y0) || (sy > F.y1 && ty > F.y1));
const appendRectPath = (x, y, w, h) => {
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
};

function appendRoundedRectPath(x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
}

function drawRoundedPill(x, y, w, h, r) {
    ctx.beginPath();
    appendRoundedRectPath(x, y, w, h, r);
}

function overlapsPlacedBox(boxes, minX, maxX, minY, maxY, margin) {
    for (let b = 0; b < boxes.length; b += 4) {
        if (
            maxX + margin > boxes[b] &&
            minX - margin < boxes[b + 1] &&
            maxY + margin > boxes[b + 2] &&
            minY - margin < boxes[b + 3]
        )
            return true;
    }
    return false;
}

let gridPatternKey = "",
    gridPattern = null;

function getWorldGridPattern(step, dotR, color) {
    const rBucket = Math.round(dotR * 4) / 4,
        key = `${step}:${rBucket}:${color}`;
    if (key === gridPatternKey && gridPattern) return gridPattern;
    if (typeof document === "undefined" || typeof ctx.createPattern !== "function") return null;
    const tile = document.createElement("canvas"),
        canScale = typeof DOMMatrix !== "undefined",
        scale = canScale ? 2 : 1;
    tile.width = tile.height = step * scale;
    const tctx = tile.getContext?.("2d");
    if (!tctx) return null;
    tctx.fillStyle = color;
    tctx.beginPath();
    tctx.arc(step * 0.5 * scale, step * 0.5 * scale, rBucket * scale, 0, Math.PI * 2);
    tctx.fill();
    const pat = ctx.createPattern(tile, "repeat");
    if (!pat) return null;
    if (canScale && typeof pat.setTransform === "function") pat.setTransform(new DOMMatrix().scale(0.5));
    gridPatternKey = key;
    gridPattern = pat;
    return pat;
}

function drawWorldGrid() {
    if (F.k <= 0.34) return;
    let step = F.k < 0.72 ? 96 : 48;
    while (step * F.k < 34) step *= 2;
    const alpha = smoothstep(0.34, 0.72, F.k) * 0.16 * (1 - state.focusMix * 0.35);
    if (alpha <= 0.01) return;
    const dotR = Math.max(0.75, 1.05 * F.invSqrtK),
        pat = getWorldGridPattern(step, dotR, F.theme.gridDot);
    ctx.globalAlpha = alpha;
    if (pat) {
        ctx.fillStyle = pat;
        ctx.fillRect(F.x0 - step, F.y0 - step, F.x1 - F.x0 + step * 2, F.y1 - F.y0 + step * 2);
        return;
    }
    const sz = dotR * 2;
    ctx.fillStyle = F.theme.gridDot;
    for (let x = Math.floor(F.x0 / step) * step; x <= Math.ceil(F.x1 / step) * step; x += step) {
        for (let y = Math.floor(F.y0 / step) * step; y <= Math.ceil(F.y1 / step) * step; y += step)
            ctx.fillRect(x - dotR, y - dotR, sz, sz);
    }
}

function bucketContainerRing(c, isFile, baseAlpha, fMix, sd) {
    const lodA = isFile ? smoothstep(18, 42, sd) : smoothstep(8, 22, sd);
    const effA = Math.max(fMix > 0.15 ? 0.92 : 0, baseAlpha * lodA);
    if (effA <= 0.02) return;
    c._effAlpha = effA;
    c._screenDiam = sd;
    if (fMix <= 0.01 && Math.abs(baseAlpha - 1) < 0.04) {
        const qA = lodA > 0.92 ? 4 : Math.max(1, Math.round(lodA * 4));
        const db = c.isPeripheral ? 3 : isFile ? 4 : Math.min(2, c.depth);
        const bKey = `${db}:${qA}`;
        let bucket = restingContainerBuckets.get(bKey);
        if (!bucket)
            restingContainerBuckets.set(
                bKey,
                (bucket = {
                    isFile,
                    isPeripheral: Boolean(c.isPeripheral),
                    depthBucket: db,
                    alphaScale: qA * 0.25,
                    items: [],
                }),
            );
        bucket.items.push(c);
    } else activeContainersScratch.push(c);
}

function registerPillCandidate(c, isFile, isHov, sd, isSymbols) {
    const sw = (c.w ?? c.r * 2) * F.k,
        baseAlpha = c.alpha ?? 1,
        fMix = c.focusMix ?? 0;
    let pillA = 0;
    if (isHov || fMix > 0.12) pillA = Math.max(0.88, fMix) * Math.max(0.65, baseAlpha);
    else if (isFile) pillA = sw < 28 ? 0 : smoothstep(28, 56, sw) * baseAlpha * 0.94;
    else if (sw >= 24) {
        const fadeOut = c.children?.length && sw > 1600 ? 1 - smoothstep(1600, 2600, sw) : 1;
        pillA = smoothstep(24, 48, sw) * fadeOut * baseAlpha * (c.isPeripheral ? 0.74 : isSymbols ? 0.92 : 0.96);
    }
    if (pillA <= 0.06) return false;
    c._pillAlpha = pillA;
    c._pillPriority =
        (isHov ? 1e7 : fMix > 0.12 ? 5e6 + fMix * 1e6 : 0) + (isFile ? 2000 : (3 - Math.min(3, c.depth)) * 4000) + sw;
    pillCandidatesScratch.push(c);
    return isHov;
}

const boxInView = (c) => !(c.maxX < F.x0 || c.minX > F.x1 || c.maxY < F.y0 || c.minY > F.y1);

function pushVisibleContainerChildren(c, sp, minChildSd, sd, fMix) {
    if (!c.children?.length || (sd < minChildSd && (fMix <= 0.12 || sd < 18))) return sp;
    for (let i = c.children.length - 1; i >= 0; i--) containerStack[sp++] = c.children[i];
    return sp;
}

function collectVisibleContainers(isSymbols, collectRings) {
    if (collectRings) {
        for (const b of restingContainerBuckets.values()) b.items.length = 0;
        activeContainersScratch.length = 0;
    }
    pillCandidatesScratch.length = 0;
    for (const c of prevLabeledContainers) c.headerBox = null;
    prevLabeledContainers.length = 0;
    const root = state.clusterTree;
    if (!root?.children?.length) return;
    const hoveredKey = state.hoveredClusterKey,
        minChildSd = collectRings ? 24 : 42;
    let hoveredAdded = false,
        sp = 0;
    for (let i = root.children.length - 1; i >= 0; i--) containerStack[sp++] = root.children[i];
    while (sp > 0) {
        const c = containerStack[--sp],
            isFile = c.kind === "file",
            sd = Math.max(c.w ?? c.r * 2, c.h ?? c.r * 2) * F.k;
        if (sd < (isFile ? 18 : 6) || !boxInView(c)) continue;
        const fMix = c.focusMix ?? 0;
        if (collectRings) bucketContainerRing(c, isFile, c.alpha ?? 1, fMix, sd);
        if (registerPillCandidate(c, isFile, hoveredKey === c.key, sd, isSymbols)) hoveredAdded = true;
        sp = pushVisibleContainerChildren(c, sp, minChildSd, sd, fMix);
    }
    const hc = hoveredKey && !hoveredAdded ? state.clusterContainerByKey.get(hoveredKey) : null;
    if (hc && boxInView(hc)) {
        hc._pillAlpha = 0.96;
        hc._pillPriority = 1e7 + Math.max(hc.w ?? hc.r * 2, hc.h ?? hc.r * 2) * F.k;
        pillCandidatesScratch.push(hc);
    }
}

function paintHeaderLabelRow(c, labelText, countText, barX, textX, countX, midY, barW, fs, fw, pa, isHov, lastFont) {
    const theme = F.theme;
    ctx.globalAlpha = Math.min(1, pa * (c.isPeripheral ? 0.78 : 0.96));
    ctx.fillStyle = resolveThemeAccentColor(c.color, theme.isLight);
    ctx.fillRect(barX, midY - fs * 0.43, barW, fs * 0.86);
    const fontStr = `${fw} ${fs}px ${UI_FONT_STACK}`;
    if (fontStr !== lastFont) {
        ctx.font = fontStr;
        lastFont = fontStr;
    }
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.globalAlpha = Math.min(1, pa * (c.isPeripheral ? 0.8 : 1.0));
    ctx.fillStyle = isHov ? theme.hullHoverText : c.isPeripheral ? theme.subLabelText : theme.labelText;
    ctx.fillText(labelText, textX, midY);
    if (countText) {
        ctx.textAlign = "right";
        ctx.globalAlpha = Math.min(0.85, pa * 0.72);
        ctx.fillStyle = theme.subLabelText ?? theme.labelText;
        ctx.fillText(countText, countX, midY);
        ctx.textAlign = "left";
    }
    return lastFont;
}

function pickMacroPillAnchor(c, pillW, pillH, invK, marginWorld, isHov) {
    const xL = c.minX + 3 * invK,
        yT = c.minY + 3 * invK;
    if (isHov || !overlapsPlacedBox(placedPillBoxes, xL, xL + pillW, yT, yT + pillH, marginWorld)) return [xL, yT];
    const xR = Math.max(xL, c.maxX - pillW - 3 * invK),
        yB = Math.max(yT, c.maxY - pillH - 3 * invK);
    if (xR > xL + 4 * invK && !overlapsPlacedBox(placedPillBoxes, xR, xR + pillW, yT, yT + pillH, marginWorld))
        return [xR, yT];
    if (yB > yT + 4 * invK && !overlapsPlacedBox(placedPillBoxes, xL, xL + pillW, yB, yB + pillH, marginWorld))
        return [xL, yB];
    return null;
}

function drawMacroZoneHeaderPill(c, invK, marginWorld, lastFont) {
    const isHov = state.hoveredClusterKey === c.key,
        theme = F.theme,
        cw = c.w ?? c.r * 2,
        ch = c.h ?? c.r * 2;
    if (!isHov && (c.focusMix ?? 0) <= 0.15 && (c.kind === "file" || c.depth > 3 || cw * F.k < 28 || ch * F.k < 14))
        return lastFont;
    const fs = (c.depth === 0 ? 11.2 : c.depth <= 2 ? 10.0 : 9.0) * invK,
        fw = c.depth === 0 ? 700 : 600,
        barW = 2.8 * invK,
        padX = 6 * invK;
    const countText = c.memberCount > 0 && cw * F.k >= 104 ? String(c.memberCount) : "";
    const countW = countText ? measureTextWidthFast(countText, fs * 0.88, 500) + 8 * invK : 0;
    const maxPillW = Math.max(cw - 4 * invK, 92 * invK);
    const fit = fitSingleLinePretext(
        getCachedLabelEntry(c, fw, false),
        Math.max(
            22 * invK,
            Math.min(maxPillW - padX * 2 - barW - 4 * invK - countW, (c.depth === 0 ? 164 : 132) * invK),
        ),
        fs,
        fw,
    );
    const pillW = Math.min(maxPillW, fit.tw + padX * 2 + barW + 5 * invK + countW),
        pillH = fs + 7 * invK;
    const anchor = pickMacroPillAnchor(c, pillW, pillH, invK, marginWorld, isHov);
    if (!anchor) return lastFont;
    const minX = anchor[0],
        minY = anchor[1],
        maxX = minX + pillW,
        maxY = minY + pillH;
    placedPillBoxes.push(minX, maxX, minY, maxY);
    c.headerBox = { minX, maxX, minY, maxY };
    prevLabeledContainers.push(c);
    state.placedPillContainers.push(c);
    const pa = Math.max(c._pillAlpha, theme.isLight ? 0.74 : 0.8);
    ctx.globalAlpha = Math.min(0.95, pa * (isHov ? 0.96 : 0.9));
    ctx.fillStyle = isHov ? theme.hullHoverBg : theme.pillBg;
    drawRoundedPill(minX, minY, pillW, pillH, 6 * invK);
    ctx.fill();
    ctx.globalAlpha = Math.min(0.9, pa * (isHov ? 0.9 : 0.65));
    ctx.strokeStyle = isHov ? resolveThemeAccentColor(c.color, theme.isLight) : (theme.borderSubtle ?? theme.gridDot);
    ctx.lineWidth = invK;
    ctx.stroke();
    return paintHeaderLabelRow(
        c,
        fit.text,
        countText,
        minX + padX * 0.75,
        minX + padX * 0.75 + barW + 4.5 * invK,
        maxX - padX * 0.8,
        minY + pillH * 0.52,
        barW,
        fs,
        fw,
        pa,
        isHov,
        lastFont,
    );
}

function drawSingleHeaderPill(c, invK, marginWorld, lastFont) {
    const isFile = c.kind === "file",
        isHov = state.hoveredClusterKey === c.key,
        theme = F.theme;
    const cw = c.w ?? c.r * 2,
        hdrH = c.headerH || (isFile ? 20 : 28);
    if (hdrH * F.k < 14) return drawMacroZoneHeaderPill(c, invK, marginWorld, lastFont);
    const fs = Math.min(hdrH * 0.56, (isFile ? 10.2 : 11.4) * invK),
        fw = isFile ? 500 : 700,
        barW = Math.min(hdrH * 0.14, 3.0 * invK),
        padL = Math.min(10, cw * 0.08);
    const countText = !isFile && c.memberCount > 0 && cw * F.k >= 96 ? String(c.memberCount) : "";
    const countW = countText ? measureTextWidthFast(countText, fs, 500) + 10 * invK : 0;
    const fit = fitSingleLinePretext(
        getCachedLabelEntry(c, fw, false),
        Math.max(18 * invK, cw - padL * 2 - barW - 8 * invK - countW),
        fs,
        fw,
    );
    const minX = c.minX,
        minY = c.minY,
        maxY = minY + Math.min(hdrH, Math.max(hdrH * 0.85, fs + 4 * invK));
    const tightMaxX = Math.min(c.maxX, minX + padL + barW + 5 * invK + fit.tw + 4 * invK);
    if (!isHov && overlapsPlacedBox(placedPillBoxes, minX, tightMaxX, minY, maxY, marginWorld * 0.25)) return lastFont;
    placedPillBoxes.push(minX, tightMaxX, minY, maxY);
    c.headerBox = { minX, maxX: c.maxX, minY, maxY };
    prevLabeledContainers.push(c);
    state.placedPillContainers.push(c);
    const pa = theme.isLight ? Math.max(c._pillAlpha, 0.58) : c._pillAlpha;
    if (isHov) {
        ctx.globalAlpha = 0.24;
        ctx.fillStyle = theme.hullHoverBg;
        drawRoundedPill(c.minX + 1, c.minY + 1, cw - 2, hdrH - 1, Math.min(c.cornerR ?? 10, hdrH * 0.45));
        ctx.fill();
    }
    return paintHeaderLabelRow(
        c,
        fit.text,
        countText,
        minX + padL,
        minX + padL + barW + 5 * invK,
        c.maxX - padL,
        minY + hdrH * 0.54,
        barW,
        fs,
        fw,
        pa,
        isHov,
        lastFont,
    );
}

function drawClusterHeaderPills() {
    state.placedPillContainers.length = 0;
    placedPillBoxes.length = 0;
    const count = pillCandidatesScratch.length;
    if (!count) return;
    if (count > 1) pillCandidatesScratch.sort((a, b) => b._pillPriority - a._pillPriority);
    const invK = 1 / F.k,
        marginWorld = 2 * invK;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    let lastFont = "";
    for (let i = 0; i < count && prevLabeledContainers.length < 400; i++) {
        lastFont = drawSingleHeaderPill(pillCandidatesScratch[i], invK, marginWorld, lastFont);
    }
}

const drawContainerBoxPath = (c) => drawRoundedPill(c.minX, c.minY, c.w ?? c.r * 2, c.h ?? c.r * 2, c.cornerR ?? 12);

function drawActiveContainerRings(isk) {
    const theme = F.theme,
        sl = theme.surfaceLevels ?? [theme.hullBg];
    for (const c of activeContainersScratch) {
        const isFile = c.kind === "file",
            fMix = c.focusMix ?? 0,
            effA = c._effAlpha ?? 1;
        drawContainerBoxPath(c);
        ctx.globalAlpha = (c.isPeripheral ? 0.72 : 0.9) * effA;
        ctx.fillStyle = c.isPeripheral ? (theme.surfacePeripheral ?? sl[0]) : sl[Math.min(sl.length - 1, c.depth ?? 0)];
        ctx.fill();
        ctx.globalAlpha = Math.min(0.95, (0.78 + fMix * 0.2) * effA);
        ctx.strokeStyle = fMix > 0.35 ? theme.activeRingFocus : (theme.borderSubtle ?? c.color);
        ctx.lineWidth = ((isFile ? 0.95 : 1.15) + fMix * 0.85) * isk;
        ctx.stroke();
    }
}

function drawClusterHulls() {
    if (state.hullsDirty) rebuildClusterHulls();
    if (!state.clusterTree?.children?.length) {
        pillCandidatesScratch.length = 0;
        for (const c of prevLabeledContainers) c.headerBox = null;
        prevLabeledContainers.length = 0;
        return;
    }
    collectVisibleContainers(state.activeTab === VIEWER_TABS.SYMBOLS, !F.glActive);
    if (F.glActive) return;
    const theme = F.theme,
        isk = F.invSqrtK,
        sl = theme.surfaceLevels ?? [theme.hullBg];
    for (const b of restingContainerBuckets.values()) {
        if (!b.items.length) continue;
        const aScale = b.alphaScale ?? 1,
            surf = b.isPeripheral
                ? (theme.surfacePeripheral ?? sl[0])
                : sl[Math.min(sl.length - 1, b.isFile ? 2 : b.depthBucket)];
        ctx.beginPath();
        for (const c of b.items) appendRectPath(c.minX, c.minY, c.w ?? c.r * 2, c.h ?? c.r * 2);
        ctx.fillStyle = surf;
        ctx.globalAlpha = (b.isPeripheral ? 0.72 : b.isFile ? 0.84 : 0.9) * aScale;
        ctx.fill();
        ctx.strokeStyle = theme.borderSubtle ?? theme.gridDot;
        ctx.lineWidth = (b.isFile ? 0.9 : 1.15) * isk;
        ctx.globalAlpha = (b.isPeripheral ? 0.55 : 0.82) * aScale;
        ctx.stroke();
    }
    drawActiveContainerRings(isk);
}

function drawHoveredContainerOverlay() {
    const hovKey = state.hoveredClusterKey || state.lastHoveredClusterKey;
    const hovMix = state.hoverClusterMix || 0;
    if (!hovKey || hovMix <= 0.01) return;
    const c = state.clusterContainerByKey.get(hovKey);
    if (!c) return;
    const isk = F.invSqrtK;
    drawContainerBoxPath(c);
    ctx.fillStyle = F.theme.hullHoverBg;
    ctx.globalAlpha = 0.14 * hovMix;
    ctx.fill();
    ctx.strokeStyle = resolveThemeAccentColor(c.color, F.theme.isLight);
    ctx.lineWidth = (c.kind === "file" ? 1.5 : 1.85) * isk;
    ctx.globalAlpha = 0.88 * hovMix;
    ctx.stroke();
}

function appendCubicBgPath(sIdx, tIdx, isBidir) {
    const soa = F.soa;
    const sHw = (soa.hw ? soa.hw[sIdx] : soa.radius[sIdx]) || 5,
        sHh = (soa.hh ? soa.hh[sIdx] : soa.radius[sIdx]) || 5;
    const tHw = (soa.hw ? soa.hw[tIdx] : soa.radius[tIdx]) || 5,
        tHh = (soa.hh ? soa.hh[tIdx] : soa.radius[tIdx]) || 5;
    const c = computePortAnchoredCubic(
        soa.x[sIdx],
        soa.y[sIdx],
        sHw,
        sHh,
        soa.x[tIdx],
        soa.y[tIdx],
        tHw,
        tHh,
        isBidir,
        edgeCubicScratch,
        computePortSlotBias(sIdx, tIdx),
    );
    ctx.moveTo(c.p0x, c.p0y);
    ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
    return c.dist;
}

function flushBackgroundEdgeBatches(alphaScale) {
    const { soa, theme, invSqrtK: isk, arrowLen, bgEdgeAlpha } = F;
    const { edgeSrcIdx: eSrc, edgeTgtIdx: eTgt, edgeFlags: eFlags } = soa;
    const effBg = bgEdgeAlpha * alphaScale;
    if (bgHeavyEdgeIdxScratch.length > 0) {
        ctx.beginPath();
        for (const i of bgHeavyEdgeIdxScratch) appendCubicBgPath(eSrc[i], eTgt[i], (eFlags[i] & 4) !== 0);
        ctx.strokeStyle = theme.edgeHeavy;
        ctx.lineWidth = 1.25 * isk;
        ctx.globalAlpha = Math.min(0.48, effBg * 1.22);
        ctx.stroke();
    }
    for (let cat = 1; cat <= 5; cat++) {
        const bucket = bgCategoryEdgeBuckets[cat];
        if (!bucket.length) continue;
        const isBroken = cat === 5;
        ctx.beginPath();
        for (const i of bucket) appendCubicBgPath(eSrc[i], eTgt[i], (eFlags[i] & 4) !== 0);
        ctx.strokeStyle = getEdgeCategoryColor(cat, theme);
        ctx.lineWidth = (isBroken ? 1.3 : 1.12) * isk;
        ctx.globalAlpha = isBroken ? Math.min(0.84, effBg * 2.4) : Math.min(0.7, effBg * 1.55);
        if (isBroken) ctx.setLineDash?.([5 * isk, 3.5 * isk]);
        ctx.stroke();
        if (isBroken) ctx.setLineDash?.([]);
    }
    if (bgArrowEdgeScratch.length > 0) {
        ctx.beginPath();
        for (const e of bgArrowEdgeScratch) {
            if (e._hasArrow) appendTaperedArrowhead(ctx, e._p3x, e._p3y, e._ux, e._uy, arrowLen);
        }
        ctx.fillStyle = theme.edgeHeavy;
        ctx.globalAlpha = Math.min(0.5, effBg * 1.25);
        ctx.fill();
    }
}

const matchesZoneKey = (key, target) => Boolean(target && key && (key === target || key.startsWith(`${target}/`)));
const highwayInView = (b) =>
    !(
        (b.sx < F.x0 && b.tx < F.x0 && b.cx < F.x0) ||
        (b.sx > F.x1 && b.tx > F.x1 && b.cx > F.x1) ||
        (b.sy < F.y0 && b.ty < F.y0 && b.cy < F.y0) ||
        (b.sy > F.y1 && b.ty > F.y1 && b.cy > F.y1)
    );

function strokeHighwayList(list, color, lineW, alpha, drawTerminals) {
    if (!list.length || alpha <= 0.008) return;
    const prevCap = ctx.lineCap;
    ctx.lineCap = "round";
    ctx.beginPath();
    for (const b of list) {
        ctx.moveTo(b.sx, b.sy);
        if (b.c1x !== undefined) ctx.bezierCurveTo(b.c1x, b.c1y, b.c2x, b.c2y, b.tx, b.ty);
        else ctx.quadraticCurveTo(b.cx, b.cy, b.tx, b.ty);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = lineW;
    ctx.globalAlpha = alpha;
    ctx.stroke();
    ctx.lineCap = prevCap;
    if (!drawTerminals) return;
    const r = Math.max(2.1, lineW * 0.95),
        aLen = Math.max(5.5, lineW * 2.9);
    ctx.beginPath();
    for (const b of list) {
        ctx.moveTo(b.sx + r, b.sy);
        ctx.arc(b.sx, b.sy, r, 0, Math.PI * 2);
        const tx = b.tx - (b.c2x ?? b.cx),
            ty = b.ty - (b.c2y ?? b.cy),
            len = Math.hypot(tx, ty) || 1;
        appendTaperedArrowhead(ctx, b.tx, b.ty, tx / len, ty / len, aLen);
    }
    ctx.fillStyle = color;
    ctx.globalAlpha = Math.min(0.95, alpha * 1.35);
    ctx.fill();
}

function partitionBundledHighways(highwayAlpha, hovKey, hovMix) {
    const tiers = [[], [], []],
        hovOut = [],
        hovIn = [],
        periph = [];
    for (const b of state.bundledEdges) {
        if (!highwayInView(b)) continue;
        if (hovMix > 0.01 && matchesZoneKey(b.srcKey, hovKey)) hovOut.push(b);
        else if (hovMix > 0.01 && matchesZoneKey(b.tgtKey, hovKey)) hovIn.push(b);
        else if (highwayAlpha > 0.01) {
            if (b.isPeripheral) periph.push(b);
            else tiers[b.weight >= 18 ? 2 : b.weight >= 5 ? 1 : 0].push(b);
        }
    }
    return { tiers, hovOut, hovIn, periph };
}

function drawBundledMacroEdges(highwayAlpha) {
    const hovKey = state.hoveredClusterKey || state.lastHoveredClusterKey,
        hovMix = state.hoverClusterMix || 0;
    if (highwayAlpha <= 0.01 && hovMix <= 0.01) return;
    if (!state.bundledEdges.length) buildBundledEdges();
    if (!state.bundledEdges.length) return;
    const theme = F.theme,
        isk = F.invSqrtK;
    const { tiers, hovOut, hovIn, periph } = partitionBundledHighways(highwayAlpha, hovKey, hovMix);
    if (highwayAlpha > 0.01) {
        const baseCol = theme.highwayColor ?? theme.edgeBase,
            dm = highwayAlpha * (1 - hovMix * 0.68);
        strokeHighwayList(periph, baseCol, 1.0 * isk, 0.11 * dm, false);
        strokeHighwayList(tiers[0], baseCol, 1.2 * isk, 0.17 * dm, false);
        strokeHighwayList(tiers[1], baseCol, 2.0 * isk, 0.24 * dm, true);
        strokeHighwayList(tiers[2], baseCol, 3.0 * isk, 0.31 * dm, true);
    }
    if (hovKey && hovMix > 0.01) {
        strokeHighwayList(hovIn, theme.edgeIn, 2.25 * isk, 0.8 * hovMix, true);
        strokeHighwayList(hovOut, theme.edgeOut, 2.25 * isk, 0.84 * hovMix, true);
    }
}

function appendFallbackBgEdge(i, maxCh, straight) {
    const soa = F.soa,
        sIdx = soa.edgeSrcIdx[i],
        tIdx = soa.edgeTgtIdx[i];
    const cat = soa.edgeKind?.[i] ?? 0;
    if (cat >= 1 && cat <= 5) {
        bgCategoryEdgeBuckets[cat].push(i);
        return;
    }
    if (soa.edgeWeight[i] > 1) {
        bgHeavyEdgeIdxScratch.push(i);
        return;
    }
    if (straight && !F.drawBgArrows) {
        ctx.moveTo(soa.x[sIdx], soa.y[sIdx]);
        ctx.lineTo(soa.x[tIdx], soa.y[tIdx]);
        return;
    }
    const dist = appendCubicBgPath(sIdx, tIdx, (soa.edgeFlags[i] & 4) !== 0);
    if (F.drawBgArrows && maxCh <= 0.35 && dist * F.k > 22 && bgArrowEdgeScratch.length < 180) {
        const e = state.edges[i];
        e._idx = i;
        ensureEdgeCubicGeom(e, F.soa, sIdx, tIdx, F.arrowLen, state.glNodesPosVer);
        bgArrowEdgeScratch.push(e);
    }
}

const edgeMaxChannel = (soa, i) =>
    state.channelsAreNeutral
        ? 0
        : Math.max(
              soa.edgePathMix[i],
              soa.edgeCycleMix[i],
              soa.edgeBrokenMix?.[i] ?? 0,
              soa.edgeOutMix[i],
              soa.edgeInMix[i],
          );

function collectGlActiveEdges() {
    if (state.channelsAreNeutral) return;
    const soa = F.soa,
        { edgeCount: M, x: xs, y: ys, edgeSrcIdx: eSrc, edgeTgtIdx: eTgt } = soa;
    for (let i = 0; i < M; i++) {
        if (edgeMaxChannel(soa, i) <= 0.01) continue;
        const s = eSrc[i],
            t = eTgt[i];
        if (s >= 0 && t >= 0 && inViewSeg(xs[s], ys[s], xs[t], ys[t])) activeEdgeIdxScratch.push(i);
    }
}

function drawVisibleEdgesLOD() {
    const soa = F.soa,
        { edgeCount: M, x: xs, y: ys, edgeSrcIdx: eSrc, edgeTgtIdx: eTgt } = soa;
    activeEdgeIdxScratch.length = 0;
    const { highwayAlpha, detailAlpha } = computeHighwayMix(M, F.k, state.channelsAreNeutral);
    drawBundledMacroEdges(highwayAlpha);
    if (F.glActive) {
        collectGlActiveEdges();
        return;
    }
    if (detailAlpha <= 0.01) return;
    const hoverVeil = 1 - Math.max(state.hoverNodeMix || 0, state.hoverClusterMix || 0) * 0.78;
    const bgScale = detailAlpha * hoverVeil;
    bgHeavyEdgeIdxScratch.length = 0;
    bgArrowEdgeScratch.length = 0;
    for (let c = 1; c <= 5; c++) bgCategoryEdgeBuckets[c].length = 0;
    const maxBg = M > 3000 ? 1500 : M,
        minLen2 = F.k < 0.85 ? (3 / F.k) ** 2 : 0;
    const stride = M > 4000 && F.k < 1.0 ? Math.max(1, Math.floor(M / 2500)) : 1,
        straight = F.k < 0.65 || M > 600;
    // Neutral frames have no active overlays. Visit only the background
    // samples in their original order and stop once the drawing cap is met.
    const neutral = state.channelsAreNeutral,
        step = neutral ? stride : 1;
    let bgDrawn = 0;
    ctx.beginPath();
    for (let i = 0; i < M; i += step) {
        if (neutral && bgDrawn >= maxBg) break;
        const s = eSrc[i],
            t = eTgt[i];
        if (s < 0 || t < 0) continue;
        const sx = xs[s],
            sy = ys[s],
            tx = xs[t],
            ty = ys[t];
        if (!inViewSeg(sx, sy, tx, ty)) continue;
        const maxCh = neutral ? 0 : edgeMaxChannel(soa, i);
        if (maxCh > 0.01) activeEdgeIdxScratch.push(i);
        if (maxCh >= 0.96 || (!neutral && stride > 1 && i % stride !== 0) || bgDrawn >= maxBg) continue;
        if ((tx - sx) ** 2 + (ty - sy) ** 2 >= minLen2) {
            bgDrawn++;
            appendFallbackBgEdge(i, maxCh, straight);
        }
    }
    ctx.strokeStyle = F.theme.edgeBase;
    ctx.lineWidth = F.invSqrtK;
    ctx.globalAlpha = F.bgEdgeAlpha * bgScale;
    ctx.stroke();
    flushBackgroundEdgeBatches(bgScale);
}

function resolveIncidentEdgeStyle(eIdx, defaultDirColor) {
    const cat = F.soa.edgeKind?.[eIdx] ?? 0;
    if (cat === 5 || (F.soa.edgeFlags[eIdx] & 8) !== 0) return { color: F.theme.edgeBroken ?? "#f43f5e", dashed: true };
    return cat > 0
        ? { color: getEdgeCategoryColor(cat, F.theme), dashed: false }
        : { color: defaultDirColor, dashed: false };
}

function strokeHighlightedEdge(i, mix, color, widthBoost, drawFlow, alphaScale = 1, isDashed = false, reveal = 1) {
    if (mix <= 0.01 || reveal <= 0.01) return;
    const soa = F.soa,
        sIdx = soa.edgeSrcIdx[i],
        tIdx = soa.edgeTgtIdx[i];
    if (sIdx < 0 || tIdx < 0) return;
    const alpha = mix * 0.94 * Math.min(soa.renderAlpha[sIdx], soa.renderAlpha[tIdx]) * alphaScale;
    if (alpha <= 0.01) return;
    const e = state.edges[i];
    e._idx = i;
    const activeArrowLen = F.arrowLen * (1.02 + mix * 0.14),
        isk = F.invSqrtK;
    ensureEdgeCubicGeom(e, soa, sIdx, tIdx, activeArrowLen, state.glNodesPosVer);
    const dashed = isDashed || (soa.edgeFlags[i] & 8) !== 0;
    const lineW =
        Math.min(3.2, (1.2 + Math.log2(soa.edgeWeight[i] + 1) * 0.4) * (0.88 + mix * 0.24) * widthBoost) * isk;
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineW;
    if (dashed) ctx.setLineDash?.([5 * isk, 3.5 * isk]);
    ctx.beginPath();
    ctx.moveTo(e._p0x, e._p0y);
    if (reveal >= 0.999) {
        ctx.bezierCurveTo(e._sc1x, e._sc1y, e._sc2x, e._sc2y, e._sp3x, e._sp3y);
    } else {
        const sc = splitCubicPrefix(
            e._p0x,
            e._p0y,
            e._c1x,
            e._c1y,
            e._c2x,
            e._c2y,
            e._p3x,
            e._p3y,
            e._tShaft * reveal,
            subCubicScratch,
        );
        ctx.bezierCurveTo(sc.c1x, sc.c1y, sc.c2x, sc.c2y, sc.p3x, sc.p3y);
    }
    ctx.stroke();
    if (dashed) ctx.setLineDash?.([]);

    if (reveal > 0.06)
        queuePortDot(color, alpha, e._p0x, e._p0y, Math.min(3.2 * isk, Math.max(1.85 * isk, lineW * 1.15)));
    if (!e._hasArrow) return;
    const arrowPop = reveal >= 0.999 ? 1 : smoothstep(0.72, 1.0, reveal);
    if (arrowPop > 0.02)
        queueArrowhead(
            color,
            alpha * arrowPop,
            e._p3x,
            e._p3y,
            e._ux,
            e._uy,
            activeArrowLen * (0.65 + 0.35 * arrowPop),
        );
    if (drawFlow && reveal > 0.85 && mix > 0.15 && state.flowIntensity > 0.01) {
        drawCubicFlowStreaks(ctx, e, color, F.theme.flowCore, lineW, alpha, state.flowPhase, state.flowIntensity, isk);
    }
}

function drawIncidentEdgesOverlay(nodeIdx, mix, baseWScale) {
    const soa = F.soa,
        inc = state.nodeEdgeIndices[nodeIdx];
    if (!inc?.length) return;
    const cap = Math.min(inc.length, 80),
        atten = cap > 24 ? Math.max(0.26, Math.min(1, 14 / Math.sqrt(cap))) : 1,
        wScale = cap > 40 ? 0.85 : baseWScale;
    const prevCap = ctx.lineCap;
    ctx.lineCap = "round";
    resetTerminalBatches();
    for (let j = 0; j < cap; j++) {
        const eIdx = inc[j],
            sIdx = soa.edgeSrcIdx[eIdx],
            tIdx = soa.edgeTgtIdx[eIdx];
        if (sIdx < 0 || tIdx < 0) continue;
        const isOut = sIdx === nodeIdx,
            other = isOut ? tIdx : sIdx,
            r = Math.max(3, soa.radius[other]);
        soa.drawR[other] = r;
        soa.outerR[other] = r + 0.8 * F.invSqrtK;
        const prevDir = hoverNeighborDirScratch.get(other),
            dir = isOut ? "out" : "in";
        hoverNeighborDirScratch.set(other, prevDir && prevDir !== dir ? "both" : dir);
        const { color, dashed } = resolveIncidentEdgeStyle(
            eIdx,
            isOut ? (F.theme.edgeOut ?? "#ffba52") : (F.theme.edgeIn ?? "#7cd4ff"),
        );
        strokeHighlightedEdge(eIdx, mix, color, wScale, false, atten, dashed, 1);
    }
    flushTerminalBatches(ctx, F.theme.cardBg, F.invSqrtK);
    ctx.lineCap = prevCap;
}

function computePathEdgeReveal(e) {
    const base = state.edgeRevealMix ?? 1;
    if (base >= 0.999) return 1;
    const total = Math.max(1, (state.pathSteps?.length ?? 2) - 1);
    const stepIdx = state.pathEdgeOrder?.get(e.edgeKey) ?? 0;
    if (total <= 1) return base;
    const segSpan = 1 / total,
        start = stepIdx * segSpan * 0.65,
        end = Math.min(1, start + Math.max(0.38, segSpan));
    return smoothstep(start, end, base);
}

function drawActiveEdgeItem(i, widthScale, alphaScale, flowActive) {
    const soa = F.soa,
        rev = state.edgeRevealMix ?? 1;
    if (soa.edgeInMix[i] > 0.01) {
        const st = resolveIncidentEdgeStyle(i, F.theme.edgeIn ?? "#7cd4ff");
        strokeHighlightedEdge(i, soa.edgeInMix[i], st.color, 1.05 * widthScale, flowActive, alphaScale, st.dashed, rev);
    }
    if (soa.edgeOutMix[i] > 0.01) {
        const st = resolveIncidentEdgeStyle(i, F.theme.edgeOut ?? "#ffba52");
        strokeHighlightedEdge(
            i,
            soa.edgeOutMix[i],
            st.color,
            1.05 * widthScale,
            flowActive,
            alphaScale,
            st.dashed,
            rev,
        );
    }
    if (soa.edgeBrokenMix?.[i] > 0.01)
        strokeHighlightedEdge(
            i,
            soa.edgeBrokenMix[i],
            F.theme.edgeBroken ?? "#ffb4ab",
            1.25 * widthScale,
            false,
            Math.max(alphaScale, 0.55),
            true,
            1,
        );
    if (soa.edgeCycleMix[i] > 0.01)
        strokeHighlightedEdge(
            i,
            soa.edgeCycleMix[i],
            F.theme.edgeBroken ?? "#ffb4ab",
            1.2 * widthScale,
            false,
            Math.max(alphaScale, 0.45),
            false,
            1,
        );
    if (soa.edgePathMix[i] > 0.01)
        strokeHighlightedEdge(
            i,
            soa.edgePathMix[i],
            F.theme.edgePath ?? "#6ee7b7",
            1.32,
            flowActive,
            1.0,
            false,
            computePathEdgeReveal(state.edges[i]),
        );
}

function drawSelectionWaves() {
    if (!state.selectionRipples.length) return;
    const now = performance.now(),
        isk = F.invSqrtK,
        soa = F.soa;
    for (const rip of state.selectionRipples) {
        const n = rip.node;
        if (!n) continue;
        const idx = n._idx,
            hw = (idx >= 0 && soa.hw ? soa.hw[idx] : (n.hw ?? n.radius)) || 8;
        const hh = (idx >= 0 && soa.hh ? soa.hh[idx] : (n.hh ?? n.radius)) || 8;
        const cr = Math.min(8, Math.min(hw, hh) * 0.45);
        const p = Math.min(1, Math.max(0, (now - rip.startTime) / rip.duration));
        if ((1 - p) * 0.58 > 0.01) {
            const exp1 = (1 - (1 - p) ** 3) * 24 * isk;
            ctx.globalAlpha = (1 - p) * 0.58;
            ctx.strokeStyle = resolveThemeAccentColor(rip.color, F.theme.isLight);
            ctx.lineWidth = (2.0 - p * 1.15) * isk;
            drawRoundedPill(n.x - hw - exp1, n.y - hh - exp1, (hw + exp1) * 2, (hh + exp1) * 2, cr + exp1 * 0.45);
            ctx.stroke();
        }
        if (p > 0.14) {
            const p2 = (p - 0.14) / 0.86,
                exp2 = (1 - (1 - p2) ** 3) * 14 * isk;
            ctx.globalAlpha = (1 - p2) * 0.4;
            ctx.strokeStyle = F.theme.rippleInner;
            ctx.lineWidth = 1.2 * isk;
            drawRoundedPill(n.x - hw - exp2, n.y - hh - exp2, (hw + exp2) * 2, (hh + exp2) * 2, cr + exp2 * 0.45);
            ctx.stroke();
        }
    }
}

function drawActiveEdgesAndRipples() {
    const soa = F.soa,
        activeCount = activeEdgeIdxScratch.length,
        isk = F.invSqrtK;
    if (activeCount > 0) {
        const syncEp = (idx) => {
            if (idx < 0) return;
            const lift = Math.max(soa.focusMix[idx], soa.pathMix[idx]),
                dr = Math.max(3, soa.radius[idx] * (1 + soa.scaleOffset[idx]) + lift * 1.15);
            soa.drawR[idx] = dr;
            soa.outerR[idx] = dr + (0.65 + lift * 0.55) * isk;
        };
        for (const ei of activeEdgeIdxScratch) {
            syncEp(soa.edgeSrcIdx[ei]);
            syncEp(soa.edgeTgtIdx[ei]);
        }
        const alphaScale = activeCount > 24 ? Math.max(0.2, Math.min(1, 16 / Math.sqrt(activeCount))) : 1.0;
        const widthScale = activeCount > 45 ? 0.78 : activeCount > 24 ? 0.9 : 1.0;
        const flowActive =
            state.flowIntensity > 0.01 &&
            activeCount <= 120 &&
            (Boolean(state.selectedId) || state.pathNodeIds.size > 0);
        const prevCap = ctx.lineCap;
        ctx.lineCap = "round";
        resetTerminalBatches();
        for (const i of activeEdgeIdxScratch) drawActiveEdgeItem(i, widthScale, alphaScale, flowActive);
        flushTerminalBatches(ctx, F.theme.cardBg, F.invSqrtK);
        ctx.lineCap = prevCap;
    }
    drawSelectionWaves();
}

function drawHoveredNeighborOutlines(hMix) {
    if (!hoverNeighborDirScratch.size) return;
    const soa = F.soa,
        theme = F.theme,
        isk = F.invSqrtK;
    const groups = [
        ["out", theme.edgeOut ?? theme.activeRingFocus],
        ["in", theme.edgeIn ?? theme.activeRingFocus],
        ["both", theme.activeRingFocus],
    ];
    ctx.lineWidth = 1.45 * isk;
    ctx.globalAlpha = 0.84 * hMix;
    for (const [tag, col] of groups) {
        let any = false;
        for (const [ni, dir] of hoverNeighborDirScratch) {
            if (dir !== tag) continue;
            if (!any) {
                ctx.beginPath();
                any = true;
            }
            const nhw = soa.hw ? soa.hw[ni] : soa.radius[ni],
                nhh = soa.hh ? soa.hh[ni] : soa.radius[ni];
            appendRoundedRectPath(
                soa.x[ni] - nhw,
                soa.y[ni] - nhh,
                nhw * 2,
                nhh * 2,
                Math.min(8, Math.min(nhw, nhh) * 0.45),
            );
        }
        if (any) {
            ctx.strokeStyle = col;
            ctx.stroke();
        }
    }
}

function drawHoveredNodeOverlay() {
    const hovId = state.hoveredId || state.lastHoveredId;
    const hMix = state.hoverNodeMix || 0;
    if (!hovId || hMix <= 0.01) return;
    const soa = F.soa,
        theme = F.theme,
        isk = F.invSqrtK;
    const hIdx = state.nodeIndexById.get(hovId);
    if (hIdx === undefined || hIdx < 0 || hIdx >= soa.count) return;
    const hw = soa.hw ? soa.hw[hIdx] : soa.radius[hIdx],
        hh = soa.hh ? soa.hh[hIdx] : soa.radius[hIdx];
    soa.drawR[hIdx] = Math.max(hw, hh);
    soa.outerR[hIdx] = Math.max(hw, hh) + 1.1 * isk;
    hoverNeighborDirScratch.clear();
    drawIncidentEdgesOverlay(hIdx, 0.92 * hMix, 1.06);
    drawHoveredNeighborOutlines(hMix);
    const hx = soa.x[hIdx],
        hy = soa.y[hIdx],
        isMissing = (soa.flags[hIdx] & 8) !== 0;
    const color = isMissing
        ? (theme.edgeBroken ?? "#ffb4ab")
        : resolveThemeAccentColor(soa.paletteColors[soa.colorIdx[hIdx]] ?? "#8fa3ff", theme.isLight);
    const cr = Math.min(8, Math.min(hw, hh) * 0.45);
    ctx.globalAlpha = 0.24 * hMix;
    ctx.strokeStyle = isMissing ? color : theme.haloHover;
    ctx.lineWidth = 5.4 * isk;
    drawRoundedPill(
        hx - hw - 1.4 * isk,
        hy - hh - 1.4 * isk,
        (hw + 1.4 * isk) * 2,
        (hh + 1.4 * isk) * 2,
        cr + 1.2 * isk,
    );
    ctx.stroke();
    ctx.globalAlpha = 0.96 * hMix;
    ctx.lineWidth = 1.9 * isk;
    ctx.strokeStyle = isMissing ? color : theme.activeRingFocus;
    drawRoundedPill(hx - hw, hy - hh, hw * 2, hh * 2, cr);
    if (isMissing) ctx.setLineDash?.([4 * isk, 3 * isk]);
    ctx.stroke();
    if (isMissing) ctx.setLineDash?.([]);
    const label = state.nodes[hIdx]?.label;
    if (!label || hw * 2 * F.k >= 24) return;
    const fs = Math.max(9.5, Math.min(12.5, 10.8 / Math.pow(F.k, 0.35))) * 1.06,
        ly = hy + hh + 5.5 * isk;
    const pw = measureTextWidthFast(label, fs, 600) + 11.6 * isk,
        ph = fs + 4.8 * isk;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.font = `600 ${fs}px ${UI_FONT_STACK}`;
    ctx.globalAlpha = 0.96 * hMix;
    ctx.fillStyle = theme.pillBg;
    drawRoundedPill(hx - pw * 0.5, ly - 2.4 * isk, pw, ph, 5 * isk);
    ctx.fill();
    ctx.globalAlpha = 0.65 * hMix;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.05 * isk;
    ctx.stroke();
    ctx.globalAlpha = hMix;
    ctx.fillStyle = theme.activeLabelText;
    ctx.fillText(label, hx, ly);
}

function bucketVisibleNode(i) {
    const soa = F.soa,
        bodyAlpha = soa.renderAlpha[i],
        fl = soa.flags[i];
    if (
        Math.max(soa.pathMix[i], soa.focusMix[i], soa.cycleMix[i], soa.inMix[i], soa.outMix[i]) > 0.02 ||
        (fl & 9) !== 0
    ) {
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
    if (fl & 2) severeHealthIdxScratch.push(i);
    else if (fl & 4) warnHealthIdxScratch.push(i);
}

function classifyVisibleNodeForDraw(i, isMacro, collectBodies) {
    const soa = F.soa;
    if (soa.renderAlpha[i] <= 0.01) return;
    const lift = Math.max(soa.focusMix[i], soa.pathMix[i]);
    const dr =
        Math.max(3, soa.radius[i] * (1 + soa.scaleOffset[i]) + lift * 1.15) * (isMacro && collectBodies ? 1.45 : 1);
    soa.drawR[i] = dr;
    soa.outerR[i] = dr + (0.65 + lift * 0.55) * F.invSqrtK;
    if (collectBodies) bucketVisibleNode(i);
    const isHovered = Boolean(state.hoveredId && state.nodes[i]?.id === state.hoveredId);
    const screenW = (soa.hw ? soa.hw[i] : soa.radius[i]) * 2 * F.k;
    if (isHovered && screenW < 14) return;
    if (isHovered || lift > 0.06 || (soa.flags[i] & 1) !== 0) {
        if (activeLabelIdxScratch.length < 1200) activeLabelIdxScratch.push(i);
        return;
    }
    if (restingLabelIdxScratch.length >= 2400) return;
    const mz = soa.minZoomForLabel[i];
    if (screenW >= 14 || (F.k >= mz && (mz <= 0 ? 0.9 : smoothstep(mz, mz + 0.35, F.k) * 0.88) > 0.04))
        restingLabelIdxScratch.push(i);
}

function drawFeaturedNodeItem(i) {
    const soa = F.soa,
        theme = F.theme,
        isk = F.invSqrtK;
    const {
        x: xs,
        y: ys,
        renderAlpha,
        focusMix,
        inMix,
        outMix,
        pathMix,
        cycleMix,
        flags,
        colorIdx,
        paletteColors,
    } = soa;
    const ba = renderAlpha[i],
        fm = focusMix[i],
        im = inMix[i],
        om = outMix[i],
        pm = pathMix[i],
        cm = cycleMix[i];
    const hw = soa.hw ? soa.hw[i] : soa.radius[i],
        hh = soa.hh ? soa.hh[i] : soa.radius[i],
        cr = Math.min(8, Math.min(hw, hh) * 0.45),
        screenW = hw * 2 * F.k;
    const color = resolveThemeAccentColor(paletteColors[colorIdx[i]] ?? theme.activeRingFocus, theme.isLight),
        activeLift = Math.max(fm, pm);
    const cPath = theme.edgePath ?? "#6ee7b7",
        cBroken = theme.edgeBroken ?? "#ffb4ab",
        cIn = theme.edgeIn ?? "#7cd4ff",
        cOut = theme.edgeOut ?? "#ffba52";
    if ((flags[i] & 8) !== 0) {
        ctx.globalAlpha = ba * 0.16;
        ctx.fillStyle = cBroken;
        drawRoundedPill(xs[i] - hw, ys[i] - hh, hw * 2, hh * 2, cr);
        ctx.fill();
        ctx.globalAlpha = ba * 0.95;
        ctx.strokeStyle = fm > 0.35 ? theme.activeRingFocus : cBroken;
        ctx.lineWidth = (1.5 + activeLift * 0.8) * isk;
        ctx.setLineDash?.([4 * isk, 3 * isk]);
        ctx.stroke();
        ctx.setLineDash?.([]);
        return;
    }
    const haloMix = Math.max(pm, fm, cm * 0.75);
    if (haloMix > 0.02) {
        ctx.globalAlpha = ba * haloMix * 0.22;
        ctx.fillStyle = pm >= fm && pm > 0.1 ? cPath : cm > fm && cm > 0.1 ? cBroken : theme.activeRingFocus;
        drawRoundedPill(
            xs[i] - hw - 3 * isk,
            ys[i] - hh - 3 * isk,
            (hw + 3 * isk) * 2,
            (hh + 3 * isk) * 2,
            cr + 2 * isk,
        );
        ctx.fill();
    }
    ctx.globalAlpha = ba;
    ctx.fillStyle = screenW >= 24 ? (flags[i] & 16 ? theme.cardPeripheralBg : theme.cardBg) : color;
    drawRoundedPill(xs[i] - hw, ys[i] - hh, hw * 2, hh * 2, cr);
    ctx.fill();
    if (screenW >= 24) {
        ctx.fillStyle = color;
        ctx.fillRect(xs[i] - hw, ys[i] - hh + 2, Math.min(4.5, hw * 0.16), Math.max(2, hh * 2 - 4));
    }
    const roleMix = Math.max(pm, fm, cm, im, om);
    ctx.lineWidth = (1.1 + activeLift * 1.0) * isk;
    ctx.strokeStyle =
        roleMix > 0.02
            ? pm >= roleMix - 0.01
                ? cPath
                : fm >= roleMix - 0.01
                  ? theme.activeRingFocus
                  : cm >= roleMix - 0.01
                    ? cBroken
                    : im >= om
                      ? cIn
                      : cOut
            : (theme.cardBorder ?? theme.nodeStroke);
    ctx.globalAlpha = ba * (roleMix > 0.02 ? Math.max(0.75, roleMix) : 0.85);
    ctx.stroke();
}

function drawFallbackCanvasNodes() {
    const { soa, theme, k, invSqrtK: isk } = F,
        { x: xs, y: ys, hw: hws, hh: hhs, renderAlpha, paletteColors: pal } = soa;
    ctx.lineWidth = 1.05 * isk;
    ctx.strokeStyle = theme.cardBorder ?? theme.nodeStroke;
    for (const [ci, bucket] of restingColorBuckets) {
        if (!bucket.length) continue;
        const asCard = (hws ? hws[bucket[0]] : soa.radius[bucket[0]]) * 2 * k >= 26;
        const accent = resolveThemeAccentColor(pal[ci] ?? theme.activeRingFocus, theme.isLight);
        ctx.globalAlpha = renderAlpha[bucket[0]];
        ctx.fillStyle = asCard ? (theme.cardBg ?? theme.pillBg) : accent;
        ctx.beginPath();
        for (const i of bucket) {
            const hw = hws ? hws[i] : soa.radius[i],
                hh = hhs ? hhs[i] : soa.radius[i];
            appendRectPath(xs[i] - hw, ys[i] - hh, hw * 2, hh * 2);
        }
        ctx.fill();
        if (asCard) {
            ctx.stroke();
            ctx.fillStyle = accent;
            ctx.beginPath();
            for (const i of bucket) {
                const hw = hws ? hws[i] : soa.radius[i],
                    hh = hhs ? hhs[i] : soa.radius[i];
                appendRectPath(xs[i] - hw, ys[i] - hh + 2, Math.min(4.5, hw * 0.16), Math.max(2, hh * 2 - 4));
            }
            ctx.fill();
        }
    }
    ctx.globalAlpha = 0.82;
    for (const [list, col] of [
        [severeHealthIdxScratch, theme.healthSevere],
        [warnHealthIdxScratch, theme.healthWarn],
    ]) {
        if (!list.length) continue;
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.3 * isk;
        ctx.beginPath();
        for (const i of list) {
            const hw = (hws ? hws[i] : soa.radius[i]) + 1.8 * isk,
                hh = (hhs ? hhs[i] : soa.radius[i]) + 1.8 * isk;
            appendRectPath(xs[i] - hw, ys[i] - hh, hw * 2, hh * 2);
        }
        ctx.stroke();
    }
    for (const i of featuredIdxScratch) drawFeaturedNodeItem(i);
}

function paintCardSubLabel(n, deg, syms, cfg) {
    const subFs = cfg.fs * 0.8,
        subFont = `500 ${subFs}px ${UI_FONT_STACK}`;
    let lastFont = cfg.lastFont;
    if (subFont !== lastFont) {
        ctx.font = subFont;
        lastFont = subFont;
    }
    ctx.globalAlpha = cfg.alpha * 0.78;
    ctx.fillStyle = F.theme.subLabelText ?? F.theme.labelText;
    const subText = syms > 0 ? `${syms} sym  ${deg} links` : `${n.kind || "node"}${deg > 0 ? `  ${deg} links` : ""}`;
    ctx.fillText(fitSingleLinePretext(subText, cfg.maxW, subFs, 500).text, cfg.leftX, cfg.cy + cfg.hh * 0.34);
    return lastFont;
}

function drawCardInnerLabel(i, n, hw, hh, screenW, screenH, alpha, lastFont) {
    const theme = F.theme,
        soa = F.soa,
        padL = Math.max(7.5, Math.min(11, hw * 0.15)),
        maxW = Math.max(14, hw * 2 - padL - 8);
    const isTier3 = screenW >= 78 && screenH >= 26,
        weight = isTier3 ? 600 : 500,
        syms = n.symCount ?? 0;
    const allowWrap = screenW >= 26 && screenH >= 15 && !(isTier3 && syms > 0);
    const baseFs = Math.max(6.2, Math.min(10.6, hh * (isTier3 ? 0.48 : 0.62), 14.2 / Math.pow(Math.max(1, F.k), 0.54)));
    const titleFit = fitAdaptiveTextPretext(
        getCachedLabelEntry(n, weight, allowWrap),
        maxW,
        allowWrap ? hh * 1.72 : hh * 1.4,
        [baseFs, Math.max(5.8, baseFs * 0.84)],
        allowWrap ? 2 : 1,
        weight,
        "ui",
        1.12,
    );
    const fs = titleFit.fontSize,
        twoLine = titleFit.lines.length > 1,
        drawSub = isTier3 && !twoLine,
        leftX = soa.x[i] - hw + padL,
        cy = soa.y[i];
    if (activeEdgeIdxScratch.length > 0 || state.hoveredId) {
        ctx.globalAlpha = Math.min(0.9, alpha * 0.88);
        ctx.fillStyle = soa.flags[i] & 16 ? (theme.cardPeripheralBg ?? theme.cardBg) : theme.cardBg;
        drawRoundedPill(leftX - 2, cy - hh + 2.5, Math.max(8, hw * 2 - padL - 2), Math.max(6, hh * 2 - 5), 4);
        ctx.fill();
    }
    const fontStr = `${weight} ${fs}px ${UI_FONT_STACK}`;
    if (fontStr !== lastFont) {
        ctx.font = fontStr;
        lastFont = fontStr;
    }
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.globalAlpha = alpha;
    ctx.fillStyle = Math.max(soa.focusMix[i], soa.pathMix[i]) > 0.35 ? theme.activeLabelText : theme.labelText;
    if (twoLine) {
        const lh = fs * 1.12;
        ctx.fillText(titleFit.lines[0], leftX, cy - lh * 0.48);
        ctx.fillText(titleFit.lines[1], leftX, cy + lh * 0.52);
        return lastFont;
    }
    ctx.fillText(titleFit.lines[0] ?? "", leftX, drawSub ? cy - hh * 0.28 : cy + 0.4);
    return drawSub
        ? paintCardSubLabel(n, soa.degree[i] ?? 0, syms, { leftX, cy, hh, maxW, fs, alpha, lastFont })
        : lastFont;
}

function drawActiveNodeLabels(baseFs, margin) {
    const soa = F.soa,
        theme = F.theme,
        isk = F.invSqrtK,
        nodes = state.nodes;
    if (activeLabelIdxScratch.length > 1) {
        activeLabelIdxScratch.sort((a, b) => {
            const aSel = nodes[a]?.id === state.selectedId ? 1 : 0,
                bSel = nodes[b]?.id === state.selectedId ? 1 : 0;
            if (aSel !== bSel) return bSel - aSel;
            const diff = Math.max(soa.focusMix[b], soa.pathMix[b]) - Math.max(soa.focusMix[a], soa.pathMix[a]);
            return Math.abs(diff) > 0.05 ? diff : soa.degree[b] - soa.degree[a];
        });
    }
    let lastFont = "",
        placed = 0;
    for (let idx = 0; idx < activeLabelIdxScratch.length && placed < 500; idx++) {
        const i = activeLabelIdxScratch[idx],
            n = nodes[i],
            alpha = Math.max(soa.labelAlpha[i], 0.85) * Math.min(1, soa.renderAlpha[i] * 1.35);
        if (alpha <= 0.02 || !n?.label) continue;
        const hw = soa.hw ? soa.hw[i] : soa.radius[i],
            hh = soa.hh ? soa.hh[i] : soa.radius[i],
            screenW = hw * 2 * F.k,
            screenH = hh * 2 * F.k;
        if (screenW >= 14) {
            lastFont = drawCardInnerLabel(i, n, hw, hh, screenW, screenH, alpha, lastFont);
            lastDrawnNodeLabelBoxes.push({
                id: n.id,
                minX: soa.x[i] - hw,
                maxX: soa.x[i] + hw,
                minY: soa.y[i] - hh,
                maxY: soa.y[i] + hh,
            });
            placed++;
            continue;
        }
        const pillMix = Math.max(soa.focusMix[i], soa.pathMix[i]);
        if (pillMix <= 0.06) continue;
        const fs = baseFs * (pillMix > 0.35 ? 1.06 : 1.03),
            ly = soa.y[i] + hh + (4.5 + pillMix * 1.2) * isk,
            tw = measureTextWidthFast(getCachedLabelEntry(n, 600, false), fs, 600);
        const px = 5.8 * isk,
            py = 2.4 * isk,
            minX = soa.x[i] - tw * 0.5 - px,
            maxX = soa.x[i] + tw * 0.5 + px,
            minY = ly - py,
            maxY = ly + fs + py;
        if (n.id !== state.selectedId && overlapsPlacedBox(placedLabelBoxesScratch, minX, maxX, minY, maxY, margin))
            continue;
        placedLabelBoxesScratch.push(minX, maxX, minY, maxY);
        lastDrawnNodeLabelBoxes.push({ id: n.id, minX, maxX, minY, maxY });
        placed++;
        const aFont = `600 ${fs}px ${UI_FONT_STACK}`;
        if (aFont !== lastFont) {
            ctx.font = aFont;
            lastFont = aFont;
        }
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.globalAlpha = alpha * pillMix * 0.92;
        ctx.fillStyle = theme.pillBg;
        drawRoundedPill(minX, minY, maxX - minX, maxY - minY, 5 * isk);
        ctx.fill();
        ctx.globalAlpha = alpha * pillMix * 0.6;
        ctx.strokeStyle =
            soa.pathMix[i] > 0.5 ? (F.theme.edgePath ?? "#6ee7b7") : resolveThemeAccentColor(n.color, theme.isLight);
        ctx.lineWidth = 1.05 * isk;
        ctx.stroke();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = pillMix > 0.35 ? theme.activeLabelText : theme.brightLabelText;
        ctx.fillText(n.label, soa.x[i], ly);
    }
    return lastFont;
}

function drawVisibleNodeLabels() {
    const soa = F.soa,
        baseFs = Math.max(9.5, Math.min(12.5, 10.8 / Math.pow(F.k, 0.35))),
        margin = 3 / F.k;
    placedLabelBoxesScratch.length = 0;
    lastDrawnNodeLabelBoxes.length = 0;
    for (let b = 0; b < placedPillBoxes.length; b++) placedLabelBoxesScratch.push(placedPillBoxes[b]);
    let lastFont = drawActiveNodeLabels(baseFs, margin),
        rPlaced = 0;
    if (!restingLabelIdxScratch.length) return;
    if (restingLabelIdxScratch.length > 1)
        restingLabelIdxScratch.sort(
            (a, b) => soa.degree[b] - soa.degree[a] || soa.minZoomForLabel[a] - soa.minZoomForLabel[b],
        );
    for (let idx = 0; idx < restingLabelIdxScratch.length && rPlaced < 1400; idx++) {
        if ((rPlaced & 63) === 63 && performance.now() - F.frameT0 > 10) break;
        const i = restingLabelIdxScratch[idx],
            n = state.nodes[i],
            hw = soa.hw ? soa.hw[i] : soa.radius[i],
            hh = soa.hh ? soa.hh[i] : soa.radius[i];
        const screenW = hw * 2 * F.k,
            screenH = hh * 2 * F.k;
        if (!n?.label || screenW < 14) continue;
        const alpha = Math.min(1, soa.renderAlpha[i] * 1.25) * smoothstep(14, 24, screenW);
        if (alpha <= 0.04) continue;
        lastFont = drawCardInnerLabel(i, n, hw, hh, screenW, screenH, alpha, lastFont);
        lastDrawnNodeLabelBoxes.push({
            id: n.id,
            minX: soa.x[i] - hw,
            maxX: soa.x[i] + hw,
            minY: soa.y[i] - hh,
            maxY: soa.y[i] + hh,
        });
        rPlaced++;
    }
}

function drawVisibleNodesAndLabels() {
    const soa = F.soa;
    restingLabelIdxScratch.length = 0;
    activeLabelIdxScratch.length = 0;
    if (F.glActive && F.k < 0.2 && state.channelsAreNeutral && soa.count > 2500) {
        for (let i = 0; i < soa.count; i++) {
            if (soa.flags[i] & 1 && soa.x[i] >= F.x0 && soa.x[i] <= F.x1 && soa.y[i] >= F.y0 && soa.y[i] <= F.y1)
                classifyVisibleNodeForDraw(i, false, false);
        }
        drawVisibleNodeLabels();
        return;
    }
    if (!state.quadtree || state.quadtree.nodeCount !== soa.count) buildSpatialQuadtree(state.nodes);
    const minCellPx = soa.count > 2500 && F.k < 0.72 && state.channelsAreNeutral ? (F.k < 0.28 ? 36 : 18) : 0;
    state.quadtree.queryViewport(
        F.x0,
        F.x1,
        F.y0,
        F.y1,
        F.k,
        soa.x,
        soa.y,
        soa.radius,
        minCellPx,
        visibleNodeIdxScratch,
        macroNodeIdxScratch,
    );
    if (!F.glActive) {
        for (const b of restingColorBuckets.values()) b.length = 0;
        featuredIdxScratch.length = 0;
        severeHealthIdxScratch.length = 0;
        warnHealthIdxScratch.length = 0;
    }
    for (const i of visibleNodeIdxScratch) classifyVisibleNodeForDraw(i, false, !F.glActive);
    for (const i of macroNodeIdxScratch) classifyVisibleNodeForDraw(i, true, !F.glActive);
    if (!F.glActive) drawFallbackCanvasNodes();
    drawVisibleNodeLabels();
}

export function drawCanvas() {
    const rect = getCanvasRect(),
        dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(rect.width * dpr),
        targetH = Math.round(rect.height * dpr);
    if (el.canvas.width !== targetW || el.canvas.height !== targetH) {
        el.canvas.width = targetW;
        el.canvas.height = targetH;
    }

    const { x: tx, y: ty, k } = state.cam,
        padW = 85 / k,
        invSqrtK = 1 / Math.sqrt(k);
    const edgeCount = state.edges.length;
    const isDenseSymbols = state.activeTab === VIEWER_TABS.SYMBOLS && edgeCount > 350;
    const theme = getCanvasTheme(),
        soa = ensureSoABuffers();
    const baseBgAlpha =
        edgeCount > 2000
            ? theme.isLight
                ? 0.085
                : 0.07
            : edgeCount > 800
              ? theme.isLight
                  ? 0.12
                  : 0.1
              : edgeCount > 250
                ? 0.16
                : 0.22;
    const bgEdgeAlpha = Math.max(0.022, baseBgAlpha - state.focusMix * (baseBgAlpha - 0.022));
    if (state.hullsDirty) rebuildClusterHulls();
    const glActive =
        isWebGL2Active() && renderWebGL2Frame(rect, dpr, soa, k, invSqrtK, bgEdgeAlpha, isDenseSymbols, theme);

    Object.assign(F, {
        soa,
        theme,
        k,
        invSqrtK,
        frameT0: performance.now(),
        arrowLen: Math.min(8.2, Math.max(4.5, 5.8 * invSqrtK)),
        bgEdgeAlpha,
        isDenseSymbols,
        glActive,
        drawBgArrows: isDenseSymbols
            ? state.focusMix < 0.85 && k > 0.85
            : (state.focusMix < 0.92 && k > 0.55) || k > 0.72,
        x0: -tx / k - padW,
        x1: (rect.width - tx) / k + padW,
        y0: -ty / k - padW,
        y1: (rect.height - ty) / k + padW,
    });

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.translate(tx, ty);
    ctx.scale(k, k);
    drawWorldGrid();
    drawClusterHulls();
    drawVisibleEdgesLOD();
    drawActiveEdgesAndRipples();
    drawHoveredContainerOverlay();
    drawClusterHeaderPills();
    drawVisibleNodesAndLabels();
    drawHoveredNodeOverlay();
    ctx.restore();
}
