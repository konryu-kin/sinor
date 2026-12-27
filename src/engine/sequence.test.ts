import { describe, expect, it } from 'vitest';
import { buildProgram, type Program, type Row, type Value } from './program';

const rows = (...latex: string[]): Row[] => latex.map((l, i) => ({ id: String(i), latex: l, color: '#ff0000' }));
const build = (...latex: string[]): Program => buildProgram([{ name: 'main', rows: rows(...latex) }], 'main');
const result = (...latex: string[]) => build(...latex).results.get(String(latex.length - 1))!;
function values(...latex: string[]): Value[] {
  const r = result(...latex);
  if (r.status !== 'value') throw new Error(JSON.stringify(r));
  return r.values;
}
const value = (...latex: string[]) => values(...latex)[0];

describe('数列', () => {
  it('一般項 a_n = n', () => {
    expect(value('a_{n}=n', 'a_{5}')).toBe(5);
  });

  it('項を並べた列 b_n = 1, 2, 3, …, 10（添字は 1 から）', () => {
    const b = 'b_{n}=1,2,3,\\ldots,10';
    expect(value(b, 'b_{1}')).toBe(1);
    expect(value(b, 'b_{10}')).toBe(10);
    expect(value(b, 'b_{11}')).toBeNaN();
    expect(value(b, 'b_{2.5}')).toBeNaN();
    expect(value(b, '\\left|b\\right|')).toBe(10);
    expect(result(b)).toEqual({ status: 'definition', message: '数列 b_{n}（10 項）' });
    // ... なし・減っていく列
    expect(value('b_{n}=1,4,9', 'b_{2}')).toBe(4);
    expect(value('b_{n}=10,8,\\ldots,0', 'b_{6}')).toBe(0);
    expect(value('b_{n}=5,\\ldots,7', 'b_{3}')).toBe(7);
  });

  it('列の名前だけを書くと、for と同じように項ごとに計算する', () => {
    const b = 'b_{n}=1,2,3';
    expect(values(b, 'b^{2}')).toEqual([1, 4, 9]);
    // y = b は項の数だけ横線を描く
    const p = build(b, 'y=b');
    expect(p.plots.length).toBe(3);
    // 2つの列は同じ番号の項どうし（短い方に合わせる）
    expect(values(b, 'c_{n}=10,20', 'b+c')).toEqual([11, 22]);
    // ∑ では添字で項を取り出す
    expect(value(b, '\\sum_{k=1}^{\\left|b\\right|}b_{k}')).toBe(6);
  });

  it('定義の中で列の名前だけを書くとエラー（添字で取り出すように案内する）', () => {
    const r = result('b_{n}=1,2,3', 'c=b^{2}');
    expect(r.status).toBe('error');
    expect(r.status === 'error' && r.message).toContain('b_n');
  });

  it('漸化式 c_1 = 1、c_n = c_{n-1} + 1（同じ式の中で改行して並べる。順番はどちらでもよい）', () => {
    expect(value('c_{1}=1\nc_{n}=c_{n-1}+1', 'c_{5}')).toBe(5);
    expect(value('c_{n}=c_{n-1}+1\nc_{1}=1', 'c_{5}')).toBe(5);
  });

  it('添字が複数ある列 d_{n,m}', () => {
    const d = 'd_{1,1}=1\nd_{n,m}=d_{\\max\\left(n-1,0\\right),\\max\\left(m-1,0\\right)}+n+m';
    expect(value(d, 'd_{2,2}')).toBe(5);
    expect(value(d, 'd_{3,3}')).toBe(11);
  });
});

describe('点の成分と点列', () => {
  it('連鎖等式 a = b = 1 と点のタプル分解 p = (p_1, p_2, p_3) = (1, 2, 3) が使える', () => {
    expect(value('a=b=5', 'a+b')).toBe(10);
    const p = 'p=\\left(p_{1},p_{2},p_{3}\\right)=\\left(4,5,6\\right)';
    expect(value(p, 'p_{1}')).toBe(4);
    expect(value(p, 'p_{3}')).toBe(6);
    expect(value(p, 'p_{1}+p_{2}+p_{3}')).toBe(15);
    expect(value(p, '\\left\\|p\\right\\|')).toBeCloseTo(Math.hypot(4, 5, 6));
    // 暗黙の点成分アクセスは廃止（定義していない添字はエラー）
    expect(result('q=\\left(4,5,6\\right)', 'q_{1}').status).toBe('error');
  });

  it('点列 P_n = (1, 2), (3, 4), (5, 6)', () => {
    const P = 'P_{n}=\\left(1,2\\right),\\left(3,4\\right),\\left(5,6\\right)';
    // 定義した点列は全部の点を描く
    const p = build(P);
    expect(p.results.get('0')).toMatchObject({ status: 'definition', message: '点列 P_{n}（3 項）', visual: 'point' });
    expect(p.plots.map((q) => q.kind)).toEqual(['point', 'point', 'point']);
    // 項は点。添字の数は定義と同じ（成分を取り出す添字は足せない）
    expect(result(P, 'P_{2}')).toMatchObject({ status: 'plot', message: '2 次元の点' });
    expect(result(P, 'P_{2,1}').status).toBe('error');
    expect(value(P, '\\left|P\\right|')).toBe(3);
  });

  it('関数列も同じ書き方: f_n(x) = x, x^2, x^3', () => {
    const f = 'f_{n}\\left(x\\right)=x,x^{2},x^{3}';
    expect(value(f, 'f_{2}\\left(3\\right)')).toBe(9);
    expect(value(f, 'f_{3}\\left(2\\right)')).toBe(8);
    // 一般項で書いた関数列
    expect(value('g_{n}\\left(x\\right)=x^{n}', 'g_{4}\\left(2\\right)')).toBe(16);
  });

  it('GPU でもタプル分解した成分を取り出せる', () => {
    const p = build('p=\\left(p_{1},p_{2},p_{3}\\right)=\\left(1,2,3\\right)', 'p_{1}\\sin\\left(x\\right)+p_{2}\\cos\\left(y\\right)+p_{3}');
    expect(p.shaderError).toBeNull();
  });
});
