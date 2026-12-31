// sinor3D の WebGL2 での描画。曲面（陰影と格子つき）、太さのある線、丸い点、箱と軸。
// 図形（Scene）は変わったときだけ GPU に送り、カメラを回すときは行列だけ変えて描き直す。

import { bindExternalSamplers, extractSamplerUniforms, type CachedTexture, type CompiledSamplers } from '../engine/gpu';
import type { Program } from '../engine/program';
import type { SamplerBuffer } from '../engine/samplers';
import type { BlendMode, LineDash, Material3D, PointShape } from '../engine/style';
import { eyeOf, invert4, lookAt, multiply, orthographic, normalize, type CameraOverride, type Mesh, tickStep, type Vec3, viewProjection64, type View3D } from './geometry';

export type RGB = [number, number, number];

const MAT_ID: Record<Material3D, number> = { standard: 0, emissive: 1, matte: 2, metallic: 3 };
const SHAPE_ID: Record<PointShape, number> = { circle: 0, ring: 1, square: 2, cross: 3 };
const DASH_ID: Record<LineDash, number> = { solid: 0, dashed: 1, dotted: 2 };

export interface LineSegmentBatch {
  points: Vec3[];
  colors?: Float32Array;
  widths?: Float32Array;
}

export interface Scene {
  // このシーンの頂点を作ったときの表示範囲（ズームで作り直さない図形を GPU 側で拡大縮小するのに使う）
  range?: number;
  surfaces: { mesh: Mesh; color: RGB; opacity: number; material?: Material3D; blend?: BlendMode; shader?: string | null; zoomInvariant?: boolean }[];
  // 陰関数曲面・不等式立体（GPU レイマーチング用フラグメントシェーダー）
  implicits?: { shader: string; color: RGB; opacity: number; material?: Material3D; blend?: BlendMode }[];
  // 3D ボリューム（霧・発光・密度場の GPU レイマーチング）
  volumes?: { shader: string; color: RGB; opacity: number; blend?: BlendMode }[];
  // 折れ線（シーンの座標。segments があれば複数折れ線を 1 ドローコールで描画）
  lines: {
    points: Vec3[];
    segments?: LineSegmentBatch[];
    color: RGB;
    width: number;
    opacity: number;
    dash?: LineDash;
    blend?: BlendMode;
    colors?: Float32Array;
    widths?: Float32Array;
  }[];
  points: { p: Vec3; color: RGB; size: number; opacity: number; shape?: PointShape; blend?: BlendMode }[];
  // 大量点群（1 回の drawArrays で全点を描画。colors: RGBA 4成分/点, sizes: 直径スケール 1成分/点）
  pointClouds?: {
    positions: Float32Array;
    count: number;
    color: RGB;
    size: number;
    opacity: number;
    shape?: PointShape;
    blend?: BlendMode;
    colors?: Float32Array;
    sizes?: Float32Array;
  }[];
}

export interface Theme {
  background: RGB;
  // 箱と軸の色
  frame: RGB;
}

const MESH_VS = `#version 300 es
in vec3 aPos;
in vec3 aNormal;
uniform mat4 uMVP;
uniform float uScale;
out vec3 vPos;
out vec3 vNormal;
void main() {
  vec3 sp = aPos * uScale;
  vPos = sp;
  vNormal = aNormal;
  gl_Position = uMVP * vec4(sp, 1.0);
}`;

// 表と裏のどちらから見ても明るさが同じになるように、見ている側に法線を向ける（背面カリング OFF 時）。
// 格子は x, y の目盛りの位置に引く（画面上で太さが一定になるように fwidth で割る）
const MESH_FS = `#version 300 es
precision highp float;
in vec3 vPos;
in vec3 vNormal;
uniform vec3 uColor;
uniform float uOpacity;
uniform vec3 uEye;
uniform float uGrid;
uniform float uClip;
uniform vec3 uLightDir;
uniform int uMaterial;
uniform float uCullBack;
uniform float uHasShadowMap;
uniform mat4 uShadowMVP;
uniform sampler2D uShadowMap;
uniform float uPremult;
out vec4 outColor;
float p_sampleShadow(vec3 p, vec3 n, vec3 l) {
  if (uHasShadowMap < 0.5) return 1.0;
  vec4 sp = uShadowMVP * vec4(p, 1.0);
  vec3 ndc = sp.xyz / max(sp.w, 1e-6);
  vec2 uv = ndc.xy * 0.5 + 0.5;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return 1.0;
  float cur = ndc.z * 0.5 + 0.5;
  float bias = max(0.0025, 0.012 * (1.0 - max(dot(n, l), 0.0)));
  vec2 texel = 1.0 / vec2(textureSize(uShadowMap, 0));
  float lit = 0.0;
  for (int x = -1; x <= 1; x++) {
    for (int y = -1; y <= 1; y++) {
      float d = texture(uShadowMap, uv + vec2(float(x), float(y)) * texel * 1.35).r;
      lit += (cur - bias <= d) ? 1.0 : 0.32;
    }
  }
  return lit / 9.0;
}
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  vec3 c = uColor;
  if (uMaterial != 1) {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(uEye - vPos);
    if (uCullBack < 0.5 && dot(n, v) < 0.0) n = -n;
    vec3 l = length(uLightDir) > 0.5 ? normalize(uLightDir) : normalize(v + vec3(0.25, 0.15, 0.5));
    float sh = p_sampleShadow(vPos, n, l);
    float diff = max(dot(n, l), 0.0) * sh;
    if (uMaterial == 2) {
      c = uColor * (0.30 + 0.70 * diff);
    } else if (uMaterial == 3) {
      float spec = pow(max(dot(n, normalize(l + v)), 0.0), 64.0) * 0.65 * sh;
      float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0) * 0.25;
      c = uColor * (0.22 + 0.58 * diff + fres) + mix(vec3(1.0), uColor, 0.65) * spec;
    } else {
      float spec = pow(max(dot(n, normalize(l + v)), 0.0), 48.0) * 0.18 * sh;
      c = uColor * (0.38 + 0.62 * diff) + spec;
    }
  }
  if (uGrid > 0.0) {
    vec2 g = vPos.xy / uGrid;
    vec2 d = abs(fract(g - 0.5) - 0.5) / max(fwidth(g), vec2(1e-6));
    float line = 1.0 - min(min(d.x, d.y), 1.0);
    c = mix(c, c * 0.55, line * 0.55);
  }
  outColor = vec4(uPremult > 0.5 ? c * uOpacity : c, uOpacity);
}`;

const SHADOW_VS = `#version 300 es
in vec3 aPos;
uniform mat4 uShadowMVP;
uniform float uScale;
out vec3 vPos;
void main() {
  vec3 sp = aPos * uScale;
  vPos = sp;
  gl_Position = uShadowMVP * vec4(sp, 1.0);
}`;

const SHADOW_FS = `#version 300 es
precision highp float;
in vec3 vPos;
uniform float uClip;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
}`;

// 線分ごとに長方形（三角形 2 つ）を作り、画面上で太さ uWidth（ピクセル）に広げる。
// 実線のときは端を太さの半分だけ延ばして、折れ線のつなぎ目に隙間ができないようにする
const LINE_VS = `#version 300 es
in vec3 aA;
in vec3 aB;
in vec2 aCorner;
in vec4 aColor;
in float aWidth;
in float aDist;
uniform mat4 uMVP;
uniform vec2 uViewport;
uniform float uDpr;
uniform float uScale;
uniform float uCap;
out vec3 vPos;
out vec4 vColor;
out float vDist;
out float vWidth;
out float vSide;
void main() {
  vec3 pa = aA * uScale;
  vec3 pb = aB * uScale;
  vec4 ca = uMVP * vec4(pa, 1.0);
  vec4 cb = uMVP * vec4(pb, 1.0);
  vec2 half_ = uViewport * 0.5;
  vec2 sa = ca.xy / ca.w * half_;
  vec2 sb = cb.xy / cb.w * half_;
  vec2 dir = sb - sa;
  dir = length(dir) < 1e-6 ? vec2(1.0, 0.0) : normalize(dir);
  vec2 nrm = vec2(-dir.y, dir.x);
  bool atA = aCorner.x < 0.5;
  vec4 c = atA ? ca : cb;
  vPos = atA ? pa : pb;
  vColor = aColor;
  vDist = aDist * uScale;
  vWidth = max(aWidth, 0.5) * uDpr;
  vSide = aCorner.y;
  // 破線・点線・半透明・合成モード時は端を延ばさない（細分割曲線で重複描画・白飛び・濃化を防ぐ）
  vec2 off = (nrm * aCorner.y + dir * (atA ? -uCap : uCap)) * aWidth * uDpr * 0.5;
  c.xy += off / half_ * c.w;
  gl_Position = c;
}`;

const FLAT_FS = `#version 300 es
precision highp float;
precision highp int;
in vec3 vPos;
in vec4 vColor;
in float vDist;
in float vWidth;
in float vSide;
uniform float uClip;
uniform int uDash;
uniform float uDashPxPerUnit;
uniform float uPremult;
out vec4 outColor;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  if (vColor.a <= 0.004) discard;
  if (uDash != 0) {
    float px = vDist * max(uDashPxPerUnit, 1.0);
    if (uDash == 1) {
      // 破線: 太さに比例した均一間隔
      float onLen = max(10.0, vWidth * 3.8);
      float offLen = max(7.0, vWidth * 2.6);
      float m = mod(px, onLen + offLen);
      if (m > onLen) discard;
    } else if (uDash == 2) {
      // 点線: 丸いドット間隔
      float stepLen = max(9.0, vWidth * 2.6);
      float center = mod(px, stepLen) - stepLen * 0.5;
      float r = length(vec2(center / max(vWidth * 0.5, 1.0), vSide));
      if (r > 1.0) discard;
    }
  }
  outColor = vec4(uPremult > 0.5 ? vColor.rgb * vColor.a : vColor.rgb, vColor.a);
}`;

const POINT_VS = `#version 300 es
in vec3 aPos;
in vec4 aColor;
in float aSize;
uniform mat4 uMVP;
uniform float uDpr;
uniform float uScale;
out vec3 vPos;
out vec4 vColor;
void main() {
  vec3 sp = aPos * uScale;
  vPos = sp;
  vColor = aColor;
  gl_Position = uMVP * vec4(sp, 1.0);
  gl_PointSize = aSize * 2.0 * uDpr;
}`;

const POINT_FS = `#version 300 es
precision highp float;
in vec3 vPos;
in vec4 vColor;
uniform float uClip;
uniform int uShape;
uniform float uPremult;
out vec4 outColor;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  vec2 d = gl_PointCoord - 0.5;
  vec2 p = d * 2.0;
  float r = length(p);
  if (uShape == 1) {
    // ring ○
    if (r > 1.0 || r < 0.52) discard;
  } else if (uShape == 2) {
    // square ■
    float m = max(abs(p.x), abs(p.y));
    if (m > 0.88) discard;
  } else if (uShape == 3) {
    // cross ✕
    if (max(abs(p.x), abs(p.y)) > 0.92) discard;
    float d1 = abs(p.x - p.y) * 0.70710678;
    float d2 = abs(p.x + p.y) * 0.70710678;
    if (min(d1, d2) > 0.24) discard;
  } else {
    // circle ●（アウトラインなし）
    if (r > 1.0) discard;
  }
  outColor = vec4(uPremult > 0.5 ? vColor.rgb * vColor.a : vColor.rgb, vColor.a);
}`;

const FULLSCREEN_VS = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID & 2) * 2 - 1);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const BLIT_FS = `#version 300 es
precision highp float;
uniform sampler2D uColorTex;
uniform sampler2D uDepthTex;
uniform mat4 uInvMVP;
uniform vec3 uEye;
uniform float uApplyAO;
uniform float uOpaqueOut;
uniform vec2 uViewport;
out vec4 outColor;
vec3 p_worldPos(vec2 px, float d) {
  vec2 ndc = (px / uViewport) * 2.0 - 1.0;
  vec4 pw = uInvMVP * vec4(ndc, d * 2.0 - 1.0, 1.0);
  return pw.xyz / max(abs(pw.w), 1e-6) * (pw.w < 0.0 ? -1.0 : 1.0);
}
void main() {
  ivec2 ipx = ivec2(gl_FragCoord.xy);
  vec2 fpx = gl_FragCoord.xy;
  vec4 col = texelFetch(uColorTex, ipx, 0);
  float d = texelFetch(uDepthTex, ipx, 0).r;
  if (uApplyAO > 0.5 && d < 0.9999) {
    ivec2 sz = ivec2(uViewport) - 1;
    vec3 p0 = p_worldPos(fpx, d);
    // シルエットの飛びを避けるため、左右・上下で距離が近い側を選んで法線を推定する
    ivec2 qxR = clamp(ipx + ivec2(1, 0), ivec2(0), sz);
    ivec2 qxL = clamp(ipx - ivec2(1, 0), ivec2(0), sz);
    ivec2 qyU = clamp(ipx + ivec2(0, 1), ivec2(0), sz);
    ivec2 qyD = clamp(ipx - ivec2(0, 1), ivec2(0), sz);
    float dR = texelFetch(uDepthTex, qxR, 0).r;
    float dL = texelFetch(uDepthTex, qxL, 0).r;
    float dU = texelFetch(uDepthTex, qyU, 0).r;
    float dD = texelFetch(uDepthTex, qyD, 0).r;
    vec3 txR = dR < 0.9999 ? p_worldPos(vec2(qxR) + 0.5, dR) - p0 : vec3(1e6);
    vec3 txL = dL < 0.9999 ? p0 - p_worldPos(vec2(qxL) + 0.5, dL) : vec3(1e6);
    vec3 tyU = dU < 0.9999 ? p_worldPos(vec2(qyU) + 0.5, dU) - p0 : vec3(1e6);
    vec3 tyD = dD < 0.9999 ? p0 - p_worldPos(vec2(qyD) + 0.5, dD) : vec3(1e6);
    vec3 dx = dot(txR, txR) < dot(txL, txL) ? txR : txL;
    vec3 dy = dot(tyU, tyU) < dot(tyD, tyD) ? tyU : tyD;
    vec3 nRaw = cross(dx, dy);
    float nLen = length(nRaw);
    if (nLen > 1e-8 && nLen < 1e4) {
      vec3 n = nRaw / nLen;
      vec3 v = normalize(uEye - p0);
      if (dot(n, v) < 0.0) n = -n;
      // 画面上の放射 8 方向 × 3 半径で、接平面より法線側に張り出す近傍面を検出する
      const vec2 offs[8] = vec2[8](
        vec2(1.0, 0.0), vec2(-1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, -1.0),
        vec2(0.7071, 0.7071), vec2(-0.7071, 0.7071), vec2(0.7071, -0.7071), vec2(-0.7071, -0.7071)
      );
      float radii[3] = float[3](7.0, 16.0, 30.0);
      float weights[3] = float[3](1.0, 0.78, 0.55);
      float occ = 0.0;
      float wSum = 0.0;
      float maxDist = 0.95;
      float dprScale = clamp(min(uViewport.x, uViewport.y) / 600.0, 0.75, 2.5);
      for (int r = 0; r < 3; r++) {
        float rad = radii[r] * dprScale;
        float w = weights[r];
        for (int i = 0; i < 8; i++) {
          ivec2 q = clamp(ipx + ivec2(round(offs[i] * rad)), ivec2(0), sz);
          float dq = texelFetch(uDepthTex, q, 0).r;
          wSum += w;
          if (dq >= 0.9999) continue;
          vec3 pq = p_worldPos(vec2(q) + 0.5, dq);
          vec3 vq = pq - p0;
          float dist = length(vq);
          if (dist < 0.003 || dist > maxDist) continue;
          float h = dot(vq / dist, n);
          float falloff = smoothstep(maxDist, 0.04, dist);
          // 平面上の点 (h ≈ 0) は汚れず、直交コーナー (h > 0.12) がしっかり暗くなる
          occ += max(h - 0.12, 0.0) * falloff * w;
        }
      }
      float ao = clamp(1.0 - (occ / max(wSum, 1.0)) * 2.6, 0.28, 1.0);
      col.rgb *= ao;
    }
  }
  outColor = vec4(col.rgb, uOpaqueOut > 0.5 ? 1.0 : col.a);
  gl_FragDepth = d;
}`;

interface CachedProg3D {
  prog: WebGLProgram;
  samplers: CompiledSamplers;
}

interface GpuMesh {
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  count: number;
  color: RGB;
  opacity: number;
  material: number;
  blend: BlendMode;
  prog?: WebGLProgram;
  samplers?: CompiledSamplers;
  zoomInvariant?: boolean;
}

interface GpuLine extends GpuMesh {
  width: number;
  dash: number;
  hasColors?: boolean;
  hasWidths?: boolean;
}

function applyBlend(gl: WebGL2RenderingContext, mode: BlendMode) {
  switch (mode) {
    case 'add':
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      break;
    case 'multiply':
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      break;
    case 'screen':
      // スクリーン合成: src + dst - src*dst = src*(1 - dst) + dst（白背景で反転せず白を保つ）
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.ONE_MINUS_DST_COLOR, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      break;
    case 'difference':
      // Alpha を減算すると背景に穴が空いてページ背景が透けるため Alpha は通常合成で保護する
      gl.blendEquationSeparate(gl.FUNC_REVERSE_SUBTRACT, gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      break;
    default:
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      break;
  }
}

export class SpaceRenderer {
  private gl: WebGL2RenderingContext;
  private meshProg: WebGLProgram;
  private shadowProg: WebGLProgram;
  private lineProg: WebGLProgram;
  private pointProg: WebGLProgram;
  private blitProg: WebGLProgram;
  private sceneFbo: WebGLFramebuffer | null = null;
  private sceneColorTex: WebGLTexture | null = null;
  private sceneDepthTex: WebGLTexture | null = null;
  private sceneFboSize = { w: 0, h: 0 };
  private shadowFbo: WebGLFramebuffer | null = null;
  private shadowDepthTex: WebGLTexture | null = null;
  private readonly shadowSize = 1024;
  private meshes: GpuMesh[] = [];
  private sceneRange = 0;
  private implicits: { prog: WebGLProgram; samplers: CompiledSamplers; color: RGB; opacity: number; material: number; blend: BlendMode }[] = [];
  private volumes: { prog: WebGLProgram; samplers: CompiledSamplers; color: RGB; opacity: number; blend: BlendMode }[] = [];
  private implicitCache = new Map<string, CachedProg3D>();
  private meshColorCache = new Map<string, CachedProg3D>();
  private failedShaders = new Set<string>();
  private texCache = new Map<string, CachedTexture>();
  private emptyVao: WebGLVertexArrayObject;
  private lines: GpuLine[] = [];
  private boxFrame: GpuLine[] = [];
  private axesFrame: GpuLine[] = [];
  // 箱と軸を作ったときの色（色が変わったら作り直す）
  private frameColor = '';
  private points: {
    vao: WebGLVertexArrayObject;
    buffers: WebGLBuffer[];
    count: number;
    color: RGB;
    size: number;
    opacity: number;
    shape: number;
    blend: BlendMode;
    hasColors: boolean;
    hasSizes: boolean;
  }[] = [];

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = canvas.getContext('webgl2', { antialias: true, preserveDrawingBuffer: true, premultipliedAlpha: false }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('この環境では WebGL2 が使えないため、3次元の表示ができません');
    this.gl = gl;
    this.meshProg = program(gl, MESH_VS, MESH_FS);
    this.shadowProg = program(gl, SHADOW_VS, SHADOW_FS);
    this.lineProg = program(gl, LINE_VS, FLAT_FS);
    this.pointProg = program(gl, POINT_VS, POINT_FS);
    this.blitProg = program(gl, FULLSCREEN_VS, BLIT_FS);
    this.emptyVao = gl.createVertexArray()!;
  }

  // プログラム内に未コンパイルのカスタムシェーダーが含まれるか（buildScene より前に高速判定）
  hasPendingProgramShaders(prog: Program): boolean {
    for (const p of prog.plots) {
      if (
        (p.kind === 'surface' || p.kind === 'parametric-surface') &&
        p.meshShader &&
        !this.meshColorCache.has(p.meshShader) &&
        !this.failedShaders.has(p.meshShader)
      ) {
        return true;
      }
      if ((p.kind === 'implicit3d' || p.kind === 'volume3d') && !this.implicitCache.has(p.shader) && !this.failedShaders.has(p.shader)) {
        return true;
      }
    }
    return false;
  }

  // 未コンパイルのカスタムシェーダーを 1 つだけコンパイルしてキャッシュする。まだ残りがあれば true を返す
  compileNextPendingShader(scene: Scene): boolean {
    const gl = this.gl;
    for (const s of scene.surfaces) {
      if (s.shader && !this.meshColorCache.has(s.shader) && !this.failedShaders.has(s.shader)) {
        try {
          const p = program(gl, MESH_VS, s.shader);
          this.meshColorCache.set(s.shader, { prog: p, samplers: extractSamplerUniforms(gl, p, s.shader) });
        } catch (e) {
          this.failedShaders.add(s.shader);
          console.warn('3D mesh shader compile failed:', e);
        }
        return this.hasPendingShaders(scene);
      }
    }
    for (const imp of scene.implicits ?? []) {
      if (!this.implicitCache.has(imp.shader) && !this.failedShaders.has(imp.shader)) {
        try {
          const p = program(gl, FULLSCREEN_VS, imp.shader);
          this.implicitCache.set(imp.shader, { prog: p, samplers: extractSamplerUniforms(gl, p, imp.shader) });
        } catch (e) {
          this.failedShaders.add(imp.shader);
          console.warn('3D implicit shader compile failed:', e);
        }
        return this.hasPendingShaders(scene);
      }
    }
    for (const vol of scene.volumes ?? []) {
      if (!this.implicitCache.has(vol.shader) && !this.failedShaders.has(vol.shader)) {
        try {
          const p = program(gl, FULLSCREEN_VS, vol.shader);
          this.implicitCache.set(vol.shader, { prog: p, samplers: extractSamplerUniforms(gl, p, vol.shader) });
        } catch (e) {
          this.failedShaders.add(vol.shader);
          console.warn('3D volume shader compile failed:', e);
        }
        return this.hasPendingShaders(scene);
      }
    }
    return false;
  }

  // 未コンパイルのカスタムシェーダー（陰関数・ボリューム・色数式つき曲面）が含まれるか
  hasPendingShaders(scene: Scene): boolean {
    for (const s of scene.surfaces) {
      if (s.shader && !this.meshColorCache.has(s.shader) && !this.failedShaders.has(s.shader)) return true;
    }
    for (const imp of scene.implicits ?? []) {
      if (!this.implicitCache.has(imp.shader) && !this.failedShaders.has(imp.shader)) return true;
    }
    for (const vol of scene.volumes ?? []) {
      if (!this.implicitCache.has(vol.shader) && !this.failedShaders.has(vol.shader)) return true;
    }
    return false;
  }

  // 図形を GPU に送る（前の図形は消す）
  setScene(scene: Scene) {
    const gl = this.gl;
    this.sceneRange = scene.range ?? 0;
    this.release([...this.meshes, ...this.lines, ...this.points]);
    this.meshes = scene.surfaces
      .filter((s) => s.mesh.indices.length > 0)
      .map((s) => {
        let prog = this.meshProg;
        let samplers: CompiledSamplers | undefined;
        if (s.shader && !this.failedShaders.has(s.shader)) {
          let mp = this.meshColorCache.get(s.shader);
          if (!mp) {
            try {
              const p = program(gl, MESH_VS, s.shader);
              mp = { prog: p, samplers: extractSamplerUniforms(gl, p, s.shader) };
              this.meshColorCache.set(s.shader, mp);
            } catch (e) {
              this.failedShaders.add(s.shader);
              console.warn('3D mesh shader compile failed:', e);
            }
          }
          if (mp) {
            prog = mp.prog;
            samplers = mp.samplers;
          }
        }
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const buffers = [
          attrib(gl, prog, 'aPos', s.mesh.positions, 3),
          attrib(gl, prog, 'aNormal', s.mesh.normals, 3),
        ];
        const ib = gl.createBuffer()!;
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, s.mesh.indices, gl.STATIC_DRAW);
        buffers.push(ib);
        gl.bindVertexArray(null);
        return {
          vao,
          buffers,
          count: s.mesh.indices.length,
          color: s.color,
          opacity: s.opacity,
          material: MAT_ID[s.material ?? 'standard'],
          blend: s.blend ?? 'normal',
          prog,
          samplers,
          zoomInvariant: Boolean(s.zoomInvariant),
        };
      });
    this.implicits = [];
    for (const imp of scene.implicits ?? []) {
      if (this.failedShaders.has(imp.shader)) continue;
      let entry = this.implicitCache.get(imp.shader);
      if (!entry) {
        try {
          const p = program(gl, FULLSCREEN_VS, imp.shader);
          entry = { prog: p, samplers: extractSamplerUniforms(gl, p, imp.shader) };
          this.implicitCache.set(imp.shader, entry);
        } catch (e) {
          this.failedShaders.add(imp.shader);
          console.warn('3D implicit shader compile failed:', e);
          continue;
        }
      }
      this.implicits.push({
        prog: entry.prog,
        samplers: entry.samplers,
        color: imp.color,
        opacity: imp.opacity,
        material: MAT_ID[imp.material ?? 'standard'],
        blend: imp.blend ?? 'normal',
      });
    }
    this.volumes = [];
    for (const vol of scene.volumes ?? []) {
      if (this.failedShaders.has(vol.shader)) continue;
      let entry = this.implicitCache.get(vol.shader);
      if (!entry) {
        try {
          const p = program(gl, FULLSCREEN_VS, vol.shader);
          entry = { prog: p, samplers: extractSamplerUniforms(gl, p, vol.shader) };
          this.implicitCache.set(vol.shader, entry);
        } catch (e) {
          this.failedShaders.add(vol.shader);
          console.warn('3D volume shader compile failed:', e);
          continue;
        }
      }
      this.volumes.push({
        prog: entry.prog,
        samplers: entry.samplers,
        color: vol.color,
        opacity: vol.opacity,
        blend: vol.blend ?? 'normal',
      });
    }
    this.lines = scene.lines
      .map((l) =>
        l.segments && l.segments.length > 0
          ? this.uploadMultiLine(l.segments, l.color, l.width, l.opacity, l.dash ?? 'solid', l.blend ?? 'normal')
          : this.uploadLine(l.points, l.color, l.width, l.opacity, l.colors, l.widths, l.dash ?? 'solid', l.blend ?? 'normal'),
      )
      .filter((l) => l.count > 0);
    this.points = [
      ...scene.points.map((p) => {
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const buffers = [attrib(gl, this.pointProg, 'aPos', new Float32Array(p.p), 3)];
        gl.bindVertexArray(null);
        return {
          vao,
          buffers,
          count: 1,
          color: p.color,
          size: p.size,
          opacity: p.opacity,
          shape: SHAPE_ID[p.shape ?? 'circle'],
          blend: p.blend ?? 'normal',
          hasColors: false,
          hasSizes: false,
        };
      }),
      ...(scene.pointClouds ?? []).map((pc) => {
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const buffers = [attrib(gl, this.pointProg, 'aPos', pc.positions, 3)];
        const hasColors = !!(pc.colors && pc.colors.length === pc.count * 4);
        const hasSizes = !!(pc.sizes && pc.sizes.length === pc.count);
        if (hasColors) buffers.push(attrib(gl, this.pointProg, 'aColor', pc.colors!, 4));
        if (hasSizes) buffers.push(attrib(gl, this.pointProg, 'aSize', pc.sizes!, 1));
        gl.bindVertexArray(null);
        return {
          vao,
          buffers,
          count: pc.count,
          color: pc.color,
          size: pc.size,
          opacity: pc.opacity,
          shape: SHAPE_ID[pc.shape ?? 'circle'],
          blend: pc.blend ?? 'normal',
          hasColors,
          hasSizes,
        };
      }),
    ];
  }

  private ensureSceneFbo(w: number, h: number): boolean {
    const gl = this.gl;
    if (this.sceneFbo && this.sceneFboSize.w === w && this.sceneFboSize.h === h) return true;
    this.releaseSceneFbo();
    const colorTex = gl.createTexture();
    const depthTex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!colorTex || !depthTex || !fbo) {
      if (colorTex) gl.deleteTexture(colorTex);
      if (depthTex) gl.deleteTexture(depthTex);
      if (fbo) gl.deleteFramebuffer(fbo);
      return false;
    }
    gl.bindTexture(gl.TEXTURE_2D, colorTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    gl.bindTexture(gl.TEXTURE_2D, depthTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTex, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (!complete) {
      gl.deleteTexture(colorTex);
      gl.deleteTexture(depthTex);
      gl.deleteFramebuffer(fbo);
      return false;
    }
    this.sceneFbo = fbo;
    this.sceneColorTex = colorTex;
    this.sceneDepthTex = depthTex;
    this.sceneFboSize = { w, h };
    return true;
  }

  private releaseSceneFbo() {
    const gl = this.gl;
    if (this.sceneFbo) gl.deleteFramebuffer(this.sceneFbo);
    if (this.sceneColorTex) gl.deleteTexture(this.sceneColorTex);
    if (this.sceneDepthTex) gl.deleteTexture(this.sceneDepthTex);
    this.sceneFbo = null;
    this.sceneColorTex = null;
    this.sceneDepthTex = null;
    this.sceneFboSize = { w: 0, h: 0 };
  }

  private ensureShadowFbo(): boolean {
    const gl = this.gl;
    if (this.shadowFbo && this.shadowDepthTex) return true;
    const depthTex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!depthTex || !fbo) {
      if (depthTex) gl.deleteTexture(depthTex);
      if (fbo) gl.deleteFramebuffer(fbo);
      return false;
    }
    gl.bindTexture(gl.TEXTURE_2D, depthTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, this.shadowSize, this.shadowSize, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (!complete) {
      gl.deleteTexture(depthTex);
      gl.deleteFramebuffer(fbo);
      return false;
    }
    this.shadowFbo = fbo;
    this.shadowDepthTex = depthTex;
    return true;
  }

  private releaseShadowFbo() {
    const gl = this.gl;
    if (this.shadowFbo) gl.deleteFramebuffer(this.shadowFbo);
    if (this.shadowDepthTex) gl.deleteTexture(this.shadowDepthTex);
    this.shadowFbo = null;
    this.shadowDepthTex = null;
  }

  draw(
    view: View3D,
    theme: Theme,
    transparent = false,
    override?: CameraOverride,
    t = 0,
    textures?: Map<string, SamplerBuffer>,
    stepScale = 1,
  ) {
    const gl = this.gl;
    const { width: w, height: h } = this.canvas;
    const mvp64 = viewProjection64(view, w / h, override);
    const mvp = new Float32Array(mvp64);
    const eye = eyeOf(view, override);
    const effRange = override?.range ?? view.range;
    const invScale = this.sceneRange > 0 && effRange > 0 ? this.sceneRange / effRange : 1;
    const clipFlag = view.clip !== false ? 1 : 0;
    const gridStep = view.showGrid !== false ? tickStep(effRange) / effRange : 0;
    const lightDir: Vec3 = override?.lightDir ?? [0, 0, 0];
    const aoFlag = view.ao !== false ? 1 : 0;
    const shadowFlag = view.shadows === true ? 1 : 0;
    const cullBack = view.cullBack === true;
    const cullFlag = cullBack ? 1 : 0;
    const cw = 'clientWidth' in this.canvas && this.canvas.clientWidth > 0 ? this.canvas.clientWidth : w;
    const dpr = w / Math.max(1, cw);
    if (!transparent && this.frameColor !== theme.frame.join()) this.buildFrame(theme.frame);

    // メッシュ用シャドウマップパス（陽関数・媒介変数曲面のソフトシャドウ）
    let shadowMVP: Float32Array | null = null;
    const wantMeshShadow = shadowFlag > 0.5 && this.meshes.length > 0 && this.ensureShadowFbo();
    if (wantMeshShadow && this.shadowFbo && this.shadowDepthTex) {
      const vDir = normalize(eye);
      const lVec: Vec3 =
        Math.hypot(lightDir[0], lightDir[1], lightDir[2]) > 0.5
          ? normalize(lightDir)
          : normalize([vDir[0] + 0.25, vDir[1] + 0.15, vDir[2] + 0.5]);
      const lEye: Vec3 = [lVec[0] * 4.5, lVec[1] * 4.5, lVec[2] * 4.5];
      shadowMVP = multiply(orthographic(1, 1.85, 0.2, 12.0), lookAt(lEye, [0, 0, 0]));
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
      gl.viewport(0, 0, this.shadowSize, this.shadowSize);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.useProgram(this.shadowProg);
      gl.uniformMatrix4fv(loc(gl, this.shadowProg, 'uShadowMVP'), false, shadowMVP);
      gl.uniform1f(loc(gl, this.shadowProg, 'uClip'), clipFlag);
      for (const m of this.meshes) {
        if (m.opacity < 0.99 || m.material === 1) continue;
        gl.uniform1f(loc(gl, this.shadowProg, 'uScale'), m.zoomInvariant ? invScale : 1);
        gl.bindVertexArray(m.vao);
        gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    const isMeshTrans = (m: GpuMesh) => m.opacity < 1 || m.blend !== 'normal';
    const wantMeshAO = aoFlag > 0.5 && this.meshes.some((m) => !isMeshTrans(m) && m.material !== 1);
    const invMvp =
      this.implicits.length > 0 || this.volumes.length > 0 || wantMeshAO ? invert4(mvp64) : null;
    const useSceneFbo = (this.volumes.length > 0 || wantMeshAO) && this.ensureSceneFbo(w, h);
    if (useSceneFbo) {
      // 前フレームの FBO テクスチャがバインドされたままだとフィードバックループになるため先に解除する
      for (const unit of [gl.TEXTURE0, gl.TEXTURE1, gl.TEXTURE8]) {
        gl.activeTexture(unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, useSceneFbo ? this.sceneFbo : null);
    gl.viewport(0, 0, w, h);
    const bg = override?.bgColor ?? theme.background;
    const bgA: number = bg.length >= 4 ? (bg[3] ?? 1) : 1;
    gl.depthMask(true);
    gl.clearColor(transparent ? 0 : bg[0], transparent ? 0 : bg[1], transparent ? 0 : bg[2], transparent ? 0 : bgA);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.BLEND);
    applyBlend(gl, 'normal');

    const drawImplicits = (isTrans: boolean) => {
      if (!invMvp) return;
      if (isTrans) gl.enable(gl.BLEND);
      else gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(this.emptyVao);
      for (const imp of this.implicits) {
        const impTrans = imp.opacity < 1 || imp.blend !== 'normal';
        if (impTrans !== isTrans) continue;
        if (isTrans) applyBlend(gl, imp.blend);
        gl.useProgram(imp.prog);
        gl.uniformMatrix4fv(loc(gl, imp.prog, 'uMVP'), false, mvp);
        gl.uniformMatrix4fv(loc(gl, imp.prog, 'uInvMVP'), false, invMvp);
        gl.uniform3fv(loc(gl, imp.prog, 'uEye'), eye);
        gl.uniform2f(loc(gl, imp.prog, 'uViewport'), w, h);
        gl.uniform1f(loc(gl, imp.prog, 'uRange'), effRange);
        gl.uniform1f(loc(gl, imp.prog, 'u_t'), t);
        gl.uniform3fv(loc(gl, imp.prog, 'uColor'), imp.color);
        gl.uniform1f(loc(gl, imp.prog, 'uOpacity'), imp.opacity);
        gl.uniform1f(loc(gl, imp.prog, 'uGrid'), gridStep);
        gl.uniform1f(loc(gl, imp.prog, 'uClip'), clipFlag);
        gl.uniform3fv(loc(gl, imp.prog, 'uLightDir'), lightDir);
        gl.uniform1i(loc(gl, imp.prog, 'uMaterial'), imp.material);
        gl.uniform1f(loc(gl, imp.prog, 'uAO'), aoFlag);
        gl.uniform1f(loc(gl, imp.prog, 'uShadows'), shadowFlag);
        gl.uniform1f(loc(gl, imp.prog, 'uStepScale'), stepScale);
        gl.uniform1f(loc(gl, imp.prog, 'uPremult'), isTrans && imp.blend === 'screen' ? 1 : 0);
        if (imp.samplers.ids.length > 0) bindExternalSamplers(gl, this.texCache, imp.samplers, textures);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.enable(gl.BLEND);
      applyBlend(gl, 'normal');
    };

    // 不透明な曲面・陰関数 → （必要なら SSAO 合成） → 箱と軸・線・点 → 半透明な曲面・陰関数・ボリューム
    const drawMeshes = (isTrans: boolean) => {
      if (isTrans) gl.enable(gl.BLEND);
      else gl.disable(gl.BLEND);
      if (cullBack) {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
      } else {
        gl.disable(gl.CULL_FACE);
      }
      if (shadowMVP && this.shadowDepthTex) {
        gl.activeTexture(gl.TEXTURE9);
        gl.bindTexture(gl.TEXTURE_2D, this.shadowDepthTex);
      }
      for (const m of this.meshes) {
        if (isMeshTrans(m) !== isTrans) continue;
        if (isTrans) applyBlend(gl, m.blend);
        const mp = m.prog ?? this.meshProg;
        gl.useProgram(mp);
        gl.uniformMatrix4fv(loc(gl, mp, 'uMVP'), false, mvp);
        gl.uniform1f(loc(gl, mp, 'uScale'), m.zoomInvariant ? invScale : 1);
        gl.uniform3fv(loc(gl, mp, 'uEye'), eye);
        gl.uniform1f(loc(gl, mp, 'uGrid'), gridStep);
        gl.uniform1f(loc(gl, mp, 'uClip'), clipFlag);
        gl.uniform1f(loc(gl, mp, 'uRange'), effRange);
        gl.uniform1f(loc(gl, mp, 'u_t'), t);
        gl.uniform3fv(loc(gl, mp, 'uLightDir'), lightDir);
        gl.uniform3fv(loc(gl, mp, 'uColor'), m.color);
        gl.uniform1f(loc(gl, mp, 'uOpacity'), m.opacity);
        gl.uniform1i(loc(gl, mp, 'uMaterial'), m.material);
        gl.uniform1f(loc(gl, mp, 'uCullBack'), cullFlag);
        gl.uniform1f(loc(gl, mp, 'uHasShadowMap'), shadowMVP ? 1 : 0);
        if (shadowMVP) gl.uniformMatrix4fv(loc(gl, mp, 'uShadowMVP'), false, shadowMVP);
        gl.uniform1i(loc(gl, mp, 'uShadowMap'), 9);
        gl.uniform1f(loc(gl, mp, 'uPremult'), isTrans && m.blend === 'screen' ? 1 : 0);
        if (m.samplers && m.samplers.ids.length > 0) bindExternalSamplers(gl, this.texCache, m.samplers, textures);
        gl.bindVertexArray(m.vao);
        gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0);
      }
      if (shadowMVP && this.shadowDepthTex) {
        gl.activeTexture(gl.TEXTURE9);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      applyBlend(gl, 'normal');
    };

    drawMeshes(false);
    drawImplicits(false);

    if (useSceneFbo && this.sceneColorTex && this.sceneDepthTex) {
      // 不透明パスの色（AO 済み）と深度を既定フレームバッファへ書き戻す（MSAA 既定 FB とも互換）
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.ALWAYS);
      gl.depthMask(true);
      gl.useProgram(this.blitProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneColorTex);
      gl.uniform1i(loc(gl, this.blitProg, 'uColorTex'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneDepthTex);
      gl.uniform1i(loc(gl, this.blitProg, 'uDepthTex'), 1);
      gl.uniform1f(loc(gl, this.blitProg, 'uApplyAO'), wantMeshAO && invMvp ? 1 : 0);
      if (invMvp) gl.uniformMatrix4fv(loc(gl, this.blitProg, 'uInvMVP'), false, invMvp);
      gl.uniform3fv(loc(gl, this.blitProg, 'uEye'), eye);
      gl.uniform1f(loc(gl, this.blitProg, 'uOpaqueOut'), transparent || bgA < 0.999 ? 0 : 1);
      gl.uniform2f(loc(gl, this.blitProg, 'uViewport'), w, h);
      gl.bindVertexArray(this.emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);

      gl.depthFunc(gl.LESS);
      gl.enable(gl.BLEND);
      applyBlend(gl, 'normal');
    }

    gl.useProgram(this.lineProg);
    gl.uniformMatrix4fv(loc(gl, this.lineProg, 'uMVP'), false, mvp);
    gl.uniform2f(loc(gl, this.lineProg, 'uViewport'), w, h);
    gl.uniform1f(loc(gl, this.lineProg, 'uDpr'), dpr);
    const fov = override?.fov ?? view.fov ?? (34 * Math.PI) / 180;
    const eyeDist = Math.hypot(eye[0], eye[1], eye[2]) || 6.4;
    const dashPxPerUnit = view.ortho
      ? (Math.min(w, h) * 0.5) / 1.95
      : (Math.min(w, h) * 0.5) / (Math.tan(Math.max(0.05, fov) * 0.5) * eyeDist);
    gl.uniform1f(loc(gl, this.lineProg, 'uDashPxPerUnit'), dashPxPerUnit);
    const lineColorLoc = gl.getAttribLocation(this.lineProg, 'aColor');
    const lineWidthLoc = gl.getAttribLocation(this.lineProg, 'aWidth');
    const lineGroups: [GpuLine[], number, number][] = [];
    if (!transparent && view.showBox !== false) lineGroups.push([this.boxFrame, 0, 1]);
    if (!transparent && view.showAxes !== false) lineGroups.push([this.axesFrame, 0, 1]);
    lineGroups.push([this.lines, clipFlag, invScale]);
    for (const [list, clip, scale] of lineGroups) {
      gl.uniform1f(loc(gl, this.lineProg, 'uClip'), clip);
      gl.uniform1f(loc(gl, this.lineProg, 'uScale'), scale);
      for (const l of list) {
        const isBlend = l.blend !== 'normal';
        const cap = l.dash === 0 && !isBlend && l.opacity >= 0.999 && !l.hasColors ? 1.0 : 0.0;
        gl.depthMask(!isBlend);
        applyBlend(gl, l.blend);
        gl.uniform1f(loc(gl, this.lineProg, 'uCap'), cap);
        gl.uniform1i(loc(gl, this.lineProg, 'uDash'), l.dash);
        gl.uniform1f(loc(gl, this.lineProg, 'uPremult'), l.blend === 'screen' ? 1 : 0);
        gl.bindVertexArray(l.vao);
        if (!l.hasColors && lineColorLoc >= 0) {
          gl.disableVertexAttribArray(lineColorLoc);
          gl.vertexAttrib4f(lineColorLoc, l.color[0], l.color[1], l.color[2], l.opacity);
        }
        if (!l.hasWidths && lineWidthLoc >= 0) {
          gl.disableVertexAttribArray(lineWidthLoc);
          gl.vertexAttrib1f(lineWidthLoc, l.width);
        }
        gl.drawArrays(gl.TRIANGLES, 0, l.count);
      }
    }
    gl.depthMask(true);
    applyBlend(gl, 'normal');

    gl.useProgram(this.pointProg);
    gl.uniformMatrix4fv(loc(gl, this.pointProg, 'uMVP'), false, mvp);
    gl.uniform1f(loc(gl, this.pointProg, 'uClip'), clipFlag);
    gl.uniform1f(loc(gl, this.pointProg, 'uDpr'), dpr);
    gl.uniform1f(loc(gl, this.pointProg, 'uScale'), invScale);
    const colorLoc = gl.getAttribLocation(this.pointProg, 'aColor');
    const sizeLoc = gl.getAttribLocation(this.pointProg, 'aSize');
    for (const p of this.points) {
      const isBlend = p.blend !== 'normal';
      gl.depthMask(!isBlend);
      applyBlend(gl, p.blend);
      gl.uniform1i(loc(gl, this.pointProg, 'uShape'), p.shape);
      gl.uniform1f(loc(gl, this.pointProg, 'uPremult'), p.blend === 'screen' ? 1 : 0);
      gl.bindVertexArray(p.vao);
      if (!p.hasColors && colorLoc >= 0) {
        gl.disableVertexAttribArray(colorLoc);
        gl.vertexAttrib4f(colorLoc, p.color[0], p.color[1], p.color[2], p.opacity);
      }
      if (!p.hasSizes && sizeLoc >= 0) {
        gl.disableVertexAttribArray(sizeLoc);
        gl.vertexAttrib1f(sizeLoc, p.size);
      }
      gl.drawArrays(gl.POINTS, 0, p.count);
    }
    gl.depthMask(true);
    applyBlend(gl, 'normal');

    if (useSceneFbo && invMvp && this.volumes.length > 0 && this.sceneDepthTex) {
      gl.depthMask(false);
      gl.disable(gl.DEPTH_TEST);
      gl.activeTexture(gl.TEXTURE8);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneDepthTex);
      gl.bindVertexArray(this.emptyVao);
      for (const vol of this.volumes) {
        applyBlend(gl, vol.blend);
        gl.useProgram(vol.prog);
        gl.uniformMatrix4fv(loc(gl, vol.prog, 'uInvMVP'), false, invMvp);
        gl.uniform2f(loc(gl, vol.prog, 'uViewport'), w, h);
        gl.uniform1f(loc(gl, vol.prog, 'uRange'), effRange);
        gl.uniform1f(loc(gl, vol.prog, 'u_t'), t);
        gl.uniform3fv(loc(gl, vol.prog, 'uColor'), vol.color);
        gl.uniform1f(loc(gl, vol.prog, 'uOpacity'), vol.opacity);
        gl.uniform1f(loc(gl, vol.prog, 'uClip'), clipFlag);
        gl.uniform1f(loc(gl, vol.prog, 'uStepScale'), stepScale);
        gl.uniform1f(loc(gl, vol.prog, 'uPremult'), vol.blend === 'screen' ? 1 : 0);
        gl.uniform1i(loc(gl, vol.prog, 'uDepthTex'), 8);
        if (vol.samplers.ids.length > 0) bindExternalSamplers(gl, this.texCache, vol.samplers, textures);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      applyBlend(gl, 'normal');
      gl.activeTexture(gl.TEXTURE8);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.enable(gl.DEPTH_TEST);
    }
    gl.depthMask(false);
    drawMeshes(true);
    drawImplicits(true);
    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  dispose() {
    this.releaseSceneFbo();
    this.releaseShadowFbo();
    this.gl.deleteProgram(this.shadowProg);
    this.gl.deleteProgram(this.blitProg);
    this.release([...this.meshes, ...this.lines, ...this.points, ...this.boxFrame, ...this.axesFrame]);
    for (const p of this.implicitCache.values()) this.gl.deleteProgram(p.prog);
    this.implicitCache.clear();
    for (const p of this.meshColorCache.values()) this.gl.deleteProgram(p.prog);
    this.meshColorCache.clear();
    for (const c of this.texCache.values()) this.gl.deleteTexture(c.tex);
    this.texCache.clear();
    this.gl.deleteVertexArray(this.emptyVao);
    this.meshes = [];
    this.implicits = [];
    this.volumes = [];
    this.lines = [];
    this.points = [];
    this.boxFrame = [];
    this.axesFrame = [];
    this.frameColor = '';
  }

  // 箱の 12 本の辺と、原点を通る 3 本の軸
  private buildFrame(color: RGB) {
    this.release([...this.boxFrame, ...this.axesFrame]);
    const edges: Vec3[][] = [];
    for (const a of [-1, 1]) {
      for (const b of [-1, 1]) {
        edges.push([[-1, a, b], [1, a, b]], [[a, -1, b], [a, 1, b]], [[a, b, -1], [a, b, 1]]);
      }
    }
    const axes: Vec3[][] = [
      [[-1, 0, 0], [1, 0, 0]],
      [[0, -1, 0], [0, 1, 0]],
      [[0, 0, -1], [0, 0, 1]],
    ];
    this.boxFrame = edges.map((e) => this.uploadLine(e, color, 1, 0.35));
    this.axesFrame = axes.map((e) => this.uploadLine(e, color, 1.5, 0.8));
    this.frameColor = color.join();
  }

  private uploadMultiLine(
    segments: LineSegmentBatch[],
    color: RGB,
    width: number,
    opacity: number,
    dash: LineDash = 'solid',
    blend: BlendMode = 'normal',
  ): GpuLine {
    const gl = this.gl;
    const corners = [0, -1, 1, -1, 1, 1, 0, -1, 1, 1, 0, 1];
    let totalSegs = 0;
    let hasColors = false;
    let hasWidths = false;
    for (const seg of segments) {
      if (seg.points.length < 2) continue;
      totalSegs += seg.points.length - 1;
      if (seg.colors && seg.colors.length === seg.points.length * 4) hasColors = true;
      if (seg.widths && seg.widths.length === seg.points.length) hasWidths = true;
    }
    if (totalSegs === 0) {
      return { vao: gl.createVertexArray()!, buffers: [], count: 0, color, width, opacity, material: 0, blend, dash: DASH_ID[dash] };
    }
    const a = new Float32Array(totalSegs * 18);
    const b = new Float32Array(totalSegs * 18);
    const c = new Float32Array(totalSegs * 12);
    const dist = new Float32Array(totalSegs * 6);
    const vc = hasColors ? new Float32Array(totalSegs * 24) : null;
    const vw = hasWidths ? new Float32Array(totalSegs * 6) : null;
    let si = 0;
    for (const seg of segments) {
      const pts = seg.points;
      if (pts.length < 2) continue;
      const segHasC = !!(seg.colors && seg.colors.length === pts.length * 4);
      const segHasW = !!(seg.widths && seg.widths.length === pts.length);
      let acc = 0;
      for (let s = 0; s < pts.length - 1; s++) {
        const p0 = pts[s];
        const p1 = pts[s + 1];
        const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
        const d0 = acc;
        const d1 = acc + len;
        acc = d1;
        for (let v = 0; v < 6; v++) {
          const outV = si * 6 + v;
          a.set(p0, outV * 3);
          b.set(p1, outV * 3);
          const atB = corners[v * 2] >= 0.5;
          dist[outV] = atB ? d1 : d0;
          const pi = atB ? s + 1 : s;
          if (vc) {
            const dst = outV * 4;
            if (segHasC) {
              const src = pi * 4;
              vc[dst] = seg.colors![src];
              vc[dst + 1] = seg.colors![src + 1];
              vc[dst + 2] = seg.colors![src + 2];
              vc[dst + 3] = seg.colors![src + 3];
            } else {
              vc[dst] = color[0];
              vc[dst + 1] = color[1];
              vc[dst + 2] = color[2];
              vc[dst + 3] = opacity;
            }
          }
          if (vw) vw[outV] = segHasW ? seg.widths![pi] : width;
        }
        c.set(corners, si * 12);
        si++;
      }
    }
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buffers = [
      attrib(gl, this.lineProg, 'aA', a, 3),
      attrib(gl, this.lineProg, 'aB', b, 3),
      attrib(gl, this.lineProg, 'aCorner', c, 2),
      attrib(gl, this.lineProg, 'aDist', dist, 1),
    ];
    if (vc) buffers.push(attrib(gl, this.lineProg, 'aColor', vc, 4));
    if (vw) buffers.push(attrib(gl, this.lineProg, 'aWidth', vw, 1));
    gl.bindVertexArray(null);
    return { vao, buffers, count: totalSegs * 6, color, width, opacity, material: 0, blend, dash: DASH_ID[dash], hasColors, hasWidths };
  }

  private uploadLine(
    points: Vec3[],
    color: RGB,
    width: number,
    opacity: number,
    colors?: Float32Array,
    widths?: Float32Array,
    dash: LineDash = 'solid',
    blend: BlendMode = 'normal',
  ): GpuLine {
    return this.uploadMultiLine([{ points, colors, widths }], color, width, opacity, dash, blend);
  }

  private release(items: { vao: WebGLVertexArrayObject; buffers: WebGLBuffer[] }[]) {
    for (const it of items) {
      this.gl.deleteVertexArray(it.vao);
      it.buffers.forEach((b) => this.gl.deleteBuffer(b));
    }
  }
}

function program(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const shader = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, shader(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'program');
  return p;
}

function attrib(gl: WebGL2RenderingContext, p: WebGLProgram, name: string, data: Float32Array, size: number): WebGLBuffer {
  const buf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  const l = gl.getAttribLocation(p, name);
  if (l >= 0) {
    gl.enableVertexAttribArray(l);
    gl.vertexAttribPointer(l, size, gl.FLOAT, false, 0, 0);
  }
  return buf;
}

const loc = (gl: WebGL2RenderingContext, p: WebGLProgram, name: string) => gl.getUniformLocation(p, name);
