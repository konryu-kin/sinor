// 区間演算。数の代わりに「区間 [lo, hi]」で計算し、
// 「この範囲の x, y に対して、式の値は必ずこの区間に入る」ことを保証する。
//
// 保証を守るため、計算結果の端は毎回わずかに外側へ広げる（外向き丸め）。
// こうしておけば浮動小数点の丸め誤差で解を見落とすことがない。
// 逆に言えば「誤差の範囲内でなら成り立つかもしれない」場所は描かれる。
//
// 区間には値の範囲のほかに2つの情報を持たせる（Tupper 2001 の方式を簡略化したもの）。
//   def:  0 = 区間内のどこでも定義されない（sqrt(-1) など）
//         1 = 定義されない点があるかもしれない
//         2 = 区間内のどこでも定義される
//   cont: 区間内で連続か（floor の段差や 1/x の極をまたぐと false）

export interface Iv {
  lo: number;
  hi: number;
  def: 0 | 1 | 2;
  cont: boolean;
}

export const EMPTY: Iv = { lo: NaN, hi: NaN, def: 0, cont: true };

const ULP = 2 * Number.EPSILON;

// 丸め誤差の分だけ外側に広げる。0 は四則演算で厳密に得られるので広げない。
const down = (x: number) => (x === 0 || !Number.isFinite(x) ? x : x - Math.abs(x) * ULP);
const up = (x: number) => (x === 0 || !Number.isFinite(x) ? x : x + Math.abs(x) * ULP);

const minDef = (a: Iv, b: Iv): 0 | 1 | 2 => Math.min(a.def, b.def) as 0 | 1 | 2;

// 結果を作る。lo/hi は丸め前の値を渡す。
// exact = true のときは広げない（整数どうしの計算のように、丸め誤差が出ないとわかっているとき）
function make(lo: number, hi: number, def: 0 | 1 | 2, cont: boolean, exact = false): Iv {
  if (def === 0 || Number.isNaN(lo) || Number.isNaN(hi)) return EMPTY;
  if (exact) return { lo, hi, def, cont };
  return { lo: down(lo), hi: up(hi), def, cont };
}

// 2^53 以下の整数は浮動小数点数で正確に表せるので、整数どうしの和・差・積はその範囲なら誤差がない。
// floor の結果や添字の計算で「1点」のまま保てると、mod や条件分岐が絞り込める
const SAFE = 2 ** 53;
const isSafeInt = (v: number) => Number.isInteger(v) && Math.abs(v) <= SAFE;
const allSafeInts = (...vs: number[]) => vs.every(isSafeInt);
// 2 のべき（±2^k）で割る・掛けるのは、指数がずれるだけなので誤差がない
const isPow2 = (v: number) => v !== 0 && Number.isFinite(v) && Number.isInteger(Math.log2(Math.abs(v)));

export function point(v: number): Iv {
  if (Number.isNaN(v)) return EMPTY;
  // 整数はそのまま正確。0.1 のような小数はもともと誤差を含むので広げる
  if (Number.isInteger(v) || !Number.isFinite(v)) return { lo: v, hi: v, def: 2, cont: true };
  return { lo: down(v), hi: up(v), def: 2, cont: true };
}

export function range(lo: number, hi: number): Iv {
  return { lo, hi, def: 2, cont: true };
}

const contains = (a: Iv, v: number) => a.lo <= v && v <= a.hi;

// 値域の上限・下限で切る（sin が 1 を超えないように、など）
function clamp(a: Iv, lo: number, hi: number): Iv {
  if (a.def === 0) return a;
  return { ...a, lo: Math.max(a.lo, lo), hi: Math.min(a.hi, hi) };
}

// ---- 四則演算 ----

export function add(a: Iv, b: Iv): Iv {
  const [lo, hi] = [a.lo + b.lo, a.hi + b.hi];
  return make(lo, hi, minDef(a, b), a.cont && b.cont, allSafeInts(a.lo, a.hi, b.lo, b.hi, lo, hi));
}

export function sub(a: Iv, b: Iv): Iv {
  const [lo, hi] = [a.lo - b.hi, a.hi - b.lo];
  return make(lo, hi, minDef(a, b), a.cont && b.cont, allSafeInts(a.lo, a.hi, b.lo, b.hi, lo, hi));
}

export function neg(a: Iv): Iv {
  if (a.def === 0) return a;
  return { lo: -a.hi, hi: -a.lo, def: a.def, cont: a.cont };
}

// 0 × ∞ を NaN でなく 0 とする掛け算
const mul0 = (x: number, y: number) => (x === 0 || y === 0 ? 0 : x * y);

export function mul(a: Iv, b: Iv): Iv {
  const p = [mul0(a.lo, b.lo), mul0(a.lo, b.hi), mul0(a.hi, b.lo), mul0(a.hi, b.hi)];
  const exact =
    allSafeInts(a.lo, a.hi, b.lo, b.hi, ...p) ||
    // 1点の 2 のべきを掛けるだけなら誤差がない
    (b.lo === b.hi && isPow2(b.lo) && p.every(Number.isFinite)) ||
    (a.lo === a.hi && isPow2(a.lo) && p.every(Number.isFinite));
  return make(Math.min(...p), Math.max(...p), minDef(a, b), a.cont && b.cont, exact);
}

export function div(a: Iv, b: Iv): Iv {
  if (b.def === 0 || a.def === 0) return EMPTY;
  if (b.lo === 0 && b.hi === 0) return EMPTY;
  if (b.lo > 0 || b.hi < 0) {
    // 1点の 2 のべきで割るのは誤差がない（1/b も正確）
    const exact = b.lo === b.hi && isPow2(b.lo);
    return mul(a, make(1 / b.hi, 1 / b.lo, b.def, b.cont, exact));
  }
  // 分母が 0 を含む: 極があるかもしれないので値は何でもありうる
  return { lo: -Infinity, hi: Infinity, def: 1, cont: false };
}

// ---- 累乗 ----

function powInt(a: Iv, n: number): Iv {
  if (n === 0) return { lo: 1, hi: 1, def: a.def, cont: a.cont };
  if (n < 0) return div(point(1), powInt(a, -n));
  const lo = Math.pow(a.lo, n);
  const hi = Math.pow(a.hi, n);
  // 整数の整数乗（2^5 など）は、2^53 以下なら正確
  const exact = allSafeInts(a.lo, a.hi, lo, hi);
  if (n % 2 === 1) return make(lo, hi, a.def, a.cont, exact);
  // 偶数乗: 0 をまたぐと最小値は 0
  if (contains(a, 0)) return make(0, Math.max(lo, hi), a.def, a.cont, exact);
  return make(Math.min(lo, hi), Math.max(lo, hi), a.def, a.cont, exact);
}

// 正の底どうしの a^b。各変数について単調なので、角の4点で最大・最小が決まる。
function powPositive(a: Iv, b: Iv, def: 0 | 1 | 2): Iv {
  const p = [Math.pow(a.lo, b.lo), Math.pow(a.lo, b.hi), Math.pow(a.hi, b.lo), Math.pow(a.hi, b.hi)];
  const finite = p.filter((v) => !Number.isNaN(v));
  if (finite.length === 0) return EMPTY;
  return make(Math.min(...finite), Math.max(...finite), def, a.cont && b.cont);
}

export function pow(a: Iv, b: Iv): Iv {
  if (a.def === 0 || b.def === 0) return EMPTY;
  // 指数が整数の定数（x^2 など）。x·x と違って同じ変数の依存関係で区間が広がらない
  if (b.lo === b.hi && Number.isInteger(b.lo)) {
    const r = powInt(a, b.lo);
    return { ...r, def: minDef(r, b), cont: r.cont && b.cont };
  }
  // 指数が「分母が奇数の分数」の定数（x^{1/3} など）は負の底でも実数
  if (b.lo === b.hi || b.hi - b.lo < 1e-12) {
    const e = (b.lo + b.hi) / 2;
    for (let q = 3; q <= 15; q += 2) {
      const p = Math.round(e * q);
      if (Math.abs(p / q - e) < 1e-12) return oddRootPow(a, p, q, minDef(a, b));
    }
  }
  if (a.lo >= 0) return powPositive(a, b, minDef(a, b));
  if (a.hi < 0) return EMPTY;
  // 底が負の部分では定義されない
  return { ...powPositive({ ...a, lo: 0 }, b, 1), def: 1 };
}

// x^(p/q)、q は奇数: 符号つきの実数乗
function oddRootPow(a: Iv, p: number, q: number, def: 0 | 1 | 2): Iv {
  const f = (x: number) => {
    const r = Math.pow(Math.abs(x), p / q);
    return x < 0 && p % 2 !== 0 ? -r : r;
  };
  const cands = [f(a.lo), f(a.hi)];
  if (contains(a, 0)) cands.push(f(0));
  const lo = Math.min(...cands);
  const hi = Math.max(...cands);
  // 指数が負なら 0 で極
  if (p < 0 && contains(a, 0)) return { lo: -Infinity, hi: Infinity, def: 1, cont: false };
  return make(lo, hi, def, a.cont);
}

// ---- 単調な関数 ----

function increasing(f: (x: number) => number, a: Iv, domainLo = -Infinity, domainHi = Infinity): Iv {
  if (a.def === 0 || a.hi < domainLo || a.lo > domainHi) return EMPTY;
  const def = a.lo < domainLo || a.hi > domainHi ? 1 : a.def;
  const lo = Math.max(a.lo, domainLo);
  const hi = Math.min(a.hi, domainHi);
  return make(f(lo), f(hi), def, a.cont);
}

function decreasing(f: (x: number) => number, a: Iv, domainLo = -Infinity, domainHi = Infinity): Iv {
  if (a.def === 0 || a.hi < domainLo || a.lo > domainHi) return EMPTY;
  const def = a.lo < domainLo || a.hi > domainHi ? 1 : a.def;
  const lo = Math.max(a.lo, domainLo);
  const hi = Math.min(a.hi, domainHi);
  return make(f(hi), f(lo), def, a.cont);
}

// ---- 三角関数 ----

const TAU = 2 * Math.PI;

// 区間 a の中に c + 2πk の形の点があるか。
// 点の計算自体に誤差があるので、少しだけ広めに判定する（見落とさない側に倒す）。
function hitsPeriodic(a: Iv, c: number): boolean {
  const k = Math.ceil((a.lo - c) / TAU);
  // k の計算も丸められるので、1つ手前の点も調べる
  for (const p of [c + TAU * (k - 1), c + TAU * k]) {
    const slack = (Math.abs(p) + 1) * ULP * 4;
    if (p + slack >= a.lo && p - slack <= a.hi) return true;
  }
  return false;
}

function sinCos(a: Iv, f: (x: number) => number, maxAt: number, minAt: number): Iv {
  if (a.def === 0) return a;
  if (a.hi - a.lo >= TAU || !Number.isFinite(a.lo) || !Number.isFinite(a.hi)) {
    return { lo: -1, hi: 1, def: a.def, cont: a.cont };
  }
  const fl = f(a.lo);
  const fh = f(a.hi);
  // 頂点を含むなら、その値は丸めずに正確な ±1 を使う
  const hasMax = hitsPeriodic(a, maxAt);
  const hasMin = hitsPeriodic(a, minAt);
  const r = make(Math.min(fl, fh), Math.max(fl, fh), a.def, a.cont);
  return clamp({ ...r, lo: hasMin ? -1 : r.lo, hi: hasMax ? 1 : r.hi }, -1, 1);
}

export const sin = (a: Iv) => sinCos(a, Math.sin, Math.PI / 2, -Math.PI / 2);
export const cos = (a: Iv) => sinCos(a, Math.cos, 0, Math.PI);

export function tan(a: Iv): Iv {
  if (a.def === 0) return a;
  // π/2 + kπ（極）をまたぐか
  if (a.hi - a.lo >= Math.PI || hitsPeriodic(a, Math.PI / 2) || hitsPeriodic(a, -Math.PI / 2)) {
    return { lo: -Infinity, hi: Infinity, def: 1, cont: false };
  }
  return make(Math.tan(a.lo), Math.tan(a.hi), a.def, a.cont);
}

// ---- 段差のある関数 ----

function step(f: (x: number) => number, a: Iv): Iv {
  if (a.def === 0) return a;
  const lo = f(a.lo);
  const hi = f(a.hi);
  return { lo, hi, def: a.def, cont: a.cont && lo === hi };
}

function absIv(a: Iv): Iv {
  if (a.def === 0) return a;
  if (a.lo >= 0) return a;
  if (a.hi <= 0) return neg(a);
  return { lo: 0, hi: Math.max(-a.lo, a.hi), def: a.def, cont: a.cont };
}

// mod(a, m) = a − m·floor(a / m)。m が正の区間のときは、商 a/m の floor が区間全体で同じなら連続
function mod(a: Iv, b: Iv): Iv {
  if (a.def === 0 || b.def === 0) return EMPTY;
  if (b.lo > 0 && Number.isFinite(b.hi) && Number.isFinite(a.lo) && Number.isFinite(a.hi)) {
    // a/m は a と m それぞれについて単調なので、商の範囲は4隅で決まる
    const q = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi];
    const k = Math.floor(Math.min(...q));
    if (Math.floor(Math.max(...q)) === k) return sub(a, mul(point(k), b));
    return { lo: 0, hi: b.hi, def: minDef(a, b), cont: false };
  }
  return { lo: -Infinity, hi: Infinity, def: 1, cont: false };
}

// ---- 組み込み関数の区間版 ----

// 区間版がない関数（階乗など）は「何もわからない」を返す。
// cont を false にしておくと、陰関数では誤って描かれない。
export const UNKNOWN: Iv = { lo: -Infinity, hi: Infinity, def: 1, cont: false };

export const INTERVAL_BUILTINS: Record<string, (...args: Iv[]) => Iv> = {
  sin,
  cos,
  tan,
  sec: (a) => div(point(1), cos(a)),
  csc: (a) => div(point(1), sin(a)),
  cot: (a) => div(cos(a), sin(a)),
  arcsin: (a) => increasing(Math.asin, a, -1, 1),
  arccos: (a) => decreasing(Math.acos, a, -1, 1),
  arctan: (a) => increasing(Math.atan, a),
  sinh: (a) => increasing(Math.sinh, a),
  cosh: (a) => clamp(powCosh(a), 1, Infinity),
  tanh: (a) => increasing(Math.tanh, a),
  arcsinh: (a) => increasing(Math.asinh, a),
  arccosh: (a) => increasing(Math.acosh, a, 1),
  arctanh: (a) => increasing(Math.atanh, a, -1, 1),
  sgn: (a) => step(Math.sign, a),
  exp: (a) => clamp(increasing(Math.exp, a), 0, Infinity),
  ln: (a) => increasing(Math.log, a, 0),
  log: (a) => increasing(Math.log10, a, 0),
  logb: (b, x) => div(increasing(Math.log, x, 0), increasing(Math.log, b, 0)),
  sqrt: (a) => clamp(increasing(Math.sqrt, a, 0), 0, Infinity),
  nthroot: (n, x) => (n.lo === n.hi ? pow(x, div(point(1), n)) : UNKNOWN),
  abs: absIv,
  floor: (a) => step(Math.floor, a),
  ceil: (a) => step(Math.ceil, a),
  round: (a) => step(Math.round, a),
  sign: (a) => step(Math.sign, a),
  mod,
  min: (...xs) => xs.reduce((p, c) => make(Math.min(p.lo, c.lo), Math.min(p.hi, c.hi), minDef(p, c), p.cont && c.cont)),
  max: (...xs) => xs.reduce((p, c) => make(Math.max(p.lo, c.lo), Math.max(p.hi, c.hi), minDef(p, c), p.cont && c.cont)),
  // 実数を複素数とみたときの実部・虚部・共役・偏角
  re: (a) => a,
  im: (a) => (a.def === 0 ? EMPTY : { lo: 0, hi: 0, def: a.def, cont: a.cont }),
  conj: (a) => a,
  arg: (a) => {
    if (a.def === 0) return EMPTY;
    if (a.lo >= 0) return { lo: 0, hi: 0, def: a.def, cont: a.cont };
    if (a.hi < 0) return { lo: Math.PI, hi: Math.PI, def: a.def, cont: a.cont };
    return { lo: 0, hi: Math.PI, def: a.def, cont: false };
  },
};

function powCosh(a: Iv): Iv {
  const m = absIv(a);
  return make(Math.cosh(m.lo), Math.cosh(m.hi), m.def, m.cont);
}
