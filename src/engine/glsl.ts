// 構文木を GLSL（GPU のシェーダー言語）のコードに変換する。
// 色マッピング（R² → R¹⁻³）の行を、画面の全ピクセルで並列に計算するのに使う。
//
// CPU 用のコンパイラ（compiler.ts）と同じ形で、出力が JS のクロージャか GLSL の文字列かだけが違う。
// 点は CPU と同じく成分ごとの式（文字列の配列）にする。点を返す関数は成分ごとに別の GLSL 関数になる。
// GLSL には再帰がないので、再帰する関数を含む式は GPU では描けない（CPU で描く）。

import { fnKey, type Cond, type Node } from './ast';
import { CONSTANTS } from './builtins';
import { COMPLEX, CompileError, findParam, findRecurrence, layout, paramsSize, PREV, slots, type Compiler, type Param, type Recurrence } from './compiler';
import { isMatrixShape, shapeDims } from './matrix';
import { extractCse, foldConstants, optimizeAst } from './optimize';
import type { ColorSpace, ImplicitRel } from './program';
import type { BlendMode, Style } from './style';

export class GlslUnsupported extends Error {}

export interface GlslField {
  node: Node;
  space: ColorSpace;
  // 1成分のときに使う行の色（0〜1 の RGB）
  rgb: [number, number, number];
  // 行のスタイルの不透明度（または動的不透明度式）
  opacity: number;
  opacityNode?: Node;
  blend: BlendMode;
}

export interface GlslImplicitCond {
  node: Node;
  rel: ImplicitRel;
  // for 条件（定義域の制限）由来なら true。塗りマスクとしては効かせつつ、境界線は引かない
  isDomain?: boolean;
}

const HEADER = `#version 300 es
precision highp float;
uniform vec2 u_center;
uniform float u_scale;
uniform vec2 u_size;
uniform float u_t;
uniform vec3 u_bg;
uniform float u_dpr;
out vec4 outColor;
#define P_NAN uintBitsToFloat(0x7fc00000u)
#define P_INF uintBitsToFloat(0x7f800000u)

float p_pow(float a, float b) {
  if (a > 0.0) return pow(a, b);
  if (a == 0.0) return b > 0.0 ? 0.0 : (b == 0.0 ? P_Z00 : P_INF);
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
float p_gamma_pos(float z) {
  float x = 0.99999999999980993
    + 676.5203681218851 / z
    - 1259.1392167224028 / (z + 1.0)
    + 771.32342877765313 / (z + 2.0)
    - 176.61502916214059 / (z + 3.0)
    + 12.507343278686905 / (z + 4.0)
    - 0.13857109526572012 / (z + 5.0);
  float t = z + 5.5;
  return 2.5066282746310005 * pow(t, z - 0.5) * exp(-t) * x;
}
float p_gamma(float z) {
  if (z <= 0.0 && z == floor(z)) return P_NAN;
  if (z < 0.5) return 3.141592653589793 / (sin(3.141592653589793 * z) * p_gamma_pos(1.0 - z));
  return p_gamma_pos(z);
}
vec3 p_hsv(float h, float s, float v) {
  vec3 k = mod(vec3(5.0, 3.0, 1.0) + h * 6.0, 6.0);
  return v - v * s * clamp(min(k, 4.0 - k), 0.0, 1.0);
}
vec3 p_hsl(float h, float s, float l) {
  vec3 k = mod(vec3(0.0, 8.0, 4.0) + h * 12.0, 12.0);
  float a = s * min(l, 1.0 - l);
  return l - a * clamp(min(k - 3.0, 9.0 - k), -1.0, 1.0);
}
vec3 p_blend_normal(vec3 dst, vec4 src) { return mix(dst, src.rgb, src.a); }
vec3 p_blend_add(vec3 dst, vec4 src) { return min(vec3(1.0), dst + src.rgb * src.a); }
vec3 p_blend_multiply(vec3 dst, vec4 src) { return mix(dst, dst * src.rgb, src.a); }
vec3 p_blend_screen(vec3 dst, vec4 src) { return mix(dst, 1.0 - (1.0 - dst) * (1.0 - src.rgb), src.a); }
vec3 p_blend_difference(vec3 dst, vec4 src) { return mix(dst, abs(dst - src.rgb), src.a); }
vec2 c_mul(vec2 a, vec2 b) { return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
vec2 c_div(vec2 a, vec2 b) { float d = dot(b, b); return vec2(a.x * b.x + a.y * b.y, a.y * b.x - a.x * b.y) / d; }
vec2 c_exp(vec2 a) { return exp(a.x) * vec2(cos(a.y), sin(a.y)); }
vec2 c_log(vec2 a) { return vec2(log(length(a)), atan(a.y, a.x)); }
vec2 c_sqrt(vec2 a) { float r = length(a); float im = sqrt(max(0.0, (r - a.x) * 0.5)); return vec2(sqrt(max(0.0, (r + a.x) * 0.5)), a.y < 0.0 ? -im : im); }
vec2 c_pow(vec2 a, vec2 b) {
  if (a == vec2(0.0) && b == vec2(0.0)) return vec2(P_Z00, 0.0);
  if (b.y == 0.0 && b.x == floor(b.x) && abs(b.x) <= 64.0) {
    vec2 r = vec2(1.0, 0.0); vec2 s = a; int n = int(abs(b.x));
    for (int i = 0; i < 7; i++) { if ((n & 1) == 1) r = c_mul(r, s); s = c_mul(s, s); n >>= 1; if (n == 0) break; }
    return b.x < 0.0 ? c_div(vec2(1.0, 0.0), r) : r;
  }
  if (a == vec2(0.0)) return b.x > 0.0 ? vec2(0.0) : vec2(P_NAN);
  return c_exp(c_mul(b, c_log(a)));
}
vec2 c_sin(vec2 a) { return vec2(sin(a.x) * cosh(a.y), cos(a.x) * sinh(a.y)); }
vec2 c_cos(vec2 a) { return vec2(cos(a.x) * cosh(a.y), -sin(a.x) * sinh(a.y)); }
vec2 c_sinh(vec2 a) { return vec2(sinh(a.x) * cos(a.y), cosh(a.x) * sin(a.y)); }
vec2 c_cosh(vec2 a) { return vec2(cosh(a.x) * cos(a.y), sinh(a.x) * sin(a.y)); }
// 領域彩色: 偏角 → 色相、絶対値 → 明るさ（0 で黒、∞ で白）。CPU の domainColor と同じ
vec3 p_domain(vec2 z) {
  float h = fract(atan(z.y, z.x) / 6.283185307179586 + 1.0);
  float l = 0.6366197723675814 * atan(length(z));
  vec3 k = mod(vec3(0.0, 8.0, 4.0) + h * 12.0, 12.0);
  float a = min(l, 1.0 - l);
  return l - a * clamp(min(k - 3.0, 9.0 - k), -1.0, 1.0);
}
mat2 p_inv2(mat2 m) { float d = determinant(m); return d == 0.0 || isnan(d) ? mat2(P_NAN) : inverse(m); }
mat3 p_inv3(mat3 m) { float d = determinant(m); return d == 0.0 || isnan(d) ? mat3(P_NAN) : inverse(m); }
mat4 p_inv4(mat4 m) { float d = determinant(m); return d == 0.0 || isnan(d) ? mat4(P_NAN) : inverse(m); }
`;

// 複素数を受け取る関数（vec2 → vec2）
const COMPLEX_GLSL: Record<string, (a: string) => string> = {
  exp: (a) => `c_exp(${a})`,
  ln: (a) => `c_log(${a})`,
  log: (a) => `c_log(${a})`,
  sqrt: (a) => `c_sqrt(${a})`,
  sin: (a) => `c_sin(${a})`,
  cos: (a) => `c_cos(${a})`,
  tan: (a) => `c_div(c_sin(${a}), c_cos(${a}))`,
  sinh: (a) => `c_sinh(${a})`,
  cosh: (a) => `c_cosh(${a})`,
  tanh: (a) => `c_div(c_sinh(${a}), c_cosh(${a}))`,
  conj: (a) => `(${a} * vec2(1.0, -1.0))`,
};

// 式を成分ごとの GLSL の式にしたもの。複素数は vec2 の式1つで、complex の印がつく。
// 2×2 / 3×3 / 4×4 正方行列は glslMat にネイティブ mat2/mat3/mat4 式も保持する。
type GExpr = string[] & { complex?: boolean; mat?: [number, number]; glslMat?: string };
const cx = (v: string): GExpr => Object.assign([v], { complex: true });
const withGMat = (arr: string[], mat?: [number, number], glslMat?: string): GExpr => {
  if (!mat) return arr;
  return glslMat ? Object.assign(arr, { mat, glslMat }) : Object.assign(arr, { mat });
};
const gDims = (e: GExpr): [number, number] => e.mat ?? [1, e.length];
const isGlslSquare = (mat?: [number, number]): mat is [2, 2] | [3, 3] | [4, 4] =>
  !!mat && mat[0] === mat[1] && mat[0] >= 2 && mat[0] <= 4;
// 行優先の GExpr を GLSL 列優先の mat2 / mat3 / mat4 式へ変換する
const toGlslMat = (e: GExpr, n: 2 | 3 | 4): string => {
  if (e.glslMat) return e.glslMat;
  const cols: string[] = [];
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) cols.push(e[r * n + c]);
  }
  return `mat${n}(${cols.join(', ')})`;
};
// GLSL の mat2 / mat3 / mat4 式から行優先の GExpr を組み立てる
const fromGlslMat = (expr: string, n: 2 | 3 | 4): GExpr => {
  const arr: string[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) arr.push(`(${expr})[${c}][${r}]`);
  }
  return withGMat(arr, [n, n], expr);
};
// 数か複素数を vec2 の式にする（数は虚部 0 にする）
const asVec2 = (e: GExpr): string => (e.complex ? e[0] : `vec2(${e[0]}, 0.0)`);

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
  log: (a) => `log(${a})`,
  sqrt: (a) => `sqrt(${a})`,
  abs: (a) => `abs(${a})`,
  floor: (a) => `floor(${a})`,
  ceil: (a) => `ceil(${a})`,
  round: (a) => `floor(${a}+0.5)`,
  sign: (a) => `sign(${a})`,
  sgn: (a) => `sign(${a})`,
  factorial: (a) => `p_fact(${a})`,
  gamma: (a) => `p_gamma(${a})`,
  // 実数を複素数とみたときの実部・虚部・共役・偏角
  re: (a) => `(${a})`,
  im: (a) => `(0.0 * ${a})`,
  conj: (a) => `(${a})`,
  arg: (a) => `atan(0.0, ${a})`,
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

export interface GlslStyleExpr {
  colorNode?: Node;
  colorSpace?: 'rgb' | 'hsv';
  widthNode?: Node;
  opacityNode?: Node;
  fillOpacityNode?: Node;
}

// 陰関数・不等式を 1 枚のフラグメントシェーダーにする（dFdx/dFdy の勾配でアンチエイリアス付きの線と塗りを描く）
export function generateImplicitShader(
  compiler: Compiler,
  conds: GlslImplicitCond[],
  style: Style,
  rgb: [number, number, number],
  eps: number,
  styleExpr?: GlslStyleExpr,
): string {
  return new Generator(compiler).implicitShader(conds, style, rgb, eps, styleExpr);
}

// 3D の陰関数曲面（F(x, y, z) = 0）・不等式立体（F(x, y, z) <= 0 等）の GPU レイマーチング用フラグメントシェーダーを生成する
export function generateImplicit3dShader(
  compiler: Compiler,
  conds: GlslImplicitCond[],
  styleExpr?: { colorNode?: Node; colorSpace?: 'rgb' | 'hsv'; opacityNode?: Node },
): string {
  return new Generator(compiler, true).implicit3dShader(conds, styleExpr);
}

// 3D 空間ボリューム（霧・発光・密度場）の GPU レイマーチング用フラグメントシェーダーを生成する
export function generateVolume3dShader(
  compiler: Compiler,
  node: Node,
  space: 'rgb' | 'hsv' | 'alpha',
): string {
  return new Generator(compiler, true).volume3dShader(node, space);
}

// 3D 陽関数・媒介変数メッシュ用のスタイル数式（色・不透明度）付きフラグメントシェーダーを生成する
export function generateMesh3dShader(
  compiler: Compiler,
  styleExpr: { colorNode?: Node; colorSpace?: 'rgb' | 'hsv'; opacityNode?: Node },
): string {
  return new Generator(compiler, true).mesh3dShader(styleExpr);
}

// for で生成した大量の点群 (fx, fy) の座標計算ごと GPU 頂点シェーダーで行うためのコードを生成する
export function generatePointCloudVertexShader(
  compiler: Compiler,
  pointNode: Node,
  varNames: string[],
): string {
  return new Generator(compiler).pointCloudVertexShader(pointNode, varNames);
}

class Generator {
  private names = new Map<string, string>();
  private defs: string[] = [];
  private protos: string[] = [];
  private done = new Set<string>();
  private emitting = new Set<string>();
  private cseVars = new Set<string>();
  private samplers: string[] = [];
  private samplerDecls: string[] = [];
  private samplerHelpers = new Set<string>();
  private space3d: boolean;

  private coordParams(): string[] {
    return this.space3d ? ['float x', 'float y', 'float z'] : ['float x', 'float y'];
  }

  private coordArgs(): string[] {
    return this.space3d ? ['x', 'y', 'z'] : ['x', 'y'];
  }

  private glslHeader(): string {
    const z00 = Number.isFinite(this.c.zeroPowZero) ? lit(this.c.zeroPowZero) : 'P_NAN';
    return HEADER.replace('#define P_INF uintBitsToFloat(0x7f800000u)', `#define P_INF uintBitsToFloat(0x7f800000u)\n#define P_Z00 (${z00})`);
  }

  private samplerHeader(): string {
    if (this.samplers.length === 0) return '';
    return `// @samplers ${this.samplers.join(',')}\n${this.samplerDecls.join('\n')}\n`;
  }

  private registerSampler(id: string, kind: 'rgba2d' | 'video3d' | 'wave1d' | 'spec2d'): number {
    let slot = this.samplers.indexOf(id);
    if (slot < 0) {
      slot = this.samplers.length;
      if (slot >= 8) throw new GlslUnsupported('GPU で同時に参照できるテクスチャ関数は 8 個までです');
      this.samplers.push(id);
      if (kind === 'video3d') {
        this.samplerDecls.push(
          `uniform highp sampler2DArray u_tex_${slot};`,
          `uniform vec4 u_tex_b_${slot};`,
          `uniform vec2 u_tex_t_${slot};`,
        );
      } else {
        this.samplerDecls.push(`uniform sampler2D u_tex_${slot};`, `uniform vec4 u_tex_b_${slot};`);
      }
    }
    const hKey = `${slot}:${kind}`;
    if (!this.samplerHelpers.has(hKey)) {
      this.samplerHelpers.add(hKey);
      if (kind === 'rgba2d') {
        this.defs.push(
          `vec4 p_s${slot}(float sx, float sy) { vec2 uv = (vec2(sx, sy) - u_tex_b_${slot}.xy) * u_tex_b_${slot}.zw; if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0); return texture(u_tex_${slot}, vec2(uv.x, 1.0 - uv.y)); }`,
        );
      } else if (kind === 'video3d') {
        this.defs.push(
          `vec4 p_s${slot}(float sx, float sy, float st) { vec2 uv = (vec2(sx, sy) - u_tex_b_${slot}.xy) * u_tex_b_${slot}.zw; if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || u_tex_t_${slot}.y <= 0.0) return vec4(0.0); float f = u_tex_t_${slot}.x > 0.0 ? clamp(st / u_tex_t_${slot}.x, 0.0, 1.0) * (u_tex_t_${slot}.y - 1.0) : 0.0; float f0 = floor(f); float f1 = min(f0 + 1.0, u_tex_t_${slot}.y - 1.0); vec2 tc = vec2(uv.x, 1.0 - uv.y); return mix(texture(u_tex_${slot}, vec3(tc, f0)), texture(u_tex_${slot}, vec3(tc, f1)), f - f0); }`,
        );
      } else if (kind === 'wave1d') {
        this.defs.push(
          `float p_s${slot}(float st) { if (u_tex_b_${slot}.x <= 0.0 || st < 0.0 || st > u_tex_b_${slot}.x) return 0.0; return texture(u_tex_${slot}, vec2(st / u_tex_b_${slot}.x, 0.5)).r * 2.0 - 1.0; }`,
        );
      } else if (kind === 'spec2d') {
        this.defs.push(
          `float p_s${slot}(float st, float sf) { if (u_tex_b_${slot}.x <= 0.0 || u_tex_b_${slot}.y <= 0.0 || st < 0.0 || st > u_tex_b_${slot}.x || sf < 0.0 || sf > u_tex_b_${slot}.y) return 0.0; float q = texture(u_tex_${slot}, vec2(st / u_tex_b_${slot}.x, sf / u_tex_b_${slot}.y)).r; return q * q; }`,
        );
      }
    }
    return slot;
  }

  constructor(
    private c: Compiler,
    space3d = false,
  ) {
    this.space3d = space3d;
  }

  shader(fields: GlslField[]): string {
    const body = fields
      .map((f, i) => {
        const opt = optimizeAst(f.node, this.c.fns, this.c.vars);
        const { lets, roots } = extractCse([opt], (n) => this.c.shape(n, []) === 1, `__cse${i}_`);
        const cseLines: string[] = [];
        for (const b of lets) {
          const e = this.scalar(b.node, []);
          cseLines.push(`float ${b.name} = ${e};`);
          this.cseVars.add(b.name);
        }
        const vs = this.expr(roots[0], []);
        for (const b of lets) this.cseVars.delete(b.name);
        let decl: string;
        let nan: string;
        let color: string;
        if (vs.complex) {
          // 複素数は領域彩色
          decl = `${cseLines.join(' ')} vec2 v${i} = ${vs[0]};`;
          nan = `isnan(v${i}.x) || isnan(v${i}.y)`;
          color = `vec4(p_domain(v${i}), 1.0)`;
        } else {
          if (vs.length > 4) throw new GlslUnsupported('色マッピングの成分は 4 つまでです');
          decl = `${cseLines.join(' ')} ${vs.map((v, k) => `float v${i}_${k} = ${v};`).join(' ')}`;
          nan = vs.map((_, k) => `isnan(v${i}_${k})`).join(' || ');
          const a = vs.length >= 4 ? `clamp(v${i}_3, 0.0, 1.0)` : '1.0';
          switch (f.space) {
            case 'alpha':
              color = `vec4(${f.rgb.map(lit).join(', ')}, clamp(v${i}_0, 0.0, 1.0))`;
              break;
            case 'gray':
              color = `vec4(vec3(clamp(v${i}_0, 0.0, 1.0)), 1.0)`;
              break;
            case 'hv':
              color = `vec4(p_hsv(fract(v${i}_0), 1.0, clamp(v${i}_1, 0.0, 1.0)), 1.0)`;
              break;
            case 'hsv':
              color = `vec4(p_hsv(fract(v${i}_0), clamp(v${i}_1, 0.0, 1.0), clamp(v${i}_2, 0.0, 1.0)), ${a})`;
              break;
            case 'hsl':
              color = `vec4(p_hsl(fract(v${i}_0), clamp(v${i}_1, 0.0, 1.0), clamp(v${i}_2, 0.0, 1.0)), ${a})`;
              break;
            default:
              color = `vec4(clamp(vec3(v${i}_0, v${i}_1, v${i}_2), 0.0, 1.0), ${a})`;
          }
        }
        let opacityExpr = lit(f.opacity);
        if (f.opacityNode) {
          const opName = `op${i}`;
          decl += ` float ${opName} = ${this.expr(f.opacityNode, [])[0]};`;
          opacityExpr = `isnan(${opName}) ? 0.0 : clamp(${opName}, 0.0, 1.0)`;
        }
        const faded = !f.opacityNode && f.opacity === 1 ? color : `(${color} * vec4(1.0, 1.0, 1.0, ${opacityExpr}))`;
        return `  { ${decl} if (!(${nan})) acc = p_blend_${f.blend}(acc, ${faded}); }`;
      })
      .join('\n');
    return `${this.glslHeader()}
${this.samplerHeader()}${this.protos.join('\n')}
${this.defs.join('\n')}
void main() {
  float x = u_center.x + (gl_FragCoord.x - 0.5 * u_size.x) / u_scale;
  float y = u_center.y + (gl_FragCoord.y - 0.5 * u_size.y) / u_scale;
  vec3 acc = u_bg;
${body}
  outColor = vec4(acc, 1.0);
}
`;
  }

  private name(prefix: string, key: string): string {
    const k = prefix + key;
    // main() 内のローカル変数（v0, v1, g0 等）と衝突して関数呼び出しがシャドウイングされるのを防ぐため p_ 接頭辞を付ける
    if (!this.names.has(k)) this.names.set(k, `p_${prefix}${this.names.size}`);
    return this.names.get(k)!;
  }

  // 変数の定義を成分ごとの関数（複素数は vec2、2×2〜4×4 正方行列は mat2/mat3/mat4 を返す関数1つ）にして、その呼び出しを返す
  private emitVar(name: string): GExpr {
    const id = 'v:' + name;
    const def = this.c.vars.get(name);
    if (!def) throw new CompileError(`"${name}" が定義されていません`);
    const body = def.body;
    const shape = this.c.shape(body) ?? 1;
    const complex = shape === COMPLEX;
    const mat = isMatrixShape(shape) ? shapeDims(shape)! : undefined;
    const dim = slots(shape);
    const nativeN = isGlslSquare(mat) ? mat[0] : null;
    const fnames = Array.from({ length: complex || nativeN ? 1 : dim }, (_, i) => this.name('v', `${name}#${i}`));
    const calls = (): GExpr => {
      const ca = this.coordArgs().join(', ');
      if (complex) return cx(`${fnames[0]}(${ca})`);
      if (nativeN) return fromGlslMat(`${fnames[0]}(${ca})`, nativeN);
      return withGMat(fnames.map((f) => `${f}(${ca})`), mat);
    };
    if (this.done.has(id) || this.emitting.has(id)) return calls();
    this.emitting.add(id);
    const vs = this.expr(body, []);
    const cp = this.coordParams().join(', ');
    if (complex) {
      this.protos.push(`vec2 ${fnames[0]}(${cp});`);
      this.defs.push(`vec2 ${fnames[0]}(${cp}) { return ${asVec2(vs)}; }`);
    } else if (nativeN) {
      this.protos.push(`mat${nativeN} ${fnames[0]}(${cp});`);
      this.defs.push(`mat${nativeN} ${fnames[0]}(${cp}) { return ${toGlslMat(vs, nativeN)}; }`);
    } else {
      vs.forEach((v, i) => {
        this.protos.push(`float ${fnames[i]}(${cp});`);
        this.defs.push(`float ${fnames[i]}(${cp}) { return ${v}; }`);
      });
    }
    this.done.add(id);
    return calls();
  }

  // 関数を（引数の形ごとに）GLSL 関数にする。点は成分ごとの関数、複素数は vec2、2×2〜4×4 正方行列は mat2/mat3/mat4 を返す関数1つ
  private emitFn(key: string, argDims: number[]): { fnames: string[]; complex: boolean; mat?: [number, number]; nativeN?: 2 | 3 | 4 } {
    const sig = `${key}|${argDims.join(',')}`;
    const def = this.c.fns.get(key)!;
    const shape = this.c.fnShape(key, argDims) ?? 1;
    const complex = shape === COMPLEX;
    const mat = isMatrixShape(shape) ? shapeDims(shape)! : undefined;
    const dim = slots(shape);
    const nativeN = isGlslSquare(mat) ? mat[0] : undefined;
    const fnames = Array.from({ length: complex || nativeN ? 1 : dim }, (_, i) => this.name('f', `${sig}#${i}`));
    if (this.done.has(sig)) return { fnames, complex, mat, nativeN };
    if (def.external) {
      const ext = def.external;
      if (ext.liveInput || ext.kind === 'live') {
        throw new GlslUnsupported('因果的入力信号は GPU では計算できません');
      }
      const slot = this.registerSampler(ext.id, ext.kind);
      const n = argDims.reduce((s, d) => s + slots(d), 0);
      const params = Array.from({ length: n }, (_, i) => `float a${i}`).join(', ');
      const header = (f: string) => `float ${f}(${this.coordParams().join(', ')}${params ? ', ' + params : ''})`;
      if (ext.kind === 'rgba2d') {
        const swiz = ['r', 'g', 'b', 'a'];
        for (let comp = 0; comp < 4; comp++) {
          this.protos.push(`${header(fnames[comp])};`);
          this.defs.push(`${header(fnames[comp])} { return p_s${slot}(a0, a1).${swiz[comp]}; }`);
        }
      } else if (ext.kind === 'video3d') {
        const swiz = ['r', 'g', 'b', 'a'];
        for (let comp = 0; comp < 4; comp++) {
          this.protos.push(`${header(fnames[comp])};`);
          this.defs.push(`${header(fnames[comp])} { return p_s${slot}(a0, a1, a2).${swiz[comp]}; }`);
        }
      } else if (ext.kind === 'wave1d') {
        this.protos.push(`${header(fnames[0])};`);
        this.defs.push(`${header(fnames[0])} { return p_s${slot}(a0); }`);
      } else {
        this.protos.push(`${header(fnames[0])};`);
        this.defs.push(`${header(fnames[0])} { return p_s${slot}(a0, a1); }`);
      }
      this.done.add(sig);
      return { fnames, complex: false };
    }
    if (def.ode) throw new GlslUnsupported('ODE 関数は GPU では計算できません');
    if (this.emitting.has(sig)) throw new GlslUnsupported('再帰する関数は GPU では計算できません');
    // z_n(c) = f(z_{n-1}(c)) の形の漸化式は、再帰ではなくループの関数にすれば GPU でも計算できる
    const rec = findRecurrence(def);
    if (rec && (complex || (!mat && shape <= 4))) {
      this.emitRecurrence(rec, argDims, shape, fnames);
      this.done.add(sig);
      return { fnames, complex };
    }
    this.emitting.add(sig);
    const n = argDims.reduce((s, d) => s + slots(d), 0);
    const params = Array.from({ length: n }, (_, i) => `float a${i}`).join(', ');
    const general = def.general ? this.expr(def.general.body, layout(def.general.params, argDims)) : null;
    const cases = def.cases.map((c) => ({ key: c.key, vs: this.expr(c.body, layout(c.params, argDims)) }));
    const test = (key: number[]) => key.map((k, i) => `a${i} == ${lit(k)}`).join(' && ');
    const cp = this.coordParams().join(', ');
    if (complex) {
      const sigText = `vec2 ${fnames[0]}(${cp}${n ? ', ' + params : ''})`;
      const lines = cases.map((c) => `if (${test(c.key)}) return ${asVec2(c.vs)};`);
      lines.push(`return ${general ? asVec2(general) : 'vec2(P_NAN)'};`);
      this.protos.push(sigText + ';');
      this.defs.push(`${sigText} { ${lines.join(' ')} }`);
    } else if (nativeN) {
      const sigText = `mat${nativeN} ${fnames[0]}(${cp}${n ? ', ' + params : ''})`;
      const lines = cases.map((c) => `if (${test(c.key)}) return ${toGlslMat(c.vs, nativeN)};`);
      lines.push(`return ${general ? toGlslMat(general, nativeN) : `mat${nativeN}(P_NAN)`};`);
      this.protos.push(sigText + ';');
      this.defs.push(`${sigText} { ${lines.join(' ')} }`);
    } else {
      for (let comp = 0; comp < dim; comp++) {
        const sigText = `float ${fnames[comp]}(${cp}${n ? ', ' + params : ''})`;
        const lines = cases.map((c) => `if (${test(c.key)}) return ${c.vs[comp]};`);
        lines.push(`return ${general ? general[comp] : 'P_NAN'};`);
        this.protos.push(sigText + ';');
        this.defs.push(`${sigText} { ${lines.join(' ')} }`);
      }
    }
    this.emitting.delete(sig);
    this.done.add(sig);
    return { fnames, complex, mat, nativeN };
  }

  // 漸化式を、初期値から n まで順に計算するループの関数にする。
  // 点なら全成分を vec4 で返す関数と、そこから1成分を取り出す関数。複素数なら vec2 を返す関数1つ。
  // 添字が整数でない・初期値の添字より小さいときは未定義（NaN）
  private emitRecurrence(rec: Recurrence, argDims: number[], shape: number, fnames: string[]) {
    const params = layout(rec.params, argDims);
    const size = paramsSize(params);
    const complex = shape === COMPLEX;
    const dim = slots(shape);
    const step = this.expr(rec.step, [...params, { name: PREV, offset: size, dim, complex }]);
    const base = this.expr(rec.base.body, layout(rec.base.params, argDims));
    // 1つ前の項は a{size}… に置く。添字 a0 はループの中で今の項の番号に書き換える
    const prev = Array.from({ length: dim }, (_, i) => `a${size + i}`);
    const head = `float n_ = a0; if (n_ != floor(n_) || n_ < ${lit(rec.start)}) return ${complex ? 'vec2' : 'vec4'}(P_NAN); a0 = ${lit(rec.start)}; `;
    const loop = (body: string) => `for (int i = 0; i < 100000; i++) { a0 += 1.0; if (a0 > n_) break; ${body} } `;
    if (complex) {
      const sig = this.helperSig(fnames[0], size).replace(/^float /, 'vec2 ');
      const code =
        `${sig} { ${head}vec2 z_ = ${asVec2(base)}; float ${prev[0]} = z_.x; float ${prev[1]} = z_.y; ` +
        loop(`vec2 t_ = ${asVec2(step)}; ${prev[0]} = t_.x; ${prev[1]} = t_.y;`) +
        `return vec2(${prev[0]}, ${prev[1]}); }`;
      this.protos.push(sig + ';');
      this.defs.push(code);
      return;
    }
    const name = this.name('r', fnames[0]);
    const sig = this.helperSig(name, size).replace(/^float /, 'vec4 ');
    const code =
      `${sig} { ${head}${prev.map((p, i) => `float ${p} = ${base[i]};`).join(' ')} ` +
      loop(`${step.map((s, i) => `float t${i}_ = ${s};`).join(' ')} ${prev.map((p, i) => `${p} = t${i}_;`).join(' ')}`) +
      `return vec4(${[...prev, ...Array(4 - dim).fill('0.0')].join(', ')}); }`;
    this.protos.push(sig + ';');
    this.defs.push(code);
    const args = [...this.coordArgs(), ...Array.from({ length: size }, (_, i) => `a${i}`)].join(', ');
    fnames.forEach((f, comp) => {
      const s = this.helperSig(f, size);
      this.protos.push(s + ';');
      this.defs.push(`${s} { return ${name}(${args})[${comp}]; }`);
    });
  }

  private scalar(node: Node, params: Param[]): string {
    const vs = this.expr(node, params);
    if (vs.complex) throw new GlslUnsupported('実数が必要な場所に複素数があります');
    if (vs.length !== 1) throw new GlslUnsupported('数が必要な場所に点があります');
    return vs[0];
  }

  // 式を成分ごとの GLSL の式にする（複素数は vec2 の式1つ）
  private expr(node: Node, params: Param[]): GExpr {
    switch (node.k) {
      case 'num':
        return [lit(node.v)];
      case 'var': {
        if (this.cseVars.has(node.name)) return [node.name];
        const p = findParam(params, node.name);
        if (p?.complex) return cx(`vec2(a${p.offset}, a${p.offset + 1})`);
        if (p) return withGMat(Array.from({ length: p.dim }, (_, i) => `a${p.offset + i}`), p.mat);
        if (node.name === 'x' || node.name === 'y' || (this.space3d && node.name === 'z')) return [node.name];
        if (node.name === 't') return ['u_t'];
        if (node.name in CONSTANTS) return [lit(CONSTANTS[node.name])];
        if (!this.c.vars.has(node.name) && this.c.isImaginaryUnit(node.name, params)) return cx('vec2(0.0, 1.0)');
        return this.emitVar(node.name);
      }
      case 'neg': {
        const a = this.expr(node.a, params);
        if (a.complex) return cx(`(-${a[0]})`);
        if (isGlslSquare(a.mat)) return fromGlslMat(`(-${toGlslMat(a, a.mat[0])})`, a.mat[0]);
        return withGMat(a.map((v) => `(-${v})`), a.mat);
      }
      case 'matrix': {
        const rows = node.rows.length;
        const cols = node.rows[0].length;
        const arr: string[] = [];
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) arr.push(this.scalar(node.rows[r][c], params));
        }
        const mat: [number, number] | undefined = rows >= 2 ? [rows, cols] : undefined;
        return withGMat(arr, mat);
      }
      case 'transpose': {
        const unwrapped = this.c.rewriteUnparenTranspose(node, params);
        if (unwrapped) return this.expr(unwrapped, params);
        const a = this.expr(node.a, params);
        if (a.complex) throw new GlslUnsupported('複素数は転置できません');
        if (isGlslSquare(a.mat) && a.glslMat) {
          return fromGlslMat(`transpose(${a.glslMat})`, a.mat[0]);
        }
        const [rows, cols] = gDims(a);
        const out = new Array<string>(rows * cols);
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) out[c * rows + r] = a[r * cols + c];
        }
        return withGMat(out, cols >= 2 ? [cols, rows] : undefined);
      }
      case 'matIndex': {
        const a = this.expr(node.a, params);
        if (a.complex) throw new GlslUnsupported('複素数の成分');
        const [rows, cols] = gDims(a);
        const fr = foldConstants(node.row);
        const fc = foldConstants(node.col);
        if (fr.k === 'num' && fc.k === 'num' && Number.isInteger(fr.v) && Number.isInteger(fc.v)) {
          return [fr.v >= 1 && fr.v <= rows && fc.v >= 1 && fc.v <= cols ? a[(fr.v - 1) * cols + (fc.v - 1)] : 'P_NAN'];
        }
        const rExpr = this.scalar(node.row, params);
        const cExpr = this.scalar(node.col, params);
        let out = 'P_NAN';
        for (let r = rows - 1; r >= 0; r--) {
          for (let c = cols - 1; c >= 0; c--) {
            out = `((${rExpr} == ${lit(r + 1)} && ${cExpr} == ${lit(c + 1)}) ? ${a[r * cols + c]} : ${out})`;
          }
        }
        return [out];
      }
      case 'bin': {
        // expr * { cond } / { cond } * expr の定義域制限は、0.0 * P_NAN が GPU で 0.0 に畳み込まれないよう条件分岐にする
        const isGuard = (n: Node): n is Extract<Node, { k: 'piecewise' }> =>
          n.k === 'piecewise' && n.otherwise === null && n.branches.length === 1 && n.branches[0].value.k === 'num' && n.branches[0].value.v === 1;
        if (node.op === '*' && (isGuard(node.a) || isGuard(node.b))) {
          const [guard, body] = isGuard(node.a) ? [node.a, node.b] : [node.b as Extract<Node, { k: 'piecewise' }>, node.a];
          const cond = this.cond(guard.branches[0].cond, params);
          const v = this.expr(body, params);
          if (v.complex) return cx(`(${cond} ? ${v[0]} : vec2(P_NAN))`);
          if (isGlslSquare(v.mat) && v.glslMat) return fromGlslMat(`(${cond} ? ${v.glslMat} : mat${v.mat[0]}(P_NAN))`, v.mat[0]);
          return withGMat(v.map((comp) => `(${cond} ? ${comp} : P_NAN)`), v.mat);
        }
        const a = this.expr(node.a, params);
        const b = this.expr(node.b, params);
        const mul = (x: string, y: string) =>
          x === '0.0' ? `(isnan(${y}) ? P_NAN : 0.0)` : y === '0.0' ? `(isnan(${x}) ? P_NAN : 0.0)` : `(${x} * ${y})`;
        if (a.complex || b.complex) {
          switch (node.op) {
            case '+':
            case '-':
              return cx(`(${asVec2(a)} ${node.op} ${asVec2(b)})`);
            case '*':
              // 数 × 複素数は vec2 の定数倍
              if (!a.complex || !b.complex) return cx(`(${a[0]} * ${b[0]})`);
              return cx(`c_mul(${a[0]}, ${b[0]})`);
            case '/':
              if (!b.complex) return cx(`(${a[0]} / ${b[0]})`);
              return cx(`c_div(${asVec2(a)}, ${b[0]})`);
            case '^':
              return cx(`c_pow(${asVec2(a)}, ${asVec2(b)})`);
          }
        }
        switch (node.op) {
          case '+':
          case '-':
            if (isGlslSquare(a.mat) && (a.glslMat || b.glslMat)) {
              const n = a.mat[0];
              return fromGlslMat(`(${toGlslMat(a, n)} ${node.op} ${toGlslMat(b, n)})`, n);
            }
            return withGMat(a.map((v, i) => `(${v} ${node.op} ${b[i]})`), a.mat);
          case '*':
            if (a.length === 1 && b.length === 1) return [mul(a[0], b[0])];
            if (a.length === 1) {
              if (isGlslSquare(b.mat) && b.glslMat) return fromGlslMat(`(${a[0]} * ${b.glslMat})`, b.mat[0]);
              return withGMat(b.map((v) => mul(a[0], v)), b.mat);
            }
            if (b.length === 1) {
              if (isGlslSquare(a.mat) && a.glslMat) return fromGlslMat(`(${a.glslMat} * ${b[0]})`, a.mat[0]);
              return withGMat(a.map((v) => mul(v, b[0])), a.mat);
            }
            if (!a.mat && !b.mat) return [`(${a.map((v, i) => mul(v, b[i])).join(' + ')})`];
            {
              const [ra, ca] = gDims(a);
              let [rb, cb] = gDims(b);
              if (a.mat && !b.mat && rb === 1 && ca === cb) {
                rb = cb;
                cb = 1;
              }
              // 2×2 / 3×3 / 4×4 同士の積は GLSL の mat2/mat3/mat4 積に直訳する
              if (isGlslSquare(a.mat) && isGlslSquare(b.mat) && a.mat[0] === b.mat[0]) {
                const n = a.mat[0];
                return fromGlslMat(`(${toGlslMat(a, n)} * ${toGlslMat(b, n)})`, n);
              }
              // (n×n) * (n×1) は matN * vecN に直訳する
              if (isGlslSquare(a.mat) && cb === 1 && rb === ra) {
                const n = a.mat[0];
                const mv = `(${toGlslMat(a, n)} * vec${n}(${b.join(', ')}))`;
                const swiz = ['x', 'y', 'z', 'w'];
                return withGMat(Array.from({ length: n }, (_, i) => `${mv}.${swiz[i]}`), [n, 1]);
              }
              // (1×n) * (n×n) は vecN * matN に直訳する
              if (ra === 1 && isGlslSquare(b.mat) && ca === rb) {
                const n = b.mat[0];
                const vm = `(vec${n}(${a.join(', ')}) * ${toGlslMat(b, n)})`;
                const swiz = ['x', 'y', 'z', 'w'];
                return Array.from({ length: n }, (_, i) => `${vm}.${swiz[i]}`);
              }
              const out: string[] = [];
              for (let r = 0; r < ra; r++) {
                for (let c = 0; c < cb; c++) {
                  const terms: string[] = [];
                  for (let j = 0; j < ca; j++) terms.push(mul(a[r * ca + j], b[j * cb + c]));
                  out.push(`(${terms.join(' + ')})`);
                }
              }
              return withGMat(out, ra >= 2 ? [ra, cb] : undefined);
            }
          case '/':
            if (isGlslSquare(a.mat) && a.glslMat) return fromGlslMat(`(${a.glslMat} / ${b[0]})`, a.mat[0]);
            return withGMat(a.map((v) => `(${v} / ${b[0]})`), a.mat);
          case '^':
            if (a.mat) {
              if (!isGlslSquare(a.mat)) throw new GlslUnsupported('5×5 以上の行列の累乗・逆行列は GPU 非対応です');
              const n = a.mat[0];
              const fb = foldConstants(node.b);
              const exp = fb.k === 'num' && Number.isInteger(fb.v) ? fb.v : fb.k === 'neg' && fb.a.k === 'num' && Number.isInteger(fb.a.v) ? -fb.a.v : null;
              if (exp === null) throw new GlslUnsupported('行列の指数は定数整数のみ GPU 対応です');
              if (exp === 0) return fromGlslMat(`mat${n}(1.0)`, n);
              const baseExpr = exp < 0 ? `p_inv${n}(${toGlslMat(a, n)})` : toGlslMat(a, n);
              const absExp = Math.abs(exp);
              if (absExp === 1) return fromGlslMat(baseExpr, n);
              if (absExp > 8) throw new GlslUnsupported('行列の大きい指数は GPU 非対応です');
              let acc = baseExpr;
              for (let k = 1; k < absExp; k++) acc = `(${acc} * ${baseExpr})`;
              return fromGlslMat(acc, n);
            }
            return [`p_pow(${a[0]}, ${b[0]})`];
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
          if (node.name in COMPLEX_GLSL) return cx(COMPLEX_GLSL[node.name](v));
          switch (node.name) {
            case 'abs':
              return [`length(${v})`];
            case 're':
              return [`(${v}).x`];
            case 'im':
              return [`(${v}).y`];
            case 'arg':
              return [`atan((${v}).y, (${v}).x)`];
          }
          throw new GlslUnsupported(`${node.name} は複素数に使えません`);
        }
        if ((node.name === 'det' || node.name === 'tr') && parts.length === 1) {
          const a0 = parts[0];
          const [r] = gDims(a0);
          if (r === 1) return [a0[0]];
          if (node.name === 'tr') {
            const diag = Array.from({ length: r }, (_, i) => a0[i * r + i]);
            return [`(${diag.join(' + ')})`];
          }
          if (isGlslSquare(a0.mat)) return [`determinant(${toGlslMat(a0, a0.mat[0])})`];
          throw new GlslUnsupported('5×5 以上の行列式は GPU 非対応です');
        }
        if (node.name === 'abs' && parts.length === 1 && parts[0].length > 1) {
          const a0 = parts[0];
          if (a0.mat && a0.mat[1] !== 1) {
            if (isGlslSquare(a0.mat)) return [`determinant(${toGlslMat(a0, a0.mat[0])})`];
            throw new GlslUnsupported('5×5 以上の行列式は GPU 非対応です');
          }
          return [`sqrt(${a0.map((v) => `${v} * ${v}`).join(' + ')})`];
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
        const r = this.c.resolveApply(node, params);
        if (r.kind === 'multiply') return this.expr(r.node, params);
        if (r.kind === 'matIndex') {
          return this.expr({ k: 'matIndex', a: r.target, row: r.row, col: r.col }, params);
        }
        const argDims = r.args.map((a) => this.c.shape(a, params) ?? 1);
        const { fnames, complex, mat, nativeN } = this.emitFn(fnKey(node.name, node.sub?.length ?? 0), argDims);
        // 複素数の引数は (実部, 虚部) の2つの float にして渡す（数を渡したときも虚部 0 にする）
        const args = r.args.flatMap((a, i) => {
          const e = this.expr(a, params);
          if (argDims[i] !== COMPLEX) return e;
          const v = asVec2(e);
          return [`(${v}).x`, `(${v}).y`];
        });
        const call = (f: string) => `${f}(${this.coordArgs().join(', ')}${args.length ? ', ' + args.join(', ') : ''})`;
        if (complex) return cx(call(fnames[0]));
        if (nativeN) return fromGlslMat(call(fnames[0]), nativeN);
        return withGMat(fnames.map(call), mat);
      }
      case 'piecewise': {
        const conds = node.branches.map((b) => this.cond(b.cond, params));
        const vals = node.branches.map((b) => this.expr(b.value, params));
        const other = node.otherwise ? this.expr(node.otherwise, params) : null;
        // どれかの枝が複素数なら、全部の枝を vec2 にそろえる
        if ([...vals, ...(other ? [other] : [])].some((v) => v.complex)) {
          let out = other ? asVec2(other) : 'vec2(P_NAN)';
          for (let i = conds.length - 1; i >= 0; i--) out = `(${conds[i]} ? ${asVec2(vals[i])} : ${out})`;
          return cx(out);
        }
        if (isGlslSquare(vals[0].mat)) {
          const n = vals[0].mat[0];
          let out = other ? toGlslMat(other, n) : `mat${n}(P_NAN)`;
          for (let i = conds.length - 1; i >= 0; i--) out = `(${conds[i]} ? ${toGlslMat(vals[i], n)} : ${out})`;
          return fromGlslMat(out, n);
        }
        return withGMat(
          vals[0].map((_, comp) => {
            let out = other ? other[comp] : 'P_NAN';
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
        if (!node.at) return [a[node.index]];
        // p_k: 1 から数えた k 番目の成分（範囲外は未定義）
        if (node.at.k === 'num') {
          const k = node.at.v;
          return [Number.isInteger(k) && k >= 1 && k <= a.length ? a[k - 1] : 'P_NAN'];
        }
        const at = this.scalar(node.at, params);
        let out = 'P_NAN';
        for (let i = a.length - 1; i >= 0; i--) out = `(${at} == ${lit(i + 1)} ? ${a[i]} : ${out})`;
        return [out];
      }
      case 'bigop':
      case 'integral':
        return this.loopHelper(node, params);
      case 'deriv':
        return this.derivHelper(node, params);
      case 'lambda':
      case 'compose':
      case 'callExpr':
        throw new GlslUnsupported('未展開の関数値');
    }
    throw new GlslUnsupported('内部エラー: 未知のノード');
  }

  // 今の引数（a0, a1, …）をそのまま渡すための文字列
  private argNames(params: Param[]): string[] {
    return Array.from({ length: paramsSize(params) }, (_, i) => `a${i}`);
  }

  private helperSig(name: string, n: number): string {
    const ps = Array.from({ length: n }, (_, i) => `float a${i}`);
    return `float ${name}(${[...this.coordParams(), ...ps].join(', ')})`;
  }

  // ∑・∏・∫ は式の中に書けないループなので、ループを含む関数にして呼び出す
  private loopHelper(node: Extract<Node, { k: 'bigop' | 'integral' }>, params: Param[]): GExpr {
    const off = paramsSize(params);
    const inner = [...params, { name: node.v, offset: off, dim: 1 }];
    const lo = this.scalar(node.lo, params);
    const hi = this.scalar(node.hi, params);
    const body = this.expr(node.body, inner);
    const call = (f: string) => `${f}(${[...this.coordArgs(), ...this.argNames(params)].join(', ')})`;
    // 複素数は vec2 のまま足す（∏ は複素数の積）
    const T = body.complex ? 'vec2' : 'float';
    const zero = body.complex ? 'vec2(0.0)' : '0.0';
    const one = body.complex ? 'vec2(1.0, 0.0)' : '1.0';
    const out = body.map((b) => {
      const name = `h${this.names.size}`;
      this.names.set(`helper:${name}`, name);
      const sig = this.helperSig(name, off).replace(/^float /, `${T} `);
      let code: string;
      if (node.k === 'bigop') {
        const sum = node.op === 'sum';
        const acc = sum ? `s += ${b};` : body.complex ? `s = c_mul(s, ${b});` : `s *= ${b};`;
        code = `${sig} { ${T} s = ${sum ? zero : one}; int n = 0; ` +
          `for (float a${off} = ceil(${lo} - 1e-6); a${off} <= floor(${hi} + 1e-6); a${off} += 1.0) { ` +
          `${acc} if (++n > 100000) break; } return s; }`;
      } else {
        // シンプソンの公式（GPU では 64 分割）
        code = `${sig} { float lo_ = ${lo}; float hi_ = ${hi}; float h_ = (hi_ - lo_) / 64.0; ${T} s = ${zero}; ` +
          `for (int i = 0; i <= 64; i++) { float a${off} = lo_ + float(i) * h_; float w = (i == 0 || i == 64) ? 1.0 : (i % 2 == 1 ? 4.0 : 2.0); s += w * ${b}; } ` +
          `return s * h_ / 3.0; }`;
      }
      this.protos.push(sig + ';');
      this.defs.push(code);
      return call(name);
    });
    return body.complex ? cx(out[0]) : out;
  }

  // 数値微分。本体を関数にして、ずらした値で2回呼ぶ
  private derivHelper(node: Extract<Node, { k: 'deriv' }>, params: Param[]): GExpr {
    if (node.order) throw new GlslUnsupported('可変階数の微分は GPU では計算できません');
    const off = paramsSize(params);
    const args = this.argNames(params);
    const step = (v: string) => `(1e-3 * max(1.0, abs(${v})))`;
    if (node.at) {
      const at = this.scalar(node.at, params);
      const body = this.expr(node.body, [...params, { name: node.v, offset: off, dim: 1 }]);
      if (body.complex) throw new GlslUnsupported('複素数の微分は GPU では計算できません');
      return body.map((b) => {
        const name = this.bodyHelper(b, off + 1);
        const call = (v: string) => `${name}(${[...this.coordArgs(), ...args, v].join(', ')})`;
        const h = step(at);
        return `((${call(`(${at}) + ${h}`)} - ${call(`(${at}) - ${h}`)}) / (2.0 * ${h}))`;
      });
    }
    const body = this.expr(node.body, params);
    if (body.complex) throw new GlslUnsupported('複素数の微分は GPU では計算できません');
    const p = findParam(params, node.v);
    if (!p && node.v !== 'x' && node.v !== 'y' && !(this.space3d && node.v === 'z')) {
      throw new GlslUnsupported(`d/d${node.v} は GPU では計算できません`);
    }
    return body.map((b) => {
      const name = this.bodyHelper(b, off);
      const target = p ? `a${p.offset}` : node.v;
      const h = step(target);
      const call = (sign: string) => {
        const shift = (v: string) => (v === target ? `${v} ${sign} ${h}` : v);
        return `${name}(${[...this.coordArgs(), ...args].map(shift).join(', ')})`;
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

  implicitShader(
    conds: GlslImplicitCond[],
    style: Style,
    rgb: [number, number, number],
    eps: number,
    styleExpr?: GlslStyleExpr,
  ): string {
    const isCurve = (c: GlslImplicitCond) => c.rel === '=' && eps === 0;
    const allRegion = !conds.some(isCurve);
    const onlyEquations = conds.every((c) => c.rel === '=');
    const optNodes = conds.map((c) => optimizeAst(c.node, this.c.fns, this.c.vars));
    const { lets, roots } = extractCse(optNodes, (n) => this.c.shape(n, []) === 1);
    const cseLines: string[] = [];
    for (const b of lets) {
      const e = this.scalar(b.node, []);
      cseLines.push(`  float ${b.name} = ${e};`);
      this.cseVars.add(b.name);
    }
    const exprs = roots.map((n) => this.scalar(n, []));
    this.cseVars.clear();
    // 境界線候補ピクセル上で実際に符号反転・極小が起きているか再評価する補助関数
    // （1/(xy)=1 の軸の極、tan(x)=y の漸近線、|xy|+|(x,y)|^45/4=1 のような急上昇で出るもやをまとめて弾く）
    const checkFns: (string | null)[] = conds.map((c, i) => {
      const needLine = (c.rel === '=' && eps === 0) || (c.rel === '>=' && !c.isDomain);
      if (!needLine) return null;
      const body = this.scalar(optNodes[i], []);
      const vBody = c.rel === '=' ? body : `${body} + ${lit(eps)}`;
      const fnName = `p_im${i}`;
      this.defs.push(`float ${fnName}(float x, float y) { return ${vBody}; }`);
      return fnName;
    });
    let widthExpr = lit(style.width);
    if (!style.lineHidden && styleExpr?.widthNode) {
      widthExpr = `clamp(${this.scalar(optimizeAst(styleExpr.widthNode, this.c.fns, this.c.vars), [])}, 0.0, 200.0)`;
    }
    const halfW = `max(0.5, ${widthExpr} * u_dpr * 0.5)`;
    const lines: string[] = [
      'void main() {',
      '  float x = u_center.x + (gl_FragCoord.x - u_size.x * 0.5) / u_scale;',
      '  float y = u_center.y + (gl_FragCoord.y - u_size.y * 0.5) / u_scale;',
      `  float halfW = ${halfW};`,
      ...cseLines,
    ];

    // 各条件の g(x, y) と勾配から「内側カバレッジ (fill_i)」と「境界線カバレッジ (line_i)」を求める
    exprs.forEach((expr, i) => {
      const rel = conds[i].rel;
      lines.push(`  float g${i} = ${expr};`);
      const vExpr = rel === '=' && eps > 0 ? `${lit(eps)} - abs(g${i})` : rel === '=' ? `g${i}` : `g${i} + ${lit(eps)}`;
      lines.push(`  float v${i} = ${vExpr};`);
      lines.push(`  float gr${i} = length(vec2(dFdx(g${i}), dFdy(g${i})));`);
      // 2×2 ピクセルブロック内で符号が実際に反転しているか（指数爆発する外側での誤判定を防ぐ）
      lines.push(`  float sg${i} = isnan(v${i}) ? 0.0 : (v${i} >= 0.0 ? 1.0 : -1.0);`);
      lines.push(`  bool cross${i} = (abs(dFdx(sg${i})) + abs(dFdy(sg${i}))) > 0.0;`);
      lines.push(`  bool okGr${i} = !isnan(gr${i}) && !isinf(gr${i}) && gr${i} > 1e-12;`);
      lines.push(`  float fill${i} = 0.0;`);
      lines.push(`  float line${i} = 0.0;`);
      lines.push(`  if (!isnan(g${i})) {`);
      if (rel === '=' && eps === 0) {
        lines.push(`    if (!isinf(g${i}) && okGr${i}) {`);
        lines.push(`      float d = abs(v${i}) / gr${i};`);
        // GLSL ES 3.00 では edge0 >= edge1 の smoothstep は未定義動作になるため、1.0 - smoothstep(lo, hi, d) で書く
        lines.push(`      line${i} = 1.0 - smoothstep(max(0.0, halfW - 0.65), halfW + 0.65, d);`);
        lines.push(`    } else if (v${i} == 0.0) { line${i} = 1.0; }`);
        lines.push(`    fill${i} = 1.0;`);
      } else if (rel === '=') {
        // 許容誤差つき等式: |g| <= eps の帯
        lines.push(`    if (isinf(g${i})) { fill${i} = 0.0; }`);
        lines.push(`    else if (cross${i} && okGr${i}) { fill${i} = smoothstep(-0.65, 0.65, v${i} / gr${i}); }`);
        lines.push(`    else { fill${i} = v${i} >= 0.0 ? 1.0 : 0.0; }`);
      } else {
        // 不等式: g + eps >= 0（または > 0）
        lines.push(`    if (isinf(g${i})) { fill${i} = g${i} > 0.0 ? 1.0 : 0.0; }`);
        lines.push(`    else {`);
        lines.push(`      fill${i} = (cross${i} && okGr${i}) ? smoothstep(-0.65, 0.65, v${i} / gr${i}) : (${rel === '>' ? `v${i} > 0.0` : `v${i} >= 0.0`} ? 1.0 : 0.0);`);
        // '>'（厳密不等式）と for 条件（定義域マスク）は境界線を引かない
        if (rel === '>=' && !conds[i].isDomain) {
          // 2×2 クアッドの境界をまたぐ場合（cross が false かつ |v| < gr）でも線が途切れないよう、
          // 距離計算は全ピクセルで共通に行い、偽の線は下の checkFn で弾く
          lines.push(`      if (okGr${i}) { line${i} = 1.0 - smoothstep(max(0.0, halfW - 0.65), halfW + 0.65, abs(v${i}) / gr${i}); }`);
          lines.push(`      else if (v${i} == 0.0 || (cross${i} && v${i} >= 0.0)) { line${i} = 1.0; }`);
        }
        lines.push(`    }`);
      }
      lines.push(`  }`);
      const checkFn = checkFns[i];
      if (checkFn) {
        // 勾配方向（|v| が小さくなる側）へ進んだ終点 q と中点 m を再評価し、
        // 実際に符号反転（かつ極発散ではない）または接する極小がなければ線を描かない
        lines.push(`  if (line${i} > 0.0 && okGr${i} && v${i} != 0.0) {`);
        lines.push(`    vec2 gvec${i} = vec2(dFdx(g${i}), dFdy(g${i}));`);
        lines.push(`    vec2 dir${i} = (v${i} >= 0.0 ? -1.0 : 1.0) * (gvec${i} / gr${i});`);
        lines.push(`    float stepPx${i} = halfW + 0.75;`);
        lines.push(`    vec2 p${i} = vec2(x, y);`);
        lines.push(`    vec2 q${i} = p${i} + dir${i} * (stepPx${i} / u_scale);`);
        lines.push(`    vec2 m${i} = 0.5 * (p${i} + q${i});`);
        lines.push(`    float vq${i} = ${checkFn}(q${i}.x, q${i}.y);`);
        lines.push(`    float vm${i} = ${checkFn}(m${i}.x, m${i}.y);`);
        lines.push(`    bool okLine${i} = false;`);
        lines.push(`    if (!isnan(vq${i}) && !isinf(vq${i}) && !isnan(vm${i}) && !isinf(vm${i})) {`);
        lines.push(`      if (v${i} * vq${i} < 0.0) {`);
        lines.push(`        bool pole${i} = (vm${i} * v${i} >= 0.0 && abs(vm${i}) > 1.5 * abs(v${i})) || (vm${i} * vq${i} >= 0.0 && abs(vm${i}) > 1.5 * abs(vq${i}));`);
        lines.push(`        okLine${i} = !pole${i};`);
        lines.push(`      } else if (vq${i} == 0.0 || (abs(vm${i}) < abs(v${i}) && abs(vm${i}) < abs(vq${i}))) {`);
        lines.push(`        okLine${i} = true;`);
        lines.push(`      } else if (abs(vm${i}) > abs(v${i}) && abs(vq${i}) > abs(vm${i})) {`);
        lines.push(`        float t2_${i} = min(0.5 * stepPx${i}, max(0.25, abs(v${i}) / gr${i}));`);
        lines.push(`        vec2 m2_${i} = p${i} + dir${i} * (t2_${i} / u_scale);`);
        lines.push(`        float v2_${i} = ${checkFn}(m2_${i}.x, m2_${i}.y);`);
        lines.push(`        if (!isnan(v2_${i}) && !isinf(v2_${i}) && (v2_${i} * v${i} <= 0.0 || abs(v2_${i}) < abs(v${i}))) okLine${i} = true;`);
        lines.push(`      }`);
        lines.push(`    }`);
        lines.push(`    if (!okLine${i}) line${i} = 0.0;`);
        lines.push(`  }`);
      }
    });

    // 全条件の論理積（塗り）と、他条件を満たす範囲での境界線（線）を合成する
    lines.push('  float fillCov = 1.0;');
    for (let i = 0; i < exprs.length; i++) lines.push(`  fillCov = min(fillCov, fill${i});`);

    lines.push('  float lineCov = 0.0;');
    for (let i = 0; i < exprs.length; i++) {
      if (conds[i].isDomain) continue;
      const others = exprs.map((_, j) => j).filter((j) => j !== i);
      if (others.length === 0) {
        lines.push(`  lineCov = max(lineCov, line${i});`);
      } else {
        const mask = others.map((j) => `fill${j}`).reduce((a, b) => `min(${a}, ${b})`);
        lines.push(`  lineCov = max(lineCov, line${i} * ${mask});`);
      }
    }

    const baseRgb = `vec3(${lit(rgb[0])}, ${lit(rgb[1])}, ${lit(rgb[2])})`;
    let opExpr = lit(style.opacity);
    if (styleExpr?.opacityNode) {
      const s = this.scalar(optimizeAst(styleExpr.opacityNode, this.c.fns, this.c.vars), []);
      opExpr = `clamp(isnan(${s}) ? ${lit(style.opacity)} : ${s}, 0.0, 1.0)`;
    }
    let fillOpExpr = lit(style.fillOpacity);
    if (styleExpr?.fillOpacityNode) {
      const s = this.scalar(optimizeAst(styleExpr.fillOpacityNode, this.c.fns, this.c.vars), []);
      fillOpExpr = `clamp(isnan(${s}) ? ${lit(style.fillOpacity)} : ${s}, 0.0, 1.0)`;
    }
    let colExpr = baseRgb;
    if (styleExpr?.colorNode) {
      const vs = this.expr(optimizeAst(styleExpr.colorNode, this.c.fns, this.c.vars), []);
      if (vs.complex) throw new GlslUnsupported('色の式では実数のみ使えます');
      if (vs.length === 1) {
        colExpr = `vec3(clamp(${vs[0]}, 0.0, 1.0))`;
      } else if (vs.length >= 3) {
        colExpr =
          styleExpr.colorSpace === 'hsv'
            ? `p_hsv(fract(${vs[0]}), clamp(${vs[1]}, 0.0, 1.0), clamp(${vs[2]}, 0.0, 1.0))`
            : `clamp(vec3(${vs[0]}, ${vs[1]}, ${vs[2]}), 0.0, 1.0)`;
        if (vs.length >= 4) {
          opExpr = `clamp(isnan(${vs[3]}) ? ${opExpr} : ${vs[3]}, 0.0, 1.0)`;
        }
      } else {
        throw new GlslUnsupported('色の式には 1 成分、3 成分、または 4 成分が必要です');
      }
      colExpr = `(any(isnan(${colExpr})) ? ${baseRgb} : ${colExpr})`;
    }
    const fillAlphaExpr =
      allRegion && !style.fillHidden ? (onlyEquations ? opExpr : fillOpExpr) : '0.0';
    const lineAlphaExpr =
      !style.lineHidden && (style.width > 0 || !!styleExpr?.widthNode) ? opExpr : '0.0';
    lines.push(`  float aFill = fillCov * (${fillAlphaExpr});`);
    lines.push(`  float aLine = lineCov * (${lineAlphaExpr});`);
    lines.push('  float a = aLine + aFill * (1.0 - aLine);');
    lines.push('  if (a <= 0.001) discard;');
    lines.push(`  vec3 col = ${colExpr};`);
    lines.push('  outColor = vec4(col * a, a);');
    lines.push('}');

    return [this.glslHeader(), this.samplerHeader(), ...this.protos, ...this.defs, ...lines].join('\n');
  }

  pointCloudVertexShader(pointNode: Node, varNames: string[]): string {
    if (varNames.length === 0 || varNames.length > 4) {
      throw new GlslUnsupported('GPU 点群シェーダーは for 変数 4 個まで対応しています');
    }
    const params: Param[] = varNames.map((name, i) => ({ name, offset: i, dim: 1 }));
    const opt = optimizeAst(pointNode, this.c.fns, this.c.vars);
    const { lets, roots } = extractCse([opt], (n) => this.c.shape(n, params) === 1);
    const cseLines: string[] = [];
    for (const b of lets) {
      const e = this.scalar(b.node, params);
      cseLines.push(`  float ${b.name} = ${e};`);
      this.cseVars.add(b.name);
    }
    const out = this.expr(roots[0], params);
    this.cseVars.clear();
    if (this.samplers.length > 0) throw new GlslUnsupported('点群の頂点シェーダーでは外部サンプラーを使えません');
    if (out.complex || out.length < 2) throw new GlslUnsupported('2 次元以上の点が必要です');

    const vsHeader = this.glslHeader().replace('out vec4 outColor;\n', '') +
      `in vec4 a_p;\nuniform float u_radius;\n`;
    const unpack = varNames.map((_, i) => `  float a${i} = a_p.${'xyzw'[i]};`);
    const main = [
      'void main() {',
      '  float x = 0.0;',
      '  float y = 0.0;',
      ...unpack,
      ...cseLines,
      `  float px = ${out[0]};`,
      `  float py = ${out[1]};`,
      '  if (isnan(px) || isnan(py) || isinf(px) || isinf(py)) {',
      '    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);',
      '    gl_PointSize = 0.0;',
      '    return;',
      '  }',
      '  vec2 screen = vec2(u_size.x * 0.5 + (px - u_center.x) * u_scale, u_size.y * 0.5 + (py - u_center.y) * u_scale);',
      '  vec2 ndc = (screen / u_size) * 2.0 - 1.0;',
      '  gl_Position = vec4(ndc, 0.0, 1.0);',
      '  gl_PointSize = (u_radius * u_dpr + 1.5) * 2.0;',
      '}',
    ];
    return [vsHeader, ...this.protos, ...this.defs, ...main].join('\n');
  }

  private compile3dStyleFns(styleExpr?: { colorNode?: Node; colorSpace?: 'rgb' | 'hsv'; opacityNode?: Node }): {
    surfColorFn: string[];
    surfOpacityFn: string[];
  } {
    let surfColorFn = ['vec3 p_surfColor(vec3 mp) { return uColor; }'];
    let surfOpacityFn = ['float p_surfOpacity(vec3 mp) { return uOpacity; }'];
    let hasColorAlpha = false;
    if (styleExpr?.colorNode) {
      const optC = optimizeAst(styleExpr.colorNode, this.c.fns, this.c.vars);
      const vs = this.expr(optC, []);
      if (vs.complex) throw new GlslUnsupported('色の式では実数のみ使えます');
      let rgbExpr: string;
      if (vs.length === 1) {
        rgbExpr = `vec3(clamp(${vs[0]}, 0.0, 1.0))`;
      } else if (vs.length >= 3) {
        rgbExpr =
          styleExpr.colorSpace === 'hsv'
            ? `p_hsv(fract(${vs[0]}), clamp(${vs[1]}, 0.0, 1.0), clamp(${vs[2]}, 0.0, 1.0))`
            : `clamp(vec3(${vs[0]}, ${vs[1]}, ${vs[2]}), 0.0, 1.0)`;
        if (vs.length >= 4) {
          hasColorAlpha = true;
          surfOpacityFn = [
            'float p_surfOpacity(vec3 mp) {',
            '  float x = mp.x; float y = mp.y; float z = mp.z;',
            `  float a = clamp(${vs[3]}, 0.0, 1.0);`,
            '  return isnan(a) ? uOpacity : a;',
            '}',
          ];
        }
      } else {
        throw new GlslUnsupported('色の式には 1 成分、3 成分、または 4 成分が必要です');
      }
      surfColorFn = [
        'vec3 p_surfColor(vec3 mp) {',
        '  float x = mp.x; float y = mp.y; float z = mp.z;',
        `  vec3 sc = ${rgbExpr};`,
        '  return any(isnan(sc)) ? uColor : sc;',
        '}',
      ];
    }
    if (!hasColorAlpha && styleExpr?.opacityNode) {
      const optO = optimizeAst(styleExpr.opacityNode, this.c.fns, this.c.vars);
      const opExpr = this.scalar(optO, []);
      surfOpacityFn = [
        'float p_surfOpacity(vec3 mp) {',
        '  float x = mp.x; float y = mp.y; float z = mp.z;',
        `  float a = clamp(${opExpr}, 0.0, 1.0);`,
        '  return isnan(a) ? uOpacity : a;',
        '}',
      ];
    }
    return { surfColorFn, surfOpacityFn };
  }

  implicit3dShader(
    conds: GlslImplicitCond[],
    styleExpr?: { colorNode?: Node; colorSpace?: 'rgb' | 'hsv'; opacityNode?: Node },
  ): string {
    const eqConds = conds.filter((c) => c.rel === '=');
    const ineqConds = conds.filter((c) => c.rel !== '=');
    const zParam: Param[] = [{ name: 'z', offset: 0, dim: 1 }];
    const optNodes = conds.map((c) => optimizeAst(c.node, this.c.fns, this.c.vars));
    const { lets, roots } = extractCse(optNodes, (n) => this.c.shape(n, zParam) === 1);
    const cseLines: string[] = [];
    for (const b of lets) {
      const val = this.expr(b.node, []);
      if (val.complex || val.length !== 1) throw new GlslUnsupported('3D 陰関数では実数の式のみ対応しています');
      cseLines.push(`  float ${b.name} = ${val[0]};`);
      this.cseVars.add(b.name);
    }
    const eqExprs: string[] = [];
    const ineqExprs: string[] = [];
    conds.forEach((c, i) => {
      const s = this.scalar(roots[i], []);
      if (c.rel === '=') eqExprs.push(s);
      else ineqExprs.push(s);
    });
    this.cseVars.clear();
    const { surfColorFn, surfOpacityFn } = this.compile3dStyleFns(styleExpr);

    const evalEqFn =
      eqExprs.length === 1
        ? [
            'float p_eq(vec3 sp) {',
            '  vec3 mp = sp * uRange;',
            '  float x = mp.x; float y = mp.y; float z = mp.z;',
            ...cseLines,
            `  return ${eqExprs[0]};`,
            '}',
          ]
        : eqExprs.length > 1
          ? [
              'float p_eq(vec3 sp) {',
              '  vec3 mp = sp * uRange;',
              '  float x = mp.x; float y = mp.y; float z = mp.z;',
              ...cseLines,
              `  float m = 0.0;`,
              ...eqExprs.map((e) => `  { float v = ${e}; if (isnan(v) || isinf(v)) return P_NAN; m = max(m, abs(v)); }`),
              '  return m;',
              '}',
            ]
          : [];

    const evalInFn =
      ineqExprs.length > 0
        ? [
            'float p_in(vec3 sp) {',
            '  vec3 mp = sp * uRange;',
            '  float x = mp.x; float y = mp.y; float z = mp.z;',
            ...cseLines,
            '  float m = 1e30;',
            ...ineqExprs.map((e) => `  { float v = ${e}; if (isnan(v)) return -1e30; m = min(m, v); }`),
            '  return m;',
            '}',
          ]
        : ['float p_in(vec3 sp) { return 1.0; }'];

    const isSolid = eqConds.length === 0;
    const isSingleEq = eqConds.length === 1;

    const gradFn = isSolid
      ? [
          'vec3 p_grad(vec3 p) {',
          '  float e = 0.0025;',
          '  vec2 k = vec2(1.0, -1.0);',
          '  vec3 g = k.xyy * (-p_in(p + k.xyy * e)) + k.yyx * (-p_in(p + k.yyx * e)) + k.yxy * (-p_in(p + k.yxy * e)) + k.xxx * (-p_in(p + k.xxx * e));',
          '  if (any(isnan(g)) || any(isinf(g))) return vec3(0.0, 0.0, 1.0);',
          '  float l = length(g);',
          '  return l > 1e-9 ? g / l : vec3(0.0, 0.0, 1.0);',
          '}',
        ]
      : [
          'vec3 p_grad(vec3 p) {',
          '  float e = 0.0025;',
          '  vec2 k = vec2(1.0, -1.0);',
          '  vec3 g = k.xyy * p_eq(p + k.xyy * e) + k.yyx * p_eq(p + k.yyx * e) + k.yxy * p_eq(p + k.yxy * e) + k.xxx * p_eq(p + k.xxx * e);',
          '  if (any(isnan(g)) || any(isinf(g))) return vec3(0.0, 0.0, 1.0);',
          '  float l = length(g);',
          '  return l > 1e-9 ? g / l : vec3(0.0, 0.0, 1.0);',
          '}',
        ];

    const marchBody = isSolid
      ? [
          '  bool hit = false;',
          '  vec3 pHit = vec3(0.0);',
          '  vec3 nHit = vec3(0.0, 0.0, 1.0);',
          '  float v0 = p_in(ro + rd * t0);',
          '  if (v0 >= 0.0) {',
          '    hit = true;',
          '    pHit = ro + rd * t0;',
          '    vec3 ap = abs(pHit);',
          '    if (ap.x >= ap.y && ap.x >= ap.z) nHit = vec3(sign(pHit.x), 0.0, 0.0);',
          '    else if (ap.y >= ap.z) nHit = vec3(0.0, sign(pHit.y), 0.0);',
          '    else nHit = vec3(0.0, 0.0, sign(pHit.z));',
          '  } else {',
          '    int baseSteps = uClip > 0.5 ? 160 : 280;',
          '    int steps = int(clamp(round(float(baseSteps) * max(uStepScale, 0.2)), 24.0, 512.0));',
          '    float dt = (t1 - t0) / float(steps);',
          '    float tPrev = t0;',
          '    for (int i = 1; i <= 512; i++) {',
          '      if (i > steps) break;',
          '      float tCur = t0 + dt * float(i);',
          '      float vCur = p_in(ro + rd * tCur);',
          '      if (vCur >= 0.0) {',
          '        float a = tPrev; float b = tCur;',
          '        for (int j = 0; j < 8; j++) {',
          '          float mid = 0.5 * (a + b);',
          '          if (p_in(ro + rd * mid) >= 0.0) b = mid; else a = mid;',
          '        }',
          '        pHit = ro + rd * (0.5 * (a + b));',
          '        nHit = p_grad(pHit);',
          '        hit = true;',
          '        break;',
          '      }',
          '      tPrev = tCur;',
          '    }',
          '  }',
        ]
      : isSingleEq
        ? [
            '  bool hit = false;',
            '  vec3 pHit = vec3(0.0);',
            '  vec3 nHit = vec3(0.0, 0.0, 1.0);',
            '  int baseSteps = uClip > 0.5 ? 180 : 320;',
            '  int steps = int(clamp(round(float(baseSteps) * max(uStepScale, 0.2)), 24.0, 512.0));',
            '  float dt = (t1 - t0) / float(steps);',
            '  float tPrev = t0;',
            '  float fPrev = p_eq(ro + rd * t0);',
            '  bool okPrev = !isnan(fPrev) && !isinf(fPrev);',
            '  for (int i = 1; i <= 512; i++) {',
            '    if (i > steps) break;',
            '    float tCur = t0 + dt * float(i);',
            '    float fCur = p_eq(ro + rd * tCur);',
            '    bool okCur = !isnan(fCur) && !isinf(fCur);',
            '    if (okPrev && okCur && ((fPrev <= 0.0 && fCur >= 0.0) || (fPrev >= 0.0 && fCur <= 0.0))) {',
            '      float a = tPrev; float b = tCur; float fa = fPrev;',
            '      for (int j = 0; j < 8; j++) {',
            '        float mid = 0.5 * (a + b);',
            '        float fm = p_eq(ro + rd * mid);',
            '        if (isnan(fm) || isinf(fm)) break;',
            '        if ((fa <= 0.0 && fm <= 0.0) || (fa >= 0.0 && fm >= 0.0)) { a = mid; fa = fm; } else { b = mid; }',
            '      }',
            '      vec3 cand = ro + rd * (0.5 * (a + b));',
            '      float fEnd = p_eq(cand);',
            '      float fMaxEnd = max(abs(fPrev), abs(fCur));',
            // 極・不連続点（1/x や tan(x) 等）での偽の符号反転を除外する
            '      if (!isnan(fEnd) && !isinf(fEnd) && abs(fEnd) <= max(1e-3, 0.25 * fMaxEnd) && p_in(cand) >= 0.0) {',
            '        pHit = cand;',
            '        nHit = p_grad(pHit);',
            '        hit = true;',
            '        break;',
            '      }',
            '    }',
            '    tPrev = tCur; fPrev = fCur; okPrev = okCur;',
            '  }',
          ]
        : [
            '  bool hit = false;',
            '  vec3 pHit = vec3(0.0);',
            '  vec3 nHit = vec3(0.0, 0.0, 1.0);',
            '  int baseSteps = uClip > 0.5 ? 180 : 320;',
            '  int steps = int(clamp(round(float(baseSteps) * max(uStepScale, 0.2)), 24.0, 512.0));',
            '  float dt = (t1 - t0) / float(steps);',
            '  float eps = 0.04 * uRange;',
            '  for (int i = 0; i <= 512; i++) {',
            '    if (i > steps) break;',
            '    float tCur = t0 + dt * float(i);',
            '    vec3 cand = ro + rd * tCur;',
            '    float v = p_eq(cand);',
            '    if (!isnan(v) && v <= eps && p_in(cand) >= 0.0) {',
            '      pHit = cand;',
            '      nHit = p_grad(pHit);',
            '      hit = true;',
            '      break;',
            '    }',
            '  }',
          ];

    const uniforms3d = [
      'uniform mat4 uMVP;',
      'uniform mat4 uInvMVP;',
      'uniform vec3 uEye;',
      'uniform vec2 uViewport;',
      'uniform float uRange;',
      'uniform vec3 uColor;',
      'uniform float uOpacity;',
      'uniform float uGrid;',
      'uniform float uClip;',
      'uniform vec3 uLightDir;',
      'uniform int uMaterial;',
      'uniform float uAO;',
      'uniform float uShadows;',
      'uniform float uStepScale;',
      'uniform float uPremult;',
    ].join('\n');

    const aoDirs = [
      '  const vec3 dirs[14] = vec3[14](',
      '    vec3(1.0, 0.0, 0.0), vec3(-1.0, 0.0, 0.0),',
      '    vec3(0.0, 1.0, 0.0), vec3(0.0, -1.0, 0.0),',
      '    vec3(0.0, 0.0, 1.0), vec3(0.0, 0.0, -1.0),',
      '    vec3(0.5773503, 0.5773503, 0.5773503), vec3(-0.5773503, 0.5773503, 0.5773503),',
      '    vec3(0.5773503, -0.5773503, 0.5773503), vec3(-0.5773503, -0.5773503, 0.5773503),',
      '    vec3(0.5773503, 0.5773503, -0.5773503), vec3(-0.5773503, 0.5773503, -0.5773503),',
      '    vec3(0.5773503, -0.5773503, -0.5773503), vec3(-0.5773503, -0.5773503, -0.5773503)',
      '  );',
      '  const float hs[4] = float[4](0.10, 0.24, 0.44, 0.72);',
      '  const float ws[4] = float[4](1.0, 0.72, 0.45, 0.22);',
    ];

    const aoFn = isSolid
      ? [
          'float p_ao(vec3 p, vec3 n) {',
          '  if (uAO < 0.5) return 1.0;',
          ...aoDirs,
          '  float occ = 0.0; float wSum = 0.0;',
          '  for (int i = 0; i < 14; i++) {',
          '    vec3 d = dirs[i];',
          '    float w = dot(d, n) - 0.05;',
          '    if (w <= 0.0) continue;',
          '    wSum += w;',
          '    for (int k = 0; k < 4; k++) {',
          '      vec3 q = p + d * hs[k];',
          '      if (uClip > 0.5 && any(greaterThan(abs(q), vec3(1.001)))) break;',
          '      if (p_in(q) >= 0.0) { occ += w * ws[k]; break; }',
          '    }',
          '  }',
          '  return clamp(1.0 - occ / max(wSum, 1e-4), 0.25, 1.0);',
          '}',
          'float p_shadow(vec3 p, vec3 l) {',
          '  if (uShadows < 0.5) return 1.0;',
          '  float sh = 1.0;',
          '  for (int i = 1; i <= 24; i++) {',
          '    float d = 0.03 + 0.055 * float(i);',
          '    vec3 q = p + l * d;',
          '    if (uClip > 0.5 && any(greaterThan(abs(q), vec3(1.001)))) break;',
          '    if (p_in(q) >= 0.0) { sh = 0.32; break; }',
          '  }',
          '  return sh;',
          '}',
        ]
      : [
          'float p_ao(vec3 p, vec3 n) {',
          '  if (uAO < 0.5) return 1.0;',
          '  float f0 = p_eq(p + n * 0.015);',
          '  if (isnan(f0) || isinf(f0)) return 1.0;',
          ...aoDirs,
          '  float occ = 0.0; float wSum = 0.0;',
          '  for (int i = 0; i < 14; i++) {',
          '    vec3 d = dirs[i];',
          '    float w = dot(d, n) - 0.05;',
          '    if (w <= 0.0) continue;',
          '    wSum += w;',
          '    for (int k = 0; k < 4; k++) {',
          '      vec3 q = p + d * hs[k];',
          '      if (uClip > 0.5 && any(greaterThan(abs(q), vec3(1.001)))) break;',
          '      float f1 = p_eq(q);',
          '      if (!isnan(f1) && !isinf(f1) && f0 * f1 <= 0.0 && p_in(q) >= 0.0) { occ += w * ws[k]; break; }',
          '    }',
          '  }',
          '  return clamp(1.0 - occ / max(wSum, 1e-4), 0.25, 1.0);',
          '}',
          'float p_shadow(vec3 p, vec3 l) {',
          '  if (uShadows < 0.5) return 1.0;',
          '  float fPrev = p_eq(p + l * 0.04);',
          '  bool okPrev = !isnan(fPrev) && !isinf(fPrev);',
          '  for (int i = 2; i <= 24; i++) {',
          '    float d = 0.04 + 0.06 * float(i);',
          '    vec3 q = p + l * d;',
          '    if (uClip > 0.5 && any(greaterThan(abs(q), vec3(1.001)))) break;',
          '    float fCur = p_eq(q);',
          '    bool okCur = !isnan(fCur) && !isinf(fCur);',
          '    if (okPrev && okCur && fPrev * fCur <= 0.0 && p_in(q) >= 0.0) return 0.35;',
          '    fPrev = fCur; okPrev = okCur;',
          '  }',
          '  return 1.0;',
          '}',
        ];

    const shadeBody = [
      '  vec3 baseCol = p_surfColor(pHit * uRange);',
      '  vec3 c = baseCol;',
      '  if (uMaterial != 1) {',
      '    vec3 n = normalize(nHit);',
      '    vec3 v = normalize(uEye - pHit);',
      '    if (dot(n, v) < 0.0) n = -n;',
      '    vec3 l = length(uLightDir) > 0.5 ? normalize(uLightDir) : normalize(v + vec3(0.25, 0.15, 0.5));',
      '    float ao = p_ao(pHit, n);',
      '    float sh = p_shadow(pHit + n * 0.008, l);',
      '    float diff = max(dot(n, l), 0.0) * sh;',
      '    if (uMaterial == 2) {',
      '      c = baseCol * (0.30 * ao + 0.70 * diff);',
      '    } else if (uMaterial == 3) {',
      '      float spec = pow(max(dot(n, normalize(l + v)), 0.0), 64.0) * 0.65 * sh;',
      '      float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0) * 0.25;',
      '      c = baseCol * (0.22 * ao + 0.58 * diff + fres) + mix(vec3(1.0), baseCol, 0.65) * spec;',
      '    } else {',
      '      float spec = pow(max(dot(n, normalize(l + v)), 0.0), 48.0) * 0.18 * sh;',
      '      c = baseCol * (0.38 * ao + 0.62 * diff) + spec;',
      '    }',
      '  }',
    ];

    const main = [
      'vec2 p_box(vec3 ro, vec3 rd, vec3 b) {',
      '  vec3 inv = 1.0 / (rd + vec3(equal(rd, vec3(0.0))) * 1e-12);',
      '  vec3 t0 = (-b - ro) * inv;',
      '  vec3 t1 = (b - ro) * inv;',
      '  vec3 tmin = min(t0, t1);',
      '  vec3 tmax = max(t0, t1);',
      '  return vec2(max(max(tmin.x, tmin.y), tmin.z), min(min(tmax.x, tmax.y), tmax.z));',
      '}',
      'void main() {',
      '  vec2 ndc = (gl_FragCoord.xy / uViewport) * 2.0 - 1.0;',
      '  vec4 pNear = uInvMVP * vec4(ndc, -1.0, 1.0); pNear /= pNear.w;',
      '  vec4 pFar  = uInvMVP * vec4(ndc,  1.0, 1.0); pFar  /= pFar.w;',
      '  vec3 ro = pNear.xyz;',
      '  vec3 rd = normalize(pFar.xyz - pNear.xyz);',
      '  float halfB = uClip > 0.5 ? 1.0001 : 12.0;',
      '  vec2 tb = p_box(ro, rd, vec3(halfB));',
      '  float t0 = max(tb.x, 0.0);',
      '  float t1 = tb.y;',
      '  if (t1 <= t0) discard;',
      ...marchBody,
      '  if (!hit) discard;',
      ...shadeBody,
      '  if (uGrid > 0.0) {',
      '    vec3 g = pHit / uGrid;',
      '    vec3 d = abs(fract(g - 0.5) - 0.5) / max(fwidth(g), vec3(1e-6));',
      '    float line = 1.0 - min(min(min(d.x, d.y), d.z), 1.0);',
      '    c = mix(c, c * 0.55, line * 0.35);',
      '  }',
      '  vec4 cp = uMVP * vec4(pHit, 1.0);',
      '  gl_FragDepth = (cp.z / cp.w) * 0.5 + 0.5;',
      '  float outA = p_surfOpacity(pHit * uRange);',
      '  if (outA <= 0.004) discard;',
      '  outColor = vec4(uPremult > 0.5 ? c * outA : c, outA);',
      '}',
    ];

    return [this.glslHeader(), this.samplerHeader(), uniforms3d, ...this.protos, ...this.defs, ...surfColorFn, ...surfOpacityFn, ...evalEqFn, ...evalInFn, ...gradFn, ...aoFn, ...main].join('\n');
  }

  volume3dShader(node: Node, space: 'rgb' | 'hsv' | 'alpha'): string {
    const zParam: Param[] = [{ name: 'z', offset: 0, dim: 1 }];
    const opt = optimizeAst(node, this.c.fns, this.c.vars);
    const { lets, roots } = extractCse([opt], (n) => this.c.shape(n, zParam) === 1);
    const cseLines: string[] = [];
    for (const b of lets) {
      const val = this.expr(b.node, []);
      if (val.complex || val.length !== 1) throw new GlslUnsupported('3D ボリュームでは実数の式のみ対応しています');
      cseLines.push(`  float ${b.name} = ${val[0]};`);
      this.cseVars.add(b.name);
    }
    const vs = this.expr(roots[0], []);
    this.cseVars.clear();
    if (vs.complex) throw new GlslUnsupported('3D ボリュームでは実数の式のみ対応しています');

    let sampleBody: string[];
    if (space === 'alpha') {
      sampleBody = [
        `  float a = clamp(${vs[0]}, 0.0, 1.0);`,
        '  if (isnan(a) || isinf(a)) return vec4(0.0);',
        '  return vec4(uColor, a);',
      ];
    } else if (vs.length >= 3) {
      const rgbExpr =
        space === 'hsv'
          ? `p_hsv(fract(${vs[0]}), clamp(${vs[1]}, 0.0, 1.0), clamp(${vs[2]}, 0.0, 1.0))`
          : `clamp(vec3(${vs[0]}, ${vs[1]}, ${vs[2]}), 0.0, 1.0)`;
      const aExpr = vs.length >= 4 ? `clamp(${vs[3]}, 0.0, 1.0)` : `clamp(max(max(col.r, col.g), col.b), 0.0, 1.0)`;
      sampleBody = [
        `  vec3 col = ${rgbExpr};`,
        `  float a = ${aExpr};`,
        '  if (any(isnan(col)) || any(isinf(col)) || isnan(a) || isinf(a)) return vec4(0.0);',
        '  return vec4(col, a);',
      ];
    } else {
      throw new GlslUnsupported('3D ボリューム (RGB/HSV) には 3 成分または 4 成分の式が必要です');
    }

    const uniforms3d = [
      'uniform mat4 uInvMVP;',
      'uniform vec2 uViewport;',
      'uniform float uRange;',
      'uniform vec3 uColor;',
      'uniform float uOpacity;',
      'uniform float uClip;',
      'uniform float uStepScale;',
      'uniform float uPremult;',
      'uniform sampler2D uDepthTex;',
    ].join('\n');

    const main = [
      'vec4 p_vol(vec3 sp) {',
      '  vec3 mp = sp * uRange;',
      '  float x = mp.x; float y = mp.y; float z = mp.z;',
      ...cseLines,
      ...sampleBody,
      '}',
      'vec2 p_box(vec3 ro, vec3 rd, vec3 b) {',
      '  vec3 inv = 1.0 / (rd + vec3(equal(rd, vec3(0.0))) * 1e-12);',
      '  vec3 t0 = (-b - ro) * inv;',
      '  vec3 t1 = (b - ro) * inv;',
      '  vec3 tmin = min(t0, t1);',
      '  vec3 tmax = max(t0, t1);',
      '  return vec2(max(max(tmin.x, tmin.y), tmin.z), min(min(tmax.x, tmax.y), tmax.z));',
      '}',
      'void main() {',
      '  vec2 ndc = (gl_FragCoord.xy / uViewport) * 2.0 - 1.0;',
      '  vec4 pNear = uInvMVP * vec4(ndc, -1.0, 1.0); pNear /= pNear.w;',
      '  vec4 pFar  = uInvMVP * vec4(ndc,  1.0, 1.0); pFar  /= pFar.w;',
      '  vec3 ro = pNear.xyz;',
      '  vec3 rd = normalize(pFar.xyz - pNear.xyz);',
      '  float halfB = uClip > 0.5 ? 1.0001 : 10.0;',
      '  vec2 tb = p_box(ro, rd, vec3(halfB));',
      '  float t0 = max(tb.x, 0.0);',
      '  float t1 = tb.y;',
      '  float sceneDepth = texelFetch(uDepthTex, ivec2(gl_FragCoord.xy), 0).r;',
      '  if (sceneDepth < 1.0) {',
      '    vec4 pScene = uInvMVP * vec4(ndc, sceneDepth * 2.0 - 1.0, 1.0);',
      '    pScene /= pScene.w;',
      '    t1 = min(t1, dot(pScene.xyz - ro, rd));',
      '  }',
      '  if (t1 <= t0) discard;',
      '  int baseSteps = uClip > 0.5 ? 64 : 128;',
      '  int steps = int(clamp(round(float(baseSteps) * max(uStepScale, 0.2)), 16.0, 256.0));',
      '  float dt = (t1 - t0) / float(steps);',
      '  vec3 accCol = vec3(0.0);',
      '  float accA = 0.0;',
      '  float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);',
      '  for (int i = 0; i < 256; i++) {',
      '    if (i >= steps) break;',
      '    vec3 p = ro + rd * (t0 + (float(i) + jitter) * dt);',
      '    vec4 s = p_vol(p);',
      '    float a = clamp(s.a * dt * 1.4 * uOpacity, 0.0, 1.0);',
      '    accCol += (1.0 - accA) * s.rgb * a;',
      '    accA += (1.0 - accA) * a;',
      '    if (accA > 0.98) break;',
      '  }',
      '  if (accA < 0.004) discard;',
      '  outColor = vec4(uPremult > 0.5 ? accCol : accCol / max(accA, 1e-4), accA);',
      '}',
    ];

    return [this.glslHeader(), this.samplerHeader(), uniforms3d, ...this.protos, ...this.defs, ...main].join('\n');
  }

  mesh3dShader(styleExpr: { colorNode?: Node; colorSpace?: 'rgb' | 'hsv'; opacityNode?: Node }): string {
    const { surfColorFn, surfOpacityFn } = this.compile3dStyleFns(styleExpr);

    const uniforms3d = [
      'in vec3 vPos;',
      'in vec3 vNormal;',
      'uniform vec3 uColor;',
      'uniform float uOpacity;',
      'uniform vec3 uEye;',
      'uniform float uGrid;',
      'uniform float uClip;',
      'uniform float uRange;',
      'uniform vec3 uLightDir;',
      'uniform int uMaterial;',
      'uniform float uCullBack;',
      'uniform float uHasShadowMap;',
      'uniform mat4 uShadowMVP;',
      'uniform sampler2D uShadowMap;',
      'uniform float uPremult;',
    ].join('\n');

    const main = [
      ...surfColorFn,
      ...surfOpacityFn,
      'float p_sampleShadow(vec3 p, vec3 n, vec3 l) {',
      '  if (uHasShadowMap < 0.5) return 1.0;',
      '  vec4 sp = uShadowMVP * vec4(p, 1.0);',
      '  vec3 ndc = sp.xyz / max(sp.w, 1e-6);',
      '  vec2 uv = ndc.xy * 0.5 + 0.5;',
      '  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return 1.0;',
      '  float cur = ndc.z * 0.5 + 0.5;',
      '  float bias = max(0.0025, 0.012 * (1.0 - max(dot(n, l), 0.0)));',
      '  vec2 texel = 1.0 / vec2(textureSize(uShadowMap, 0));',
      '  float lit = 0.0;',
      '  for (int x = -1; x <= 1; x++) {',
      '    for (int y = -1; y <= 1; y++) {',
      '      float d = texture(uShadowMap, uv + vec2(float(x), float(y)) * texel * 1.35).r;',
      '      lit += (cur - bias <= d) ? 1.0 : 0.32;',
      '    }',
      '  }',
      '  return lit / 9.0;',
      '}',
      'void main() {',
      '  if (uClip > 0.5 && any(greaterThan(abs(vPos), vec3(1.0001)))) discard;',
      '  vec3 baseCol = p_surfColor(vPos * uRange);',
      '  vec3 c = baseCol;',
      '  if (uMaterial != 1) {',
      '    vec3 n = normalize(vNormal);',
      '    vec3 v = normalize(uEye - vPos);',
      '    if (uCullBack < 0.5 && dot(n, v) < 0.0) n = -n;',
      '    vec3 l = length(uLightDir) > 0.5 ? normalize(uLightDir) : normalize(v + vec3(0.25, 0.15, 0.5));',
      '    float sh = p_sampleShadow(vPos, n, l);',
      '    float diff = max(dot(n, l), 0.0) * sh;',
      '    if (uMaterial == 2) {',
      '      c = baseCol * (0.30 + 0.70 * diff);',
      '    } else if (uMaterial == 3) {',
      '      float spec = pow(max(dot(n, normalize(l + v)), 0.0), 64.0) * 0.65 * sh;',
      '      float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0) * 0.25;',
      '      c = baseCol * (0.22 + 0.58 * diff + fres) + mix(vec3(1.0), baseCol, 0.65) * spec;',
      '    } else {',
      '      float spec = pow(max(dot(n, normalize(l + v)), 0.0), 48.0) * 0.18 * sh;',
      '      c = baseCol * (0.38 + 0.62 * diff) + spec;',
      '    }',
      '  }',
      '  if (uGrid > 0.0) {',
      '    vec2 g = vPos.xy / uGrid;',
      '    vec2 d = abs(fract(g - 0.5) - 0.5) / max(fwidth(g), vec2(1e-6));',
      '    float line = 1.0 - min(min(d.x, d.y), 1.0);',
      '    c = mix(c, c * 0.55, line * 0.55);',
      '  }',
      '  float outA = p_surfOpacity(vPos * uRange);',
      '  if (outA <= 0.004) discard;',
      '  outColor = vec4(uPremult > 0.5 ? c * outA : c, outA);',
      '}',
    ];

    return [this.glslHeader(), this.samplerHeader(), uniforms3d, ...this.protos, ...this.defs, ...main].join('\n');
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
