// AST の最適化パス: 定数畳み込み・記号微分・共通部分式除去（CSE）
// jsgen（CPU）と glsl（GPU）の両方から使うことで、どちらの描画でも計算量を減らす。

import { bin, fnKey, num, substitute, type Cond, type Node } from './ast';
import { BUILTINS, CONSTANTS } from './builtins';
import type { FnDef, VarDef } from './compiler';

const mapCond = (c: Cond, f: (n: Node) => Node): Cond => ({ items: c.items.map(f), ops: c.ops });

// 定数畳み込みと安全な代数的簡約（0 * x は x が NaN/Inf の可能性があるので畳まない）
export function foldConstants(node: Node): Node {
  switch (node.k) {
    case 'num':
    case 'var':
      return node;
    case 'neg': {
      const a = foldConstants(node.a);
      if (a.k === 'num') return num(-a.v);
      if (a.k === 'neg') return a.a;
      return { k: 'neg', a };
    }
    case 'bin': {
      const a = foldConstants(node.a);
      const b = foldConstants(node.b);
      if (a.k === 'num' && b.k === 'num') {
        let v = NaN;
        switch (node.op) {
          case '+':
            v = a.v + b.v;
            break;
          case '-':
            v = a.v - b.v;
            break;
          case '*':
            v = a.v * b.v;
            break;
          case '/':
            v = b.v !== 0 ? a.v / b.v : NaN;
            break;
          case '^':
            v = a.v > 0 || Number.isInteger(b.v) ? Math.pow(a.v, b.v) : NaN;
            break;
        }
        if (Number.isFinite(v)) return num(v);
      }
      if (node.op === '+') {
        if (a.k === 'num' && a.v === 0) return b;
        if (b.k === 'num' && b.v === 0) return a;
      } else if (node.op === '-') {
        if (b.k === 'num' && b.v === 0) return a;
        if (a.k === 'num' && a.v === 0) return foldConstants({ k: 'neg', a: b });
      } else if (node.op === '*') {
        if (a.k === 'num' && a.v === 1) return b;
        if (b.k === 'num' && b.v === 1) return a;
        if (a.k === 'num' && a.v === -1) return foldConstants({ k: 'neg', a: b });
        if (b.k === 'num' && b.v === -1) return foldConstants({ k: 'neg', a: a });
      } else if (node.op === '/') {
        if (b.k === 'num' && b.v === 1) return a;
      } else if (node.op === '^') {
        if (b.k === 'num' && b.v === 1) return a;
      }
      return { k: 'bin', op: node.op, a, b };
    }
    case 'call': {
      const args = node.args.map(foldConstants);
      if (args.every((a) => a.k === 'num') && Object.hasOwn(BUILTINS, node.name)) {
        const b = BUILTINS[node.name];
        if (args.length === b.arity) {
          const v = b.fn(...args.map((a) => (a as { k: 'num'; v: number }).v));
          if (Number.isFinite(v)) return num(v);
        }
      }
      return { k: 'call', name: node.name, args };
    }
    case 'apply':
      return {
        ...node,
        sub: node.sub ? node.sub.map(foldConstants) : null,
        args: node.args ? node.args.map(foldConstants) : null,
      };
    case 'piecewise':
      return {
        k: 'piecewise',
        branches: node.branches.map((br) => ({ cond: mapCond(br.cond, foldConstants), value: foldConstants(br.value) })),
        otherwise: node.otherwise ? foldConstants(node.otherwise) : null,
      };
    case 'tuple':
      return { k: 'tuple', items: node.items.map(foldConstants) };
    case 'member':
      return { ...node, a: foldConstants(node.a), at: node.at ? foldConstants(node.at) : undefined };
    case 'bigop':
      return { ...node, lo: foldConstants(node.lo), hi: foldConstants(node.hi), body: foldConstants(node.body) };
    case 'integral':
      return { ...node, lo: foldConstants(node.lo), hi: foldConstants(node.hi), body: foldConstants(node.body) };
    case 'deriv':
      return { ...node, body: foldConstants(node.body), at: node.at ? foldConstants(node.at) : null };
    case 'lambda':
    case 'compose':
    case 'callExpr':
      return node;
    case 'matrix':
      return { k: 'matrix', rows: node.rows.map((r) => r.map(foldConstants)) };
    case 'transpose':
      return { ...node, a: foldConstants(node.a) };
    case 'matIndex':
      return { k: 'matIndex', a: foldConstants(node.a), row: foldConstants(node.row), col: foldConstants(node.col) };
  }
}

// 変数 v について記号微分する。対応できない構文（条件分岐・再帰・積分など）があれば null を返す。
export function symbolicDeriv(
  node: Node,
  v: string,
  fns: Map<string, FnDef>,
  vars: Map<string, VarDef>,
  depth = 0,
): Node | null {
  if (depth > 24) return null;
  const d = (n: Node) => symbolicDeriv(n, v, fns, vars, depth + 1);
  const call1 = (name: string, a: Node): Node => ({ k: 'call', name, args: [a] });

  switch (node.k) {
    case 'num':
      return num(0);
    case 'var': {
      if (node.name === v) return num(1);
      if (Object.hasOwn(CONSTANTS, node.name) || node.name === 'x' || node.name === 'y' || node.name === 't') {
        return num(0);
      }
      const vd = vars.get(node.name);
      if (vd) return d(vd.body);
      return num(0);
    }
    case 'neg': {
      const da = d(node.a);
      return da ? { k: 'neg', a: da } : null;
    }
    case 'bin': {
      const { a, b, op } = node;
      const da = d(a);
      const db = d(b);
      if (!da || !db) return null;
      const isZero = (n: Node) => n.k === 'num' && n.v === 0;
      switch (op) {
        case '+':
          if (isZero(da)) return db;
          if (isZero(db)) return da;
          return bin('+', da, db);
        case '-':
          if (isZero(da)) return isZero(db) ? num(0) : { k: 'neg', a: db };
          if (isZero(db)) return da;
          return bin('-', da, db);
        case '*': {
          if (isZero(da) && isZero(db)) return num(0);
          if (isZero(da)) return bin('*', a, db);
          if (isZero(db)) return bin('*', da, b);
          return bin('+', bin('*', da, b), bin('*', a, db));
        }
        case '/': {
          if (isZero(da) && isZero(db)) return num(0);
          const numPart = isZero(da)
            ? { k: 'neg' as const, a: bin('*', a, db) }
            : isZero(db)
              ? bin('*', da, b)
              : bin('-', bin('*', da, b), bin('*', a, db));
          return bin('/', numPart, bin('^', b, num(2)));
        }
        case '^': {
          if (isZero(da) && isZero(db)) return num(0);
          if (isZero(db)) {
            // a^c -> c * a^(c-1) * a'
            return bin('*', bin('*', b, bin('^', a, bin('-', b, num(1)))), da);
          }
          if (isZero(da)) {
            // c^b -> c^b * ln(c) * b'
            return bin('*', bin('*', node, call1('ln', a)), db);
          }
          // a^b -> a^b * (b' * ln(a) + b * a' / a)
          return bin('*', node, bin('+', bin('*', db, call1('ln', a)), bin('/', bin('*', b, da), a)));
        }
      }
      return null;
    }
    case 'call': {
      if (node.args.length !== 1) return null;
      const u = node.args[0];
      const du = d(u);
      if (!du) return null;
      if (du.k === 'num' && du.v === 0) return num(0);
      const chain = (outer: Node) => (du.k === 'num' && du.v === 1 ? outer : bin('*', outer, du));
      switch (node.name) {
        case 'sin':
          return chain(call1('cos', u));
        case 'cos':
          return chain({ k: 'neg', a: call1('sin', u) });
        case 'tan':
          return chain(bin('/', num(1), bin('^', call1('cos', u), num(2))));
        case 'asin':
        case 'arcsin':
          return chain(bin('/', num(1), call1('sqrt', bin('-', num(1), bin('^', u, num(2))))));
        case 'acos':
        case 'arccos':
          return chain(bin('/', num(-1), call1('sqrt', bin('-', num(1), bin('^', u, num(2))))));
        case 'atan':
        case 'arctan':
          return chain(bin('/', num(1), bin('+', num(1), bin('^', u, num(2)))));
        case 'sinh':
          return chain(call1('cosh', u));
        case 'cosh':
          return chain(call1('sinh', u));
        case 'tanh':
          return chain(bin('/', num(1), bin('^', call1('cosh', u), num(2))));
        case 'exp':
          return chain(call1('exp', u));
        case 'ln':
          return chain(bin('/', num(1), u));
        case 'log':
          return chain(bin('/', num(1), bin('*', u, num(Math.LN10))));
        case 'log2':
          return chain(bin('/', num(1), bin('*', u, num(Math.LN2))));
        case 'sqrt':
          return chain(bin('/', num(0.5), call1('sqrt', u)));
        case 'cbrt':
          return chain(bin('/', num(1 / 3), bin('^', call1('cbrt', u), num(2))));
        case 'abs':
          return chain(call1('sign', u));
        default:
          return null;
      }
    }
    case 'apply': {
      // 単一式のユーザー定義関数はインライン展開して記号微分する
      const sub = node.sub ?? [];
      const args = node.args ?? [];
      const key = fnKey(node.name, sub.length);
      const def = fns.get(key);
      if (!def || def.cases.length > 0 || !def.general) return null;
      const allArgs = [...sub, ...args];
      if (allArgs.length !== def.general.params.length) return null;
      const env = new Map<string, Node>();
      def.general.params.forEach((p, i) => env.set(p, allArgs[i]));
      const inlined = substitute(def.general.body, env);
      return d(inlined);
    }
    default:
      return null;
  }
}

// 微分ノードを可能な範囲で記号微分＋定数畳み込みに置き換える
export function expandDerivs(node: Node, fns: Map<string, FnDef>, vars: Map<string, VarDef>): Node {
  switch (node.k) {
    case 'num':
    case 'var':
      return node;
    case 'neg':
      return { k: 'neg', a: expandDerivs(node.a, fns, vars) };
    case 'bin':
      return { k: 'bin', op: node.op, a: expandDerivs(node.a, fns, vars), b: expandDerivs(node.b, fns, vars) };
    case 'call':
      return { k: 'call', name: node.name, args: node.args.map((a) => expandDerivs(a, fns, vars)) };
    case 'apply':
      return {
        ...node,
        sub: node.sub ? node.sub.map((a) => expandDerivs(a, fns, vars)) : null,
        args: node.args ? node.args.map((a) => expandDerivs(a, fns, vars)) : null,
      };
    case 'piecewise':
      return {
        k: 'piecewise',
        branches: node.branches.map((br) => ({
          cond: mapCond(br.cond, (n) => expandDerivs(n, fns, vars)),
          value: expandDerivs(br.value, fns, vars),
        })),
        otherwise: node.otherwise ? expandDerivs(node.otherwise, fns, vars) : null,
      };
    case 'tuple':
      return { k: 'tuple', items: node.items.map((a) => expandDerivs(a, fns, vars)) };
    case 'member':
      return { ...node, a: expandDerivs(node.a, fns, vars), at: node.at ? expandDerivs(node.at, fns, vars) : undefined };
    case 'bigop':
      return { ...node, lo: expandDerivs(node.lo, fns, vars), hi: expandDerivs(node.hi, fns, vars), body: expandDerivs(node.body, fns, vars) };
    case 'integral':
      return { ...node, lo: expandDerivs(node.lo, fns, vars), hi: expandDerivs(node.hi, fns, vars), body: expandDerivs(node.body, fns, vars) };
    case 'lambda':
    case 'compose':
    case 'callExpr':
      return node;
    case 'matrix':
      return { k: 'matrix', rows: node.rows.map((r) => r.map((a) => expandDerivs(a, fns, vars))) };
    case 'transpose':
      return { ...node, a: expandDerivs(node.a, fns, vars) };
    case 'matIndex':
      return {
        k: 'matIndex',
        a: expandDerivs(node.a, fns, vars),
        row: expandDerivs(node.row, fns, vars),
        col: expandDerivs(node.col, fns, vars),
      };
    case 'deriv': {
      const body = expandDerivs(node.body, fns, vars);
      const at = node.at ? expandDerivs(node.at, fns, vars) : null;
      const order = node.order ? foldConstants(expandDerivs(node.order, fns, vars)) : undefined;
      if (order) {
        if (order.k === 'num' && Number.isInteger(order.v) && order.v >= 0 && order.v <= 100) {
          let cur: Node = body;
          let ok = true;
          for (let i = 0; i < order.v; i++) {
            const next = symbolicDeriv(cur, node.v, fns, vars);
            if (!next) {
              ok = false;
              break;
            }
            cur = foldConstants(next);
          }
          if (ok) {
            const replaced = at ? substitute(cur, new Map([[node.v, at]])) : cur;
            return foldConstants(replaced);
          }
        }
        return { k: 'deriv', v: node.v, body, at, order };
      }
      const sym = symbolicDeriv(body, node.v, fns, vars);
      if (sym) {
        const replaced = at ? substitute(sym, new Map([[node.v, at]])) : sym;
        return foldConstants(replaced);
      }
      return { k: 'deriv', v: node.v, body, at };
    }
  }
}

export function optimizeAst(node: Node, fns: Map<string, FnDef>, vars: Map<string, VarDef>): Node {
  return foldConstants(expandDerivs(node, fns, vars));
}

// ---- 共通部分式除去（CSE） ----
// 直線的に評価される純粋なスカラー部分式（2回以上出現し、演算を含むもの）をローカル変数に括り出す。
// piecewise の枝や bigop の内部には踏み込まないため、短絡評価やループ変数を壊さない。

export interface CseBinding {
  name: string;
  node: Node;
}

function isPureCseCandidate(n: Node, isScalar: (n: Node) => boolean): boolean {
  if (n.k === 'num' || n.k === 'var') return false;
  if (n.k !== 'bin' && n.k !== 'neg' && n.k !== 'call') return false;
  if (n.k === 'call' && n.name === 'len') return false;
  return isScalar(n);
}

// ノードの構造キーを作る（純粋でない子を含むときは null）
function structuralKey(n: Node, memo: Map<Node, string | null>): string | null {
  if (memo.has(n)) return memo.get(n)!;
  let k: string | null = null;
  switch (n.k) {
    case 'num':
      k = `N:${Object.is(n.v, -0) ? '-0' : n.v}`;
      break;
    case 'var':
      k = `V:${n.name}`;
      break;
    case 'neg': {
      const a = structuralKey(n.a, memo);
      k = a ? `NEG(${a})` : null;
      break;
    }
    case 'bin': {
      const a = structuralKey(n.a, memo);
      const b = structuralKey(n.b, memo);
      k = a && b ? `B${n.op}(${a},${b})` : null;
      break;
    }
    case 'call': {
      if (n.name === 'len') break;
      const args = n.args.map((a) => structuralKey(a, memo));
      k = args.every((x) => x !== null) ? `C:${n.name}(${args.join(',')})` : null;
      break;
    }
    default:
      k = null;
  }
  memo.set(n, k);
  return k;
}

export function extractCse(roots: Node[], isScalar: (n: Node) => boolean, prefix = 'p_cse'): { lets: CseBinding[]; roots: Node[] } {
  const keyMemo = new Map<Node, string | null>();
  const counts = new Map<string, number>();
  const sample = new Map<string, Node>();
  const order: string[] = [];

  // ポストオーダーで出現回数を数える（部分式が親より先に order に入る）
  const visit = (n: Node) => {
    switch (n.k) {
      case 'neg':
        visit(n.a);
        break;
      case 'bin':
        visit(n.a);
        visit(n.b);
        break;
      case 'call':
        if (n.name === 'len') return;
        for (const a of n.args) visit(a);
        break;
      case 'tuple':
        for (const a of n.items) visit(a);
        return;
      default:
        // piecewise / bigop / apply / integral / deriv の内側には踏み込まない
        return;
    }
    if (!isPureCseCandidate(n, isScalar)) return;
    const k = structuralKey(n, keyMemo);
    if (!k) return;
    const c = (counts.get(k) ?? 0) + 1;
    counts.set(k, c);
    if (c === 1) {
      sample.set(k, n);
      order.push(k);
    }
  };
  for (const r of roots) visit(r);

  const hoisted = new Map<string, string>();
  const lets: CseBinding[] = [];

  const rewrite = (n: Node, skipSelfKey?: string): Node => {
    const k = structuralKey(n, keyMemo);
    if (k && k !== skipSelfKey && hoisted.has(k)) {
      return { k: 'var', name: hoisted.get(k)! };
    }
    switch (n.k) {
      case 'neg':
        return { k: 'neg', a: rewrite(n.a) };
      case 'bin':
        return { k: 'bin', op: n.op, a: rewrite(n.a), b: rewrite(n.b) };
      case 'call':
        if (n.name === 'len') return n;
        return { k: 'call', name: n.name, args: n.args.map((a) => rewrite(a)) };
      case 'tuple':
        return { k: 'tuple', items: n.items.map((a) => rewrite(a)) };
      default:
        return n;
    }
  };

  for (const k of order) {
    if ((counts.get(k) ?? 0) < 2) continue;
    const name = `${prefix}${lets.length}`;
    const expr = rewrite(sample.get(k)!, k);
    lets.push({ name, node: expr });
    hoisted.set(k, name);
  }

  if (lets.length === 0) return { lets, roots };
  return { lets, roots: roots.map((r) => rewrite(r)) };
}
