// 構文木を GLSL（GPU のシェーダー言語）のコードに変換する。
// 色マッピング（R² → R¹⁻³）の行を、画面の全ピクセルで並列に計算するのに使う。
//
// CPU 用のコンパイラ（compiler.ts）と同じ形で、出力が JS のクロージャか GLSL の文字列かだけが違う。
// 点は CPU と同じく成分ごとの式（文字列の配列）にする。点を返す関数は成分ごとに別の GLSL 関数になる。
// GLSL には再帰がないので、再帰する関数を含む式は GPU では描けない（CPU で描く）。

import { fnKey, type Cond, type Node } from './ast';
import { CONSTANTS } from './builtins';
import { findParam, findRecurrence, layout, paramsSize, PREV, type Compiler, type Param, type Recurrence } from './compiler';

export class GlslUnsupported extends Error {}

export interface GlslField {
  node: Node;
  // 1成分のときに使う行の色（0〜1 の RGB）
  rgb: [number, number, number];
  // 行のスタイルの不透明度
  opacity: number;
}

const HEADER = `#version 300 es
precision highp float;
uniform vec2 u_center;
uniform float u_scale;
uniform vec2 u_size;
uniform float u_t;
out vec4 outColor;
#define P_NAN uintBitsToFloat(0x7fc00000u)
#define P_INF uintBitsToFloat(0x7f800000u)

float p_pow(float a, float b) {
  if (a > 0.0) return pow(a, b);
  if (a == 0.0) return b > 0.0 ? 0.0 : (b == 0.0 ? 1.0 : P_INF);
  if (b == floor(b)) {
    float r = pow(-a, b);
    return mod(b, 2.0) == 0.0 ? r : -r;
  }
  for (int q = 3; q <= 15; q += 2) {
    float p = b * float(q);
    if (abs(p - round(p)) < 1e-5) {
      float r = pow(-a, b);
      return mod(round(p), 2.0) == 0.0 ? r : -r;
    }
  }
  return P_NAN;
}
float p_fact(float n) {
  if (n < 0.0 || n != floor(n)) return P_NAN;
  float r = 1.0;
  for (int i = 2; i <= 170; i++) {
    if (float(i) > n) break;
    r *= float(i);
  }
  return r;
}
vec3 p_hsv(float h, float s, float v) {
  vec3 k = mod(vec3(5.0, 3.0, 1.0) + h * 6.0, 6.0);
  return v - v * s * clamp(min(k, 4.0 - k), 0.0, 1.0);
}
vec4 p_over(vec4 dst, vec4 src) {
  float a = src.a + dst.a * (1.0 - src.a);
  if (a <= 0.0) return vec4(0.0);
  return vec4((src.rgb * src.a + dst.rgb * dst.a * (1.0 - src.a)) / a, a);
}
`;

const UNARY: Record<string, (a: string) => string> = {
  sin: (a) => `sin(${a})`,
  cos: (a) => `cos(${a})`,
  tan: (a) => `tan(${a})`,
  sec: (a) => `(1.0/cos(${a}))`,
  csc: (a) => `(1.0/sin(${a}))`,
  cot: (a) => `(1.0/tan(${a}))`,
  arcsin: (a) => `asin(${a})`,
  arccos: (a) => `acos(${a})`,
  arctan: (a) => `atan(${a})`,
  sinh: (a) => `sinh(${a})`,
  cosh: (a) => `cosh(${a})`,
  tanh: (a) => `tanh(${a})`,
  exp: (a) => `exp(${a})`,
  ln: (a) => `log(${a})`,
  log: (a) => `(log(${a})*0.4342944819032518)`,
  sqrt: (a) => `sqrt(${a})`,
  abs: (a) => `abs(${a})`,
  floor: (a) => `floor(${a})`,
  ceil: (a) => `ceil(${a})`,
  round: (a) => `floor(${a}+0.5)`,
  sign: (a) => `sign(${a})`,
  factorial: (a) => `p_fact(${a})`,
};

const lit = (v: number): string => {
  if (Number.isNaN(v)) return 'P_NAN';
  if (!Number.isFinite(v)) return v > 0 ? 'P_INF' : '(-P_INF)';
  const s = String(v);
  return /[.e]/.test(s) ? s : `${s}.0`;
};

export function generateShader(compiler: Compiler, fields: GlslField[]): string {
  return new Generator(compiler).shader(fields);
}

class Generator {
  private names = new Map<string, string>();
  private defs: string[] = [];
  private protos: string[] = [];
  private done = new Set<string>();
  private emitting = new Set<string>();

  constructor(private c: Compiler) {}

  shader(fields: GlslField[]): string {
    const body = fields
      .map((f, i) => {
        const vs = this.expr(f.node, []);
        if (vs.length > 3) throw new GlslUnsupported('色マッピングの成分は 3 つまでです');
        const decl = vs.map((v, k) => `float v${i}_${k} = ${v};`).join(' ');
        const nan = vs.map((_, k) => `isnan(v${i}_${k})`).join(' || ');
        let color: string;
        if (vs.length === 1) color = `vec4(${f.rgb.map(lit).join(', ')}, clamp(v${i}_0, 0.0, 1.0))`;
        else if (vs.length === 2) color = `vec4(p_hsv(fract(v${i}_0), 1.0, clamp(v${i}_1, 0.0, 1.0)), 1.0)`;
        else color = `vec4(clamp(vec3(v${i}_0, v${i}_1, v${i}_2), 0.0, 1.0), 1.0)`;
        const faded = f.opacity === 1 ? color : `(${color} * vec4(1.0, 1.0, 1.0, ${lit(f.opacity)}))`;
        return `  { ${decl} if (!(${nan})) acc = p_over(acc, ${faded}); }`;
      })
      .join('\n');
    return `${HEADER}
${this.protos.join('\n')}
${this.defs.join('\n')}
void main() {
  float x = u_center.x + (gl_FragCoord.x - 0.5 * u_size.x) / u_scale;
  float y = u_center.y + (gl_FragCoord.y - 0.5 * u_size.y) / u_scale;
  vec4 acc = vec4(0.0);
${body}
  outColor = vec4(acc.rgb * acc.a, acc.a);
}
`;
  }

  private name(prefix: string, key: string): string {
    const k = prefix + key;
    if (!this.names.has(k)) this.names.set(k, `${prefix}${this.names.size}`);
    return this.names.get(k)!;
  }

  // 変数の定義を成分ごとの関数にする。関数名の配列を返す
  private emitVar(name: string): string[] {
    const id = 'v:' + name;
    const body = this.c.vars.get(name)!.body;
    const dim = this.c.shape(body) ?? 1;
    const fnames = Array.from({ length: dim }, (_, i) => this.name('v', `${name}#${i}`));
    if (this.done.has(id) || this.emitting.has(id)) return fnames;
    this.emitting.add(id);
    const vs = this.expr(body, []);
    vs.forEach((v, i) => {
      this.protos.push(`float ${fnames[i]}(float x, float y);`);
      this.defs.push(`float ${fnames[i]}(float x, float y) { return ${v}; }`);
    });
    this.done.add(id);
    return fnames;
  }

  // 関数を（引数の次元ごとに）成分ごとの GLSL 関数にする
  private emitFn(key: string, argDims: number[]): string[] {
    const sig = `${key}|${argDims.join(',')}`;
    const def = this.c.fns.get(key)!;
    const dim = this.c.fnShape(key, argDims) ?? 1;
    const fnames = Array.from({ length: dim }, (_, i) => this.name('f', `${sig}#${i}`));
    if (this.done.has(sig)) return fnames;
    if (this.emitting.has(sig)) throw new GlslUnsupported('再帰する関数は GPU では計算できません');
    // z_n(c) = f(z_{n-1}(c)) の形の漸化式は、再帰ではなくループの関数にすれば GPU でも計算できる
    const rec = findRecurrence(def);
    if (rec && dim <= 4) {
      this.emitRecurrence(rec, argDims, dim, fnames);
      this.done.add(sig);
      return fnames;
    }
    this.emitting.add(sig);
    const n = argDims.reduce((s, d) => s + d, 0);
    const params = Array.from({ length: n }, (_, i) => `float a${i}`).join(', ');
    const general = def.general ? this.expr(def.general.body, layout(def.general.params, argDims)) : null;
    const cases = def.cases.map((c) => ({ key: c.key, vs: this.expr(c.body, layout(c.params, argDims)) }));
    for (let comp = 0; comp < dim; comp++) {
      const sigText = `float ${fnames[comp]}(float x, float y${n ? ', ' + params : ''})`;
      const lines = cases.map((c) => `if (${c.key.map((k, i) => `a${i} == ${lit(k)}`).join(' && ')}) return ${c.vs[comp]};`);
      lines.push(`return ${general ? general[comp] : 'P_NAN'};`);
      this.protos.push(sigText + ';');
      this.defs.push(`${sigText} { ${lines.join(' ')} }`);
    }
    this.emitting.delete(sig);
    this.done.add(sig);
    return fnames;
  }

  // 漸化式を、初期値から n まで順に計算するループの関数（全成分を vec4 で返す）と、
  // そこから1成分を取り出す関数にする。添字が整数でない・初期値の添字より小さいときは未定義（NaN）
  private emitRecurrence(rec: Recurrence, argDims: number[], dim: number, fnames: string[]) {
    const params = layout(rec.params, argDims);
    const size = paramsSize(params);
    const step = this.expr(rec.step, [...params, { name: PREV, offset: size, dim }]);
    const base = this.expr(rec.base.body, layout(rec.base.params, argDims));
    const loop = this.name('r', fnames[0]);
    const sig = this.helperSig(loop, size).replace(/^float /, 'vec4 ');
    // 1つ前の項は a{size}… に置く。添字 a0 はループの中で今の項の番号に書き換える
    const prev = Array.from({ length: dim }, (_, i) => `a${size + i}`);
    const code =
      `${sig} { float n_ = a0; if (n_ != floor(n_) || n_ < ${lit(rec.start)}) return vec4(P_NAN); ` +
      `a0 = ${lit(rec.start)}; ${prev.map((p, i) => `float ${p} = ${base[i]};`).join(' ')} ` +
      `for (int i = 0; i < 100000; i++) { a0 += 1.0; if (a0 > n_) break; ` +
      `${step.map((s, i) => `float t${i}_ = ${s};`).join(' ')} ${prev.map((p, i) => `${p} = t${i}_;`).join(' ')} } ` +
      `return vec4(${[...prev, ...Array(4 - dim).fill('0.0')].join(', ')}); }`;
    this.protos.push(sig + ';');
    this.defs.push(code);
    const args = ['x', 'y', ...Array.from({ length: size }, (_, i) => `a${i}`)].join(', ');
    fnames.forEach((f, comp) => {
      const s = this.helperSig(f, size);
      this.protos.push(s + ';');
      this.defs.push(`${s} { return ${loop}(${args})[${comp}]; }`);
    });
  }

  private scalar(node: Node, params: Param[]): string {
    const vs = this.expr(node, params);
    if (vs.length !== 1) throw new GlslUnsupported('数が必要な場所に点があります');
    return vs[0];
  }

  // 式を成分ごとの GLSL の式にする
  private expr(node: Node, params: Param[]): string[] {
    switch (node.k) {
      case 'num':
        return [lit(node.v)];
      case 'var': {
        const p = findParam(params, node.name);
        if (p) return Array.from({ length: p.dim }, (_, i) => `a${p.offset + i}`);
        if (node.name === 'x' || node.name === 'y') return [node.name];
        if (node.name === 't') return ['u_t'];
        if (node.name in CONSTANTS) return [lit(CONSTANTS[node.name])];
        return this.emitVar(node.name).map((f) => `${f}(x, y)`);
      }
      case 'neg':
        return this.expr(node.a, params).map((a) => `(-${a})`);
      case 'bin': {
        const a = this.expr(node.a, params);
        const b = this.expr(node.b, params);
        switch (node.op) {
          case '+':
          case '-':
            return a.map((v, i) => `(${v} ${node.op} ${b[i]})`);
          case '*':
            if (a.length === 1 && b.length === 1) return [`(${a[0]} * ${b[0]})`];
            if (a.length === 1) return b.map((v) => `(${a[0]} * ${v})`);
            if (b.length === 1) return a.map((v) => `(${v} * ${b[0]})`);
            return [`(${a.map((v, i) => `${v} * ${b[i]}`).join(' + ')})`];
          case '/':
            return a.map((v) => `(${v} / ${b[0]})`);
          case '^':
            return [`p_pow(${a[0]}, ${b[0]})`];
        }
        break;
      }
      case 'call': {
        const parts = node.args.map((a) => this.expr(a, params));
        if (node.name === 'abs' && parts.length === 1 && parts[0].length > 1) {
          return [`sqrt(${parts[0].map((v) => `${v} * ${v}`).join(' + ')})`];
        }
        const args = parts.map((p) => p[0]);
        if (node.name in UNARY && args.length === 1) return [UNARY[node.name](args[0])];
        switch (node.name) {
          case 'mod':
            return [`mod(${args[0]}, ${args[1]})`];
          case 'logb':
            return [`(log(${args[1]})/log(${args[0]}))`];
          case 'nthroot':
            return [`p_pow(${args[1]}, 1.0/${args[0]})`];
          case 'min':
          case 'max':
            return [args.reduce((p, a) => `${node.name}(${p}, ${a})`)];
        }
        throw new GlslUnsupported(`${node.name} は GPU では使えません`);
      }
      case 'apply': {
        const r = this.c.resolveApply(node);
        if (r.kind === 'multiply') return this.expr(r.node, params);
        const argDims = r.args.map((a) => this.c.shape(a, params) ?? 1);
        const fnames = this.emitFn(fnKey(node.name, node.sub?.length ?? 0), argDims);
        const args = r.args.flatMap((a) => this.expr(a, params));
        return fnames.map((f) => `${f}(x, y${args.length ? ', ' + args.join(', ') : ''})`);
      }
      case 'piecewise': {
        const conds = node.branches.map((b) => this.cond(b.cond, params));
        const vals = node.branches.map((b) => this.expr(b.value, params));
        const other = node.otherwise ? this.expr(node.otherwise, params) : null;
        return vals[0].map((_, comp) => {
          let out = other ? other[comp] : 'P_NAN';
          for (let i = conds.length - 1; i >= 0; i--) out = `(${conds[i]} ? ${vals[i][comp]} : ${out})`;
          return out;
        });
      }
      case 'tuple':
        return node.items.map((n) => this.scalar(n, params));
      case 'member':
        return [this.expr(node.a, params)[node.index]];
      case 'bigop':
      case 'integral':
        return this.loopHelper(node, params);
      case 'deriv':
        return this.derivHelper(node, params);
    }
    throw new GlslUnsupported('内部エラー: 未知のノード');
  }

  // 今の引数（a0, a1, …）をそのまま渡すための文字列
  private argNames(params: Param[]): string[] {
    return Array.from({ length: paramsSize(params) }, (_, i) => `a${i}`);
  }

  private helperSig(name: string, n: number): string {
    const ps = Array.from({ length: n }, (_, i) => `float a${i}`);
    return `float ${name}(${['float x', 'float y', ...ps].join(', ')})`;
  }

  // ∑・∏・∫ は式の中に書けないループなので、ループを含む関数にして呼び出す
  private loopHelper(node: Extract<Node, { k: 'bigop' | 'integral' }>, params: Param[]): string[] {
    const off = paramsSize(params);
    const inner = [...params, { name: node.v, offset: off, dim: 1 }];
    const lo = this.scalar(node.lo, params);
    const hi = this.scalar(node.hi, params);
    const body = this.expr(node.body, inner);
    const call = (f: string) => `${f}(${['x', 'y', ...this.argNames(params)].join(', ')})`;
    return body.map((b) => {
      const name = `h${this.names.size}`;
      this.names.set(`helper:${name}`, name);
      const sig = this.helperSig(name, off);
      let code: string;
      if (node.k === 'bigop') {
        const sum = node.op === 'sum';
        code = `${sig} { float s = ${sum ? '0.0' : '1.0'}; int n = 0; ` +
          `for (float a${off} = ceil(${lo} - 1e-6); a${off} <= floor(${hi} + 1e-6); a${off} += 1.0) { ` +
          `s ${sum ? '+=' : '*='} ${b}; if (++n > 100000) break; } return s; }`;
      } else {
        // シンプソンの公式（GPU では 64 分割）
        code = `${sig} { float lo_ = ${lo}; float hi_ = ${hi}; float h_ = (hi_ - lo_) / 64.0; float s = 0.0; ` +
          `for (int i = 0; i <= 64; i++) { float a${off} = lo_ + float(i) * h_; float w = (i == 0 || i == 64) ? 1.0 : (i % 2 == 1 ? 4.0 : 2.0); s += w * ${b}; } ` +
          `return s * h_ / 3.0; }`;
      }
      this.protos.push(sig + ';');
      this.defs.push(code);
      return call(name);
    });
  }

  // 数値微分。本体を関数にして、ずらした値で2回呼ぶ
  private derivHelper(node: Extract<Node, { k: 'deriv' }>, params: Param[]): string[] {
    const off = paramsSize(params);
    const args = this.argNames(params);
    const step = (v: string) => `(1e-3 * max(1.0, abs(${v})))`;
    if (node.at) {
      const at = this.scalar(node.at, params);
      const body = this.expr(node.body, [...params, { name: node.v, offset: off, dim: 1 }]);
      return body.map((b) => {
        const name = this.bodyHelper(b, off + 1);
        const call = (v: string) => `${name}(${['x', 'y', ...args, v].join(', ')})`;
        const h = step(at);
        return `((${call(`(${at}) + ${h}`)} - ${call(`(${at}) - ${h}`)}) / (2.0 * ${h}))`;
      });
    }
    const body = this.expr(node.body, params);
    const p = findParam(params, node.v);
    if (!p && node.v !== 'x' && node.v !== 'y') throw new GlslUnsupported(`d/d${node.v} は GPU では計算できません`);
    return body.map((b) => {
      const name = this.bodyHelper(b, off);
      const target = p ? `a${p.offset}` : node.v;
      const h = step(target);
      const call = (sign: string) => {
        const shift = (v: string) => (v === target ? `${v} ${sign} ${h}` : v);
        return `${name}(${['x', 'y', ...args].map(shift).join(', ')})`;
      };
      return `((${call('+')} - ${call('-')}) / (2.0 * ${h}))`;
    });
  }

  private bodyHelper(body: string, n: number): string {
    const name = `h${this.names.size}`;
    this.names.set(`helper:${name}`, name);
    const sig = this.helperSig(name, n);
    this.protos.push(sig + ';');
    this.defs.push(`${sig} { return ${body}; }`);
    return name;
  }

  private cond(c: Cond, params: Param[]): string {
    const items = c.items.map((n) => this.scalar(n, params));
    if (c.ops.length === 0) return `(${items[0]} != 0.0)`;
    // 許容誤差は CPU の compare と同じ意味（eps 以内のずれなら成り立つ）
    const eps = this.c.tolerance;
    const e = lit(eps);
    const parts = c.ops.map((op, i) => {
      const [a, b] = [items[i], items[i + 1]];
      if (eps === 0) return `(${a} ${op === '=' ? '==' : op} ${b})`;
      switch (op) {
        case '=':
          return `(abs(${a} - ${b}) <= ${e})`;
        case '!=':
          return `(abs(${a} - ${b}) > ${e})`;
        case '<':
        case '<=':
          return `(${a} ${op} ${b} + ${e})`;
        case '>':
        case '>=':
          return `(${a} ${op} ${b} - ${e})`;
      }
    });
    return `(${parts.join(' && ')})`;
  }
}
