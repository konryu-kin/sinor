import { describe, expect, it } from 'vitest';
import { Compiler } from './compiler';
import { extractCse, foldConstants, optimizeAst, symbolicDeriv } from './optimize';
import { parseStatement } from './parser';
import { buildProgram } from './program';

const parseExpr = (latex: string) => parseStatement(latex).items[0];

describe('AST 最適化（定数畳み込み・記号微分・CSE）', () => {
  it('定数畳み込みと安全な代数的簡約を行う', () => {
    expect(foldConstants(parseExpr('2+3\\cdot4'))).toEqual({ k: 'num', v: 14 });
    expect(foldConstants(parseExpr('x+0'))).toEqual({ k: 'var', name: 'x' });
    expect(foldConstants(parseExpr('1\\cdot x'))).toEqual({ k: 'var', name: 'x' });
    expect(foldConstants(parseExpr('x^{1}'))).toEqual({ k: 'var', name: 'x' });
    // 0 * x は NaN/Inf 保護のため畳まない
    expect(foldConstants(parseExpr('0\\cdot x')).k).toBe('bin');
  });

  it('記号微分で d/dx を正確な解析式に変換できる', () => {
    const emptyFns = new Map();
    const emptyVars = new Map();
    const d1 = symbolicDeriv(parseExpr('x^{3}+\\sin\\left(2x\\right)'), 'x', emptyFns, emptyVars);
    expect(d1).not.toBeNull();
    const folded = foldConstants(d1!);
    const c = new Compiler(emptyVars, emptyFns);
    const fn = c.compileScalar(folded, []).fn;
    // 3x^2 + 2cos(2x) at x = 1.2
    const x = 1.2;
    expect(fn(x, 0, [])).toBeCloseTo(3 * x * x + 2 * Math.cos(2 * x), 10);
  });

  it('ユーザー定義関数 h(x) の微分もインライン展開して記号微分できる', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: 'r1', latex: 'h\\left(x\\right)=\\frac{\\sin\\left(\\sqrt{x^{2}+1}\\right)}{1+\\sqrt{x^{2}+1}}', color: '#000' },
            { id: 'r2', latex: 'y=\\frac{\\differentialD}{\\differentialD x}h\\left(x\\right)', color: '#000' },
          ],
        },
      ],
      'main',
    );
    const plot = p.plots.find((pl) => pl.rowId === 'r2');
    expect(plot?.kind).toBe('explicit-y');
    if (plot?.kind === 'explicit-y') {
      const x = 1.5;
      const r = Math.sqrt(x * x + 1);
      const dr = x / r;
      const expected = ((Math.cos(r) * (1 + r) - Math.sin(r)) / ((1 + r) * (1 + r))) * dr;
      expect(plot.fn(x, NaN, [])).toBeCloseTo(expected, 10);
    }
  });

  it('共通部分式除去（CSE）で重複する部分式を 1 回にまとめる', () => {
    const node = optimizeAst(
      parseExpr('\\frac{\\sin\\left(\\sqrt{x^{2}+1}\\right)}{1+\\sqrt{x^{2}+1}}+\\frac{\\cos\\left(\\sqrt{x^{2}+1}\\right)}{2+\\sqrt{x^{2}+1}}'),
      new Map(),
      new Map(),
    );
    const { lets, roots } = extractCse([node], () => true);
    expect(lets.length).toBeGreaterThanOrEqual(1);
    // sqrt(x^2 + 1) が 1 回だけ計算されること
    const serialized = JSON.stringify(roots[0]);
    expect(serialized).not.toContain('"sqrt"');
  });
});
