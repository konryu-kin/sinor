// 構文木をフラットな JavaScript 関数（new Function）にコンパイルする高速バックエンド。
// クロージャの多段呼び出しや毎回の引数配列確保をなくし、V8 の JIT がインライン展開できる形にする。
// 非対応の構文（一般の再帰・数値積分・動的添字など）は JsUnsupported を投げ、compiler.ts のクロージャ版にフォールバックする。

import { fnKey, type Cond, type Node } from './ast';
import { BUILTINS, CONSTANTS } from './builtins';
import {
  clock,
  COMPLEX,
  findParam,
  findRecurrence,
  layout,
  paramsSize,
  pow,
  PREV,
  slots,
  type Compiler,
  type Evaluator,
  type Param,
  type Recurrence,
} from './compiler';
import { cadd, cdiv, cmul, COMPLEX_FNS, cpow, csub } from './complex';
import { isMatrixShape, matDet, matInv, matPow, shapeDims, shapeFromDims } from './matrix';
import { extractCse, optimizeAst } from './optimize';

class JsUnsupported extends Error {}

// 生成した JS コードから参照するランタイム補助
const HELPERS = {
  pow,
  B: BUILTINS,
  CB: COMPLEX_FNS,
  cadd,
  csub,
  cmul,
  cdiv,
  cpow,
  matDet,
  matInv,
  matPow,
};

// 直接 Math.xxx に落とせる組み込み関数（関数テーブル参照より速い）
const DIRECT_MATH: Record<string, string> = {
  sin: 'Math.sin',
  cos: 'Math.cos',
  tan: 'Math.tan',
  asin: 'Math.asin',
  acos: 'Math.acos',
  atan: 'Math.atan',
  sinh: 'Math.sinh',
  cosh: 'Math.cosh',
  tanh: 'Math.tanh',
  asinh: 'Math.asinh',
  acosh: 'Math.acosh',
  atanh: 'Math.atanh',
  arcsinh: 'Math.asinh',
  arccosh: 'Math.acosh',
  arctanh: 'Math.atanh',
  exp: 'Math.exp',
  ln: 'Math.log',
  log: 'Math.log',
  log2: 'Math.log2',
  sqrt: 'Math.sqrt',
  cbrt: 'Math.cbrt',
  abs: 'Math.abs',
  floor: 'Math.floor',
  ceil: 'Math.ceil',
  round: 'Math.round',
  sign: 'Math.sign',
  sgn: 'Math.sign',
  min: 'Math.min',
  max: 'Math.max',
};

type JExpr = string[] & { complex?: true; mat?: [number, number] };
const cx = (code: string): JExpr => Object.assign([code], { complex: true as const });
const withJMat = (arr: string[], mat?: [number, number]): JExpr => (mat ? Object.assign(arr, { mat }) : arr);
const jDims = (e: JExpr): [number, number] => e.mat ?? [1, e.length];
const jShape = (e: JExpr): number => (e.complex ? COMPLEX : e.mat ? shapeFromDims(e.mat[0], e.mat[1]) : e.length);
const asPair = (e: JExpr) => (e.complex ? e[0] : `[${e[0]}, 0]`);

const lit = (v: number): string => {
  if (Number.isNaN(v)) return 'NaN';
  if (!Number.isFinite(v)) return v > 0 ? 'Infinity' : '(-Infinity)';
  return String(v);
};

// 1つの式（と引数）を高速な Evaluator[] にコンパイルする。非対応なら null を返す
export function compileFast(compiler: Compiler, node: Node, params: Param[]): Evaluator[] | null {
  try {
    return new JsGenerator(compiler).compile(node, params);
  } catch (e) {
    if (e instanceof JsUnsupported) return null;
    throw e;
  }
}

class JsGenerator {
  private defs: string[] = [];
  private names = new Map<string, string>();
  private done = new Set<string>();
  private active = new Set<string>();
  private varCache = new Map<string, JExpr>();
  private cseVars = new Set<string>();
  private tmpSeq = 0;

  constructor(private c: Compiler) {}

  compile(node: Node, params: Param[]): Evaluator[] {
    const opt = optimizeAst(node, this.c.fns, this.c.vars);
    const { lets, roots } = extractCse([opt], (n) => this.c.shape(n, params) === 1);
    const prevCse = new Set(this.cseVars);
    const cseLines: string[] = [];
    for (const b of lets) {
      const e = this.scalar(b.node, params);
      cseLines.push(`const ${b.name} = ${e};`);
      this.cseVars.add(b.name);
    }
    const out = this.expr(roots[0], params);
    this.cseVars = prevCse;
    if (out.complex) throw new JsUnsupported('複素数のトップレベル出力');
    const totalArgs = paramsSize(params);
    const unpack = totalArgs > 0 ? Array.from({ length: totalArgs }, (_, i) => `const a${i} = _a[${i}];`).join(' ') : '';
    const preamble = [unpack, ...cseLines].filter(Boolean).join(' ');
    const fns = out.map((expr) => `(x, y, _a) => { ${preamble} return ${expr}; }`).join(',\n  ');
    const code = `${this.defs.join('\n')}\nreturn [\n  ${fns}\n];`;
    let factory: (clk: typeof clock, h: typeof HELPERS) => Evaluator[];
    try {
      factory = new Function('clock', 'H', code) as (clk: typeof clock, h: typeof HELPERS) => Evaluator[];
    } catch {
      throw new JsUnsupported('動的コード生成が無効');
    }
    return factory(clock, HELPERS);
  }

  private name(prefix: string, key: string): string {
    const k = prefix + key;
    if (!this.names.has(k)) this.names.set(k, `_${prefix}${this.names.size}`);
    return this.names.get(k)!;
  }

  private emitVar(name: string): JExpr {
    const cached = this.varCache.get(name);
    if (cached) return cached;
    const def = this.c.vars.get(name)!;
    const body = def.body;
    const shape = this.c.shape(body) ?? 1;
    const complex = shape === COMPLEX;
    const mat = isMatrixShape(shape) ? shapeDims(shape)! : undefined;
    const dim = slots(shape);
    const deps = this.c.dependencies(body, []);

    if (!deps.has('x') && !deps.has('y')) {
      // 定数または t のみに依存する変数は、同じ clock.t のあいだ 1 回だけ計算してローカル変数にキャッシュする
      const base = this.name('v', name);
      const vs = this.expr(body, []);
      if (complex) {
        const res = cx(`(${base}(), ${base}_v)`);
        this.varCache.set(name, res);
        this.defs.push(
          `let ${base}_t = NaN, ${base}_v = [NaN, NaN];\n` +
            `function ${base}() { if (clock.t !== ${base}_t) { const x = NaN, y = NaN; ${base}_v = ${asPair(vs)}; ${base}_t = clock.t; } }`,
        );
        return res;
      }
      const res: JExpr = withJMat(Array.from({ length: dim }, (_, i) => `(${base}(), ${base}_${i})`), mat);
      this.varCache.set(name, res);
      const decls = Array.from({ length: dim }, (_, i) => `${base}_${i} = NaN`).join(', ');
      const assigns = vs.map((v, i) => `${base}_${i} = ${v};`).join(' ');
      this.defs.push(
        `let ${base}_t = NaN, ${decls};\nfunction ${base}() { if (clock.t !== ${base}_t) { const x = NaN, y = NaN; ${assigns} ${base}_t = clock.t; } }`,
      );
      return res;
    }

    // x, y に依存する変数は成分ごとの関数にする
    const fnames = complex ? [this.name('v', name)] : Array.from({ length: dim }, (_, i) => this.name('v', `${name}:${i}`));
    const res: JExpr = complex ? cx(`${fnames[0]}(x, y)`) : withJMat(fnames.map((f) => `${f}(x, y)`), mat);
    this.varCache.set(name, res);
    const vs = this.expr(body, []);
    if (complex) {
      this.defs.push(`function ${fnames[0]}(x, y) { return ${asPair(vs)}; }`);
    } else {
      fnames.forEach((f, i) => this.defs.push(`function ${f}(x, y) { return ${vs[i]}; }`));
    }
    return res;
  }

  private emitFn(key: string, argDims: number[]): { fnames: string[]; complex: boolean; mat?: [number, number] } {
    const sig = `${key}|${argDims.join(',')}`;
    const def = this.c.fns.get(key)!;
    if (def.external) throw new JsUnsupported('外部サンプラー');
    if (def.ode) throw new JsUnsupported('ODE 関数');
    const shape = this.c.fnShape(key, argDims);
    if (shape === null) throw new JsUnsupported('形が決まらない関数');
    const complex = shape === COMPLEX;
    const mat = isMatrixShape(shape) ? shapeDims(shape)! : undefined;
    const dim = slots(shape);
    const fnames = complex ? [this.name('f', sig)] : Array.from({ length: dim }, (_, i) => this.name('f', `${sig}:${i}`));
    if (this.done.has(sig)) return { fnames, complex, mat };
    if (this.active.has(sig)) throw new JsUnsupported('再帰する関数');
    this.active.add(sig);

    const rec = findRecurrence(def);
    if (rec) {
      this.emitRecurrence(rec, argDims, shape, fnames);
      this.done.add(sig);
      this.active.delete(sig);
      return { fnames, complex, mat };
    }

    const total = argDims.reduce((s, d) => s + slots(d), 0);
    const sigParams = ['x', 'y', ...Array.from({ length: total }, (_, i) => `a${i}`)].join(', ');
    const general = def.general ? this.expr(def.general.body, layout(def.general.params, argDims)) : null;
    const cases = def.cases.map((c) => ({ key: c.key, vs: this.expr(c.body, layout(c.params, argDims)) }));
    const test = (k: number[]) => k.map((v, i) => `a${i} === ${lit(v)}`).join(' && ');

    if (complex) {
      const lines = cases.map((c) => `if (${test(c.key)}) return ${asPair(c.vs)};`);
      lines.push(`return ${general ? asPair(general) : '[NaN, NaN]'};`);
      this.defs.push(`function ${fnames[0]}(${sigParams}) { ${lines.join(' ')} }`);
    } else {
      for (let comp = 0; comp < dim; comp++) {
        const lines = cases.map((c) => `if (${test(c.key)}) return ${c.vs[comp]};`);
        lines.push(`return ${general ? general[comp] : 'NaN'};`);
        this.defs.push(`function ${fnames[comp]}(${sigParams}) { ${lines.join(' ')} }`);
      }
    }
    this.done.add(sig);
    this.active.delete(sig);
    return { fnames, complex, mat };
  }

  // 1つ前の項だけで決まる漸化式を JS のループとして出す
  private emitRecurrence(rec: Recurrence, argDims: number[], shape: number, fnames: string[]) {
    const params = layout(rec.params, argDims);
    const total = paramsSize(params);
    const complex = shape === COMPLEX;
    const dim = slots(shape);
    const prev = Array.from({ length: dim }, (_, i) => `_p${i}`);
    const stepParams: Param[] = [...params, { name: PREV, offset: total, dim, complex }];
    const base = this.expr(rec.base.body, layout(rec.base.params, argDims));
    const step = this.expr(rec.step, stepParams);
    const sigParams = ['x', 'y', ...Array.from({ length: total }, (_, i) => `a${i}`)].join(', ');
    const init = `const _n = a0; if (_n < ${lit(rec.start)} || _n !== Math.floor(_n) || _n - ${lit(rec.start)} > 100000) return ${complex ? '[NaN, NaN]' : 'NaN'}; a0 = ${lit(rec.start)};`;

    if (complex) {
      const stepFixed = asPair(step).replace(new RegExp(`\\ba${total}\\b`, 'g'), '_p0').replace(new RegExp(`\\ba${total + 1}\\b`, 'g'), '_p1');
      this.defs.push(
        `function ${fnames[0]}(${sigParams}) { ${init} let _v = ${asPair(base)}; let _p0 = _v[0], _p1 = _v[1]; ` +
          `for (let _k = ${lit(rec.start)} + 1; _k <= _n; _k++) { a0 = _k; const _t = ${stepFixed}; _p0 = _t[0]; _p1 = _t[1]; } ` +
          `return [_p0, _p1]; }`,
      );
      return;
    }

    const helper = this.name('r', fnames[0]);
    const stepFixed = step.map((s) => {
      let out = s;
      for (let i = 0; i < dim; i++) out = out.replace(new RegExp(`\\ba${total + i}\\b`, 'g'), prev[i]);
      return out;
    });
    const decls = prev.map((p, i) => `let ${p} = ${base[i]};`).join(' ');
    const body = `${stepFixed.map((s, i) => `const _t${i} = ${s};`).join(' ')} ${prev.map((p, i) => `${p} = _t${i};`).join(' ')}`;
    this.defs.push(
      `function ${helper}(${sigParams}) { ${init.replace('return NaN;', `return [${prev.map(() => 'NaN').join(', ')}];`)} ${decls} ` +
        `for (let _k = ${lit(rec.start)} + 1; _k <= _n; _k++) { a0 = _k; ${body} } return [${prev.join(', ')}]; }`,
    );
    const callArgs = ['x', 'y', ...Array.from({ length: total }, (_, i) => `a${i}`)].join(', ');
    for (let comp = 0; comp < dim; comp++) {
      this.defs.push(`function ${fnames[comp]}(${sigParams}) { return ${helper}(${callArgs})[${comp}]; }`);
    }
  }

  private scalar(node: Node, params: Param[]): string {
    const v = this.expr(node, params);
    if (v.complex || v.length !== 1) throw new JsUnsupported('実数が必要');
    return v[0];
  }

  private expr(node: Node, params: Param[]): JExpr {
    switch (node.k) {
      case 'num':
        return [lit(node.v)];
      case 'var': {
        if (this.cseVars.has(node.name)) return [node.name];
        const p = findParam(params, node.name);
        if (p?.complex) return cx(`[a${p.offset}, a${p.offset + 1}]`);
        if (p) return withJMat(Array.from({ length: p.dim }, (_, i) => `a${p.offset + i}`), p.mat);
        if (node.name === 'x' || node.name === 'y') return [node.name];
        if (node.name === 't') return ['clock.t'];
        if (Object.hasOwn(CONSTANTS, node.name)) return [lit(CONSTANTS[node.name])];
        if (!this.c.vars.has(node.name) && this.c.isImaginaryUnit(node.name, params)) return cx('[0, 1]');
        return this.emitVar(node.name);
      }
      case 'neg': {
        const a = this.expr(node.a, params);
        if (a.complex) return cx(`((_c) => [-_c[0], -_c[1]])(${a[0]})`);
        return withJMat(a.map((v) => `(-(${v}))`), a.mat);
      }
      case 'matrix': {
        const rows = node.rows.length;
        const cols = node.rows[0].length;
        const out: string[] = [];
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) out.push(this.scalar(node.rows[r][c], params));
        }
        return withJMat(out, rows >= 2 ? [rows, cols] : undefined);
      }
      case 'transpose': {
        const unwrapped = this.c.rewriteUnparenTranspose(node, params);
        if (unwrapped) return this.expr(unwrapped, params);
        const a = this.expr(node.a, params);
        if (a.complex) throw new JsUnsupported('複素数の転置');
        const [rows, cols] = jDims(a);
        const out = new Array<string>(rows * cols);
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) out[c * rows + r] = a[r * cols + c];
        }
        return withJMat(out, cols >= 2 ? [cols, rows] : undefined);
      }
      case 'matIndex': {
        const a = this.expr(node.a, params);
        if (a.complex) throw new JsUnsupported('複素数の成分');
        const [rows, cols] = jDims(a);
        if (node.row.k === 'num' && node.col.k === 'num' && Number.isInteger(node.row.v) && Number.isInteger(node.col.v)) {
          const r = node.row.v;
          const c = node.col.v;
          return [r >= 1 && r <= rows && c >= 1 && c <= cols ? a[(r - 1) * cols + (c - 1)] : 'NaN'];
        }
        throw new JsUnsupported('動的行列添字');
      }
      case 'bin': {
        const a = this.expr(node.a, params);
        const b = this.expr(node.b, params);
        if (a.complex || b.complex) {
          const pa = asPair(a);
          const pb = asPair(b);
          switch (node.op) {
            case '+':
              return cx(`H.cadd(${pa}, ${pb})`);
            case '-':
              return cx(`H.csub(${pa}, ${pb})`);
            case '*':
              return cx(`H.cmul(${pa}, ${pb})`);
            case '/':
              return cx(`H.cdiv(${pa}, ${pb})`);
            case '^':
              return cx(`H.cpow(${pa}, ${pb}, ${lit(this.c.zeroPowZero)})`);
          }
        }
        switch (node.op) {
          case '+':
          case '-':
            return withJMat(a.map((v, i) => `(${v} ${node.op} ${b[i]})`), a.mat);
          case '*':
            if (a.length === 1 && b.length === 1) return [`(${a[0]} * ${b[0]})`];
            if (a.length === 1) return withJMat(b.map((v) => `(${a[0]} * ${v})`), b.mat);
            if (b.length === 1) return withJMat(a.map((v) => `(${v} * ${b[0]})`), a.mat);
            if (!a.mat && !b.mat) return [`(${a.map((v, i) => `(${v} * ${b[i]})`).join(' + ')})`];
            {
              const [ra, ca] = jDims(a);
              let [rb, cb] = jDims(b);
              if (a.mat && !b.mat && rb === 1 && ca === cb) {
                rb = cb;
                cb = 1;
              }
              const out: string[] = [];
              for (let r = 0; r < ra; r++) {
                for (let c = 0; c < cb; c++) {
                  const terms: string[] = [];
                  for (let j = 0; j < ca; j++) terms.push(`(${a[r * ca + j]} * ${b[j * cb + c]})`);
                  out.push(`(${terms.join(' + ')})`);
                }
              }
              return withJMat(out, ra >= 2 ? [ra, cb] : undefined);
            }
          case '/':
            return withJMat(a.map((v) => `(${v} / ${b[0]})`), a.mat);
          case '^':
            if (a.mat) {
              const [ra] = a.mat;
              const arrExpr = `[${a.join(', ')}]`;
              const fn = this.name('m', `${this.tmpSeq++}`);
              const off = paramsSize(params);
              const sig = ['x', 'y', ...Array.from({ length: off }, (_, i) => `a${i}`)].join(', ');
              const callArgs = ['x', 'y', ...Array.from({ length: off }, (_, i) => `a${i}`)].join(', ');
              const isInv = node.b.k === 'neg' && node.b.a.k === 'num' && node.b.a.v === 1;
              const body = isInv ? `H.matInv(${arrExpr}, ${ra})` : `H.matPow(${arrExpr}, ${ra}, ${b[0]})`;
              this.defs.push(`function ${fn}(${sig}) { return ${body}; }`);
              return withJMat(Array.from({ length: ra * ra }, (_, idx) => `${fn}(${callArgs})[${idx}]`), a.mat);
            }
            if (node.b.k === 'num' && node.b.v === 2) {
              const t = `_s${this.tmpSeq++}`;
              return [`((${t}) => ${t} * ${t})(${a[0]})`];
            }
            if (node.b.k === 'num' && node.b.v === 3) {
              const t = `_s${this.tmpSeq++}`;
              return [`((${t}) => ${t} * ${t} * ${t})(${a[0]})`];
            }
            return [`H.pow(${a[0]}, ${b[0]}, ${lit(this.c.zeroPowZero)})`];
        }
        break;
      }
      case 'call': {
        if (node.name === 'abs' && node.args.length === 1) {
          const listLen = this.c.finiteListLength(node.args[0], params);
          if (listLen !== null) return [lit(listLen)];
        }
        const parts = node.args.map((a) => this.expr(a, params));
        if (parts.length === 1 && parts[0].complex) {
          const v = parts[0][0];
          if (Object.hasOwn(COMPLEX_FNS, node.name)) return cx(`H.CB.${node.name}(${v})`);
          switch (node.name) {
            case 'abs':
              return [`((_z) => Math.hypot(_z[0], _z[1]))(${v})`];
            case 're':
              return [`(${v})[0]`];
            case 'im':
              return [`(${v})[1]`];
            case 'arg':
              return [`((_z) => Math.atan2(_z[1], _z[0]))(${v})`];
            case 'conj':
              return cx(`((_z) => [_z[0], -_z[1]])(${v})`);
          }
          throw new JsUnsupported(`複素数の関数 ${node.name}`);
        }
        if (parts.some((p) => p.complex)) throw new JsUnsupported(`複素数の関数 ${node.name}`);
        if ((node.name === 'det' || node.name === 'tr') && parts.length === 1) {
          const a0 = parts[0];
          const [r] = jDims(a0);
          if (r === 1) return [a0[0]];
          if (node.name === 'tr') {
            const diag = Array.from({ length: r }, (_, i) => a0[i * r + i]);
            return [`(${diag.join(' + ')})`];
          }
          return [`H.matDet([${a0.join(', ')}], ${r})`];
        }
        if (node.name === 'abs' && parts.length === 1 && parts[0].length > 1) {
          const a0 = parts[0];
          if (a0.mat && a0.mat[1] !== 1) return [`H.matDet([${a0.join(', ')}], ${a0.mat[0]})`];
          return [`Math.hypot(${a0.join(', ')})`];
        }
        if (parts.some((p) => p.length !== 1)) throw new JsUnsupported(`点の関数 ${node.name}`);
        const args = parts.map((p) => p[0]);
        const direct = Object.hasOwn(DIRECT_MATH, node.name) ? DIRECT_MATH[node.name] : undefined;
        if (direct) return [`${direct}(${args.join(', ')})`];
        if (node.name === 'mod') return [`(((${args[0]} % ${args[1]}) + ${args[1]}) % ${args[1]})`];
        if (Object.hasOwn(BUILTINS, node.name)) return [`H.B.${node.name}.fn(${args.join(', ')})`];
        throw new JsUnsupported(`未対応の関数 ${node.name}`);
      }
      case 'apply': {
        const resolved = this.c.resolveApply(node, params);
        if (resolved.kind === 'multiply') return this.expr(resolved.node, params);
        if (resolved.kind === 'matIndex') {
          return this.expr({ k: 'matIndex', a: resolved.target, row: resolved.row, col: resolved.col }, params);
        }
        const all = resolved.args.map((a) => this.expr(a, params));
        const argDims = all.map((a) => jShape(a));
        const { fnames, complex, mat } = this.emitFn(resolved.key, argDims);
        const flatArgs: string[] = [];
        all.forEach((a) => {
          if (a.complex) {
            flatArgs.push(`...(${a[0]})`);
          } else {
            flatArgs.push(...a);
          }
        });
        const call = (f: string) => `${f}(x, y${flatArgs.length ? ', ' + flatArgs.join(', ') : ''})`;
        return complex ? cx(call(fnames[0])) : withJMat(fnames.map(call), mat);
      }
      case 'piecewise': {
        const conds = node.branches.map((b) => this.cond(b.cond, params));
        const vals = node.branches.map((b) => this.expr(b.value, params));
        const other = node.otherwise ? this.expr(node.otherwise, params) : null;
        if ([...vals, ...(other ? [other] : [])].some((v) => v.complex)) {
          let out = other ? asPair(other) : '[NaN, NaN]';
          for (let i = conds.length - 1; i >= 0; i--) out = `(${conds[i]} ? ${asPair(vals[i])} : ${out})`;
          return cx(out);
        }
        return withJMat(
          vals[0].map((_, comp) => {
            let out = other ? other[comp] : 'NaN';
            for (let i = conds.length - 1; i >= 0; i--) out = `(${conds[i]} ? ${vals[i][comp]} : ${out})`;
            return out;
          }),
          vals[0].mat,
        );
      }
      case 'tuple':
        return node.items.map((n) => this.scalar(n, params));
      case 'member': {
        const a = this.expr(node.a, params);
        if (a.complex) throw new JsUnsupported('複素数の成分');
        if (!node.at) return [a[node.index]];
        if (node.at.k === 'num') {
          const k = node.at.v;
          return [Number.isInteger(k) && k >= 1 && k <= a.length ? a[k - 1] : 'NaN'];
        }
        throw new JsUnsupported('動的な成分参照');
      }
      case 'bigop': {
        const off = paramsSize(params);
        const lo = this.scalar(node.lo, params);
        const hi = this.scalar(node.hi, params);
        const body = this.expr(node.body, [...params, { name: node.v, offset: off, dim: 1 }]);
        if (body.complex) throw new JsUnsupported('複素数の ∑/∏');
        const isSum = node.op === 'sum';
        const init = isSum ? '0' : '1';
        const op = isSum ? '+=' : '*=';
        const sig = ['x', 'y', ...Array.from({ length: off }, (_, i) => `a${i}`)].join(', ');
        const callArgs = ['x', 'y', ...Array.from({ length: off }, (_, i) => `a${i}`)].join(', ');
        return withJMat(
          body.map((expr) => {
            const fn = this.name('b', `${this.tmpSeq++}`);
            this.defs.push(
              `function ${fn}(${sig}) { ` +
                `const _lo = Math.ceil((${lo}) - 1e-9), _hi = Math.floor((${hi}) + 1e-9); ` +
                `if (!Number.isFinite(_lo) || !Number.isFinite(_hi)) return NaN; ` +
                `if (_hi - _lo > 100000) return NaN; ` +
                `let _acc = ${init}; for (let a${off} = _lo; a${off} <= _hi; a${off}++) { _acc ${op} (${expr}); } return _acc; }`,
            );
            return `${fn}(${callArgs})`;
          }),
          body.mat,
        );
      }
      case 'integral':
      case 'deriv':
        throw new JsUnsupported('積分・微分');
      case 'lambda':
      case 'compose':
      case 'callExpr':
        throw new JsUnsupported('未展開の関数値');
    }
    throw new JsUnsupported('未対応の式');
  }

  private cond(c: Cond, params: Param[]): string {
    const items = c.items.map((n) => this.scalar(n, params));
    const eps = this.c.tolerance;
    if (c.ops.length === 0) {
      return `((_v) => _v === _v && _v !== 0)(${items[0]})`;
    }
    const parts = c.ops.map((op, i) => {
      const a = items[i];
      const b = items[i + 1];
      if (eps === 0) {
        switch (op) {
          case '=':
            return `(${a} === ${b})`;
          case '!=':
            return `(${a} !== ${b})`;
          case '<':
            return `(${a} < ${b})`;
          case '<=':
            return `(${a} <= ${b})`;
          case '>':
            return `(${a} > ${b})`;
          case '>=':
            return `(${a} >= ${b})`;
        }
      }
      const e = lit(eps);
      switch (op) {
        case '=':
          return `(Math.abs(${a} - ${b}) <= ${e})`;
        case '!=':
          return `(Math.abs(${a} - ${b}) > ${e})`;
        case '<':
          return `(${a} < ${b} - ${e})`;
        case '<=':
          return `(${a} <= ${b} + ${e})`;
        case '>':
          return `(${a} > ${b} + ${e})`;
        case '>=':
          return `(${a} >= ${b} - ${e})`;
      }
    });
    return `(${parts.join(' && ')})`;
  }
}
