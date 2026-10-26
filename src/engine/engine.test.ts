import { describe, expect, it } from 'vitest';
import { buildProgram, type Row } from './program';

const rows = (...latex: string[]): Row[] => latex.map((l, i) => ({ id: String(i), latex: l, color: '#000' }));

// 1行目を y = f(x) として評価する
function evalAt(x: number, ...latex: string[]): number {
  const p = buildProgram(rows(...latex));
  const plot = p.plots.find((pl) => pl.rowId === String(latex.length - 1));
  if (!plot || plot.kind === 'implicit') throw new Error(JSON.stringify([...p.results.values()]));
  return plot.fn(x, NaN, []);
}

function value(...latex: string[]): number {
  const r = buildProgram(rows(...latex)).results.get(String(latex.length - 1))!;
  if (r.status !== 'value') throw new Error(JSON.stringify(r));
  return r.value;
}

describe('式の評価', () => {
  it('四則演算と優先順位', () => {
    expect(value('1+2\\cdot3')).toBe(7);
    expect(value('-2^{2}')).toBe(-4);
    expect(value('2^{3^{2}}')).toBe(512);
    expect(value('\\frac{1}{2}+\\frac{3}{4}')).toBe(1.25);
  });

  it('暗黙の掛け算', () => {
    expect(evalAt(3, 'y=2x')).toBe(6);
    expect(evalAt(3, 'y=2x^{2}')).toBe(18);
    expect(evalAt(2, 'y=x\\left(x+1\\right)')).toBe(6);
  });

  it('関数（括弧あり・なし）', () => {
    expect(evalAt(Math.PI / 2, 'y=\\sin x')).toBeCloseTo(1);
    expect(evalAt(Math.PI / 4, 'y=\\sin 2x')).toBeCloseTo(1);
    expect(evalAt(1, 'y=\\sin^{2}x+\\cos^{2}x')).toBeCloseTo(1);
    expect(evalAt(1, 'y=\\sin^{-1}x')).toBeCloseTo(Math.PI / 2);
    expect(value('\\log_{2}8')).toBeCloseTo(3);
    expect(value('\\sqrt[3]{-8}')).toBeCloseTo(-2);
    expect(value('\\operatorname{floor}\\left(2.7\\right)')).toBe(2);
    expect(value('floor(2.7)')).toBe(2);
    expect(value('sqrt(16)')).toBe(4);
    expect(evalAt(Math.PI / 2, 'y=sinx')).toBeCloseTo(1);
    expect(value('\\left|-3\\right|')).toBe(3);
    expect(value('|-3|+|2|')).toBe(5);
    expect(value('4!')).toBe(24);
  });

  it('ユーザー定義', () => {
    expect(evalAt(3, 'f\\left(x\\right)=x^{2}', 'y=f\\left(x+1\\right)')).toBe(16);
    expect(evalAt(2, 'a=3', 'g\\left(t\\right)=at', 'g(x)')).toBe(6);
    expect(evalAt(2, 'a_{1}=10', 'y=a_{1}x')).toBe(20);
    expect(value('\\theta=2', '\\theta^{2}')).toBe(4);
  });

  it('x = g(y) の判定', () => {
    const p = buildProgram(rows('x=y^{2}'));
    const plot = p.plots[0];
    expect(plot.kind).toBe('explicit-x');
    if (plot.kind !== 'implicit') expect(plot.fn(NaN, 3, [])).toBe(9);
  });

  it('陰関数・不等式の判定', () => {
    const kinds = (l: string) => {
      const pl = buildProgram(rows(l)).plots[0];
      return pl?.kind === 'implicit' ? pl.rel : pl?.kind;
    };
    expect(kinds('x^{2}+y^{2}=1')).toBe('=');
    expect(kinds('y>\\sin x')).toBe('>');
    expect(kinds('y\\le x')).toBe('>=');
    expect(kinds('\\cos x\\ge1')).toBe('>=');
    expect(kinds('y=x^{2}')).toBe('explicit-y');
  });

  it('エラー', () => {
    const r = buildProgram(rows('a=b', 'b=a')).results;
    expect(r.get('0')!.status).toBe('error');
    expect(buildProgram(rows('y=q')).results.get('0')!.status).toBe('error');
    expect(buildProgram(rows('1<2')).results.get('0')!.status).toBe('unsupported');
  });
});
