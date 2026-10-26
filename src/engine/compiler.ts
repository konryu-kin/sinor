// 構文木を JS の関数（クロージャ）にコンパイルする。
//   compile          … 数値版（陽関数・点・色・音で使う）
//   compileInterval  … 区間版（陰関数・不等式で使う）
//   dependencies     … 式が x, y, t のどれに依存するか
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

// 時間 t（再生中に進む）。コンパイル済みの関数はこれを直接読む
export const clock = { t: 0 };

// 実行時の計数（計算の重さの評価に使う）
export const counters = { calls: 0 };

const MAX_DEPTH = 1000;
const MAX_IV_DEPTH = 60;
const MEMO_LIMIT = 200_000;

export interface FnBody {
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

interface Compiled {
  fn: Evaluator;
  cost: number;
}

interface Entry<F> {
  impl: F | null;
  cost: number;
  compiling: boolean;
  recursive: boolean;
}

export class Compiler {
  private entries = new Map<string, Entry<Evaluator>>();
  private ivEntries = new Map<string, Entry<IvEvaluator>>();
  private varCache = new Map<string, Compiled>();
  private ivVarCache = new Map<string, IvEvaluator>();
  private varsInProgress = new Set<string>();
  private depth = 0;
  private ivDepth = 0;

  constructor(
    readonly fns: Map<string, FnDef>,
    readonly vars: Map<string, VarDef>,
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
  fnEntry(key: string): Entry<Evaluator> {
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.compiling) existing.recursive = true;
      return existing;
    }
    const def = this.fns.get(key)!;
    const e: Entry<Evaluator> = { impl: null, cost: 0, compiling: true, recursive: false };
    this.entries.set(key, e);

    const general = def.general ? this.compile(def.general.body, def.general.params) : null;
    const cases = def.cases.map((c) => ({ key: c.key, ...this.compile(c.body, c.params) }));
    e.cost = Math.max(general?.cost ?? 0, ...cases.map((c) => c.cost));

    let impl: Evaluator;
    if (cases.length === 0) {
      impl = general!.fn;
    } else {
      const n = def.subCount;
      const g = general?.fn ?? null;
      impl = (x, y, a) => {
        for (const c of cases) {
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

    if (e.recursive) {
      const inner = impl;
      const guarded: Evaluator = (x, y, a) => {
        if (++this.depth > MAX_DEPTH) {
          this.depth--;
          throw new RecursionError(`${key} の再帰が深すぎます（${MAX_DEPTH} 段を超えました）`);
        }
        try {
          return inner(x, y, a);
        } catch (e) {
          // 上限より先にブラウザのスタックが尽きた場合も、同じエラーにそろえる
          if (e instanceof RangeError) throw new RecursionError(`${key} の再帰が深すぎます`);
          throw e;
        } finally {
          this.depth--;
        }
      };
      impl = guarded;
      // 数列のように引数だけで決まる関数は、計算した値を覚えておく
      if (this.isPure(def)) {
        const memo = new Map<string, number>();
        impl = (x, y, a) => {
          const k = a.join(',');
          const hit = memo.get(k);
          if (hit !== undefined) return hit;
          const v = guarded(x, y, a);
          if (memo.size < MEMO_LIMIT) memo.set(k, v);
          return v;
        };
      }
    }
    e.impl = impl;
    e.compiling = false;
    return e;
  }

  compile(node: Node, params: string[]): Compiled {
    switch (node.k) {
      case 'num': {
        const v = node.v;
        return { fn: () => v, cost: 0 };
      }

      case 'var': {
        const i = params.indexOf(node.name);
        if (i >= 0) return { fn: (_x, _y, a) => a[i], cost: 0 };
        if (node.name === 'x') return { fn: (x) => x, cost: 0 };
        if (node.name === 'y') return { fn: (_x, y) => y, cost: 0 };
        if (node.name === 't') return { fn: () => clock.t, cost: 0 };
        if (node.name in CONSTANTS) {
          const v = CONSTANTS[node.name];
          return { fn: () => v, cost: 0 };
        }
        if (this.vars.has(node.name)) {
          const v = this.variable(node.name);
          const f = v.fn;
          return { fn: (x, y) => f(x, y, []), cost: v.cost };
        }
        if (this.fns.has(node.name)) throw new CompileError(`"${node.name}" は関数です。${node.name}(…) のように呼んでください`);
        throw new CompileError(`"${node.name}" が定義されていません`);
      }

      case 'neg': {
        const a = this.compile(node.a, params);
        const fa = a.fn;
        return { fn: (x, y, p) => -fa(x, y, p), cost: a.cost + 1 };
      }

      case 'bin': {
        const a = this.compile(node.a, params);
        const b = this.compile(node.b, params);
        const fa = a.fn;
        const fb = b.fn;
        const cost = a.cost + b.cost + (node.op === '^' ? 8 : 1);
        switch (node.op) {
          case '+':
            return { fn: (x, y, p) => fa(x, y, p) + fb(x, y, p), cost };
          case '-':
            return { fn: (x, y, p) => fa(x, y, p) - fb(x, y, p), cost };
          case '*':
            return { fn: (x, y, p) => fa(x, y, p) * fb(x, y, p), cost };
          case '/':
            return { fn: (x, y, p) => fa(x, y, p) / fb(x, y, p), cost };
          case '^':
            return { fn: (x, y, p) => pow(fa(x, y, p), fb(x, y, p)), cost };
        }
        break;
      }

      case 'call': {
        const b = BUILTINS[node.name];
        if (!b) throw new CompileError(`"${node.name}" はこの場所では使えません`);
        if (b.arity !== 'variadic' && b.arity !== node.args.length) {
          throw new CompileError(`${node.name} の引数は ${b.arity} 個です（${node.args.length} 個渡されました）`);
        }
        const args = node.args.map((a) => this.compile(a, params));
        const cost = args.reduce((s, a) => s + a.cost, b.cost);
        const impl = b.fn;
        if (args.length === 1) {
          const f0 = args[0].fn;
          return { fn: (x, y, p) => impl(f0(x, y, p)), cost };
        }
        if (args.length === 2) {
          const f0 = args[0].fn;
          const f1 = args[1].fn;
          return { fn: (x, y, p) => impl(f0(x, y, p), f1(x, y, p)), cost };
        }
        const fs = args.map((a) => a.fn);
        return { fn: (x, y, p) => impl(...fs.map((f) => f(x, y, p))), cost };
      }

      case 'apply': {
        const resolved = this.resolveApply(node);
        if (resolved.kind === 'multiply') return this.compile(resolved.node, params);
        const e = this.fnEntry(resolved.key);
        const args = resolved.args.map((a) => this.compile(a, params));
        const fs = args.map((a) => a.fn);
        const cost = args.reduce((s, a) => s + a.cost, (e.compiling ? 0 : e.cost) + 1);
        return {
          fn: (x, y, p) => {
            const a = fs.map((f) => f(x, y, p));
            counters.calls++;
            return e.impl!(x, y, a);
          },
          cost,
        };
      }

      case 'piecewise': {
        const conds = node.branches.map((b) => this.compileCond(b.cond, params));
        const vals = node.branches.map((b) => this.compile(b.value, params));
        const other = node.otherwise ? this.compile(node.otherwise, params) : null;
        const cf = conds.map((c) => c.fn);
        const vf = vals.map((v) => v.fn);
        const of = other?.fn ?? null;
        // 選ばれた枝だけを計算する。重さは「条件すべて + 一番重い枝」で見積もる
        const cost = conds.reduce((s, c) => s + c.cost, 0) + Math.max(other?.cost ?? 0, ...vals.map((v) => v.cost));
        return {
          fn: (x, y, p) => {
            for (let i = 0; i < cf.length; i++) {
              if (cf[i](x, y, p)) return vf[i](x, y, p);
            }
            return of ? of(x, y, p) : NaN;
          },
          cost,
        };
      }

      case 'tuple':
        throw new CompileError('点 (a, b) は計算の中では使えません');
    }
    throw new CompileError('内部エラー: 未知のノード');
  }

  private compileCond(c: Cond, params: string[]): { fn: (x: number, y: number, a: number[]) => boolean; cost: number } {
    const items = c.items.map((n) => this.compile(n, params));
    const fs = items.map((i) => i.fn);
    const ops = c.ops;
    const cost = items.reduce((s, i) => s + i.cost, ops.length);
    if (ops.length === 0) {
      // 比較のない条件は「0 でなく、定義されている」とみなす
      const f = fs[0];
      return { fn: (x, y, p) => { const v = f(x, y, p); return v === v && v !== 0; }, cost };
    }
    return {
      fn: (x, y, p) => {
        let a = fs[0](x, y, p);
        for (let i = 0; i < ops.length; i++) {
          const b = fs[i + 1](x, y, p);
          if (!compare(ops[i], a, b)) return false;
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
      if (!node.sub && node.args && node.args.length === 1) {
        // 関数でなければ掛け算: a(x+1) → a * (x+1)
        return { kind: 'multiply', node: { k: 'bin', op: '*', a: { k: 'var', name: node.name }, b: node.args[0] } };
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

  private ivFnEntry(key: string): Entry<IvEvaluator> {
    const existing = this.ivEntries.get(key);
    if (existing) {
      if (existing.compiling) existing.recursive = true;
      return existing;
    }
    const def = this.fns.get(key)!;
    const e: Entry<IvEvaluator> = { impl: null, cost: 0, compiling: true, recursive: false };
    this.ivEntries.set(key, e);

    const general = def.general ? this.compileInterval(def.general.body, def.general.params) : null;
    const cases = def.cases.map((c) => ({ key: c.key, fn: this.compileInterval(c.body, c.params) }));
    const n = def.subCount;

    let impl: IvEvaluator;
    if (cases.length === 0) {
      impl = general!;
    } else {
      impl = (x, y, a) => {
        const cands: Iv[] = [];
        for (const c of cases) {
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
        if (general) cands.push(general(x, y, a));
        return union(cands, !!general);
      };
    }

    if (e.recursive) {
      const inner = impl;
      // 区間版では深すぎる再帰は「何もわからない」として打ち切る
      const guarded: IvEvaluator = (x, y, a) => {
        if (this.ivDepth >= MAX_IV_DEPTH) return iv.UNKNOWN;
        this.ivDepth++;
        try {
          return inner(x, y, a);
        } finally {
          this.ivDepth--;
        }
      };
      impl = guarded;
      if (this.isPure(def)) {
        const memo = new Map<string, Iv>();
        impl = (x, y, a) => {
          // 引数がすべて1点のときだけ覚えておく
          if (!a.every((v) => v.lo === v.hi && v.def === 2)) return guarded(x, y, a);
          const k = a.map((v) => v.lo).join(',');
          const hit = memo.get(k);
          if (hit) return hit;
          const v = guarded(x, y, a);
          if (memo.size < MEMO_LIMIT) memo.set(k, v);
          return v;
        };
      }
    }
    e.impl = impl;
    e.compiling = false;
    return e;
  }

  // 構造は compile と同じで、計算を区間演算に置き換えたもの。
  // エラー（未定義の変数など）は、先に compile を通したときに検出済みという前提。
  compileInterval(node: Node, params: string[]): IvEvaluator {
    switch (node.k) {
      case 'num': {
        const v = iv.point(node.v);
        return () => v;
      }

      case 'var': {
        const i = params.indexOf(node.name);
        if (i >= 0) return (_x, _y, a) => a[i];
        if (node.name === 'x') return (x) => x;
        if (node.name === 'y') return (_x, y) => y;
        if (node.name === 't') return () => iv.point(clock.t);
        if (node.name in CONSTANTS) {
          const v = iv.point(CONSTANTS[node.name]);
          return () => v;
        }
        let cached = this.ivVarCache.get(node.name);
        if (!cached) {
          cached = this.compileInterval(this.vars.get(node.name)!.body, []);
          this.ivVarCache.set(node.name, cached);
        }
        const f = cached;
        return (x, y) => f(x, y, []);
      }

      case 'neg': {
        const fa = this.compileInterval(node.a, params);
        return (x, y, p) => iv.neg(fa(x, y, p));
      }

      case 'bin': {
        const fa = this.compileInterval(node.a, params);
        const fb = this.compileInterval(node.b, params);
        const op = { '+': iv.add, '-': iv.sub, '*': iv.mul, '/': iv.div, '^': iv.pow }[node.op];
        return (x, y, p) => op(fa(x, y, p), fb(x, y, p));
      }

      case 'call': {
        const impl = iv.INTERVAL_BUILTINS[node.name];
        if (!impl) return () => iv.UNKNOWN;
        const fs = node.args.map((a) => this.compileInterval(a, params));
        if (fs.length === 1) {
          const f0 = fs[0];
          return (x, y, p) => impl(f0(x, y, p));
        }
        return (x, y, p) => impl(...fs.map((f) => f(x, y, p)));
      }

      case 'apply': {
        const resolved = this.resolveApply(node);
        if (resolved.kind === 'multiply') return this.compileInterval(resolved.node, params);
        const e = this.ivFnEntry(resolved.key);
        const fs = resolved.args.map((a) => this.compileInterval(a, params));
        return (x, y, p) => e.impl!(x, y, fs.map((f) => f(x, y, p)));
      }

      case 'piecewise': {
        const conds = node.branches.map((b) => this.compileIvCond(b.cond, params));
        const vals = node.branches.map((b) => this.compileInterval(b.value, params));
        const other = node.otherwise ? this.compileInterval(node.otherwise, params) : null;
        return (x, y, p) => {
          // 「満たすかもしれない」枝の値をすべて集める。必ず満たす枝が来たらそこで終わり
          const cands: Iv[] = [];
          for (let i = 0; i < conds.length; i++) {
            const v = conds[i](x, y, p);
            if (v === 'no') continue;
            cands.push(vals[i](x, y, p));
            if (v === 'yes') return union(cands, true);
          }
          if (other) cands.push(other(x, y, p));
          return union(cands, !!other);
        };
      }

      case 'tuple':
        return () => iv.UNKNOWN;
    }
  }

  private compileIvCond(c: Cond, params: string[]): (x: Iv, y: Iv, a: Iv[]) => 'yes' | 'no' | 'maybe' {
    const fs = c.items.map((n) => this.compileInterval(n, params));
    const ops = c.ops;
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
        const v = compareIv(ops[i], a, b);
        if (v === 'no') return 'no';
        if (v === 'maybe') result = 'maybe';
        a = b;
      }
      return result;
    };
  }
}

// 子ノード（apply 以外の走査用）
function childrenOf(n: Node): Node[] {
  switch (n.k) {
    case 'bin':
      return [n.a, n.b];
    case 'neg':
      return [n.a];
    case 'call':
      return n.args;
    case 'piecewise':
      return [...n.branches.flatMap((b) => [...b.cond.items, b.value]), ...(n.otherwise ? [n.otherwise] : [])];
    case 'tuple':
      return [...n.items, ...(n.restrict?.items ?? [])];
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

export function compare(op: CmpOp, a: number, b: number): boolean {
  switch (op) {
    case '=':
      return a === b;
    case '!=':
      return a !== b && a === a && b === b;
    case '<':
      return a < b;
    case '>':
      return a > b;
    case '<=':
      return a <= b;
    case '>=':
      return a >= b;
  }
}

function compareIv(op: CmpOp, a: Iv, b: Iv): 'yes' | 'no' | 'maybe' {
  if (a.def === 0 || b.def === 0) return 'no';
  const sure = a.def === 2 && b.def === 2;
  const v = ((): 'yes' | 'no' | 'maybe' => {
    switch (op) {
      case '<':
        return a.hi < b.lo ? 'yes' : a.lo >= b.hi ? 'no' : 'maybe';
      case '<=':
        return a.hi <= b.lo ? 'yes' : a.lo > b.hi ? 'no' : 'maybe';
      case '>':
        return a.lo > b.hi ? 'yes' : a.hi <= b.lo ? 'no' : 'maybe';
      case '>=':
        return a.lo >= b.hi ? 'yes' : a.hi < b.lo ? 'no' : 'maybe';
      case '=':
        if (a.lo === a.hi && b.lo === b.hi && a.lo === b.lo) return 'yes';
        return a.hi < b.lo || b.hi < a.lo ? 'no' : 'maybe';
      case '!=':
        if (a.lo === a.hi && b.lo === b.hi && a.lo === b.lo) return 'no';
        return a.hi < b.lo || b.hi < a.lo ? 'yes' : 'maybe';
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
