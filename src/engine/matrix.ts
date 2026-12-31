// 固定サイズ行列の形状エンコードと基本線形代数演算（CPU / 区間演算 / JS 実行用）。
// 成分はすべて行優先（row-major: インデックス r * cols + c）で格納する。

import * as iv from './interval';
import type { Iv } from './interval';

export const MAT_STRIDE = 1000;
export const MAX_MAT_DIM = 16;

// 行数・列数から Compiler の shape 値を作る。
// 1×1 はスカラー 1、1×n（n >= 2）は既存のタプル（行ベクトル）と同じ n になる。
// rows >= 2 の行列（列ベクトル n×1 を含む）は負の整数 -(rows * 1000 + cols) で表す。
export function shapeFromDims(rows: number, cols: number): number {
  if (rows === 1) return cols;
  return -(rows * MAT_STRIDE + cols);
}

export function isMatrixShape(s: number): boolean {
  return s <= -MAT_STRIDE;
}

// shape から [rows, cols] を取り出す。複素数など行列・ベクトルでない場合は null。
export function shapeDims(s: number): [number, number] | null {
  if (s <= -MAT_STRIDE) {
    const code = -s;
    return [Math.floor(code / MAT_STRIDE), code % MAT_STRIDE];
  }
  if (s >= 1) return [1, s];
  return null;
}

// 描画解釈（点・曲線・RGB/HSV 色など）で n 次元ベクトルとして扱えるか。
// 1×n（行ベクトル）または n×1（列ベクトル）を許可し、2×2 以上の行列は false。
export function drawableVecDim(s: number): number | null {
  const dims = shapeDims(s);
  if (!dims) return null;
  const [r, c] = dims;
  if (r === 1) return c;
  if (c === 1) return r;
  return null;
}

export function matMul(a: number[], b: number[], m: number, k: number, n: number): number[] {
  const out = new Array<number>(m * n);
  for (let r = 0; r < m; r++) {
    const ro = r * k;
    const oo = r * n;
    for (let c = 0; c < n; c++) {
      let s = 0;
      for (let j = 0; j < k; j++) s += a[ro + j] * b[j * n + c];
      out[oo + c] = s;
    }
  }
  return out;
}

export function matTranspose(a: number[], rows: number, cols: number): number[] {
  const out = new Array<number>(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out[c * rows + r] = a[r * cols + c];
    }
  }
  return out;
}

export function matTrace(a: number[], n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i * n + i];
  return s;
}

export function matDet(a: number[], n: number): number {
  if (n === 1) return a[0];
  if (n === 2) return a[0] * a[3] - a[1] * a[2];
  if (n === 3) {
    return (
      a[0] * (a[4] * a[8] - a[5] * a[7]) -
      a[1] * (a[3] * a[8] - a[5] * a[6]) +
      a[2] * (a[3] * a[7] - a[4] * a[6])
    );
  }
  const m = a.slice();
  let det = 1;
  for (let i = 0; i < n; i++) {
    let piv = i;
    let maxAbs = Math.abs(m[i * n + i]);
    for (let r = i + 1; r < n; r++) {
      const v = Math.abs(m[r * n + i]);
      if (v > maxAbs) {
        maxAbs = v;
        piv = r;
      }
    }
    if (!Number.isFinite(maxAbs)) return NaN;
    if (maxAbs === 0) return 0;
    if (piv !== i) {
      for (let c = i; c < n; c++) {
        const tmp = m[i * n + c];
        m[i * n + c] = m[piv * n + c];
        m[piv * n + c] = tmp;
      }
      det = -det;
    }
    const diag = m[i * n + i];
    det *= diag;
    for (let r = i + 1; r < n; r++) {
      const factor = m[r * n + i] / diag;
      for (let c = i + 1; c < n; c++) m[r * n + c] -= factor * m[i * n + c];
    }
  }
  return det;
}

export function matInv(a: number[], n: number): number[] {
  const nan = () => new Array<number>(n * n).fill(NaN);
  if (n === 1) {
    const d = a[0];
    return d === 0 || !Number.isFinite(d) ? [NaN] : [1 / d];
  }
  if (n === 2) {
    const det = a[0] * a[3] - a[1] * a[2];
    if (det === 0 || !Number.isFinite(det)) return nan();
    const inv = 1 / det;
    return [a[3] * inv, -a[1] * inv, -a[2] * inv, a[0] * inv];
  }
  if (n === 3) {
    const c00 = a[4] * a[8] - a[5] * a[7];
    const c01 = -(a[3] * a[8] - a[5] * a[6]);
    const c02 = a[3] * a[7] - a[4] * a[6];
    const det = a[0] * c00 + a[1] * c01 + a[2] * c02;
    if (det === 0 || !Number.isFinite(det)) return nan();
    const inv = 1 / det;
    return [
      c00 * inv,
      -(a[1] * a[8] - a[2] * a[7]) * inv,
      (a[1] * a[5] - a[2] * a[4]) * inv,
      c01 * inv,
      (a[0] * a[8] - a[2] * a[6]) * inv,
      -(a[0] * a[5] - a[2] * a[3]) * inv,
      c02 * inv,
      -(a[0] * a[7] - a[1] * a[6]) * inv,
      (a[0] * a[4] - a[1] * a[3]) * inv,
    ];
  }
  // Gauss-Jordan（部分ピボット選択）
  const aug = new Array<number>(n * 2 * n).fill(0);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) aug[r * 2 * n + c] = a[r * n + c];
    aug[r * 2 * n + n + r] = 1;
  }
  for (let i = 0; i < n; i++) {
    let piv = i;
    let maxAbs = Math.abs(aug[i * 2 * n + i]);
    for (let r = i + 1; r < n; r++) {
      const v = Math.abs(aug[r * 2 * n + i]);
      if (v > maxAbs) {
        maxAbs = v;
        piv = r;
      }
    }
    if (maxAbs === 0 || !Number.isFinite(maxAbs)) return nan();
    if (piv !== i) {
      for (let c = 0; c < 2 * n; c++) {
        const tmp = aug[i * 2 * n + c];
        aug[i * 2 * n + c] = aug[piv * 2 * n + c];
        aug[piv * 2 * n + c] = tmp;
      }
    }
    const diag = aug[i * 2 * n + i];
    for (let c = 0; c < 2 * n; c++) aug[i * 2 * n + c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = aug[r * 2 * n + i];
      if (f === 0) continue;
      for (let c = 0; c < 2 * n; c++) aug[r * 2 * n + c] -= f * aug[i * 2 * n + c];
    }
  }
  const out = new Array<number>(n * n);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) out[r * n + c] = aug[r * 2 * n + n + c];
  }
  return out;
}

export function matIdentity(n: number): number[] {
  const out = new Array<number>(n * n).fill(0);
  for (let i = 0; i < n; i++) out[i * n + i] = 1;
  return out;
}

export function matPow(a: number[], n: number, exp: number): number[] {
  if (!Number.isInteger(exp)) return new Array<number>(n * n).fill(NaN);
  if (exp === 0) return matIdentity(n);
  let base = exp < 0 ? matInv(a, n) : a;
  let k = Math.abs(exp);
  if (k === 1) return base;
  let acc = matIdentity(n);
  while (k > 0) {
    if ((k & 1) === 1) acc = matMul(acc, base, n, n, n);
    k >>>= 1;
    if (k > 0) base = matMul(base, base, n, n, n);
  }
  return acc;
}

// ---- 区間演算版（2D 陰関数・不等式の CPU フォールバック用） ----

export function ivMatDet(a: Iv[], n: number): Iv {
  if (n === 1) return a[0];
  if (n === 2) return iv.sub(iv.mul(a[0], a[3]), iv.mul(a[1], a[2]));
  if (n === 3) {
    const t0 = iv.mul(a[0], iv.sub(iv.mul(a[4], a[8]), iv.mul(a[5], a[7])));
    const t1 = iv.mul(a[1], iv.sub(iv.mul(a[3], a[8]), iv.mul(a[5], a[6])));
    const t2 = iv.mul(a[2], iv.sub(iv.mul(a[3], a[7]), iv.mul(a[4], a[6])));
    return iv.add(iv.sub(t0, t1), t2);
  }
  return iv.UNKNOWN;
}

export function ivMatInv(a: Iv[], n: number): Iv[] {
  if (n === 1) return [iv.div(iv.point(1), a[0])];
  if (n === 2) {
    const det = ivMatDet(a, 2);
    return [
      iv.div(a[3], det),
      iv.div(iv.neg(a[1]), det),
      iv.div(iv.neg(a[2]), det),
      iv.div(a[0], det),
    ];
  }
  if (n === 3) {
    const c00 = iv.sub(iv.mul(a[4], a[8]), iv.mul(a[5], a[7]));
    const c01 = iv.neg(iv.sub(iv.mul(a[3], a[8]), iv.mul(a[5], a[6])));
    const c02 = iv.sub(iv.mul(a[3], a[7]), iv.mul(a[4], a[6]));
    const det = iv.add(iv.add(iv.mul(a[0], c00), iv.mul(a[1], c01)), iv.mul(a[2], c02));
    return [
      iv.div(c00, det),
      iv.div(iv.neg(iv.sub(iv.mul(a[1], a[8]), iv.mul(a[2], a[7]))), det),
      iv.div(iv.sub(iv.mul(a[1], a[5]), iv.mul(a[2], a[4])), det),
      iv.div(c01, det),
      iv.div(iv.sub(iv.mul(a[0], a[8]), iv.mul(a[2], a[6])), det),
      iv.div(iv.neg(iv.sub(iv.mul(a[0], a[5]), iv.mul(a[2], a[3]))), det),
      iv.div(c02, det),
      iv.div(iv.neg(iv.sub(iv.mul(a[0], a[7]), iv.mul(a[1], a[6]))), det),
      iv.div(iv.sub(iv.mul(a[0], a[4]), iv.mul(a[1], a[3])), det),
    ];
  }
  return new Array<Iv>(n * n).fill(iv.UNKNOWN);
}
