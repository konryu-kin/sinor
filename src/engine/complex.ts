// 複素数の計算。複素数は (実部, 虚部) の2つの数で表す。
// コンパイラは複素数を「2成分で、複素数の印がついた値」として扱い、ここの関数で計算する。
// 点 (a, b) とは別のもの（点どうしの積は内積、複素数どうしの積は複素数の積）。

export type C = [number, number];

export const cadd = (a: C, b: C): C => [a[0] + b[0], a[1] + b[1]];
export const csub = (a: C, b: C): C => [a[0] - b[0], a[1] - b[1]];
export const cmul = (a: C, b: C): C => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];

export function cdiv(a: C, b: C): C {
  // 大きさの違う数で割るときにあふれないよう、大きい方の成分で割ってから計算する（Smith の方法）
  if (Math.abs(b[0]) >= Math.abs(b[1])) {
    const r = b[1] / b[0];
    const d = b[0] + b[1] * r;
    return [(a[0] + a[1] * r) / d, (a[1] - a[0] * r) / d];
  }
  const r = b[0] / b[1];
  const d = b[0] * r + b[1];
  return [(a[0] * r + a[1]) / d, (a[1] * r - a[0]) / d];
}

export const cabs = (a: C) => Math.hypot(a[0], a[1]);
// 偏角は −π より大きく π 以下
export const carg = (a: C) => Math.atan2(a[1], a[0]);
export const cconj = (a: C): C => [a[0], -a[1]];

export function cexp(a: C): C {
  const r = Math.exp(a[0]);
  return [r * Math.cos(a[1]), r * Math.sin(a[1])];
}

// 主値の対数 ln|z| + i arg z
export const clog = (a: C): C => [Math.log(cabs(a)), carg(a)];

// 主値の平方根（実部が 0 以上）
export function csqrt(a: C): C {
  const r = cabs(a);
  const re = Math.sqrt((r + a[0]) / 2);
  const im = Math.sqrt((r - a[0]) / 2);
  // 虚部が −0 のときも負の側として扱う（負の実軸の下側から近づいた値）
  return [re, a[1] < 0 || Object.is(a[1], -0) ? -im : im];
}

// z^w = exp(w ln z)。指数が小さい整数ならかけ算をくり返す（正確で速い）
export function cpow(a: C, w: C, zeroPowZero = NaN): C {
  if (a[0] === 0 && a[1] === 0 && w[0] === 0 && w[1] === 0) return [zeroPowZero, 0];
  if (w[1] === 0 && Number.isInteger(w[0]) && Math.abs(w[0]) <= 64) {
    let n = Math.abs(w[0]);
    let base = a;
    let r: C = [1, 0];
    while (n > 0) {
      if (n & 1) r = cmul(r, base);
      base = cmul(base, base);
      n >>= 1;
    }
    return w[0] < 0 ? cdiv([1, 0], r) : r;
  }
  if (a[0] === 0 && a[1] === 0) return w[0] > 0 ? [0, 0] : [NaN, NaN];
  return cexp(cmul(w, clog(a)));
}

export const csin = (a: C): C => [Math.sin(a[0]) * Math.cosh(a[1]), Math.cos(a[0]) * Math.sinh(a[1])];
export const ccos = (a: C): C => [Math.cos(a[0]) * Math.cosh(a[1]), -Math.sin(a[0]) * Math.sinh(a[1])];
export const ctan = (a: C): C => cdiv(csin(a), ccos(a));
export const csinh = (a: C): C => [Math.sinh(a[0]) * Math.cos(a[1]), Math.cosh(a[0]) * Math.sin(a[1])];
export const ccosh = (a: C): C => [Math.cosh(a[0]) * Math.cos(a[1]), Math.sinh(a[0]) * Math.sin(a[1])];
export const ctanh = (a: C): C => cdiv(csinh(a), ccosh(a));

// 複素数を受け取れる組み込み関数（複素数を返す）
export const COMPLEX_FNS: Record<string, (a: C) => C> = {
  exp: cexp,
  ln: clog,
  log: clog,
  sqrt: csqrt,
  sin: csin,
  cos: ccos,
  tan: ctan,
  sinh: csinh,
  cosh: ccosh,
  tanh: ctanh,
  conj: cconj,
};

// 複素数を受け取って実数を返す組み込み関数
export const COMPLEX_TO_REAL: Record<string, (a: C) => number> = {
  abs: cabs,
  re: (a) => a[0],
  im: (a) => a[1],
  arg: carg,
};

// 計算量の目安（四則演算何回分か）
export const COMPLEX_COST = { add: 2, mul: 6, div: 12, fn: 30 };

// 3 + 4i、-2i、1.5 のように表示する（負の符号は実数の表示と同じ - にそろえる）
export function formatComplex(re: number, im: number, num: (v: number) => string): string {
  if (Number.isNaN(re) || Number.isNaN(im)) return '未定義';
  if (im === 0) return num(re);
  const imAbs = Math.abs(im);
  const imText = imAbs === 1 ? 'i' : `${num(imAbs)}i`;
  if (re === 0) return im < 0 ? `-${imText}` : imText;
  return `${num(re)} ${im < 0 ? '-' : '+'} ${imText}`;
}

// 領域彩色: 偏角を色相、絶対値を明るさにする（0 は黒、∞ は白、|z| = 1 で鮮やか）。0〜1 の RGB を返す
export function domainColor(re: number, im: number): [number, number, number] {
  const h = (Math.atan2(im, re) / (2 * Math.PI) + 1) % 1;
  const l = (2 / Math.PI) * Math.atan(Math.hypot(re, im));
  return hslToRgb(h, 1, l);
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0), f(8), f(4)];
}
