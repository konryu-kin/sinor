// WebGL2 でシェーダーを動かし、色マッピングや陰関数・不等式を描く。
// 描いた結果は 2D の Canvas に drawImage で貼り付ける。Web Worker の中でも動く（OffscreenCanvas）。

import type { SamplerBuffer } from './samplers';

export interface GpuFrame {
  width: number; // デバイスピクセル
  height: number;
  cx: number;
  cy: number;
  scale: number; // デバイスピクセルあたり
  t: number;
  bg: [number, number, number];
  dpr?: number;
  // 外部サンプラー（別タブ出力・画像・音声・動画）の現在バッファ
  textures?: Map<string, SamplerBuffer>;
}

const VERTEX = `#version 300 es
in vec2 pos;
void main() { gl_Position = vec4(pos, 0.0, 1.0); }
`;

const UNIFORM_NAMES = ['u_center', 'u_scale', 'u_size', 'u_t', 'u_bg', 'u_dpr'] as const;
const MAX_CACHED_PROGRAMS = 64;

interface CompiledProgram {
  prog: WebGLProgram;
  locPos: number;
  uniforms: Record<(typeof UNIFORM_NAMES)[number], WebGLUniformLocation | null>;
  samplers: string[];
  texLocs: { tex: WebGLUniformLocation | null; bounds: WebGLUniformLocation | null; time: WebGLUniformLocation | null }[];
}

export interface SamplerTexLoc {
  tex: WebGLUniformLocation | null;
  bounds: WebGLUniformLocation | null;
  time: WebGLUniformLocation | null;
}

export interface CompiledSamplers {
  ids: string[];
  locs: SamplerTexLoc[];
}

export function extractSamplerUniforms(gl: WebGL2RenderingContext, prog: WebGLProgram, source: string): CompiledSamplers {
  const m = /^\/\/ @samplers (.+)$/m.exec(source);
  const ids = m ? m[1].split(',').filter(Boolean) : [];
  const locs = ids.map((_, i) => ({
    tex: gl.getUniformLocation(prog, `u_tex_${i}`),
    bounds: gl.getUniformLocation(prog, `u_tex_b_${i}`),
    time: gl.getUniformLocation(prog, `u_tex_t_${i}`),
  }));
  return { ids, locs };
}

export function bindExternalSamplers(
  gl: WebGL2RenderingContext,
  cache: Map<string, CachedTexture>,
  samplers: CompiledSamplers,
  textures?: Map<string, SamplerBuffer>,
): void {
  for (let i = 0; i < samplers.ids.length; i++) {
    const id = samplers.ids[i];
    const loc = samplers.locs[i];
    const buf = textures?.get(id);
    const is3d = loc.time !== null || buf?.kind === 'video3d';
    const { tex, target, bounds, timeInfo } = uploadSamplerTexture(gl, cache, id, buf, is3d);
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(target, tex);
    if (loc.tex) gl.uniform1i(loc.tex, i);
    if (loc.bounds) gl.uniform4f(loc.bounds, bounds[0], bounds[1], bounds[2], bounds[3]);
    if (loc.time) gl.uniform2f(loc.time, timeInfo[0], timeInfo[1]);
  }
}

export interface CachedTexture {
  tex: WebGLTexture;
  target: number; // gl.TEXTURE_2D or gl.TEXTURE_2D_ARRAY
  version: number;
}

function uploadSamplerTexture(
  gl: WebGL2RenderingContext,
  texCache: Map<string, CachedTexture>,
  id: string,
  buf: SamplerBuffer | undefined,
  is3d: boolean,
): { tex: WebGLTexture; target: number; bounds: [number, number, number, number]; timeInfo: [number, number] } {
  const target = is3d ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D;
  let cached = texCache.get(id);
  if (cached && cached.target !== target) {
    gl.deleteTexture(cached.tex);
    texCache.delete(id);
    cached = undefined;
  }
  if (!cached) {
    const tex = gl.createTexture()!;
    gl.bindTexture(target, tex);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (is3d) {
      gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    }
    cached = { tex, target, version: -1 };
    texCache.set(id, cached);
  }
  if (!buf) return { tex: cached.tex, target, bounds: [0, 0, 0, 0], timeInfo: [0, 0] };

  gl.bindTexture(target, cached.tex);
  if (buf.kind === 'rgba2d') {
    if (cached.version !== buf.version && buf.width > 0 && buf.height > 0) {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, buf.width, buf.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, buf.data);
      cached.version = buf.version;
    }
    const invW = buf.xMax !== buf.xMin ? 1 / (buf.xMax - buf.xMin) : 0;
    const invH = buf.yMax !== buf.yMin ? 1 / (buf.yMax - buf.yMin) : 0;
    return { tex: cached.tex, target, bounds: [buf.xMin, buf.yMin, invW, invH], timeInfo: [0, 0] };
  }
  if (buf.kind === 'video3d') {
    const n = buf.frames.length;
    if (cached.version !== buf.version && n > 0 && buf.width > 0 && buf.height > 0) {
      const frameBytes = buf.width * buf.height * 4;
      const packed = new Uint8Array(frameBytes * n);
      for (let k = 0; k < n; k++) packed.set(buf.frames[k], k * frameBytes);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA, buf.width, buf.height, n, 0, gl.RGBA, gl.UNSIGNED_BYTE, packed);
      cached.version = buf.version;
    }
    const invW = buf.xMax !== buf.xMin ? 1 / (buf.xMax - buf.xMin) : 0;
    const invH = buf.yMax !== buf.yMin ? 1 / (buf.yMax - buf.yMin) : 0;
    return { tex: cached.tex, target, bounds: [buf.xMin, buf.yMin, invW, invH], timeInfo: [buf.duration, n] };
  }
  if (buf.kind === 'wave1d') {
    if (cached.version !== buf.version && buf.samples.length > 0) {
      const w = Math.min(buf.samples.length, 4096);
      const rgba = new Uint8Array(w * 4);
      for (let i = 0; i < w; i++) {
        const idx = Math.min(buf.samples.length - 1, Math.round((i / Math.max(1, w - 1)) * (buf.samples.length - 1)));
        const v = Math.max(0, Math.min(255, Math.round((buf.samples[idx] * 0.5 + 0.5) * 255)));
        rgba[i * 4] = v;
        rgba[i * 4 + 3] = 255;
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      cached.version = buf.version;
    }
    return { tex: cached.tex, target, bounds: [buf.duration, 0, 0, 0], timeInfo: [0, 0] };
  }
  // spec2d: frames (u) x bins (v) -> width = frames, height = bins（R8 テクスチャで省メモリ化）
  if (cached.version !== buf.version && buf.frames > 0 && buf.bins > 0) {
    const r8 = new Uint8Array(buf.frames * buf.bins);
    for (let fIdx = 0; fIdx < buf.frames; fIdx++) {
      const srcRow = fIdx * buf.bins;
      for (let b = 0; b < buf.bins; b++) {
        r8[b * buf.frames + fIdx] = buf.data[srcRow + b];
      }
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, buf.frames, buf.bins, 0, gl.RED, gl.UNSIGNED_BYTE, r8);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    cached.version = buf.version;
  }
  return { tex: cached.tex, target, bounds: [buf.duration, buf.nyquist, 0, 0], timeInfo: [0, 0] };
}

export class ShaderRenderer {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  private gl: WebGL2RenderingContext | null;
  private cache = new Map<string, CompiledProgram>();
  private texCache = new Map<string, CachedTexture>();

  constructor() {
    this.canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
    this.gl = this.canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false }) as WebGL2RenderingContext | null;
    if (this.gl) {
      const gl = this.gl;
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    }
  }

  get available(): boolean {
    return this.gl !== null;
  }

  // シェーダーを描く。失敗したらエラーメッセージを投げる
  draw(source: string, f: GpuFrame): HTMLCanvasElement | OffscreenCanvas {
    const gl = this.gl;
    if (!gl) throw new Error('このブラウザは WebGL2 に対応していません');
    let entry = this.cache.get(source);
    if (!entry) {
      entry = this.compile(source);
      this.cache.set(source, entry);
      if (this.cache.size > MAX_CACHED_PROGRAMS) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey !== undefined) {
          const old = this.cache.get(oldestKey);
          if (old) gl.deleteProgram(old.prog);
          this.cache.delete(oldestKey);
        }
      }
    }
    if (this.canvas.width !== f.width || this.canvas.height !== f.height) {
      this.canvas.width = f.width;
      this.canvas.height = f.height;
    }
    gl.viewport(0, 0, f.width, f.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(entry.prog);
    if (entry.locPos >= 0) {
      gl.enableVertexAttribArray(entry.locPos);
      gl.vertexAttribPointer(entry.locPos, 2, gl.FLOAT, false, 0, 0);
    }
    const u = entry.uniforms;
    if (u.u_center) gl.uniform2f(u.u_center, f.cx, f.cy);
    if (u.u_scale) gl.uniform1f(u.u_scale, f.scale);
    if (u.u_size) gl.uniform2f(u.u_size, f.width, f.height);
    if (u.u_t) gl.uniform1f(u.u_t, f.t);
    if (u.u_bg) gl.uniform3f(u.u_bg, f.bg[0], f.bg[1], f.bg[2]);
    if (u.u_dpr) gl.uniform1f(u.u_dpr, f.dpr ?? 1);
    for (let i = 0; i < entry.samplers.length; i++) {
      const id = entry.samplers[i];
      const loc = entry.texLocs[i];
      const buf = f.textures?.get(id);
      const is3d = loc.time !== null || buf?.kind === 'video3d';
      const { tex, target, bounds, timeInfo } = uploadSamplerTexture(gl, this.texCache, id, buf, is3d);
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(target, tex);
      if (loc.tex) gl.uniform1i(loc.tex, i);
      if (loc.bounds) gl.uniform4f(loc.bounds, bounds[0], bounds[1], bounds[2], bounds[3]);
      if (loc.time) gl.uniform2f(loc.time, timeInfo[0], timeInfo[1]);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return this.canvas;
  }

  private compile(source: string): CompiledProgram {
    const gl = this.gl!;
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(`シェーダーのコンパイルに失敗しました: ${log}`);
      }
      return s;
    };
    const vs = shader(gl.VERTEX_SHADER, VERTEX);
    const fs = shader(gl.FRAGMENT_SHADER, source);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`シェーダーのリンクに失敗しました: ${log}`);
    }
    const locPos = gl.getAttribLocation(prog, 'pos');
    const uniforms = {} as CompiledProgram['uniforms'];
    for (const name of UNIFORM_NAMES) uniforms[name] = gl.getUniformLocation(prog, name);
    const m = /^\/\/ @samplers (.+)$/m.exec(source);
    const samplers = m ? m[1].split(',').filter(Boolean) : [];
    const texLocs = samplers.map((_, i) => ({
      tex: gl.getUniformLocation(prog, `u_tex_${i}`),
      bounds: gl.getUniformLocation(prog, `u_tex_b_${i}`),
      time: gl.getUniformLocation(prog, `u_tex_t_${i}`),
    }));
    return { prog, locPos, uniforms, samplers, texLocs };
  }
}

// ---- ベクター描画用 GPU レンダラー（大量の点・線分を 1 回のドローコールで並列描画する） ----

const PT_VS = `#version 300 es
in vec2 a_pos;
uniform vec2 u_size;
uniform float u_dpr;
uniform float u_radius;
void main() {
  vec2 p = a_pos * u_dpr;
  vec2 ndc = vec2((p.x / u_size.x) * 2.0 - 1.0, 1.0 - (p.y / u_size.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  gl_PointSize = (u_radius * u_dpr + 1.5) * 2.0;
}
`;

const PT_FS = `#version 300 es
precision highp float;
uniform vec3 u_color;
uniform float u_alpha;
uniform float u_radius;
uniform float u_dpr;
uniform int u_shape;
out vec4 outColor;
void main() {
  float r = u_radius * u_dpr;
  float extent = r + 1.5;
  vec2 p = (gl_PointCoord - 0.5) * 2.0 * extent;
  float cov = 0.0;
  if (u_shape == 0) {
    // circle
    cov = smoothstep(r + 0.75, r - 0.75, length(p));
  } else if (u_shape == 1) {
    // ring
    float hw = max(1.5, u_radius / 2.5) * u_dpr * 0.5;
    cov = smoothstep(hw + 0.75, max(0.0, hw - 0.75), abs(length(p) - r));
  } else if (u_shape == 2) {
    // square
    float d = max(abs(p.x), abs(p.y)) - r;
    cov = smoothstep(0.75, -0.75, d);
  } else {
    // cross
    float hw = max(1.5, u_radius / 2.5) * u_dpr * 0.5;
    float d1 = abs(p.x - p.y) * 0.70710678;
    float d2 = abs(p.x + p.y) * 0.70710678;
    float box = max(abs(p.x), abs(p.y)) - r;
    float d = max(min(d1, d2) - hw, box);
    cov = smoothstep(0.75, -0.75, d);
  }
  float a = cov * u_alpha;
  if (a <= 0.001) discard;
  outColor = vec4(u_color * a, a);
}
`;

// インスタンス描画による画面空間アンチエイリアス線分（丸端キャップ・任意の太さ対応）
const SEG_VS = `#version 300 es
in vec2 a_quad;
in vec2 a_p0;
in vec2 a_p1;
uniform vec2 u_size;
uniform float u_dpr;
uniform float u_halfW;
out vec2 v_local;
out float v_len;
void main() {
  vec2 p0 = a_p0 * u_dpr;
  vec2 p1 = a_p1 * u_dpr;
  vec2 diff = p1 - p0;
  float len = length(diff);
  vec2 dir = len > 1e-4 ? diff / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float pad = u_halfW + 1.0;
  float along = a_quad.x < 0.0 ? -pad : len + pad;
  float across = a_quad.y * pad;
  vec2 pos = p0 + dir * along + nrm * across;
  v_local = vec2(along, across);
  v_len = len;
  vec2 ndc = vec2((pos.x / u_size.x) * 2.0 - 1.0, 1.0 - (pos.y / u_size.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const SEG_FS = `#version 300 es
precision highp float;
in vec2 v_local;
in float v_len;
uniform vec3 u_color;
uniform float u_alpha;
uniform float u_halfW;
out vec4 outColor;
void main() {
  float cx = clamp(v_local.x, 0.0, v_len);
  float d = length(v_local - vec2(cx, 0.0));
  float cov = smoothstep(u_halfW + 0.75, max(0.0, u_halfW - 0.75), d);
  float a = cov * u_alpha;
  if (a <= 0.001) discard;
  outColor = vec4(u_color * a, a);
}
`;

// スタイル変化付きの媒介変数曲線用（隣接セグメントが辺を共有するマイター接合クアッドで継ぎ目・重なりなし描画）
const CSEG_VS = `#version 300 es
in vec2 a_quad;
in vec2 a_p0;
in vec2 a_n0;
in vec4 a_c0;
in float a_w0;
in vec2 a_p1;
in vec2 a_n1;
in vec4 a_c1;
in float a_w1;
uniform vec2 u_size;
uniform float u_dpr;
out float v_d;
out float v_halfW;
out vec4 v_color;
void main() {
  bool isStart = a_quad.x < 0.0;
  vec2 p = (isStart ? a_p0 : a_p1) * u_dpr;
  vec2 n = isStart ? a_n0 : a_n1;
  vec4 c = isStart ? a_c0 : a_c1;
  float hw = isStart ? a_w0 : a_w1;
  float pad = hw + 1.0;
  vec2 pos = p + n * (a_quad.y * pad);
  v_d = a_quad.y * pad;
  v_halfW = hw;
  v_color = c;
  vec2 ndc = vec2((pos.x / u_size.x) * 2.0 - 1.0, 1.0 - (pos.y / u_size.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const CSEG_FS = `#version 300 es
precision highp float;
in float v_d;
in float v_halfW;
in vec4 v_color;
out vec4 outColor;
void main() {
  float cov = smoothstep(v_halfW + 0.75, max(0.0, v_halfW - 0.75), abs(v_d));
  float a = cov * v_color.a;
  if (a <= 0.001) discard;
  outColor = vec4(v_color.rgb * a, a);
}
`;

const TRI_VS = `#version 300 es
in vec2 a_pos;
uniform vec2 u_size;
uniform float u_dpr;
void main() {
  vec2 p = a_pos * u_dpr;
  vec2 ndc = vec2((p.x / u_size.x) * 2.0 - 1.0, 1.0 - (p.y / u_size.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const TRI_FS = `#version 300 es
precision highp float;
uniform vec3 u_color;
out vec4 outColor;
void main() {
  outColor = vec4(u_color, 1.0);
}
`;

export const POINT_SHAPE_ID = { circle: 0, ring: 1, square: 2, cross: 3 } as const;

export class VectorGpuRenderer {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  private gl: WebGL2RenderingContext | null;
  private ptProg: WebGLProgram | null = null;
  private ptVao: WebGLVertexArrayObject | null = null;
  private ptBuf: WebGLBuffer | null = null;
  private segProg: WebGLProgram | null = null;
  private segVao: WebGLVertexArrayObject | null = null;
  private segBuf: WebGLBuffer | null = null;
  private csegProg: WebGLProgram | null = null;
  private csegVao: WebGLVertexArrayObject | null = null;
  private csegBuf: WebGLBuffer | null = null;
  private triProg: WebGLProgram | null = null;
  private triVao: WebGLVertexArrayObject | null = null;
  private triBuf: WebGLBuffer | null = null;
  // 点群頂点シェーダーのキャッシュと、forValues 配列ごとの VBO キャッシュ（毎フレームの再アップロードを防ぐ）
  private cloudProgs = new Map<string, { prog: WebGLProgram; vao: WebGLVertexArrayObject; locP: number }>();
  private cloudBuf: WebGLBuffer | null = null;
  private cloudData: Float32Array | null = null;
  private cloudStride = 0;

  constructor() {
    this.canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
    this.gl = this.canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false }) as WebGL2RenderingContext | null;
    if (this.gl) this.init(this.gl);
  }

  get available(): boolean {
    return this.gl !== null && this.ptProg !== null && this.segProg !== null;
  }

  private buildProg(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
    const mk = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        gl.deleteShader(s);
        return null;
      }
      return s;
    };
    const vs = mk(gl.VERTEX_SHADER, vsSrc);
    const fs = mk(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const p = gl.createProgram()!;
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      gl.deleteProgram(p);
      return null;
    }
    return p;
  }

  private init(gl: WebGL2RenderingContext) {
    this.ptProg = this.buildProg(gl, PT_VS, PT_FS);
    this.segProg = this.buildProg(gl, SEG_VS, SEG_FS);
    this.csegProg = this.buildProg(gl, CSEG_VS, CSEG_FS);
    this.triProg = this.buildProg(gl, TRI_VS, TRI_FS);
    if (!this.ptProg || !this.segProg || !this.triProg) return;

    // 点用 VAO
    this.ptVao = gl.createVertexArray();
    this.ptBuf = gl.createBuffer();
    gl.bindVertexArray(this.ptVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.ptBuf);
    const locPt = gl.getAttribLocation(this.ptProg, 'a_pos');
    gl.enableVertexAttribArray(locPt);
    gl.vertexAttribPointer(locPt, 2, gl.FLOAT, false, 0, 0);

    // 線分インスタンス用 VAO
    this.segVao = gl.createVertexArray();
    const quadBuf = gl.createBuffer();
    this.segBuf = gl.createBuffer();
    gl.bindVertexArray(this.segVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const locQuad = gl.getAttribLocation(this.segProg, 'a_quad');
    gl.enableVertexAttribArray(locQuad);
    gl.vertexAttribPointer(locQuad, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(locQuad, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.segBuf);
    const locP0 = gl.getAttribLocation(this.segProg, 'a_p0');
    const locP1 = gl.getAttribLocation(this.segProg, 'a_p1');
    gl.enableVertexAttribArray(locP0);
    gl.vertexAttribPointer(locP0, 2, gl.FLOAT, false, 16, 0);
    gl.vertexAttribDivisor(locP0, 1);
    gl.enableVertexAttribArray(locP1);
    gl.vertexAttribPointer(locP1, 2, gl.FLOAT, false, 16, 8);
    gl.vertexAttribDivisor(locP1, 1);

    // スタイル変化付き線分インスタンス用 VAO（18 floats = 72 bytes / instance）
    if (this.csegProg) {
      this.csegVao = gl.createVertexArray();
      this.csegBuf = gl.createBuffer();
      gl.bindVertexArray(this.csegVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      const locCQ = gl.getAttribLocation(this.csegProg, 'a_quad');
      gl.enableVertexAttribArray(locCQ);
      gl.vertexAttribPointer(locCQ, 2, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(locCQ, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.csegBuf);
      const bindInst = (name: string, size: number, offset: number) => {
        const loc = gl.getAttribLocation(this.csegProg!, name);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 72, offset);
        gl.vertexAttribDivisor(loc, 1);
      };
      bindInst('a_p0', 2, 0);
      bindInst('a_n0', 2, 8);
      bindInst('a_c0', 4, 16);
      bindInst('a_w0', 1, 32);
      bindInst('a_p1', 2, 36);
      bindInst('a_n1', 2, 44);
      bindInst('a_c1', 4, 52);
      bindInst('a_w1', 1, 68);
    }

    // 三角形メッシュ用 VAO（2 変数媒介変数領域の塗り）
    this.triVao = gl.createVertexArray();
    this.triBuf = gl.createBuffer();
    gl.bindVertexArray(this.triVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.triBuf);
    const locTri = gl.getAttribLocation(this.triProg, 'a_pos');
    gl.enableVertexAttribArray(locTri);
    gl.vertexAttribPointer(locTri, 2, gl.FLOAT, false, 0, 0);

    gl.bindVertexArray(null);
  }

  private prepare(w: number, h: number, additive: boolean): WebGL2RenderingContext {
    const gl = this.gl!;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, additive ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    return gl;
  }

  drawPoints(
    dw: number,
    dh: number,
    dpr: number,
    coords: Float32Array,
    count: number,
    rgb: [number, number, number],
    alpha: number,
    radius: number,
    shape: keyof typeof POINT_SHAPE_ID,
    additive: boolean,
  ): HTMLCanvasElement | OffscreenCanvas {
    const gl = this.prepare(dw, dh, additive);
    const p = this.ptProg!;
    gl.useProgram(p);
    gl.bindVertexArray(this.ptVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.ptBuf);
    gl.bufferData(gl.ARRAY_BUFFER, coords.subarray(0, count * 2), gl.STREAM_DRAW);
    gl.uniform2f(gl.getUniformLocation(p, 'u_size'), dw, dh);
    gl.uniform1f(gl.getUniformLocation(p, 'u_dpr'), dpr);
    gl.uniform1f(gl.getUniformLocation(p, 'u_radius'), radius);
    gl.uniform3f(gl.getUniformLocation(p, 'u_color'), rgb[0], rgb[1], rgb[2]);
    gl.uniform1f(gl.getUniformLocation(p, 'u_alpha'), alpha);
    gl.uniform1i(gl.getUniformLocation(p, 'u_shape'), POINT_SHAPE_ID[shape]);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.bindVertexArray(null);
    return this.canvas;
  }

  drawSegments(
    dw: number,
    dh: number,
    dpr: number,
    segs: Float32Array,
    segCount: number,
    rgb: [number, number, number],
    alpha: number,
    lineWidth: number,
    additive: boolean,
  ): HTMLCanvasElement | OffscreenCanvas {
    const gl = this.prepare(dw, dh, additive);
    const p = this.segProg!;
    gl.useProgram(p);
    gl.bindVertexArray(this.segVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.segBuf);
    gl.bufferData(gl.ARRAY_BUFFER, segs.subarray(0, segCount * 4), gl.STREAM_DRAW);
    gl.uniform2f(gl.getUniformLocation(p, 'u_size'), dw, dh);
    gl.uniform1f(gl.getUniformLocation(p, 'u_dpr'), dpr);
    gl.uniform1f(gl.getUniformLocation(p, 'u_halfW'), Math.max(0.5, lineWidth * dpr * 0.5));
    gl.uniform3f(gl.getUniformLocation(p, 'u_color'), rgb[0], rgb[1], rgb[2]);
    gl.uniform1f(gl.getUniformLocation(p, 'u_alpha'), alpha);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segCount);
    gl.bindVertexArray(null);
    return this.canvas;
  }

  // セグメントごとの色・不透明度・太さを持つ線分群を 1 回のインスタンス描画で描く
  get supportsColoredSegments(): boolean {
    return this.gl !== null && this.csegProg !== null && this.csegVao !== null;
  }

  drawColoredSegments(
    dw: number,
    dh: number,
    dpr: number,
    data: Float32Array,
    segCount: number,
    additive: boolean,
  ): HTMLCanvasElement | OffscreenCanvas {
    const gl = this.prepare(dw, dh, additive);
    const p = this.csegProg!;
    gl.useProgram(p);
    gl.bindVertexArray(this.csegVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.csegBuf);
    gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, segCount * 18), gl.STREAM_DRAW);
    gl.uniform2f(gl.getUniformLocation(p, 'u_size'), dw, dh);
    gl.uniform1f(gl.getUniformLocation(p, 'u_dpr'), dpr);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segCount);
    gl.bindVertexArray(null);
    return this.canvas;
  }

  // 座標計算ごと GPU 頂点シェーダーで並列実行して最大 100 万点を 1 ドローコールで描く
  drawPointCloud(
    vsSrc: string,
    dw: number,
    dh: number,
    dpr: number,
    cx: number,
    cy: number,
    scale: number,
    t: number,
    forValues: Float32Array,
    stride: number,
    count: number,
    rgb: [number, number, number],
    alpha: number,
    radius: number,
    shape: keyof typeof POINT_SHAPE_ID,
    additive: boolean,
  ): HTMLCanvasElement | OffscreenCanvas {
    const gl = this.prepare(dw, dh, additive);
    let entry = this.cloudProgs.get(vsSrc);
    if (!entry) {
      const prog = this.buildProg(gl, vsSrc, PT_FS);
      if (!prog) throw new Error('点群シェーダーのコンパイルに失敗しました');
      const vao = gl.createVertexArray()!;
      const locP = gl.getAttribLocation(prog, 'a_p');
      entry = { prog, vao, locP };
      this.cloudProgs.set(vsSrc, entry);
      if (this.cloudProgs.size > 32) {
        const oldest = this.cloudProgs.keys().next().value;
        if (oldest !== undefined) {
          const old = this.cloudProgs.get(oldest)!;
          gl.deleteProgram(old.prog);
          gl.deleteVertexArray(old.vao);
          this.cloudProgs.delete(oldest);
        }
      }
    }
    this.cloudBuf ??= gl.createBuffer();
    gl.bindVertexArray(entry.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cloudBuf);
    // 同じ Float32Array なら GPU メモリに載ったままなので再アップロードしない
    if (this.cloudData !== forValues || this.cloudStride !== stride) {
      gl.bufferData(gl.ARRAY_BUFFER, forValues, gl.STATIC_DRAW);
      this.cloudData = forValues;
      this.cloudStride = stride;
    }
    if (entry.locP >= 0) {
      gl.enableVertexAttribArray(entry.locP);
      gl.vertexAttribPointer(entry.locP, stride, gl.FLOAT, false, stride * 4, 0);
    }
    const p = entry.prog;
    gl.useProgram(p);
    const u = (name: string) => gl.getUniformLocation(p, name);
    gl.uniform2f(u('u_center'), cx, cy);
    gl.uniform1f(u('u_scale'), scale);
    gl.uniform2f(u('u_size'), dw, dh);
    gl.uniform1f(u('u_t'), t);
    gl.uniform1f(u('u_dpr'), dpr);
    gl.uniform1f(u('u_radius'), radius);
    gl.uniform3f(u('u_color'), rgb[0], rgb[1], rgb[2]);
    gl.uniform1f(u('u_alpha'), alpha);
    gl.uniform1i(u('u_shape'), POINT_SHAPE_ID[shape]);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.bindVertexArray(null);
    return this.canvas;
  }

  // 三角形メッシュを不透明 1.0 で 1 パス描画する（重なりや継ぎ目で濃くならないよう呼び出し側で globalAlpha を掛ける）
  drawTriangles(
    dw: number,
    dh: number,
    dpr: number,
    verts: Float32Array,
    vertexCount: number,
    rgb: [number, number, number],
  ): HTMLCanvasElement | OffscreenCanvas {
    const gl = this.gl!;
    if (this.canvas.width !== dw || this.canvas.height !== dh) {
      this.canvas.width = dw;
      this.canvas.height = dh;
    }
    gl.viewport(0, 0, dw, dh);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.BLEND);
    const p = this.triProg!;
    gl.useProgram(p);
    gl.bindVertexArray(this.triVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.triBuf);
    gl.bufferData(gl.ARRAY_BUFFER, verts.subarray(0, vertexCount * 2), gl.STREAM_DRAW);
    gl.uniform2f(gl.getUniformLocation(p, 'u_size'), dw, dh);
    gl.uniform1f(gl.getUniformLocation(p, 'u_dpr'), dpr);
    gl.uniform3f(gl.getUniformLocation(p, 'u_color'), rgb[0], rgb[1], rgb[2]);
    gl.drawArrays(gl.TRIANGLES, 0, vertexCount);
    gl.bindVertexArray(null);
    return this.canvas;
  }
}
