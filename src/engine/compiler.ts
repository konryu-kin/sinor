// 構文木を JS の関数（クロージャ）にコンパイルする。
//   compile          … 数値版（陽関数・点・色・音で使う）
//   compileInterval  … 区間版（陰関数・不等式で使う）
//   shape            … 式の値が数（1）か、何次元の点か
//   dependencies     … 式が x, y, t のどれに依存するか
//
// 点（組）は「成分ごとの関数の配列」にコンパイルする。(a, b) + (c, d) は [a + c, b + d] の2つの関数になる。
// こうすると点の計算も数の計算と同じ仕組みで扱え、GPU 用のコード生成もそのまま成分ごとにできる。
//
// 条件分岐は「選ばれた枝だけ」を評価する（遅延評価）。これで再帰が書ける。
// 再帰する関数には深さの上限をつけ、引数だけで値が決まる関数（数列など）は結果を覚えておく（メモ化）。

import { fnKey, type Cond, type CmpOp, type Node } from './ast';
import { foldConstants, symbolicDeriv } from './optimize';
import { BUILTINS, CONSTANTS } from './builtins';
import { cadd, cdiv, cmul, COMPLEX_COST, COMPLEX_FNS, COMPLEX_TO_REAL, cpow, csub, type C } from './complex';
import * as iv from './interval';
import type { Iv } from './interval';
import { isMatrixShape, ivMatDet, ivMatInv, matDet, matInv, matMul, matPow, matTrace, shapeDims, shapeFromDims } from './matrix';
import type { OdeBinding } from './ode';
import type { ExternalSampler } from './samplers';

export type Evaluator = (x: number, y: number, a: number[]) => number;
export type IvEvaluator = (x: Iv, y: Iv, a: Iv[]) => Iv;

export class CompileError extends Error {}
export class RecursionError extends Error {}
// 数と点の取り違え（引数が点か数かで変わるので、定義の行だけでは決められないことがある）
export class ShapeError extends CompileError {}

// 時間 t（再生中に進む）。コンパイル済みの関数はこれを直接読む
export const clock = { t: 0 };

// 実行時の計数（計算の重さの評価に使う）
export const counters = { calls: 0 };

export const DEFAULT_MAX_DEPTH = 1000;
const MAX_IV_DEPTH = 60;
const MEMO_LIMIT = 200_000;

// 再帰する関数の値のメモ。引数の数の並びをそのままキーにする（入れ子の Map で、数ごとに1段）。
// 文字列のキーを毎回作るより速い。点を返す関数は、全成分をまとめて1つに覚える。
// いっぱいになったら全部捨てて、また覚え直す（覚えるのをやめると、画素ごとに引数が変わる再帰が
// 途中から指数的に重くなる。古いものを1つずつ消すのは、Map の先頭を探すのが消すたびに遅くなるので使わない）
//
// 近道: z_n(c) のように添字 n だけが変わり、ほかの引数（c）は同じまま再帰することが多い。
// そこで「直前と同じ c」なら、n を番号にした配列から引く（Map を引くより何倍も速い）。
// subWidth はキーの先頭の何個が添字 n か（数値版は 1、区間版は lo・hi・def の 3）。0 なら近道を使わない
export class ArgMemo<V> {
  private root = new Map<number, unknown>();
  // 引数のない関数の値
  private none: V | undefined;
  size = 0;
  // 近道: 今の c（添字より後ろのキー）と、そのときの n ごとの値
  private ctx: Float64Array | null = null;
  private byN: (V | undefined)[] = [];

  constructor(private readonly subWidth = 0) {}

  // キーの添字が配列の番号に使える整数なら、その番号。使えなければ -1
  private index(key: ArrayLike<number>): number {
    if (this.subWidth === 0 || key.length < this.subWidth) return -1;
    const n = key[0];
    if (!(n >= 0 && n < 65536 && n === Math.floor(n))) return -1;
    // 区間版は、添字が1点（lo = hi、すべて定義される）のときだけ
    if (this.subWidth === 3 && (key[1] !== n || key[2] !== 2)) return -1;
    return n;
  }

  private sameCtx(key: ArrayLike<number>): boolean {
    const c = this.ctx;
    if (c === null || c.length !== key.length - this.subWidth) return false;
    for (let i = 0; i < c.length; i++) if (c[i] !== key[i + this.subWidth] && !(c[i] !== c[i] && key[i + this.subWidth] !== key[i + this.subWidth])) return false;
    return true;
  }

  get(key: ArrayLike<number>): V | undefined {
    if (key.length === 0) return this.none;
    const n = this.index(key);
    if (n >= 0 && this.sameCtx(key)) {
      const v = this.byN[n];
      if (v !== undefined) return v;
    }
    let m = this.root;
    for (let i = 0; i < key.length - 1; i++) {
      m = m.get(key[i]) as Map<number, unknown>;
      if (m === undefined) return undefined;
    }
    return m.get(key[key.length - 1]) as V | undefined;
  }

  set(key: ArrayLike<number>, v: V) {
    if (key.length === 0) {
      this.none = v;
      return;
    }
    const n = this.index(key);
    if (n >= 0) {
      // c が変わったら、近道の配列を新しい c のものに取り替える
      if (!this.sameCtx(key)) {
        this.ctx = Float64Array.from({ length: key.length - this.subWidth }, (_, i) => key[i + this.subWidth]);
        this.byN = [];
      }
      this.byN[n] = v;
    }
    if (this.size >= MEMO_LIMIT) {
      this.root.clear();
      this.size = 0;
    }
    let m = this.root;
    for (let i = 0; i < key.length - 1; i++) {
      let next = m.get(key[i]) as Map<number, unknown> | undefined;
      if (next === undefined) {
        next = new Map();
        m.set(key[i], next);
      }
      m = next;
    }
    m.set(key[key.length - 1], v);
    this.size++;
  }
}

export interface FnBody {
  // 引数の名前。初期値の行の添字の位置は "#0" のような使われない名前
  params: string[];
  body: Node;
  rowId: string;
}

// 関数・数列の定義。a_{n} = … と a_{1} = … のように複数の行から組み立てられる
export interface FnDef {
  key: string;
  name: string;
  subCount: number;
  argCount: number;
  general: FnBody | null;
  // 添字が数の行（初期値）。key は添字の値
  cases: (FnBody & { key: number[] })[];
  // 有限の列（b_n = 1, 2, …, 10）なら項の数。添字は 1 から length まで
  length?: number;
  // 列の定義の左辺に書いた添字の名前（一般項の行がないときの表示用）
  subNames?: string[];
  // 外部サンプラー（別タブ出力・画像・音声・動画）
  external?: ExternalSampler;
  // 1 階 ODE の解関数（S(t)）
  ode?: OdeBinding;
}

export interface VarDef {
  name: string;
  body: Node;
  rowId: string;
}

// 関数の中での引数の置き場所。引数は1つの配列 a に平らに並べて渡す（点の引数は成分の数だけ場所をとる）。
// 複素数の引数は (実部, 虚部) の 2 つ分の場所をとり、complex の印がつく
export interface Param {
  name: string;
  offset: number;
  dim: number;
  complex?: boolean;
  mat?: [number, number];
}

// 複素数の値を (実部, 虚部) の組でまとめて返す関数。
// 実部と虚部を別々の関数で計算すると、積や関数を重ねるたびに同じ計算が倍々に増えるので、まとめて計算する
export type PairEvaluator = (x: number, y: number, a: number[]) => C;
export type IvPair = [Iv, Iv];
export type IvPairEvaluator = (x: Iv, y: Iv, a: Iv[]) => IvPair;

export interface Compiled {
  // 成分ごとの関数。数なら1つ、複素数なら (実部, 虚部) の2つ、行列なら行優先で rows*cols 個
  fns: Evaluator[];
  cost: number;
  // 複素数のときだけある
  pair?: PairEvaluator;
  // rows >= 2 の行列（列ベクトル n×1 を含む）のときだけ [rows, cols] が入る
  mat?: [number, number];
}

// 区間版の成分ごとの関数。複素数のときは pair、行列のときは mat がつく
export type IvCompiled = IvEvaluator[] & { pair?: IvPairEvaluator; mat?: [number, number] };

interface Entry<F> {
  impls: F[];
  dim: number;
  cost: number;
  compiling: boolean;
  recursive: boolean;
  // 複素数を返す関数なら、(実部, 虚部) をまとめて返す実装
  pair?: F extends Evaluator ? PairEvaluator : IvPairEvaluator;
  complex?: boolean;
  mat?: [number, number];
}

// 形（shape）で「複素数」を表す値。数は 1、点は次元の数（2, 3, …）、行列（rows>=2）は -(rows*1000+cols)
export const COMPLEX = -2;
// その形が引数の配列で何個分の場所をとるか
export const slots = (d: number) => {
  if (d === COMPLEX) return 2;
  const dims = shapeDims(d);
  return dims ? dims[0] * dims[1] : d;
};

const withMat = <T extends object>(obj: T, mat?: [number, number]): T & { mat?: [number, number] } =>
  mat ? Object.assign(obj, { mat }) : obj;

const compiledShape = (c: { fns?: unknown[]; length?: number; pair?: unknown; mat?: [number, number] }): number => {
  if (c.pair) return COMPLEX;
  if (c.mat) return shapeFromDims(c.mat[0], c.mat[1]);
  return c.fns ? c.fns.length : (c.length ?? 1);
};

const compiledDims = (c: { fns?: unknown[]; length?: number; pair?: unknown; mat?: [number, number] }): [number, number] | null =>
  shapeDims(compiledShape(c));

const constIntNode = (n: Node): number | null => {
  if (n.k === 'num' && Number.isInteger(n.v)) return n.v;
  if (n.k === 'neg' && n.a.k === 'num' && Number.isInteger(n.a.v)) return -n.a.v;
  return null;
};

const fromPair = (pair: PairEvaluator, cost: number): Compiled => ({
  fns: [(x, y, a) => pair(x, y, a)[0], (x, y, a) => pair(x, y, a)[1]],
  cost,
  pair,
});

const fromIvPair = (pair: IvPairEvaluator): IvCompiled =>
  Object.assign([(x: Iv, y: Iv, a: Iv[]) => pair(x, y, a)[0], (x: Iv, y: Iv, a: Iv[]) => pair(x, y, a)[1]], { pair });

const IV_ZERO = iv.point(0);

const NO_ARGS: number[] = [];
const NO_IV_ARGS: Iv[] = [];

// 名前から引数を探す。同じ名前があれば内側（後から加わった方、∑ の添字など）を優先する
export function findParam(params: Param[], name: string): Param | undefined {
  for (let i = params.length - 1; i >= 0; i--) if (params[i].name === name) return params[i];
  return undefined;
}

// 引数の配列 a の長さ（新しい変数を追加するときの置き場所）
export function paramsSize(params: Param[]): number {
  return params.reduce((m, p) => Math.max(m, p.offset + p.dim), 0);
}

const withParam = (params: Param[], name: string): Param[] => [...params, { name, offset: paramsSize(params), dim: 1 }];

// ∑ の項の数の上限、∫ の分割数
const MAX_TERMS = 1_000_000;
const SIMPSON_N = 128;
// 数値微分の刻み（値の大きさに合わせて変える）
const DIFF_H = 1e-4;

// 引数の名前と形から、引数の置き場所を決める（複素数は 2 つ分、行列は rows*cols 個分）
export function layout(names: string[], dims: number[]): Param[] {
  let offset = 0;
  return names.map((name, i) => {
    const d = dims[i];
    const p: Param =
      d === COMPLEX
        ? { name, offset, dim: 2, complex: true }
        : isMatrixShape(d)
          ? { name, offset, dim: slots(d), mat: shapeDims(d)! }
          : { name, offset, dim: d };
    offset += slots(d);
    return p;
  });
}

const dimText = (d: number) => {
  if (d === 1) return '数';
  if (d === COMPLEX) return '複素数';
  if (isMatrixShape(d)) {
    const [r, c] = shapeDims(d)!;
    return `${r}×${c} 行列`;
  }
  return `${d} 次元の点`;
};

// 数と複素数を混ぜた形（数は複素数に広げる）。合わなければ null
function mergeShape(a: number, b: number): number | null {
  if (a === b) return a;
  if ((a === 1 && b === COMPLEX) || (a === COMPLEX && b === 1)) return COMPLEX;
  return null;
}

export class Compiler {
  private entries = new Map<string, Entry<Evaluator>>();
  private ivEntries = new Map<string, Entry<IvEvaluator>>();
  private varCache = new Map<string, Compiled>();
  private ivVarCache = new Map<string, IvCompiled>();
  private varsInProgress = new Set<string>();
  private shapeCache = new Map<string, number>();
  private depth = 0;
  private ivDepth = 0;

  constructor(
    readonly fns: Map<string, FnDef>,
    readonly vars: Map<string, VarDef>,
    readonly maxDepth = DEFAULT_MAX_DEPTH,
    // 許容誤差。比較でこれ以内のずれなら成り立つとみなす（0 なら丸め誤差だけ）
    readonly tolerance = 0,
    // 0^0 の値（既定は未定義 NaN。ユーザーが 0^0 = 1 等を定義できる）
    readonly zeroPowZero = NaN,
  ) {}

  // ---- 依存関係 ----

  // 式が x, y, t のどれに（定義を通じて間接的にでも）依存するか
  dependencies(node: Node, params: string[] = [], seen = new Set<string>()): Set<string> {
    const out = new Set<string>();
    const walkBody = (b: FnBody) => this.dependencies(b.body, b.params, seen).forEach((d) => out.add(d));
    const walk = (n: Node) => {
      switch (n.k) {
        case 'num':
          return;
        case 'var':
          if (params.includes(n.name)) return;
          if (n.name === 'x' || n.name === 'y' || n.name === 't' || (n.name === 'z' && !this.vars.has('z'))) out.add(n.name);
          else if (this.vars.has(n.name) && !seen.has(n.name)) {
            seen.add(n.name);
            this.dependencies(this.vars.get(n.name)!.body, [], seen).forEach((d) => out.add(d));
          }
          return;
        case 'apply': {
          (n.sub ?? []).forEach(walk);
          (n.args ?? []).forEach(walk);
          const key = fnKey(n.name, n.sub?.length ?? 0);
          const f = this.fns.get(key);
          if (f && !seen.has(key)) {
            seen.add(key);
            if (f.external?.animated) out.add('t');
            if (f.general) walkBody(f.general);
            f.cases.forEach(walkBody);
          } else if (!f && (!n.sub || (n.sub.length === 2 && !n.args))) {
            walk({ k: 'var', name: n.name });
          }
          return;
        }
        case 'bigop':
        case 'integral':
          walk(n.lo);
          walk(n.hi);
          this.dependencies(n.body, [...params, n.v], seen).forEach((d) => out.add(d));
          return;
        case 'deriv':
          if (n.order) walk(n.order);
          if (n.at) {
            walk(n.at);
            this.dependencies(n.body, [...params, n.v], seen).forEach((d) => out.add(d));
          } else {
            walk(n.body);
          }
          return;
        default:
          for (const c of childrenOf(n)) walk(c);
      }
    };
    walk(node);
    return out;
  }

  // 式が因果的入力信号（pointer(t), pressed(t) 等）を直接または間接に参照するか（高階関数単相化後にも伝播）
  usesLiveInput(node: Node, params: string[] = [], seen = new Set<string>()): boolean {
    const walkBody = (b: FnBody) => this.usesLiveInput(b.body, b.params, seen);
    const walk = (n: Node): boolean => {
      switch (n.k) {
        case 'num':
          return false;
        case 'var':
          if (params.includes(n.name)) return false;
          if (this.vars.has(n.name) && !seen.has('v:' + n.name)) {
            seen.add('v:' + n.name);
            return this.usesLiveInput(this.vars.get(n.name)!.body, [], seen);
          }
          return false;
        case 'apply': {
          if ((n.sub ?? []).some(walk) || (n.args ?? []).some(walk)) return true;
          const key = fnKey(n.name, n.sub?.length ?? 0);
          const f = this.fns.get(key);
          if (f) {
            if (f.external?.liveInput || f.ode?.usesLiveInput) return true;
            if (!seen.has('f:' + key)) {
              seen.add('f:' + key);
              if (f.general && walkBody(f.general)) return true;
              if (f.cases.some(walkBody)) return true;
            }
            return false;
          }
          if (!n.sub || (n.sub.length === 2 && !n.args)) return walk({ k: 'var', name: n.name });
          return false;
        }
        case 'bigop':
        case 'integral':
          return walk(n.lo) || walk(n.hi) || this.usesLiveInput(n.body, [...params, n.v], seen);
        case 'deriv':
          if (n.order && walk(n.order)) return true;
          if (n.at) return walk(n.at) || this.usesLiveInput(n.body, [...params, n.v], seen);
          return walk(n.body);
        default:
          return childrenOf(n).some(walk);
      }
    };
    return walk(node);
  }

  // 関数が引数だけで値が決まる（x, y, t に依存しない）か
  private isPure(def: FnDef): boolean {
    if (def.external || def.ode) return false;
    const bodies = [...(def.general ? [def.general] : []), ...def.cases];
    return bodies.every((b) => this.dependencies(b.body, b.params).size === 0);
  }

  // ---- 形（数か点か） ----

  // 式の値の次元。数なら 1、(a, b) なら 2。再帰の途中でまだ決まらないときは null
  shape(node: Node, params: Param[] = [], stack = new Set<string>()): number | null {
    switch (node.k) {
      case 'num':
        return 1;
      case 'var': {
        const p = findParam(params, node.name);
        if (p) return p.complex ? COMPLEX : p.mat ? shapeFromDims(p.mat[0], p.mat[1]) : p.dim;
        if (this.vars.has(node.name)) {
          if (stack.has('var:' + node.name)) return null;
          return this.shape(this.vars.get(node.name)!.body, [], new Set([...stack, 'var:' + node.name]));
        }
        if (this.isImaginaryUnit(node.name, params)) return COMPLEX;
        return 1;
      }
      case 'neg':
        return this.shape(node.a, params, stack);
      case 'matrix': {
        for (const row of node.rows) {
          for (const cell of row) {
            const s = this.shape(cell, params, stack);
            if (s !== null && s !== 1) throw new ShapeError('行列の要素には実数（スカラー）を書いてください');
          }
        }
        return shapeFromDims(node.rows.length, node.rows[0].length);
      }
      case 'transpose': {
        const unwrapped = this.rewriteUnparenTranspose(node, params);
        if (unwrapped) return this.shape(unwrapped, params, stack);
        const a = this.shape(node.a, params, stack);
        if (a === null) return null;
        if (a === COMPLEX) throw new ShapeError('複素数は転置できません');
        const dims = shapeDims(a);
        if (!dims) throw new ShapeError('転置できない式です');
        return shapeFromDims(dims[1], dims[0]);
      }
      case 'matIndex': {
        const a = this.shape(node.a, params, stack);
        if (a === COMPLEX) throw new ShapeError('複素数の実部・虚部は Re z、Im z で取り出してください');
        if (a === 1) throw new ShapeError('数には添字をつけられません');
        const r = this.shape(node.row, params, stack);
        const c = this.shape(node.col, params, stack);
        if ((r !== null && r !== 1) || (c !== null && c !== 1)) throw new ShapeError('行列の添字には実数を書いてください');
        return 1;
      }
      case 'bin': {
        const a = this.shape(node.a, params, stack);
        const b = this.shape(node.b, params, stack);
        // 複素数を含む計算: 相手は数か複素数でなければならず、結果は複素数
        if (a === COMPLEX || b === COMPLEX) {
          const other = a === COMPLEX ? b : a;
          if (other !== null && other !== 1 && other !== COMPLEX) {
            const verb = { '+': '足せません', '-': '引けません', '*': '掛けられません', '/': '割れません', '^': '累乗にできません' }[node.op];
            throw new ShapeError(`複素数と${dimText(other)}は${verb}`);
          }
          return COMPLEX;
        }
        switch (node.op) {
          case '+':
          case '-':
            if (a !== null && b !== null && a !== b) {
              throw new ShapeError(`${dimText(a)}と${dimText(b)}は${node.op === '+' ? '足せません' : '引けません'}`);
            }
            return a ?? b;
          case '*':
            if (a === null || b === null) return a === 1 ? b : b === 1 ? a : null;
            if (a === 1) return b;
            if (b === 1) return a;
            if (!isMatrixShape(a) && !isMatrixShape(b)) {
              if (a !== b) throw new ShapeError(`${dimText(a)}と${dimText(b)}は掛けられません`);
              if (node.implicit) {
                throw new ShapeError('ベクトルどうしの内積には * または \\cdot を書いてください');
              }
              return 1; // タプル（ベクトル）同士の内積
            }
            {
              const [ra, ca] = shapeDims(a)!;
              let [rb, cb] = shapeDims(b)!;
              // 行列 A とタプル (x, y) の積 A(x, y) は、タプルを列ベクトルとして扱う
              if (isMatrixShape(a) && !isMatrixShape(b) && rb === 1 && ca === cb) {
                rb = cb;
                cb = 1;
              }
              if (ca !== rb) {
                throw new ShapeError(`${ra}×${ca} 行列と ${rb}×${cb} 行列は掛けられません（列数 ${ca} と行数 ${rb} が一致しません）`);
              }
              return shapeFromDims(ra, cb);
            }
          case '/':
            if (b !== null && b !== 1) throw new ShapeError(isMatrixShape(b) ? '行列で割ることはできません（逆行列 A^{-1} を使ってください）' : '点で割ることはできません');
            return a;
          case '^':
            if (a !== null && isMatrixShape(a)) {
              const [ra, ca] = shapeDims(a)!;
              if (ra !== ca) throw new ShapeError(`非正方行列（${ra}×${ca}）の逆行列・累乗はできません`);
              if (b !== null && b !== 1) throw new ShapeError('行列の指数には整数を書いてください');
              return a;
            }
            if ((a !== null && a !== 1) || (b !== null && b !== 1)) throw new ShapeError('点の累乗はできません');
            return 1;
        }
        return null;
      }
      case 'call': {
        // exp(z) などは複素数を返す。|z|、Re z、Im z、arg z は実数
        if (node.name in COMPLEX_FNS && node.args.length === 1 && this.shape(node.args[0], params, stack) === COMPLEX) return COMPLEX;
        if ((node.name === 'det' || node.name === 'tr') && node.args.length === 1) {
          const a = this.shape(node.args[0], params, stack);
          if (a === COMPLEX) throw new ShapeError(`${node.name} には複素数を使えません`);
          if (a !== null) {
            const [r, c] = shapeDims(a)!;
            if (r !== c) throw new ShapeError(`${node.name} は正方行列にだけ使えます（${r}×${c} 行列が来ました）`);
          }
          return 1;
        }
        if (node.name === 'abs' && node.args.length === 1) {
          const a = this.shape(node.args[0], params, stack);
          if (a !== null && isMatrixShape(a)) {
            const [r, c] = shapeDims(a)!;
            if (r !== c && c !== 1) throw new ShapeError(`行列式は正方行列にだけ使えます（${r}×${c} 行列が来ました）`);
          }
          return 1;
        }
        return 1;
      }
      case 'member':
        return 1;
      case 'tuple':
        return node.items.length;
      case 'piecewise': {
        const dims = [...node.branches.map((b) => b.value), ...(node.otherwise ? [node.otherwise] : [])]
          .map((v) => this.shape(v, params, stack))
          .filter((d): d is number => d !== null);
        if (dims.length === 0) return null;
        return dims.reduce((s, d) => {
          const m = mergeShape(s, d);
          if (m === null) throw new ShapeError('条件分岐の枝ごとに、数か点か（次元）が違います');
          return m;
        });
      }
      case 'apply': {
        const r = this.resolveApply(node, params);
        if (r.kind === 'multiply') return this.shape(r.node, params, stack);
        if (r.kind === 'matIndex') return this.shape({ k: 'matIndex', a: r.target, row: r.row, col: r.col }, params, stack);
        const argDims = r.args.map((a) => this.shape(a, params, stack));
        if (argDims.some((d) => d === null)) return null;
        return this.fnShape(r.key, argDims as number[], stack);
      }
      case 'bigop': {
        const body = this.shape(node.body, withParam(params, node.v), stack);
        return node.op === 'prod' && body !== COMPLEX ? 1 : body;
      }
      case 'integral':
        return this.shape(node.body, withParam(params, node.v), stack);
      case 'deriv':
        return this.shape(node.body, node.at ? withParam(params, node.v) : params, stack);
      case 'lambda':
      case 'compose':
        throw new CompileError('関数値そのものは数値として評価できません（引数をつけて呼び出してください）');
      case 'callExpr':
        return this.shape(node.callee, params, stack);
    }
  }

  // 関数の戻り値の次元（引数の次元ごとに決まる）
  fnShape(key: string, argDims: number[], stack = new Set<string>()): number | null {
    const sig = `${key}|${argDims.join(',')}`;
    const cached = this.shapeCache.get(sig);
    if (cached !== undefined) return cached;
    if (stack.has(sig)) return null;
    const def = this.fns.get(key)!;
    if (def.external) {
      this.shapeCache.set(sig, def.external.returnDim);
      return def.external.returnDim;
    }
    if (def.ode) {
      this.shapeCache.set(sig, def.ode.returnShape);
      return def.ode.returnShape;
    }
    const inner = new Set([...stack, sig]);
    const bodies = [...(def.general ? [def.general] : []), ...def.cases];
    const dims = bodies
      .map((b) => this.shape(b.body, layout(b.params, argDims), inner))
      .filter((d): d is number => d !== null);
    if (dims.length === 0) return null;
    // 行ごとに数と複素数が混ざっていれば複素数（z_0 = 0、z_n = z_{n-1}^2 + c など）
    const merged = dims.reduce((s, d) => {
      const m = mergeShape(s, d);
      if (m === null) throw new ShapeError(`${displayName(def)} の行ごとに、数か点か（次元）が違います`);
      return m;
    });
    this.shapeCache.set(sig, merged);
    return merged;
  }

  private argDimsOf(def: FnDef, args: Node[], params: Param[]): number[] {
    const dims = args.map((a) => this.shape(a, params));
    if (dims.some((d) => d === null)) throw new ShapeError(`${displayName(def)} の引数の形が決まりません`);
    // 添字は数でなければならない（初期値と比べるため）
    if (dims.slice(0, def.subCount).some((d) => d !== 1)) throw new ShapeError('添字には実数を書いてください（点や複素数は使えません）');
    return dims as number[];
  }

  // 名前が有限の列（b_n = 1, 2, …, 10）なら、その項の数。変数として定義されていればそちらが優先
  listLength(name: string): number | null {
    if (this.vars.has(name)) return null;
    return this.fns.get(fnKey(name, 1))?.length ?? null;
  }

  // len(…) の値: 有限の列なら項の数、点なら成分の数
  // |b| が有限列の長さ（濃度）として評価できるならその要素数を返す。そうでなければ null
  finiteListLength(arg: Node, params: Param[]): number | null {
    if (arg.k === 'var' && !findParam(params, arg.name)) {
      return this.listLength(arg.name);
    }
    return null;
  }

  // i が虚数単位か。引数（∑ の添字など）や自分で定義した変数 i があれば、そちらが優先
  isImaginaryUnit(name: string, params: Param[]): boolean {
    return name === 'i' && !findParam(params, name) && !this.vars.has(name) && !this.fns.has(name);
  }

  // ---- 数値版 ----

  private variable(name: string): Compiled {
    const cached = this.varCache.get(name);
    if (cached) return cached;
    if (this.varsInProgress.has(name)) throw new CompileError(`"${name}" の定義が循環しています`);
    this.varsInProgress.add(name);
    try {
      const body = this.vars.get(name)!.body;
      const raw = this.compile(body, []);
      const deps = this.dependencies(body, []);
      let c = raw;
      // x, y に依存しない変数（定数または t のみの式）は、同じ clock.t のあいだ値を 1 回だけ計算して使い回す
      if (!deps.has('x') && !deps.has('y')) {
        if (raw.pair) {
          const pairFn = raw.pair;
          let lastT = NaN;
          let lastVal: [number, number] = [NaN, NaN];
          const evalPair = (): [number, number] => {
            const t = clock.t;
            if (t !== lastT) {
              lastVal = pairFn(NaN, NaN, NO_ARGS);
              lastT = t;
            }
            return lastVal;
          };
          c = {
            fns: [() => evalPair()[0], () => evalPair()[1]],
            pair: () => evalPair(),
            cost: 1,
          };
        } else {
          const srcFns = raw.fns;
          const dim = srcFns.length;
          let lastT = NaN;
          const lastVals = new Array<number>(dim);
          const sync = () => {
            const t = clock.t;
            if (t !== lastT) {
              for (let i = 0; i < dim; i++) lastVals[i] = srcFns[i](NaN, NaN, NO_ARGS);
              lastT = t;
            }
          };
          c = {
            fns: srcFns.map((_, i) => () => {
              sync();
              return lastVals[i];
            }),
            cost: 1,
            ...(raw.mat ? { mat: raw.mat } : {}),
          };
        }
      }
      this.varCache.set(name, c);
      return c;
    } finally {
      this.varsInProgress.delete(name);
    }
  }

  // 関数の本体をコンパイルする。再帰呼び出しのときは、まだ中身のない入れ物を返す
  fnEntry(key: string, argDims: number[]): Entry<Evaluator> {
    const sig = `${key}|${argDims.join(',')}`;
    const existing = this.entries.get(sig);
    if (existing) {
      if (existing.compiling) existing.recursive = true;
      return existing;
    }
    const def = this.fns.get(key)!;
    if (def.external) {
      const ext = def.external;
      const e: Entry<Evaluator> = {
        impls: Array.from({ length: ext.returnDim }, (_, comp): Evaluator => (_x, _y, a) => ext.evalComp(comp, a)),
        dim: ext.returnDim,
        cost: 4,
        compiling: false,
        recursive: false,
        complex: false,
      };
      this.entries.set(sig, e);
      return e;
    }
    if (def.ode) {
      if (argDims.length !== 1 || argDims[0] !== 1) {
        throw new ShapeError(`${displayName(def)} の引数（時刻）には実数を渡してください`);
      }
      const { solver, offset, returnShape } = def.ode;
      const complex = returnShape === COMPLEX;
      const mat = isMatrixShape(returnShape) ? shapeDims(returnShape)! : undefined;
      const dim = slots(returnShape);
      const e: Entry<Evaluator> = complex
        ? {
            impls: [
              (_x, _y, a) => solver.evalComp(offset, a[0]),
              (_x, _y, a) => solver.evalComp(offset + 1, a[0]),
            ],
            pair: (_x, _y, a) => {
              const st = solver.evalAt(a[0]);
              return st ? [st[offset], st[offset + 1]] : [NaN, NaN];
            },
            dim: 2,
            cost: 6,
            compiling: false,
            recursive: false,
            complex: true,
          }
        : {
            impls: Array.from({ length: dim }, (_, comp): Evaluator => (_x, _y, a) => solver.evalComp(offset + comp, a[0])),
            dim,
            cost: 6,
            compiling: false,
            recursive: false,
            complex: false,
            ...(mat ? { mat } : {}),
          };
      this.entries.set(sig, e);
      return e;
    }
    const shape = this.fnShape(key, argDims);
    if (shape === null) throw new CompileError(`${displayName(def)} は止まる場合（初期値や条件分岐の枝）がないため、値の形が決まりません`);
    const complex = shape === COMPLEX;
    const mat = isMatrixShape(shape) ? shapeDims(shape)! : undefined;
    const dim = slots(shape);
    const e: Entry<Evaluator> = { impls: [], dim, cost: 0, compiling: true, recursive: false, complex, ...(mat ? { mat } : {}) };
    this.entries.set(sig, e);

    const general = def.general ? this.compile(def.general.body, layout(def.general.params, argDims)) : null;
    const cases = def.cases.map((c) => ({ key: c.key, ...this.compile(c.body, layout(c.params, argDims)) }));
    e.cost = Math.max(general?.cost ?? 0, ...cases.map((c) => c.cost));
    const n = def.subCount;
    // 添字が初期値の行の添字と一致するか
    const hits = (a: number[], key: number[]) => {
      for (let i = 0; i < n; i++) if (a[i] !== key[i]) return false;
      return true;
    };

    if (complex) {
      // 複素数を返す関数。行によっては数のこともあるので、すべて (実部, 虚部) の組にそろえる
      const g = general ? this.toPair(general) : null;
      const cs = cases.map((c) => ({ key: c.key, pair: this.toPair(c) }));
      e.pair =
        cs.length === 0
          ? g!
          : (x, y, a) => {
              for (const c of cs) if (hits(a, c.key)) return c.pair(x, y, a);
              return g ? g(x, y, a) : [NaN, NaN];
            };
      // 成分ごとの実装は、あとで再帰やメモで包んだ e.pair を使うように、その場で読む
      e.impls = [0, 1].map((comp): Evaluator => (x, y, a) => e.pair!(x, y, a)[comp]);
    } else {
      for (let comp = 0; comp < dim; comp++) {
        let impl: Evaluator;
        const g = general?.fns[comp] ?? null;
        if (cases.length === 0) {
          impl = g!;
        } else {
          const cs = cases.map((c) => ({ key: c.key, fn: c.fns[comp] }));
          impl = (x, y, a) => {
            for (const c of cs) if (hits(a, c.key)) return c.fn(x, y, a);
            return g ? g(x, y, a) : NaN;
          };
        }
        e.impls.push(impl);
      }
    }

    if (e.recursive) {
      const pure = this.isPure(def);
      const guard = <T,>(inner: (x: number, y: number, a: number[]) => T) => (x: number, y: number, a: number[]): T => {
        if (++this.depth > this.maxDepth) {
          this.depth--;
          throw new RecursionError(`${displayName(def)} の再帰が深すぎます（上限 ${this.maxDepth} 段）`);
        }
        try {
          return inner(x, y, a);
        } catch (err) {
          // 上限より先にブラウザのスタックが尽きた場合も、同じエラーにそろえる
          if (err instanceof RangeError) {
            throw new RecursionError(`${displayName(def)} の再帰が深すぎます（ブラウザの上限に達しました）`);
          }
          throw err;
        } finally {
          this.depth--;
        }
      };
      if (complex) {
        let p: PairEvaluator = guard(e.pair!);
        if (pure) {
          const memo = new ArgMemo<C>(def.subCount === 1 ? 1 : 0);
          const inner = p;
          p = (x, y, a) => {
            let v = memo.get(a);
            if (v === undefined) {
              v = inner(x, y, a);
              memo.set(a, v);
            }
            return v;
          };
        }
        const loop = this.recurrenceLoop(def, argDims, shape, pure);
        if (loop) {
          const recursive = p;
          p = (x, y, a) => (loop(x, y, a) as C | null) ?? recursive(x, y, a);
        }
        e.pair = p;
        e.compiling = false;
        return e;
      }
      const guarded = e.impls.map((inner) => guard(inner));
      if (!pure) {
        e.impls = guarded;
      } else {
        // 数列のように引数だけで決まる関数は、計算した値を覚えておく。
        // 点を返す関数は、どれか1つの成分を聞かれたときに全成分を計算して、まとめて覚える
        // （z_n(c).x と z_n(c).y が、同じ再帰をそれぞれやり直さないように）
        const memo = new ArgMemo<number[]>(def.subCount === 1 ? 1 : 0);
        const all = (x: number, y: number, a: number[]): number[] => {
          let v = memo.get(a);
          if (v === undefined) {
            v = guarded.map((g) => g(x, y, a));
            memo.set(a, v);
          }
          return v;
        };
        e.impls = guarded.map((_, comp): Evaluator => (x, y, a) => all(x, y, a)[comp]);
      }
      const loop = this.recurrenceLoop(def, argDims, shape, pure);
      if (loop) {
        // 漸化式の形なら、ループで計算する（使えない添字のときだけ、上の再帰で計算する）
        const recursive = e.impls;
        e.impls = recursive.map((r, comp): Evaluator => (x, y, a) => {
          const v = loop(x, y, a);
          return v ? v[comp] : r(x, y, a);
        });
      }
    }
    e.compiling = false;
    return e;
  }

  // 漸化式 z_n(c) = f(z_{n-1}(c)) を、初期値から n まで順に計算する関数を作る。
  // 添字が整数で初期値の添字以上のときに全成分の値を返し、それ以外は null（再帰で計算させる）。
  // 引数だけで決まる関数なら、直前の引数と同じときは前の結果を返す（z_n(c).x と .y を続けて聞かれるため）
  private recurrenceLoop(def: FnDef, argDims: number[], shape: number, pure: boolean) {
    const rec = findRecurrence(def);
    if (!rec) return null;
    let step: Compiled;
    let base: Compiled;
    const params = layout(rec.params, argDims);
    const size = paramsSize(params);
    const dim = slots(shape);
    try {
      step = this.compile(rec.step, [...params, { name: PREV, offset: size, dim, complex: shape === COMPLEX }]);
      base = this.compile(rec.base.body, layout(rec.base.params, argDims));
      if (shape === COMPLEX) {
        // 複素数の漸化式は (実部, 虚部) の組で計算する（初期値が数でもよい）
        const sp = this.toPair(step);
        const bp = this.toPair(base);
        step = fromPair(sp, step.cost);
        base = fromPair(bp, base.cost);
      }
    } catch {
      return null;
    }
    if (step.fns.length !== dim || base.fns.length !== dim) return null;
    if (step.pair && base.pair) return this.complexLoop(rec, size, step.pair, base.pair, pure);
    const sf = step.fns;
    const bf = base.fns;
    let lastArgs: number[] | null = null;
    let last: number[] = [];
    return (x: number, y: number, a: number[]): number[] | null => {
      const n = a[0];
      if (!(n === Math.floor(n) && n >= rec.start && n - rec.start <= MAX_TERMS)) return null;
      if (pure && lastArgs !== null && sameArgs(lastArgs, a)) return last;
      // 引数の後ろに、1つ前の項の置き場所をつけた配列。初期値は添字を初期値の添字にして計算する
      const buf = a.slice();
      buf[0] = rec.start;
      const cur = bf.map((f) => f(x, y, buf));
      const next = new Array<number>(dim);
      for (let k = rec.start + 1; k <= n; k++) {
        buf[0] = k;
        for (let i = 0; i < dim; i++) buf[size + i] = cur[i];
        for (let i = 0; i < dim; i++) next[i] = sf[i](x, y, buf);
        for (let i = 0; i < dim; i++) cur[i] = next[i];
      }
      counters.calls += n - rec.start + 1;
      if (pure) {
        lastArgs = a.slice();
        last = cur;
      }
      return cur;
    };
  }

  // recurrenceLoop の複素数版。z_{n-1} を (実部, 虚部) の組のまま次の項へ渡す
  private complexLoop(rec: Recurrence, size: number, step: PairEvaluator, base: PairEvaluator, pure: boolean) {
    let lastArgs: number[] | null = null;
    let last: C = [NaN, NaN];
    return (x: number, y: number, a: number[]): C | null => {
      const n = a[0];
      if (!(n === Math.floor(n) && n >= rec.start && n - rec.start <= MAX_TERMS)) return null;
      if (pure && lastArgs !== null && sameArgs(lastArgs, a)) return last;
      const buf = a.slice();
      buf[0] = rec.start;
      let cur = base(x, y, buf);
      for (let k = rec.start + 1; k <= n; k++) {
        buf[0] = k;
        buf[size] = cur[0];
        buf[size + 1] = cur[1];
        cur = step(x, y, buf);
      }
      counters.calls += n - rec.start + 1;
      if (pure) {
        lastArgs = a.slice();
        last = cur;
      }
      return cur;
    };
  }

  // 数（実数1つ）でなければならない場所
  compileScalar(node: Node, params: Param[], what = 'ここ'): { fn: Evaluator; cost: number } {
    const c = this.compile(node, params);
    if (c.pair) throw new ShapeError(`${what}には実数が必要です（複素数が来ました。Re、Im、|…| で実数にできます）`);
    if (c.fns.length !== 1) throw new ShapeError(`${what}には数が必要です（${dimText(compiledShape(c))}が来ました）`);
    return { fn: c.fns[0], cost: c.cost };
  }

  // A (x, y)^\top のように、関数でない変数 A の直後に (x, y)^\top が来たときは A * ((x, y)^\top) に解釈する
  rewriteUnparenTranspose(node: Extract<Node, { k: 'transpose' }>, params: Param[]): Node | null {
    if (node.paren || node.a.k !== 'apply' || node.a.sub || !node.a.args) return null;
    const r = this.resolveApply(node.a, params);
    if (r.kind !== 'multiply') return null;
    const b: Node = node.a.args.length === 1 ? node.a.args[0] : { k: 'tuple', items: node.a.args };
    return { k: 'bin', op: '*', a: { k: 'var', name: node.a.name }, b: { k: 'transpose', a: b, paren: true } };
  }

  // 数か複素数を (実部, 虚部) の組を返す関数にする。数は虚部 0 の複素数に広げる
  private toPair(c: Compiled, what = 'ここ'): PairEvaluator {
    if (c.pair) return c.pair;
    if (c.fns.length !== 1) throw new ShapeError(`${what}に${dimText(c.fns.length)}は使えません（数か複素数が必要です）`);
    const f = c.fns[0];
    return (x, y, a) => [f(x, y, a), 0];
  }

  // 複素数を含む二項演算（片方は数でもよい）
  private complexBin(op: '+' | '-' | '*' | '/' | '^', a: Compiled, b: Compiled): Compiled {
    const pa = this.toPair(a);
    const pb = this.toPair(b);
    const cost = a.cost + b.cost;
    switch (op) {
      case '+':
        return fromPair((x, y, p) => cadd(pa(x, y, p), pb(x, y, p)), cost + COMPLEX_COST.add);
      case '-':
        return fromPair((x, y, p) => csub(pa(x, y, p), pb(x, y, p)), cost + COMPLEX_COST.add);
      case '*':
        // 数 × 複素数は、それぞれの成分を定数倍するだけ
        if (!a.pair) {
          const k = a.fns[0];
          return fromPair((x, y, p) => {
            const s = k(x, y, p);
            const v = pb(x, y, p);
            return [s * v[0], s * v[1]];
          }, cost + 2);
        }
        if (!b.pair) {
          const k = b.fns[0];
          return fromPair((x, y, p) => {
            const s = k(x, y, p);
            const v = pa(x, y, p);
            return [s * v[0], s * v[1]];
          }, cost + 2);
        }
        return fromPair((x, y, p) => cmul(pa(x, y, p), pb(x, y, p)), cost + COMPLEX_COST.mul);
      case '/':
        return fromPair((x, y, p) => cdiv(pa(x, y, p), pb(x, y, p)), cost + COMPLEX_COST.div);
      case '^': {
        const z00 = this.zeroPowZero;
        return fromPair((x, y, p) => cpow(pa(x, y, p), pb(x, y, p), z00), cost + COMPLEX_COST.fn);
      }
    }
  }

  compile(node: Node, params: Param[]): Compiled {
    const one = (fn: Evaluator, cost = 0): Compiled => ({ fns: [fn], cost });
    switch (node.k) {
      case 'num': {
        const v = node.v;
        return one(() => v);
      }

      case 'var': {
        const p = findParam(params, node.name);
        if (p?.complex) {
          const o = p.offset;
          return fromPair((_x, _y, a) => [a[o], a[o + 1]], 0);
        }
        if (p) {
          return {
            fns: Array.from({ length: p.dim }, (_, i) => (_x: number, _y: number, a: number[]) => a[p.offset + i]),
            cost: 0,
            ...(p.mat ? { mat: p.mat } : {}),
          };
        }
        if (node.name === 'x') return one((x) => x);
        if (node.name === 'y') return one((_x, y) => y);
        if (node.name === 't') return one(() => clock.t);
        if (node.name in CONSTANTS) {
          const v = CONSTANTS[node.name];
          return one(() => v);
        }
        if (this.vars.has(node.name)) {
          const v = this.variable(node.name);
          if (v.pair) {
            const vp = v.pair;
            return fromPair((x, y) => vp(x, y, NO_ARGS), v.cost);
          }
          return {
            fns: v.fns.map((f) => (x: number, y: number) => f(x, y, NO_ARGS)),
            cost: v.cost,
            ...(v.mat ? { mat: v.mat } : {}),
          };
        }
        if (this.isImaginaryUnit(node.name, params)) {
          const unit: C = [0, 1];
          return fromPair(() => unit, 0);
        }
        // 列の名前だけを定義の中などに書いたとき
        if (this.listLength(node.name) !== null) {
          throw new CompileError(
            `${node.name} は列です。項は ${node.name}_n のように添字で取り出してください（式の行に ${node.name} だけ書くと、全部の項で描けます）`,
          );
        }
        if (this.fns.has(node.name)) throw new CompileError(`"${node.name}" は関数です。${node.name}(…) のように呼んでください`);
        throw new CompileError(`"${node.name}" が定義されていません`);
      }

      case 'neg': {
        const a = this.compile(node.a, params);
        if (a.pair) {
          const pa = a.pair;
          return fromPair((x, y, p) => {
            const v = pa(x, y, p);
            return [-v[0], -v[1]];
          }, a.cost + 2);
        }
        return {
          fns: a.fns.map((f) => (x: number, y: number, p: number[]) => -f(x, y, p)),
          cost: a.cost + a.fns.length,
          ...(a.mat ? { mat: a.mat } : {}),
        };
      }

      case 'matrix': {
        const rows = node.rows.length;
        const cols = node.rows[0].length;
        const fns: Evaluator[] = [];
        let cost = 0;
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const cell = this.compileScalar(node.rows[r][c], params, `行列の (${r + 1}, ${c + 1}) 成分`);
            fns.push(cell.fn);
            cost += cell.cost;
          }
        }
        return rows >= 2 ? { fns, cost, mat: [rows, cols] } : { fns, cost };
      }

      case 'transpose': {
        const unwrapped = this.rewriteUnparenTranspose(node, params);
        if (unwrapped) return this.compile(unwrapped, params);
        const a = this.compile(node.a, params);
        if (a.pair) throw new ShapeError('複素数は転置できません');
        const [rows, cols] = compiledDims(a)!;
        const fns = new Array<Evaluator>(rows * cols);
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            fns[c * rows + r] = a.fns[r * cols + c];
          }
        }
        return cols >= 2 ? { fns, cost: a.cost, mat: [cols, rows] } : { fns, cost: a.cost };
      }

      case 'matIndex': {
        const a = this.compile(node.a, params);
        if (a.pair) throw new ShapeError('複素数の実部・虚部は Re z、Im z で取り出してください');
        const [rows, cols] = compiledDims(a)!;
        if (rows === 1 && cols === 1) throw new ShapeError('数には添字をつけられません');
        const cr = constIntNode(foldConstants(node.row));
        const cc = constIntNode(foldConstants(node.col));
        if (cr !== null && cc !== null) {
          const f = cr >= 1 && cr <= rows && cc >= 1 && cc <= cols ? a.fns[(cr - 1) * cols + (cc - 1)] : () => NaN;
          return one(f, a.cost);
        }
        const rf = this.compileScalar(node.row, params, '行の添字');
        const cf = this.compileScalar(node.col, params, '列の添字');
        const fs = a.fns;
        return one((x, y, p) => {
          const r = rf.fn(x, y, p);
          const c = cf.fn(x, y, p);
          if (r >= 1 && r <= rows && r === Math.floor(r) && c >= 1 && c <= cols && c === Math.floor(c)) {
            return fs[(r - 1) * cols + (c - 1)](x, y, p);
          }
          return NaN;
        }, a.cost + rf.cost + cf.cost + 4);
      }

      case 'bin': {
        const a = this.compile(node.a, params);
        const b = this.compile(node.b, params);
        if (a.pair || b.pair) {
          // 複素数と点・行列は混ぜられない
          const other = a.pair ? b : a;
          if (!other.pair && other.fns.length !== 1) {
            const verb = { '+': '足せません', '-': '引けません', '*': '掛けられません', '/': '割れません', '^': '累乗にできません' }[node.op];
            throw new ShapeError(`複素数と${dimText(compiledShape(other))}は${verb}`);
          }
          return this.complexBin(node.op, a, b);
        }
        const [sa, sb] = [compiledShape(a), compiledShape(b)];
        const [da, db] = [a.fns.length, b.fns.length];
        const cost = a.cost + b.cost;
        switch (node.op) {
          case '+':
          case '-': {
            if (sa !== sb) throw new ShapeError(`${dimText(sa)}と${dimText(sb)}は${node.op === '+' ? '足せません' : '引けません'}`);
            const fns = a.fns.map((fa, i) => {
              const fb = b.fns[i];
              return node.op === '+'
                ? (x: number, y: number, p: number[]) => fa(x, y, p) + fb(x, y, p)
                : (x: number, y: number, p: number[]) => fa(x, y, p) - fb(x, y, p);
            });
            return { fns, cost: cost + da, ...(a.mat ? { mat: a.mat } : {}) };
          }
          case '*': {
            if (sa === 1 && sb === 1) {
              const [fa, fb] = [a.fns[0], b.fns[0]];
              return one((x, y, p) => fa(x, y, p) * fb(x, y, p), cost + 1);
            }
            if (sa === 1 || sb === 1) {
              // 数 × 点/行列: 各成分を定数倍
              const [k, v] = sa === 1 ? [a.fns[0], b] : [b.fns[0], a];
              return {
                fns: v.fns.map((f) => (x: number, y: number, p: number[]) => k(x, y, p) * f(x, y, p)),
                cost: cost + v.fns.length,
                ...(v.mat ? { mat: v.mat } : {}),
              };
            }
            if (!a.mat && !b.mat) {
              if (da !== db) throw new ShapeError(`${dimText(da)}と${dimText(db)}は掛けられません`);
              if (node.implicit) {
                throw new ShapeError('ベクトルどうしの内積には * または \\cdot を書いてください');
              }
              // タプル（ベクトル）同士の内積
              const [fa, fb] = [a.fns, b.fns];
              return one((x, y, p) => {
                let s = 0;
                for (let i = 0; i < fa.length; i++) s += fa[i](x, y, p) * fb[i](x, y, p);
                return s;
              }, cost + 2 * da);
            }
            // 行列積（rows >= 2 を少なくとも片方に含む）。A(x, y) はタプルを列ベクトルとして扱う
            const [ra, ca] = compiledDims(a)!;
            let [rb, cb] = compiledDims(b)!;
            if (a.mat && !b.mat && rb === 1 && ca === cb) {
              rb = cb;
              cb = 1;
            }
            if (ca !== rb) {
              throw new ShapeError(`${ra}×${ca} 行列と ${rb}×${cb} 行列は掛けられません（列数 ${ca} と行数 ${rb} が一致しません）`);
            }
            const fa = a.fns;
            const fb = b.fns;
            const fns: Evaluator[] = [];
            for (let r = 0; r < ra; r++) {
              const ro = r * ca;
              for (let c = 0; c < cb; c++) {
                fns.push((x, y, p) => {
                  let s = 0;
                  for (let j = 0; j < ca; j++) s += fa[ro + j](x, y, p) * fb[j * cb + c](x, y, p);
                  return s;
                });
              }
            }
            return ra >= 2
              ? { fns, cost: cost + 2 * ra * ca * cb, mat: [ra, cb] }
              : { fns, cost: cost + 2 * ra * ca * cb };
          }
          case '/': {
            if (sb !== 1) throw new ShapeError(b.mat ? '行列で割ることはできません（逆行列 A^{-1} を使ってください）' : '点で割ることはできません');
            const fb = b.fns[0];
            return {
              fns: a.fns.map((fa) => (x: number, y: number, p: number[]) => fa(x, y, p) / fb(x, y, p)),
              cost: cost + da,
              ...(a.mat ? { mat: a.mat } : {}),
            };
          }
          case '^': {
            if (a.mat) {
              const [ra, ca] = a.mat;
              if (ra !== ca) throw new ShapeError(`非正方行列（${ra}×${ca}）の逆行列・累乗はできません`);
              if (sb !== 1) throw new ShapeError('行列の指数には整数を書いてください');
              const fa = a.fns;
              const fb = b.fns[0];
              const constExp = constIntNode(foldConstants(node.b));
              const evalMat = (x: number, y: number, p: number[]): number[] => {
                const vals = new Array<number>(fa.length);
                for (let i = 0; i < fa.length; i++) vals[i] = fa[i](x, y, p);
                if (constExp === -1) return matInv(vals, ra);
                if (constExp !== null) return matPow(vals, ra, constExp);
                return matPow(vals, ra, fb(x, y, p));
              };
              const fns = Array.from({ length: ra * ra }, (_, idx): Evaluator => (x, y, p) => evalMat(x, y, p)[idx]);
              return { fns, cost: cost + ra * ra * ra * 2, mat: [ra, ra] };
            }
            if (da !== 1 || db !== 1) throw new ShapeError('点の累乗はできません');
            const [fa, fb] = [a.fns[0], b.fns[0]];
            const z00 = this.zeroPowZero;
            return one((x, y, p) => pow(fa(x, y, p), fb(x, y, p), z00), cost + 8);
          }
        }
        break;
      }

      case 'call': {
        // |b|: 有限の列の項の数（濃度）
        if (node.name === 'abs' && node.args.length === 1) {
          const listLen = this.finiteListLength(node.args[0], params);
          if (listLen !== null) return one(() => listLen);
        }
        const b = BUILTINS[node.name];
        if (!b) throw new CompileError(`"${node.name}" はこの場所では使えません`);
        const args = node.args.map((a) => this.compile(a, params));
        // 複素数を受け取る関数: exp・ln・sqrt・sin などは複素数を、|z|・Re・Im・arg は実数を返す
        if (args.some((a) => a.pair)) {
          if (args.length !== 1) throw new ShapeError(`${node.name} には複素数を使えません`);
          const pa = args[0].pair!;
          const cost = args[0].cost + COMPLEX_COST.fn;
          if (node.name in COMPLEX_FNS) {
            const f = COMPLEX_FNS[node.name];
            return fromPair((x, y, p) => f(pa(x, y, p)), cost);
          }
          if (node.name in COMPLEX_TO_REAL) {
            const f = COMPLEX_TO_REAL[node.name];
            return one((x, y, p) => f(pa(x, y, p)), cost);
          }
          throw new ShapeError(`${node.name} には複素数を使えません`);
        }
        // det(A) / tr(A)
        if ((node.name === 'det' || node.name === 'tr') && args.length === 1) {
          const a0 = args[0];
          const [r, c] = compiledDims(a0)!;
          if (r !== c) throw new ShapeError(`${node.name} は正方行列にだけ使えます（${r}×${c} 行列が来ました）`);
          if (r === 1) return one(a0.fns[0], a0.cost);
          const fs = a0.fns;
          if (node.name === 'tr') {
            return one((x, y, p) => {
              let s = 0;
              for (let i = 0; i < r; i++) s += fs[i * r + i](x, y, p);
              return s;
            }, a0.cost + r);
          }
          return one((x, y, p) => {
            const vals = new Array<number>(fs.length);
            for (let i = 0; i < fs.length; i++) vals[i] = fs[i](x, y, p);
            return matDet(vals, r);
          }, a0.cost + r * r * r);
        }
        // |A| は正方行列なら行列式、点・列ベクトルなら長さ（ノルム）
        if (node.name === 'abs' && args.length === 1 && args[0].fns.length > 1) {
          const a0 = args[0];
          if (a0.mat && a0.mat[1] !== 1) {
            const [r, c] = a0.mat;
            if (r !== c) throw new ShapeError(`行列式は正方行列にだけ使えます（${r}×${c} 行列が来ました）`);
            const fs = a0.fns;
            return one((x, y, p) => {
              const vals = new Array<number>(fs.length);
              for (let i = 0; i < fs.length; i++) vals[i] = fs[i](x, y, p);
              return matDet(vals, r);
            }, a0.cost + r * r * r);
          }
          const fs = a0.fns;
          return one((x, y, p) => {
            let s = 0;
            for (const f of fs) {
              const v = f(x, y, p);
              s += v * v;
            }
            return Math.sqrt(s);
          }, args[0].cost + 2 * fs.length + 4);
        }
        if (args.some((a) => a.fns.length !== 1)) {
          const bad = args.find((a) => a.fns.length !== 1)!;
          throw new ShapeError(`${node.name} の引数には数が必要です（${dimText(compiledShape(bad))}が来ました）`);
        }
        if (b.arity !== 'variadic' && b.arity !== node.args.length) {
          throw new CompileError(`${node.name} の引数は ${b.arity} 個です（${node.args.length} 個渡されました）`);
        }
        const cost = args.reduce((s, a) => s + a.cost, b.cost);
        const impl = b.fn;
        if (args.length === 1) {
          const f0 = args[0].fns[0];
          return one((x, y, p) => impl(f0(x, y, p)), cost);
        }
        if (args.length === 2) {
          const f0 = args[0].fns[0];
          const f1 = args[1].fns[0];
          return one((x, y, p) => impl(f0(x, y, p), f1(x, y, p)), cost);
        }
        const fs = args.map((a) => a.fns[0]);
        return one((x, y, p) => impl(...fs.map((f) => f(x, y, p))), cost);
      }

      case 'apply': {
        const resolved = this.resolveApply(node, params);
        if (resolved.kind === 'multiply') return this.compile(resolved.node, params);
        if (resolved.kind === 'matIndex') {
          return this.compile({ k: 'matIndex', a: resolved.target, row: resolved.row, col: resolved.col }, params);
        }
        const argDims = this.argDimsOf(resolved.def, resolved.args, params);
        const e = this.fnEntry(resolved.key, argDims);
        const args = resolved.args.map((a, i) => {
          const c = this.compile(a, params);
          // 数を複素数の引数に渡すときは、虚部 0 の複素数にする
          return argDims[i] === COMPLEX && !c.pair ? fromPair(this.toPair(c), c.cost) : c;
        });
        const cost = args.reduce((s, a) => s + a.cost, (e.compiling ? 0 : e.cost) + 1);
        // 引数を平らな配列にする。複素数の引数は (実部, 虚部) を1回の計算でまとめて入れる
        const parts = args.map((a) => a.pair ?? a.fns);
        const argv = (x: number, y: number, p: number[]): number[] => {
          const out: number[] = [];
          for (const part of parts) {
            if (typeof part === 'function') {
              const v = part(x, y, p);
              out.push(v[0], v[1]);
            } else {
              for (const f of part) out.push(f(x, y, p));
            }
          }
          return out;
        };
        if (e.complex) {
          return fromPair((x, y, p) => {
            const a = argv(x, y, p);
            counters.calls++;
            return e.pair!(x, y, a);
          }, cost);
        }
        const fns = Array.from({ length: e.dim }, (_, comp) => (x: number, y: number, p: number[]) => {
          const a = argv(x, y, p);
          counters.calls++;
          return e.impls[comp](x, y, a);
        });
        return e.mat ? { fns, cost, mat: e.mat } : { fns, cost };
      }

      case 'piecewise': {
        const conds = node.branches.map((b) => this.compileCond(b.cond, params));
        const vals = node.branches.map((b) => this.compile(b.value, params));
        const other = node.otherwise ? this.compile(node.otherwise, params) : null;
        const cf = conds.map((c) => c.fn);
        // 選ばれた枝だけを計算する。重さは「条件すべて + 一番重い枝」で見積もる
        const cost = conds.reduce((s, c) => s + c.cost, 0) + Math.max(other?.cost ?? 0, ...vals.map((v) => v.cost));
        // どれかの枝が複素数なら、全部の枝を複素数にそろえる（{n = 0: 0, z^2 + c} など）
        if ([...vals, ...(other ? [other] : [])].some((v) => v.pair)) {
          const vp = vals.map((v) => this.toPair(v, '条件分岐の枝'));
          const op = other ? this.toPair(other, '条件分岐の枝') : null;
          return fromPair((x, y, p) => {
            for (let i = 0; i < cf.length; i++) if (cf[i](x, y, p)) return vp[i](x, y, p);
            return op ? op(x, y, p) : [NaN, NaN];
          }, cost);
        }
        const allVals = [...vals, ...(other ? [other] : [])];
        const shapes = allVals.map((v) => compiledShape(v));
        if (shapes.some((s) => s !== shapes[0])) throw new ShapeError('条件分岐の枝ごとに、数か点か行列（サイズ）が違います');
        const mat = allVals[0].mat;
        const fns = Array.from({ length: allVals[0].fns.length }, (_, comp) => {
          const vf = vals.map((v) => v.fns[comp]);
          const of = other?.fns[comp] ?? null;
          return (x: number, y: number, p: number[]) => {
            for (let i = 0; i < cf.length; i++) {
              if (cf[i](x, y, p)) return vf[i](x, y, p);
            }
            return of ? of(x, y, p) : NaN;
          };
        });
        return mat ? { fns, cost, mat } : { fns, cost };
      }

      case 'tuple': {
        const items = node.items.map((n, i) => this.compileScalar(n, params, `点の第 ${i + 1} 成分`));
        return { fns: items.map((i) => i.fn), cost: items.reduce((s, i) => s + i.cost, 0) };
      }

      case 'member': {
        // 添字で取り出す p_k / p_x は、まだ定義されていない名前なら「数列がない」と伝える
        if (node.a.k === 'var' && !findParam(params, node.a.name) && !this.vars.has(node.a.name)) {
          throw new CompileError(`数列 ${node.a.name}_{…}（添字 1 個）が定義されていません`);
        }
        const a = this.compile(node.a, params);
        if (a.pair) throw new ShapeError('複素数の実部・虚部は Re z、Im z で取り出してください');
        if (a.mat && a.mat[1] !== 1) throw new ShapeError('行列の成分は A_{i, j}（行, 列）で取り出してください');
        if (a.fns.length === 1) throw new ShapeError('数には添字をつけられません（点や列にだけ使えます）');
        if (node.at) {
          // p_k: 1 から数えた k 番目の成分。範囲外や整数でない k は未定義
          const fs = a.fns;
          if (node.at.k === 'num') {
            const k = node.at.v;
            const f = Number.isInteger(k) && k >= 1 && k <= fs.length ? fs[k - 1] : () => NaN;
            return { fns: [f], cost: a.cost };
          }
          const at = this.compileScalar(node.at, params, '添字');
          const ix = at.fn;
          return one((x, y, p) => {
            const k = ix(x, y, p);
            return k >= 1 && k <= fs.length && k === Math.floor(k) ? fs[k - 1](x, y, p) : NaN;
          }, a.cost + at.cost + 2);
        }
        if (node.index >= a.fns.length) throw new ShapeError(`${dimText(a.fns.length)}に .${'xyzw'[node.index]} はありません`);
        return { fns: [a.fns[node.index]], cost: a.cost };
      }

      case 'bigop': {
        const sym = node.op === 'sum' ? '∑' : '∏';
        const off = paramsSize(params);
        const lo = this.compileScalar(node.lo, params, `${sym} の開始`).fn;
        const hi = this.compileScalar(node.hi, params, `${sym} の終わり`).fn;
        const body = this.compile(node.body, withParam(params, node.v));
        const isSum = node.op === 'sum';
        // 項の数は、開始と終わりが数で書かれていればわかる。そうでなければ 100 項と見積もる
        const terms = node.lo.k === 'num' && node.hi.k === 'num' ? Math.max(0, node.hi.v - node.lo.v + 1) : 100;
        if (body.pair) {
          // 複素数の和・積
          const bp = body.pair;
          return fromPair((x, y, p) => {
            const a = Math.ceil(lo(x, y, p) - 1e-9);
            const b = Math.floor(hi(x, y, p) + 1e-9);
            if (!Number.isFinite(a) || !Number.isFinite(b)) return [NaN, NaN];
            if (b - a >= MAX_TERMS) throw new RecursionError(`${sym} の項が多すぎます（${MAX_TERMS} 項まで）`);
            const buf = p.slice(0, off);
            let s: C = isSum ? [0, 0] : [1, 0];
            for (let i = a; i <= b; i++) {
              buf[off] = i;
              const v = bp(x, y, buf);
              s = isSum ? cadd(s, v) : cmul(s, v);
            }
            return s;
          }, (body.cost + COMPLEX_COST.mul) * terms);
        }
        if (node.op === 'prod' && body.fns.length !== 1) throw new ShapeError('∏ は数か複素数にだけ使えます');
        const fns = body.fns.map((f) => (x: number, y: number, p: number[]) => {
          const a = Math.ceil(lo(x, y, p) - 1e-9);
          const b = Math.floor(hi(x, y, p) + 1e-9);
          if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN;
          if (b - a >= MAX_TERMS) throw new RecursionError(`${sym} の項が多すぎます（${MAX_TERMS} 項まで）`);
          const buf = p.slice(0, off);
          let s = isSum ? 0 : 1;
          for (let i = a; i <= b; i++) {
            buf[off] = i;
            const v = f(x, y, buf);
            s = isSum ? s + v : s * v;
          }
          return s;
        });
        return body.mat ? { fns, cost: (body.cost + 1) * terms, mat: body.mat } : { fns, cost: (body.cost + 1) * terms };
      }

      case 'integral': {
        const off = paramsSize(params);
        const lo = this.compileScalar(node.lo, params, '∫ の下限').fn;
        const hi = this.compileScalar(node.hi, params, '∫ の上限').fn;
        const body = this.compile(node.body, withParam(params, node.v));
        // シンプソンの公式（区間を SIMPSON_N 等分して、端・奇数番目・偶数番目に 1, 4, 2 の重み）
        const fns = body.fns.map((f) => (x: number, y: number, p: number[]) => {
          const a = lo(x, y, p);
          const b = hi(x, y, p);
          if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN;
          if (a === b) return 0;
          const h = (b - a) / SIMPSON_N;
          const buf = p.slice(0, off);
          let s = 0;
          for (let i = 0; i <= SIMPSON_N; i++) {
            buf[off] = a + i * h;
            const v = f(x, y, buf);
            s += i === 0 || i === SIMPSON_N ? v : i % 2 ? 4 * v : 2 * v;
          }
          return (s * h) / 3;
        });
        // 複素数の積分は、実部と虚部をそれぞれ積分する
        if (body.pair) {
          const [fr, fi] = fns;
          return fromPair((x, y, p) => [fr(x, y, p), fi(x, y, p)], (body.cost + 2) * (SIMPSON_N + 1) * 2);
        }
        return { fns, cost: (body.cost + 2) * (SIMPSON_N + 1) };
      }

      case 'deriv':
        return this.compileDeriv(node, params);
      case 'lambda':
      case 'compose':
      case 'callExpr':
        throw new CompileError('関数値そのものは数値として評価できません（引数をつけて呼び出してください）');
    }
    throw new CompileError('内部エラー: 未知のノード');
  }

  // 数値微分: (f(v + h) - f(v - h)) / 2h。order があるときは n 階微分（可能な限り記号微分をキャッシュして使い、非対応なら中心差分）
  private compileDeriv(node: Extract<Node, { k: 'deriv' }>, params: Param[]): Compiled {
    if (node.order) return this.compileDerivN(node, params);
    const step = (v: number) => DIFF_H * Math.max(1, Math.abs(v));
    const diff = (body: Compiled, shifted: (f: Evaluator) => Evaluator): Compiled => {
      const fns = body.fns.map(shifted);
      // 複素数の値は、実部と虚部をそれぞれ微分する
      if (body.pair) {
        const [r, i] = fns;
        return fromPair((x, y, p) => [r(x, y, p), i(x, y, p)], body.cost * 4 + 8);
      }
      return { fns, cost: body.cost * 2 + 4 };
    };

    if (node.at) {
      const off = paramsSize(params);
      const body = this.compile(node.body, withParam(params, node.v));
      const at = this.compileScalar(node.at, params, '微分する位置').fn;
      return diff(body, (f) => (x, y, p) => {
        const v = at(x, y, p);
        const h = step(v);
        const buf = p.slice(0, off);
        buf[off] = v + h;
        const f1 = f(x, y, buf);
        buf[off] = v - h;
        return (f1 - f(x, y, buf)) / (2 * h);
      });
    }

    const body = this.compile(node.body, params);
    const causal = this.usesLiveInput(node.body, params.map((p) => p.name));
    const p = findParam(params, node.v);
    if (p) {
      if (p.dim !== 1) throw new ShapeError(p.complex ? '複素数の変数では微分できません' : '点の変数では微分できません');
      const i = p.offset;
      return diff(body, (f) => (x, y, a) => {
        const v = a[i];
        const h = step(v);
        const buf = a.slice();
        if (causal) {
          buf[i] = v;
          const f0 = f(x, y, buf);
          buf[i] = v - h;
          return (f0 - f(x, y, buf)) / h;
        }
        buf[i] = v + h;
        const f1 = f(x, y, buf);
        buf[i] = v - h;
        return (f1 - f(x, y, buf)) / (2 * h);
      });
    }
    switch (node.v) {
      case 'x':
        return diff(body, (f) => (x, y, a) => {
          const h = step(x);
          return (f(x + h, y, a) - f(x - h, y, a)) / (2 * h);
        });
      case 'y':
        return diff(body, (f) => (x, y, a) => {
          const h = step(y);
          return (f(x, y + h, a) - f(x, y - h, a)) / (2 * h);
        });
      case 't':
        return diff(body, (f) => (x, y, a) => {
          const t = clock.t;
          const h = step(t);
          try {
            if (causal) {
              clock.t = t;
              const f0 = f(x, y, a);
              clock.t = t - h;
              return (f0 - f(x, y, a)) / h;
            }
            clock.t = t + h;
            const f1 = f(x, y, a);
            clock.t = t - h;
            return (f1 - f(x, y, a)) / (2 * h);
          } finally {
            clock.t = t;
          }
        });
    }
    throw new CompileError(`d/d${node.v} の ${node.v} は x, y, t か関数の引数にしてください`);
  }

  // n 階微分 \frac{d^n}{dx^n} body（n が実行時に決まる場合も記号微分キャッシュ → 中心二項差分フォールバックで評価する）
  private compileDerivN(node: Extract<Node, { k: 'deriv' }>, params: Param[]): Compiled {
    const MAX_SYM_ORDER = 100;
    const MAX_NUM_ORDER = 12;
    const EPS = 2.220446049250313e-16;
    const orderFn = this.compileScalar(node.order!, params, '微分の階数').fn;
    const baseBody = this.compile(node.body, node.at ? withParam(params, node.v) : params);
    const atFn = node.at ? this.compileScalar(node.at, params, '微分する位置').fn : null;
    const paramHit = node.at ? null : findParam(params, node.v);
    if (!node.at && paramHit && paramHit.dim !== 1) {
      throw new ShapeError(paramHit.complex ? '複素数の変数では微分できません' : '点の変数では微分できません');
    }
    if (!node.at && !paramHit && node.v !== 'x' && node.v !== 'y' && node.v !== 't') {
      throw new CompileError(`d/d${node.v} の ${node.v} は x, y, t か関数の引数にしてください`);
    }

    const symCache = new Map<number, Compiled | null>();
    const getSym = (n: number): Compiled | null => {
      if (symCache.has(n)) return symCache.get(n)!;
      if (n === 0) {
        symCache.set(0, baseBody);
        return baseBody;
      }
      if (n > MAX_SYM_ORDER) {
        symCache.set(n, null);
        return null;
      }
      let cur: Node = foldConstants(node.body);
      for (let i = 0; i < n; i++) {
        const next = symbolicDeriv(cur, node.v, this.fns, this.vars);
        if (!next) {
          symCache.set(n, null);
          return null;
        }
        cur = foldConstants(next);
      }
      const compiled = this.compile(cur, node.at ? withParam(params, node.v) : params);
      symCache.set(n, compiled);
      return compiled;
    };

    const finiteDiff = (n: number, v: number, evalAt: (u: number) => number): number => {
      if (n === 0) return evalAt(v);
      if (n > MAX_NUM_ORDER) return NaN;
      const h = Math.pow(EPS, 1 / (n + 2)) * Math.max(1, Math.abs(v));
      let sum = 0;
      let b = 1;
      for (let k = 0; k <= n; k++) {
        if (k > 0) b = (b * (n - k + 1)) / k;
        sum += ((n - k) % 2 === 0 ? 1 : -1) * b * evalAt(v + (k - n * 0.5) * h);
      }
      return sum / Math.pow(h, n);
    };

    const evalComp = (comp: number, x: number, y: number, p: number[]): number => {
      const rawN = orderFn(x, y, p);
      if (!Number.isFinite(rawN) || rawN < 0 || Math.abs(rawN - Math.round(rawN)) > 1e-9) return NaN;
      const n = Math.round(rawN);
      const sym = getSym(n);
      if (sym) {
        if (atFn) {
          const off = paramsSize(params);
          const buf = p.slice(0, off);
          buf[off] = atFn(x, y, p);
          return sym.fns[comp](x, y, buf);
        }
        return sym.fns[comp](x, y, p);
      }
      const f = baseBody.fns[comp];
      if (atFn) {
        const off = paramsSize(params);
        const buf = p.slice(0, off);
        return finiteDiff(n, atFn(x, y, p), (u) => {
          buf[off] = u;
          return f(x, y, buf);
        });
      }
      if (paramHit) {
        const i = paramHit.offset;
        const buf = p.slice();
        return finiteDiff(n, p[i], (u) => {
          buf[i] = u;
          return f(x, y, buf);
        });
      }
      if (node.v === 'x') return finiteDiff(n, x, (u) => f(u, y, p));
      if (node.v === 'y') return finiteDiff(n, y, (u) => f(x, u, p));
      const savedT = clock.t;
      try {
        return finiteDiff(n, savedT, (u) => {
          clock.t = u;
          return f(x, y, p);
        });
      } finally {
        clock.t = savedT;
      }
    };

    const fns = baseBody.fns.map((_, comp): Evaluator => (x, y, p) => evalComp(comp, x, y, p));
    if (baseBody.pair) {
      return fromPair((x, y, p) => [fns[0](x, y, p), fns[1](x, y, p)], baseBody.cost * 8 + 16);
    }
    return { fns, cost: baseBody.cost * 4 + 8 };
  }

  private compileCond(c: Cond, params: Param[]): { fn: (x: number, y: number, a: number[]) => boolean; cost: number } {
    const items = c.items.map((n) => this.compileScalar(n, params, '条件'));
    const fs = items.map((i) => i.fn);
    const ops = c.ops;
    const eps = this.tolerance;
    const cost = items.reduce((s, i) => s + i.cost, ops.length);
    if (ops.length === 0) {
      // 比較のない条件は「0 でなく、定義されている」とみなす
      const f = fs[0];
      return {
        fn: (x, y, p) => {
          const v = f(x, y, p);
          return v === v && v !== 0;
        },
        cost,
      };
    }
    return {
      fn: (x, y, p) => {
        let a = fs[0](x, y, p);
        for (let i = 0; i < ops.length; i++) {
          const b = fs[i + 1](x, y, p);
          if (!compare(ops[i], a, b, eps)) return false;
          a = b;
        }
        return true;
      },
      cost,
    };
  }

  // f(x) が関数呼び出しか掛け算かを決める
  // f(x) が関数呼び出しか、ほかの式に書き換えるもの（掛け算、行列の成分参照 A_{i,j}）かを決める
  resolveApply(
    node: Extract<Node, { k: 'apply' }>,
    params: Param[] = [],
  ):
    | { kind: 'call'; key: string; def: FnDef; args: Node[] }
    | { kind: 'multiply'; node: Node }
    | { kind: 'matIndex'; target: Node; row: Node; col: Node } {
    const subCount = node.sub?.length ?? 0;
    const key = fnKey(node.name, subCount);
    const def = this.fns.get(key);
    if (!def) {
      if (!node.sub && node.args) {
        // 関数でなければ掛け算: a(x+1) → a * (x+1)、k(1, 2) → k * (1, 2)
        const b: Node = node.args.length === 1 ? node.args[0] : { k: 'tuple', items: node.args };
        return { kind: 'multiply', node: { k: 'bin', op: '*', a: { k: 'var', name: node.name }, b } };
      }
      if (node.sub && node.sub.length === 2 && !node.args && (this.vars.has(node.name) || findParam(params, node.name))) {
        return { kind: 'matIndex', target: { k: 'var', name: node.name }, row: node.sub[0], col: node.sub[1] };
      }
      if (node.sub) throw new CompileError(`数列 ${node.name}_{…}（添字 ${subCount} 個）が定義されていません`);
      throw new CompileError(`"${node.name}" は関数として定義されていません`);
    }
    const argCount = node.args?.length ?? 0;
    if (argCount !== def.argCount) {
      throw new CompileError(`${displayName(def)} の括弧の引数は ${def.argCount} 個です（${argCount} 個渡されました）`);
    }
    return { kind: 'call', key, def, args: [...(node.sub ?? []), ...(node.args ?? [])] };
  }

  // ---- 区間版 ----

  private ivFnEntry(key: string, argDims: number[]): Entry<IvEvaluator> {
    const sig = `${key}|${argDims.join(',')}`;
    const existing = this.ivEntries.get(sig);
    if (existing) {
      if (existing.compiling) existing.recursive = true;
      return existing;
    }
    const def = this.fns.get(key)!;
    if (def.external) {
      const ext = def.external;
      if (ext.kind === 'live') {
        const e: Entry<IvEvaluator> = {
          impls: Array.from(
            { length: ext.returnDim },
            (_, comp): IvEvaluator => (_x, _y, a) => {
              const arg = a[0];
              if (!arg || arg.def === 0) return iv.EMPTY;
              const width = arg.hi - arg.lo;
              const tol = 8 * Number.EPSILON * Math.max(1, Math.abs(arg.lo), Math.abs(arg.hi));
              if (arg.def === 2 && width <= tol) {
                const mid = width === 0 ? arg.lo : 0.5 * (arg.lo + arg.hi);
                const vMid = ext.evalComp(comp, [mid]);
                return Number.isFinite(vMid) ? iv.point(vMid) : iv.UNKNOWN;
              }
              return iv.UNKNOWN;
            },
          ),
          dim: ext.returnDim,
          cost: 4,
          compiling: false,
          recursive: false,
          complex: false,
        };
        this.ivEntries.set(sig, e);
        return e;
      }
      const box = iv.range(ext.kind === 'wave1d' ? -1 : 0, 1);
      const e: Entry<IvEvaluator> = {
        impls: Array.from({ length: ext.returnDim }, (): IvEvaluator => () => box),
        dim: ext.returnDim,
        cost: 4,
        compiling: false,
        recursive: false,
        complex: false,
      };
      this.ivEntries.set(sig, e);
      return e;
    }
    if (def.ode) {
      const { returnShape } = def.ode;
      const complex = returnShape === COMPLEX;
      const mat = isMatrixShape(returnShape) ? shapeDims(returnShape)! : undefined;
      const dim = slots(returnShape);
      const e: Entry<IvEvaluator> = complex
        ? {
            impls: [() => iv.UNKNOWN, () => iv.UNKNOWN],
            pair: () => [iv.UNKNOWN, iv.UNKNOWN],
            dim: 2,
            cost: 6,
            compiling: false,
            recursive: false,
            complex: true,
          }
        : {
            impls: Array.from({ length: dim }, (): IvEvaluator => () => iv.UNKNOWN),
            dim,
            cost: 6,
            compiling: false,
            recursive: false,
            complex: false,
            ...(mat ? { mat } : {}),
          };
      this.ivEntries.set(sig, e);
      return e;
    }
    const shape = this.fnShape(key, argDims) ?? 1;
    const complex = shape === COMPLEX;
    const mat = isMatrixShape(shape) ? shapeDims(shape)! : undefined;
    const dim = slots(shape);
    const e: Entry<IvEvaluator> = { impls: [], dim, cost: 0, compiling: true, recursive: false, complex, ...(mat ? { mat } : {}) };
    this.ivEntries.set(sig, e);
    // 複素数を返す関数は、(実部, 虚部) をまとめて返す
    if (complex) e.pair = (x, y, a) => [e.impls[0](x, y, a), e.impls[1](x, y, a)];

    // 複素数を返す関数で、行によって数のときは、虚部 0 の複素数にそろえる
    const body = (node: Node, params: Param[]) => {
      const c = this.compileInterval(node, params);
      return complex ? fromIvPair(this.ivToPair(c)) : c;
    };
    const general = def.general ? body(def.general.body, layout(def.general.params, argDims)) : null;
    const cases = def.cases.map((c) => ({ key: c.key, fns: body(c.body, layout(c.params, argDims)) }));
    const n = def.subCount;

    for (let comp = 0; comp < dim; comp++) {
      const g = general?.[comp] ?? null;
      if (cases.length === 0) {
        e.impls.push(g!);
        continue;
      }
      const cs = cases.map((c) => ({ key: c.key, fn: c.fns[comp] }));
      e.impls.push((x, y, a) => {
        const cands: Iv[] = [];
        for (const c of cs) {
          let verdict: 'yes' | 'maybe' | 'no' = 'yes';
          for (let i = 0; i < n; i++) {
            const v = a[i];
            if (v.def === 2 && v.lo === c.key[i] && v.hi === c.key[i]) continue;
            if (v.def !== 0 && v.lo <= c.key[i] && c.key[i] <= v.hi) verdict = 'maybe';
            else {
              verdict = 'no';
              break;
            }
          }
          if (verdict === 'no') continue;
          cands.push(c.fn(x, y, a));
          if (verdict === 'yes') return union(cands, true);
        }
        if (g) cands.push(g(x, y, a));
        return union(cands, !!g);
      });
    }

    if (e.recursive) {
      const pure = this.isPure(def);
      // 区間版では深すぎる再帰は「何もわからない」として打ち切る
      const guarded = e.impls.map((inner): IvEvaluator => (x, y, a) => {
        if (this.ivDepth >= Math.min(MAX_IV_DEPTH, this.maxDepth)) return iv.UNKNOWN;
        this.ivDepth++;
        try {
          return inner(x, y, a);
        } finally {
          this.ivDepth--;
        }
      });
      if (!pure) {
        e.impls = guarded;
      } else {
        // 区間の引数（マスの範囲を通した c など）も、範囲と定義されているかで覚えておく。
        // z_n(c) = …z_{n-1}(c)…z_{n-1}(c)… のように同じ呼び出しが何度も出る式が、指数的に重くならないように。
        // 数値版と同じく、点を返す関数は全成分をまとめて覚える
        const memo = new ArgMemo<Iv[]>(def.subCount === 1 ? 3 : 0);
        let key = new Float64Array(0);
        const all = (x: Iv, y: Iv, a: Iv[]): Iv[] => {
          if (key.length !== a.length * 3) key = new Float64Array(a.length * 3);
          for (let i = 0; i < a.length; i++) {
            key[3 * i] = a[i].lo;
            key[3 * i + 1] = a[i].hi;
            key[3 * i + 2] = a[i].def;
          }
          let v = memo.get(key);
          if (v === undefined) {
            // 再帰の中で key が書き換わるので、覚えるときのために写しておく
            const own = key.slice();
            v = guarded.map((g) => g(x, y, a));
            memo.set(own, v);
          }
          return v;
        };
        e.impls = guarded.map((_, comp): IvEvaluator => (x, y, a) => all(x, y, a)[comp]);
      }
      const loop = this.ivRecurrenceLoop(def, argDims, dim, pure, complex);
      if (loop) {
        const recursive = e.impls;
        e.impls = recursive.map((r, comp): IvEvaluator => (x, y, a) => {
          const v = loop(x, y, a);
          return v ? v[comp] : r(x, y, a);
        });
      }
    }
    e.compiling = false;
    return e;
  }

  // recurrenceLoop の区間版。添字が1点の整数のときだけループで計算する
  private ivRecurrenceLoop(def: FnDef, argDims: number[], dim: number, pure: boolean, complex = false) {
    const rec = findRecurrence(def);
    if (!rec) return null;
    let step: IvCompiled;
    let base: IvCompiled;
    const params = layout(rec.params, argDims);
    const size = paramsSize(params);
    try {
      step = this.compileInterval(rec.step, [...params, { name: PREV, offset: size, dim, complex }]);
      base = this.compileInterval(rec.base.body, layout(rec.base.params, argDims));
      // 複素数の漸化式は (実部, 虚部) の組で計算する（初期値が数でもよい）
      if (complex) {
        step = fromIvPair(this.ivToPair(step));
        base = fromIvPair(this.ivToPair(base));
      }
    } catch {
      return null;
    }
    if (step.length !== dim || base.length !== dim) return null;
    if (step.pair && base.pair) {
      const sp = step.pair;
      const bp = base.pair;
      // 1回の計算で両方の成分を出す
      const run = (x: Iv, y: Iv, buf: Iv[], n: number): Iv[] => {
        buf[0] = iv.point(rec.start);
        let cur = bp(x, y, buf);
        for (let k = rec.start + 1; k <= n; k++) {
          buf[0] = iv.point(k);
          buf[size] = cur[0];
          buf[size + 1] = cur[1];
          cur = sp(x, y, buf);
        }
        return cur;
      };
      let lastArgs: Iv[] | null = null;
      let last: Iv[] = [];
      return (x: Iv, y: Iv, a: Iv[]): Iv[] | null => {
        const s = a[0];
        const n = s.lo;
        if (!(s.def === 2 && s.hi === n && n === Math.floor(n) && n >= rec.start && n - rec.start <= MAX_TERMS)) return null;
        if (pure && lastArgs !== null && lastArgs.length === a.length && a.every((v, i) => sameIv(v, lastArgs![i]))) return last;
        const cur = run(x, y, a.slice(), n);
        if (pure) {
          lastArgs = a.slice();
          last = cur;
        }
        return cur;
      };
    }
    let lastArgs: Iv[] | null = null;
    let last: Iv[] = [];
    return (x: Iv, y: Iv, a: Iv[]): Iv[] | null => {
      const s = a[0];
      const n = s.lo;
      if (!(s.def === 2 && s.hi === n && n === Math.floor(n) && n >= rec.start && n - rec.start <= MAX_TERMS)) return null;
      if (pure && lastArgs !== null && lastArgs.length === a.length && a.every((v, i) => sameIv(v, lastArgs![i]))) return last;
      const buf = a.slice();
      buf[0] = iv.point(rec.start);
      let cur = base.map((f) => f(x, y, buf));
      for (let k = rec.start + 1; k <= n; k++) {
        buf[0] = iv.point(k);
        for (let i = 0; i < dim; i++) buf[size + i] = cur[i];
        cur = step.map((f) => f(x, y, buf));
      }
      if (pure) {
        lastArgs = a.slice();
        last = cur;
      }
      return cur;
    };
  }

  compileIntervalScalar(node: Node, params: Param[]): IvEvaluator {
    const fs = this.compileInterval(node, params);
    if (fs.pair) throw new ShapeError('陰関数・不等式には実数が必要です（複素数が来ました。Re、Im、|…| で実数にできます）');
    if (fs.length !== 1) throw new ShapeError(`陰関数・不等式には数が必要です（${dimText(fs.length)}が来ました）`);
    return fs[0];
  }

  // 区間版の toPair。数は虚部 0 の複素数に広げる
  private ivToPair(c: IvCompiled): IvPairEvaluator {
    if (c.pair) return c.pair;
    const f = c[0];
    return (x, y, a) => [f(x, y, a), IV_ZERO];
  }

  // 区間の複素数の二項演算（実部・虚部それぞれの区間で計算する「長方形」の区間演算）
  private ivComplexBin(op: '+' | '-' | '*' | '/' | '^', a: IvCompiled, b: IvCompiled, expNode: Node): IvCompiled {
    const pa = this.ivToPair(a);
    const pb = this.ivToPair(b);
    const mul = (u: IvPair, v: IvPair): IvPair => [
      iv.sub(iv.mul(u[0], v[0]), iv.mul(u[1], v[1])),
      iv.add(iv.mul(u[0], v[1]), iv.mul(u[1], v[0])),
    ];
    switch (op) {
      case '+':
        return fromIvPair((x, y, p) => {
          const u = pa(x, y, p);
          const v = pb(x, y, p);
          return [iv.add(u[0], v[0]), iv.add(u[1], v[1])];
        });
      case '-':
        return fromIvPair((x, y, p) => {
          const u = pa(x, y, p);
          const v = pb(x, y, p);
          return [iv.sub(u[0], v[0]), iv.sub(u[1], v[1])];
        });
      case '*':
        return fromIvPair((x, y, p) => mul(pa(x, y, p), pb(x, y, p)));
      case '/':
        // u / v = u · conj(v) / |v|²
        return fromIvPair((x, y, p) => {
          const u = pa(x, y, p);
          const v = pb(x, y, p);
          const two = iv.point(2);
          const den = iv.add(iv.pow(v[0], two), iv.pow(v[1], two));
          const [re, im] = mul(u, [v[0], iv.neg(v[1])]);
          return [iv.div(re, den), iv.div(im, den)];
        });
      case '^': {
        // 指数が小さい整数の定数ならかけ算のくり返し。それ以外は区間では絞り込めないので「わからない」
        const k = expNode.k === 'num' ? expNode.v : expNode.k === 'neg' && expNode.a.k === 'num' ? -expNode.a.v : NaN;
        if (Number.isInteger(k) && k >= 0 && k <= 64) {
          return fromIvPair((x, y, p) => {
            let base = pa(x, y, p);
            let r: IvPair = [iv.point(1), IV_ZERO];
            let n = k;
            while (n > 0) {
              if (n & 1) r = mul(r, base);
              base = mul(base, base);
              n >>= 1;
            }
            return r;
          });
        }
        return fromIvPair(() => [iv.UNKNOWN, iv.UNKNOWN]);
      }
    }
  }

  // 構造は compile と同じで、計算を区間演算に置き換えたもの。
  // エラー（未定義の変数など）は、先に compile を通したときに検出済みという前提。
  compileInterval(node: Node, params: Param[]): IvCompiled {
    switch (node.k) {
      case 'num': {
        const v = iv.point(node.v);
        return [() => v];
      }

      case 'var': {
        const p = findParam(params, node.name);
        if (p?.complex) {
          const o = p.offset;
          return fromIvPair((_x, _y, a) => [a[o], a[o + 1]]);
        }
        if (p) return withMat(Array.from({ length: p.dim }, (_, i) => (_x: Iv, _y: Iv, a: Iv[]) => a[p.offset + i]), p.mat);
        if (node.name === 'x') return [(x) => x];
        if (node.name === 'y') return [(_x, y) => y];
        if (node.name === 't') return [() => iv.point(clock.t)];
        if (node.name in CONSTANTS) {
          const v = iv.point(CONSTANTS[node.name]);
          return [() => v];
        }
        if (this.isImaginaryUnit(node.name, params)) {
          const unit: IvPair = [IV_ZERO, iv.point(1)];
          return fromIvPair(() => unit);
        }
        let cached = this.ivVarCache.get(node.name);
        if (!cached) {
          cached = this.compileInterval(this.vars.get(node.name)!.body, []);
          this.ivVarCache.set(node.name, cached);
        }
        if (cached.pair) {
          const vp = cached.pair;
          return fromIvPair((x, y) => vp(x, y, NO_IV_ARGS));
        }
        return withMat(cached.map((f) => (x: Iv, y: Iv) => f(x, y, NO_IV_ARGS)), cached.mat);
      }

      case 'neg': {
        const a = this.compileInterval(node.a, params);
        if (a.pair) {
          const pa = a.pair;
          return fromIvPair((x, y, p) => {
            const v = pa(x, y, p);
            return [iv.neg(v[0]), iv.neg(v[1])];
          });
        }
        return withMat(a.map((f) => (x: Iv, y: Iv, p: Iv[]) => iv.neg(f(x, y, p))), a.mat);
      }

      case 'matrix': {
        const rows = node.rows.length;
        const cols = node.rows[0].length;
        const fns: IvEvaluator[] = [];
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) fns.push(this.compileInterval(node.rows[r][c], params)[0]);
        }
        return withMat(fns, rows >= 2 ? [rows, cols] : undefined);
      }

      case 'transpose': {
        const unwrapped = this.rewriteUnparenTranspose(node, params);
        if (unwrapped) return this.compileInterval(unwrapped, params);
        const a = this.compileInterval(node.a, params);
        const [rows, cols] = compiledDims(a)!;
        const fns = new Array<IvEvaluator>(rows * cols);
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) fns[c * rows + r] = a[r * cols + c];
        }
        return withMat(fns, cols >= 2 ? [cols, rows] : undefined);
      }

      case 'matIndex': {
        const a = this.compileInterval(node.a, params);
        const [rows, cols] = compiledDims(a)!;
        const cr = constIntNode(foldConstants(node.row));
        const cc = constIntNode(foldConstants(node.col));
        if (cr !== null && cc !== null) {
          return [cr >= 1 && cr <= rows && cc >= 1 && cc <= cols ? a[(cr - 1) * cols + (cc - 1)] : () => iv.EMPTY];
        }
        const rf = this.compileInterval(node.row, params)[0];
        const cf = this.compileInterval(node.col, params)[0];
        return [
          (x, y, p) => {
            const rv = rf(x, y, p);
            const cv = cf(x, y, p);
            if (rv.def === 0 || cv.def === 0) return iv.EMPTY;
            if (rv.lo === rv.hi && rv.def === 2 && cv.lo === cv.hi && cv.def === 2) {
              if (Number.isInteger(rv.lo) && rv.lo >= 1 && rv.lo <= rows && Number.isInteger(cv.lo) && cv.lo >= 1 && cv.lo <= cols) {
                return a[(rv.lo - 1) * cols + (cv.lo - 1)](x, y, p);
              }
              return iv.EMPTY;
            }
            return iv.UNKNOWN;
          },
        ];
      }

      case 'bin': {
        const a = this.compileInterval(node.a, params);
        const b = this.compileInterval(node.b, params);
        if (a.pair || b.pair) return this.ivComplexBin(node.op, a, b, node.b);
        switch (node.op) {
          case '+':
          case '-': {
            const op = node.op === '+' ? iv.add : iv.sub;
            return withMat(
              a.map((fa, i) => {
                const fb = b[i];
                return (x: Iv, y: Iv, p: Iv[]) => op(fa(x, y, p), fb(x, y, p));
              }),
              a.mat,
            );
          }
          case '*': {
            if (a.length === 1 && b.length === 1) {
              const [fa, fb] = [a[0], b[0]];
              return [(x, y, p) => iv.mul(fa(x, y, p), fb(x, y, p))];
            }
            if (a.length === 1 || b.length === 1) {
              const [k, v] = a.length === 1 ? [a[0], b] : [b[0], a];
              return withMat(v.map((f) => (x: Iv, y: Iv, p: Iv[]) => iv.mul(k(x, y, p), f(x, y, p))), v.mat);
            }
            if (!a.mat && !b.mat) {
              return [
                (x, y, p) => {
                  let s = iv.point(0);
                  for (let i = 0; i < a.length; i++) s = iv.add(s, iv.mul(a[i](x, y, p), b[i](x, y, p)));
                  return s;
                },
              ];
            }
            const [ra, ca] = compiledDims(a)!;
            let [rb, cb] = compiledDims(b)!;
            if (a.mat && !b.mat && rb === 1 && ca === cb) {
              rb = cb;
              cb = 1;
            }
            const fns: IvEvaluator[] = [];
            for (let r = 0; r < ra; r++) {
              const ro = r * ca;
              for (let c = 0; c < cb; c++) {
                fns.push((x, y, p) => {
                  let s = iv.point(0);
                  for (let j = 0; j < ca; j++) s = iv.add(s, iv.mul(a[ro + j](x, y, p), b[j * cb + c](x, y, p)));
                  return s;
                });
              }
            }
            return withMat(fns, ra >= 2 ? [ra, cb] : undefined);
          }
          case '/': {
            const fb = b[0];
            return withMat(a.map((fa) => (x: Iv, y: Iv, p: Iv[]) => iv.div(fa(x, y, p), fb(x, y, p))), a.mat);
          }
          case '^': {
            if (a.mat) {
              const [ra] = a.mat;
              const constExp = constIntNode(foldConstants(node.b));
              if (constExp === -1) {
                return withMat(
                  Array.from({ length: ra * ra }, (_, idx): IvEvaluator => (x, y, p) => ivMatInv(a.map((f) => f(x, y, p)), ra)[idx]),
                  a.mat,
                );
              }
              return withMat(Array.from({ length: ra * ra }, () => () => iv.UNKNOWN), a.mat);
            }
            const [fa, fb] = [a[0], b[0]];
            return [(x, y, p) => iv.pow(fa(x, y, p), fb(x, y, p))];
          }
        }
        break;
      }

      case 'call': {
        if (node.name === 'abs' && node.args.length === 1) {
          const listLen = this.finiteListLength(node.args[0], params);
          if (listLen !== null) {
            const len = iv.point(listLen);
            return [() => len];
          }
        }
        const args = node.args.map((a) => this.compileInterval(a, params));
        if (args.length === 1 && args[0].pair) {
          const pa = args[0].pair;
          const two = iv.point(2);
          switch (node.name) {
            case 'abs':
              return [(x, y, p) => {
                const v = pa(x, y, p);
                return iv.INTERVAL_BUILTINS.sqrt(iv.add(iv.pow(v[0], two), iv.pow(v[1], two)));
              }];
            case 're':
              return [(x, y, p) => pa(x, y, p)[0]];
            case 'im':
              return [(x, y, p) => pa(x, y, p)[1]];
            case 'arg':
              return [() => iv.range(-Math.PI, Math.PI)];
            case 'conj':
              return fromIvPair((x, y, p) => {
                const v = pa(x, y, p);
                return [v[0], iv.neg(v[1])];
              });
            case 'exp':
              // e^(a + bi) = e^a (cos b, sin b)
              return fromIvPair((x, y, p) => {
                const v = pa(x, y, p);
                const r = iv.INTERVAL_BUILTINS.exp(v[0]);
                return [iv.mul(r, iv.INTERVAL_BUILTINS.cos(v[1])), iv.mul(r, iv.INTERVAL_BUILTINS.sin(v[1]))];
              });
          }
          // ほかの複素数の関数は区間では絞り込めないので「わからない」（数値の計算で描く）
          return fromIvPair(() => [iv.UNKNOWN, iv.UNKNOWN]);
        }
        if ((node.name === 'det' || node.name === 'tr') && args.length === 1) {
          const a0 = args[0];
          const [r] = compiledDims(a0)!;
          if (r === 1) return [a0[0]];
          if (node.name === 'tr') {
            return [
              (x, y, p) => {
                let s = iv.point(0);
                for (let i = 0; i < r; i++) s = iv.add(s, a0[i * r + i](x, y, p));
                return s;
              },
            ];
          }
          return [(x, y, p) => ivMatDet(a0.map((f) => f(x, y, p)), r)];
        }
        if (node.name === 'abs' && args.length === 1 && args[0].length > 1) {
          const a0 = args[0];
          if (a0.mat && a0.mat[1] !== 1) {
            const [r] = a0.mat;
            return [(x, y, p) => ivMatDet(a0.map((f) => f(x, y, p)), r)];
          }
          const fs = a0;
          const two = iv.point(2);
          return [
            (x, y, p) => {
              let s = iv.point(0);
              for (const f of fs) s = iv.add(s, iv.pow(f(x, y, p), two));
              return iv.INTERVAL_BUILTINS.sqrt(s);
            },
          ];
        }
        const impl = iv.INTERVAL_BUILTINS[node.name];
        if (!impl) return [() => iv.UNKNOWN];
        const fs = args.map((a) => a[0]);
        if (fs.length === 1) {
          const f0 = fs[0];
          return [(x, y, p) => impl(f0(x, y, p))];
        }
        return [(x, y, p) => impl(...fs.map((f) => f(x, y, p)))];
      }

      case 'apply': {
        const resolved = this.resolveApply(node, params);
        if (resolved.kind === 'multiply') return this.compileInterval(resolved.node, params);
        if (resolved.kind === 'matIndex') {
          return this.compileInterval({ k: 'matIndex', a: resolved.target, row: resolved.row, col: resolved.col }, params);
        }
        const argDims = this.argDimsOf(resolved.def, resolved.args, params);
        const e = this.ivFnEntry(resolved.key, argDims);
        // 引数を平らな配列にする。複素数の引数（数を渡したときも）は (実部, 虚部) をまとめて入れる
        const parts = resolved.args.map((a, i) => {
          const c = this.compileInterval(a, params);
          return argDims[i] === COMPLEX ? this.ivToPair(c) : c;
        });
        const argv = (x: Iv, y: Iv, p: Iv[]): Iv[] => {
          const out: Iv[] = [];
          for (const part of parts) {
            if (typeof part === 'function') {
              const v = part(x, y, p);
              out.push(v[0], v[1]);
            } else {
              for (const f of part) out.push(f(x, y, p));
            }
          }
          return out;
        };
        if (e.complex) return fromIvPair((x, y, p) => e.pair!(x, y, argv(x, y, p)));
        return withMat(
          Array.from({ length: e.dim }, (_, comp) => (x: Iv, y: Iv, p: Iv[]) => e.impls[comp](x, y, argv(x, y, p))),
          e.mat,
        );
      }

      case 'piecewise': {
        const conds = node.branches.map((b) => this.compileIvCond(b.cond, params));
        let vals = node.branches.map((b) => this.compileInterval(b.value, params));
        let other = node.otherwise ? this.compileInterval(node.otherwise, params) : null;
        // どれかの枝が複素数なら、全部の枝を複素数にそろえる
        const complex = [...vals, ...(other ? [other] : [])].some((v) => v.pair);
        if (complex) {
          vals = vals.map((v) => fromIvPair(this.ivToPair(v)));
          if (other) other = fromIvPair(this.ivToPair(other));
        }
        const comps = vals[0].map((_, comp) => {
          const vf = vals.map((v) => v[comp]);
          const of = other?.[comp] ?? null;
          return (x: Iv, y: Iv, p: Iv[]) => {
            // 「満たすかもしれない」枝の値をすべて集める。必ず満たす枝が来たらそこで終わり
            const cands: Iv[] = [];
            for (let i = 0; i < conds.length; i++) {
              const v = conds[i](x, y, p);
              if (v === 'no') continue;
              cands.push(vf[i](x, y, p));
              if (v === 'yes') return union(cands, true);
            }
            if (of) cands.push(of(x, y, p));
            return union(cands, !!of);
          };
        });
        if (!complex) return comps;
        const [cr, ci] = comps;
        return fromIvPair((x, y, p) => [cr(x, y, p), ci(x, y, p)]);
      }

      case 'tuple':
        return node.items.map((n) => this.compileInterval(n, params)[0]);

      case 'member':
        {
          const a = this.compileInterval(node.a, params);
          if (!node.at) return [a[node.index]];
          // p_k: k が1点の整数ならその成分。範囲なら、ありうる成分をすべて合わせる
          const at = this.compileInterval(node.at, params)[0];
          return [
            (x, y, p) => {
              const k = at(x, y, p);
              if (k.def === 0) return iv.EMPTY;
              if (k.lo === k.hi && k.def === 2) {
                return Number.isInteger(k.lo) && k.lo >= 1 && k.lo <= a.length ? a[k.lo - 1](x, y, p) : iv.EMPTY;
              }
              const cands: Iv[] = [];
              for (let i = Math.max(1, Math.ceil(k.lo)); i <= Math.min(a.length, Math.floor(k.hi)); i++) cands.push(a[i - 1](x, y, p));
              return cands.length > 0 ? union(cands, false) : iv.EMPTY;
            },
          ];
        }

      case 'bigop': {
        // 開始と終わりが1点に決まるときだけ、区間のまま足し上げる
        const off = paramsSize(params);
        const lo = this.compileInterval(node.lo, params)[0];
        const hi = this.compileInterval(node.hi, params)[0];
        const body = this.compileInterval(node.body, withParam(params, node.v));
        const isSum = node.op === 'sum';
        // 複素数の積は区間では絞り込めないので「わからない」。和は成分ごとに足せばよい
        if (body.pair && !isSum) return fromIvPair(() => [iv.UNKNOWN, iv.UNKNOWN]);
        const sums = body.map((f) => (x: Iv, y: Iv, p: Iv[]) => {
          const l = lo(x, y, p);
          const h = hi(x, y, p);
          if (l.def !== 2 || h.def !== 2 || l.lo !== l.hi || h.lo !== h.hi) return iv.UNKNOWN;
          const a = Math.ceil(l.lo - 1e-9);
          const b = Math.floor(h.lo + 1e-9);
          if (!Number.isFinite(a) || !Number.isFinite(b) || b - a >= 100_000) return iv.UNKNOWN;
          const buf = p.slice(0, off);
          let s = iv.point(isSum ? 0 : 1);
          for (let i = a; i <= b; i++) {
            buf[off] = iv.point(i);
            s = isSum ? iv.add(s, f(x, y, buf)) : iv.mul(s, f(x, y, buf));
          }
          return s;
        });
        if (!body.pair) return sums;
        return fromIvPair((x, y, p) => [sums[0](x, y, p), sums[1](x, y, p)]);
      }

      case 'integral': {
        // ∫_a^b f ⊂ Σ (幅) × f(小区間)。区間を 32 個に分けて、それぞれの値の範囲 × 幅を足す
        const off = paramsSize(params);
        const lo = this.compileInterval(node.lo, params)[0];
        const hi = this.compileInterval(node.hi, params)[0];
        const body = this.compileInterval(node.body, withParam(params, node.v));
        const K = 32;
        const ints = body.map((f) => (x: Iv, y: Iv, p: Iv[]) => {
          const l = lo(x, y, p);
          const h = hi(x, y, p);
          if (l.def !== 2 || h.def !== 2 || l.lo !== l.hi || h.lo !== h.hi) return iv.UNKNOWN;
          const [a, b, sign] = l.lo <= h.lo ? [l.lo, h.lo, 1] : [h.lo, l.lo, -1];
          if (!Number.isFinite(a) || !Number.isFinite(b)) return iv.UNKNOWN;
          const w = (b - a) / K;
          const buf = p.slice(0, off);
          let s = iv.point(0);
          for (let j = 0; j < K; j++) {
            buf[off] = iv.range(a + j * w, j === K - 1 ? b : a + (j + 1) * w);
            s = iv.add(s, iv.mul(f(x, y, buf), iv.point(w)));
          }
          return sign < 0 ? iv.neg(s) : s;
        });
        if (!body.pair) return ints;
        return fromIvPair((x, y, p) => [ints[0](x, y, p), ints[1](x, y, p)]);
      }

      case 'deriv':
        // 区間演算で数値微分すると範囲が大きくなりすぎて役に立たないので、「わからない」とする
        {
          const s = this.shape(node, params) ?? 1;
          if (s === COMPLEX) return fromIvPair(() => [iv.UNKNOWN, iv.UNKNOWN]);
          return Array.from({ length: s }, () => () => iv.UNKNOWN);
        }
      case 'lambda':
      case 'compose':
      case 'callExpr':
        return [() => iv.UNKNOWN];
    }
    return [() => iv.UNKNOWN];
  }

  private compileIvCond(c: Cond, params: Param[]): (x: Iv, y: Iv, a: Iv[]) => 'yes' | 'no' | 'maybe' {
    const fs = c.items.map((n) => this.compileInterval(n, params)[0]);
    const ops = c.ops;
    const eps = this.tolerance;
    if (ops.length === 0) {
      const f = fs[0];
      return (x, y, p) => {
        const v = f(x, y, p);
        if (v.def === 0 || (v.lo === 0 && v.hi === 0)) return 'no';
        return v.def === 2 && (v.lo > 0 || v.hi < 0) ? 'yes' : 'maybe';
      };
    }
    return (x, y, p) => {
      let result: 'yes' | 'maybe' = 'yes';
      let a = fs[0](x, y, p);
      for (let i = 0; i < ops.length; i++) {
        const b = fs[i + 1](x, y, p);
        const v = compareIv(ops[i], a, b, eps);
        if (v === 'no') return 'no';
        if (v === 'maybe') result = 'maybe';
        a = b;
      }
      return result;
    };
  }
}

// ---- 漸化式をループにする ----

// 1つ前の項だけから次の項が決まる漸化式。z_n(c) = f(z_{n-1}(c), n, c) で、初期値が1つのもの。
// 再帰（とメモ）の代わりにループで計算できる。マンデルブロ集合の z_{n} = z_{n-1}² + c など
export interface Recurrence {
  // 初期値の添字（z_0 なら 0）
  start: number;
  // 初期値の式と、その引数の名前（並びは一般項と同じ）
  base: { params: string[]; body: Node };
  // 一般項の引数の名前（先頭が添字 n）
  params: string[];
  // 一般項。1つ前の項 z_{n-1}(c) は変数 PREV に置き換えてある
  step: Node;
}

// 1つ前の項を表す変数の名前（ユーザーは # を書けないので重ならない）
export const PREV = '#prev';

class NotRecurrence extends Error {}

export function findRecurrence(def: FnDef): Recurrence | null {
  if (def.subCount !== 1 || !def.general) return null;
  const params = def.general.params;
  const [n, ...rest] = params;
  const self = (a: Node): a is Extract<Node, { k: 'apply' }> => a.k === 'apply' && fnKey(a.name, a.sub?.length ?? 0) === def.key;
  // z_{n-1}(c) と、引数がそのまま同じ名前で渡っている呼び出しか
  const isPrev = (a: Node) => {
    if (!self(a) || a.sub!.length !== 1) return false;
    const s = a.sub![0];
    if (!(s.k === 'bin' && s.op === '-' && s.a.k === 'var' && s.a.name === n && s.b.k === 'num' && s.b.v === 1)) return false;
    const args = a.args ?? [];
    return args.length === rest.length && args.every((g, i) => g.k === 'var' && g.name === rest[i]);
  };
  // z_{n-1}(c) を PREV に置き換える。それ以外の形で自分を呼んでいたら（z_{n-2} など）ループにはできない
  const replace = (node: Node): Node => {
    if (isPrev(node)) return { k: 'var', name: PREV };
    if (self(node)) throw new NotRecurrence();
    return mapChildren(node, replace);
  };
  const noSelf = (node: Node): Node => {
    if (self(node)) throw new NotRecurrence();
    return mapChildren(node, noSelf);
  };

  try {
    // 初期値が別の行: z_0(c) = …、z_n(c) = …
    if (def.cases.length === 1 && def.cases[0].key.length === 1) {
      const c = def.cases[0];
      return { start: c.key[0], base: { params: c.params, body: noSelf(c.body) }, params, step: replace(def.general.body) };
    }
    // 初期値が条件分岐の中: z_n(c) = {n = 0: …, …}
    const body = def.general.body;
    if (def.cases.length === 0 && body.k === 'piecewise' && body.branches.length === 1 && body.otherwise) {
      const { cond, value } = body.branches[0];
      if (cond.ops.length !== 1 || cond.ops[0] !== '=') return null;
      const [l, r] = cond.items;
      const start =
        l.k === 'var' && l.name === n && r.k === 'num' ? r.v : r.k === 'var' && r.name === n && l.k === 'num' ? l.v : null;
      if (start === null || start !== Math.floor(start)) return null;
      return { start, base: { params, body: noSelf(value) }, params, step: replace(body.otherwise) };
    }
  } catch (e) {
    if (e instanceof NotRecurrence) return null;
    throw e;
  }
  return null;
}

// 引数の並びが同じか（NaN どうしも同じとみなす）
function sameArgs(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !(a[i] !== a[i] && b[i] !== b[i])) return false;
  return true;
}

const sameIv = (a: Iv, b: Iv) => a.lo === b.lo && a.hi === b.hi && a.def === b.def;

// 子ノードを f で置き換えた新しいノード
function mapChildren(n: Node, f: (c: Node) => Node): Node {
  switch (n.k) {
    case 'num':
    case 'var':
      return n;
    case 'bin':
      return { ...n, a: f(n.a), b: f(n.b) };
    case 'neg':
      return { ...n, a: f(n.a) };
    case 'member':
      return n.at ? { ...n, a: f(n.a), at: f(n.at) } : { ...n, a: f(n.a) };
    case 'call':
      return { ...n, args: n.args.map(f) };
    case 'apply':
      return { ...n, sub: n.sub?.map(f) ?? null, args: n.args?.map(f) ?? null };
    case 'piecewise':
      return {
        ...n,
        branches: n.branches.map((b) => ({ cond: { ...b.cond, items: b.cond.items.map(f) }, value: f(b.value) })),
        otherwise: n.otherwise ? f(n.otherwise) : null,
      };
    case 'tuple':
      return { ...n, items: n.items.map(f) };
    case 'bigop':
    case 'integral':
      return { ...n, lo: f(n.lo), hi: f(n.hi), body: f(n.body) };
    case 'deriv':
      return { ...n, body: f(n.body), at: n.at ? f(n.at) : null, ...(n.order ? { order: f(n.order) } : {}) };
    case 'lambda':
      return { ...n, body: f(n.body) };
    case 'compose':
      return { ...n, f: f(n.f), g: f(n.g) };
    case 'callExpr':
      return { ...n, callee: f(n.callee), args: n.args.map(f) };
    case 'matrix':
      return { k: 'matrix', rows: n.rows.map((r) => r.map(f)) };
    case 'transpose':
      return { ...n, a: f(n.a) };
    case 'matIndex':
      return { k: 'matIndex', a: f(n.a), row: f(n.row), col: f(n.col) };
  }
}

// 子ノード（apply 以外の走査用）
function childrenOf(n: Node): Node[] {
  switch (n.k) {
    case 'bin':
      return [n.a, n.b];
    case 'neg':
      return [n.a];
    case 'member':
      return n.at ? [n.a, n.at] : [n.a];
    case 'call':
      return n.args;
    case 'piecewise':
      return [...n.branches.flatMap((b) => [...b.cond.items, b.value]), ...(n.otherwise ? [n.otherwise] : [])];
    case 'tuple':
      return n.items;
    case 'matrix':
      return n.rows.flat();
    case 'transpose':
      return [n.a];
    case 'matIndex':
      return [n.a, n.row, n.col];
    default:
      return [];
  }
}

export function displayName(def: FnDef): string {
  if (def.subCount === 0) return def.name;
  // 一般項の行があれば、その添字の変数名で表示する（a_{n}、f_{unc,n}）
  const subs = def.general ? def.general.params.slice(0, def.subCount) : def.subNames ?? Array(def.subCount).fill('…');
  if (def.name.includes('*')) {
    let i = 0;
    return def.name.replace(/\*/g, () => subs[i++] ?? '…');
  }
  return `${def.name}_{${subs.join(',')}}`;
}

// 比較。eps（許容誤差）以内のずれなら成り立つとみなす。eps = 0 なら普通の比較
export function compare(op: CmpOp, a: number, b: number, eps = 0): boolean {
  switch (op) {
    case '=':
      return eps === 0 ? a === b : Math.abs(a - b) <= eps;
    case '!=':
      return a === a && b === b && !(eps === 0 ? a === b : Math.abs(a - b) <= eps);
    case '<':
      return a < b + eps;
    case '>':
      return a > b - eps;
    case '<=':
      return a <= b + eps;
    case '>=':
      return a >= b - eps;
  }
}

// 区間どうしの比較。eps の意味は compare と同じ
function compareIv(op: CmpOp, a: Iv, b: Iv, eps: number): 'yes' | 'no' | 'maybe' {
  if (a.def === 0 || b.def === 0) return 'no';
  const sure = a.def === 2 && b.def === 2;
  // 「どの2点を選んでも差が eps 以内」と「どの2点を選んでも差が eps より大きい」
  const allClose = a.hi - b.lo <= eps && b.hi - a.lo <= eps;
  const allFar = a.lo - b.hi > eps || b.lo - a.hi > eps;
  const v = ((): 'yes' | 'no' | 'maybe' => {
    switch (op) {
      case '<':
        return a.hi < b.lo + eps ? 'yes' : a.lo >= b.hi + eps ? 'no' : 'maybe';
      case '<=':
        return a.hi <= b.lo + eps ? 'yes' : a.lo > b.hi + eps ? 'no' : 'maybe';
      case '>':
        return a.lo > b.hi - eps ? 'yes' : a.hi <= b.lo - eps ? 'no' : 'maybe';
      case '>=':
        return a.lo >= b.hi - eps ? 'yes' : a.hi < b.lo - eps ? 'no' : 'maybe';
      case '=':
        return allClose ? 'yes' : allFar ? 'no' : 'maybe';
      case '!=':
        return allClose ? 'no' : allFar ? 'yes' : 'maybe';
    }
  })();
  return v === 'yes' && !sure ? 'maybe' : v;
}

// 候補の区間をまとめる。complete = 候補のどれかが必ず選ばれるか（false なら未定義の可能性あり）
function union(cands: Iv[], complete: boolean): Iv {
  const live = cands.filter((c) => c.def !== 0);
  if (live.length === 0) return iv.EMPTY;
  let lo = Infinity;
  let hi = -Infinity;
  let def: 0 | 1 | 2 = complete && live.length === cands.length ? 2 : 1;
  let cont = true;
  for (const c of live) {
    lo = Math.min(lo, c.lo);
    hi = Math.max(hi, c.hi);
    if (c.def < def) def = c.def;
    cont = cont && c.cont;
  }
  // 枝が切り替わる場所では値が飛ぶかもしれない
  if (cands.length > 1) cont = false;
  return { lo, hi, def, cont };
}

// 負の数の分数乗を、分母が奇数なら実数で返す（(-8)^(1/3) = -2）。0^0 は zeroPowZero（既定 NaN）
export function pow(a: number, b: number, zeroPowZero = NaN): number {
  if (a === 0 && b === 0) return zeroPowZero;
  if (a < 0 && !Number.isInteger(b)) {
    for (let q = 3; q <= 15; q += 2) {
      const p = Math.round(b * q);
      if (Math.abs(p / q - b) < 1e-12) {
        const r = Math.pow(-a, b);
        return p % 2 === 0 ? r : -r;
      }
    }
  }
  return Math.pow(a, b);
}
