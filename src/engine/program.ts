// 入力された全行をまとめて「プログラム」にする。
//   1. 各行をパースする
//   2. 定義（f(x)=…, a=…）を集める
//   3. 残りの行を「何を描くか」に分類する（y=f(x), x=g(y), 値の表示 …）
//   4. 描画する式を JS の関数（クロージャ）にコンパイルする

import { bin, type Node, type Statement } from './ast';
import { BUILTINS, CONSTANTS } from './builtins';
import * as iv from './interval';
import type { Iv } from './interval';
import { parseStatement, ParseError } from './parser';

export interface Row {
  id: string;
  latex: string;
  color: string;
  hidden?: boolean;
}

// コンパイル済みの式。x, y と関数の引数 a を受け取って数値を返す。
export type Evaluator = (x: number, y: number, a: number[]) => number;

// 区間版のコンパイル済みの式。x, y の区間を受け取り、式の値が必ず入る区間を返す。
export type IvEvaluator = (x: Iv, y: Iv, a: Iv[]) => Iv;

export type Plot =
  | {
      rowId: string;
      // 'explicit-y' なら y = f(x)（x を動かして y を求める）、'explicit-x' なら x = g(y)
      kind: 'explicit-y' | 'explicit-x';
      fn: Evaluator;
      color: string;
      // 1回評価するのにかかる演算数の概算
      cost: number;
    }
  | {
      rowId: string;
      // 陰関数・不等式。g(x, y) rel 0 を満たす場所を描く
      kind: 'implicit';
      rel: '=' | '>' | '>=';
      g: IvEvaluator;
      color: string;
      cost: number;
    };

export type RowResult =
  | { status: 'empty' }
  | { status: 'error'; message: string }
  | { status: 'definition'; message: string }
  | { status: 'value'; value: number }
  | { status: 'plot'; message: string }
  | { status: 'unsupported'; message: string };

export interface Program {
  results: Map<string, RowResult>;
  plots: Plot[];
}

class CompileError extends Error {}

interface FnDef {
  name: string;
  params: string[];
  body: Node;
  rowId: string;
}

interface VarDef {
  name: string;
  body: Node;
  rowId: string;
}

const RESERVED = new Set(['x', 'y', ...Object.keys(CONSTANTS)]);

type Classified =
  | { kind: 'fn'; def: FnDef }
  | { kind: 'var'; def: VarDef }
  | { kind: 'other'; stmt: Statement };

export function buildProgram(rows: Row[]): Program {
  const results = new Map<string, RowResult>();
  const plots: Plot[] = [];
  const fns = new Map<string, FnDef>();
  const vars = new Map<string, VarDef>();
  const others: { row: Row; stmt: Statement }[] = [];

  // 1, 2. パースして定義を集める
  for (const row of rows) {
    if (row.latex.trim() === '') {
      results.set(row.id, { status: 'empty' });
      continue;
    }
    let stmt: Statement;
    try {
      stmt = parseStatement(row.latex);
    } catch (e) {
      results.set(row.id, { status: 'error', message: e instanceof ParseError ? e.message : String(e) });
      continue;
    }
    const c = classifyDefinition(stmt, row.id);
    if (c.kind === 'other') {
      others.push({ row, stmt });
      continue;
    }
    const name = c.def.name;
    if (fns.has(name) || vars.has(name)) {
      results.set(row.id, { status: 'error', message: `"${name}" は既に定義されています` });
      continue;
    }
    if (c.kind === 'fn') fns.set(name, c.def);
    else vars.set(name, c.def);
  }

  const compiler = new Compiler(fns, vars);

  // 定義そのものにエラーがないか確かめる
  for (const def of fns.values()) {
    try {
      compiler.fn(def.name);
      results.set(def.rowId, { status: 'definition', message: `関数 ${def.name}(${def.params.join(', ')})` });
    } catch (e) {
      results.set(def.rowId, { status: 'error', message: errorMessage(e) });
    }
  }
  for (const def of vars.values()) {
    try {
      const deps = compiler.dependencies(def.body);
      const { fn } = compiler.compile(def.body, []);
      if (deps.size === 0) {
        results.set(def.rowId, { status: 'value', value: fn(NaN, NaN, []) });
      } else {
        results.set(def.rowId, { status: 'definition', message: `${[...deps].join(', ')} に依存する式` });
      }
    } catch (e) {
      results.set(def.rowId, { status: 'error', message: errorMessage(e) });
    }
  }

  // 3, 4. 描画する行を分類してコンパイルする
  for (const { row, stmt } of others) {
    try {
      const r = classifyPlot(stmt, compiler);
      if (r.status === 'value-expr') {
        const value = compiler.compile(r.body, []).fn(NaN, NaN, []);
        results.set(row.id, { status: 'value', value });
        continue;
      }
      if (r.status === 'unsupported') {
        results.set(row.id, { status: 'unsupported', message: r.message });
        continue;
      }
      if (r.status === 'implicit') {
        // 通常版のコンパイルでエラー（未定義の変数など）を先に検出し、コストも得る
        const { cost } = compiler.compile(r.body, []);
        const g = compiler.compileInterval(r.body, []);
        results.set(row.id, { status: 'plot', message: r.rel === '=' ? '陰関数' : '不等式' });
        if (!row.hidden) plots.push({ rowId: row.id, kind: 'implicit', rel: r.rel, g, color: row.color, cost });
        continue;
      }
      const { fn, cost } = compiler.compile(r.body, []);
      results.set(row.id, { status: 'plot', message: r.kind === 'explicit-y' ? 'y = f(x)' : 'x = g(y)' });
      if (!row.hidden) plots.push({ rowId: row.id, kind: r.kind, fn, color: row.color, cost });
    } catch (e) {
      results.set(row.id, { status: 'error', message: errorMessage(e) });
    }
  }

  return { results, plots };
}

function errorMessage(e: unknown): string {
  if (e instanceof CompileError || e instanceof ParseError) return e.message;
  if (e instanceof RangeError) return '定義が深すぎるか、循環しています';
  return String(e);
}

// f(x, y) = … や a = … を定義として取り出す
function classifyDefinition(stmt: Statement, rowId: string): Classified {
  const { lhs, op, rhs } = stmt;
  if (op !== '=' || !rhs) return { kind: 'other', stmt };

  if (lhs.k === 'apply' && !RESERVED.has(lhs.name) && lhs.args.every((a) => a.k === 'var')) {
    const params = lhs.args.map((a) => (a as { name: string }).name);
    return { kind: 'fn', def: { name: lhs.name, params, body: rhs, rowId } };
  }
  if (lhs.k === 'var' && !RESERVED.has(lhs.name)) {
    return { kind: 'var', def: { name: lhs.name, body: rhs, rowId } };
  }
  return { kind: 'other', stmt };
}

type PlotClass =
  | { status: 'plot'; kind: 'explicit-y' | 'explicit-x'; body: Node }
  | { status: 'implicit'; rel: '=' | '>' | '>='; body: Node }
  | { status: 'value-expr'; body: Node }
  | { status: 'unsupported'; message: string };

function classifyPlot(stmt: Statement, c: Compiler): PlotClass {
  const { lhs, op, rhs } = stmt;

  if (!op || !rhs) {
    const deps = c.dependencies(lhs);
    if (deps.size === 0) return { status: 'value-expr', body: lhs };
    if (!deps.has('y')) return { status: 'plot', kind: 'explicit-y', body: lhs };
    return { status: 'unsupported', message: 'x と y を両方含む式（色へのマッピング）は次のステップで対応予定です' };
  }

  const deps = new Set([...c.dependencies(lhs), ...c.dependencies(rhs)]);
  if (deps.size === 0) {
    return { status: 'unsupported', message: 'x か y を含む式にしてください' };
  }

  // 不等式は「左辺 − 右辺 > 0」の形にそろえる（< は左右を入れ替える）
  switch (op) {
    case '>':
    case '>=':
      return { status: 'implicit', rel: op, body: bin('-', lhs, rhs) };
    case '<':
      return { status: 'implicit', rel: '>', body: bin('-', rhs, lhs) };
    case '<=':
      return { status: 'implicit', rel: '>=', body: bin('-', rhs, lhs) };
  }

  // y = f(x) の形なら速い陽関数として描く
  const isVar = (n: Node, name: string) => n.k === 'var' && n.name === name;
  if (isVar(lhs, 'y') && !c.dependencies(rhs).has('y')) return { status: 'plot', kind: 'explicit-y', body: rhs };
  if (isVar(rhs, 'y') && !c.dependencies(lhs).has('y')) return { status: 'plot', kind: 'explicit-y', body: lhs };
  if (isVar(lhs, 'x') && !c.dependencies(rhs).has('x')) return { status: 'plot', kind: 'explicit-x', body: rhs };
  if (isVar(rhs, 'x') && !c.dependencies(lhs).has('x')) return { status: 'plot', kind: 'explicit-x', body: lhs };

  return { status: 'implicit', rel: '=', body: bin('-', lhs, rhs) };
}

interface Compiled {
  fn: Evaluator;
  cost: number;
}

class Compiler {
  private fnCache = new Map<string, Compiled>();
  private varCache = new Map<string, Compiled>();
  private ivFnCache = new Map<string, IvEvaluator>();
  private ivVarCache = new Map<string, IvEvaluator>();
  // コンパイル中の定義名。ここに再び出てきたら循環定義。
  private inProgress = new Set<string>();

  constructor(
    private fns: Map<string, FnDef>,
    private vars: Map<string, VarDef>,
  ) {}

  // 式が x, y のどちらに（定義を通じて間接的にでも）依存するか
  dependencies(node: Node, params: string[] = [], seen = new Set<string>()): Set<string> {
    const out = new Set<string>();
    const walk = (n: Node) => {
      switch (n.k) {
        case 'num':
          return;
        case 'var':
          if (params.includes(n.name)) return;
          if (n.name === 'x' || n.name === 'y') out.add(n.name);
          else if (this.vars.has(n.name) && !seen.has(n.name)) {
            seen.add(n.name);
            this.dependencies(this.vars.get(n.name)!.body, [], seen).forEach((d) => out.add(d));
          }
          return;
        case 'bin':
          walk(n.a);
          walk(n.b);
          return;
        case 'neg':
          walk(n.a);
          return;
        case 'call':
          n.args.forEach(walk);
          return;
        case 'apply': {
          n.args.forEach(walk);
          const f = this.fns.get(n.name);
          if (f && !seen.has(n.name)) {
            seen.add(n.name);
            this.dependencies(f.body, f.params, seen).forEach((d) => out.add(d));
          } else if (!f) {
            walk({ k: 'var', name: n.name });
          }
          return;
        }
      }
    };
    walk(node);
    return out;
  }

  fn(name: string): Compiled {
    const cached = this.fnCache.get(name);
    if (cached) return cached;
    if (this.inProgress.has(name)) throw new CompileError(`"${name}" の定義が循環しています`);
    const def = this.fns.get(name)!;
    this.inProgress.add(name);
    try {
      const c = this.compile(def.body, def.params);
      this.fnCache.set(name, c);
      return c;
    } finally {
      this.inProgress.delete(name);
    }
  }

  private variable(name: string): Compiled {
    const cached = this.varCache.get(name);
    if (cached) return cached;
    if (this.inProgress.has(name)) throw new CompileError(`"${name}" の定義が循環しています`);
    this.inProgress.add(name);
    try {
      const c = this.compile(this.vars.get(name)!.body, []);
      this.varCache.set(name, c);
      return c;
    } finally {
      this.inProgress.delete(name);
    }
  }

  // 区間版のコンパイル。構造は compile と同じで、計算を区間演算に置き換えたもの。
  // 循環定義や引数の数の誤りは、先に compile を通したときに検出済みという前提。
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
        if (this.fns.has(node.name)) {
          let body = this.ivFnCache.get(node.name);
          if (!body) {
            const def = this.fns.get(node.name)!;
            body = this.compileInterval(def.body, def.params);
            this.ivFnCache.set(node.name, body);
          }
          const bodyFn = body;
          const fs = node.args.map((a) => this.compileInterval(a, params));
          return (x, y, p) => bodyFn(x, y, fs.map((f) => f(x, y, p)));
        }
        return this.compileInterval({ k: 'bin', op: '*', a: { k: 'var', name: node.name }, b: node.args[0] }, params);
      }
    }
  }

  // 構文木をクロージャに変換する。毎回木をたどるより速い。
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
        if (!b) throw new CompileError(`関数 "${node.name}" はありません`);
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
        if (this.fns.has(node.name)) {
          const def = this.fns.get(node.name)!;
          if (def.params.length !== node.args.length) {
            throw new CompileError(`${node.name} の引数は ${def.params.length} 個です（${node.args.length} 個渡されました）`);
          }
          const body = this.fn(node.name);
          const bodyFn = body.fn;
          const args = node.args.map((a) => this.compile(a, params));
          const fs = args.map((a) => a.fn);
          const cost = args.reduce((s, a) => s + a.cost, body.cost + 1);
          return { fn: (x, y, p) => bodyFn(x, y, fs.map((f) => f(x, y, p))), cost };
        }
        // 関数でなければ掛け算: a(x+1) → a * (x+1)
        if (node.args.length !== 1) throw new CompileError(`"${node.name}" は関数として定義されていません`);
        return this.compile({ k: 'bin', op: '*', a: { k: 'var', name: node.name }, b: node.args[0] }, params);
      }
    }
    throw new CompileError('内部エラー: 未知のノード');
  }
}

// 負の数の分数乗を、分母が奇数なら実数で返す（(-8)^(1/3) = -2）
function pow(a: number, b: number): number {
  if (a < 0 && !Number.isInteger(b)) {
    // b = p/q（q が奇数の小さな分数）か調べる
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
