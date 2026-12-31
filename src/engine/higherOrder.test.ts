import { describe, expect, it } from 'vitest';
import { buildProgram, type Row } from './program';

const rows = (...latex: string[]): Row[] => latex.map((l, i) => ({ id: String(i), latex: l, color: '#399ee6' }));
const build = (...latex: string[]) => buildProgram([{ name: 'main', rows: rows(...latex) }], 'main');
const val = (...latex: string[]) => {
  const p = build(...latex);
  const r = p.results.get(String(latex.length - 1))!;
  if (r.status !== 'value') throw new Error(`expected value, got ${JSON.stringify(r)}`);
  return r.values[0];
};

describe('高階関数（静的単相化）', () => {
  it('ユーザー定義関数を引数に取って呼び出せる', () => {
    expect(val('g(x)=x^{2}', '\\operatorname{twice}(f,x)=f(f(x))', '\\operatorname{twice}(g,3)')).toBe(81);
    expect(val('g(x)=x+1', '\\operatorname{apply}(f,x)=f(x)', '\\operatorname{apply}(g,41)')).toBe(42);
    // 定義行そのものはエラーにならず「高階関数」として表示される
    const p = build('\\operatorname{twice}(f,x)=f(f(x))');
    expect(p.results.get('0')).toMatchObject({ status: 'definition' });
    expect((p.results.get('0') as { message: string }).message).toContain('高階関数');
  });

  it('組み込み関数（\\sin や sin）を引数に渡せる', () => {
    expect(val('\\operatorname{twice}(f,x)=f(f(x))', '\\operatorname{twice}(\\sin,1)')).toBeCloseTo(Math.sin(Math.sin(1)), 10);
    expect(val('\\operatorname{twice}(f,x)=f(f(x))', '\\operatorname{twice}(sin,1)')).toBeCloseTo(Math.sin(Math.sin(1)), 10);
    expect(val('\\operatorname{comp}(f,g,x)=f(g(x))', '\\operatorname{comp}(\\cos,\\exp,0)')).toBeCloseTo(Math.cos(1), 10);
  });

  it('積分・総和・微分の中で関数引数を使える', () => {
    expect(val('\\operatorname{integ}(f,a,b)=\\int_{a}^{b}f(s)ds', '\\operatorname{integ}(\\sin,0,\\pi)')).toBeCloseTo(2, 5);
    expect(val('g(x)=x^{2}', '\\operatorname{sumf}(f,n)=\\sum_{k=1}^{n}f(k)', '\\operatorname{sumf}(g,5)')).toBe(55);
    expect(
      val('\\operatorname{diff}(f,x)=\\frac{f(x+h)-f(x-h)}{2h}\n\\operatorname{where}h=10^{-5}', '\\operatorname{diff}(\\sin,0)'),
    ).toBeCloseTo(1, 5);
  });

  it('添字つき再帰の高階関数（反復適用）が動作する', () => {
    const iter0 = '\\operatorname{iter}_{0}(f,x)=x';
    const iterN = '\\operatorname{iter}_{n}(f,x)=\\operatorname{iter}_{n-1}(f,f(x))';
    expect(val('g(x)=x^{2}', `${iter0}\n${iterN}`, '\\operatorname{iter}_{3}(g,2)')).toBe(256);
    expect(val(`${iter0}\n${iterN}`, '\\operatorname{iter}_{2}(\\cos,0)')).toBeCloseTo(Math.cos(Math.cos(0)), 10);
  });

  it('関数引数を別の高階関数へ転送でき、点の関数や変数別名も渡せる', () => {
    expect(
      val(
        'g(x)=2x+1',
        '\\operatorname{twice}(f,x)=f(f(x))',
        '\\operatorname{outer}(f,x)=\\operatorname{twice}(f,x)',
        '\\operatorname{outer}(g,2)',
      ),
    ).toBe(11);
    const pPt = build('p(s)=(\\cos s,\\sin s)', '\\operatorname{apply}(f,s)=f(s)', '\\operatorname{apply}(p,0)');
    expect(pPt.results.get('2')).toMatchObject({ status: 'plot', visual: 'point' });
    expect(pPt.plots[0]?.kind).toBe('point');
    if (pPt.plots[0]?.kind === 'point') {
      expect(pPt.plots[0].fns.map((f) => f(NaN, NaN, []))).toEqual([1, 0]);
    }
    expect(val('g(x)=x^{2}', 'h=g', '\\operatorname{twice}(f,x)=f(f(x))', '\\operatorname{twice}(h,2)')).toBe(16);
  });

  it('GPU シェーダー（色マッピング）やスタイル数式でも高階関数を使える', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: '0', latex: '\\operatorname{twice}(f,x)=f(f(x))', color: '#000' },
            { id: '1', latex: '(\\operatorname{twice}(\\sin,x),0,0)', color: '#000', interpret: 'color-rgb' },
          ],
        },
      ],
      'main',
    );
    expect(p.shader).not.toBeNull();
    expect(p.shader).toContain('return sin(sin(a0));');

    const ps = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: '0', latex: 'g(x)=x^{2}', color: '#000' },
            { id: '1', latex: '\\operatorname{twice}(f,x)=f(f(x))', color: '#000' },
            { id: '2', latex: 'y=x', color: '#399ee6', style: { widthExpr: '\\operatorname{twice}(g,2)' } },
          ],
        },
      ],
      'main',
    );
    expect(ps.styleErrors.size).toBe(0);
  });

  it('非関数を渡したときや無限展開はエラーで安全に止まる', () => {
    const pBad = build('\\operatorname{twice}(f,x)=f(f(x))', '\\operatorname{twice}(5,3)');
    expect(pBad.results.get('1')?.status).toBe('error');

    const pInf = build('A(f,x)=A(A,x)', 'A(\\sin,1)');
    expect(pInf.results.get('1')?.status).toBe('error');
  });

  it('\\mapsto 無名関数（単変数・多変数・直接適用・引数渡し）が動作する', () => {
    expect(val('(x\\mapsto x^{2})(4)')).toBe(16);
    expect(val('((x,y)\\mapsto x+2y)(3,5)')).toBe(13);
    expect(val('\\operatorname{twice}(f,x)=f(f(x))', '\\operatorname{twice}(u\\mapsto u+1,5)')).toBe(7);
    expect(val('h=x\\mapsto x^{2}+1', 'h(3)')).toBe(10);
    // 2D 回転変換（高階関数の典型例）
    expect(
      val(
        '\\operatorname{rot}(f,\\theta)=(x,y)\\mapsto f(x\\cos\\theta-y\\sin\\theta,x\\sin\\theta+y\\cos\\theta)',
        'g(x,y)=x',
        '\\operatorname{rot}(g,\\frac{\\pi}{2})(0,3)',
      ),
    ).toBeCloseTo(-3, 8);
  });

  it('多段括弧定義（カリー化）と関数返し・部分適用が動作する', () => {
    expect(val('\\operatorname{shift}(f,a)(x)=f(x-a)', 'g(x)=x^{2}', '\\operatorname{shift}(g,2)(5)')).toBe(9);
    expect(val('\\operatorname{shift}(f,a)(x)=f(x-a)', 'g(x)=x^{2}', 'h=\\operatorname{shift}(g,2)', 'h(5)')).toBe(9);
    expect(
      val(
        '\\operatorname{shift}(f,a)=x\\mapsto f(x-a)',
        '\\operatorname{twice}(f,x)=f(f(x))',
        'g(x)=x^{2}',
        '\\operatorname{twice}(\\operatorname{shift}(g,1),3)',
      ),
    ).toBe(9);
  });

  it('\\circ 合成と既存の暗黙の掛け算が共存する', () => {
    expect(val('f(x)=x+1', 'g(x)=2x', '(f\\circ g)(3)')).toBe(7);
    expect(val('f(x)=x+1', 'g(x)=2x', 'h=f\\circ g', 'h(3)')).toBe(7);
    expect(val('h=\\sin\\circ\\cos', 'h(0)')).toBeCloseTo(Math.sin(1), 10);
    // 関数値でないときの f(x)(y) は従来どおり暗黙の掛け算 f(x) * y
    expect(val('f(x)=x+1', 'f(2)(5)')).toBe(15);
  });

  it('for f = \\sin, \\cos, \\tan のような関数リスト展開が動作する', () => {
    const p = build('y=f(x)\\operatorname{for}f=\\sin,\\cos,\\tan');
    expect(p.results.get('0')?.status).toBe('plot');
    expect(p.plots.length).toBe(3);

    const pFn = build('g(x)=x', 'h(x)=x^{2}', 'y=f(x)\\operatorname{for}f=g,h');
    expect(pFn.results.get('2')?.status).toBe('plot');
    expect(pFn.plots.length).toBe(2);
  });
});
