/**
 * Zero-dependency WebGL2 instanced SDF renderer for `#graph-gl-canvas`.
 * Renders M3E rounded-rect compound containers, curved edges, and 3-tier semantic-zoom cards in ~3 GPU draw calls.
 */
import {
    el,
    state,
    getCanvasTheme,
    resolveThemeAccentColor,
    requestDraw,
    smoothstep,
    computeHighwayMix,
} from "./state.js";
import { computePortAnchoredCubic, computePortSlotBias, evalCubic } from "./curves.js";

const glCubicScratch = { p0x: 0, p0y: 0, c1x: 0, c1y: 0, c2x: 0, c2y: 0, p3x: 0, p3y: 0, dist: 0 };

const GL_QUAD_VERTS = new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]);
const GL_EDGE_QUAD_VERTS = new Float32Array([0, -1, 1, -1, 0, 1, 0, 1, 1, -1, 1, 1]);
const GL_COLOR_CACHE = new Map();
const GL_EDGE_PALETTE_SCRATCH = new Float32Array(18);

function glParseRgb(hex) {
    let cached = GL_COLOR_CACHE.get(hex);
    if (cached) return cached;
    let r = 0.36,
        g = 0.45,
        b = 0.91;
    if (typeof hex === "string" && hex.startsWith("#")) {
        const h = hex.length === 4 ? hex.slice(1).replace(/./g, "$&$&") : hex.slice(1, 7);
        const num = parseInt(h, 16);
        if (!Number.isNaN(num)) {
            r = ((num >> 16) & 255) / 255;
            g = ((num >> 8) & 255) / 255;
            b = (num & 255) / 255;
        }
    }
    GL_COLOR_CACHE.set(hex, (cached = [r, g, b]));
    return cached;
}

const GL_CONTAINER_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec3 a_color;
layout(location = 3) in vec4 a_params;
layout(location = 4) in float a_cornerR;
uniform vec2 u_res; uniform vec3 u_cam; uniform float u_invSqrtK;
out vec2 v_local; out vec2 v_half; out float v_cornerR; out vec3 v_color;
out float v_flags; out float v_depth; out float v_effAlpha; out float v_focusMix;
void main() {
  float k = u_cam.z;
  vec2 halfExt = a_rect.zw;
  float sd = max(halfExt.x, halfExt.y) * 2.0 * k;
  float flags = a_params.x, depth = a_params.y, baseAlpha = a_params.z, fMix = a_params.w;
  if (sd < 6.0) { gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return; }
  float isFile = mod(flags, 2.0);
  float lodAlpha = isFile > 0.5 ? smoothstep(18.0, 42.0, sd) : smoothstep(8.0, 22.0, sd);
  float effAlpha = max(fMix > 0.15 ? 0.92 : 0.0, baseAlpha * lodAlpha);
  if (effAlpha <= 0.02) { gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return; }
  vec2 cs = a_rect.xy * k + u_cam.xy;
  vec2 mPx = halfExt * k + 14.0;
  if (cs.x < -mPx.x || cs.x > u_res.x + mPx.x || cs.y < -mPx.y || cs.y > u_res.y + mPx.y) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return;
  }
  v_half = halfExt; v_cornerR = min(a_cornerR, min(halfExt.x, halfExt.y));
  v_color = a_color; v_flags = flags; v_depth = depth; v_effAlpha = effAlpha; v_focusMix = fMix;
  float pad = 3.5 * u_invSqrtK + 2.5 / max(k, 0.01);
  v_local = a_quad * (halfExt + pad);
  vec2 sp = (a_rect.xy + v_local) * k + u_cam.xy;
  gl_Position = vec4((sp.x / u_res.x) * 2.0 - 1.0, 1.0 - (sp.y / u_res.y) * 2.0, 0.0, 1.0);
}`;

const GL_CONTAINER_FS = `#version 300 es
precision highp float;
in vec2 v_local; in vec2 v_half; in float v_cornerR; in vec3 v_color;
in float v_flags; in float v_depth; in float v_effAlpha; in float v_focusMix;
uniform float u_pxWorld; uniform float u_invSqrtK;
uniform vec3 u_surf0; uniform vec3 u_surf1; uniform vec3 u_surf2; uniform vec3 u_surfPeriph;
uniform vec3 u_borderSubtle; uniform vec3 u_focusRingColor;
out vec4 outColor;
float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}
void main() {
  float aa = max(u_pxWorld, 0.0001);
  float d = sdRoundedBox(v_local, v_half, v_cornerR);
  float fillCov = smoothstep(aa, -aa, d);
  int fl = int(v_flags + 0.5);
  bool isPeriph = (fl & 2) != 0;
  bool isFile = (fl & 1) != 0;
  vec3 surfCol = isPeriph ? u_surfPeriph : (v_depth < 0.5 ? u_surf0 : v_depth < 1.5 ? u_surf1 : u_surf2);
  float fillA = (isPeriph ? 0.72 : isFile ? 0.84 : 0.90) * v_effAlpha * fillCov;
  vec3 fillRgb = surfCol;
  if (!isPeriph && !isFile && fillCov > 0.001) {
    float stripeH = min(3.2 * u_invSqrtK, v_half.y * 0.25);
    float topMask = smoothstep(-v_half.y + stripeH + aa, -v_half.y + stripeH - aa, v_local.y);
    fillRgb = mix(surfCol, v_color, topMask * (0.68 + v_focusMix * 0.30));
  }
  vec4 acc = vec4(fillRgb * fillA, fillA);
  float sw = (isFile ? 0.95 : 1.15) * u_invSqrtK + v_focusMix * 0.85 * u_invSqrtK;
  float hw = max(sw * 0.5, aa * 0.55);
  float bCov = smoothstep(hw + aa, max(0.0, hw - aa), abs(d));
  if (bCov > 0.001) {
    vec3 bCol = mix(u_borderSubtle, v_focusMix > 0.45 ? u_focusRingColor : v_color, max(v_focusMix * 0.9, isPeriph ? 0.08 : 0.22));
    float ba = min(0.95, ((isPeriph ? 0.55 : 0.82) + v_focusMix * 0.18) * v_effAlpha) * bCov;
    acc = vec4(bCol * ba, ba) + acc * (1.0 - ba);
  }
  if (acc.a <= 0.002) discard;
  outColor = acc;
}`;

const GL_EDGE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec4 a_seg;
layout(location = 2) in vec3 a_meta;
uniform vec2 u_res; uniform vec3 u_cam; uniform float u_lineWidthPx; uniform float u_minLenPx;
out float v_perp; out float v_halfPx; out float v_heavy; out float v_kind; out float v_segPos;
void main() {
  float k = u_cam.z;
  vec2 p0 = a_seg.xy * k + u_cam.xy, p1 = a_seg.zw * k + u_cam.xy;
  if ((p0.x < -40.0 && p1.x < -40.0) || (p0.x > u_res.x + 40.0 && p1.x > u_res.x + 40.0) ||
      (p0.y < -40.0 && p1.y < -40.0) || (p0.y > u_res.y + 40.0 && p1.y > u_res.y + 40.0)) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return;
  }
  vec2 d = p1 - p0; float len = length(d);
  if (len < u_minLenPx) { gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return; }
  vec2 dir = d / len, norm = vec2(-dir.y, dir.x);
  float heavy = a_meta.x, kind = a_meta.y, arcOff = a_meta.z;
  float halfPx = (u_lineWidthPx * (kind > 4.5 ? 1.25 : (heavy > 0.5 ? 1.2 : 1.0))) * 0.5;
  float expandPx = halfPx + 0.85;
  float endPad = min(0.45, halfPx * 0.6);
  vec2 sp = mix(p0 - dir * endPad, p1 + dir * endPad, a_quad.x) + norm * (a_quad.y * expandPx);
  v_perp = a_quad.y * expandPx; v_halfPx = halfPx; v_heavy = heavy; v_kind = kind;
  v_segPos = arcOff >= 0.0 ? (arcOff * k + a_quad.x * len) : -1.0;
  gl_Position = vec4((sp.x / u_res.x) * 2.0 - 1.0, 1.0 - (sp.y / u_res.y) * 2.0, 0.0, 1.0);
}`;

const GL_EDGE_FS = `#version 300 es
precision highp float;
in float v_perp; in float v_halfPx; in float v_heavy; in float v_kind; in float v_segPos;
uniform vec3 u_edgePalette[6]; uniform vec3 u_heavyColor; uniform float u_baseAlpha;
out vec4 outColor;
void main() {
  int kIdx = clamp(int(v_kind + 0.5), 0, 5);
  if (kIdx == 5 && v_segPos >= 0.0 && fract(v_segPos / 9.5) > 0.58) discard;
  float cov = smoothstep(v_halfPx + 0.75, max(0.0, v_halfPx - 0.35), abs(v_perp));
  if (cov <= 0.01) discard;
  vec3 col = kIdx == 0 ? (v_heavy > 0.5 ? u_heavyColor : u_edgePalette[0]) : u_edgePalette[kIdx];
  float catAlpha = kIdx == 5 ? min(0.84, u_baseAlpha * 2.4)
    : kIdx > 0 ? min(0.70, u_baseAlpha * 1.55)
    : (v_heavy > 0.5 ? min(0.50, u_baseAlpha * 1.22) : u_baseAlpha);
  float a = cov * catAlpha;
  outColor = vec4(col * a, a);
}`;

const GL_NODE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_colFlags;
layout(location = 3) in vec4 a_vis;
uniform vec2 u_res; uniform vec3 u_cam; uniform float u_invSqrtK;
out vec2 v_local; out vec2 v_half; out float v_screenW; out vec3 v_color;
out float v_alpha; out float v_flags; out float v_focusMix; out float v_roleCode;
void main() {
  float k = u_cam.z, alpha = a_vis.y;
  if (alpha <= 0.01) { gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return; }
  float scale = max(0.5, a_vis.x);
  vec2 halfExt = max(vec2(2.2), a_rect.zw * scale);
  vec2 cs = a_rect.xy * k + u_cam.xy;
  vec2 mPx = halfExt * k + 12.0;
  if (cs.x < -mPx.x || cs.x > u_res.x + mPx.x || cs.y < -mPx.y || cs.y > u_res.y + mPx.y) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return;
  }
  float flags = a_colFlags.w;
  float pad = ((flags > 0.5 || a_vis.w > 0.5) ? 4.5 : 1.8) * u_invSqrtK + 2.0 / max(k, 0.01);
  v_local = a_quad * (halfExt + pad); v_half = halfExt; v_screenW = halfExt.x * 2.0 * k;
  v_color = a_colFlags.rgb; v_alpha = alpha; v_flags = flags; v_focusMix = a_vis.z; v_roleCode = a_vis.w;
  vec2 sp = (a_rect.xy + v_local) * k + u_cam.xy;
  gl_Position = vec4((sp.x / u_res.x) * 2.0 - 1.0, 1.0 - (sp.y / u_res.y) * 2.0, 0.0, 1.0);
}`;

const GL_NODE_FS = `#version 300 es
precision highp float;
in vec2 v_local; in vec2 v_half; in float v_screenW; in vec3 v_color;
in float v_alpha; in float v_flags; in float v_focusMix; in float v_roleCode;
uniform float u_k; uniform float u_pxWorld; uniform float u_invSqrtK;
uniform vec3 u_cardBg; uniform vec3 u_cardPeriphBg; uniform vec3 u_cardBorder;
uniform vec3 u_healthSevere; uniform vec3 u_healthWarn; uniform vec3 u_focusRingColor;
uniform vec3 u_rolePath; uniform vec3 u_roleBroken; uniform vec3 u_roleIn; uniform vec3 u_roleOut;
out vec4 outColor;
float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}
vec4 blendOver(vec4 src, vec4 dst) { return src + dst * (1.0 - src.a); }
void main() {
  float aa = max(u_pxWorld, 0.0001);
  float cornerR = min(8.0, min(v_half.x, v_half.y) * 0.45);
  float d = sdRoundedBox(v_local, v_half, cornerR);
  int flags = int(v_flags + 0.5), role = int(floor(v_roleCode + 0.0001));
  float roleMix = role > 0 ? clamp(fract(v_roleCode) / 0.95, 0.0, 1.0) : 0.0;
  bool isPeriph = (flags & 16) != 0;
  bool isMissing = (flags & 8) != 0;
  vec4 acc = vec4(0.0);
  if ((role == 1 || role == 2 || role == 3) && roleMix > 0.01) {
    float haloD = d - (3.2 + 2.0 * max(v_focusMix, roleMix)) * u_invSqrtK;
    vec3 hCol = role == 1 ? u_rolePath : role == 3 ? u_roleBroken : u_focusRingColor;
    float ha = v_alpha * 0.22 * roleMix * smoothstep(aa, -aa, haloD);
    acc = blendOver(vec4(hCol * ha, ha), acc);
  }
  float bodyCov = smoothstep(aa, -aa, d);
  if (bodyCov > 0.001) {
    if (isMissing) {
      float ba = v_alpha * 0.16 * bodyCov;
      acc = blendOver(vec4(v_color * ba, ba), acc);
    } else {
      float cardMix = smoothstep(20.0, 32.0, v_screenW);
      vec3 baseBg = isPeriph ? u_cardPeriphBg : u_cardBg;
      vec3 chipCol = mix(baseBg, v_color, isPeriph ? 0.34 : 0.62);
      vec3 fillRgb = mix(chipCol, baseBg, cardMix);
      if (cardMix > 0.02) {
        float stripeW = max(3.5, min(5.0, v_half.x * 0.12));
        float sMask = smoothstep(-v_half.x + stripeW + aa, -v_half.x + stripeW - aa, v_local.x);
        fillRgb = mix(fillRgb, v_color, sMask * cardMix * (isPeriph ? 0.65 : 0.95));
      }
      if ((flags & 6) != 0 && v_screenW >= 24.0) {
        vec2 dotC = vec2(v_half.x - 6.0, -v_half.y + 6.0);
        float dotR = max(2.4, 2.8 * u_invSqrtK);
        float dDot = length(v_local - dotC) - dotR;
        float dotCov = smoothstep(aa, -aa, dDot);
        vec3 hCol = (flags & 2) != 0 ? u_healthSevere : u_healthWarn;
        fillRgb = mix(fillRgb, hCol, dotCov * 0.95);
      }
      float ba = v_alpha * bodyCov;
      acc = blendOver(vec4(fillRgb * ba, ba), acc);
    }
  }
  float strokeFade = max(smoothstep(14.0, 26.0, v_screenW), max(roleMix, isMissing ? 1.0 : 0.0));
  if (strokeFade > 0.01) {
    float sw = (isMissing ? 1.45 : (1.05 + roleMix * 1.05)) * u_invSqrtK;
    float hw = max(sw * 0.5, aa * 0.55);
    vec3 rCol = role == 1 ? u_rolePath : role == 2 ? u_focusRingColor
      : role == 3 ? u_roleBroken : role == 4 ? u_roleIn
      : role == 5 ? u_roleOut : ((flags & 6) != 0 && v_screenW < 24.0 ? ((flags & 2) != 0 ? u_healthSevere : u_healthWarn) : u_cardBorder);
    float bMix = role > 0 ? roleMix : ((flags & 6) != 0 && v_screenW < 24.0 ? 0.78 : 0.0);
    vec3 bCol = isMissing ? (role == 2 ? u_focusRingColor : v_color) : mix(u_cardBorder, rCol, bMix);
    float dash = isMissing ? step(0.45, fract((v_local.x + v_local.y) / max(6.0 * u_invSqrtK, 1.0))) : 1.0;
    float sa = v_alpha * strokeFade * smoothstep(hw + aa, max(0.0, hw - aa), abs(d)) * dash;
    acc = blendOver(vec4(bCol * sa, sa), acc);
  }
  if (acc.a <= 0.002) discard;
  outColor = acc;
}`;

const glState = {
    initialized: false,
    available: false,
    lost: false,
    gl: null,
    maxDim: 4096,
    containerProg: null,
    edgeProg: null,
    nodeProg: null,
    quadVbo: null,
    edgeQuadVbo: null,
    containerVao: null,
    containerVbo: null,
    containerCount: 0,
    containerVer: -1,
    detailEdgeVao: null,
    detailEdgeVbo: null,
    detailEdgeCount: 0,
    edgesVer: -1,
    nodeVao: null,
    nodeStaticVbo: null,
    nodeVisVbo: null,
    nodeCount: 0,
    nodesPosVer: -1,
    nodesVisVer: -1,
    containerArr: null,
    nodeStaticArr: null,
    nodeVisArr: null,
    edgeArr: null,
    containerTheme: null,
    edgeTheme: null,
    nodeTheme: null,
    containerIsLight: null,
    nodeIsLight: null,
    lastFrameKey: "",
    drawnFrames: 0,
    skippedFrames: 0,
};

const getWebGL2FrameStats = () => ({
    active: isWebGL2Active(),
    drawn: glState.drawnFrames,
    skipped: glState.skippedFrames,
});

const perfEnabled = typeof location !== "undefined" && /(?:^|[?&])perf=1(?:&|$)/.test(location.search);
const perfHudState = perfEnabled ? { dts: [], draws: [], frames: 0, hud: null, lastPaint: 0 } : null;
export const isPerfHudEnabled = () => perfEnabled;

export function recordVizPerfSample(dt, drawMs, moving, now) {
    if (!perfHudState) return;
    perfHudState.frames++;
    perfHudState.dts.push(dt);
    if (perfHudState.dts.length > 60) perfHudState.dts.shift();
    perfHudState.draws.push(drawMs);
    if (perfHudState.draws.length > 60) perfHudState.draws.shift();
    if (moving && now - perfHudState.lastPaint < 120) return;
    perfHudState.lastPaint = now;
    if (!perfHudState.hud && typeof document !== "undefined") {
        const d = document.createElement("div");
        d.id = "perf-hud";
        d.style.cssText =
            "position:fixed;top:64px;right:14px;z-index:99;padding:4px 9px;border-radius:8px;font:500 11px/1.35 ui-monospace,monospace;background:var(--m3-s4);color:var(--m3-fg);border:1px solid var(--m3-olv);pointer-events:none;";
        document.body.appendChild(d);
        perfHudState.hud = d;
    }
    if (!perfHudState.hud) return;
    const pct = (arr, q) => {
        const s = [...arr].sort((a, b) => a - b);
        return s.length ? s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] : 0;
    };
    const gl = getWebGL2FrameStats();
    const payload = {
        frames: perfHudState.frames,
        moving,
        glActive: gl.active,
        glDrawn: gl.drawn,
        glSkipped: gl.skipped,
        dtP50: +pct(perfHudState.dts, 0.5).toFixed(2),
        dtP95: +pct(perfHudState.dts, 0.95).toFixed(2),
        drawP50: +pct(perfHudState.draws, 0.5).toFixed(2),
        drawP95: +pct(perfHudState.draws, 0.95).toFixed(2),
        drawMax: +pct(perfHudState.draws, 1).toFixed(2),
        ambient: state.ambientFlowOnly,
    };
    perfHudState.hud.dataset.perf = JSON.stringify(payload);
    perfHudState.hud.textContent = `draw p50=${payload.drawP50}ms p95=${payload.drawP95}ms max=${payload.drawMax}ms | dt p95=${payload.dtP95}ms | GL ${gl.active ? `${gl.drawn}d/${gl.skipped}s` : "2D"} | f=${payload.frames}${moving ? "" : " idle"}`;
}

function glCompileShader(gl, type, src) {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
    }
    return sh;
}

function glBuildProgram(gl, vsSrc, fsSrc, uniformNames) {
    const vs = glCompileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = glCompileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) {
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        return null;
    }
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return null;
    }
    const out = { prog };
    for (const name of uniformNames) out[name] = gl.getUniformLocation(prog, name);
    return out;
}

function glCreateInstancedVao(gl, quadVbo, bufferSpecs) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const vbos = bufferSpecs.map(({ stride, attrs }) => {
        const vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        for (const [loc, size, offset] of attrs) {
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset);
            gl.vertexAttribDivisor(loc, 1);
        }
        return vbo;
    });
    gl.bindVertexArray(null);
    return { vao, vbos };
}

function glSetupProgramsAndBuffers(gl) {
    glState.containerProg = glBuildProgram(gl, GL_CONTAINER_VS, GL_CONTAINER_FS, [
        "u_res",
        "u_cam",
        "u_invSqrtK",
        "u_pxWorld",
        "u_surf0",
        "u_surf1",
        "u_surf2",
        "u_surfPeriph",
        "u_borderSubtle",
        "u_focusRingColor",
    ]);
    glState.edgeProg = glBuildProgram(gl, GL_EDGE_VS, GL_EDGE_FS, [
        "u_res",
        "u_cam",
        "u_lineWidthPx",
        "u_minLenPx",
        "u_edgePalette",
        "u_heavyColor",
        "u_baseAlpha",
    ]);
    glState.nodeProg = glBuildProgram(gl, GL_NODE_VS, GL_NODE_FS, [
        "u_res",
        "u_cam",
        "u_invSqrtK",
        "u_k",
        "u_pxWorld",
        "u_cardBg",
        "u_cardPeriphBg",
        "u_cardBorder",
        "u_healthSevere",
        "u_healthWarn",
        "u_focusRingColor",
        "u_rolePath",
        "u_roleBroken",
        "u_roleIn",
        "u_roleOut",
    ]);
    if (!glState.containerProg || !glState.edgeProg || !glState.nodeProg) return false;

    const makeStaticVbo = (verts) => {
        const b = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
        return b;
    };
    const quadVbo = makeStaticVbo(GL_QUAD_VERTS);
    const edgeQuadVbo = makeStaticVbo(GL_EDGE_QUAD_VERTS);
    glState.quadVbo = quadVbo;
    glState.edgeQuadVbo = edgeQuadVbo;
    const maxRb = Number(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || 4096;
    const vpDims = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    const maxVp = vpDims ? Math.min(vpDims[0] || maxRb, vpDims[1] || maxRb) : maxRb;
    glState.maxDim = Math.max(256, Math.min(maxRb, maxVp));

    const c = glCreateInstancedVao(gl, quadVbo, [
        {
            stride: 48,
            attrs: [
                [1, 4, 0],
                [2, 3, 16],
                [3, 4, 28],
                [4, 1, 44],
            ],
        },
    ]);
    glState.containerVao = c.vao;
    glState.containerVbo = c.vbos[0];

    const e = glCreateInstancedVao(gl, edgeQuadVbo, [
        {
            stride: 28,
            attrs: [
                [1, 4, 0],
                [2, 3, 16],
            ],
        },
    ]);
    glState.detailEdgeVao = e.vao;
    glState.detailEdgeVbo = e.vbos[0];

    const n = glCreateInstancedVao(gl, quadVbo, [
        {
            stride: 32,
            attrs: [
                [1, 4, 0],
                [2, 4, 16],
            ],
        },
        { stride: 16, attrs: [[3, 4, 0]] },
    ]);
    glState.nodeVao = n.vao;
    glState.nodeStaticVbo = n.vbos[0];
    glState.nodeVisVbo = n.vbos[1];
    glState.containerVer = glState.edgesVer = glState.nodesPosVer = glState.nodesVisVer = -1;
    glState.containerTheme = glState.edgeTheme = glState.nodeTheme = null;
    glState.containerIsLight = glState.nodeIsLight = null;
    glState.lastFrameKey = "";
    return true;
}

export function initWebGL2Renderer() {
    if (glState.initialized) return glState.available && !glState.lost;
    glState.initialized = true;
    const canvas = el.glCanvas;
    if (typeof canvas?.getContext !== "function") return false;
    try {
        const gl = canvas.getContext("webgl2", {
            antialias: false,
            alpha: true,
            premultipliedAlpha: true,
            depth: false,
            stencil: false,
            powerPreference: "high-performance",
        });
        if (!gl || !glSetupProgramsAndBuffers(gl)) return false;
        canvas.addEventListener("webglcontextlost", (ev) => {
            ev.preventDefault();
            glState.lost = true;
            canvas.classList.add("hidden");
            requestDraw();
        });
        canvas.addEventListener("webglcontextrestored", () => {
            glState.lost = !glSetupProgramsAndBuffers(gl);
            if (!glState.lost) canvas.classList.remove("hidden");
            requestDraw();
        });
        glState.gl = gl;
        glState.available = true;
        canvas.classList.remove("hidden");
        return true;
    } catch (err) {
        console.warn?.("[plexer-viz] WebGL2 init unavailable:", err?.message || err);
        glState.available = false;
        return false;
    }
}

export const isWebGL2Active = () => glState.available && !glState.lost && glState.gl !== null;

function ensureGlFloatBuf(key, needed, minLen) {
    if (!glState[key] || glState[key].length < needed) glState[key] = new Float32Array(Math.max(needed, minLen));
    return glState[key];
}

function uploadGlFloatBuf(gl, vbo, arr, len) {
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, arr.subarray(0, len), gl.DYNAMIC_DRAW);
}

function glSyncContainers(gl, isLight) {
    if (glState.containerVer === state.glContainersVer && glState.containerIsLight === isLight) return;
    glState.containerVer = state.glContainersVer;
    glState.containerIsLight = isLight;
    const list = state.clusterContainers,
        count = list?.length ?? 0;
    glState.containerCount = count;
    if (count === 0) return;
    const arr = ensureGlFloatBuf("containerArr", count * 12, 1024);
    for (let i = 0; i < count; i++) {
        const c = list[i],
            rgb = glParseRgb(resolveThemeAccentColor(c.color, isLight)),
            o = i * 12;
        arr[o] = c.cx;
        arr[o + 1] = c.cy;
        arr[o + 2] = (c.w ?? c.r * 2) * 0.5;
        arr[o + 3] = (c.h ?? c.r * 2) * 0.5;
        arr[o + 4] = rgb[0];
        arr[o + 5] = rgb[1];
        arr[o + 6] = rgb[2];
        arr[o + 7] = (c.kind === "file" ? 1 : 0) | (c.isPeripheral ? 2 : 0);
        arr[o + 8] = Math.min(2, c.depth ?? 0);
        arr[o + 9] = c.alpha ?? 1;
        arr[o + 10] = c.focusMix ?? 0;
        arr[o + 11] = c.cornerR ?? 12;
    }
    uploadGlFloatBuf(gl, glState.containerVbo, arr, count * 12);
}

function pushEdgeSeg(earr, eo, x0, y0, x1, y1, heavy, kind, arcOff) {
    earr[eo] = x0;
    earr[eo + 1] = y0;
    earr[eo + 2] = x1;
    earr[eo + 3] = y1;
    earr[eo + 4] = heavy;
    earr[eo + 5] = kind;
    earr[eo + 6] = arcOff;
    return eo + 7;
}

function pushCurvedArrowWings(earr, eo, c, heavy, kind) {
    const tanX = c.p3x - c.c2x,
        tanY = c.p3y - c.c2y,
        tLen = Math.hypot(tanX, tanY) || 1;
    const dux = tanX / tLen,
        duy = tanY / tLen;
    const bx = c.p3x - dux * 4.8,
        by = c.p3y - duy * 4.8,
        wx = -duy * 2.25,
        wy = dux * 2.25;
    eo = pushEdgeSeg(earr, eo, c.p3x, c.p3y, bx + wx, by + wy, heavy, kind, -1);
    return pushEdgeSeg(earr, eo, c.p3x, c.p3y, bx - wx, by - wy, heavy, kind, -1);
}

function writeCurvedDetailEdges(soa, earr, M, segs) {
    const {
        x: xs,
        y: ys,
        radius: rad,
        hw: hws,
        hh: hhs,
        edgeSrcIdx: eSrc,
        edgeTgtIdx: eTgt,
        edgeWeight: eW,
        edgeKind: eKind,
        edgeFlags: eFlags,
    } = soa;
    let eo = 0,
        drawn = 0;
    for (let i = 0; i < M; i++) {
        const sIdx = eSrc[i],
            tIdx = eTgt[i];
        if (sIdx < 0 || tIdx < 0 || sIdx === tIdx) continue;
        const sHw = (hws ? hws[sIdx] : rad[sIdx]) || 5,
            sHh = (hhs ? hhs[sIdx] : rad[sIdx]) || 5;
        const tHw = (hws ? hws[tIdx] : rad[tIdx]) || 5,
            tHh = (hhs ? hhs[tIdx] : rad[tIdx]) || 5;
        const c = computePortAnchoredCubic(
            xs[sIdx],
            ys[sIdx],
            sHw,
            sHh,
            xs[tIdx],
            ys[tIdx],
            tHw,
            tHh,
            (eFlags[i] & 4) !== 0,
            glCubicScratch,
            computePortSlotBias(sIdx, tIdx),
        );
        if (c.dist < 3) continue;
        const heavy = eW[i] > 1 ? 1 : 0,
            kind = eKind ? eKind[i] : 0,
            isBroken = kind === 5;
        let px = c.p0x,
            py = c.p0y,
            arc = 0;
        for (let s = 1; s <= segs; s++) {
            const u = s / segs;
            const nx = evalCubic(u, c.p0x, c.c1x, c.c2x, c.p3x),
                ny = evalCubic(u, c.p0y, c.c1y, c.c2y, c.p3y);
            eo = pushEdgeSeg(earr, eo, px, py, nx, ny, heavy, kind, isBroken ? arc : 0);
            drawn++;
            if (isBroken) arc += Math.hypot(nx - px, ny - py);
            px = nx;
            py = ny;
        }
        if (c.dist > 16) {
            eo = pushCurvedArrowWings(earr, eo, c, heavy, kind);
            drawn += 2;
        }
    }
    return { eo, drawn };
}

function writeLargeGraphEdges(soa, earr, M, stride) {
    const {
        x: xs,
        y: ys,
        radius: rad,
        hw: hws,
        hh: hhs,
        edgeSrcIdx: eSrc,
        edgeTgtIdx: eTgt,
        edgeWeight: eW,
        edgeKind: eKind,
        edgeFlags: eFlags,
    } = soa;
    let eo = 0,
        drawn = 0;
    for (let i = 0; i < M; i += stride) {
        const sIdx = eSrc[i],
            tIdx = eTgt[i];
        if (sIdx < 0 || tIdx < 0 || sIdx === tIdx) continue;
        const sHw = (hws ? hws[sIdx] : rad[sIdx]) || 5,
            sHh = (hhs ? hhs[sIdx] : rad[sIdx]) || 5;
        const tHw = (hws ? hws[tIdx] : rad[tIdx]) || 5,
            tHh = (hhs ? hhs[tIdx] : rad[tIdx]) || 5;
        const c = computePortAnchoredCubic(
            xs[sIdx],
            ys[sIdx],
            sHw,
            sHh,
            xs[tIdx],
            ys[tIdx],
            tHw,
            tHh,
            (eFlags[i] & 4) !== 0,
            glCubicScratch,
            computePortSlotBias(sIdx, tIdx),
        );
        if (c.dist < 2) continue;
        eo = pushEdgeSeg(earr, eo, c.p0x, c.p0y, c.p3x, c.p3y, eW[i] > 1 ? 1 : 0, eKind ? eKind[i] : 0, 0);
        drawn++;
    }
    return { eo, drawn };
}

function glSyncEdges(gl, soa) {
    if (state.isMorphingPositions || glState.edgesVer === state.glEdgesVer) return;
    glState.edgesVer = state.glEdgesVer;
    const M = soa.edgeCount;
    if (M === 0) {
        glState.detailEdgeCount = 0;
        return;
    }
    const useCurved = M <= 4000,
        segs = M <= 1000 ? 8 : 5;
    const stride = M > 30000 ? Math.ceil(M / 30000) : 1;
    const earr = ensureGlFloatBuf("edgeArr", Math.ceil(M / stride) * (useCurved ? segs + 2 : 1) * 7, 4096);
    const { eo, drawn } = useCurved
        ? writeCurvedDetailEdges(soa, earr, M, segs)
        : writeLargeGraphEdges(soa, earr, M, stride);
    glState.detailEdgeCount = drawn;
    if (drawn > 0) uploadGlFloatBuf(gl, glState.detailEdgeVbo, earr, eo);
}

function glSyncNodes(gl, soa, isLight) {
    const N = soa.count;
    glState.nodeCount = N;
    if (N === 0) return;
    if (glState.nodesPosVer !== state.glNodesPosVer || glState.nodeIsLight !== isLight) {
        glState.nodesPosVer = state.glNodesPosVer;
        glState.nodeIsLight = isLight;
        const arr = ensureGlFloatBuf("nodeStaticArr", N * 8, 2048);
        for (let i = 0; i < N; i++) {
            const rgb = glParseRgb(resolveThemeAccentColor(soa.paletteColors[soa.colorIdx[i]] ?? "#8fa3ff", isLight)),
                o = i * 8;
            arr[o] = soa.x[i];
            arr[o + 1] = soa.y[i];
            arr[o + 2] = soa.hw ? soa.hw[i] : soa.radius[i];
            arr[o + 3] = soa.hh ? soa.hh[i] : soa.radius[i];
            arr[o + 4] = rgb[0];
            arr[o + 5] = rgb[1];
            arr[o + 6] = rgb[2];
            arr[o + 7] = soa.flags[i];
        }
        uploadGlFloatBuf(gl, glState.nodeStaticVbo, arr, N * 8);
    }
    if (glState.nodesVisVer !== state.glNodesVisVer) {
        glState.nodesVisVer = state.glNodesVisVer;
        const arr = ensureGlFloatBuf("nodeVisArr", N * 4, 2048);
        for (let i = 0; i < N; i++) {
            const f = soa.focusMix[i],
                p = soa.pathMix[i],
                c = soa.cycleMix[i],
                imv = soa.inMix[i],
                omv = soa.outMix[i];
            const scaleMult = Math.max(0.75, 1 + soa.scaleOffset[i] + (f > p ? f : p) * 0.04);
            soa.drawR[i] = Math.max(3, soa.radius[i] * scaleMult);
            const maxR = Math.max(p, f, c, imv, omv);
            const role =
                maxR <= 0.02
                    ? 0
                    : (p >= maxR - 0.01 ? 1 : f >= maxR - 0.01 ? 2 : c >= maxR - 0.01 ? 3 : imv >= omv ? 4 : 5) +
                      Math.min(0.95, maxR * 0.95);
            const o = i * 4;
            arr[o] = scaleMult;
            arr[o + 1] = soa.renderAlpha[i];
            arr[o + 2] = f;
            arr[o + 3] = role;
        }
        uploadGlFloatBuf(gl, glState.nodeVisVbo, arr, N * 4);
    }
}

export function renderWebGL2Frame(rect, dpr, soa, k, invSqrtK, bgEdgeAlpha, isDenseSymbols, themeArg) {
    if (!isWebGL2Active()) return false;
    const gl = glState.gl,
        canvas = el.glCanvas;
    const maxDim = glState.maxDim || 4096;
    const targetW = Math.min(maxDim, Math.round(rect.width * dpr));
    const targetH = Math.min(maxDim, Math.round(rect.height * dpr));
    if (targetW <= 0 || targetH <= 0) return true;
    const resized = canvas.width !== targetW || canvas.height !== targetH;
    if (resized) {
        canvas.width = targetW;
        canvas.height = targetH;
        glState.lastFrameKey = "";
    }

    const theme = themeArg || getCanvasTheme(),
        isLight = Boolean(theme.isLight);
    const { detailAlpha } = computeHighwayMix(soa.edgeCount, k, state.channelsAreNeutral);
    const hoverVeil = 1 - Math.max(state.hoverNodeMix || 0, state.hoverClusterMix || 0) * 0.78;
    const drawDetailEdges = !state.isMorphingPositions && detailAlpha > 0.01;
    const fade = soa.edgeCount > 1500 ? 0.3 + 0.7 * smoothstep(0.04, 0.55, k) : 1.0;
    const edgeAlphaEff = drawDetailEdges ? bgEdgeAlpha * fade * detailAlpha * hoverVeil : 0;
    const { x: tx, y: ty } = state.cam;
    const frameKey = `${targetW}|${targetH}|${tx.toFixed(2)}|${ty.toFixed(2)}|${k.toFixed(4)}|${state.glContainersVer}|${drawDetailEdges ? state.glEdgesVer : 0}|${state.glNodesPosVer}|${state.glNodesVisVer}|${isLight ? 1 : 0}|${theme._blendT ?? -1}|${edgeAlphaEff.toFixed(4)}`;
    if (!resized && glState.lastFrameKey === frameKey) {
        glState.skippedFrames++;
        return true;
    }
    glState.lastFrameKey = frameKey;
    glState.drawnFrames++;

    glSyncContainers(gl, isLight);
    glSyncEdges(gl, soa);
    glSyncNodes(gl, soa, isLight);
    const pxWorld = 1 / Math.max(0.0001, k * dpr);
    const u3 = (loc, hex) => {
        const rgb = glParseRgb(hex);
        gl.uniform3f(loc, rgb[0], rgb[1], rgb[2]);
    };
    const runPass = (p, vao, count, bindUniforms) => {
        if (count <= 0) return;
        gl.useProgram(p.prog);
        gl.uniform2f(p.u_res, rect.width, rect.height);
        gl.uniform3f(p.u_cam, tx, ty, k);
        bindUniforms(p);
        gl.bindVertexArray(vao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
    };

    gl.viewport(0, 0, targetW, targetH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    runPass(glState.containerProg, glState.containerVao, glState.containerCount, (p) => {
        gl.uniform1f(p.u_invSqrtK, invSqrtK);
        gl.uniform1f(p.u_pxWorld, pxWorld);
        if (glState.containerTheme !== theme) {
            glState.containerTheme = theme;
            const sl = theme.surfaceLevels ?? [theme.hullBg, theme.hullBg, theme.pillBg];
            u3(p.u_surf0, sl[0]);
            u3(p.u_surf1, sl[1] ?? sl[0]);
            u3(p.u_surf2, sl[2] ?? sl[1] ?? sl[0]);
            u3(p.u_surfPeriph, theme.surfacePeripheral ?? sl[0]);
            u3(p.u_borderSubtle, theme.borderSubtle ?? theme.gridDot);
            u3(p.u_focusRingColor, theme.activeRingFocus);
        }
    });
    if (drawDetailEdges) {
        runPass(glState.edgeProg, glState.detailEdgeVao, glState.detailEdgeCount, (p) => {
            if (glState.edgeTheme !== theme) {
                glState.edgeTheme = theme;
                const pal = theme.edgePalette ?? [
                    theme.edgeBase,
                    theme.edgeIn,
                    "#d0bcff",
                    theme.edgeOut,
                    theme.edgePath,
                    theme.edgeBroken,
                ];
                for (let c = 0; c < 6; c++) GL_EDGE_PALETTE_SCRATCH.set(glParseRgb(pal[c] ?? theme.edgeBase), c * 3);
                gl.uniform3fv(p.u_edgePalette, GL_EDGE_PALETTE_SCRATCH);
                u3(p.u_heavyColor, theme.edgeHeavy);
            }
            gl.uniform1f(p.u_lineWidthPx, Math.min(1.25, Math.max(0.75, 0.88 * Math.sqrt(k))));
            gl.uniform1f(p.u_minLenPx, k < 0.45 ? 1.5 : 0.4);
            gl.uniform1f(p.u_baseAlpha, edgeAlphaEff);
        });
    }
    runPass(glState.nodeProg, glState.nodeVao, glState.nodeCount, (p) => {
        gl.uniform1f(p.u_invSqrtK, invSqrtK);
        gl.uniform1f(p.u_k, k);
        gl.uniform1f(p.u_pxWorld, pxWorld);
        if (glState.nodeTheme !== theme) {
            glState.nodeTheme = theme;
            u3(p.u_cardBg, theme.cardBg ?? theme.pillBg);
            u3(p.u_cardPeriphBg, theme.cardPeripheralBg ?? theme.hullBg);
            u3(p.u_cardBorder, theme.cardBorder ?? theme.nodeStroke);
            u3(p.u_healthSevere, theme.healthSevere);
            u3(p.u_healthWarn, theme.healthWarn);
            u3(p.u_focusRingColor, theme.activeRingFocus);
            u3(p.u_rolePath, theme.edgePath ?? "#6ee7b7");
            u3(p.u_roleBroken, theme.edgeBroken ?? "#ffb4ab");
            u3(p.u_roleIn, theme.edgeIn ?? "#7cd4ff");
            u3(p.u_roleOut, theme.edgeOut ?? "#ffba52");
        }
    });
    gl.bindVertexArray(null);
    return true;
}
