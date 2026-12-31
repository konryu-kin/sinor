// 組み込み関数の定義表。
// cost は「この関数1回が四則演算何回分くらい重いか」の目安で、計算量の概算に使う。
// 将来的にはこのファイルをユーザーが編集して関数を追加できるようにする想定。

export interface Builtin {
  arity: number | 'variadic';
  cost: number;
  fn: (...args: number[]) => number;
}

// 階乗（非負整数のみ。実数への拡張は \Gamma(x) を使う）
const factorial = (n: number): number => {
  if (n < 0 || !Number.isInteger(n)) return NaN;
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
};

// Lanczos 近似によるガンマ関数（\Gamma(x) 用）
function gamma(z: number): number {
  if (!Number.isFinite(z)) return NaN;
  if (z <= 0 && Number.isInteger(z)) return NaN;
  if (z < 0.5) return Math.PI / (Math.sin(Math.PI * z) * gamma(1 - z));
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  z -= 1;
  let x = c[0];
  for (let i = 1; i < g + 2; i++) x += c[i] / (z + i);
  const t = z + g + 0.5;
  return Math.sqrt(2 * Math.PI) * Math.pow(t, z + 0.5) * Math.exp(-t) * x;
}

export const BUILTINS: Record<string, Builtin> = {
  sin: { arity: 1, cost: 8, fn: Math.sin },
  cos: { arity: 1, cost: 8, fn: Math.cos },
  tan: { arity: 1, cost: 10, fn: Math.tan },
  sec: { arity: 1, cost: 10, fn: (x) => 1 / Math.cos(x) },
  csc: { arity: 1, cost: 10, fn: (x) => 1 / Math.sin(x) },
  cot: { arity: 1, cost: 10, fn: (x) => 1 / Math.tan(x) },
  arcsin: { arity: 1, cost: 12, fn: Math.asin },
  arccos: { arity: 1, cost: 12, fn: Math.acos },
  arctan: { arity: 1, cost: 12, fn: Math.atan },
  sinh: { arity: 1, cost: 12, fn: Math.sinh },
  cosh: { arity: 1, cost: 12, fn: Math.cosh },
  tanh: { arity: 1, cost: 12, fn: Math.tanh },
  exp: { arity: 1, cost: 8, fn: Math.exp },
  ln: { arity: 1, cost: 8, fn: Math.log },
  log: { arity: 1, cost: 8, fn: Math.log },
  // log_b(x) はパーサーが logb(b, x) に変換する
  logb: { arity: 2, cost: 16, fn: (b, x) => Math.log(x) / Math.log(b) },
  sqrt: { arity: 1, cost: 4, fn: Math.sqrt },
  nthroot: {
    arity: 2,
    cost: 16,
    // 負の数の奇数乗根は実数で返す（Desmos と同じ挙動）
    fn: (n, x) => (x < 0 && Number.isInteger(n) && n % 2 === 1 ? -Math.pow(-x, 1 / n) : Math.pow(x, 1 / n)),
  },
  abs: { arity: 1, cost: 1, fn: Math.abs },
  floor: { arity: 1, cost: 1, fn: Math.floor },
  ceil: { arity: 1, cost: 1, fn: Math.ceil },
  round: { arity: 1, cost: 1, fn: Math.round },
  sign: { arity: 1, cost: 1, fn: Math.sign },
  mod: { arity: 2, cost: 2, fn: (a, b) => ((a % b) + b) % b },
  min: { arity: 'variadic', cost: 1, fn: Math.min },
  max: { arity: 'variadic', cost: 1, fn: Math.max },
  factorial: { arity: 1, cost: 10, fn: factorial },
  gamma: { arity: 1, cost: 20, fn: gamma },
  arcsinh: { arity: 1, cost: 12, fn: Math.asinh },
  arccosh: { arity: 1, cost: 12, fn: Math.acosh },
  arctanh: { arity: 1, cost: 12, fn: Math.atanh },
  sgn: { arity: 1, cost: 1, fn: Math.sign },
  gcd: { arity: 2, cost: 20, fn: gcd },
  lcm: { arity: 2, cost: 20, fn: (a, b) => (a === 0 || b === 0 ? 0 : Math.abs(a * b) / gcd(a, b)) },
  binom: { arity: 2, cost: 20, fn: binom },
  // 複素数の実部・虚部・共役・偏角（実数を渡したときの値。複素数はコンパイラが別に計算する）
  re: { arity: 1, cost: 0, fn: (x) => x },
  im: { arity: 1, cost: 0, fn: (x) => (x === x ? 0 : NaN) },
  conj: { arity: 1, cost: 0, fn: (x) => x },
  arg: { arity: 1, cost: 1, fn: (x) => Math.atan2(0, x) },
  // 行列の行列式・トレース（1×1 スカラーを渡したときの値。行列はコンパイラが別に計算する）
  det: { arity: 1, cost: 4, fn: (x) => x },
  tr: { arity: 1, cost: 1, fn: (x) => x },
};

// 最大公約数（整数でなければ未定義）
function gcd(a: number, b: number): number {
  if (!Number.isInteger(a) || !Number.isInteger(b)) return NaN;
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

// 二項係数。整数なら掛け算で正確に、そうでなければガンマ関数で
function binom(n: number, k: number): number {
  if (Number.isInteger(n) && Number.isInteger(k) && n >= 0) {
    if (k < 0 || k > n) return 0;
    k = Math.min(k, n - k);
    let r = 1;
    for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
    return Math.round(r);
  }
  return gamma(n + 1) / (gamma(k + 1) * gamma(n - k + 1));
}

// LaTeX の \sin などのコマンドとして来る関数名
export const CMD_FUNCTIONS = new Set([
  'sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'exp', 'ln', 'log', 'min', 'max', 'gcd',
]);

// コマンドにならず「f l o o r」のように1文字ずつ来る関数名（長い順に照合する）
// （MathLive が自動変換しなかった sin なども拾えるように CMD_FUNCTIONS と sqrt も含める）
export const PLAIN_FUNCTIONS = [
  ...new Set([
    'floor', 'round', 'ceil', 'sign', 'sgn', 'abs', 'mod', 'sqrt', 'lcm', 'binom',
    'arcsinh', 'arccosh', 'arctanh', ...CMD_FUNCTIONS,
  ]),
].sort(
  (a, b) => b.length - a.length,
);

// \sin^{-1} を arcsin として扱うための対応表
export const INVERSE: Record<string, string> = { sin: 'arcsin', cos: 'arccos', tan: 'arctan' };

export const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  tau: Math.PI * 2,
  e: Math.E,
};
