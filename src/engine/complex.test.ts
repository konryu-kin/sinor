import { describe, expect, it } from 'vitest';
import { buildProgram, type ComplexValue, type Program, type Row } from './program';
import { cdiv, cpow, csqrt, formatComplex } from './complex';
import { render } from './renderer';

const rows = (...latex: string[]): Row[] => latex.map((l, i) => ({ id: String(i), latex: l, color: '#ff0000' }));
const build = (...latex: string[]): Program => buildProgram([{ name: 'main', rows: rows(...latex) }], 'main');
const result = (...latex: string[]) => build(...latex).results.get(String(latex.length - 1))!;
// 最後の行の値（複素数）
function cval(...latex: string[]): ComplexValue {
  const r = result(...latex);
  if (r.status !== 'value') throw new Error(JSON.stringify(r));
  const v = r.values[0];
  if (typeof v !== 'object' || Array.isArray(v) || 'rows' in v) throw new Error('複素数ではありません: ' + JSON.stringify(v));
  return v;
}
function rval(...latex: string[]): number {
  const r = result(...latex);
  if (r.status !== 'value') throw new Error(JSON.stringify(r));
  return r.values[0] as number;
}
const close = (v: ComplexValue, re: number, im: number) => {
  expect(v.re).toBeCloseTo(re, 10);
  expect(v.im).toBeCloseTo(im, 10);
};

describe('複素数の計算', () => {
  it('i を虚数単位として四則演算・累乗ができる', () => {
    close(cval('\\left(1+2i\\right)\\left(3-i\\right)'), 5, 5);
    close(cval('i^2'), -1, 0);
    close(cval('\\frac{1}{i}'), 0, -1);
    close(cval('\\frac{2+3i}{1-i}'), -0.5, 2.5);
    close(cval('\\left(1+i\\right)^{8}'), 16, 0);
    close(cval('e^{i\\pi}'), -1, 0);
  });

  it('絶対値・実部・虚部・偏角・共役', () => {
    expect(rval('\\left|3+4i\\right|')).toBe(5);
    expect(rval('\\operatorname{Re}\\left(3+4i\\right)')).toBe(3);
    expect(rval('\\Im\\left(3+4i\\right)')).toBe(4);
    expect(rval('\\arg\\left(i\\right)')).toBeCloseTo(Math.PI / 2, 12);
    close(cval('\\overline{2+3i}'), 2, -3);
  });

  it('複素数の関数', () => {
    close(cval('\\exp\\left(i\\frac{\\pi}{2}\\right)'), 0, 1);
    close(cval('\\sqrt{-4+0i}'), 0, 2);
    close(cval('\\ln\\left(-1+0i\\right)'), 0, Math.PI);
    close(cval('\\sin\\left(i\\right)'), 0, Math.sinh(1));
  });

  it('実数だけの式は今までどおり実数（√-1 は未定義のまま）', () => {
    expect(rval('\\sqrt{-1}')).toBeNaN();
    expect(rval('2^{10}')).toBe(1024);
  });

  it('∑ の添字や自分で定義した i は虚数単位より優先', () => {
    expect(rval('\\sum_{i=1}^{3}i')).toBe(6);
    expect(rval('i=5', 'i+1')).toBe(6);
  });

  it('複素数を受け取る・返す関数と変数', () => {
    close(cval('f\\left(z\\right)=z^2+1', 'f\\left(i\\right)'), 0, 0);
    close(cval('w=1+i', 'w^2'), 0, 2);
    // 数を渡しても複素数の関数として使える
    close(cval('f\\left(z\\right)=z\\cdot i', 'f\\left(2\\right)'), 0, 2);
  });

  it('複素数の漸化式（マンデルブロ集合の z_n = z_{n-1}^2 + c）', () => {
    const c = [0.3, -0.4];
    let zx = 0;
    let zy = 0;
    for (let k = 0; k < 3; k++) [zx, zy] = [zx * zx - zy * zy + c[0], 2 * zx * zy + c[1]];
    const z = 'z_{n}\\left(c\\right)=\\begin{cases}0&n=0\\\\z_{n-1}\\left(c\\right)^2+c&\\operatorname{otherwise}\\end{cases}';
    close(cval(z, 'z_{3}\\left(0.3-0.4i\\right)'), zx, zy);
    // 再帰の深さの上限より大きい添字も、ループで計算できる
    expect(Number.isFinite(rval(z, '\\left|z_{3000}\\left(-1\\right)\\right|'))).toBe(true);
  });

  it('x, y を含む複素数は領域彩色の色マッピングになる', () => {
    const p = build('z=x+iy', 'z^2-1');
    expect(p.results.get('1')).toMatchObject({ status: 'plot' });
    expect(p.fields[0].complex).toBeDefined();
    expect(p.fields[0].complex!(1, 1, [])).toEqual([-1, 2]);
  });

  it('点と複素数は混ぜられない。複素数の大小は比べられない', () => {
    expect(result('\\left(1,2\\right)+i').status).toBe('error');
    expect(result('\\begin{cases}1&i<2\\\\0&\\operatorname{otherwise}\\end{cases}').status).toBe('error');
  });
});

describe('複素数の不等式と GPU', () => {
  // 画面なしで描いて、塗った四角を集める
  const paint = (latex: string[], view = { cx: 0, cy: 0, scale: 20 }, w = 80, h = 60) => {
    const cells: number[][] = [];
    (globalThis as { Path2D?: unknown }).Path2D = class {
      rect(x: number, y: number, cw: number, ch: number) {
        cells.push([x, y, cw, ch]);
      }
      moveTo() {}
      lineTo() {}
    };
    const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 0 }) : () => {}), set: () => true });
    render(ctx as never, w, h, view, build(...latex), { step: 1, dark: false, mode: 'cpu', dpr: 1, t: 0 });
    return (x: number, y: number) => {
      const px = w / 2 + (x - view.cx) * view.scale;
      const py = h / 2 - (y - view.cy) * view.scale;
      return cells.some(([a, b, cw, ch]) => px >= a && px < a + cw && py >= b && py < b + ch);
    };
  };

  it('複素数の式の不等式も、区間演算で描ける', () => {
    // |z² + 1| ≤ 0.5 は z = ±i のまわりの2つの領域
    const painted = paint(['z=x+iy', '\\left|z^2+1\\right|\\le0.5']);
    expect(painted(0, 1)).toBe(true);
    expect(painted(0, -1)).toBe(true);
    expect(painted(0, 0)).toBe(false);
    expect(painted(1, 0)).toBe(false);
  });

  it('複素数で書いたマンデルブロ集合', () => {
    const z = 'z_{n}\\left(c\\right)=\\begin{cases}0&n=0\\\\z_{n-1}\\left(c\\right)^2+c&\\operatorname{otherwise}\\end{cases}';
    const painted = paint([z, '\\left|z_{10}\\left(x+iy\\right)\\right|\\le2'], { cx: -0.75, cy: 0, scale: 20 }, 70, 50);
    expect(painted(0, 0)).toBe(true);
    expect(painted(-1, 0)).toBe(true);
    expect(painted(-2.2, 0)).toBe(false);
    expect(painted(0, 1.1)).toBe(false);
    expect(painted(0.5, 0)).toBe(false);
  });

  it('GPU でも複素数を計算する（領域彩色、複素数の漸化式）', () => {
    const p = build('z=x+iy', '\\frac{z^2-1}{z^2+1}');
    expect(p.shaderError).toBeNull();
    expect(p.shader).toContain('p_domain');
    expect(p.shader).toContain('c_div');
    const m = build(
      'z_{n}\\left(c\\right)=\\begin{cases}0&n=0\\\\z_{n-1}\\left(c\\right)^2+c&\\operatorname{otherwise}\\end{cases}',
      '\\begin{cases}1&\\left|z_{50}\\left(x+iy\\right)\\right|\\le2\\\\0&\\operatorname{otherwise}\\end{cases}',
    );
    expect(m.shaderError).toBeNull();
    expect(m.shader).toMatch(/vec2 p_f\d+\(float x, float y/);
  });
});

describe('複素数の関数（単体）', () => {
  it('割り算は大きさの違う数でもあふれない', () => {
    const [re, im] = cdiv([1e300, 1e300], [1e300, 1e300]);
    expect(re).toBeCloseTo(1, 12);
    expect(im).toBeCloseTo(0, 12);
  });
  it('整数乗はかけ算のくり返しで正確', () => {
    expect(cpow([0, 1], [4, 0])).toEqual([1, 0]);
    expect(cpow([2, 0], [-2, 0])).toEqual([0.25, 0]);
  });
  it('平方根は主値（実部が 0 以上）', () => {
    expect(csqrt([-1, -0])[1]).toBeLessThan(0);
    expect(csqrt([3, 4])).toEqual([2, 1]);
  });
  it('表示', () => {
    const n = (v: number) => String(v);
    expect(formatComplex(3, 4, n)).toBe('3 + 4i');
    expect(formatComplex(0, -1, n)).toBe('-i');
    expect(formatComplex(1.5, 0, n)).toBe('1.5');
    expect(formatComplex(2, -0.5, n)).toBe('2 - 0.5i');
  });
});
