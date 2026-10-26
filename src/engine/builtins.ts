// 組み込み関数の定義表。
// cost は「この関数1回が四則演算何回分くらい重いか」の目安で、計算量の概算に使う。
// 将来的にはこのファイルをユーザーが編集して関数を追加できるようにする想定。

export interface Builtin {
  arity: number | 'variadic';
  cost: number;
  fn: (...args: number[]) => number;
}

const factorial = (n: number): number => {
  if (n < 0 || !Number.isInteger(n)) return gamma(n + 1);
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
};

// Lanczos 近似によるガンマ関数（非整数の階乗用）
function gamma(z: number): number {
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
  log: { arity: 1, cost: 8, fn: Math.log10 },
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
};

// LaTeX の \sin などのコマンドとして来る関数名
export const CMD_FUNCTIONS = new Set([
  'sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'exp', 'ln', 'log', 'min', 'max',
]);

// コマンドにならず「f l o o r」のように1文字ずつ来る関数名（長い順に照合する）
// （MathLive が自動変換しなかった sin なども拾えるように CMD_FUNCTIONS と sqrt も含める）
export const PLAIN_FUNCTIONS = [...new Set(['floor', 'round', 'ceil', 'sign', 'abs', 'mod', 'sqrt', ...CMD_FUNCTIONS])].sort(
  (a, b) => b.length - a.length,
);

// 数式ではなく「命令」として扱う関数（音を鳴らす、軸を決める）
export const SPECIAL_FUNCTIONS = ['tone', 'axes'];

// \sin^{-1} を arcsin として扱うための対応表
export const INVERSE: Record<string, string> = { sin: 'arcsin', cos: 'arccos', tan: 'arctan' };

export const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  tau: Math.PI * 2,
  e: Math.E,
};
