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
import { BUILTINS, CONSTANTS } from './builtins';
import * as iv from './interval';
import type { Iv } from './interval';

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
}

export interface VarDef {
  name: string;
  body: Node;
  rowId: string;
}

// 関数の中での引数の置き場所。引数は1つの配列 a に平らに並べて渡す（点の引数は成分の数だけ場所をとる）
export interface Param {
  name: string;
  offset: number;
  dim: number;
}

export interface Compiled {
  // 成分ごとの関数。数なら1つ
  fns: Evaluator[];
  cost: number;
}

interface Entry<F> {
  impls: F[];
  dim: number;
  cost: number;
  compiling: boolean;
  recursive: boolean;
}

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

// 引数の名前と次元から、引数の置き場所を決める
export function layout(names: string[], dims: number[]): Param[] {
  let offset = 0;
  return names.map((name, i) => {
    const p = { name, offset, dim: dims[i] };
    offset += dims[i];
    return p;
  });
}

const dimText = (d: number) => (d === 1 ? '数' : `${d} 次元の点`);

export class Compiler {
  private entries = new Map<string, Entry<Evaluator>>();
  private ivEntries = new Map<string, Entry<IvEvaluator>>();
  private varCache = new Map<string, Compiled>();
  private ivVarCache = new Map<string, IvEvaluator[]>();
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
          if (n.name === 'x' || n.name === 'y' || n.name === 't') out.add(n.name);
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
            if (f.general) walkBody(f.general);
            f.cases.forEach(walkBody);
          } else if (!f && !n.sub) {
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

  // 関数が引数だけで値が決まる（x, y, t に依存しない）か
  private isPure(def: FnDef): boolean {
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
        if (p) return p.dim;
        if (this.vars.has(node.name)) {
          if (stack.has('var:' + node.name)) return null;
          return this.shape(this.vars.get(node.name)!.body, [], new Set([...stack, 'var:' + node.name]));
        }
        return 1;
      }
      case 'neg':
        return this.shape(node.a, params, stack);
      case 'bin': {
        const a = this.shape(node.a, params, stack);
        const b = this.shape(node.b, params, stack);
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
            if (a !== b) throw new ShapeError(`${dimText(a)}と${dimText(b)}は掛けられません`);
            return 1; // 内積
          case '/':
            if (b !== null && b !== 1) throw new ShapeError('点で割ることはできません');
            return a;
          case '^':
            if ((a !== null && a !== 1) || (b !== null && b !== 1)) throw new ShapeError('点の累乗はできません');
            return 1;
        }
        return null;
      }
      case 'call':
        return 1;
      case 'member':
        return 1;
      case 'tuple':
        return node.items.length;
      case 'piecewise': {
        const dims = [...node.branches.map((b) => b.value), ...(node.otherwise ? [node.otherwise] : [])]
          .map((v) => this.shape(v, params, stack))
          .filter((d): d is number => d !== null);
        if (dims.length === 0) return null;
        if (dims.some((d) => d !== dims[0])) throw new ShapeError('条件分岐の枝ごとに、数か点か（次元）が違います');
        return dims[0];
      }
      case 'apply': {
        const r = this.resolveApply(node);
        if (r.kind === 'multiply') return this.shape(r.node, params, stack);
        const argDims = r.args.map((a) => this.shape(a, params, stack));
        if (argDims.some((d) => d === null)) return null;
        return this.fnShape(r.key, argDims as number[], stack);
      }
      case 'bigop':
        return node.op === 'prod' ? 1 : this.shape(node.body, withParam(params, node.v), stack);
      case 'integral':
        return this.shape(node.body, withParam(params, node.v), stack);
      case 'deriv':
        return this.shape(node.body, node.at ? withParam(params, node.v) : params, stack);
    }
  }

  // 関数の戻り値の次元（引数の次元ごとに決まる）
  fnShape(key: string, argDims: number[], stack = new Set<string>()): number | null {
    const sig = `${key}|${argDims.join(',')}`;
    const cached = this.shapeCache.get(sig);
    if (cached !== undefined) return cached;
    if (stack.has(sig)) return null;
    const def = this.fns.get(key)!;
    const inner = new Set([...stack, sig]);
    const bodies = [...(def.general ? [def.general] : []), ...def.cases];
    const dims = bodies
      .map((b) => this.shape(b.body, layout(b.params, argDims), inner))
      .filter((d): d is number => d !== null);
    if (dims.length === 0) return null;
    if (dims.some((d) => d !== dims[0])) throw new ShapeError(`${displayName(def)} の行ごとに、数か点か（次元）が違います`);
    this.shapeCache.set(sig, dims[0]);
    return dims[0];
  }

  private argDimsOf(def: FnDef, args: Node[], params: Param[]): number[] {
    const dims = args.map((a) => this.shape(a, params));
    if (dims.some((d) => d === null)) throw new ShapeError(`${displayName(def)} の引数の形が決まりません`);
    // 添字は数でなければならない（初期値と比べるため）
    if (dims.slice(0, def.subCount).some((d) => d !== 1)) throw new ShapeError('添字には数を書いてください（点は使えません）');
    return dims as number[];
  }

  // ---- 数値版 ----

  private variable(name: string): Compiled {
    const cached = this.varCache.get(name);
    if (cached) return cached;
    if (this.varsInProgress.has(name)) throw new CompileError(`"${name}" の定義が循環しています`);
    this.varsInProgress.add(name);
    try {
      const c = this.compile(this.vars.get(name)!.body, []);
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
    const dim = this.fnShape(key, argDims);
    if (dim === null) throw new CompileError(`${displayName(def)} は止まる場合（初期値や条件分岐の枝）がないため、値の形が決まりません`);
    const e: Entry<Evaluator> = { impls: [], dim, cost: 0, compiling: true, recursive: false };
    this.entries.set(sig, e);

    const general = def.general ? this.compile(def.general.body, layout(def.general.params, argDims)) : null;
    const cases = def.cases.map((c) => ({ key: c.key, ...this.compile(c.body, layout(c.params, argDims)) }));
    e.cost = Math.max(general?.cost ?? 0, ...cases.map((c) => c.cost));
    const n = def.subCount;

    for (let comp = 0; comp < dim; comp++) {
      let impl: Evaluator;
      const g = general?.fns[comp] ?? null;
      if (cases.length === 0) {
        impl = g!;
      } else {
        const cs = cases.map((c) => ({ key: c.key, fn: c.fns[comp] }));
        impl = (x, y, a) => {
          for (const c of cs) {
            let hit = true;
            for (let i = 0; i < n; i++) {
              if (a[i] !== c.key[i]) {
                hit = false;
                break;
              }
            }
            if (hit) return c.fn(x, y, a);
          }
          return g ? g(x, y, a) : NaN;
        };
      }
      e.impls.push(impl);
    }

    if (e.recursive) {
      const pure = this.isPure(def);
      const guarded = e.impls.map((inner): Evaluator => (x, y, a) => {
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
      });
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
      const loop = this.recurrenceLoop(def, argDims, dim, pure);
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
  private recurrenceLoop(def: FnDef, argDims: number[], dim: number, pure: boolean) {
    const rec = findRecurrence(def);
    if (!rec) return null;
    let step: Compiled;
    let base: Compiled;
    const params = layout(rec.params, argDims);
    const size = paramsSize(params);
    try {
      step = this.compile(rec.step, [...params, { name: PREV, offset: size, dim }]);
      base = this.compile(rec.base.body, layout(rec.base.params, argDims));
    } catch {
      return null;
    }
    if (step.fns.length !== dim || base.fns.length !== dim) return null;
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

  // 数（1次元）でなければならない場所
  compileScalar(node: Node, params: Param[], what = 'ここ'): { fn: Evaluator; cost: number } {
    const c = this.compile(node, params);
    if (c.fns.length !== 1) throw new ShapeError(`${what}には数が必要です（${dimText(c.fns.length)}が来ました）`);
    return { fn: c.fns[0], cost: c.cost };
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
        if (p) {
          return { fns: Array.from({ length: p.dim }, (_, i) => (_x: number, _y: number, a: number[]) => a[p.offset + i]), cost: 0 };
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
          return { fns: v.fns.map((f) => (x: number, y: number) => f(x, y, NO_ARGS)), cost: v.cost };
        }
        if (this.fns.has(node.name)) throw new CompileError(`"${node.name}" は関数です。${node.name}(…) のように呼んでください`);
        throw new CompileError(`"${node.name}" が定義されていません`);
      }

      case 'neg': {
        const a = this.compile(node.a, params);
        return { fns: a.fns.map((f) => (x: number, y: number, p: number[]) => -f(x, y, p)), cost: a.cost + a.fns.length };
      }

      case 'bin': {
        const a = this.compile(node.a, params);
        const b = this.compile(node.b, params);
        const [da, db] = [a.fns.length, b.fns.length];
        const cost = a.cost + b.cost;
        switch (node.op) {
          case '+':
          case '-': {
            if (da !== db) throw new ShapeError(`${dimText(da)}と${dimText(db)}は${node.op === '+' ? '足せません' : '引けません'}`);
            const fns = a.fns.map((fa, i) => {
              const fb = b.fns[i];
              return node.op === '+'
                ? (x: number, y: number, p: number[]) => fa(x, y, p) + fb(x, y, p)
                : (x: number, y: number, p: number[]) => fa(x, y, p) - fb(x, y, p);
            });
            return { fns, cost: cost + da };
          }
          case '*': {
            if (da === 1 && db === 1) {
              const [fa, fb] = [a.fns[0], b.fns[0]];
              return one((x, y, p) => fa(x, y, p) * fb(x, y, p), cost + 1);
            }
            if (da === 1 || db === 1) {
              // 数 × 点: 各成分を定数倍
              const [k, v] = da === 1 ? [a.fns[0], b.fns] : [b.fns[0], a.fns];
              return { fns: v.map((f) => (x: number, y: number, p: number[]) => k(x, y, p) * f(x, y, p)), cost: cost + v.length };
            }
            if (da !== db) throw new ShapeError(`${dimText(da)}と${dimText(db)}は掛けられません`);
            // 点 · 点: 内積
            const [fa, fb] = [a.fns, b.fns];
            return one((x, y, p) => {
              let s = 0;
              for (let i = 0; i < fa.length; i++) s += fa[i](x, y, p) * fb[i](x, y, p);
              return s;
            }, cost + 2 * da);
          }
          case '/': {
            if (db !== 1) throw new ShapeError('点で割ることはできません');
            const fb = b.fns[0];
            return { fns: a.fns.map((fa) => (x: number, y: number, p: number[]) => fa(x, y, p) / fb(x, y, p)), cost: cost + da };
          }
          case '^': {
            if (da !== 1 || db !== 1) throw new ShapeError('点の累乗はできません');
            const [fa, fb] = [a.fns[0], b.fns[0]];
            return one((x, y, p) => pow(fa(x, y, p), fb(x, y, p)), cost + 8);
          }
        }
        break;
      }

      case 'call': {
        const b = BUILTINS[node.name];
        if (!b) throw new CompileError(`"${node.name}" はこの場所では使えません`);
        const args = node.args.map((a) => this.compile(a, params));
        // |P| は点の長さ
        if (node.name === 'abs' && args.length === 1 && args[0].fns.length > 1) {
          const fs = args[0].fns;
          return one((x, y, p) => {
            let s = 0;
            for (const f of fs) {
              const v = f(x, y, p);
              s += v * v;
            }
            return Math.sqrt(s);
          }, args[0].cost + 2 * fs.length + 4);
        }
        if (args.some((a) => a.fns.length !== 1)) throw new ShapeError(`${node.name} の引数には数が必要です（点が来ました）`);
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
        const resolved = this.resolveApply(node);
        if (resolved.kind === 'multiply') return this.compile(resolved.node, params);
        const argDims = this.argDimsOf(resolved.def, resolved.args, params);
        const e = this.fnEntry(resolved.key, argDims);
        const args = resolved.args.map((a) => this.compile(a, params));
        const flat = args.flatMap((a) => a.fns);
        const cost = args.reduce((s, a) => s + a.cost, (e.compiling ? 0 : e.cost) + 1);
        const fns = Array.from({ length: e.dim }, (_, comp) => (x: number, y: number, p: number[]) => {
          const a = flat.map((f) => f(x, y, p));
          counters.calls++;
          return e.impls[comp](x, y, a);
        });
        return { fns, cost };
      }

      case 'piecewise': {
        const conds = node.branches.map((b) => this.compileCond(b.cond, params));
        const vals = node.branches.map((b) => this.compile(b.value, params));
        const other = node.otherwise ? this.compile(node.otherwise, params) : null;
        const dims = [...vals, ...(other ? [other] : [])].map((v) => v.fns.length);
        if (dims.some((d) => d !== dims[0])) throw new ShapeError('条件分岐の枝ごとに、数か点か（次元）が違います');
        const cf = conds.map((c) => c.fn);
        // 選ばれた枝だけを計算する。重さは「条件すべて + 一番重い枝」で見積もる
        const cost = conds.reduce((s, c) => s + c.cost, 0) + Math.max(other?.cost ?? 0, ...vals.map((v) => v.cost));
        const fns = Array.from({ length: dims[0] }, (_, comp) => {
          const vf = vals.map((v) => v.fns[comp]);
          const of = other?.fns[comp] ?? null;
          return (x: number, y: number, p: number[]) => {
            for (let i = 0; i < cf.length; i++) {
              if (cf[i](x, y, p)) return vf[i](x, y, p);
            }
            return of ? of(x, y, p) : NaN;
          };
        });
        return { fns, cost };
      }

      case 'tuple': {
        const items = node.items.map((n, i) => this.compileScalar(n, params, `点の第 ${i + 1} 成分`));
        return { fns: items.map((i) => i.fn), cost: items.reduce((s, i) => s + i.cost, 0) };
      }

      case 'member': {
        const a = this.compile(node.a, params);
        if (a.fns.length === 1) throw new ShapeError('.x などの成分は点にだけ使えます');
        if (node.index >= a.fns.length) throw new ShapeError(`${dimText(a.fns.length)}に .${'xyzw'[node.index]} はありません`);
        return { fns: [a.fns[node.index]], cost: a.cost };
      }

      case 'bigop': {
        const sym = node.op === 'sum' ? '∑' : '∏';
        const off = paramsSize(params);
        const lo = this.compileScalar(node.lo, params, `${sym} の開始`).fn;
        const hi = this.compileScalar(node.hi, params, `${sym} の終わり`).fn;
        const body = this.compile(node.body, withParam(params, node.v));
        if (node.op === 'prod' && body.fns.length !== 1) throw new ShapeError('∏ は数にだけ使えます');
        const isSum = node.op === 'sum';
        // 項の数は、開始と終わりが数で書かれていればわかる。そうでなければ 100 項と見積もる
        const terms = node.lo.k === 'num' && node.hi.k === 'num' ? Math.max(0, node.hi.v - node.lo.v + 1) : 100;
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
        return { fns, cost: (body.cost + 1) * terms };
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
        return { fns, cost: (body.cost + 2) * (SIMPSON_N + 1) };
      }

      case 'deriv':
        return this.compileDeriv(node, params);
    }
    throw new CompileError('内部エラー: 未知のノード');
  }

  // 数値微分: (f(v + h) - f(v - h)) / 2h。v は x, y, t、関数の引数、または f'(a) の位置
  private compileDeriv(node: Extract<Node, { k: 'deriv' }>, params: Param[]): Compiled {
    const step = (v: number) => DIFF_H * Math.max(1, Math.abs(v));
    const diff = (body: Compiled, shifted: (f: Evaluator) => Evaluator): Compiled => ({
      fns: body.fns.map(shifted),
      cost: body.cost * 2 + 4,
    });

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
    const p = findParam(params, node.v);
    if (p) {
      if (p.dim !== 1) throw new ShapeError('点の変数では微分できません');
      const i = p.offset;
      return diff(body, (f) => (x, y, a) => {
        const v = a[i];
        const h = step(v);
        const buf = a.slice();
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
  resolveApply(node: Extract<Node, { k: 'apply' }>):
    | { kind: 'call'; key: string; def: FnDef; args: Node[] }
    | { kind: 'multiply'; node: Node } {
    const subCount = node.sub?.length ?? 0;
    const key = fnKey(node.name, subCount);
    const def = this.fns.get(key);
    if (!def) {
      if (!node.sub && node.args) {
        // 関数でなければ掛け算: a(x+1) → a * (x+1)、k(1, 2) → k * (1, 2)
        const b: Node = node.args.length === 1 ? node.args[0] : { k: 'tuple', items: node.args };
        return { kind: 'multiply', node: { k: 'bin', op: '*', a: { k: 'var', name: node.name }, b } };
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
    const dim = this.fnShape(key, argDims) ?? 1;
    const e: Entry<IvEvaluator> = { impls: [], dim, cost: 0, compiling: true, recursive: false };
    this.ivEntries.set(sig, e);

    const general = def.general ? this.compileInterval(def.general.body, layout(def.general.params, argDims)) : null;
    const cases = def.cases.map((c) => ({ key: c.key, fns: this.compileInterval(c.body, layout(c.params, argDims)) }));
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
      const loop = this.ivRecurrenceLoop(def, argDims, dim, pure);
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
  private ivRecurrenceLoop(def: FnDef, argDims: number[], dim: number, pure: boolean) {
    const rec = findRecurrence(def);
    if (!rec) return null;
    let step: IvEvaluator[];
    let base: IvEvaluator[];
    const params = layout(rec.params, argDims);
    const size = paramsSize(params);
    try {
      step = this.compileInterval(rec.step, [...params, { name: PREV, offset: size, dim }]);
      base = this.compileInterval(rec.base.body, layout(rec.base.params, argDims));
    } catch {
      return null;
    }
    if (step.length !== dim || base.length !== dim) return null;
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
    if (fs.length !== 1) throw new ShapeError(`陰関数・不等式には数が必要です（${dimText(fs.length)}が来ました）`);
    return fs[0];
  }

  // 構造は compile と同じで、計算を区間演算に置き換えたもの。
  // エラー（未定義の変数など）は、先に compile を通したときに検出済みという前提。
  compileInterval(node: Node, params: Param[]): IvEvaluator[] {
    switch (node.k) {
      case 'num': {
        const v = iv.point(node.v);
        return [() => v];
      }

      case 'var': {
        const p = findParam(params, node.name);
        if (p) return Array.from({ length: p.dim }, (_, i) => (_x: Iv, _y: Iv, a: Iv[]) => a[p.offset + i]);
        if (node.name === 'x') return [(x) => x];
        if (node.name === 'y') return [(_x, y) => y];
        if (node.name === 't') return [() => iv.point(clock.t)];
        if (node.name in CONSTANTS) {
          const v = iv.point(CONSTANTS[node.name]);
          return [() => v];
        }
        let cached = this.ivVarCache.get(node.name);
        if (!cached) {
          cached = this.compileInterval(this.vars.get(node.name)!.body, []);
          this.ivVarCache.set(node.name, cached);
        }
        return cached.map((f) => (x: Iv, y: Iv) => f(x, y, NO_IV_ARGS));
      }

      case 'neg':
        return this.compileInterval(node.a, params).map((f) => (x: Iv, y: Iv, p: Iv[]) => iv.neg(f(x, y, p)));

      case 'bin': {
        const a = this.compileInterval(node.a, params);
        const b = this.compileInterval(node.b, params);
        switch (node.op) {
          case '+':
          case '-': {
            const op = node.op === '+' ? iv.add : iv.sub;
            return a.map((fa, i) => {
              const fb = b[i];
              return (x: Iv, y: Iv, p: Iv[]) => op(fa(x, y, p), fb(x, y, p));
            });
          }
          case '*': {
            if (a.length === 1 && b.length === 1) {
              const [fa, fb] = [a[0], b[0]];
              return [(x, y, p) => iv.mul(fa(x, y, p), fb(x, y, p))];
            }
            if (a.length === 1 || b.length === 1) {
              const [k, v] = a.length === 1 ? [a[0], b] : [b[0], a];
              return v.map((f) => (x: Iv, y: Iv, p: Iv[]) => iv.mul(k(x, y, p), f(x, y, p)));
            }
            return [
              (x, y, p) => {
                let s = iv.point(0);
                for (let i = 0; i < a.length; i++) s = iv.add(s, iv.mul(a[i](x, y, p), b[i](x, y, p)));
                return s;
              },
            ];
          }
          case '/': {
            const fb = b[0];
            return a.map((fa) => (x: Iv, y: Iv, p: Iv[]) => iv.div(fa(x, y, p), fb(x, y, p)));
          }
          case '^': {
            const [fa, fb] = [a[0], b[0]];
            return [(x, y, p) => iv.pow(fa(x, y, p), fb(x, y, p))];
          }
        }
        break;
      }

      case 'call': {
        const args = node.args.map((a) => this.compileInterval(a, params));
        if (node.name === 'abs' && args.length === 1 && args[0].length > 1) {
          const fs = args[0];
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
        const resolved = this.resolveApply(node);
        if (resolved.kind === 'multiply') return this.compileInterval(resolved.node, params);
        const argDims = this.argDimsOf(resolved.def, resolved.args, params);
        const e = this.ivFnEntry(resolved.key, argDims);
        const flat = resolved.args.flatMap((a) => this.compileInterval(a, params));
        return Array.from({ length: e.dim }, (_, comp) => (x: Iv, y: Iv, p: Iv[]) => e.impls[comp](x, y, flat.map((f) => f(x, y, p))));
      }

      case 'piecewise': {
        const conds = node.branches.map((b) => this.compileIvCond(b.cond, params));
        const vals = node.branches.map((b) => this.compileInterval(b.value, params));
        const other = node.otherwise ? this.compileInterval(node.otherwise, params) : null;
        return vals[0].map((_, comp) => {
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
      }

      case 'tuple':
        return node.items.map((n) => this.compileInterval(n, params)[0]);

      case 'member':
        return [this.compileInterval(node.a, params)[node.index]];

      case 'bigop': {
        // 開始と終わりが1点に決まるときだけ、区間のまま足し上げる
        const off = paramsSize(params);
        const lo = this.compileInterval(node.lo, params)[0];
        const hi = this.compileInterval(node.hi, params)[0];
        const body = this.compileInterval(node.body, withParam(params, node.v));
        const isSum = node.op === 'sum';
        return body.map((f) => (x: Iv, y: Iv, p: Iv[]) => {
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
      }

      case 'integral': {
        // ∫_a^b f ⊂ Σ (幅) × f(小区間)。区間を 32 個に分けて、それぞれの値の範囲 × 幅を足す
        const off = paramsSize(params);
        const lo = this.compileInterval(node.lo, params)[0];
        const hi = this.compileInterval(node.hi, params)[0];
        const body = this.compileInterval(node.body, withParam(params, node.v));
        const K = 32;
        return body.map((f) => (x: Iv, y: Iv, p: Iv[]) => {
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
      }

      case 'deriv':
        // 区間演算で数値微分すると範囲が大きくなりすぎて役に立たないので、「わからない」とする
        return Array.from({ length: this.shape(node, params) ?? 1 }, () => () => iv.UNKNOWN);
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
      return { ...n, a: f(n.a) };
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
      return { ...n, body: f(n.body), at: n.at ? f(n.at) : null };
  }
}

// 子ノード（apply 以外の走査用）
function childrenOf(n: Node): Node[] {
  switch (n.k) {
    case 'bin':
      return [n.a, n.b];
    case 'neg':
    case 'member':
      return [n.a];
    case 'call':
      return n.args;
    case 'piecewise':
      return [...n.branches.flatMap((b) => [...b.cond.items, b.value]), ...(n.otherwise ? [n.otherwise] : [])];
    case 'tuple':
      return n.items;
    default:
      return [];
  }
}

export function displayName(def: FnDef): string {
  if (def.subCount === 0) return def.name;
  // 一般項の行があれば、その添字の変数名で表示する（a_{n}）
  const subs = def.general ? def.general.params.slice(0, def.subCount) : Array(def.subCount).fill('…');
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

// 負の数の分数乗を、分母が奇数なら実数で返す（(-8)^(1/3) = -2）
export function pow(a: number, b: number): number {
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
