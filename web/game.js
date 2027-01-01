'use strict';
// BloodCraft host: loads the Blood-compiled WebAssembly module and draws it with
// WebGL2. All world logic (generation, light, meshing, physics) lives in wasm;
// this file owns GPU state, input, audio and the HUD.

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('gl');
const gl = canvas.getContext('webgl2', {
  antialias: true,
  alpha: false,
  depth: true,
  stencil: false,
  powerPreference: 'high-performance',
});
if (!gl) {
  document.getElementById('loadmsg').textContent = 'WebGL2 is not available in this browser.';
  throw new Error('no webgl2');
}

const $ = (id) => document.getElementById(id);
const now = () => performance.now();
let memory = null;

const state = {
  handle: 0,
  ready: false,
  started: false,
  keys: 0,
  mine: false,
  action: 0,
  slot: 0,
  time: 0,
  frames: 0,
  fps: 60,
  frameMs: 16,
  slow: 0,
  fast: 0,
  dist: Number(params.get('dist') || 10),
  pixelRatio: Number(params.get('ratio') || Math.min(window.devicePixelRatio || 1, 1.5)),
  stats: new Float32Array(20),
  cam: new Float32Array(8),
  env: new Float32Array(8),
  drawCalls: 0,
  tris: 0,
  auto: params.get('autoq') !== '0',
  debug: params.get('debug') === '1',
  biomeName: '',
  targetName: '',
};

// ── shaders ──────────────────────────────────────────────────────────────────
const CHUNK_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUV;
layout(location=2) in uint aPack;

uniform mat4 uVP;
uniform vec3 uSun;
uniform vec3 uCamPos;
uniform float uDaylight;
uniform float uTime;
uniform float uWave;
uniform float uFogStart;
uniform float uFogEnd;
uniform int uUnderwater;

out vec3 vUVW;
out vec3 vLight;
out float vFog;

const vec3 TINT[16] = vec3[16](
  vec3(1.00, 1.00, 1.00), vec3(0.82, 0.94, 1.00),
  vec3(1.00, 1.00, 0.94), vec3(0.90, 1.00, 0.88),
  vec3(1.06, 1.02, 0.72), vec3(0.92, 1.00, 0.98),
  vec3(1.00, 1.00, 1.00), vec3(0.88, 1.00, 0.86),
  vec3(1.02, 1.04, 0.86), vec3(0.86, 0.96, 0.90),
  vec3(1.10, 1.02, 0.70), vec3(0.94, 1.00, 0.98),
  vec3(1.0, 1.0, 1.0), vec3(1.0, 1.0, 1.0),
  vec3(1.0, 1.0, 1.0), vec3(1.0, 1.0, 1.0)
);

void main() {
  uint layer = aPack & 511u;
  uint nrm   = (aPack >> 9) & 7u;
  float ao   = float((aPack >> 12) & 3u);
  float sky  = float((aPack >> 14) & 15u) / 15.0;
  float blk  = float((aPack >> 18) & 15u) / 15.0;
  uint tintI = (aPack >> 22) & 15u;

  vec3 p = aPos;
  if (uWave > 0.5 && nrm == 0u) {
    p.y = p.y - 0.11 + 0.038 * sin(uTime * 1.7 + p.x * 0.55 + p.z * 0.41);
  }

  vec3 nv = nrm == 0u ? vec3(0.0, 1.0, 0.0)
          : nrm == 1u ? vec3(0.0, -1.0, 0.0)
          : nrm == 2u ? vec3(1.0, 0.0, 0.0)
          : nrm == 3u ? vec3(-1.0, 0.0, 0.0)
          : nrm == 4u ? vec3(0.0, 0.0, 1.0)
          : vec3(0.0, 0.0, -1.0);

  float ndl  = max(dot(nv, uSun), 0.0);
  // Moonlight floor: the world stays readable at dusk instead of going black.
  float skyL = (0.072 + 0.928 * pow(sky, 1.28)) * mix(0.24, 1.0, uDaylight);
  float blkL = pow(blk, 1.22) * 1.12;
  float lum  = max(skyL, blkL) + 0.15 * ndl * uDaylight;
  float aoF  = mix(0.50, 1.0, ao / 3.0);

  vec3 warm = vec3(1.07, 0.80, 0.52);
  vec3 cool = vec3(0.96, 0.99, 1.07);
  vec3 lc = mix(cool, warm, clamp(blkL * 1.5, 0.0, 1.0));
  vLight = lc * lum * aoF * TINT[tintI];

  vUVW = vec3(aUV / 16.0, float(layer));

  float d = length(aPos - uCamPos);
  float fog = clamp((d - uFogStart) / max(uFogEnd - uFogStart, 1.0), 0.0, 1.0);
  if (uUnderwater == 1) fog = max(fog, clamp(d / 22.0, 0.0, 1.0));
  vFog = fog;

  gl_Position = uVP * vec4(p, 1.0);
}`;

const CHUNK_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray uTex;
uniform vec3 uFogColor;
uniform int uAlphaTest;
uniform float uAlphaScale;
uniform float uMinLight;
uniform float uLodScale;

in vec3 vUVW;
in vec3 vLight;
in float vFog;
out vec4 o;

void main() {
  // Poor-man's anisotropic filtering: clamp the derivative ratio so grazing
  // ground keeps its texels instead of collapsing into a blurry mip.
  vec2 dx = dFdx(vUVW.xy);
  vec2 dy = dFdy(vUVW.xy);
  float lx = max(length(dx), 1e-6);
  float ly = max(length(dy), 1e-6);
  float lim = min(lx, ly) * 4.0;
  dx *= min(1.0, lim / lx) * uLodScale;
  dy *= min(1.0, lim / ly) * uLodScale;
  // Cutout samples the base mip so plant silhouettes never blur into slabs.
  vec4 t = uAlphaTest == 1 ? textureLod(uTex, vUVW, 0.0) : textureGrad(uTex, vUVW, dx, dy);
  if (uAlphaTest == 1 && t.a < 0.5) discard;
  // Water sides are lit by the opaque block behind them; keep them readable
  // instead of letting them go black at the shoreline.
  vec3 light = max(vLight, vec3(uMinLight));
  vec3 c = t.rgb * light;
  c = mix(c, uFogColor, vFog);
  o = vec4(c, t.a * uAlphaScale);
}`;

const SKY_VS = `#version 300 es
precision highp float;
out vec2 vNdc;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vNdc = p;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const SKY_FS = `#version 300 es
precision highp float;
uniform mat4 uInvVP;
uniform vec3 uCamPos;
uniform vec3 uSun;
uniform float uDaylight;
uniform vec3 uFogColor;
in vec2 vNdc;
out vec4 o;

float hash31(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

void main() {
  vec4 far = uInvVP * vec4(vNdc, 1.0, 1.0);
  vec3 dir = normalize(far.xyz / far.w - uCamPos);

  float up = clamp(dir.y, -1.0, 1.0);
  float horizon = pow(1.0 - clamp(up, 0.0, 1.0), 3.0);
  vec3 zenith = mix(vec3(0.015, 0.025, 0.07), vec3(0.24, 0.49, 0.93), uDaylight);
  vec3 low = mix(vec3(0.04, 0.05, 0.09), vec3(0.72, 0.85, 0.98), uDaylight);
  vec3 col = mix(zenith, low, horizon);

  float sunDot = max(dot(dir, uSun), 0.0);
  float dusk = pow(clamp(1.0 - abs(uSun.y) * 2.4, 0.0, 1.0), 2.0);
  // Golden hour: the whole dome warms up, hottest near the horizon.
  vec3 warmLow = vec3(0.98, 0.46, 0.20);
  vec3 warmHigh = vec3(0.62, 0.30, 0.36);
  col = mix(col, mix(warmHigh, warmLow, horizon), dusk * 0.85);
  col += vec3(0.75, 0.34, 0.10) * pow(sunDot, 2.0) * dusk * 1.2;

  float night = clamp(1.0 - uDaylight * 2.2, 0.0, 1.0);
  if (night > 0.01 && up > -0.05) {
    vec3 q = floor(dir * 220.0);
    float s = hash31(q);
    float tw = 0.55 + 0.45 * hash31(q + 7.0);
    col += vec3(0.92, 0.96, 1.0) * step(0.9977, s) * night * tw * 1.4;
  }

  float sun = smoothstep(0.9985, 0.9995, sunDot);
  col += vec3(1.0, 0.93, 0.78) * sun * 6.0 * uDaylight;
  col += vec3(1.0, 0.72, 0.42) * pow(sunDot, 80.0) * 0.32 * uDaylight;
  float moonDot = max(dot(dir, -uSun), 0.0);
  col += vec3(0.85, 0.90, 1.0) * smoothstep(0.9988, 0.9996, moonDot) * 3.0 * night;

  col = mix(col, uFogColor, smoothstep(0.04, -0.20, up));
  o = vec4(col, 1.0);
}`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
uniform mat4 uVP;
uniform vec3 uOffset;
void main() { gl_Position = uVP * vec4(aPos * 1.006 + uOffset, 1.0); }`;

const LINE_FS = `#version 300 es
precision highp float;
uniform vec4 uColor;
out vec4 o;
void main() { o = uColor; }`;

function compile(vsSrc, fsSrc) {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, vsSrc);
  gl.compileShader(vs);
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    throw new Error('vertex shader: ' + gl.getShaderInfoLog(vs));
  }
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, fsSrc);
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    throw new Error('fragment shader: ' + gl.getShaderInfoLog(fs));
  }
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error('link: ' + gl.getProgramInfoLog(p));
  }
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    const name = info.name.replace(/\[0\]$/, '');
    u[name] = gl.getUniformLocation(p, info.name);
  }
  return { program: p, u };
}

const chunkProg = compile(CHUNK_VS, CHUNK_FS);
const skyProg = compile(SKY_VS, SKY_FS);
const lineProg = compile(LINE_VS, LINE_FS);

// ── texture array ────────────────────────────────────────────────────────────
let texArray = null;

function createTextureArray(size, layers, data) {
  if (texArray) gl.deleteTexture(texArray);
  texArray = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texArray);
  const levels = Math.floor(Math.log2(size)) + 1;
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, gl.RGBA8, size, size, layers);
  gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, size, size, layers, gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  // Cap the mip chain: blocky art looks mushy past 4x4 texels.
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, Math.min(3, levels - 1));
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  if (aniso) {
    const max = gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
    gl.texParameterf(gl.TEXTURE_2D_ARRAY, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(4, max));
  }
}

// ── math ─────────────────────────────────────────────────────────────────────
function mat4Identity() { return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]); }

function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function mul(a, b) {
  const o = new Float32Array(16);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      o[i * 4 + j] = a[0 * 4 + j] * b[i * 4 + 0] + a[1 * 4 + j] * b[i * 4 + 1]
                   + a[2 * 4 + j] * b[i * 4 + 2] + a[3 * 4 + j] * b[i * 4 + 3];
    }
  }
  return o;
}

function invert(m) {
  const o = new Float32Array(16);
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return mat4Identity();
  det = 1 / det;
  o[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  o[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  o[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  o[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  o[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  o[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  o[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  o[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  o[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  o[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  o[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  o[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  o[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  o[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  o[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  o[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return o;
}

function viewMatrix(ex, ey, ez, yaw, pitch) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const fx = -Math.sin(yaw) * cp, fy = sp, fz = -Math.cos(yaw) * cp;
  let rx = -fz, ry = 0, rz = fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl; rz /= rl;
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;
  return new Float32Array([
    rx, ux, -fx, 0,
    ry, uy, -fy, 0,
    rz, uz, -fz, 0,
    -(rx * ex + ry * ey + rz * ez),
    -(ux * ex + uy * ey + uz * ez),
    (fx * ex + fy * ey + fz * ez),
    1,
  ]);
}

// ── chunk buffer cache ───────────────────────────────────────────────────────
const chunks = new Map();
let curKind = -1;
let frameStamp = 0;

function setPipeline(kind) {
  if (kind === curKind) return;
  curKind = kind;
  gl.useProgram(chunkProg.program);
  if (kind === 0) {
    gl.disable(gl.BLEND);
    gl.enable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.uniform1i(chunkProg.u.uAlphaTest, 0);
    gl.uniform1f(chunkProg.u.uAlphaScale, 1.0);
    gl.uniform1f(chunkProg.u.uWave, 0.0);
    gl.uniform1f(chunkProg.u.uLodScale, 0.62);
    gl.uniform1f(chunkProg.u.uMinLight, 0.0);
  } else if (kind === 1) {
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.uniform1i(chunkProg.u.uAlphaTest, 1);
    gl.uniform1f(chunkProg.u.uAlphaScale, 1.0);
    gl.uniform1f(chunkProg.u.uWave, 0.0);
    gl.uniform1f(chunkProg.u.uLodScale, 0.8);
    gl.uniform1f(chunkProg.u.uMinLight, 0.0);
  } else {
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    gl.uniform1i(chunkProg.u.uAlphaTest, 0);
    gl.uniform1f(chunkProg.u.uAlphaScale, 0.62);
    gl.uniform1f(chunkProg.u.uMinLight, 0.62);
    gl.uniform1f(chunkProg.u.uWave, 1.0);
    gl.uniform1f(chunkProg.u.uLodScale, 0.7);
  }
}

const frustum = new Float32Array(24);
function extractFrustum(m) {
  const rows = [
    [m[3] + m[0], m[7] + m[4], m[11] + m[8], m[15] + m[12]],
    [m[3] - m[0], m[7] - m[4], m[11] - m[8], m[15] - m[12]],
    [m[3] + m[1], m[7] + m[5], m[11] + m[9], m[15] + m[13]],
    [m[3] - m[1], m[7] - m[5], m[11] - m[9], m[15] - m[13]],
    [m[3] + m[2], m[7] + m[6], m[11] + m[10], m[15] + m[14]],
    [m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14]],
  ];
  for (let i = 0; i < 6; i++) {
    const r = rows[i];
    const len = Math.hypot(r[0], r[1], r[2]) || 1;
    frustum[i * 4] = r[0] / len;
    frustum[i * 4 + 1] = r[1] / len;
    frustum[i * 4 + 2] = r[2] / len;
    frustum[i * 4 + 3] = r[3] / len;
  }
}

function boxVisible(x0, y0, z0, x1, y1, z1) {
  for (let i = 0; i < 6; i++) {
    const a = frustum[i * 4], b = frustum[i * 4 + 1], c = frustum[i * 4 + 2], d = frustum[i * 4 + 3];
    const px = a > 0 ? x1 : x0, py = b > 0 ? y1 : y0, pz = c > 0 ? z1 : z0;
    if (a * px + b * py + c * pz + d < 0) return false;
  }
  return true;
}

function getChunkBuffers(key) {
  let rec = chunks.get(key);
  if (!rec) {
    rec = {
      vao: gl.createVertexArray(),
      vbo: gl.createBuffer(),
      ibo: gl.createBuffer(),
      count: 0, ver: -1, seen: 0,
    };
    gl.bindVertexArray(rec.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, rec.vbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.UNSIGNED_SHORT, false, 20, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, 20, 16);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, rec.ibo);
    gl.bindVertexArray(null);
    chunks.set(key, rec);
  }
  return rec;
}

function viewU8(ptr, len) { return new Uint8Array(memory.buffer, ptr, len); }
function viewU32(ptr, len) { return new Uint32Array(memory.buffer, ptr, len); }
function viewF32(ptr, len) { return new Float32Array(memory.buffer, ptr, len); }

// ── audio ────────────────────────────────────────────────────────────────────
let actx = null;
let noiseBuf = null;

function initAudio() {
  if (actx) return;
  try {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    const len = Math.floor(actx.sampleRate * 0.5);
    noiseBuf = actx.createBuffer(1, len, actx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
  } catch (e) { actx = null; }
}

function playSfx(id, gain, pitch) {
  if (!actx) return;
  const t = actx.currentTime;
  const g = actx.createGain();
  g.gain.value = Math.max(0.0001, gain * 0.3);
  g.connect(actx.destination);
  if (id === 2 || id === 4) {
    const src = actx.createBufferSource();
    src.buffer = noiseBuf;
    src.playbackRate.value = 0.85 + Math.random() * 0.4;
    const f = actx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 640 * (pitch || 1) * (0.9 + Math.random() * 0.25);
    f.Q.value = 1.2;
    src.connect(f);
    f.connect(g);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.19);
    src.start(t);
    src.stop(t + 0.21);
  } else {
    const o = actx.createOscillator();
    o.type = 'triangle';
    o.frequency.setValueAtTime(330 * (pitch || 1), t);
    o.frequency.exponentialRampToValueAtTime(120 * (pitch || 1), t + 0.09);
    o.connect(g);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
    o.start(t);
    o.stop(t + 0.14);
  }
}

// ── wasm imports + boot ──────────────────────────────────────────────────────
let api = null;
let vp = mat4Identity();
let invVP = mat4Identity();

const imports = {
  env: {
    host_tex_upload(ptr, len, size, layers) {
      createTextureArray(size, layers, new Uint8Array(memory.buffer, ptr, len));
    },
    host_frame_begin(camPtr, camLen, envPtr, envLen) {
      const c = viewF32(camPtr, camLen);
      const e = viewF32(envPtr, envLen);
      for (let i = 0; i < Math.min(camLen, 8); i++) state.cam[i] = c[i];
      for (let i = 0; i < Math.min(envLen, 8); i++) state.env[i] = e[i];
      beginFrame();
    },
    host_draw(cx, cz, kind, vptr, vlen, iptr, ilen, ver) {
      drawChunk(cx, cz, kind, vptr, vlen, iptr, ilen, ver);
    },
    host_frame_end(statsPtr, statsLen) {
      const s = viewF32(statsPtr, statsLen);
      for (let i = 0; i < Math.min(statsLen, 20); i++) state.stats[i] = s[i];
    },
    host_sfx(id, gain, pitch) { playSfx(id, gain, pitch); },
    host_save(ptr, len) {
      try {
        localStorage.setItem('bloodcraft.save', JSON.stringify(Array.from(viewU8(ptr, len))));
      } catch (e) { /* storage full */ }
      toast('world saved');
    },
    host_load(ptr, len) {
      try {
        const raw = localStorage.getItem('bloodcraft.save');
        if (!raw) return 0;
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr) || arr.length > len) return 0;
        new Uint8Array(memory.buffer, ptr, arr.length).set(arr);
        return arr.length;
      } catch (e) { return 0; }
    },
    host_toast(ptr, len) {
      toast(new TextDecoder().decode(viewU8(ptr, len)));
    },
  },
};

function skyColors(daylight, day) {
  const dusk = Math.pow(Math.max(0, 1 - Math.abs(Math.cos(day * Math.PI * 2)) * 2.2), 2);
  const r = 0.60 * daylight + 0.03 + 0.24 * dusk;
  const g = 0.76 * daylight + 0.04 + 0.10 * dusk;
  const b = 0.94 * daylight + 0.07 + 0.01 * dusk;
  return [Math.min(1, r), Math.min(1, g), Math.min(1, b)];
}

function beginFrame() {
  const cam = state.cam;
  const env = state.env;
  const aspect = canvas.width / Math.max(1, canvas.height);
  const fov = (72 * Math.PI / 180) * (cam[5] || 1);
  const proj = perspective(fov, aspect, 0.06, Math.max(800, env[3] * 2.4));
  const view = viewMatrix(cam[0], cam[1], cam[2], cam[3], cam[4]);
  vp = mul(proj, view);
  invVP = invert(vp);
  extractFrustum(vp);

  const daylight = env[1];
  const sc = skyColors(daylight, env[0]);

  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  gl.disable(gl.DEPTH_TEST);
  gl.depthMask(false);
  gl.useProgram(skyProg.program);
  gl.uniformMatrix4fv(skyProg.u.uInvVP, false, invVP);
  gl.uniform3f(skyProg.u.uCamPos, cam[0], cam[1], cam[2]);
  gl.uniform3f(skyProg.u.uSun, env[4], env[5], env[6]);
  gl.uniform1f(skyProg.u.uDaylight, daylight);
  gl.uniform3f(skyProg.u.uFogColor, sc[0], sc[1], sc[2]);
  gl.bindVertexArray(null);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.depthMask(true);

  gl.useProgram(chunkProg.program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texArray);
  gl.uniform1i(chunkProg.u.uTex, 0);
  gl.uniformMatrix4fv(chunkProg.u.uVP, false, vp);
  gl.uniform3f(chunkProg.u.uCamPos, cam[0], cam[1], cam[2]);
  gl.uniform3f(chunkProg.u.uSun, env[4], env[5], env[6]);
  gl.uniform1f(chunkProg.u.uDaylight, daylight);
  gl.uniform1f(chunkProg.u.uTime, state.time);
  gl.uniform1f(chunkProg.u.uFogStart, env[2]);
  gl.uniform1f(chunkProg.u.uFogEnd, env[3]);
  gl.uniform3f(chunkProg.u.uFogColor, sc[0], sc[1], sc[2]);
  gl.uniform1i(chunkProg.u.uUnderwater, cam[7] > 0.5 ? 1 : 0);

  curKind = -1;
  state.drawCalls = 0;
  state.tris = 0;
  frameStamp++;
}

function drawChunk(cx, cz, kind, vptr, vlen, iptr, ilen, ver) {
  const ox = cx * 16, oz = cz * 16;
  const key = kind + ':' + cx + ',' + cz;
  if (!boxVisible(ox, 0, oz, ox + 16, 128, oz + 16)) {
    const live = chunks.get(key);
    if (live) live.seen = frameStamp;
    return;
  }
  setPipeline(kind);
  const rec = getChunkBuffers(key);
  rec.seen = frameStamp;
  if (rec.ver !== ver) {
    gl.bindBuffer(gl.ARRAY_BUFFER, rec.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, viewU8(vptr, vlen), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, rec.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, viewU32(iptr, ilen), gl.STATIC_DRAW);
    rec.ver = ver;
    rec.count = ilen;
  }
  if (rec.count === 0) return;
  gl.bindVertexArray(rec.vao);
  gl.drawElements(gl.TRIANGLES, rec.count, gl.UNSIGNED_INT, 0);
  state.drawCalls++;
  state.tris += rec.count / 3;
}

function sweepChunkCache() {
  for (const [key, rec] of chunks) {
    if (rec.seen !== frameStamp) {
      gl.deleteVertexArray(rec.vao);
      gl.deleteBuffer(rec.vbo);
      gl.deleteBuffer(rec.ibo);
      chunks.delete(key);
    }
  }
}

// ── selection box + crack overlay ────────────────────────────────────────────
const EDGES = new Float32Array([
  0,0,0, 1,0,0,  1,0,0, 1,0,1,  1,0,1, 0,0,1,  0,0,1, 0,0,0,
  0,1,0, 1,1,0,  1,1,0, 1,1,1,  1,1,1, 0,1,1,  0,1,1, 0,1,0,
  0,0,0, 0,1,0,  1,0,0, 1,1,0,  1,0,1, 1,1,1,  0,0,1, 0,1,1,
]);
let selVao = null, selVbo = null, crackVao = null, crackVbo = null, crackIbo = null;
let crackKey = '';

const CUBE_FACES = [
  [0, [[0,1,0],[1,1,0],[1,1,1],[0,1,1]]],
  [1, [[0,0,1],[1,0,1],[1,0,0],[0,0,0]]],
  [2, [[1,0,1],[1,0,0],[1,1,0],[1,1,1]]],
  [3, [[0,0,0],[0,0,1],[0,1,1],[0,1,0]]],
  [4, [[0,0,1],[0,0,0],[1,0,0],[1,0,1]]],
  [5, [[1,0,0],[1,0,1],[1,1,1],[1,1,0]]],
];

function initSelection() {
  selVao = gl.createVertexArray();
  selVbo = gl.createBuffer();
  gl.bindVertexArray(selVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, selVbo);
  gl.bufferData(gl.ARRAY_BUFFER, EDGES, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
}

function initCrack() {
  const vb = new ArrayBuffer(24 * 20);
  const f = new Float32Array(vb);
  const u = new Uint32Array(vb);
  const idx = new Uint32Array(36);
  let v = 0, ii = 0;
  for (const [nrm, corners] of CUBE_FACES) {
    const base = v;
    for (const c of corners) {
      f[v * 5 + 0] = c[0];
      f[v * 5 + 1] = c[1];
      f[v * 5 + 2] = c[2];
      f[v * 5 + 3] = 0;
      u[v * 5 + 4] = (nrm << 9) | (3 << 12) | (15 << 14);
      v++;
    }
    idx[ii++] = base; idx[ii++] = base + 1; idx[ii++] = base + 2;
    idx[ii++] = base; idx[ii++] = base + 2; idx[ii++] = base + 3;
  }
  crackVao = gl.createVertexArray();
  crackVbo = gl.createBuffer();
  crackIbo = gl.createBuffer();
  gl.bindVertexArray(crackVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, crackVbo);
  gl.bufferData(gl.ARRAY_BUFFER, vb, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, 20, 16);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, crackIbo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
}

function updateCrack(x, y, z, layer) {
  const e = 0.004;
  const vb = new ArrayBuffer(24 * 20);
  const f = new Float32Array(vb);
  const u = new Uint32Array(vb);
  const positions = [
    [0,1,0],[1,1,0],[1,1,1],[0,1,1],
    [0,0,1],[1,0,1],[1,0,0],[0,0,0],
    [1,0,1],[1,0,0],[1,1,0],[1,1,1],
    [0,0,0],[0,0,1],[0,1,1],[0,1,0],
    [0,0,1],[0,0,0],[1,0,0],[1,0,1],
    [1,0,0],[1,0,1],[1,1,1],[1,1,0],
  ];
  const normals = [0,0,0,0, 1,1,1,1, 2,2,2,2, 3,3,3,3, 4,4,4,4, 5,5,5,5];
  for (let i = 0; i < 24; i++) {
    f[i * 5 + 0] = x - e + positions[i][0] * (1 + 2 * e);
    f[i * 5 + 1] = y - e + positions[i][1] * (1 + 2 * e);
    f[i * 5 + 2] = z - e + positions[i][2] * (1 + 2 * e);
    f[i * 5 + 3] = 0;
    u[i * 5 + 4] = (layer & 511) | (normals[i] << 9) | (3 << 12) | (15 << 14);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, crackVbo);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, vb);
  crackKey = x + ',' + y + ',' + z + ',' + layer;
}

function drawOverlays() {
  const s = state.stats;
  if (!(s[9] > 0.5)) return;
  const bx = Math.floor(s[16]), by = Math.floor(s[17]), bz = Math.floor(s[18]);

  gl.useProgram(lineProg.program);
  gl.uniformMatrix4fv(lineProg.u.uVP, false, vp);
  gl.uniform3f(lineProg.u.uOffset, bx - 0.004, by - 0.004, bz - 0.004);
  gl.uniform4f(lineProg.u.uColor, 0.02, 0.02, 0.02, 0.35);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.depthMask(false);
  gl.bindVertexArray(selVao);
  gl.enableVertexAttribArray(0);
  gl.drawArrays(gl.LINES, 0, 24);

  if (s[10] > 0.005) {
    const layer = 40 + Math.min(4, Math.floor(s[10] * 5));
    const want = bx + ',' + by + ',' + bz + ',' + layer;
    if (crackKey !== want) updateCrack(bx, by, bz, layer);
    gl.useProgram(chunkProg.program);
    gl.uniformMatrix4fv(chunkProg.u.uVP, false, vp);
    gl.uniform1i(chunkProg.u.uAlphaTest, 0);
    gl.uniform1f(chunkProg.u.uAlphaScale, Math.min(0.92, 0.3 + s[10] * 0.7));
    gl.uniform1f(chunkProg.u.uMinLight, 0.0);
    gl.uniform1f(chunkProg.u.uWave, 0.0);
    gl.uniform1f(chunkProg.u.uLodScale, 0.7);
    gl.enable(gl.CULL_FACE);
    gl.bindVertexArray(crackVao);
    gl.drawElements(gl.TRIANGLES, 36, gl.UNSIGNED_INT, 0);
  }
  gl.depthMask(true);
  gl.disable(gl.BLEND);
  curKind = -1;
}

// ── HUD ──────────────────────────────────────────────────────────────────────
// Texture layer used for each hotbar slot's icon.
const SLOT_TEX = [3, 1, 0, 6, 10, 7, 12, 31, 4];
let toastTimer = 0;

function toast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1700);
}

function buildHotbar() {
  const bar = $('hotbar');
  if (!bar) return;
  bar.innerHTML = '';
  for (let i = 0; i < 9; i++) {
    const slot = document.createElement('div');
    slot.className = 'slot';
    const cv = document.createElement('canvas');
    cv.width = 16;
    cv.height = 16;
    slot.appendChild(cv);
    const label = document.createElement('span');
    label.textContent = '';
    slot.appendChild(label);
    bar.appendChild(slot);
  }
}

function refreshHotbar() {
  const slots = document.querySelectorAll('#hotbar .slot');
  if (!slots.length || !api) return;
  slots.forEach((el, i) => {
    const id = api.blood_hotbar(state.handle, i);
    el.lastChild.textContent = shortName(blockName(id));
    el.classList.toggle('active', i === state.slot);
  });
}

function shortName(n) {
  return n.length > 10 ? n.slice(0, 10) : n;
}

function paintHotbarIcons() {
  if (!texArray || !api) return;
  const bytes = api.blood_texture_bytes();
  const size = api.blood_texture_size();
  const ptr = api.blood_alloc(bytes, 4);
  api.blood_textures(ptr, bytes);
  const src = new Uint8Array(memory.buffer, ptr, bytes);
  document.querySelectorAll('#hotbar .slot canvas').forEach((cv, i) => {
    const layer = SLOT_TEX[i] ?? 0;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(size, size);
    for (let p = 0; p < size * size; p++) {
      const o = (layer * size * size + p) * 4;
      const a = src[o + 3] / 255;
      img.data[p * 4 + 0] = src[o] * a + 26 * (1 - a);
      img.data[p * 4 + 1] = src[o + 1] * a + 32 * (1 - a);
      img.data[p * 4 + 2] = src[o + 2] * a + 40 * (1 - a);
      img.data[p * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  });
  api.blood_free(ptr, bytes, 4);
}

const nameCache = new Map();
function readName(fn, id) {
  const key = fn + ':' + id;
  if (nameCache.has(key)) return nameCache.get(key);
  const ptr = api.blood_alloc(64, 1);
  const n = fn === 'b' ? api.blood_biome_name(id, ptr, 64) : api.blood_block_name(id, ptr, 64);
  const s = new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, n));
  api.blood_free(ptr, 64, 1);
  nameCache.set(key, s);
  return s;
}
function blockName(id) { return api ? readName('n', Math.round(id)) : ''; }
function biomeName(id) { return api ? readName('b', Math.round(id)) : ''; }

function updateHud() {
  const s = state.stats;
  const el = $('debug');
  if (!el) return;
  if (!debugForced) {
    el.style.display = 'none';
    return;
  }
  el.style.display = 'block';
  el.innerHTML =
    `<span class="k">fps      </span><span class="v">${state.fps.toFixed(0)}</span>` +
      ` (${state.frameMs.toFixed(1)} ms wasm)\n` +
    `<span class="k">pos      </span><span class="v">${s[2].toFixed(1)} ${s[3].toFixed(1)} ${s[4].toFixed(1)}</span>\n` +
    `<span class="k">chunk    </span><span class="v">${Math.floor(s[2]) >> 4}, ${Math.floor(s[4]) >> 4}</span>\n` +
    `<span class="k">biome    </span><span class="v">${state.biomeName}</span>\n` +
    `<span class="k">chunks   </span><span class="v">${s[0].toFixed(0)}</span> · view ${state.dist}\n` +
    `<span class="k">quads    </span><span class="v">${(s[1] / 1000).toFixed(1)}k</span>` +
      ` · ${state.drawCalls} draws · ${(state.tris / 1000).toFixed(0)}k tris\n` +
    `<span class="k">looking  </span><span class="v">${state.targetName || '-'}</span>\n` +
    `<span class="k">time     </span><span class="v">${(s[15] * 24).toFixed(1)}h</span>` +
      `${s[14] > 0.5 ? ' <span class="v">[water]</span>' : ''}` +
      `${s[13] > 0.5 ? ' <span class="v">[fly]</span>' : ''}\n` +
    `<span class="k">mining   </span><span class="v">${(s[10] * 100).toFixed(0)}%</span>\n` +
    `<span class="k">pending  </span><span class="v">${s[11].toFixed(0)}</span>`;
}

// ── input ────────────────────────────────────────────────────────────────────
const KEYMAP = {
  KeyW: 1, KeyS: 2, KeyA: 4, KeyD: 8,
  Space: 16, KeyC: 32, ControlLeft: 32, ControlRight: 32,
  ShiftLeft: 64, ShiftRight: 64,
};
let debugForced = params.get('debug') === '1';
let flyPending = false;
let mouseDx = 0, mouseDy = 0;

window.addEventListener('keydown', (e) => {
  if (e.code === 'F3') { debugForced = !debugForced; e.preventDefault(); return; }
  if (!state.ready) return;
  if (KEYMAP[e.code] !== undefined) {
    state.keys |= KEYMAP[e.code];
    e.preventDefault();
  }
  if (e.repeat) return;
  if (e.code === 'KeyF') flyPending = true;
  if (e.code === 'KeyR') {
    api.blood_teleport(state.handle, 8.5, 120, 8.5);
    toast('respawned');
  }
  if (e.code === 'KeyT') {
    const d = (state.stats[15] + 0.25) % 1;
    api.blood_set_time(state.handle, d);
    toast('time ' + (d * 24).toFixed(1) + 'h');
  }
  if (e.code === 'KeyN') { api.blood_set_time(state.handle, 0.25); toast('morning'); }
  if (e.code === 'KeyM') { api.blood_set_time(state.handle, 0.78); toast('night'); }
  if (e.code === 'F5') { e.preventDefault(); api.blood_save(state.handle); }
  if (e.code === 'Escape') document.exitPointerLock();
  if (e.code === 'Equal' || e.code === 'NumpadAdd') changeView(1);
  if (e.code === 'Minus' || e.code === 'NumpadSubtract') changeView(-1);
  if (e.code.startsWith('Digit')) {
    const n = Number(e.code.slice(5));
    if (n >= 1 && n <= 9) { state.slot = n - 1; refreshHotbar(); }
  }
});

window.addEventListener('keyup', (e) => {
  if (KEYMAP[e.code] !== undefined) state.keys &= ~KEYMAP[e.code];
});
window.addEventListener('blur', () => { state.keys = 0; state.mine = false; });

function changeView(delta) {
  state.dist = Math.max(2, Math.min(24, state.dist + delta));
  api.blood_view_dist(state.handle, state.dist);
  toast('view distance ' + state.dist);
}

canvas.addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== canvas) return;
  mouseDx += e.movementX || 0;
  mouseDy += e.movementY || 0;
});
canvas.addEventListener('mousedown', (e) => {
  if (!state.ready) return;
  if (document.pointerLockElement !== canvas) {
    canvas.requestPointerLock();
    return;
  }
  if (e.button === 0) state.mine = true;
  if (e.button === 2) state.action = 1;
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 0) state.mine = false;
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('wheel', (e) => {
  if (!state.ready) return;
  e.preventDefault();
  state.slot = (state.slot + (e.deltaY > 0 ? 1 : -1) + 9) % 9;
  refreshHotbar();
}, { passive: false });

const playBtn = $('play');
if (playBtn) {
  playBtn.addEventListener('click', () => {
    initAudio();
    if (actx && actx.state === 'suspended') actx.resume();
    $('pause').classList.add('hidden');
    state.started = true;
    canvas.requestPointerLock();
  });
}
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement !== canvas && state.started) {
    $('pause').classList.remove('hidden');
    state.keys = 0;
    state.mine = false;
  }
});

// ── touch controls (mobile) ─────────────────────────────────────────────────
// Left thumb: virtual stick for movement (push to the rim to sprint).
// Right thumb: drag anywhere to look. Four buttons: jump, fly, dig, place.
const TOUCH = (window.matchMedia && matchMedia('(pointer: coarse)').matches)
  || (navigator.maxTouchPoints || 0) > 0;
let stickTouch = null, lookTouch = null, stickVec = { x: 0, y: 0 };
let touchMine = false, touchPlace = 0;

function buildTouchUi() {
  const css = document.createElement('style');
  css.textContent = `
  #touchui { position: fixed; inset: 0; pointer-events: none; z-index: 30;
    font-family: system-ui, sans-serif; -webkit-user-select: none; user-select: none; }
  #stick { position: absolute; left: max(18px, env(safe-area-inset-left));
    bottom: max(18px, env(safe-area-inset-bottom)); width: 132px; height: 132px;
    border-radius: 50%; background: rgba(20,24,30,.34);
    border: 2px solid rgba(255,255,255,.28); pointer-events: auto; touch-action: none; }
  #knob { position: absolute; left: 50%; top: 50%; width: 54px; height: 54px;
    margin: -27px 0 0 -27px; border-radius: 50%; background: rgba(255,255,255,.72);
    box-shadow: 0 2px 10px rgba(0,0,0,.4); transition: transform .04s linear; }
  .tbtn { position: absolute; right: max(18px, env(safe-area-inset-right));
    width: 74px; height: 74px; border-radius: 50%; pointer-events: auto;
    display: flex; align-items: center; justify-content: center; font-size: 30px;
    color: #fff; background: rgba(20,24,30,.42); border: 2px solid rgba(255,255,255,.3);
    touch-action: none; -webkit-tap-highlight-color: transparent; }
  .tbtn.on { background: rgba(90,180,255,.55); border-color: #cfe9ff; }
  /* Buttons sit in an arc above the hotbar so nothing overlaps it. */
  #bDig  { bottom: calc(max(12px, env(safe-area-inset-bottom)) + 74px); right: max(18px, env(safe-area-inset-right)); }
  #bPlace{ bottom: calc(max(12px, env(safe-area-inset-bottom)) + 74px); right: calc(max(18px, env(safe-area-inset-right)) + 84px); }
  #bJump { bottom: calc(max(12px, env(safe-area-inset-bottom)) + 158px); right: max(18px, env(safe-area-inset-right)); }
  #bFly  { bottom: calc(max(12px, env(safe-area-inset-bottom)) + 242px); right: max(18px, env(safe-area-inset-right)); }
  @media (pointer: coarse) {
    #hotbar { bottom: max(6px, env(safe-area-inset-bottom)); gap: 3px; padding: 4px; }
    #hotbar > * { width: 36px !important; height: 36px !important; }
    #hint { display: none; }
    #debug { font-size: 10px; line-height: 1.25; opacity: .8; }
  }
  @media (max-height: 460px) {
    #stick { width: 108px; height: 108px; }
    .tbtn { width: 62px; height: 62px; font-size: 26px; }
    #bJump { bottom: calc(max(12px, env(safe-area-inset-bottom)) + 72px); }
    #bFly  { bottom: calc(max(12px, env(safe-area-inset-bottom)) + 144px); }
    #bDig  { right: calc(max(12px, env(safe-area-inset-right)) + 72px); }
  }`;
  document.head.appendChild(css);

  const ui = document.createElement('div');
  ui.id = 'touchui';
  ui.innerHTML = `
    <div id="stick"><div id="knob"></div></div>
    <div class="tbtn" id="bJump">⤒</div>
    <div class="tbtn" id="bFly">✈</div>
    <div class="tbtn" id="bDig">⛏</div>
    <div class="tbtn" id="bPlace">▣</div>`;
  document.body.appendChild(ui);

  const stick = ui.querySelector('#stick');
  const knob = ui.querySelector('#knob');

  const setStick = (dx, dy, radius) => {
    const m = Math.hypot(dx, dy) || 1;
    const k = Math.min(1, m / radius);
    const nx = (dx / m) * k, ny = (dy / m) * k;
    knob.style.transform = `translate(${nx * radius * 0.62}px, ${ny * radius * 0.62}px)`;
    stickVec = { x: nx, y: ny };
  };

  stick.addEventListener('touchstart', (e) => {
    const t = e.changedTouches[0];
    stickTouch = t.identifier;
    const r = stick.getBoundingClientRect();
    setStick(t.clientX - (r.left + r.width / 2), t.clientY - (r.top + r.height / 2), r.width / 2);
    e.preventDefault();
  }, { passive: false });
  stick.addEventListener('touchmove', (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== stickTouch) continue;
      const r = stick.getBoundingClientRect();
      setStick(t.clientX - (r.left + r.width / 2), t.clientY - (r.top + r.height / 2), r.width / 2);
    }
    e.preventDefault();
  }, { passive: false });
  const endStick = (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== stickTouch) continue;
      stickTouch = null;
      stickVec = { x: 0, y: 0 };
      knob.style.transform = 'translate(0,0)';
    }
  };
  stick.addEventListener('touchend', endStick);
  stick.addEventListener('touchcancel', endStick);

  const hold = (id, on, off) => {
    const el = ui.querySelector(id);
    el.addEventListener('touchstart', (e) => { on(el); e.preventDefault(); }, { passive: false });
    const up = (e) => { off(el); e.preventDefault(); };
    el.addEventListener('touchend', up, { passive: false });
    el.addEventListener('touchcancel', up, { passive: false });
  };
  hold('#bJump', (el) => { state.keys |= 16; el.classList.add('on'); },
    (el) => { state.keys &= ~16; el.classList.remove('on'); });
  hold('#bDig', (el) => { touchMine = true; el.classList.add('on'); },
    (el) => { touchMine = false; el.classList.remove('on'); });
  hold('#bPlace', (el) => { touchPlace = 1; el.classList.add('on'); },
    (el) => { el.classList.remove('on'); });
  ui.querySelector('#bFly').addEventListener('touchstart', (e) => {
    flyPending = true;
    ui.querySelector('#bFly').classList.toggle('on', !state.flying);
    e.preventDefault();
  }, { passive: false });
}

// Look with the right thumb; a quick tap digs the block under the crosshair.
if (TOUCH) {
  canvas.addEventListener('touchstart', (e) => {
    for (const t of e.changedTouches) {
      if (lookTouch === null) {
        lookTouch = t.identifier;
        touchLast = { x: t.clientX, y: t.clientY, t: performance.now(), moved: 0 };
      }
    }
  }, { passive: true });
  canvas.addEventListener('touchmove', (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== lookTouch || !touchLast) continue;
      const dx = t.clientX - touchLast.x, dy = t.clientY - touchLast.y;
      mouseDx += dx * 1.7;
      mouseDy += dy * 1.7;
      touchLast.moved += Math.abs(dx) + Math.abs(dy);
      touchLast.x = t.clientX;
      touchLast.y = t.clientY;
    }
  }, { passive: true });
  canvas.addEventListener('touchend', (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== lookTouch) continue;
      if (touchLast && touchLast.moved < 14 && performance.now() - touchLast.t < 260) {
        state.mine = true;
        setTimeout(() => { state.mine = false; }, 220);
      }
      lookTouch = null;
      touchLast = null;
    }
  }, { passive: true });
}

// ── resize + adaptive quality ────────────────────────────────────────────────
function resize() {
  const w = Math.max(1, Math.floor(window.innerWidth * state.pixelRatio));
  const h = Math.max(1, Math.floor(window.innerHeight * state.pixelRatio));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}
window.addEventListener('resize', resize);
window.addEventListener('orientationchange', () => setTimeout(resize, 120));

function tuneQuality(frameMs) {
  if (!state.auto || !api) return;
  if (frameMs > 20) { state.slow++; state.fast = 0; }
  else if (frameMs < 8) { state.fast++; state.slow = 0; }
  else { state.slow = Math.max(0, state.slow - 1); state.fast = 0; }

  if (state.slow > 40) {
    state.slow = 0;
    if (state.pixelRatio > 0.75) {
      state.pixelRatio = Math.max(0.75, state.pixelRatio - 0.25);
      resize();
      toast('render scale ' + Math.round(state.pixelRatio * 100) + '%');
    } else if (state.dist > 5) {
      state.dist -= 1;
      api.blood_view_dist(state.handle, state.dist);
      toast('view distance ' + state.dist);
    } else {
      api.blood_budget(state.handle, 1, 1);
    }
  } else if (state.fast > 150) {
    state.fast = 0;
    const cap = Number(params.get('dist') || 12);
    if (state.dist < cap) {
      state.dist += 1;
      api.blood_view_dist(state.handle, state.dist);
    }
  }
}

// ── main loop ────────────────────────────────────────────────────────────────
let lastT = 0, fpsAcc = 0, fpsN = 0;

function frame(t) {
  if (!state.ready) return;
  const dt = Math.min(0.05, (t - lastT) / 1000 || 1 / 60);
  lastT = t;
  state.time += dt;

  let keys = state.keys;
  if (flyPending) { keys |= 128; flyPending = false; }
  if (TOUCH) {
    if (stickVec.y < -0.28) keys |= 1;
    if (stickVec.y > 0.28) keys |= 2;
    if (stickVec.x < -0.28) keys |= 4;
    if (stickVec.x > 0.28) keys |= 8;
    if (Math.hypot(stickVec.x, stickVec.y) > 0.93) keys |= 64;
    state.mine = touchMine || state.mine;
    if (touchPlace) { state.action = 1; touchPlace = 0; }
  }
  const action = state.action;
  state.action = 0;

  const t0 = now();
  api.blood_tick(state.handle, dt, keys, mouseDx, mouseDy, state.mine ? 1 : 0, action, state.slot);
  mouseDx = 0;
  mouseDy = 0;
  api.blood_render(state.handle);
  drawOverlays();
  sweepChunkCache();
  const t1 = now();

  state.frameMs = state.frameMs * 0.9 + (t1 - t0) * 0.1;
  state.frames++;
  fpsAcc += dt;
  fpsN++;
  if (fpsAcc > 0.35) {
    state.fps = fpsN / fpsAcc;
    fpsAcc = 0;
    fpsN = 0;
    state.biomeName = biomeName(state.stats[7]);
    state.targetName = state.stats[9] > 0.5 ? blockName(state.stats[8]) : '';
    updateHud();
    tuneQuality(state.frameMs);
  }
  requestAnimationFrame(frame);
}

// ── boot ─────────────────────────────────────────────────────────────────────
async function boot() {
  const msg = $('loadmsg');
  const bar = $('barfill');
  const setProgress = (p, text) => {
    if (bar) bar.style.width = Math.round(p * 100) + '%';
    if (text && msg) msg.textContent = text;
  };
  setProgress(0.08, 'fetching module…');
  const res = await fetch('game.wasm');
  const bytes = await res.arrayBuffer();
  setProgress(0.3, 'instantiating wasm…');
  const { instance } = await WebAssembly.instantiate(bytes, imports);
  api = instance.exports;
  memory = api.memory;
  if (api.__wasm_call_ctors) api.__wasm_call_ctors();
  setProgress(0.42, 'allocating world…');

  const seedParam = Number(params.get('seed') || 0);
  const seed = seedParam || ((Math.random() * 2 ** 31) | 0);
  state.handle = api.blood_init(seed);
  if (state.handle === 0n || state.handle === 0) throw new Error('could not allocate game state');

  const startRadius = Math.max(1, Math.min(3, Number(params.get('startradius') || 2)));
  await new Promise((r) => requestAnimationFrame(() => r()));
  setProgress(0.55, 'generating terrain…');
  await new Promise((r) => requestAnimationFrame(() => r()));
  const made = api.blood_start(state.handle, startRadius);
  setProgress(0.88, 'uploading textures…');
  api.blood_view_dist(state.handle, state.dist);
  if (params.get('load') === '1') api.blood_load(state.handle);
  if (params.get('time')) api.blood_set_time(state.handle, Number(params.get('time')));
  if (params.get('x')) {
    api.blood_teleport(state.handle, Number(params.get('x')), Number(params.get('y') || 90), Number(params.get('z') || 8));
  }
  if (params.get('yaw') || params.get('pitch')) {
    api.blood_look(state.handle, Number(params.get('yaw') || 0), Number(params.get('pitch') || 0));
  }

  buildHotbar();
  refreshHotbar();
  paintHotbarIcons();
  setProgress(1, 'ready');
  $('loading').classList.add('hidden');
  $('hud').classList.remove('hidden');
  if (!params.get('nopause')) $('pause').classList.remove('hidden');
  if (params.get('play') === '1') {
    $('pause').classList.add('hidden');
    state.started = true;
  }
  state.ready = true;
  window.BC.ready = true;
  window.BC.seed = seed;
  window.BC.chunks = made;
  resize();
  lastT = now();
  requestAnimationFrame(frame);
}

// ── automation / test API ────────────────────────────────────────────────────
if (TOUCH) {
  buildTouchUi();
  const hint = document.getElementById('hint');
  if (hint) {
    hint.textContent = 'Ziehen = umsehen · Stick = laufen · ⛏ halten = abbauen · ▣ = setzen · ✈ = fliegen';
  }
  // Phones get fewer pixels and a shorter view first; the adaptive quality
  // controller raises both again if the device can afford it.
  state.pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
  resize();
  const waitHandle = setInterval(() => {
    if (!state.handle) return;
    clearInterval(waitHandle);
    state.dist = 3;
    api.blood_view_dist(state.handle, 3);
  }, 120);
}

window.BC = {
  ready: false,
  seed: 0,
  chunks: 0,
  get stats() { return Array.from(state.stats); },
  get fps() { return state.fps; },
  get frameMs() { return state.frameMs; },
  get drawCalls() { return state.drawCalls; },
  get tris() { return state.tris; },
  get dist() { return state.dist; },
  get pixelRatio() { return state.pixelRatio; },
  get chunkCache() { return chunks.size; },
  get target() {
    const s = state.stats;
    return s[9] > 0.5 ? [Math.floor(s[16]), Math.floor(s[17]), Math.floor(s[18])] : null;
  },
  teleport(x, y, z) { api.blood_teleport(state.handle, x, y, z); },
  look(yaw, pitch) { api.blood_look(state.handle, yaw, pitch); },
  setTime(d) { api.blood_set_time(state.handle, d); },
  setView(d) { state.dist = d; api.blood_view_dist(state.handle, d); },
  setBudget(g, m) { api.blood_budget(state.handle, g, m); },
  press(keys) { state.keys = keys; },
  mine(on) { state.mine = !!on; },
  place() { state.action = 1; },
  slot(i) { state.slot = i; refreshHotbar(); },
  hideUi(on) {
    const hud = document.getElementById('hud');
    if (hud) hud.style.display = on ? 'none' : '';
    const pause = document.getElementById('pause');
    if (pause) pause.classList.add('hidden');
    const loading = document.getElementById('loading');
    if (loading) loading.classList.add('hidden');
  },
  save() { return api.blood_save(state.handle); },
  load() { return api.blood_load(state.handle); },
  blockName,
  biomeName,
  setPixelRatio(r) { state.pixelRatio = r; resize(); },
  setAuto(on) { state.auto = on; },
  setDebug(on) { debugForced = on; updateHud(); },
  raw() { return api; },
  handle() { return state.handle; },
  // Snapshot of everything the HUD and the automated browser tester look at.
  probe() {
    const s = state.stats;
    const k = state.handle;
    const blockAt = (x, y, z) => (k ? api.blood_block_at(k, x | 0, y | 0, z | 0) : -1);
    const hotbar = [];
    for (let i = 0; i < 9; i++) hotbar.push(k ? api.blood_hotbar(k, i) : 0);
    return {
      ready: state.ready, fps: state.fps, frameMs: state.frameMs,
      chunks: s[0], quads: s[1], x: s[2], y: s[3], z: s[4],
      biome: state.biomeName, day: s[15], mining: s[10],
      target: { has: s[9] > 0.5, x: s[16], y: s[17], z: s[18] },
      hotbar, blockAt, dist: state.dist, autoRatio: state.qs,
    };
  },
};

initSelection();
initCrack();
resize();
boot().catch((e) => {
  console.error(e);
  const m = $('loadmsg');
  if (m) m.textContent = 'failed: ' + e.message;
  window.BC.error = String(e && e.stack || e);
});
