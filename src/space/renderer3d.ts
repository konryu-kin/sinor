// photon3D の WebGL2 での描画。曲面（陰影と格子つき）、太さのある線、丸い点、箱と軸。
// 図形（Scene）は変わったときだけ GPU に送り、カメラを回すときは行列だけ変えて描き直す。

import { bindExternalSamplers, extractSamplerUniforms, type CachedTexture, type CompiledSamplers } from '../engine/gpu';
import type { Program } from '../engine/program';
import type { SamplerBuffer } from '../engine/samplers';
import type { Material3D } from '../engine/style';
import { eyeOf, invert4, type CameraOverride, type Mesh, tickStep, type Vec3, viewProjection, type View3D } from './geometry';

export type RGB = [number, number, number];

const MAT_ID: Record<Material3D, number> = { standard: 0, emissive: 1, matte: 2, metallic: 3 };

export interface Scene {
  // このシーンの頂点を作ったときの表示範囲（ズームで作り直さない図形を GPU 側で拡大縮小するのに使う）
  range?: number;
  surfaces: { mesh: Mesh; color: RGB; opacity: number; material?: Material3D; shader?: string | null; zoomInvariant?: boolean }[];
  // 陰関数曲面・不等式立体（GPU レイマーチング用フラグメントシェーダー）
  implicits?: { shader: string; color: RGB; opacity: number; material?: Material3D }[];
  // 3D ボリューム（霧・発光・密度場の GPU レイマーチング）
  volumes?: { shader: string; color: RGB; opacity: number }[];
  // 折れ線（シーンの座標。colors: RGBA 4成分/点, widths: px 1成分/点）
  lines: { points: Vec3[]; color: RGB; width: number; opacity: number; colors?: Float32Array; widths?: Float32Array }[];
  points: { p: Vec3; color: RGB; size: number; opacity: number }[];
  // 大量点群（1 回の drawArrays で全点を描画。colors: RGBA 4成分/点, sizes: 直径スケール 1成分/点）
  pointClouds?: {
    positions: Float32Array;
    count: number;
    color: RGB;
    size: number;
    opacity: number;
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

// 表と裏のどちらから見ても明るさが同じになるように、見ている側に法線を向ける。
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
out vec4 outColor;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  vec3 c = uColor;
  if (uMaterial != 1) {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(uEye - vPos);
    if (dot(n, v) < 0.0) n = -n;
    vec3 l = length(uLightDir) > 0.5 ? normalize(uLightDir) : normalize(v + vec3(0.25, 0.15, 0.5));
    float diff = max(dot(n, l), 0.0);
    if (uMaterial == 2) {
      c = uColor * (0.30 + 0.70 * diff);
    } else if (uMaterial == 3) {
      float spec = pow(max(dot(n, normalize(l + v)), 0.0), 64.0) * 0.65;
      float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0) * 0.25;
      c = uColor * (0.22 + 0.58 * diff + fres) + mix(vec3(1.0), uColor, 0.65) * spec;
    } else {
      float spec = pow(max(dot(n, normalize(l + v)), 0.0), 48.0) * 0.18;
      c = uColor * (0.38 + 0.62 * diff) + spec;
    }
  }
  if (uGrid > 0.0) {
    vec2 g = vPos.xy / uGrid;
    vec2 d = abs(fract(g - 0.5) - 0.5) / max(fwidth(g), vec2(1e-6));
    float line = 1.0 - min(min(d.x, d.y), 1.0);
    c = mix(c, c * 0.55, line * 0.55);
  }
  outColor = vec4(c, uOpacity);
}`;

// 線分ごとに長方形（三角形 2 つ）を作り、画面上で太さ uWidth（ピクセル）に広げる。
// 端を太さの半分だけ延ばして、折れ線のつなぎ目に隙間ができないようにする
const LINE_VS = `#version 300 es
in vec3 aA;
in vec3 aB;
in vec2 aCorner;
in vec4 aColor;
in float aWidth;
uniform mat4 uMVP;
uniform vec2 uViewport;
uniform float uDpr;
uniform float uScale;
out vec3 vPos;
out vec4 vColor;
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
  vec2 off = (nrm * aCorner.y + dir * (atA ? -1.0 : 1.0)) * aWidth * uDpr * 0.5;
  c.xy += off / half_ * c.w;
  gl_Position = c;
}`;

const FLAT_FS = `#version 300 es
precision highp float;
in vec3 vPos;
in vec4 vColor;
uniform float uClip;
out vec4 outColor;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  if (vColor.a <= 0.004) discard;
  outColor = vColor;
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
out vec4 outColor;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d) * 2.0;
  if (r > 1.0) discard;
  // 縁を少し暗くして、重なった点や曲面の上でも見分けやすくする
  outColor = vec4(vColor.rgb * (r > 0.72 ? 0.7 : 1.0), vColor.a);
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
out vec4 outColor;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  outColor = texelFetch(uColorTex, px, 0);
  gl_FragDepth = texelFetch(uDepthTex, px, 0).r;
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
  prog?: WebGLProgram;
  samplers?: CompiledSamplers;
  zoomInvariant?: boolean;
}

interface GpuLine extends GpuMesh {
  width: number;
  hasColors?: boolean;
  hasWidths?: boolean;
}

export class SpaceRenderer {
  private gl: WebGL2RenderingContext;
  private meshProg: WebGLProgram;
  private lineProg: WebGLProgram;
  private pointProg: WebGLProgram;
  private blitProg: WebGLProgram;
  private sceneFbo: WebGLFramebuffer | null = null;
  private sceneColorTex: WebGLTexture | null = null;
  private sceneDepthTex: WebGLTexture | null = null;
  private sceneFboSize = { w: 0, h: 0 };
  private meshes: GpuMesh[] = [];
  private sceneRange = 0;
  private implicits: { prog: WebGLProgram; samplers: CompiledSamplers; color: RGB; opacity: number; material: number }[] = [];
  private volumes: { prog: WebGLProgram; samplers: CompiledSamplers; color: RGB; opacity: number }[] = [];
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
    hasColors: boolean;
    hasSizes: boolean;
  }[] = [];

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = canvas.getContext('webgl2', { antialias: true, preserveDrawingBuffer: true, premultipliedAlpha: false }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('この環境では WebGL2 が使えないため、3次元の表示ができません');
    this.gl = gl;
    this.meshProg = program(gl, MESH_VS, MESH_FS);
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
      this.volumes.push({ prog: entry.prog, samplers: entry.samplers, color: vol.color, opacity: vol.opacity });
    }
    this.lines = scene.lines.map((l) => this.uploadLine(l.points, l.color, l.width, l.opacity, l.colors, l.widths)).filter((l) => l.count > 0);
    this.points = [
      ...scene.points.map((p) => {
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const buffers = [attrib(gl, this.pointProg, 'aPos', new Float32Array(p.p), 3)];
        gl.bindVertexArray(null);
        return { vao, buffers, count: 1, color: p.color, size: p.size, opacity: p.opacity, hasColors: false, hasSizes: false };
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
        return { vao, buffers, count: pc.count, color: pc.color, size: pc.size, opacity: pc.opacity, hasColors, hasSizes };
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

  draw(view: View3D, theme: Theme, transparent = false, override?: CameraOverride, t = 0, textures?: Map<string, SamplerBuffer>) {
    const gl = this.gl;
    const { width: w, height: h } = this.canvas;
    const useDepthFbo = this.volumes.length > 0 && this.ensureSceneFbo(w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, useDepthFbo ? this.sceneFbo : null);
    gl.viewport(0, 0, w, h);
    const bg = override?.bgColor ?? theme.background;
    gl.clearColor(transparent ? 0 : bg[0], transparent ? 0 : bg[1], transparent ? 0 : bg[2], transparent ? 0 : 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const mvp = viewProjection(view, w / h, override);
    const invMvp = this.implicits.length > 0 || this.volumes.length > 0 ? invert4(mvp) : null;
    const eye = eyeOf(view, override);
    const effRange = override?.range ?? view.range;
    const invScale = this.sceneRange > 0 && effRange > 0 ? this.sceneRange / effRange : 1;
    const clipFlag = view.clip !== false ? 1 : 0;
    const gridStep = view.showGrid !== false ? tickStep(effRange) / effRange : 0;
    const lightDir: Vec3 = override?.lightDir ?? [0, 0, 0];
    const aoFlag = view.ao !== false ? 1 : 0;
    const shadowFlag = view.shadows === true ? 1 : 0;
    const cw = 'clientWidth' in this.canvas && this.canvas.clientWidth > 0 ? this.canvas.clientWidth : w;
    const dpr = w / Math.max(1, cw);
    if (!transparent && this.frameColor !== theme.frame.join()) this.buildFrame(theme.frame);

    const drawImplicits = (isTrans: boolean) => {
      if (!invMvp) return;
      gl.bindVertexArray(this.emptyVao);
      for (const imp of this.implicits) {
        if (imp.opacity < 1 !== isTrans) continue;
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
        if (imp.samplers.ids.length > 0) bindExternalSamplers(gl, this.texCache, imp.samplers, textures);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };

    // 不透明な曲面・陰関数 → 箱と軸・線・点 → 半透明な曲面・陰関数・ボリューム（奥の物が透けて見えるように最後に、深度は書かない）
    const drawMeshes = (isTrans: boolean) => {
      for (const m of this.meshes) {
        if (m.opacity < 1 !== isTrans) continue;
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
        if (m.samplers && m.samplers.ids.length > 0) bindExternalSamplers(gl, this.texCache, m.samplers, textures);
        gl.bindVertexArray(m.vao);
        gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0);
      }
    };
    drawMeshes(false);
    drawImplicits(false);

    gl.useProgram(this.lineProg);
    gl.uniformMatrix4fv(loc(gl, this.lineProg, 'uMVP'), false, mvp);
    gl.uniform2f(loc(gl, this.lineProg, 'uViewport'), w, h);
    gl.uniform1f(loc(gl, this.lineProg, 'uDpr'), dpr);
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

    gl.useProgram(this.pointProg);
    gl.uniformMatrix4fv(loc(gl, this.pointProg, 'uMVP'), false, mvp);
    gl.uniform1f(loc(gl, this.pointProg, 'uClip'), clipFlag);
    gl.uniform1f(loc(gl, this.pointProg, 'uDpr'), dpr);
    gl.uniform1f(loc(gl, this.pointProg, 'uScale'), invScale);
    const colorLoc = gl.getAttribLocation(this.pointProg, 'aColor');
    const sizeLoc = gl.getAttribLocation(this.pointProg, 'aSize');
    for (const p of this.points) {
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

    if (useDepthFbo && invMvp && this.volumes.length > 0 && this.sceneColorTex && this.sceneDepthTex) {
      // 不透明パスの色・深度を既定フレームバッファへコピーし、ボリュームは深度テクスチャで手前の物体に遮蔽させる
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
      gl.bindVertexArray(this.emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.depthFunc(gl.LESS);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

      gl.depthMask(false);
      gl.disable(gl.DEPTH_TEST);
      gl.activeTexture(gl.TEXTURE8);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneDepthTex);
      gl.bindVertexArray(this.emptyVao);
      for (const vol of this.volumes) {
        gl.useProgram(vol.prog);
        gl.uniformMatrix4fv(loc(gl, vol.prog, 'uInvMVP'), false, invMvp);
        gl.uniform2f(loc(gl, vol.prog, 'uViewport'), w, h);
        gl.uniform1f(loc(gl, vol.prog, 'uRange'), effRange);
        gl.uniform1f(loc(gl, vol.prog, 'u_t'), t);
        gl.uniform3fv(loc(gl, vol.prog, 'uColor'), vol.color);
        gl.uniform1f(loc(gl, vol.prog, 'uOpacity'), vol.opacity);
        gl.uniform1f(loc(gl, vol.prog, 'uClip'), clipFlag);
        gl.uniform1i(loc(gl, vol.prog, 'uDepthTex'), 8);
        if (vol.samplers.ids.length > 0) bindExternalSamplers(gl, this.texCache, vol.samplers, textures);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.activeTexture(gl.TEXTURE8);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.enable(gl.DEPTH_TEST);
      drawMeshes(true);
      drawImplicits(true);
    } else {
      gl.depthMask(false);
      drawMeshes(true);
      drawImplicits(true);
    }
    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  dispose() {
    this.releaseSceneFbo();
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

  private uploadLine(
    points: Vec3[],
    color: RGB,
    width: number,
    opacity: number,
    colors?: Float32Array,
    widths?: Float32Array,
  ): GpuLine {
    const gl = this.gl;
    const corners = [0, -1, 1, -1, 1, 1, 0, -1, 1, 1, 0, 1];
    const segs = points.length - 1;
    const a = new Float32Array(segs * 18);
    const b = new Float32Array(segs * 18);
    const c = new Float32Array(segs * 12);
    const hasColors = !!(colors && colors.length === points.length * 4);
    const hasWidths = !!(widths && widths.length === points.length);
    const vc = hasColors ? new Float32Array(segs * 24) : null;
    const vw = hasWidths ? new Float32Array(segs * 6) : null;
    for (let s = 0; s < segs; s++) {
      for (let v = 0; v < 6; v++) {
        a.set(points[s], (s * 6 + v) * 3);
        b.set(points[s + 1], (s * 6 + v) * 3);
        const atB = corners[v * 2] >= 0.5;
        const pi = atB ? s + 1 : s;
        if (vc) {
          const dst = (s * 6 + v) * 4;
          const src = pi * 4;
          vc[dst] = colors![src];
          vc[dst + 1] = colors![src + 1];
          vc[dst + 2] = colors![src + 2];
          vc[dst + 3] = colors![src + 3];
        }
        if (vw) vw[s * 6 + v] = widths![pi];
      }
      c.set(corners, s * 12);
    }
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buffers = [
      attrib(gl, this.lineProg, 'aA', a, 3),
      attrib(gl, this.lineProg, 'aB', b, 3),
      attrib(gl, this.lineProg, 'aCorner', c, 2),
    ];
    if (vc) buffers.push(attrib(gl, this.lineProg, 'aColor', vc, 4));
    if (vw) buffers.push(attrib(gl, this.lineProg, 'aWidth', vw, 1));
    gl.bindVertexArray(null);
    return { vao, buffers, count: segs * 6, color, width, opacity, material: 0, hasColors, hasWidths };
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
  gl.enableVertexAttribArray(l);
  gl.vertexAttribPointer(l, size, gl.FLOAT, false, 0, 0);
  return buf;
}

const loc = (gl: WebGL2RenderingContext, p: WebGLProgram, name: string) => gl.getUniformLocation(p, name);
