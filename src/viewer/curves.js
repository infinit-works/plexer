/**
 * Zero-dependency port-anchored cubic S-curve math and De Casteljau splitting.
 * Shared across macro folder highways, WebGL2 resting edges, and Canvas2D active/hover curves.
 */

export function evalCubic(t, p0, c1, c2, p3) {
    const inv = 1 - t;
    return inv * inv * inv * p0 + 3 * inv * inv * t * c1 + 3 * inv * t * t * c2 + t * t * t * p3;
}

function evalCubicDeriv(t, p0, c1, c2, p3) {
    const inv = 1 - t;
    return 3 * inv * inv * (c1 - p0) + 6 * inv * t * (c2 - c1) + 3 * t * t * (p3 - c2);
}

/** De Casteljau prefix split [0, t] of a cubic Bezier into `out`. */
export function splitCubicPrefix(p0x, p0y, c1x, c1y, c2x, c2y, p3x, p3y, t, out) {
    const ct = t < 0 ? 0 : t > 1 ? 1 : t;
    const q0x = p0x + (c1x - p0x) * ct,
        q0y = p0y + (c1y - p0y) * ct;
    const q1x = c1x + (c2x - c1x) * ct,
        q1y = c1y + (c2y - c1y) * ct;
    const q2x = c2x + (p3x - c2x) * ct,
        q2y = c2y + (p3y - c2y) * ct;
    const r0x = q0x + (q1x - q0x) * ct,
        r0y = q0y + (q1y - q0y) * ct;
    const r1x = q1x + (q2x - q1x) * ct,
        r1y = q1y + (q2y - q1y) * ct;
    out.p0x = p0x;
    out.p0y = p0y;
    out.c1x = q0x;
    out.c1y = q0y;
    out.c2x = r0x;
    out.c2y = r0y;
    out.p3x = r0x + (r1x - r0x) * ct;
    out.p3y = r0y + (r1y - r0y) * ct;
    return out;
}

/** De Casteljau sub-curve [t0, t1] of a cubic Bezier into `out`. */
export function splitCubicSubcurve(p0x, p0y, c1x, c1y, c2x, c2y, p3x, p3y, t0, t1, out) {
    const a = Math.max(0, Math.min(1, t0)),
        b = Math.max(a, Math.min(1, t1));
    if (b - a <= 1e-5) {
        const x = evalCubic(a, p0x, c1x, c2x, p3x),
            y = evalCubic(a, p0y, c1y, c2y, p3y);
        out.p0x = out.c1x = out.c2x = out.p3x = x;
        out.p0y = out.c1y = out.c2y = out.p3y = y;
        return out;
    }
    const q0x = p0x + (c1x - p0x) * a,
        q0y = p0y + (c1y - p0y) * a;
    const q1x = c1x + (c2x - c1x) * a,
        q1y = c1y + (c2y - c1y) * a;
    const q2x = c2x + (p3x - c2x) * a,
        q2y = c2y + (p3y - c2y) * a;
    const r0x = q0x + (q1x - q0x) * a,
        r0y = q0y + (q1y - q0y) * a;
    const r1x = q1x + (q2x - q1x) * a,
        r1y = q1y + (q2y - q1y) * a;
    const s0x = r0x + (r1x - r0x) * a,
        s0y = r0y + (r1y - r0y) * a;
    const u = (b - a) / Math.max(1e-5, 1 - a);
    return splitCubicPrefix(s0x, s0y, r1x, r1y, q2x, q2y, p3x, p3y, u, out);
}

/** Deterministic [-1, 1] port slot spread from endpoint indices to prevent arrowhead pile-ups. */
export function computePortSlotBias(sIdx, tIdx) {
    const h = (((sIdx + 1) * 2654435761) ^ ((tIdx + 1) * 2246822519)) >>> 0;
    return ((h % 11) - 5) / 5;
}

/**
 * Compute a port-anchored cubic S-curve between two rounded-rect cards/containers.
 * Exits right->left (or left->right for back-edges) on horizontal flow, and bottom->top
 * (or top->bottom) when vertically stacked, with smooth port spread and bidir separation.
 */
function computeAxisPort(aS, aT, bS, bT, halfA_S, halfA_T, halfB_S, halfB_T, isBidir, slotBias, cfg) {
    const dir = aT >= aS ? 1 : -1;
    const bidirOffS = isBidir ? dir * Math.min(cfg.bidirCap, halfB_S * cfg.bidirRatio) : 0;
    const bidirOffT = isBidir ? dir * Math.min(cfg.bidirCap, halfB_T * cfg.bidirRatio) : 0;
    const spreadS = slotBias * halfB_S * cfg.spreadS,
        spreadT = slotBias * halfB_T * cfg.spreadT;
    const db = bT - bS,
        absDb = Math.abs(db);
    const biasS = Math.max(-halfB_S * cfg.clamp, Math.min(halfB_S * cfg.clamp, db * cfg.pull + bidirOffS + spreadS));
    const biasT = Math.max(-halfB_T * cfg.clamp, Math.min(halfB_T * cfg.clamp, -db * cfg.pull + bidirOffT + spreadT));
    const p0a = aS + dir * (halfA_S + cfg.padS),
        p0b = bS + biasS;
    const p3a = aT - dir * (halfA_T + cfg.padT),
        p3b = bT + biasT;
    const span = (p3a - p0a) * dir;
    const handle =
        span > 6
            ? Math.max(cfg.minFwd, Math.min(cfg.maxFwd, span * 0.45 + Math.min(cfg.crossCap, absDb * 0.12)))
            : Math.max(cfg.minBack, Math.min(cfg.maxBack, Math.abs(span) * 0.4 + absDb * cfg.backCross + cfg.backBase));
    return { p0a, p0b, p3a, p3b, c1a: p0a + dir * handle, c1b: p0b, c2a: p3a - dir * handle, c2b: p3b };
}

const HORIZ_PORT_CFG = {
    bidirCap: 5.5,
    bidirRatio: 0.36,
    spreadS: 0.24,
    spreadT: 0.28,
    clamp: 0.56,
    pull: 0.06,
    padS: 1.4,
    padT: 2.0,
    minFwd: 16,
    maxFwd: 132,
    crossCap: 34,
    minBack: 22,
    maxBack: 84,
    backCross: 0.25,
    backBase: 24,
};
const VERT_PORT_CFG = {
    bidirCap: 7.5,
    bidirRatio: 0.3,
    spreadS: 0.42,
    spreadT: 0.5,
    clamp: 0.62,
    pull: 0.14,
    padS: 1.4,
    padT: 2.0,
    minFwd: 14,
    maxFwd: 118,
    crossCap: 28,
    minBack: 18,
    maxBack: 76,
    backCross: 0.22,
    backBase: 20,
};

export function computePortAnchoredCubic(sx, sy, sHw, sHh, tx, ty, tHw, tHh, isBidir, out, slotBias = 0) {
    const dx = tx - sx,
        dy = ty - sy,
        dist = Math.hypot(dx, dy) || 1;
    const absDx = Math.abs(dx),
        absDy = Math.abs(dy);
    const clearX = absDx - (sHw + tHw),
        clearY = absDy - (sHh + tHh);
    const horizontal = clearX >= 6 || (clearY < 6 && absDx * 0.78 >= absDy);
    let p0x, p0y, p3x, p3y, c1x, c1y, c2x, c2y;
    if (horizontal) {
        const r = computeAxisPort(sx, tx, sy, ty, sHw, tHw, sHh, tHh, isBidir, slotBias, HORIZ_PORT_CFG);
        p0x = r.p0a;
        p0y = r.p0b;
        p3x = r.p3a;
        p3y = r.p3b;
        c1x = r.c1a;
        c1y = r.c1b;
        c2x = r.c2a;
        c2y = r.c2b;
    } else {
        const r = computeAxisPort(sy, ty, sx, tx, sHh, tHh, sHw, tHw, isBidir, slotBias, VERT_PORT_CFG);
        p0x = r.p0b;
        p0y = r.p0a;
        p3x = r.p3b;
        p3y = r.p3a;
        c1x = r.c1b;
        c1y = r.c1a;
        c2x = r.c2b;
        c2y = r.c2a;
    }
    out.p0x = p0x;
    out.p0y = p0y;
    out.c1x = c1x;
    out.c1y = c1y;
    out.c2x = c2x;
    out.c2y = c2y;
    out.p3x = p3x;
    out.p3y = p3y;
    out.dist = Math.hypot(p3x - p0x, p3y - p0y) || dist;
    return out;
}

const geomCubicScratch = { p0x: 0, p0y: 0, c1x: 0, c1y: 0, c2x: 0, c2y: 0, p3x: 0, p3y: 0, dist: 0 };
const geomSubScratch = { p0x: 0, p0y: 0, c1x: 0, c1y: 0, c2x: 0, c2y: 0, p3x: 0, p3y: 0 };

/** Populate cached port-anchored cubic + trimmed shaft geometry directly on an edge object. */
export function ensureEdgeCubicGeom(e, soa, sIdx, tIdx, arrowLen, posVer) {
    if (e._clipVer === posVer && Math.abs((e._clipArrow ?? 0) - arrowLen) <= 0.35) return;
    const sHw = (soa.hw ? soa.hw[sIdx] : soa.radius[sIdx]) || 5,
        sHh = (soa.hh ? soa.hh[sIdx] : soa.radius[sIdx]) || 5;
    const tHw = (soa.hw ? soa.hw[tIdx] : soa.radius[tIdx]) || 5,
        tHh = (soa.hh ? soa.hh[tIdx] : soa.radius[tIdx]) || 5;
    const isBidir = (soa.edgeFlags[e._idx ?? 0] & 4) !== 0;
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
        geomCubicScratch,
        computePortSlotBias(sIdx, tIdx),
    );
    const dTipX = evalCubicDeriv(1, c.p0x, c.c1x, c.c2x, c.p3x);
    const dTipY = evalCubicDeriv(1, c.p0y, c.c1y, c.c2y, c.p3y);
    const tipSpeed = Math.hypot(dTipX, dTipY) || 1;
    const hasArrow = c.dist > arrowLen * 1.05;
    const tShaft = hasArrow ? Math.max(0.18, 1 - (arrowLen * 0.72) / tipSpeed) : 1;
    const sc = splitCubicPrefix(c.p0x, c.p0y, c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y, tShaft, geomSubScratch);
    Object.assign(e, {
        _p0x: c.p0x,
        _p0y: c.p0y,
        _c1x: c.c1x,
        _c1y: c.c1y,
        _c2x: c.c2x,
        _c2y: c.c2y,
        _p3x: c.p3x,
        _p3y: c.p3y,
        _sc1x: sc.c1x,
        _sc1y: sc.c1y,
        _sc2x: sc.c2x,
        _sc2y: sc.c2y,
        _sp3x: sc.p3x,
        _sp3y: sc.p3y,
        _ux: dTipX / tipSpeed,
        _uy: dTipY / tipSpeed,
        _dist: c.dist,
        _tShaft: tShaft,
        _hasArrow: hasArrow,
        _clipVer: posVer,
        _clipArrow: arrowLen,
    });
}

export function appendTaperedArrowhead(ctx2d, ax, ay, ux, uy, arrowLen) {
    const wing = arrowLen * 0.42,
        notch = arrowLen * 0.76;
    ctx2d.moveTo(ax, ay);
    ctx2d.lineTo(ax - ux * arrowLen - uy * wing, ay - uy * arrowLen + ux * wing);
    ctx2d.lineTo(ax - ux * notch, ay - uy * notch);
    ctx2d.lineTo(ax - ux * arrowLen + uy * wing, ay - uy * arrowLen - ux * wing);
    ctx2d.closePath();
}

const portBatchMap = new Map(),
    arrowBatchMap = new Map();

export function resetTerminalBatches() {
    for (const b of portBatchMap.values()) b.data.length = 0;
    for (const b of arrowBatchMap.values()) b.data.length = 0;
}

function getTerminalBucket(map, color, alpha) {
    const q = Math.round(alpha * 25),
        key = `${color}\0${q}`;
    let b = map.get(key);
    if (!b) map.set(key, (b = { color, alpha: q / 25, data: [] }));
    return b.data;
}

export function queuePortDot(color, alpha, x, y, r) {
    getTerminalBucket(portBatchMap, color, alpha).push(x, y, r);
}

export function queueArrowhead(color, alpha, ax, ay, ux, uy, len) {
    getTerminalBucket(arrowBatchMap, color, alpha).push(ax, ay, ux, uy, len);
}

export function flushTerminalBatches(ctx2d, cardBg, invSqrtK) {
    for (const b of portBatchMap.values()) {
        const d = b.data;
        if (!d.length) continue;
        ctx2d.beginPath();
        for (let k = 0; k < d.length; k += 3) {
            ctx2d.moveTo(d[k] + d[k + 2], d[k + 1]);
            ctx2d.arc(d[k], d[k + 1], d[k + 2], 0, Math.PI * 2);
        }
        ctx2d.globalAlpha = b.alpha * 0.88;
        ctx2d.strokeStyle = cardBg;
        ctx2d.lineWidth = 1.6 * invSqrtK;
        ctx2d.stroke();
        ctx2d.globalAlpha = b.alpha;
        ctx2d.fillStyle = b.color;
        ctx2d.fill();
    }
    for (const b of arrowBatchMap.values()) {
        const d = b.data;
        if (!d.length) continue;
        ctx2d.beginPath();
        for (let k = 0; k < d.length; k += 5)
            appendTaperedArrowhead(ctx2d, d[k], d[k + 1], d[k + 2], d[k + 3], d[k + 4]);
        ctx2d.globalAlpha = b.alpha;
        ctx2d.fillStyle = b.color;
        ctx2d.fill();
    }
}

export function drawCubicFlowStreaks(ctx2d, e, color, flowCore, lineW, alpha, flowPhase, flowIntensity, invSqrtK) {
    const streakCount = e._dist > 140 ? 2 : 1;
    const streakSpan = Math.min(0.24, Math.max(0.09, 28 / Math.max(60, e._dist)));
    const tMax = e._tShaft;
    for (let p = 0; p < streakCount; p++) {
        const rawT = (flowPhase + p / streakCount) % 1;
        const head = rawT * tMax,
            tail = Math.max(0, head - streakSpan * tMax);
        if (head - tail <= 0.008) continue;
        const fade = Math.sin(rawT * Math.PI) * flowIntensity;
        if (fade <= 0.01) continue;
        const sc = splitCubicSubcurve(
            e._p0x,
            e._p0y,
            e._c1x,
            e._c1y,
            e._c2x,
            e._c2y,
            e._p3x,
            e._p3y,
            tail,
            head,
            geomSubScratch,
        );
        ctx2d.beginPath();
        ctx2d.moveTo(sc.p0x, sc.p0y);
        ctx2d.bezierCurveTo(sc.c1x, sc.c1y, sc.c2x, sc.c2y, sc.p3x, sc.p3y);
        ctx2d.globalAlpha = alpha * fade * 0.32;
        ctx2d.strokeStyle = color;
        ctx2d.lineWidth = lineW * 2.25;
        ctx2d.stroke();
        ctx2d.globalAlpha = alpha * fade * 0.94;
        ctx2d.strokeStyle = flowCore;
        ctx2d.lineWidth = Math.max(1.1 * invSqrtK, lineW * 0.88);
        ctx2d.stroke();
    }
}
