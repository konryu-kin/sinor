// photon3D の WebGL2 での描画。曲面（陰影と格子つき）、太さのある線、丸い点、箱と軸。
// 図形（Scene）は変わったときだけ GPU に送り、カメラを回すときは行列だけ変えて描き直す。

import { eyeOf, invert4, type CameraOverride, type Mesh, tickStep, type Vec3, viewProjection, type View3D } from './geometry';

export type RGB = [number, number, number];

export interface Scene {
  surfaces: { mesh: Mesh; color: RGB; opacity: number }[];
  // 陰関数曲面・不等式立体（GPU レイマーチング用フラグメントシェーダー）
  implicits?: { shader: string; color: RGB; opacity: number }[];
  // 折れ線（シーンの座標）
  lines: { points: Vec3[]; color: RGB; width: number; opacity: number }[];
  points: { p: Vec3; color: RGB; size: number; opacity: number }[];
  // 大量点群（1 回の drawArrays で全点を描画）
  pointClouds?: { positions: Float32Array; count: number; color: RGB; size: number; opacity: number }[];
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
out vec3 vPos;
out vec3 vNormal;
void main() {
  vPos = aPos;
  vNormal = aNormal;
  gl_Position = uMVP * vec4(aPos, 1.0);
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
out vec4 outColor;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  vec3 n = normalize(vNormal);
  vec3 v = normalize(uEye - vPos);
  if (dot(n, v) < 0.0) n = -n;
  vec3 l = normalize(v + vec3(0.25, 0.15, 0.5));
  float diff = max(dot(n, l), 0.0);
  float spec = pow(max(dot(n, normalize(l + v)), 0.0), 48.0) * 0.18;
  vec3 c = uColor * (0.38 + 0.62 * diff) + spec;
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
uniform mat4 uMVP;
uniform vec2 uViewport;
uniform float uWidth;
out vec3 vPos;
void main() {
  vec4 ca = uMVP * vec4(aA, 1.0);
  vec4 cb = uMVP * vec4(aB, 1.0);
  vec2 half_ = uViewport * 0.5;
  vec2 sa = ca.xy / ca.w * half_;
  vec2 sb = cb.xy / cb.w * half_;
  vec2 dir = sb - sa;
  dir = length(dir) < 1e-6 ? vec2(1.0, 0.0) : normalize(dir);
  vec2 nrm = vec2(-dir.y, dir.x);
  bool atA = aCorner.x < 0.5;
  vec4 c = atA ? ca : cb;
  vPos = atA ? aA : aB;
  vec2 off = (nrm * aCorner.y + dir * (atA ? -1.0 : 1.0)) * uWidth * 0.5;
  c.xy += off / half_ * c.w;
  gl_Position = c;
}`;

const FLAT_FS = `#version 300 es
precision highp float;
in vec3 vPos;
uniform vec3 uColor;
uniform float uOpacity;
uniform float uClip;
out vec4 outColor;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  outColor = vec4(uColor, uOpacity);
}`;

const POINT_VS = `#version 300 es
in vec3 aPos;
uniform mat4 uMVP;
uniform float uSize;
out vec3 vPos;
void main() {
  vPos = aPos;
  gl_Position = uMVP * vec4(aPos, 1.0);
  gl_PointSize = uSize;
}`;

const POINT_FS = `#version 300 es
precision highp float;
in vec3 vPos;
uniform vec3 uColor;
uniform float uOpacity;
uniform float uClip;
out vec4 outColor;
void main() {
  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d) * 2.0;
  if (r > 1.0) discard;
  // 縁を少し暗くして、重なった点や曲面の上でも見分けやすくする
  outColor = vec4(uColor * (r > 0.72 ? 0.7 : 1.0), uOpacity);
}`;

const FULLSCREEN_VS = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID & 2) * 2 - 1);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

interface GpuMesh {
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  count: number;
  color: RGB;
  opacity: number;
}

interface GpuLine extends GpuMesh {
  width: number;
}

export class SpaceRenderer {
  private gl: WebGL2RenderingContext;
  private meshProg: WebGLProgram;
  private lineProg: WebGLProgram;
  private pointProg: WebGLProgram;
  private meshes: GpuMesh[] = [];
  private implicits: { prog: WebGLProgram; color: RGB; opacity: number }[] = [];
  private implicitCache = new Map<string, WebGLProgram>();
  private emptyVao: WebGLVertexArrayObject;
  private lines: GpuLine[] = [];
  private boxFrame: GpuLine[] = [];
  private axesFrame: GpuLine[] = [];
  // 箱と軸を作ったときの色（色が変わったら作り直す）
  private frameColor = '';
  private points: { vao: WebGLVertexArrayObject; buffers: WebGLBuffer[]; count: number; color: RGB; size: number; opacity: number }[] = [];

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = canvas.getContext('webgl2', { antialias: true, preserveDrawingBuffer: true, premultipliedAlpha: false }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('この環境では WebGL2 が使えないため、3次元の表示ができません');
    this.gl = gl;
    this.meshProg = program(gl, MESH_VS, MESH_FS);
    this.lineProg = program(gl, LINE_VS, FLAT_FS);
    this.pointProg = program(gl, POINT_VS, POINT_FS);
    this.emptyVao = gl.createVertexArray()!;
  }

  // 図形を GPU に送る（前の図形は消す）
  setScene(scene: Scene) {
    const gl = this.gl;
    this.release([...this.meshes, ...this.lines, ...this.points]);
    this.meshes = scene.surfaces
      .filter((s) => s.mesh.indices.length > 0)
      .map((s) => {
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const buffers = [
          attrib(gl, this.meshProg, 'aPos', s.mesh.positions, 3),
          attrib(gl, this.meshProg, 'aNormal', s.mesh.normals, 3),
        ];
        const ib = gl.createBuffer()!;
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, s.mesh.indices, gl.STATIC_DRAW);
        buffers.push(ib);
        gl.bindVertexArray(null);
        return { vao, buffers, count: s.mesh.indices.length, color: s.color, opacity: s.opacity };
      });
    this.implicits = [];
    for (const imp of scene.implicits ?? []) {
      let prog = this.implicitCache.get(imp.shader);
      if (!prog) {
        try {
          prog = program(gl, FULLSCREEN_VS, imp.shader);
          this.implicitCache.set(imp.shader, prog);
        } catch (e) {
          console.warn('3D implicit shader compile failed:', e);
          continue;
        }
      }
      this.implicits.push({ prog, color: imp.color, opacity: imp.opacity });
    }
    this.lines = scene.lines.map((l) => this.uploadLine(l.points, l.color, l.width, l.opacity)).filter((l) => l.count > 0);
    this.points = [
      ...scene.points.map((p) => {
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const buffers = [attrib(gl, this.pointProg, 'aPos', new Float32Array(p.p), 3)];
        gl.bindVertexArray(null);
        return { vao, buffers, count: 1, color: p.color, size: p.size, opacity: p.opacity };
      }),
      ...(scene.pointClouds ?? []).map((pc) => {
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const buffers = [attrib(gl, this.pointProg, 'aPos', pc.positions, 3)];
        gl.bindVertexArray(null);
        return { vao, buffers, count: pc.count, color: pc.color, size: pc.size, opacity: pc.opacity };
      }),
    ];
  }

  draw(view: View3D, theme: Theme, transparent = false, override?: CameraOverride, t = 0) {
    const gl = this.gl;
    const { width: w, height: h } = this.canvas;
    gl.viewport(0, 0, w, h);
    gl.clearColor(transparent ? 0 : theme.background[0], transparent ? 0 : theme.background[1], transparent ? 0 : theme.background[2], transparent ? 0 : 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const mvp = viewProjection(view, w / h, override);
    const invMvp = this.implicits.length > 0 ? invert4(mvp) : null;
    const eye = eyeOf(view, override);
    const effRange = override?.range ?? view.range;
    const clipFlag = view.clip !== false ? 1 : 0;
    const gridStep = view.showGrid !== false ? tickStep(effRange) / effRange : 0;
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
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };

    // 不透明な曲面・陰関数 → 箱と軸・線・点 → 半透明な曲面・陰関数（奥の物が透けて見えるように最後に、深度は書かない）
    gl.useProgram(this.meshProg);
    gl.uniformMatrix4fv(loc(gl, this.meshProg, 'uMVP'), false, mvp);
    gl.uniform3fv(loc(gl, this.meshProg, 'uEye'), eye);
    gl.uniform1f(loc(gl, this.meshProg, 'uGrid'), gridStep);
    gl.uniform1f(loc(gl, this.meshProg, 'uClip'), clipFlag);
    const drawMeshes = (isTrans: boolean) => {
      for (const m of this.meshes) {
        if (m.opacity < 1 !== isTrans) continue;
        gl.uniform3fv(loc(gl, this.meshProg, 'uColor'), m.color);
        gl.uniform1f(loc(gl, this.meshProg, 'uOpacity'), m.opacity);
        gl.bindVertexArray(m.vao);
        gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0);
      }
    };
    drawMeshes(false);
    drawImplicits(false);

    gl.useProgram(this.lineProg);
    gl.uniformMatrix4fv(loc(gl, this.lineProg, 'uMVP'), false, mvp);
    gl.uniform2f(loc(gl, this.lineProg, 'uViewport'), w, h);
    const lineGroups: [GpuLine[], number][] = [];
    if (!transparent && view.showBox !== false) lineGroups.push([this.boxFrame, 0]);
    if (!transparent && view.showAxes !== false) lineGroups.push([this.axesFrame, 0]);
    lineGroups.push([this.lines, clipFlag]);
    for (const [list, clip] of lineGroups) {
      gl.uniform1f(loc(gl, this.lineProg, 'uClip'), clip);
      for (const l of list) {
        gl.uniform3fv(loc(gl, this.lineProg, 'uColor'), l.color);
        gl.uniform1f(loc(gl, this.lineProg, 'uOpacity'), l.opacity);
        gl.uniform1f(loc(gl, this.lineProg, 'uWidth'), l.width * dpr);
        gl.bindVertexArray(l.vao);
        gl.drawArrays(gl.TRIANGLES, 0, l.count);
      }
    }

    gl.useProgram(this.pointProg);
    gl.uniformMatrix4fv(loc(gl, this.pointProg, 'uMVP'), false, mvp);
    gl.uniform1f(loc(gl, this.pointProg, 'uClip'), clipFlag);
    for (const p of this.points) {
      gl.uniform3fv(loc(gl, this.pointProg, 'uColor'), p.color);
      gl.uniform1f(loc(gl, this.pointProg, 'uOpacity'), p.opacity);
      gl.uniform1f(loc(gl, this.pointProg, 'uSize'), p.size * 2 * dpr);
      gl.bindVertexArray(p.vao);
      gl.drawArrays(gl.POINTS, 0, p.count);
    }

    gl.useProgram(this.meshProg);
    gl.depthMask(false);
    drawMeshes(true);
    drawImplicits(true);
    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  dispose() {
    this.release([...this.meshes, ...this.lines, ...this.points, ...this.boxFrame, ...this.axesFrame]);
    for (const p of this.implicitCache.values()) this.gl.deleteProgram(p);
    this.implicitCache.clear();
    this.gl.deleteVertexArray(this.emptyVao);
    this.meshes = [];
    this.implicits = [];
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

  private uploadLine(points: Vec3[], color: RGB, width: number, opacity: number): GpuLine {
    const gl = this.gl;
    const corners = [0, -1, 1, -1, 1, 1, 0, -1, 1, 1, 0, 1];
    const segs = points.length - 1;
    const a = new Float32Array(segs * 18);
    const b = new Float32Array(segs * 18);
    const c = new Float32Array(segs * 12);
    for (let s = 0; s < segs; s++) {
      for (let v = 0; v < 6; v++) {
        a.set(points[s], (s * 6 + v) * 3);
        b.set(points[s + 1], (s * 6 + v) * 3);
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
    gl.bindVertexArray(null);
    return { vao, buffers, count: segs * 6, color, width, opacity };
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
