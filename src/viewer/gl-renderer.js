/**
 * Zero-dependency WebGL2 instanced SDF renderer for `#graph-gl-canvas`.
 * Renders nested container rings, resting/bundled edges, and node circles in ~3 GPU draw calls
 * with zero per-frame buffer uploads during pan, zoom, and hover.
 * Automatically falls back to Canvas2D if WebGL2 is unavailable or context is lost.
 */
import { el, state, getCanvasTheme, requestDraw, smoothstep } from "./state.js";

const GL_QUAD_VERTS = new Float32Array([
  -1, -1, 1, -1, -1, 1,
  -1, 1, 1, -1, 1, 1,
]);

const GL_EDGE_QUAD_VERTS = new Float32Array([
  0, -1, 1, -1, 0, 1,
  0, 1, 1, -1, 1, 1,
]);

const GL_COLOR_CACHE = new Map();

function glParseRgb(hex) {
  let cached = GL_COLOR_CACHE.get(hex);
  if (cached) return cached;
  let r = 0.36, g = 0.45, b = 0.91;
  if (typeof hex === "string" && hex.startsWith("#")) {
    const h = hex.length === 4
      ? `${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`
      : hex.slice(1, 7);
    const num = parseInt(h, 16);
    if (!Number.isNaN(num)) {
      r = ((num >> 16) & 255) / 255;
      g = ((num >> 8) & 255) / 255;
      b = (num & 255) / 255;
    }
  }
  cached = [r, g, b];
  GL_COLOR_CACHE.set(hex, cached);
  return cached;
}

const GL_CONTAINER_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec3 a_circle;     // cx, cy, r
layout(location = 2) in vec3 a_color;      // r, g, b
layout(location = 3) in vec4 a_params;     // isFile, depthBucket, baseAlpha, focusMix

uniform vec2 u_res;
uniform vec3 u_cam;       // tx, ty, k
uniform float u_invSqrtK;
uniform float u_lightBoost;

out vec2 v_local;
out float v_r;
out vec3 v_color;
out float v_fillAlpha;
out float v_strokeAlpha;
out float v_strokeW;
out float v_glowAlpha;

void main() {
  float k = u_cam.z;
  float r = a_circle.z;
  float screenDiam = r * 2.0 * k;
  float isFile = a_params.x;
  float depthBucket = a_params.y;
  float baseAlpha = a_params.z;
  float fMix = a_params.w;

  if (screenDiam < 5.5) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  float lodAlpha = isFile > 0.5
    ? smoothstep(14.0, 34.0, screenDiam)
    : smoothstep(6.0, 18.0, screenDiam);
  float effAlpha = max(fMix > 0.15 ? 0.85 : 0.0, baseAlpha * lodAlpha);
  if (effAlpha <= 0.02) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  float baseFill = (isFile > 0.5 ? 0.044 : (depthBucket < 0.5 ? 0.028 : 0.036)) * u_lightBoost;
  float baseStroke = (isFile > 0.5 ? 0.24 : (depthBucket < 0.5 ? 0.21 : 0.24)) * u_lightBoost;
  float baseStrokeW = (isFile > 0.5 ? 0.92 : (depthBucket < 0.5 ? 1.2 : 1.0)) * u_invSqrtK;

  v_r = r;
  v_color = a_color;
  v_fillAlpha = min(0.24, (baseFill + fMix * 0.055) * effAlpha);
  v_strokeAlpha = min(0.85, (baseStroke + fMix * 0.36) * effAlpha);
  v_strokeW = baseStrokeW + fMix * 0.75 * u_invSqrtK;
  v_glowAlpha = fMix > 0.35 ? min(0.22, fMix * 0.14 * effAlpha) : 0.0;

  float pad = v_strokeW + (v_glowAlpha > 0.0 ? 5.5 * u_invSqrtK : 0.0) + 2.5 / max(k, 0.01);
  float extent = r + pad;
  v_local = a_quad * extent;
  vec2 worldPos = a_circle.xy + v_local;
  vec2 screenPos = worldPos * k + u_cam.xy;
  vec2 ndc = vec2((screenPos.x / u_res.x) * 2.0 - 1.0, 1.0 - (screenPos.y / u_res.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const GL_CONTAINER_FS = `#version 300 es
precision highp float;
in vec2 v_local;
in float v_r;
in vec3 v_color;
in float v_fillAlpha;
in float v_strokeAlpha;
in float v_strokeW;
in float v_glowAlpha;

uniform float u_pxWorld;
uniform float u_invSqrtK;

out vec4 outColor;

void main() {
  float d = length(v_local);
  float aa = max(u_pxWorld, 0.0001);

  float fillCov = smoothstep(v_r + aa, v_r - aa, d);
  float a = v_fillAlpha * fillCov;

  float halfW = max(v_strokeW * 0.5, aa * 0.55);
  float strokeCov = smoothstep(halfW + aa, max(0.0, halfW - aa), abs(d - v_r));
  float sa = v_strokeAlpha * strokeCov;
  a = sa + a * (1.0 - sa);

  if (v_glowAlpha > 0.004) {
    float glowR = v_r + 3.0 * u_invSqrtK;
    float glowHalfW = 1.3 * u_invSqrtK;
    float glowCov = smoothstep(glowHalfW + aa, max(0.0, glowHalfW - aa), abs(d - glowR));
    float ga = v_glowAlpha * glowCov;
    a = ga + a * (1.0 - ga);
  }

  if (a <= 0.002) discard;
  outColor = vec4(v_color * a, a);
}
`;

const GL_EDGE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;    // u in [0,1], v in [-1,1]
layout(location = 1) in vec4 a_seg;     // x0, y0, x1, y1
layout(location = 2) in float a_heavy;  // 0.0 or 1.0
layout(location = 3) in float a_kind;   // 0..5 edge category index

uniform vec2 u_res;
uniform vec3 u_cam;      // tx, ty, k
uniform float u_lineWidthPx;
uniform float u_minLenPx;

out float v_perp;
out float v_halfPx;
out float v_heavy;
out float v_kind;
out float v_segPos;

void main() {
  float k = u_cam.z;
  vec2 p0 = a_seg.xy * k + u_cam.xy;
  vec2 p1 = a_seg.zw * k + u_cam.xy;

  // Quick viewport frustum reject in screen space
  if ((p0.x < -40.0 && p1.x < -40.0) || (p0.x > u_res.x + 40.0 && p1.x > u_res.x + 40.0) ||
      (p0.y < -40.0 && p1.y < -40.0) || (p0.y > u_res.y + 40.0 && p1.y > u_res.y + 40.0)) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  vec2 d = p1 - p0;
  float len = length(d);
  if (len < u_minLenPx) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  vec2 dir = d / len;
  vec2 norm = vec2(-dir.y, dir.x);
  float isBroken = a_kind > 4.5 ? 1.0 : 0.0;
  float halfPx = (u_lineWidthPx * (isBroken > 0.5 ? 1.3 : (a_heavy > 0.5 ? 1.25 : 1.0))) * 0.5;
  float expandPx = halfPx + 0.85;

  vec2 screenPos = mix(p0, p1, a_quad.x) + norm * (a_quad.y * expandPx);
  v_perp = a_quad.y * expandPx;
  v_halfPx = halfPx;
  v_heavy = a_heavy;
  v_kind = a_kind;
  v_segPos = a_quad.x * len;

  vec2 ndc = vec2((screenPos.x / u_res.x) * 2.0 - 1.0, 1.0 - (screenPos.y / u_res.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const GL_EDGE_FS = `#version 300 es
precision highp float;
in float v_perp;
in float v_halfPx;
in float v_heavy;
in float v_kind;
in float v_segPos;

uniform vec3 u_edgePalette[6];
uniform vec3 u_heavyColor;
uniform float u_baseAlpha;

out vec4 outColor;

vec3 pickEdgePaletteColor(int idx) {
  if (idx == 1) return u_edgePalette[1];
  if (idx == 2) return u_edgePalette[2];
  if (idx == 3) return u_edgePalette[3];
  if (idx == 4) return u_edgePalette[4];
  if (idx == 5) return u_edgePalette[5];
  return u_edgePalette[0];
}

void main() {
  int kIdx = clamp(int(v_kind + 0.5), 0, 5);
  if (kIdx == 5 && fract(v_segPos / 9.0) > 0.58) discard;
  float dist = abs(v_perp);
  float cov = smoothstep(v_halfPx + 0.75, max(0.0, v_halfPx - 0.35), dist);
  if (cov <= 0.01) discard;
  vec3 col = kIdx == 0 ? (v_heavy > 0.5 ? u_heavyColor : u_edgePalette[0]) : pickEdgePaletteColor(kIdx);
  float catAlpha = kIdx == 5
    ? min(0.84, max(0.52, u_baseAlpha * 2.05))
    : kIdx > 0
      ? min(0.72, u_baseAlpha * 1.48)
      : (v_heavy > 0.5 ? min(0.54, u_baseAlpha * 1.18) : u_baseAlpha);
  float a = cov * catAlpha;
  outColor = vec4(col * a, a);
}
`;

const GL_NODE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec3 a_posR;     // x, y, baseR
layout(location = 2) in vec4 a_colFlags; // r, g, b, flags
layout(location = 3) in vec4 a_vis;      // drawR, alpha, focusMix, roleCode

uniform vec2 u_res;
uniform vec3 u_cam;      // tx, ty, k
uniform float u_invSqrtK;

out vec2 v_local;
out float v_r;
out vec3 v_color;
out float v_alpha;
out float v_flags;
out float v_focusMix;
out float v_roleCode;

void main() {
  float k = u_cam.z;
  float alpha = a_vis.y;
  if (alpha <= 0.01) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  float r = max(2.5, a_vis.x);
  vec2 centerScreen = a_posR.xy * k + u_cam.xy;
  float screenR = r * k;
  float marginPx = screenR + 12.0;
  if (centerScreen.x < -marginPx || centerScreen.x > u_res.x + marginPx ||
      centerScreen.y < -marginPx || centerScreen.y > u_res.y + marginPx) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  float flags = a_colFlags.w;
  float extraWorld = ((flags > 0.5 || a_vis.w > 0.5) ? 5.5 * u_invSqrtK : 1.5 * u_invSqrtK) + 2.0 / max(k, 0.01);
  float extent = r + extraWorld;
  v_local = a_quad * extent;
  v_r = r;
  v_color = a_colFlags.rgb;
  v_alpha = alpha;
  v_flags = flags;
  v_focusMix = a_vis.z;
  v_roleCode = a_vis.w;

  vec2 worldPos = a_posR.xy + v_local;
  vec2 screenPos = worldPos * k + u_cam.xy;
  vec2 ndc = vec2((screenPos.x / u_res.x) * 2.0 - 1.0, 1.0 - (screenPos.y / u_res.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const GL_NODE_FS = `#version 300 es
precision highp float;
in vec2 v_local;
in float v_r;
in vec3 v_color;
in float v_alpha;
in float v_flags;
in float v_focusMix;
in float v_roleCode;

uniform float u_k;
uniform float u_pxWorld;
uniform float u_invSqrtK;
uniform vec3 u_strokeColor;
uniform vec3 u_specularColor;
uniform vec3 u_healthSevere;
uniform vec3 u_healthWarn;
uniform vec3 u_focusRingColor;
uniform float u_allowSpecular;

out vec4 outColor;

vec4 glBlendOver(vec4 src, vec4 dst) {
  return src + dst * (1.0 - src.a);
}

void main() {
  float d = length(v_local);
  float aa = max(u_pxWorld, 0.0001);
  float screenR = v_r * u_k;
  int flags = int(v_flags + 0.5);

  vec4 acc = vec4(0.0);

  // Subtle hub outer ring (flag bit 1)
  if ((flags & 1) != 0 && v_alpha > 0.35) {
    float hubR = v_r + 3.2 * u_invSqrtK;
    float hw = max(0.52 * u_invSqrtK, aa * 0.5);
    float cov = smoothstep(hw + aa, max(0.0, hw - aa), abs(d - hubR));
    float ha = v_alpha * (0.22 + v_focusMix * 0.25) * cov;
    acc = glBlendOver(vec4(v_color * ha, ha), acc);
  }

  // Health ring (severe bit 2, warn bit 4)
  if ((flags & 6) != 0 && v_alpha > 0.3) {
    float hr = v_r + 2.2 * u_invSqrtK;
    float hw = max(0.68 * u_invSqrtK, aa * 0.55);
    float cov = smoothstep(hw + aa, max(0.0, hw - aa), abs(d - hr));
    vec3 hCol = (flags & 2) != 0 ? u_healthSevere : u_healthWarn;
    float ha = v_alpha * 0.8 * cov;
    acc = glBlendOver(vec4(hCol * ha, ha), acc);
  }

  // Soft halo when focused / path / cycle (smooth fade via fractional roleMix)
  int role = int(floor(v_roleCode + 0.0001));
  float roleMix = role > 0 ? clamp(fract(v_roleCode) / 0.95, 0.0, 1.0) : 0.0;
  if ((role == 1 || role == 2 || role == 3) && roleMix > 0.01) {
    float haloR = v_r + (3.6 + 2.8 * max(v_focusMix, roleMix)) * u_invSqrtK;
    float haloCov = smoothstep(haloR + aa, haloR - aa, d);
    vec3 hCol = role == 1 ? vec3(0.204, 0.827, 0.600)
              : role == 3 ? vec3(0.957, 0.247, 0.369)
              : v_color;
    float ha = v_alpha * 0.24 * roleMix * haloCov;
    acc = glBlendOver(vec4(hCol * ha, ha), acc);
  }

  // Missing ghost target node (flag bit 8): translucent fill + crisp dashed broken outline
  if ((flags & 8) != 0) {
    float effR = max(v_r, aa * 1.2);
    float bodyCov = smoothstep(effR + aa, effR - aa, d);
    if (bodyCov > 0.001) {
      float ba = v_alpha * 0.14 * bodyCov;
      acc = glBlendOver(vec4(v_color * ba, ba), acc);
    }
    float sw = (1.55 + roleMix * 0.65) * u_invSqrtK;
    float hw = max(sw * 0.5, aa * 0.55);
    float ringCov = smoothstep(hw + aa, max(0.0, hw - aa), abs(d - effR));
    float ang = atan(v_local.y, v_local.x);
    float dash = step(0.42, fract((ang + 3.14159265) / 6.2831853 * 8.0));
    float sa = v_alpha * 0.94 * ringCov * dash;
    if (sa > 0.002) {
      vec3 gCol = role == 2 ? u_focusRingColor : v_color;
      acc = glBlendOver(vec4(gCol * sa, sa), acc);
    }
    if (acc.a <= 0.002) discard;
    outColor = acc;
    return;
  }

  // Main node body circle (ensure minimum visible ~1.1px radius at deep overview)
  float effR = max(v_r, aa * 1.05);
  float bodyCov = smoothstep(effR + aa, effR - aa, d);
  if (bodyCov > 0.001) {
    float ba = v_alpha * bodyCov;
    acc = glBlendOver(vec4(v_color * ba, ba), acc);

    // Subtle top-left specular highlight when zoomed in
    if (u_allowSpecular > 0.5 && screenR > 4.2) {
      vec2 specOff = v_local + vec2(v_r * 0.24, v_r * 0.24);
      float specCov = smoothstep(v_r * 0.46 + aa, v_r * 0.46 - aa, length(specOff)) * bodyCov;
      float sa = v_alpha * 0.20 * specCov;
      acc = glBlendOver(vec4(u_specularColor * sa, sa), acc);
    }
  }

  // Node stroke ring (fades in smoothly when k > 0.32 or role active)
  float baseStrokeFade = smoothstep(0.28, 0.48, u_k);
  float strokeFade = max(baseStrokeFade, roleMix);
  if (strokeFade > 0.01) {
    float sw = (1.15 + roleMix * 0.85) * u_invSqrtK;
    float hw = max(sw * 0.5, aa * 0.5);
    float sCov = smoothstep(hw + aa, max(0.0, hw - aa), abs(d - v_r));
    vec3 rCol = u_strokeColor;
    if (role == 1) rCol = vec3(0.204, 0.827, 0.600);      // path emerald
    else if (role == 2) rCol = u_focusRingColor;          // focus ring
    else if (role == 3) rCol = vec3(0.957, 0.247, 0.369); // cycle rose
    else if (role == 4) rCol = vec3(0.220, 0.741, 0.973); // in sky
    else if (role == 5) rCol = vec3(0.961, 0.620, 0.043); // out amber
    vec3 sCol = mix(u_strokeColor, rCol, roleMix);
    float sa = v_alpha * strokeFade * sCov;
    acc = glBlendOver(vec4(sCol * sa, sa), acc);
  }

  if (acc.a <= 0.002) discard;
  outColor = acc;
}
`;

const glState = {
  initialized: false,
  available: false,
  lost: false,
  gl: null,
  quadVbo: null,
  edgeQuadVbo: null,
  containerProg: null,
  edgeProg: null,
  nodeProg: null,
  containerVao: null,
  containerVbo: null,
  containerCount: 0,
  containerVer: -1,
  bundleVao: null,
  bundleVbo: null,
  bundleSegCount: 0,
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
  bundleArr: null,
};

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

function glLinkProgram(gl, vsSrc, fsSrc) {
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
  return prog;
}

function glSetupProgramsAndBuffers(gl) {
  const cProg = glLinkProgram(gl, GL_CONTAINER_VS, GL_CONTAINER_FS);
  const eProg = glLinkProgram(gl, GL_EDGE_VS, GL_EDGE_FS);
  const nProg = glLinkProgram(gl, GL_NODE_VS, GL_NODE_FS);
  if (!cProg || !eProg || !nProg) return false;

  glState.containerProg = {
    prog: cProg,
    uRes: gl.getUniformLocation(cProg, "u_res"),
    uCam: gl.getUniformLocation(cProg, "u_cam"),
    uInvSqrtK: gl.getUniformLocation(cProg, "u_invSqrtK"),
    uLightBoost: gl.getUniformLocation(cProg, "u_lightBoost"),
    uPxWorld: gl.getUniformLocation(cProg, "u_pxWorld"),
  };
  glState.edgeProg = {
    prog: eProg,
    uRes: gl.getUniformLocation(eProg, "u_res"),
    uCam: gl.getUniformLocation(eProg, "u_cam"),
    uLineWidthPx: gl.getUniformLocation(eProg, "u_lineWidthPx"),
    uMinLenPx: gl.getUniformLocation(eProg, "u_minLenPx"),
    uEdgePalette: gl.getUniformLocation(eProg, "u_edgePalette"),
    uHeavyColor: gl.getUniformLocation(eProg, "u_heavyColor"),
    uBaseAlpha: gl.getUniformLocation(eProg, "u_baseAlpha"),
  };
  glState.nodeProg = {
    prog: nProg,
    uRes: gl.getUniformLocation(nProg, "u_res"),
    uCam: gl.getUniformLocation(nProg, "u_cam"),
    uInvSqrtK: gl.getUniformLocation(nProg, "u_invSqrtK"),
    uK: gl.getUniformLocation(nProg, "u_k"),
    uPxWorld: gl.getUniformLocation(nProg, "u_pxWorld"),
    uStrokeColor: gl.getUniformLocation(nProg, "u_strokeColor"),
    uSpecularColor: gl.getUniformLocation(nProg, "u_specularColor"),
    uHealthSevere: gl.getUniformLocation(nProg, "u_healthSevere"),
    uHealthWarn: gl.getUniformLocation(nProg, "u_healthWarn"),
    uFocusRingColor: gl.getUniformLocation(nProg, "u_focusRingColor"),
    uAllowSpecular: gl.getUniformLocation(nProg, "u_allowSpecular"),
  };

  // Shared unit quad VBOs
  const quadVbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
  gl.bufferData(gl.ARRAY_BUFFER, GL_QUAD_VERTS, gl.STATIC_DRAW);
  glState.quadVbo = quadVbo;

  const edgeQuadVbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, edgeQuadVbo);
  gl.bufferData(gl.ARRAY_BUFFER, GL_EDGE_QUAD_VERTS, gl.STATIC_DRAW);
  glState.edgeQuadVbo = edgeQuadVbo;

  // 1. Container VAO (10 floats = 40 bytes per instance)
  glState.containerVao = gl.createVertexArray();
  glState.containerVbo = gl.createBuffer();
  gl.bindVertexArray(glState.containerVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, glState.containerVbo);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 40, 0);
  gl.vertexAttribDivisor(1, 1);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 40, 12);
  gl.vertexAttribDivisor(2, 1);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 40, 24);
  gl.vertexAttribDivisor(3, 1);

  // 2. Edge VAOs (6 floats = 24 bytes per instance: seg4, heavy, kind)
  function initEdgeVao() {
    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeQuadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 24, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 24, 20);
    gl.vertexAttribDivisor(3, 1);
    return { vao, vbo };
  }
  const bPair = initEdgeVao();
  glState.bundleVao = bPair.vao;
  glState.bundleVbo = bPair.vbo;
  const dPair = initEdgeVao();
  glState.detailEdgeVao = dPair.vao;
  glState.detailEdgeVbo = dPair.vbo;

  // 3. Node VAO (static 7 floats = 28 bytes, dynamic 4 floats = 16 bytes)
  glState.nodeVao = gl.createVertexArray();
  glState.nodeStaticVbo = gl.createBuffer();
  glState.nodeVisVbo = gl.createBuffer();
  gl.bindVertexArray(glState.nodeVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, glState.nodeStaticVbo);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 28, 0);
  gl.vertexAttribDivisor(1, 1);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 28, 12);
  gl.vertexAttribDivisor(2, 1);
  gl.bindBuffer(gl.ARRAY_BUFFER, glState.nodeVisVbo);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 16, 0);
  gl.vertexAttribDivisor(3, 1);

  gl.bindVertexArray(null);
  glState.containerVer = -1;
  glState.edgesVer = -1;
  glState.nodesPosVer = -1;
  glState.nodesVisVer = -1;
  return true;
}

export function initWebGL2Renderer() {
  if (glState.initialized) return glState.available && !glState.lost;
  glState.initialized = true;
  const canvas = el.glCanvas;
  if (!canvas || typeof canvas.getContext !== "function") return false;
  try {
    const gl = canvas.getContext("webgl2", {
      antialias: false,
      alpha: true,
      premultipliedAlpha: true,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    if (!gl) return false;
    if (!glSetupProgramsAndBuffers(gl)) return false;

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
  } catch {
    glState.available = false;
    return false;
  }
}

export function isWebGL2Active() {
  return glState.available && !glState.lost && glState.gl !== null;
}

function glSyncContainers(gl) {
  if (glState.containerVer === state.glContainersVer) return;
  glState.containerVer = state.glContainersVer;
  const list = state.clusterContainers;
  const count = list ? list.length : 0;
  glState.containerCount = count;
  if (count === 0) return;

  const needed = count * 10;
  if (!glState.containerArr || glState.containerArr.length < needed) {
    glState.containerArr = new Float32Array(Math.max(needed, 1024));
  }
  const arr = glState.containerArr;
  // Containers are already stored parent-before-child from finalizeNestedContainers
  for (let i = 0; i < count; i++) {
    const c = list[i];
    const rgb = glParseRgb(c.color);
    const o = i * 10;
    arr[o] = c.cx;
    arr[o + 1] = c.cy;
    arr[o + 2] = c.r;
    arr[o + 3] = rgb[0];
    arr[o + 4] = rgb[1];
    arr[o + 5] = rgb[2];
    arr[o + 6] = c.kind === "file" ? 1 : 0;
    arr[o + 7] = Math.min(2, c.depth ?? 0);
    arr[o + 8] = c.alpha ?? 1;
    arr[o + 9] = c.focusMix ?? 0;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, glState.containerVbo);
  gl.bufferData(gl.ARRAY_BUFFER, arr.subarray(0, needed), gl.DYNAMIC_DRAW);
}

function writeCurvedDetailEdgesToBuffer(soa, earr, M) {
  const xs = soa.x, ys = soa.y, rad = soa.radius, eSrc = soa.edgeSrcIdx, eTgt = soa.edgeTgtIdx, eW = soa.edgeWeight, eKind = soa.edgeKind;
  const CURVE_SEGS = 3, arrowLen = 5.4, arrowHalfW = 2.6;
  let eo = 0, drawn = 0;
  for (let i = 0; i < M; i++) {
    const sIdx = eSrc[i], tIdx = eTgt[i];
    if (sIdx < 0 || tIdx < 0 || sIdx === tIdx) continue;
    const sx = xs[sIdx], sy = ys[sIdx], tx = xs[tIdx], ty = ys[tIdx];
    const dx = tx - sx, dy = ty - sy, dist = Math.hypot(dx, dy);
    const sr = (rad[sIdx] || 5) + 1.2, tr = (rad[tIdx] || 5) + 1.8;
    if (dist < 1e-3 || dist <= sr + tr + 2) continue;
    const ux = dx / dist, uy = dy / dist;
    const off = Math.min(14, Math.max(3.5, dist * 0.06));
    const cx = (sx + tx) * 0.5 - uy * off, cy = (sy + ty) * 0.5 + ux * off;
    const uStart = Math.min(0.35, sr / dist);
    const uEnd = Math.max(uStart + 0.08, 1 - tr / dist);
    const heavy = eW[i] > 1 ? 1 : 0, kind = eKind ? eKind[i] : 0;
    let inv = 1 - uStart;
    let px = inv * inv * sx + 2 * inv * uStart * cx + uStart * uStart * tx;
    let py = inv * inv * sy + 2 * inv * uStart * cy + uStart * uStart * ty;
    for (let s = 1; s <= CURVE_SEGS; s++) {
      const u = uStart + ((uEnd - uStart) * s) / CURVE_SEGS;
      inv = 1 - u;
      const nx = inv * inv * sx + 2 * inv * u * cx + u * u * tx;
      const ny = inv * inv * sy + 2 * inv * u * cy + u * u * ty;
      earr[eo] = px; earr[eo + 1] = py; earr[eo + 2] = nx; earr[eo + 3] = ny; earr[eo + 4] = heavy; earr[eo + 5] = kind;
      eo += 6; drawn++; px = nx; py = ny;
    }
    if (dist > sr + tr + 14) {
      const tanX = 2 * (1 - uEnd) * (cx - sx) + 2 * uEnd * (tx - cx);
      const tanY = 2 * (1 - uEnd) * (cy - sy) + 2 * uEnd * (ty - cy);
      const tLen = Math.hypot(tanX, tanY) || 1;
      const dux = tanX / tLen, duy = tanY / tLen;
      const bx = px - dux * arrowLen, by = py - duy * arrowLen;
      const wx = -duy * arrowHalfW, wy = dux * arrowHalfW;
      earr[eo] = px; earr[eo + 1] = py; earr[eo + 2] = bx + wx; earr[eo + 3] = by + wy; earr[eo + 4] = heavy; earr[eo + 5] = kind;
      eo += 6; drawn++;
      earr[eo] = px; earr[eo + 1] = py; earr[eo + 2] = bx - wx; earr[eo + 3] = by - wy; earr[eo + 4] = heavy; earr[eo + 5] = kind;
      eo += 6; drawn++;
    }
  }
  return { eo, drawn };
}

function writeStraightDetailEdgesToBuffer(soa, earr, M, stride) {
  const xs = soa.x, ys = soa.y, rad = soa.radius, eSrc = soa.edgeSrcIdx, eTgt = soa.edgeTgtIdx, eW = soa.edgeWeight, eKind = soa.edgeKind;
  let eo = 0, drawn = 0;
  for (let i = 0; i < M; i += stride) {
    const sIdx = eSrc[i], tIdx = eTgt[i];
    if (sIdx < 0 || tIdx < 0 || sIdx === tIdx) continue;
    const sx = xs[sIdx], sy = ys[sIdx], tx = xs[tIdx], ty = ys[tIdx];
    const dx = tx - sx, dy = ty - sy, dist = Math.hypot(dx, dy);
    const sr = (rad[sIdx] || 5) + 1.0, tr = (rad[tIdx] || 5) + 1.2;
    if (dist < 1e-3 || dist <= sr + tr + 1.5) continue;
    const ux = dx / dist, uy = dy / dist;
    earr[eo] = sx + ux * sr;
    earr[eo + 1] = sy + uy * sr;
    earr[eo + 2] = tx - ux * tr;
    earr[eo + 3] = ty - uy * tr;
    earr[eo + 4] = eW[i] > 1 ? 1 : 0;
    earr[eo + 5] = eKind ? eKind[i] : 0;
    eo += 6;
    drawn++;
  }
  return { eo, drawn };
}

function glSyncEdges(gl, soa) {
  if (glState.edgesVer === state.glEdgesVer) return;
  glState.edgesVer = state.glEdgesVer;

  const M = soa.edgeCount;
  if (M === 0) {
    glState.detailEdgeCount = 0;
    return;
  }
  const useCurvedArrows = M <= 3000;
  const stride = M > 30000 ? Math.ceil(M / 30000) : 1;
  const dNeeded = Math.ceil(M / stride) * (useCurvedArrows ? 5 : 1) * 6;
  if (!glState.edgeArr || glState.edgeArr.length < dNeeded) {
    glState.edgeArr = new Float32Array(Math.max(dNeeded, 4096));
  }
  const { eo, drawn } = useCurvedArrows
    ? writeCurvedDetailEdgesToBuffer(soa, glState.edgeArr, M)
    : writeStraightDetailEdgesToBuffer(soa, glState.edgeArr, M, stride);
  glState.detailEdgeCount = drawn;
  if (drawn > 0) {
    gl.bindBuffer(gl.ARRAY_BUFFER, glState.detailEdgeVbo);
    gl.bufferData(gl.ARRAY_BUFFER, glState.edgeArr.subarray(0, eo), gl.DYNAMIC_DRAW);
  }
}

function glSyncNodeStaticBuffer(gl, soa, N) {
  glState.nodesPosVer = state.glNodesPosVer;
  const needed = N * 7;
  if (!glState.nodeStaticArr || glState.nodeStaticArr.length < needed) {
    glState.nodeStaticArr = new Float32Array(Math.max(needed, 2048));
  }
  const arr = glState.nodeStaticArr;
  const xs = soa.x, ys = soa.y, rad = soa.radius, cIdx = soa.colorIdx, flags = soa.flags, pal = soa.paletteColors;
  for (let i = 0; i < N; i++) {
    const rgb = glParseRgb(pal[cIdx[i]] ?? "#5b73e8");
    const o = i * 7;
    arr[o] = xs[i]; arr[o + 1] = ys[i]; arr[o + 2] = rad[i];
    arr[o + 3] = rgb[0]; arr[o + 4] = rgb[1]; arr[o + 5] = rgb[2]; arr[o + 6] = flags[i];
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, glState.nodeStaticVbo);
  gl.bufferData(gl.ARRAY_BUFFER, arr.subarray(0, needed), gl.DYNAMIC_DRAW);
}

function packGlNodeRoleChannel(p, f, c, imv, omv) {
  const maxRole = Math.max(p, f, c, imv, omv);
  if (maxRole <= 0.02) return 0;
  let role = 5;
  if (p >= maxRole - 0.01) role = 1;
  else if (f >= maxRole - 0.01) role = 2;
  else if (c >= maxRole - 0.01) role = 3;
  else if (imv >= omv) role = 4;
  return role + Math.min(0.95, maxRole * 0.95);
}

function glSyncNodeVisBuffer(gl, soa, N) {
  glState.nodesVisVer = state.glNodesVisVer;
  const needed = N * 4;
  if (!glState.nodeVisArr || glState.nodeVisArr.length < needed) {
    glState.nodeVisArr = new Float32Array(Math.max(needed, 2048));
  }
  const arr = glState.nodeVisArr;
  const rad = soa.radius, sc = soa.scaleOffset, rAlpha = soa.renderAlpha;
  const fm = soa.focusMix, pm = soa.pathMix, cm = soa.cycleMix, im = soa.inMix, om = soa.outMix;
  for (let i = 0; i < N; i++) {
    const f = fm[i], p = pm[i];
    const lift = f > p ? f : p;
    const dr = Math.max(3, rad[i] * (1 + sc[i]) + lift * 1.15);
    soa.drawR[i] = dr;
    const o = i * 4;
    arr[o] = dr;
    arr[o + 1] = rAlpha[i];
    arr[o + 2] = f;
    arr[o + 3] = packGlNodeRoleChannel(p, f, cm[i], im[i], om[i]);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, glState.nodeVisVbo);
  gl.bufferData(gl.ARRAY_BUFFER, arr.subarray(0, needed), gl.DYNAMIC_DRAW);
}

function glSyncNodes(gl, soa) {
  const N = soa.count;
  glState.nodeCount = N;
  if (N === 0) return;
  if (glState.nodesPosVer !== state.glNodesPosVer) glSyncNodeStaticBuffer(gl, soa, N);
  if (glState.nodesVisVer !== state.glNodesVisVer) glSyncNodeVisBuffer(gl, soa, N);
}

const GL_EDGE_PALETTE_SCRATCH = new Float32Array(18);

export function renderWebGL2Frame(rect, dpr, soa, k, invSqrtK, bgEdgeAlpha, isDenseSymbols, themeArg) {
  if (!isWebGL2Active()) return false;
  const gl = glState.gl;
  const canvas = el.glCanvas;
  const targetW = Math.round(rect.width * dpr);
  const targetH = Math.round(rect.height * dpr);
  if (targetW <= 0 || targetH <= 0) return true;

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  glSyncContainers(gl);
  glSyncEdges(gl, soa);
  glSyncNodes(gl, soa);

  const theme = themeArg || getCanvasTheme();
  const { x: tx, y: ty } = state.cam;
  const pxWorld = 1 / Math.max(0.0001, k * dpr);

  gl.viewport(0, 0, targetW, targetH);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  // 1. Nested Container Rings (1 instanced draw call)
  if (glState.containerCount > 0) {
    const p = glState.containerProg;
    gl.useProgram(p.prog);
    gl.uniform2f(p.uRes, rect.width, rect.height);
    gl.uniform3f(p.uCam, tx, ty, k);
    gl.uniform1f(p.uInvSqrtK, invSqrtK);
    gl.uniform1f(p.uLightBoost, theme.isLight ? 1.45 : 1.0);
    gl.uniform1f(p.uPxWorld, pxWorld);
    gl.bindVertexArray(glState.containerVao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, glState.containerCount);
  }

  // 2. Real Node-to-Node Edges (1 instanced GPU draw call for all 6 edge categories)
  const edgeCount = glState.detailEdgeCount;
  if (edgeCount > 0) {
    const p = glState.edgeProg;
    const pal = theme.edgePalette ?? [theme.edgeBase, "#38bdf8", "#a78bfa", "#f59e0b", "#34d399", "#f43f5e"];
    for (let c = 0; c < 6; c++) {
      const rgb = glParseRgb(pal[c] ?? theme.edgeBase);
      GL_EDGE_PALETTE_SCRATCH[c * 3] = rgb[0];
      GL_EDGE_PALETTE_SCRATCH[c * 3 + 1] = rgb[1];
      GL_EDGE_PALETTE_SCRATCH[c * 3 + 2] = rgb[2];
    }
    const heavyRgb = glParseRgb(theme.edgeHeavy);
    const densityFade = soa.edgeCount > 1500 ? (0.32 + 0.68 * smoothstep(0.04, 0.55, k)) : 1.0;
    gl.useProgram(p.prog);
    gl.uniform2f(p.uRes, rect.width, rect.height);
    gl.uniform3f(p.uCam, tx, ty, k);
    gl.uniform1f(p.uLineWidthPx, Math.min(1.65, Math.max(0.8, 1.05 * Math.sqrt(k))));
    gl.uniform1f(p.uMinLenPx, k < 0.45 ? 2.0 : 0.5);
    gl.uniform3fv(p.uEdgePalette, GL_EDGE_PALETTE_SCRATCH);
    gl.uniform3f(p.uHeavyColor, heavyRgb[0], heavyRgb[1], heavyRgb[2]);
    gl.uniform1f(p.uBaseAlpha, bgEdgeAlpha * densityFade);
    gl.bindVertexArray(glState.detailEdgeVao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, edgeCount);
  }

  // 3. Node Circles (1 instanced draw call)
  if (glState.nodeCount > 0) {
    const p = glState.nodeProg;
    const strokeRgb = glParseRgb(theme.nodeStroke);
    const specRgb = glParseRgb(theme.specular);
    const sevRgb = glParseRgb(theme.healthSevere);
    const warnRgb = glParseRgb(theme.healthWarn);
    const focusRgb = glParseRgb(theme.activeRingFocus);
    gl.useProgram(p.prog);
    gl.uniform2f(p.uRes, rect.width, rect.height);
    gl.uniform3f(p.uCam, tx, ty, k);
    gl.uniform1f(p.uInvSqrtK, invSqrtK);
    gl.uniform1f(p.uK, k);
    gl.uniform1f(p.uPxWorld, pxWorld);
    gl.uniform3f(p.uStrokeColor, strokeRgb[0], strokeRgb[1], strokeRgb[2]);
    gl.uniform3f(p.uSpecularColor, specRgb[0], specRgb[1], specRgb[2]);
    gl.uniform3f(p.uHealthSevere, sevRgb[0], sevRgb[1], sevRgb[2]);
    gl.uniform3f(p.uHealthWarn, warnRgb[0], warnRgb[1], warnRgb[2]);
    gl.uniform3f(p.uFocusRingColor, focusRgb[0], focusRgb[1], focusRgb[2]);
    gl.uniform1f(p.uAllowSpecular, !isDenseSymbols && k > 0.52 ? 1.0 : 0.0);
    gl.bindVertexArray(glState.nodeVao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, glState.nodeCount);
  }

  gl.bindVertexArray(null);
  return true;
}
