// 構文木を GLSL（GPU のシェーダー言語）のコードに変換する。
// 色マッピング（R² → R¹⁻³）の行を、画面の全ピクセルで並列に計算するのに使う。
//
// CPU 用のコンパイラ（compiler.ts）と同じ形で、出力が JS のクロージャか GLSL の文字列かだけが違う。
// GLSL には再帰がないので、再帰する関数を含む式は GPU では描けない（CPU で描く）。

import { fnKey, type Cond, type Node } from './ast';
import { CONSTANTS } from './builtins';
import type { Compiler } from './compiler';

export class GlslUnsupported extends Error {}

export interface GlslField {
  dims: number;
  items: Node[];
  // dims = 1 のときに使う行の色（0〜1 の RGB）
  rgb: [number, number, number];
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
  private emitting = new Set<string>();

  constructor(private c: Compiler) {}

  shader(fields: GlslField[]): string {
    const body = fields
      .map((f, i) => {
        const vs = f.items.map((n) => this.expr(n, []));
        const decl = vs.map((v, k) => `float v${i}_${k} = ${v};`).join(' ');
        const nan = vs.map((_, k) => `isnan(v${i}_${k})`).join(' || ');
        let color: string;
        if (f.dims === 1) color = `vec4(${f.rgb.map(lit).join(', ')}, clamp(v${i}_0, 0.0, 1.0))`;
        else if (f.dims === 2) color = `vec4(p_hsv(fract(v${i}_0), 1.0, clamp(v${i}_1, 0.0, 1.0)), 1.0)`;
        else color = `vec4(clamp(vec3(v${i}_0, v${i}_1, v${i}_2), 0.0, 1.0), 1.0)`;
        return `  { ${decl} if (!(${nan})) acc = p_over(acc, ${color}); }`;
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

  private emitVar(name: string): string {
    const fname = this.name('v', name);
    if (this.emitting.has('v:' + name) || this.defs.some((d) => d.startsWith(`float ${fname}(`))) return fname;
    this.emitting.add('v:' + name);
    const body = this.expr(this.c.vars.get(name)!.body, []);
    this.protos.push(`float ${fname}(float x, float y);`);
    this.defs.push(`float ${fname}(float x, float y) { return ${body}; }`);
    return fname;
  }

  private emitFn(key: string): string {
    const fname = this.name('f', key);
    if (this.emitting.has(key)) {
      if (!this.defs.some((d) => d.startsWith(`float ${fname}(`))) {
        throw new GlslUnsupported('再帰する関数は GPU では計算できません');
      }
      return fname;
    }
    this.emitting.add(key);
    const def = this.c.fns.get(key)!;
    const n = def.subCount + def.argCount;
    const params = Array.from({ length: n }, (_, i) => `float a${i}`).join(', ');
    const sig = `float ${fname}(float x, float y${n ? ', ' + params : ''})`;
    const lines: string[] = [];
    for (const c of def.cases) {
      const test = c.key.map((k, i) => `a${i} == ${lit(k)}`).join(' && ');
      lines.push(`if (${test}) return ${this.expr(c.body, c.params)};`);
    }
    lines.push(`return ${def.general ? this.expr(def.general.body, def.general.params) : 'P_NAN'};`);
    this.protos.push(sig + ';');
    this.defs.push(`${sig} { ${lines.join(' ')} }`);
    return fname;
  }

  private expr(node: Node, params: string[]): string {
    switch (node.k) {
      case 'num':
        return lit(node.v);
      case 'var': {
        const i = params.indexOf(node.name);
        if (i >= 0) return `a${i}`;
        if (node.name === 'x' || node.name === 'y') return node.name;
        if (node.name === 't') return 'u_t';
        if (node.name in CONSTANTS) return lit(CONSTANTS[node.name]);
        return `${this.emitVar(node.name)}(x, y)`;
      }
      case 'neg':
        return `(-${this.expr(node.a, params)})`;
      case 'bin': {
        const a = this.expr(node.a, params);
        const b = this.expr(node.b, params);
        if (node.op === '^') return `p_pow(${a}, ${b})`;
        return `(${a} ${node.op} ${b})`;
      }
      case 'call': {
        const args = node.args.map((a) => this.expr(a, params));
        if (node.name in UNARY && args.length === 1) return UNARY[node.name](args[0]);
        switch (node.name) {
          case 'mod':
            return `mod(${args[0]}, ${args[1]})`;
          case 'logb':
            return `(log(${args[1]})/log(${args[0]}))`;
          case 'nthroot':
            return `p_pow(${args[1]}, 1.0/${args[0]})`;
          case 'min':
          case 'max':
            return args.reduce((p, a) => `${node.name}(${p}, ${a})`);
        }
        throw new GlslUnsupported(`${node.name} は GPU では使えません`);
      }
      case 'apply': {
        const r = this.c.resolveApply(node);
        if (r.kind === 'multiply') return this.expr(r.node, params);
        const fname = this.emitFn(fnKey(node.name, node.sub?.length ?? 0));
        const args = r.args.map((a) => this.expr(a, params));
        return `${fname}(x, y${args.length ? ', ' + args.join(', ') : ''})`;
      }
      case 'piecewise': {
        let out = node.otherwise ? this.expr(node.otherwise, params) : 'P_NAN';
        for (let i = node.branches.length - 1; i >= 0; i--) {
          const b = node.branches[i];
          out = `(${this.cond(b.cond, params)} ? ${this.expr(b.value, params)} : ${out})`;
        }
        return out;
      }
      case 'tuple':
        throw new GlslUnsupported('点は色の計算の中では使えません');
    }
  }

  private cond(c: Cond, params: string[]): string {
    const items = c.items.map((n) => this.expr(n, params));
    if (c.ops.length === 0) return `(${items[0]} != 0.0)`;
    const parts = c.ops.map((op, i) => `(${items[i]} ${op === '=' ? '==' : op} ${items[i + 1]})`);
    return `(${parts.join(' && ')})`;
  }
}
