// sinor3D の幾何: カメラの行列、陽関数・媒介変数曲面、空間曲線の点。
// 画面に描く座標（シーンの座標）は、数学の座標を表示範囲 range で割ったもの。表示する箱は [-1, 1]³ になる。

import type { Evaluator } from '../engine/program';

export interface View3D {
  // z 軸のまわりの回転（ラジアン）と、見下ろす角度（ラジアン）
  yaw: number;
  pitch: number;
  // 箱の半分の大きさ（数学の座標）。x, y, z とも -range〜range を基準にする
  range: number;
  // 注視点（パン中心、数学座標。省略時は原点 [0, 0, 0]）
  target?: Vec3;
  // 手動ズーム時の画角（ラジアン。省略時は DEFAULT_FOV）
  fov?: number;
  // 平行投影（true）か透視投影（false / 省略時）か
  ortho?: boolean;
  // 定義域の箱 [-range, range]^3 で切り取るか（既定 true）
  clip?: boolean;
  // 箱の枠・軸・曲面格子の表示（既定すべて true）
  showBox?: boolean;
  showAxes?: boolean;
  showGrid?: boolean;
  // 陰関数・立体の環境遮蔽 (AO) とソフトシャドウ
  ao?: boolean;
  shadows?: boolean;
  // 陽関数・媒介変数曲面の背面カリング（既定 false = 両面描画）
  cullBack?: boolean;
  // 陰関数・ボリュームのレイマーチングステップ倍率（既定 1）
  rayQuality?: number;
  // 陽関数曲面の格子分割数（既定 120）
  surfaceRes?: number;
  // ドラッグ・ズーム中に品質を一時的に落とすか（既定 true）
  adaptiveQuality?: boolean;
  // 3D グラフの背景色モード（auto は OS テーマに従う）
  bgMode?: 'auto' | 'light' | 'dark';
}

// export 欄で数式から上書きされるカメラ・環境パラメータ（数学座標・ラジアン・RGB 0..1）
export interface CameraOverride {
  eye?: Vec3;
  target?: Vec3;
  fov?: number;
  range?: number;
  lightDir?: Vec3;
  bgColor?: [number, number, number] | [number, number, number, number];
}

export const DEFAULT_VIEW_3D: View3D = {
  yaw: -0.9,
  pitch: 0.45,
  range: 5,
  target: [0, 0, 0],
  ortho: false,
  clip: true,
  showBox: true,
  showAxes: true,
  showGrid: true,
  ao: true,
  shadows: false,
  cullBack: false,
  rayQuality: 1,
  surfaceRes: 120,
  adaptiveQuality: true,
};

// 表示・陰影・品質・背景色・投影・画角の設定は保ったまま、向き・表示範囲・注視点だけ初期値に戻す
export function resetView3DPose(v: View3D): View3D {
  return {
    ...v,
    yaw: DEFAULT_VIEW_3D.yaw,
    pitch: DEFAULT_VIEW_3D.pitch,
    range: DEFAULT_VIEW_3D.range,
    target: [0, 0, 0],
  };
}

// カメラの距離（シーンの座標）と、短い方の辺の視野角。箱（対角の半分 √3）がどの向きでも収まる大きさ
const CAMERA_DIST = 6.4;
export const DEFAULT_FOV = (34 * Math.PI) / 180;
export const MIN_FOV = 0.08;
export const MAX_FOV = 2.5;

export type Vec3 = [number, number, number];
export type Mat4 = Float32Array;

export function sanitizeView3D(raw: unknown): View3D {
  const v = (raw ?? {}) as Partial<View3D>;
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
  const tgt =
    Array.isArray(v.target) && v.target.length === 3 && v.target.every(ok)
      ? ([v.target[0], v.target[1], v.target[2]] as Vec3)
      : ([0, 0, 0] as Vec3);
  const fov = ok(v.fov) && v.fov > 0.05 && v.fov < Math.PI - 0.05 ? v.fov : undefined;
  return {
    yaw: ok(v.yaw) ? v.yaw : DEFAULT_VIEW_3D.yaw,
    pitch: ok(v.pitch) ? clampPitch(v.pitch) : DEFAULT_VIEW_3D.pitch,
    range: ok(v.range) && v.range > 0 ? v.range : DEFAULT_VIEW_3D.range,
    target: tgt,
    ...(fov !== undefined ? { fov } : {}),
    ortho: Boolean(v.ortho),
    clip: v.clip !== false,
    showBox: v.showBox !== false,
    showAxes: v.showAxes !== false,
    showGrid: v.showGrid !== false,
    ao: v.ao !== false,
    shadows: Boolean(v.shadows),
    cullBack: Boolean(v.cullBack),
    rayQuality: ok(v.rayQuality) ? Math.min(2, Math.max(0.25, v.rayQuality)) : DEFAULT_VIEW_3D.rayQuality,
    surfaceRes: ok(v.surfaceRes) ? Math.round(Math.min(320, Math.max(24, v.surfaceRes))) : DEFAULT_VIEW_3D.surfaceRes,
    adaptiveQuality: v.adaptiveQuality !== false,
    ...(v.bgMode === 'light' || v.bgMode === 'dark' ? { bgMode: v.bgMode } : {}),
  };
}

// 真上・真下を越えて回らないようにする（真上ちょうどでも yaw に合わせて画面が回る）
export const clampPitch = (p: number) => Math.max(-Math.PI / 2, Math.min(Math.PI / 2, p));

export function targetOf(view: View3D, override?: CameraOverride): Vec3 {
  const r = override?.range ?? view.range;
  const t = override?.target ?? view.target ?? [0, 0, 0];
  return [t[0] / r, t[1] / r, t[2] / r];
}

export function eyeOf(view: View3D, override?: CameraOverride): Vec3 {
  const r = override?.range ?? view.range;
  if (override?.eye) return [override.eye[0] / r, override.eye[1] / r, override.eye[2] / r];
  const tgt = targetOf(view, override);
  const c = Math.cos(view.pitch);
  return [
    tgt[0] + CAMERA_DIST * c * Math.cos(view.yaw),
    tgt[1] + CAMERA_DIST * c * Math.sin(view.yaw),
    tgt[2] + CAMERA_DIST * Math.sin(view.pitch),
  ];
}

// ---- 行列（WebGL と同じ列優先） ----

export function perspective(aspect: number, fov = DEFAULT_FOV, near = 0.05, far = 200): Mat4 {
  const clampedFov = Math.max(0.05, Math.min(Math.PI - 0.05, fov));
  // 縦長の画面では横の視野角を fov にする
  const f = Math.min(1, aspect) / Math.tan(clampedFov / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

export function orthographic(aspect: number, halfH = 1.95, near = -100, far = 100): Mat4 {
  const hh = aspect < 1 ? halfH / Math.max(0.1, aspect) : halfH;
  const hw = hh * aspect;
  const m = new Float32Array(16);
  m[0] = 1 / hw;
  m[5] = 1 / hh;
  m[10] = -2 / (far - near);
  m[14] = -(far + near) / (far - near);
  m[15] = 1;
  return m;
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const normalize = (a: Vec3): Vec3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

// eye から target を見るカメラ。up を渡さないときは z が上（真上・真下に近いときは y 軸を予備の上方向にする）
export function lookAt(eye: Vec3, target: Vec3 = [0, 0, 0], up?: Vec3): Mat4 {
  const f = normalize(sub(target, eye));
  const upRef: Vec3 = up ?? (Math.abs(f[2]) > 0.999 ? [0, 1, 0] : [0, 0, 1]);
  const s = normalize(cross(f, upRef));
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

// 4×4 列優先行列の逆行列（GPU レイマーチングのレイ生成に使う）
export function invert4(m: ArrayLike<number>): Mat4 {
  const out = new Float32Array(16);
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det || !Number.isFinite(det)) return out;
  det = 1 / det;

  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

// 手動の回転（yaw / pitch）で見ているときの画面の上方向。真上から見ても yaw に合わせて回るように、視線に垂直な向きを直接求める
// （固定の z 軸との外積だと真上付近で向きが定まらず、予備の y 軸に切り替わって角度が固まってしまう）
function upOf(view: View3D, override?: CameraOverride): Vec3 | undefined {
  if (override?.eye || override?.target) return undefined;
  const sp = Math.sin(view.pitch);
  return [-sp * Math.cos(view.yaw), -sp * Math.sin(view.yaw), Math.cos(view.pitch)];
}

function perspective64(aspect: number, fov = DEFAULT_FOV, near = 0.05, far = 200): number[] {
  const clampedFov = Math.max(0.05, Math.min(Math.PI - 0.05, fov));
  const f = Math.min(1, aspect) / Math.tan(clampedFov / 2);
  const m = new Array<number>(16).fill(0);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

function orthographic64(aspect: number, halfH = 1.95, near = -100, far = 100): number[] {
  const hh = aspect < 1 ? halfH / Math.max(0.1, aspect) : halfH;
  const hw = hh * aspect;
  const m = new Array<number>(16).fill(0);
  m[0] = 1 / hw;
  m[5] = 1 / hh;
  m[10] = -2 / (far - near);
  m[14] = -(far + near) / (far - near);
  m[15] = 1;
  return m;
}

function multiply64(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const m = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      m[c * 4 + r] = s;
    }
  }
  return m;
}

// 大拡大・遠距離パン時の float32 桁落ちを防ぐため、float64 でカメラ相対行列を組み立てる
export function viewProjection64(view: View3D, aspect: number, override?: CameraOverride): number[] {
  const proj = view.ortho ? orthographic64(aspect) : perspective64(aspect, override?.fov ?? view.fov ?? DEFAULT_FOV);
  const tgt = targetOf(view, override);
  const eye = eyeOf(view, override);
  const relEye: Vec3 = [eye[0] - tgt[0], eye[1] - tgt[1], eye[2] - tgt[2]];
  const f = normalize(sub([0, 0, 0], relEye));
  const upRef: Vec3 = upOf(view, override) ?? (Math.abs(f[2]) > 0.999 ? [0, 1, 0] : [0, 0, 1]);
  const s = normalize(cross(f, upRef));
  const u = cross(s, f);
  // 回転行列は原点相対、平行移動だけ float64 で target 分を差し引く
  const tx = -(s[0] * relEye[0] + s[1] * relEye[1] + s[2] * relEye[2]) - (s[0] * tgt[0] + s[1] * tgt[1] + s[2] * tgt[2]);
  const ty = -(u[0] * relEye[0] + u[1] * relEye[1] + u[2] * relEye[2]) - (u[0] * tgt[0] + u[1] * tgt[1] + u[2] * tgt[2]);
  const tz = f[0] * relEye[0] + f[1] * relEye[1] + f[2] * relEye[2] + (f[0] * tgt[0] + f[1] * tgt[1] + f[2] * tgt[2]);
  const viewMat = [
    s[0], u[0], -f[0], 0,
    s[1], u[1], -f[1], 0,
    s[2], u[2], -f[2], 0,
    tx, ty, tz, 1,
  ];
  return multiply64(proj, viewMat);
}

// 視点と投影をまとめた行列
export function viewProjection(view: View3D, aspect: number, override?: CameraOverride): Mat4 {
  return new Float32Array(viewProjection64(view, aspect, override));
}

// カメラの右方向・上方向ベクトル（パン操作用）
export function cameraBasis(view: View3D, override?: CameraOverride): { right: Vec3; up: Vec3 } {
  const eye = eyeOf(view, override);
  const tgt = targetOf(view, override);
  const f = normalize(sub(tgt, eye));
  const upRef: Vec3 = upOf(view, override) ?? (Math.abs(f[2]) > 0.999 ? [0, 1, 0] : [0, 0, 1]);
  const s = normalize(cross(f, upRef));
  const u = cross(s, f);
  return { right: s, up: u };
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

// 陽関数曲面（z = f(x, y) / x = f(y, z) / y = f(x, z)）を n × n の格子で三角形メッシュにする
export function surfaceMesh(
  fn: Evaluator,
  range: number,
  n: number,
  axis: 'z' | 'x' | 'y' = 'z',
  span = 1,
): Mesh {
  const m = n + 1;
  const val = new Float64Array(m * m);
  const coord = (i: number) => -span + (2 * span * i) / n;
  const arg = [0];
  for (let j = 0; j < m; j++) {
    const b = coord(j) * range;
    for (let i = 0; i < m; i++) {
      const a = coord(i) * range;
      let raw: number;
      if (axis === 'z') {
        raw = fn(a, b, []);
      } else if (axis === 'x') {
        arg[0] = b;
        raw = fn(NaN, a, arg);
      } else {
        arg[0] = b;
        raw = fn(a, NaN, arg);
      }
      const v = raw / range;
      val[j * m + i] = Number.isFinite(v) ? v : NaN;
    }
  }
  const positions = new Float32Array(m * m * 3);
  const normals = new Float32Array(m * m * 3);
  const h = (2 * span) / n;
  const at = (i: number, j: number) => (i < 0 || j < 0 || i > n || j > n ? NaN : val[j * m + i]);
  for (let j = 0; j < m; j++) {
    for (let i = 0; i < m; i++) {
      const k = (j * m + i) * 3;
      const u = coord(i);
      const v = coord(j);
      const w = at(i, j);
      const du = slope(at(i - 1, j), w, at(i + 1, j), h);
      const dv = slope(at(i, j - 1), w, at(i, j + 1), h);
      if (axis === 'z') {
        positions[k] = u;
        positions[k + 1] = v;
        positions[k + 2] = w;
        const len = Math.hypot(-du, -dv, 1) || 1;
        normals[k] = -du / len;
        normals[k + 1] = -dv / len;
        normals[k + 2] = 1 / len;
      } else if (axis === 'x') {
        positions[k] = w;
        positions[k + 1] = u;
        positions[k + 2] = v;
        const len = Math.hypot(1, -du, -dv) || 1;
        normals[k] = 1 / len;
        normals[k + 1] = -du / len;
        normals[k + 2] = -dv / len;
      } else {
        positions[k] = u;
        positions[k + 1] = w;
        positions[k + 2] = v;
        const len = Math.hypot(-du, 1, -dv) || 1;
        normals[k] = -du / len;
        normals[k + 1] = 1 / len;
        normals[k + 2] = -dv / len;
      }
    }
  }
  const indices = new Uint32Array(n * n * 6);
  let ptr = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * m + i;
      const b = a + 1;
      const c = a + m;
      const d = c + 1;
      if (Number.isNaN(val[a]) || Number.isNaN(val[b]) || Number.isNaN(val[c]) || Number.isNaN(val[d])) continue;
      if (axis === 'y') {
        indices[ptr++] = a;
        indices[ptr++] = d;
        indices[ptr++] = b;
        indices[ptr++] = a;
        indices[ptr++] = c;
        indices[ptr++] = d;
      } else {
        indices[ptr++] = a;
        indices[ptr++] = b;
        indices[ptr++] = d;
        indices[ptr++] = a;
        indices[ptr++] = d;
        indices[ptr++] = c;
      }
    }
  }
  return { positions, normals, indices: indices.subarray(0, ptr) };
}

// 2 変数の媒介変数曲面 (u, v) -> (x, y, z) を nu × nv の格子でメッシュにする
export function parametricSurfaceMesh(
  fns: Evaluator[],
  ranges: { loFn: Evaluator; hiFn: Evaluator }[],
  range: number,
  nu = 96,
  nv = 96,
): Mesh {
  const uLo = ranges[0].loFn(NaN, NaN, []);
  const uHi = ranges[0].hiFn(NaN, NaN, []);
  if (!Number.isFinite(uLo) || !Number.isFinite(uHi) || uLo >= uHi) {
    return { positions: new Float32Array(0), normals: new Float32Array(0), indices: new Uint32Array(0) };
  }
  const mu = nu + 1;
  const mv = nv + 1;
  const positions = new Float32Array(mu * mv * 3);
  const normals = new Float32Array(mu * mv * 3);
  const valid = new Uint8Array(mu * mv);
  const arg1 = [0];
  const arg2 = [0, 0];

  for (let i = 0; i < mu; i++) {
    const u = uLo + ((uHi - uLo) * i) / nu;
    arg1[0] = u;
    const vLo = ranges[1].loFn(NaN, NaN, arg1);
    const vHi = ranges[1].hiFn(NaN, NaN, arg1);
    const okV = Number.isFinite(vLo) && Number.isFinite(vHi) && vHi > vLo;
    for (let j = 0; j < mv; j++) {
      const idx = i * mv + j;
      if (!okV) continue;
      const v = vLo + ((vHi - vLo) * j) / nv;
      arg2[0] = u;
      arg2[1] = v;
      const px = fns[0](NaN, NaN, arg2) / range;
      const py = fns[1](NaN, NaN, arg2) / range;
      const pz = (fns[2] ? fns[2](NaN, NaN, arg2) : 0) / range;
      if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
        positions[idx * 3] = px;
        positions[idx * 3 + 1] = py;
        positions[idx * 3 + 2] = pz;
        valid[idx] = 1;
      }
    }
  }

  const getP = (i: number, j: number): Vec3 | null => {
    if (i < 0 || j < 0 || i >= mu || j >= mv) return null;
    const k = i * mv + j;
    if (!valid[k]) return null;
    return [positions[k * 3], positions[k * 3 + 1], positions[k * 3 + 2]];
  };

  for (let i = 0; i < mu; i++) {
    for (let j = 0; j < mv; j++) {
      const k = i * mv + j;
      if (!valid[k]) continue;
      const p = getP(i, j)!;
      const pu0 = getP(i - 1, j) ?? p;
      const pu1 = getP(i + 1, j) ?? p;
      const pv0 = getP(i, j - 1) ?? p;
      const pv1 = getP(i, j + 1) ?? p;
      const du = sub(pu1, pu0);
      const dv = sub(pv1, pv0);
      const nrm = cross(du, dv);
      const len = Math.hypot(nrm[0], nrm[1], nrm[2]);
      if (len > 1e-12) {
        normals[k * 3] = nrm[0] / len;
        normals[k * 3 + 1] = nrm[1] / len;
        normals[k * 3 + 2] = nrm[2] / len;
      } else {
        normals[k * 3 + 2] = 1;
      }
    }
  }

  const indices = new Uint32Array(nu * nv * 6);
  let ptr = 0;
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const a = i * mv + j;
      const b = (i + 1) * mv + j;
      const c = i * mv + (j + 1);
      const d = (i + 1) * mv + (j + 1);
      if (valid[a] && valid[b] && valid[c] && valid[d]) {
        indices[ptr++] = a;
        indices[ptr++] = b;
        indices[ptr++] = d;
        indices[ptr++] = a;
        indices[ptr++] = d;
        indices[ptr++] = c;
      }
    }
  }
  return { positions, normals, indices: indices.subarray(0, ptr) };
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
