// photon3D の幾何: カメラの行列、曲面の網目、空間曲線の点。
// 画面に描く座標（シーンの座標）は、数学の座標を表示範囲 range で割ったもの。表示する箱は [-1, 1]³ になる。

import type { Evaluator } from '../engine/program';

export interface View3D {
  // z 軸のまわりの回転（ラジアン）と、見下ろす角度（ラジアン）
  yaw: number;
  pitch: number;
  // 箱の半分の大きさ（数学の座標）。x, y, z とも -range〜range を表示する
  range: number;
}

export const DEFAULT_VIEW_3D: View3D = { yaw: -0.9, pitch: 0.45, range: 5 };

// カメラの距離（シーンの座標）と、短い方の辺の視野角。箱（対角の半分 √3）がどの向きでも収まる大きさ
const CAMERA_DIST = 6.4;
const FOV = (34 * Math.PI) / 180;

export type Vec3 = [number, number, number];
export type Mat4 = Float32Array;

export function sanitizeView3D(raw: unknown): View3D {
  const v = (raw ?? {}) as Partial<View3D>;
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
  return {
    yaw: ok(v.yaw) ? v.yaw : DEFAULT_VIEW_3D.yaw,
    pitch: ok(v.pitch) ? clampPitch(v.pitch) : DEFAULT_VIEW_3D.pitch,
    range: ok(v.range) && v.range > 0 ? v.range : DEFAULT_VIEW_3D.range,
  };
}

// 真上・真下を越えて回らないようにする
export const clampPitch = (p: number) => Math.max(-1.55, Math.min(1.55, p));

export function eyeOf(view: View3D): Vec3 {
  const c = Math.cos(view.pitch);
  return [CAMERA_DIST * c * Math.cos(view.yaw), CAMERA_DIST * c * Math.sin(view.yaw), CAMERA_DIST * Math.sin(view.pitch)];
}

// ---- 行列（WebGL と同じ列優先） ----

export function perspective(aspect: number, near = 0.1, far = 50): Mat4 {
  // 縦長の画面では横の視野角を FOV にする
  const f = Math.min(1, aspect) / Math.tan(FOV / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const normalize = (a: Vec3): Vec3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

// 原点を見るカメラ（z が上）
export function lookAt(eye: Vec3): Mat4 {
  const f = normalize(sub([0, 0, 0], eye));
  const s = normalize(cross(f, [0, 0, 1]));
  const u = cross(s, f);
  // prettier-ignore
  return new Float32Array([
    s[0], u[0], -f[0], 0,
    s[1], u[1], -f[1], 0,
    s[2], u[2], -f[2], 0,
    -dot(s, eye), -dot(u, eye), dot(f, eye), 1,
  ]);
}

export function multiply(a: Mat4, b: Mat4): Mat4 {
  const m = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      m[c * 4 + r] = s;
    }
  }
  return m;
}

// 視点と投影をまとめた行列
export function viewProjection(view: View3D, aspect: number): Mat4 {
  return multiply(perspective(aspect), lookAt(eyeOf(view)));
}

// シーンの座標を画面のピクセルへ。カメラの後ろなら null
export function project(m: Mat4, p: Vec3, w: number, h: number): [number, number] | null {
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
  const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  if (cw <= 1e-6) return null;
  return [((x / cw + 1) / 2) * w, ((1 - y / cw) / 2) * h];
}

// ---- 曲面 ----

export interface Mesh {
  // 頂点の位置（シーンの座標）と法線。3 つずつ
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

// z = f(x, y) を n × n の格子で計算して三角形の網目にする。
// 値がない（NaN・無限大）点を含む四角形は描かない。箱からはみ出す部分は描くときに切り取る
export function surfaceMesh(fn: Evaluator, range: number, n: number): Mesh {
  const m = n + 1;
  const z = new Float64Array(m * m);
  const coord = (i: number) => -1 + (2 * i) / n;
  for (let j = 0; j < m; j++) {
    for (let i = 0; i < m; i++) {
      const v = fn(coord(i) * range, coord(j) * range, []) / range;
      z[j * m + i] = Number.isFinite(v) ? v : NaN;
    }
  }
  const positions = new Float32Array(m * m * 3);
  const normals = new Float32Array(m * m * 3);
  const h = 2 / n;
  // 格子の外は値なし
  const at = (i: number, j: number) => (i < 0 || j < 0 || i > n || j > n ? NaN : z[j * m + i]);
  for (let j = 0; j < m; j++) {
    for (let i = 0; i < m; i++) {
      const k = (j * m + i) * 3;
      positions[k] = coord(i);
      positions[k + 1] = coord(j);
      positions[k + 2] = at(i, j);
      // 傾きは隣の点との差（端や値のない隣は片側の差）
      const dx = slope(at(i - 1, j), at(i, j), at(i + 1, j), h);
      const dy = slope(at(i, j - 1), at(i, j), at(i, j + 1), h);
      const nv = normalize([-dx, -dy, 1]);
      normals[k] = nv[0];
      normals[k + 1] = nv[1];
      normals[k + 2] = nv[2];
    }
  }
  const idx: number[] = [];
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * m + i;
      const b = a + 1;
      const c = a + m;
      const d = c + 1;
      if ([a, b, c, d].some((q) => Number.isNaN(z[q]))) continue;
      idx.push(a, b, d, a, d, c);
    }
  }
  return { positions, normals, indices: new Uint32Array(idx) };
}

function slope(prev: number, cur: number, next: number, h: number): number {
  const okP = !Number.isNaN(prev);
  const okN = !Number.isNaN(next);
  if (okP && okN) return (next - prev) / (2 * h);
  if (okN && !Number.isNaN(cur)) return (next - cur) / h;
  if (okP && !Number.isNaN(cur)) return (cur - prev) / h;
  return 0;
}

// ---- 空間曲線と点 ----

// 点の成分（2 次元なら z = 0）をシーンの座標に。値がなければ null
export function pointOf(values: number[], range: number): Vec3 | null {
  const [x, y, z = 0] = values;
  if (![x, y, z].every(Number.isFinite)) return null;
  return [x / range, y / range, z / range];
}

// 媒介変数表示の曲線を n 等分して点を並べる。値のない所で切れた線ごとに返す
export function curvePolylines(fns: Evaluator[], tMin: number, tMax: number, range: number, n: number): Vec3[][] {
  const lines: Vec3[][] = [];
  let cur: Vec3[] = [];
  const args = [0];
  for (let i = 0; i <= n; i++) {
    args[0] = tMin + ((tMax - tMin) * i) / n;
    const p = pointOf(
      fns.map((f) => f(NaN, NaN, args)),
      range,
    );
    if (p) cur.push(p);
    else if (cur.length > 0) {
      lines.push(cur);
      cur = [];
    }
  }
  if (cur.length > 1) lines.push(cur);
  return lines.filter((l) => l.length > 1);
}

// 目盛りの間隔（1, 2, 5 × 10^k で、箱の半分に 2〜5 本くらい）
export function tickStep(range: number): number {
  const raw = range / 3;
  const p = 10 ** Math.floor(Math.log10(raw));
  const r = raw / p;
  return (r < 1.5 ? 1 : r < 3.5 ? 2 : 5) * p;
}
