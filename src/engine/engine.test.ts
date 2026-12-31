import { describe, expect, it } from 'vitest';
import { clock } from './compiler';
import { definedWords } from './parser';
import { judge, marchingSquares, render, stitch } from './renderer';
import { DEFAULT_GRAPH_STYLE, DEFAULT_STYLE, sanitizeGraphStyle, sanitizeStyle } from './style';
import { buildProgram, type Program, type Row, type SourceFile, type Value } from './program';

const rows = (...latex: string[]): Row[] => latex.map((l, i) => ({ id: String(i), latex: l, color: '#ff0000' }));
const build = (...latex: string[]): Program => buildProgram([{ name: 'main', rows: rows(...latex) }], 'main');
const last = (latex: string[]) => String(latex.length - 1);

// 最後の行を y = f(x) として x で評価する
function evalAt(x: number, ...latex: string[]): number {
  const p = build(...latex);
  const plot = p.plots.find((pl) => pl.rowId === last(latex));
  if (!plot || (plot.kind !== 'explicit-y' && plot.kind !== 'explicit-x')) {
    throw new Error(JSON.stringify([...p.results.values()]));
  }
  return plot.fn(x, NaN, []);
}

function values(...latex: string[]): Value[] {
  const r = build(...latex).results.get(last(latex))!;
  if (r.status !== 'value') throw new Error(JSON.stringify(r));
  return r.values;
}
const value = (...latex: string[]) => values(...latex)[0];
const status = (...latex: string[]) => build(...latex).results.get(last(latex))!.status;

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
    expect(evalAt(2, 'a=3', 'g\\left(s\\right)=as', 'g(x)')).toBe(6);
    expect(value('\\theta=2', '\\theta^{2}')).toBe(4);
    expect(value('a_{\\mathrm{max}}=7', 'a_{\\mathrm{max}}+1')).toBe(8);
  });

  it('複数文字の名前はローマン体。イタリックの文字の並びは積', () => {
    expect(value('\\operatorname{lerp}(a,b,s)=a+(b-a)s', '\\operatorname{lerp}(0,10,0.3)')).toBeCloseTo(3);
    expect(value('\\mathrm{sq}(v)=v^{2}', '\\mathrm{sq}(3)')).toBe(9);
    expect(value('\\operatorname{speed}=4', '\\operatorname{speed}+1')).toBe(5);
    expect(value('a=2', 'b=3', 'ab')).toBe(6);
    expect(status('\\operatorname{lerp}(a,b,s)=a+(b-a)s', 'lerp(0,10,0.3)')).toBe('error');
  });

  it('添字の解釈: 定義の右辺に同名の有効な変数があれば引数、それ以外はラベル', () => {
    // f_1 = 1（数字の添字は独立した変数）
    expect(value('f_{1}=1', 'f_{1}+2')).toBe(3);
    // f_{unction}(x, y) = x^2 + y^2（複数文字イタリックはラベル）
    expect(value('f_{unction}(x,y)=x^{2}+y^{2}', 'f_{unction}(3,4)')).toBe(25);
    // f_t(x) = 1 + x、f_t(x) = t + x（x, y, z, t は添字の引数として無効 → ラベル）
    expect(value('f_{t}(x)=1+x', 'f_{t}(4)')).toBe(5);
    expect(evalAt(3, 'f_{t}(x)=x+t', 'y=f_{t}(x)')).toBe(3);
    // f_a(a) = a + 1（() 内の引数と被る添字はラベル）
    expect(value('f_{a}(a)=a+1', 'f_{a}(5)')).toBe(6);
    // f_{n, m} = n + m（両方引数）
    expect(value('f_{n,m}=n+m', 'f_{2,5}')).toBe(7);
    // f_{unc, n} = n（ラベル＋引数）
    expect(value('f_{unc,n}=n', 'f_{unc,7}')).toBe(7);
    // \mathrm{function}_{base, n} = n（複数文字立体＋ラベル＋引数）
    expect(value('\\mathrm{function}_{base,n}=n', '\\mathrm{function}_{base,9}')).toBe(9);
    // 1文字 + ローマン体下付き + インデックス
    expect(value('v_{\\mathrm{max},n}=10n', 'v_{\\mathrm{max},3}')).toBe(30);
    // 下付き文字の違う名前は別の名前
    expect(value('v_{\\mathrm{a}}=1', 'v_{\\mathrm{b}}=2', 'v=3', 'v_{\\mathrm{a}}+v_{\\mathrm{b}}+v')).toBe(6);
    // 複数文字ローマン体 + インデックス / ラベル
    expect(value('\\operatorname{pos}_{n}=n^{2}', '\\operatorname{pos}_{4}')).toBe(16);
    expect(value('\\operatorname{pos}_{\\mathrm{max}}=7', '\\operatorname{pos}_{\\mathrm{max}}+1')).toBe(8);
    // イタリックの文字の並びは、1添字の数列の引数としては積（n と m の積）
    expect(value('a_{n}=n', 'n=2', 'm=3', 'a_{nm}')).toBe(6);
    // ローマン体の関数を含む式はインデックス
    expect(value('a_{n}=n', 'a_{\\operatorname{floor}\\left(2.5\\right)}')).toBe(2);
    // 点 p だけを定義しても p_2 は暗黙には定義されない（明示的にタプル分解した成分を使う）
    expect(status('p=(4,5,6)', 'p_{1}=10', 'p_{1}+p_{2}')).toBe('error');
    expect(value('p=(p_{1},p_{2},p_{3})=(4,5,6)', 'p_{1}+p_{2}')).toBe(9);
    // 同じ添字を別関数のラベルとして呼ぶときはラベルのまま（書く順番に関係なく）
    expect(value('z_{\\mathrm{lo}}(x)=x+1', 'h_{\\mathrm{lo}}(x)=2z_{\\mathrm{lo}}(x)', 'h_{\\mathrm{lo}}(3)')).toBe(8);
    expect(value('h_{\\mathrm{lo}}(x)=2z_{\\mathrm{lo}}(x)', 'z_{\\mathrm{lo}}(x)=x+1', 'h_{\\mathrm{lo}}(3)')).toBe(8);
    // 別関数の添字引数として渡すときは引数になる（書く順番に関係なく）
    expect(value('z_{n}(x)=x^{n}', 'h_{n}(x)=z_{n}(x)+1', 'h_{3}(2)')).toBe(9);
    expect(value('h_{n}(x)=z_{n}(x)+1', 'z_{n}(x)=x^{n}', 'h_{3}(2)')).toBe(9);
    // 予約語に添字を付けた名前（t_1, x_0 など）は定義できる
    clock.t = 3;
    expect(evalAt(0, 't_{1}=2t', 'x_{0}=5', 'y=t_{1}+x_{0}')).toBe(11);
    clock.t = 0;
  });

  it('x = g(y) の判定', () => {
    const plot = build('x=y^{2}').plots[0];
    expect(plot.kind).toBe('explicit-x');
    if (plot.kind === 'explicit-x') expect(plot.fn(NaN, 3, [])).toBe(9);
  });

  it('エラー', () => {
    expect(status('a=b', 'b=a')).toBe('error');
    expect(status('y=q')).toBe('error');
    expect(status('1<2')).toBe('unsupported');
  });
});

describe('条件分岐', () => {
  it('Desmos 形式の {条件: 値} は廃止されエラーになる', () => {
    expect(status('y=\\left\\{x<0:-x,x\\right\\}')).toBe('error');
    expect(status('y=x^{2}\\left\\{x>0\\right\\}')).toBe('error');
  });

  it('for 条件で定義域を制限できる（x^2 < 1 や 0 < x < 1 など）', () => {
    expect(evalAt(2, 'y=x^{2}\\operatorname{for}x>0')).toBe(4);
    expect(evalAt(-2, 'y=x^{2}\\operatorname{for}x>0')).toBeNaN();
    expect(evalAt(0.5, 'y=x\\operatorname{for}x^{2}<1')).toBe(0.5);
    expect(evalAt(2, 'y=x\\operatorname{for}x^{2}<1')).toBeNaN();
    expect(evalAt(0.5, 'y=x\\operatorname{for}0<x<1')).toBe(0.5);
    expect(evalAt(2, 'y=x\\operatorname{for}0<x<1')).toBeNaN();
  });

  it('連鎖した比較と ≠', () => {
    expect(evalAt(0.5, 'y=\\begin{cases}1&0<x<1\\\\0&\\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(evalAt(2, 'y=\\begin{cases}1&0<x<1\\\\0&\\operatorname{otherwise}\\end{cases}')).toBe(0);
    expect(evalAt(1, 'y=\\begin{cases}1&x\\ne1\\\\0&\\operatorname{otherwise}\\end{cases}')).toBe(0);
  });

  it('選ばれなかった枝は評価しない（再帰が止まる）', () => {
    expect(value('f(n)=\\begin{cases}1&n\\le1\\\\nf(n-1)&\\operatorname{otherwise}\\end{cases}', 'f(5)')).toBe(120);
  });

  it('無限再帰はエラーになる', () => {
    expect(status('f(n)=f(n+1)', 'f(1)')).toBe('error');
  });

  it('cases 記法で場合分けできる', () => {
    const p = build('y=\\begin{cases}x&\\operatorname{floor}(x)=1\\\\x-2&(\\operatorname{floor}(x)=3)\\\\0&\\placeholder{}\\end{cases}');
    const plot = p.plots[0];
    expect(plot.kind).toBe('explicit-y');
    if (plot.kind === 'explicit-y') {
      expect(plot.fn(1.5, NaN, [])).toBe(1.5);
      expect(plot.fn(3.5, NaN, [])).toBe(1.5);
      expect(plot.fn(0.5, NaN, [])).toBe(0);
    }
    // otherwise と if も使える。括弧なし関数（\operatorname{floor} x）が \end の直前にあっても読める
    expect(value('f(x)=\\begin{cases}-x&\\text{if }x<0\\\\x&\\operatorname{otherwise}\\end{cases}', 'f(-4)')).toBe(4);
    expect(value('f(x)=\\begin{cases}-x&\\text{if }x<0\\\\x&\\operatorname{otherwise}\\end{cases}', 'f(3)')).toBe(3);
    expect(evalAt(2.5, 'y=\\begin{cases}x&\\operatorname{floor}x=1\\\\x-1&\\operatorname{floor}x=2\\end{cases}')).toBe(1.5);
  });
});

describe('数列・関数列', () => {
  it('漸化式と初期値（同じ式の中で改行して並べる。メモ化で速い）', () => {
    const fib = 'a_{0}=0\na_{1}=1\na_{n}=a_{n-1}+a_{n-2}';
    expect(value(fib, 'a_{10}')).toBe(55);
    expect(value(fib, 'a_{80}')).toBe(23416728348467685);
  });

  it('初期値だけの数列は添字つき変数のように使える', () => {
    expect(evalAt(2, 'a_{1}=10', 'y=a_{1}x')).toBe(20);
  });

  it('関数列', () => {
    expect(evalAt(2, 'f_{n}(x)=x^{n}', 'y=f_{3}(x)')).toBe(8);
  });

  it('複数の添字とラベル', () => {
    expect(value('a_{n,m}=10n+m', 'a_{2,3}')).toBe(23);
    expect(value('f_{\\mathrm{p},n,m}(s)=s+n-m', 'f_{\\mathrm{p},5,2}(1)')).toBe(4);
  });

  it('仕様の例: 片方だけ増やす再帰と where', () => {
    const def =
      'f_{\\mathrm{p},n,m}(x,y)=\\begin{cases}x^{n}+y^{n}+S&n=m\\\\f_{\\mathrm{p},n+1,m}(x,y)&\\operatorname{otherwise}\\end{cases}\\text{ where }S=nm';
    // n=1, m=3 → n=3 まで進んで x^3 + y^3 + 9
    const p = build(def, 'f_{\\mathrm{p},1,3}(x,2)');
    const plot = p.plots[0];
    expect(plot.kind).toBe('explicit-y');
    if (plot.kind === 'explicit-y') expect(plot.fn(1, NaN, [])).toBe(1 + 8 + 9);
  });
});

describe('where と for', () => {
  it('where は下の段が上の段を補足する向きで書ける（同段・逆向き・独立行はエラー）', () => {
    expect(value('S+T\\text{ where }S=2,T=3')).toBe(5);
    expect(build('S+T\nwhere S=2,T=3').results.get('0')).toMatchObject({ status: 'value', values: [5] });
    // 下の段（S）が上の段（T）を補足する
    expect(build('S+T\nwhere T=S+1\nwhere S=2').results.get('0')).toMatchObject({ status: 'value', values: [5] });
    // 同じ行のカンマ区切り同士の参照はエラー
    expect(build('S+T\nwhere S=2,T=S+1').results.get('0')!.status).toBe('error');
    // 上の段を下の段が参照する逆向きはエラー
    expect(build('S+T\nwhere S=2\nwhere T=S+1').results.get('0')!.status).toBe('error');
    // トップダウンの多段 where（下の where の a を上の where の z が参照する）
    const p = build('x+z\nwhere z=x^{a+2},w=x\nwhere a=2');
    const plot = p.plots[0];
    expect(plot.kind).toBe('explicit-y');
    if (plot.kind === 'explicit-y') expect(plot.fn(2, NaN, [])).toBe(2 + 16);
    // 循環定義と独立行はエラー
    expect(build('a\nwhere a=b\nwhere b=a').results.get('0')!.status).toBe('error');
    expect(build('S+T', 'where S=2').results.get('1')!.status).toBe('error');
  });

  it('where と for を混ぜても下の段が上の段を補足する', () => {
    // 下の for k が上の where a を補足する
    expect(values('a\n\\operatorname{where}a=k+1\n\\operatorname{for}k=1,2,3')).toEqual([2, 3, 4]);
    // 下の媒介変数 for a が上の where r を補足する
    const p = build('(r\\cos a,r\\sin a)\n\\operatorname{where}r=2+\\cos a\n\\operatorname{for}0\\le a\\le2\\pi');
    const pl = p.plots[0];
    expect(pl.kind).toBe('parametric');
    if (pl.kind === 'parametric') expect(pl.fns[0](NaN, NaN, [0])).toBeCloseTo(3);
  });

  it('for で複数描く（順序つきの列と数列参照）', () => {
    const p = build('y=x+k\\text{ for }k=1,\\ldots,5');
    expect(p.plots.length).toBe(5);
    expect(values('k^{2}\\text{ for }k=1,3,\\ldots,7')).toEqual([1, 9, 25, 49]);
    expect(values('k for k=0.5,1,2')).toEqual([0.5, 1, 2]);
    // 定義済みの有限数列をそのまま渡せる
    expect(values('b_{n}=2,4,8', 'k+1\\operatorname{for}k=b')).toEqual([3, 5, 9]);
  });
});

describe('点と媒介変数表示', () => {
  it('点', () => {
    const plot = build('(1,2)').plots[0];
    expect(plot.kind).toBe('point');
  });

  it('媒介変数表示は for 0 ≤ t ≤ … と書いたときだけ', () => {
    const plot = build('(\\cos t,\\sin t)\\text{ for }0\\le t\\le\\pi').plots[0];
    expect(plot.kind).toBe('parametric');
    if (plot.kind === 'parametric') {
      expect(plot.tMax).toBeCloseTo(Math.PI);
      expect(plot.fns[0](NaN, NaN, [Math.PI])).toBeCloseTo(-1);
    }
    // 変数名は t でなくてもよく、向きが逆でもよい
    const p2 = build('(s,s^{2}) for 1\\ge s\\ge-1').plots[0];
    expect(p2.kind === 'parametric' && [p2.tMin, p2.tMax]).toEqual([-1, 1]);
    // for がなければ、組の中の t は時間（動く点）
    const p3 = build('(\\cos t,\\sin t)');
    expect(p3.plots[0].kind).toBe('point');
    expect(p3.animated).toBe(true);
    // 数の式には使えない
    expect(status('y=x+s for 0\\le s\\le1')).toBe('unsupported');
  });

  it('媒介変数の範囲に t や where・for の変数を使える', () => {
    const p = build('(\\cos a,\\sin a)\n\\operatorname{for}0\\le a\\le t');
    expect(p.animated).toBe(true);
    const plot = p.plots[0];
    expect(plot.kind).toBe('parametric');
    if (plot.kind === 'parametric') {
      expect(plot.tMinFn).toBeDefined();
      expect(plot.tMaxFn).toBeDefined();
      clock.t = 0;
      expect(plot.tMaxFn!(NaN, NaN, [])).toBe(0);
      clock.t = Math.PI;
      expect(plot.tMaxFn!(NaN, NaN, [])).toBeCloseTo(Math.PI);
      clock.t = 0;
    }

    // where の定義を for の範囲に使える
    const p2 = build('(\\cos a,\\sin a)\n\\operatorname{for}0\\le a\\le m\n\\operatorname{where}m=2\\pi');
    const pl2 = p2.plots[0];
    expect(pl2.kind === 'parametric' && pl2.tMax).toBeCloseTo(2 * Math.PI);

    // 他の for リストの変数を媒介変数の範囲に使える
    const p3 = build('(\\cos a,\\sin a)\n\\operatorname{for}0\\le a\\le k\n\\operatorname{for}k=1,2,3');
    expect(p3.plots.length).toBe(3);
    expect(p3.plots.map((pl) => (pl.kind === 'parametric' ? pl.tMax : null))).toEqual([1, 2, 3]);
  });

  it('複数の for リストは下の段が上の段を補足する向きで展開される', () => {
    const p = build('\\left|\\left(x,y\\right)-\\left(i,j\\right)\\right|<1\n\\operatorname{for}i=1,\\ldots,j\n\\operatorname{for}j=1,\\ldots,10');
    expect(p.plots.length).toBe(55);
    expect(p.plots.every((pl) => pl.kind === 'implicit')).toBe(true);

    // 同じ行のカンマ区切り同士の参照はエラー
    expect(status('i+j\n\\operatorname{for}i=1,\\ldots,10,j=1,\\ldots,i')).toBe('error');
    // 上の段を下の段が参照する逆向きはエラー
    expect(status('i+j\n\\operatorname{for}j=1,\\ldots,10\n\\operatorname{for}i=1,\\ldots,j')).toBe('error');
    // 循環している for もエラー
    expect(status('x+i+j\n\\operatorname{for}i=1,\\ldots,j\n\\operatorname{for}j=1,\\ldots,i')).toBe('error');
  });

  it('3次元の点', () => {
    const p = build('(1,2,3)');
    expect(p.plots[0].kind).toBe('point');
  });
});

describe('点の計算', () => {
  const pointAt = (...latex: string[]) => {
    const p = build(...latex);
    const plot = p.plots.find((pl) => pl.rowId === last(latex));
    if (!plot || plot.kind !== 'point') throw new Error(JSON.stringify([...p.results.values()]));
    return plot.fns.map((f) => f(NaN, NaN, []));
  };

  it('点の変数・和・差・定数倍', () => {
    expect(values('P=(1,2)')).toEqual([[1, 2]]);
    expect(pointAt('P=(1,2)', 'Q=(3,5)', 'P+Q')).toEqual([4, 7]);
    expect(pointAt('P=(1,2)', 'Q=(3,5)', 'Q-P')).toEqual([2, 3]);
    expect(pointAt('P=(1,2)', '3P')).toEqual([3, 6]);
    expect(pointAt('P=(1,2)', 'Q=(3,5)', '\\frac{P+Q}{2}')).toEqual([2, 3.5]);
  });

  it('内積・長さ・成分（明示的なタプル分解）', () => {
    expect(value('P=(1,2)', 'Q=(3,4)', 'P\\cdot Q')).toBe(11);
    expect(value('P=(3,4)', '\\left|P\\right|')).toBe(5);
    expect(value('P=(3,4)', '\\left\\|P\\right\\|')).toBe(5);
    expect(value('P=(1,2)', 'Q=(4,6)', '\\left|P-Q\\right|')).toBe(5);
    // 連鎖等式とタプル分解（トップレベル・where・関数引数）
    expect(value('a=b=7', 'a+b')).toBe(14);
    expect(value('P=(P_{x},P_{y},P_{z})=(3,4,5)', 'P_{x}+P_{y}+P_{z}')).toBe(12);
    expect(value('P=(3,4)', '(u,v)=P', 'u+v')).toBe(7);
    expect(value('p_{1}+p_{2}\\operatorname{where}p=(p_{1},p_{2})=(3,4)')).toBe(7);
    expect(value('p_{x}+p_{y}\\operatorname{where}(p_{x},p_{y})=(3,4)')).toBe(7);
    expect(value('L((P_{x},P_{y}))=\\sqrt{P_{x}^{2}+P_{y}^{2}}', 'L((6,8))')).toBe(10);
    // 暗黙の成分アクセス（未定義の P_1 / P_x）はエラーになる
    expect(status('P=(3,4)', 'P_{1}')).toBe('error');
    expect(status('P=(3,4)', 'P_{x}')).toBe('error');
  });

  it('点を受け取り・返す関数', () => {
    expect(pointAt('m(A,B)=\\frac{A+B}{2}', 'm((0,0),(2,4))')).toEqual([1, 2]);
    expect(pointAt('r(s)=(\\cos s,\\sin s)', '2r(0)')).toEqual([2, 0]);
    expect(value('L((p_{1},p_{2}))=\\sqrt{p_{1}^{2}+p_{2}^{2}}', 'L((6,8))')).toBe(10);
  });

  it('点を使った陰関数と for', () => {
    const p = build('C=(1,0)', '\\left|(x,y)-C\\right|=2');
    expect(p.plots.find((pl) => pl.rowId === '1')?.kind).toBe('implicit');
    expect(build('k(1,1) for k=1,2,3').plots.length).toBe(3);
  });

  it('再帰で点を返す', () => {
    expect(pointAt('f(n)=\\begin{cases}(0,0)&n=0\\\\f(n-1)+(1,2)&\\operatorname{otherwise}\\end{cases}', 'f(3)')).toEqual([3, 6]);
  });

  it('形の誤り', () => {
    expect(status('(1,2)+3')).toBe('error');
    expect(status('\\frac{3}{(1,2)}')).toBe('error');
    expect(status('P=(1,2,3)', 'P.x')).toBe('error');
  });
});

describe('数学記号', () => {
  it('∑ と ∏', () => {
    expect(value('\\sum_{n=1}^{10}n')).toBe(55);
    expect(value('\\sum_{n=1}^{3}n^{2}+1')).toBe(15); // (1+4+9) + 1
    expect(value('\\prod_{k=1}^{5}k')).toBe(120);
    expect(value('\\sum\\limits_{i=0}^{4}2^{i}')).toBe(31);
    // 本体に x を含む（フーリエ級数）
    expect(evalAt(1, 'y=\\sum_{k=1}^{3}\\frac{\\sin(kx)}{k}')).toBeCloseTo(Math.sin(1) + Math.sin(2) / 2 + Math.sin(3) / 3);
    // 終わりが変数・点の和
    expect(value('N=4', '\\sum_{n=1}^{N}n')).toBe(10);
    const pt = build('\\sum_{k=1}^{3}(k,1)').plots[0];
    expect(pt.kind === 'point' && pt.fns.map((f) => f(NaN, NaN, []))).toEqual([6, 3]);
  });

  it('∫（数値積分）', () => {
    expect(value('\\int_{0}^{1}x^{2}dx')).toBeCloseTo(1 / 3, 10);
    expect(value('\\int_{0}^{\\pi}\\sin t\\,\\mathrm{d}t')).toBeCloseTo(2, 8);
    expect(evalAt(2, 'y=\\int_{0}^{x}s\\,ds')).toBeCloseTo(2, 8);
    expect(value('\\int_{0}^{1}x+1dx')).toBeCloseTo(1.5, 10);
  });

  it('微分 d/dx と高階微分 d^n/dx^n', () => {
    expect(evalAt(0, 'y=\\frac{d}{dx}\\sin x')).toBeCloseTo(1, 6);
    expect(evalAt(1, 'y=\\frac{d}{dx}x^{3}')).toBeCloseTo(3, 6);
    expect(evalAt(1, 'y=\\frac{d^{2}}{dx^{2}}x^{3}')).toBeCloseTo(6, 3);
    expect(evalAt(1, 'g=x^{2}', 'y=\\frac{d}{dx}g')).toBeCloseTo(2, 6);
    // 定数の 0 階・5 階以上（記号微分で高精度）
    expect(evalAt(2, 'y=\\frac{d^{0}}{dx^{0}}x^{3}')).toBeCloseTo(8, 8);
    expect(evalAt(0, 'y=\\frac{d^{5}}{dx^{5}}\\sin x')).toBeCloseTo(1, 8);
    expect(evalAt(0, 'y=\\frac{d^{6}}{dx^{6}}\\sin x')).toBeCloseTo(0, 8);
    expect(evalAt(0, 'y=\\frac{d^{10}}{dx^{10}}\\sin x')).toBeCloseTo(0, 8);
    expect(evalAt(2, 'y=\\frac{d^{5}}{dx^{5}}x^{5}')).toBeCloseTo(120, 8);
    // 変数 n（可変階数・sum・for）
    expect(evalAt(0, 'n=5', 'y=\\frac{d^{n}}{dx^{n}}\\sin x')).toBeCloseTo(1, 8);
    expect(evalAt(0, 'n=4', 'y=\\frac{d^{n}}{dx^{n}}\\cos x')).toBeCloseTo(1, 8);
    expect(evalAt(2, 'n=3', 'y=\\frac{d^{n}}{dx^{n}}x^{4}')).toBeCloseTo(48, 8);
    expect(evalAt(1, 'y=\\sum_{n=0}^{4}\\frac{x^{n}}{n!}\\frac{d^{n}}{dx^{n}}x^{2}')).toBeCloseTo(1 + 2 + 1, 6);
    // 分子と分母の階数が合わないものは微分にならない
    expect(status('y=\\frac{d^{2}}{dx}\\sin x')).toBe('error');
  });

  it("ダッシュ ' は微分ではなく変数名・関数名に使える", () => {
    expect(value("x'=3", "x''=5", "x'+x''")).toBe(8);
    expect(value('x^{\\prime}=4', "x'^{2}")).toBe(16);
    expect(value("x'_1=2", "x'_2=7", "x'_1+x'_2")).toBe(9);
    expect(value("x_1'=6", "x'_1")).toBe(6);
    expect(evalAt(3, "f'(x)=2x+1", "y=f'(x)")).toBe(7);
    expect(value("x'^{2}\\operatorname{where}x'=4")).toBe(16);
    // f'(x) が f の微分にならない（f' 未定義）
    expect(status('f(x)=x^{2}', "y=f'(x)")).toBe('error');
  });

  it('その他の記号', () => {
    expect(value('\\binom{5}{2}')).toBe(10);
    expect(value('\\left\\lfloor 2.7\\right\\rfloor+\\lceil 2.1\\rceil')).toBe(5);
    expect(value('7\\bmod 3')).toBe(1);
    expect(value('\\gcd(12,18)')).toBe(6);
    expect(value('lcm(4,6)')).toBe(12);
    expect(value('\\operatorname{arcsinh}(0)')).toBe(0);
    expect(value('sgn(-3)')).toBe(-1);
  });

  it('GPU 用のコードにもなる', () => {
    const p = build('\\sum_{k=1}^{3}\\frac{\\sin(kx)\\sin(ky)}{k}', '\\frac{d}{dx}\\sin(xy)');
    expect(p.shaderError).toBeNull();
    expect(p.shader).toContain('for (float');
  });
});

describe('許容誤差', () => {
  const withTol = (tolerance: number, ...latex: string[]) => {
    const p = buildProgram([{ name: 'main', rows: rows(...latex) }], 'main', { tolerance });
    return p.results.get(last(latex));
  };

  it('条件分岐の比較', () => {
    // 0.1 + 0.2 は浮動小数点数では 0.3 にならない
    expect(withTol(0, '\\begin{cases}1&0.1+0.2=0.3\\\\0&\\operatorname{otherwise}\\end{cases}')).toMatchObject({ status: 'value', values: [0] });
    expect(withTol(1e-12, '\\begin{cases}1&0.1+0.2=0.3\\\\0&\\operatorname{otherwise}\\end{cases}')).toMatchObject({ status: 'value', values: [1] });
    expect(withTol(0.5, '\\begin{cases}1&1<0.8\\\\0&\\operatorname{otherwise}\\end{cases}')).toMatchObject({ status: 'value', values: [1] });
    expect(withTol(0.1, '\\begin{cases}1&1<0.8\\\\0&\\operatorname{otherwise}\\end{cases}')).toMatchObject({ status: 'value', values: [0] });
  });

  it('陰関数・不等式の判定', () => {
    const cell = (lo: number, hi: number) => ({ lo, hi, def: 2 as const, cont: true });
    // 許容誤差 0: これまでと同じ
    expect(judge(cell(-1e-9, -1e-10), '>', 0)).toBe('no');
    expect(judge(cell(-0.5, 0), '>', 0)).toBe('no');
    expect(judge(cell(-0.5, 0), '>=', 0)).toBe('maybe');
    expect(judge(cell(1e-9, 2e-9), '=', 0)).toBe('no');
    // 許容誤差 1e-8: わずかに外れていても「成り立つ」
    expect(judge(cell(-1e-9, -1e-10), '>', 1e-8)).toBe('yes');
    expect(judge(cell(1e-9, 2e-9), '=', 1e-8)).toBe('yes');
    expect(judge(cell(-1, 1), '=', 1e-8)).toBe('maybe');
    expect(judge(cell(0.1, 0.2), '=', 1e-8)).toBe('no');
  });

  it('GPU のコードにも反映される', () => {
    const p = buildProgram([{ name: 'main', rows: rows('\\begin{cases}1&x=y\\\\0&\\operatorname{otherwise}\\end{cases}') }], 'main', { tolerance: 0.01 });
    expect(p.shader).toContain('abs(x - y) <= 0.01');
  });
});

describe('マーチングスクエア（細い線）', () => {
  const record = () => {
    const segs: number[][] = [];
    let start: number[] = [];
    return {
      segs,
      path: {
        moveTo: (x: number, y: number) => (start = [x, y]),
        lineTo: (x: number, y: number) => segs.push([...start, x, y]),
      },
    };
  };

  it('符号が変わる辺の上で、0 になる位置を補間する', () => {
    const r = record();
    // 左の2隅が負、右の2隅が正 → 縦線。左上 -1、右上 3 → 上の辺の 1/4 の位置
    expect(marchingSquares(r.path, 0, 0, 4, -1, 3, 3, -1, 1)).toBe(true);
    expect(r.segs).toEqual([[1, 0, 1, 4]]);
  });

  it('符号が変わらなければ何もしない', () => {
    const r = record();
    expect(marchingSquares(r.path, 0, 0, 1, 1, 2, 3, 4, 2)).toBe(false);
    expect(marchingSquares(r.path, 0, 0, 1, NaN, 2, 3, 4, 2)).toBe(false);
    expect(r.segs).toEqual([]);
  });

  it('鞍点は中央の値で向きを決める', () => {
    const a = record();
    marchingSquares(a.path, 0, 0, 2, 1, -1, 1, -1, 1);
    expect(a.segs.length).toBe(2);
    const b = record();
    marchingSquares(b.path, 0, 0, 2, 1, -1, 1, -1, -1);
    expect(b.segs).not.toEqual(a.segs);
  });
});

describe('スタイル', () => {
  it('線分をつないで折れ線にする（破線の模様が途切れないように）', () => {
    // (0,0)-(1,0)、(2,0)-(1,0)（向きが逆）、(2,0)-(3,1) と、離れた (5,5)-(6,6)
    const lines = stitch([0, 0, 1, 0, 2, 0, 1, 0, 2, 0, 3, 1, 5, 5, 6, 6]);
    expect(lines.length).toBe(2);
    expect(lines[0]).toEqual([0, 0, 1, 0, 2, 0, 3, 1]);
    expect(lines[1]).toEqual([5, 5, 6, 6]);
  });

  it('保存データのスタイルは正しい値だけ残す', () => {
    expect(sanitizeStyle({ width: 4, dash: 'dashed', opacity: 2, pointShape: 'star' })).toEqual({ width: 4, dash: 'dashed', opacity: 1 });
    expect(sanitizeStyle({})).toBeUndefined();
    expect(sanitizeGraphStyle({ grid: false, background: 'dark' })).toEqual({ ...DEFAULT_GRAPH_STYLE, grid: false, background: 'dark' });
  });

  it('行のスタイルが描画に渡る', () => {
    const p = buildProgram([{ name: 'main', rows: [{ id: 'a', latex: 'y=x', color: '#123456', style: { width: 6, dash: 'dotted' } }] }], 'main');
    expect(p.plots[0].style).toEqual({ ...DEFAULT_STYLE, width: 6, dash: 'dotted' });
  });
});

describe('陰関数の描画（画面なしで数える）', () => {
  // Path2D と Canvas の代わりに、描いた四角（点・塗り）と線分の数だけ数える
  const draw = (latex: string[], scale = 40, width = 400) => {
    const counts = { rect: 0, line: 0, area: 0 };
    (globalThis as { Path2D?: unknown }).Path2D = class {
      rect(x: number, y: number, w: number, h: number) {
        counts.rect++;
        // 画面の外にはみ出した分（四分木のマスは画面より大きい）は数えない
        counts.area += Math.max(0, Math.min(x + w, width) - x) * Math.max(0, Math.min(y + h, 300) - y);
      }
      moveTo() {}
      lineTo() {
        counts.line++;
      }
    };
    const noop = () => {};
    const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 0 }) : noop), set: () => true });
    const p = build(...latex);
    const t0 = performance.now();
    render(ctx as never, width, 300, { cx: 0, cy: 0, scale }, p, { step: 1, dark: false, mode: 'cpu', dpr: 1, t: 0 });
    return { ...counts, ms: performance.now() - t0 };
  };

  it('接するだけの解（cos x ≥ 1）は点で描き、cos x > 1 は何も描かない', () => {
    // x = 0 がマスの境目に来る幅（値がちょうど 0 になる隅を線でつなぐ）と、マスの中央に来る幅（点で描く）
    for (const width of [400, 401]) {
      const r = draw(['\\cos x\\ge1'], 40, width);
      expect(r.rect + r.line).toBeGreaterThan(100); // x = 0 の縦線（高さ 300px）
      const none = draw(['\\cos x>1'], 40, width);
      expect(none.rect + none.line).toBe(0);
    }
    expect(draw(['\\cos x\\ge1'], 40, 401).rect).toBeGreaterThan(100);
  });

  it('段差（floor・mod）をまたぐマスも、不等式なら中央の値で塗る（段差に沿って隙間ができない）', () => {
    // 縦じまの不等式。x の整数の境目がマスの途中に来る縮尺にする
    const scale = 40.5;
    const r = draw(['\\operatorname{mod}(\\operatorname{floor}(x),2)\\ge1'], scale);
    // 画素の中央で条件を満たす列の数 × 高さ
    let expected = 0;
    for (let px = 0; px < 400; px++) {
      const x = (px + 0.5 - 200) / scale;
      if (((Math.floor(x) % 2) + 2) % 2 >= 1) expected += 300;
    }
    expect(Math.abs(r.area - expected)).toBeLessThan(300);
    // 等式は、段差で値が 0 を飛び越えるところに線を引かない
    expect(draw(['\\operatorname{floor}(x)=0.5']).line).toBe(0);
  });

  it('普通の曲線はマーチングスクエアの線で描く', () => {
    const r = draw(['x^{2}+y^{2}=9']);
    expect(r.line).toBeGreaterThan(300);
    expect(r.rect).toBeLessThan(50);
  });

  it('見積もりが広い |h| = 0 の式でも、点は曲線のまわりだけ（画面全体を埋めない）', () => {
    const f = 'f\\left(x,y\\right)=\\sin\\left(x+\\sin y\\right)+\\cos\\left(y+\\sin x\\right)';
    const g = '0=\\left|\\sum_{n=-3}^3\\frac{1}{2^{\\max\\left(0,n\\right)}}f\\left(2^{n}x,2^{n}y\\right)-0.1\\right|';
    const r = draw([f, g], 8);
    expect(r.rect).toBeGreaterThan(0);
    expect(r.rect).toBeLessThan(400 * 300 * 0.3);
  });

  it('急に何桁も変わる式（マンデルブロ集合）でも、外側に点をばらまかない', () => {
    const z =
      'z_{n}\\left(c\\right)=\\begin{cases}\\left(0,0\\right)&n=0\\\\\\left(u^{2}-v^{2},2u\\cdot v\\right)+c&\\operatorname{otherwise}\\end{cases}\\operatorname{where}\\left(u,v\\right)=z_{n-1}\\left(c\\right)';
    const cells: number[][] = [];
    (globalThis as { Path2D?: unknown }).Path2D = class {
      rect(x: number, y: number, w: number, h: number) {
        cells.push([x, y, w, h]);
      }
      moveTo() {}
      lineTo() {}
    };
    const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 0 }) : () => {}), set: () => true });
    // x ∈ [-2.5, 1]、y ∈ [-1.25, 1.25] を 70×50 画素で
    const view = { cx: -0.75, cy: 0, scale: 20 };
    render(ctx as never, 70, 50, view, build(z, '\\left|z_{10}\\left(\\left(x,y\\right)\\right)\\right|\\le2'), {
      step: 1,
      dark: false,
      mode: 'cpu',
      dpr: 1,
      t: 0,
    });
    const painted = (x: number, y: number) => {
      const px = 35 + (x - view.cx) * view.scale;
      const py = 25 - y * view.scale;
      return cells.some(([a, b, w, h]) => px >= a && px < a + w && py >= b && py < b + h);
    };
    expect(painted(0, 0)).toBe(true);
    expect(painted(-1, 0)).toBe(true);
    expect(painted(-2.2, 0)).toBe(false);
    expect(painted(0, 1.1)).toBe(false);
    expect(painted(0.5, 0)).toBe(false);
  });
});

describe('大きな画像の陰関数・不等式', () => {
  it('画像が大きくても、上から途中までで止まらず最後まで描く', () => {
    const cells: number[][] = [];
    (globalThis as { Path2D?: unknown }).Path2D = class {
      rect(x: number, y: number, w: number, h: number) {
        cells.push([x, y, w, h]);
      }
      moveTo() {}
      lineTo() {}
    };
    const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 0 }) : () => {}), set: () => true });
    // 境界の多い市松模様を、4000×3000 の大きな画像で（以前は評価回数の上限で下の方が描かれなかった）
    const [W, H] = [4000, 3000];
    const stats = render(ctx as never, W, H, { cx: 0, cy: 0, scale: 400 }, build('\\sin\\left(30x\\right)\\sin\\left(30y\\right)>0'), {
      step: 1,
      dark: false,
      mode: 'cpu',
      dpr: 1,
      t: 0,
    });
    expect(stats.warnings.size).toBe(0);
    // いちばん下の帯にも塗りがある
    expect(cells.some(([, y, , h]) => y + h > H - 20)).toBe(true);
  });
});

describe('漸化式をループで計算する', () => {
  const Z =
    'z_{n}\\left(c\\right)=\\begin{cases}\\left(0,0\\right)&n=0\\\\\\left(u^{2}-v^{2},2u\\cdot v\\right)+c&\\operatorname{otherwise}\\end{cases}\\operatorname{where}\\left(u,v\\right)=z_{n-1}\\left(c\\right)';

  it('1つ前の項だけで決まる形を見分ける（2つ前を使う形はループにしない）', () => {
    // ループにできる形だけが GPU で計算できる（再帰は GPU では計算できない）
    const gpu = (...latex: string[]) => build(...latex).shaderError === null;
    expect(gpu('a_{0}=1\na_{n}=2a_{n-1}', '\\sin\\left(a_{3}x\\right)+y')).toBe(true);
    expect(gpu('f_{0}=0\nf_{1}=1\nf_{n}=f_{n-1}+f_{n-2}', '\\sin\\left(f_{5}x\\right)+y')).toBe(false);
    expect(gpu('a_{n}=\\begin{cases}1&n=0\\\\a_{n-2}&\\operatorname{otherwise}\\end{cases}', '\\sin\\left(a_{4}x\\right)+y')).toBe(false);
  });

  it('再帰と同じ値になる。初期値の式は、添字を初期値の添字にして計算する', () => {
    expect(value('a_{0}=1\na_{n}=2a_{n-1}', 'a_{10}')).toBe(1024);
    expect(value('a_{n}=\\begin{cases}n+4&n=1\\\\a_{n-1}+n&\\operatorname{otherwise}\\end{cases}', 'a_{3}')).toBe(5 + 2 + 3);
    // z_3(c) を直接計算した値と比べる
    const c = [0.3, -0.4];
    let zx = 0;
    let zy = 0;
    for (let i = 0; i < 3; i++) [zx, zy] = [zx * zx - zy * zy + c[0], 2 * zx * zy + c[1]];
    expect(value(Z, '\\left(r_{x},r_{y}\\right)=z_{3}\\left(\\left(0.3,-0.4\\right)\\right)', 'r_{x}')).toBeCloseTo(zx, 12);
    expect(value(Z, '\\left(r_{x},r_{y}\\right)=z_{3}\\left(\\left(0.3,-0.4\\right)\\right)', 'r_{y}')).toBeCloseTo(zy, 12);
  });

  it('再帰の深さの上限より大きい添字も計算できる', () => {
    expect(value('a_{0}=0\na_{n}=a_{n-1}+1', 'a_{5000}')).toBe(5000);
  });

  it('GPU（シェーダー）でもループで計算する', () => {
    const p = build(Z, '\\begin{cases}1&\\left|z_{20}\\left(\\left(x,y\\right)\\right)\\right|\\le2\\\\0&\\operatorname{otherwise}\\end{cases}');
    expect(p.shaderError).toBeNull();
    expect(p.shader).toContain('for (int i = 0;');
  });
});

describe('再帰のメモ', () => {
  it('覚えた数が上限を超えても覚え続ける（引数が毎回変わる再帰が途中から指数的に重くならない）', () => {
    // z_{n-1}(c) を 4 回呼ぶ式。メモがなければ 1 回の計算で 4^20 回の呼び出しになる
    const p = build(
      'z_{n}\\left(c\\right)=\\begin{cases}\\left(0,0\\right)&n=0\\\\\\left(u^{2}-v^{2},2u\\cdot v\\right)+c&\\operatorname{otherwise}\\end{cases}\\operatorname{where}\\left(u,v\\right)=z_{n-1}\\left(c\\right)',
      '\\left|z_{20}\\left(\\left(x,y\\right)\\right)\\right|',
    );
    // 色マッピングの1画素ぶんの計算。12000 点 × 20 段 × 2 成分で、メモの上限（20 万）を超える
    const f = p.fields[0].fns[0];
    let escaped = 0;
    for (let i = 0; i < 12000; i++) {
      const v = f(-2 + (i % 120) / 40, -1.5 + Math.floor(i / 120) / 33, []) as number;
      if (!(v <= 2)) escaped++;
    }
    // 上限を超えたあとも同じ速さで計算が終わり（重くなればテストが時間切れになる）、外側の点は発散する
    expect(escaped).toBeGreaterThan(6000);
    expect(f(0, 0, [])).toBe(0);
  });
});

describe('再帰の深さの上限', () => {
  it('設定で変えられる', () => {
    const rows2 = rows('f(n)=\\begin{cases}0&n=0\\\\f(n-1)+1&\\operatorname{otherwise}\\end{cases}', 'f(500)');
    const p1 = buildProgram([{ name: 'main', rows: rows2 }], 'main', { maxDepth: 100 });
    expect(p1.results.get('1')!.status).toBe('error');
    const p2 = buildProgram([{ name: 'main', rows: rows2 }], 'main', { maxDepth: 1000 });
    expect(p2.results.get('1')).toMatchObject({ status: 'value', values: [500] });
  });
});

describe('陰関数・不等式', () => {
  const kinds = (l: string) => {
    const pl = build(l).plots[0];
    return pl?.kind === 'implicit' ? pl.conds.map((c) => c.rel).join(',') : pl?.kind;
  };
  it('判定', () => {
    expect(kinds('x^{2}+y^{2}=1')).toBe('=');
    expect(kinds('y>\\sin x')).toBe('>');
    expect(kinds('y\\le x')).toBe('>=');
    expect(kinds('\\cos x\\ge1')).toBe('>=');
    expect(kinds('0<y<\\sin x')).toBe('>,>');
    expect(kinds('y=x^{2}')).toBe('explicit-y');
  });
});

describe('色マッピング', () => {
  it('次元ごとの分類と GPU 用シェーダー', () => {
    const p = build('\\sin(xy)', '(x,y,0.5)');
    expect(p.fields.map((f) => f.dims)).toEqual([1, 3]);
    expect(p.shader).toContain('void main');
    expect(p.shaderError).toBeNull();
  });

  it('再帰を含む式は GPU では描けない', () => {
    const p = build('f(n)=\\begin{cases}0&n\\le0\\\\f(n-1)+1&\\operatorname{otherwise}\\end{cases}', 'f(3)x/y');
    expect(p.fields.length).toBe(1);
    expect(p.shader).toBeNull();
    expect(p.shaderError).toContain('再帰');
  });

  it('(0,0,0) for 条件 の定義域制限は GPU でも条件分岐になる', () => {
    const p = build('(0,0,0)\\operatorname{for}x^{2}+(y-i)^{2}\\le1\n\\operatorname{for}i=1,2,3');
    expect(p.fields.length).toBe(3);
    expect(p.shaderError).toBeNull();
    expect(p.shader).toContain('? 0.0 : P_NAN');
    expect(p.shader).not.toContain('(0.0 *');
  });

  it('4次元点は (R,G,B,A) / (H,S,V,A) / (H,S,L,A) として解釈でき GPU でも描ける', () => {
    const p = build('(0.2,0.5,0.8,0.5\\sin(x)+0.5)');
    expect(p.fields.length).toBe(1);
    expect(p.fields[0].dims).toBe(4);
    expect(p.fields[0].space).toBe('rgb');
    expect(p.results.get('0')).toMatchObject({ status: 'plot', message: '色: (R, G, B, A)' });
    expect(p.shaderError).toBeNull();
    expect(p.shader).toContain('clamp(v0_3, 0.0, 1.0)');

    // 定数の4次元点も HSVA として色解釈できる
    const p2 = buildProgram(
      [{ name: 'main', rows: [{ id: 'r1', latex: '(0.5,0.8,0.9,0.4)', color: '#000', interpret: 'color-hsv' }] }],
      'main',
    );
    expect(p2.fields.length).toBe(1);
    expect(p2.fields[0]).toMatchObject({ dims: 4, space: 'hsv' });
    expect(p2.results.get('r1')).toMatchObject({ status: 'plot', message: '色: (H, S, V, A)' });
    expect(p2.shader).toContain('p_hsv');
    expect(p2.shader).toContain('clamp(v0_3, 0.0, 1.0)');
  });
});

describe('時間・音・解釈の切り替え', () => {
  it('t は時間', () => {
    const p = build('y=x+t');
    expect(p.animated).toBe(true);
    clock.t = 2;
    const plot = p.plots[0];
    if (plot.kind === 'explicit-y') expect(plot.fn(1, NaN, [])).toBe(3);
    clock.t = 0;
  });

  it('行の解釈を音にすると、1成分は周波数、2成分は (周波数, 音量) として鳴る', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: 'r0', latex: '440', color: '#000', interpret: 'tone' },
            { id: 'r1', latex: '(220k,0.1)\\text{ for }k=1,2,3', color: '#000', interpret: 'tone' },
          ],
        },
      ],
      'main',
    );
    expect(p.tones.length).toBe(4);
    const t0 = p.tones[0];
    const t3 = p.tones[3];
    if (t0.kind === 'wave' || t3.kind === 'wave') throw new Error('unexpected wave tone');
    expect(t0.freq(NaN, NaN, [])).toBe(440);
    expect(t0.amp(NaN, NaN, [])).toBe(0.5);
    expect(t3.freq(NaN, NaN, [])).toBe(660);
    expect(t3.amp(NaN, NaN, [])).toBeCloseTo(0.1);
  });

  it('x, y を含まない定数や t の式も、解釈で色として描ける', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: 'c1', latex: '0.5', color: '#ff0000', interpret: 'color-gray' },
            { id: 'c3', latex: '(\\sin t, 1, 0.5)', color: '#000', interpret: 'color-hsl' },
          ],
        },
      ],
      'main',
    );
    expect(p.fields.length).toBe(2);
    expect(p.fields[0].space).toBe('gray');
    expect(p.fields[1].space).toBe('hsl');
    expect(p.animated).toBe(true);
    expect(p.shader).toContain('p_hsl');
  });

  it('3成分の色マッピングは RGB / HSV / HSL を切り替えられる', () => {
    const p = buildProgram(
      [{ name: 'main', rows: [{ id: 'r0', latex: '(x, y, 0.5)', color: '#000', interpret: 'color-hsv' }] }],
      'main',
    );
    expect(p.fields[0].space).toBe('hsv');
    expect(p.shader).toContain('p_hsv');
    const res = p.results.get('r0');
    expect(res?.status).toBe('plot');
    if (res?.status === 'plot') {
      expect(res.interpret).toBe('color-hsv');
      expect(res.options?.map((o) => o.id)).toEqual(['color-rgb', 'color-hsv', 'color-hsl']);
    }
  });

  it('解釈が今の式に合わなくなったら既定（auto）に戻る', () => {
    const p = buildProgram(
      [{ name: 'main', rows: [{ id: 'r0', latex: '\\sin x', color: '#000', interpret: 'color-rgb' }] }],
      'main',
    );
    expect(p.plots[0].kind).toBe('explicit-y');
  });

  it('既に定義された変数の等式はクイックフィックスで方程式（陰関数）として解釈できる', () => {
    const p1 = build('x_{1}=x+y', 'y_{1}=y-x', 'y_{1}=x_{1}');
    expect(p1.results.get('2')).toMatchObject({
      status: 'error',
      quickFix: { label: '方程式として解釈する', interpret: 'equation' },
    });

    const p2 = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: 'r1', latex: 'x_{1}=x+y', color: '#000' },
            { id: 'r2', latex: 'y_{1}=y-x', color: '#000' },
            { id: 'r3', latex: 'y_{1}=x_{1}', color: '#000', interpret: 'equation' },
          ],
        },
      ],
      'main',
    );
    expect(p2.results.get('r3')).toMatchObject({ status: 'plot', message: '陰関数', visual: 'line' });
    const plot = p2.plots.find((pl) => pl.rowId === 'r3');
    expect(plot?.kind).toBe('implicit');
    if (plot?.kind === 'implicit') {
      // y_1 - x_1 = (y - x) - (x + y) = -2x
      expect(plot.conds[0].fn(3, 5, [])).toBe(-6);
    }
  });
});

describe('ドキュメントの例', () => {
  it('for の組み合わせと刻み', () => {
    expect(build('y=ax+b\\text{ for }a=1,2,b=0,1').plots.length).toBe(4);
    expect(build('(k,k^{2})\\text{ for }k=0,0.5,\\ldots,3').plots.length).toBe(7);
    expect(values('k^{2}\\text{ for }k=1,\\ldots,4')).toEqual([1, 4, 9, 16]);
  });

  it('条件つきの陰関数（上半分の円）', () => {
    const plot = build('x^{2}+y^{2}=4\\operatorname{for}y>0').plots[0];
    expect(plot.kind).toBe('implicit');
    if (plot.kind === 'implicit') expect(plot.conds.length).toBe(2);
  });

  it('標準ライブラリの midi で和音', () => {
    const p = buildProgram(
      [
        { name: 'prelude', rows: [{ id: 'p', latex: '\\operatorname{midi}\\left(n\\right)=440\\cdot2^{\\frac{n-69}{12}}', color: '#000' }] },
        {
          name: 'main',
          rows: [{ id: 'm', latex: '(\\operatorname{midi}(60+k),0.2)\\text{ for }k=0,4,7', color: '#000', interpret: 'tone' }],
        },
      ],
      'main',
    );
    expect(p.tones.map((t) => (t.kind === 'wave' ? NaN : Math.round(t.freq(NaN, NaN, []))))).toEqual([262, 330, 392]);
  });

  it('n > m から始めた仕様の例は再帰エラーになる', () => {
    const def =
      'f_{\\mathrm{p},n,m}(x,y)=\\begin{cases}x^{n}+y^{n}+S&n=m\\\\f_{\\mathrm{p},n+1,m}(x,y)&\\operatorname{otherwise}\\end{cases}\\text{ where }S=nm';
    const p = build(def, 'f_{\\mathrm{p},5,3}(x,2)');
    const plot = p.plots[0];
    expect(plot.kind).toBe('explicit-y');
    if (plot.kind === 'explicit-y') expect(() => plot.fn(1, NaN, [])).toThrow('再帰が深すぎます');
  });
});

describe('MathLive が実際に出す書き方', () => {
  it('入れ子の \\operatorname{\\mathrm{…}}', () => {
    expect(values('k\\operatorname{\\mathrm{for}}k=1,2,3')).toEqual([1, 2, 3]);
    expect(value('\\operatorname{\\mathrm{sq}}(v)=v^{2}', '\\operatorname{\\mathrm{sq}}(4)')).toBe(16);
  });

  it('中括弧を省いた \\frac12 や \\sqrt2 も読める', () => {
    expect(value('\\frac12')).toBe(0.5);
    expect(value('\\frac{1}2+\\frac1{4}')).toBe(0.75);
    expect(value('\\frac\\pi2')).toBeCloseTo(Math.PI / 2);
    expect(value('\\frac{\\frac12}2')).toBe(0.25);
    expect(value('\\sqrt9+\\sqrt[3]8')).toBe(5);
    expect(evalAt(1, 'y=x+\\frac12')).toBe(1.5);
  });

  it('立体の d（\\differentialD・\\mathrm{d}）も微分と積分で使える', () => {
    expect(evalAt(2, 'y=\\frac{d}{\\differentialD x}x^{2}')).toBeCloseTo(4, 5);
    expect(evalAt(2, 'y=\\frac{\\differentialD}{\\differentialD x}x^{3}')).toBeCloseTo(12, 4);
    expect(evalAt(2, 'y=\\frac{\\mathrm{d}}{\\mathrm{d}x}x^{2}')).toBeCloseTo(4, 5);
    expect(value('\\int_{0}^{2}x\\differentialD x')).toBeCloseTo(2, 5);
    expect(value('\\int_{0}^{2}x\\mathrm{d}x')).toBeCloseTo(2, 5);
  });
});

describe('ファイル分割', () => {
  const files: SourceFile[] = [
    { name: 'prelude', rows: [{ id: 'p1', latex: '\\operatorname{sq}(v)=v^{2}', color: '#000' }] },
    { name: 'lib', rows: [{ id: 'l1', latex: 'r=5', color: '#000' }] },
    {
      name: 'main',
      imports: ['lib'],
      rows: [{ id: 'm2', latex: '\\operatorname{sq}(r)', color: '#000' }],
    },
  ];
  it('import と標準ライブラリ', () => {
    const p = buildProgram(files, 'main');
    expect(p.results.get('m2')).toMatchObject({ status: 'value', values: [25] });
    expect(p.imports).toEqual(['prelude', 'lib']);
  });
  it('import しないと使えない', () => {
    const p = buildProgram([files[0], files[1], { name: 'main', rows: files[2].rows }], 'main');
    expect(p.results.get('m2')!.status).toBe('error');
  });
  it('循環 import は importErrors に報告される', () => {
    const p = buildProgram(
      [
        { name: 'main', imports: ['lib'], rows: [] },
        { name: 'lib', imports: ['main'], rows: [] },
      ],
      'main',
    );
    expect(p.importErrors.size).toBe(0);
    const pSelf = buildProgram([{ name: 'main', imports: ['main'], rows: [] }], 'main');
    expect(pSelf.importErrors.has('main')).toBe(true);
  });
  it('標準ライブラリの atan_2(y, x)', () => {
    const def = '\\operatorname{atan}_{2}\\left(y,x\\right)=\\arg\\left(x+iy\\right)';
    expect(value(def, '\\operatorname{atan}_{2}(1,0)')).toBeCloseTo(Math.PI / 2, 10);
    expect(value(def, '\\operatorname{atan}_{2}(0,-1)')).toBeCloseTo(Math.PI, 10);
    expect(value(def, '\\operatorname{atan}_{2}(-1,0)')).toBeCloseTo(-Math.PI / 2, 10);
  });
});

describe('合成モード (blend)', () => {
  it('sanitizeStyle が有効な blend だけを保持し不正値は除外する', () => {
    expect(sanitizeStyle({ blend: 'add' })).toEqual({ blend: 'add' });
    expect(sanitizeStyle({ blend: 'multiply' })).toEqual({ blend: 'multiply' });
    expect(sanitizeStyle({ blend: 'screen' })).toEqual({ blend: 'screen' });
    expect(sanitizeStyle({ blend: 'difference' })).toEqual({ blend: 'difference' });
    expect(sanitizeStyle({ blend: 'normal' })).toEqual({ blend: 'normal' });
    expect(sanitizeStyle({ blend: 'overlay' as never })).toBeUndefined();
  });

  it('色マッピングの blend が GLSL シェーダに反映される', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: 'f1', latex: '(x, 0, 0)', color: '#000', style: { blend: 'add' } },
            { id: 'f2', latex: '(0, y, 0)', color: '#000', style: { blend: 'multiply' } },
            { id: 'f3', latex: '(0, 0, x)', color: '#000', style: { blend: 'screen' } },
            { id: 'f4', latex: '(x, y, 0)', color: '#000', style: { blend: 'difference' } },
          ],
        },
      ],
      'main',
    );
    expect(p.fields.map((f) => f.blend)).toEqual(['add', 'multiply', 'screen', 'difference']);
    expect(p.shader).toContain('uniform vec3 u_bg;');
    expect(p.shader).toContain('p_blend_add(acc,');
    expect(p.shader).toContain('p_blend_multiply(acc,');
    expect(p.shader).toContain('p_blend_screen(acc,');
    expect(p.shader).toContain('p_blend_difference(acc,');
  });

  it('線・点の描画時に globalCompositeOperation を切り替えて描画後に戻す', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: 'p1', latex: '(1, 1)', color: '#ff0000', style: { blend: 'add' } },
            { id: 'p2', latex: '(2, 2)', color: '#0000ff', style: { blend: 'difference' } },
          ],
        },
      ],
      'main',
    );
    const opsAtFill: string[] = [];
    let currentOp = 'source-over';
    const noop = () => {};
    const ctx = {
      get globalCompositeOperation() {
        return currentOp;
      },
      set globalCompositeOperation(v: string) {
        currentOp = v;
      },
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      globalAlpha: 1,
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      fillRect: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      stroke: noop,
      arc: noop,
      fill: () => opsAtFill.push(currentOp),
      fillText: noop,
      setLineDash: noop,
      save: noop,
      restore: noop,
    } as unknown as CanvasRenderingContext2D;

    render(ctx, 100, 100, { cx: 0, cy: 0, scale: 20 }, p, {
      step: 4,
      dark: false,
      mode: 'cpu',
      dpr: 1,
      t: 0,
      graph: { ...DEFAULT_GRAPH_STYLE, grid: false, minorGrid: false, axes: false, labels: false },
    });
    expect(opsAtFill).toEqual(['lighter', 'difference']);
    expect(currentOp).toBe('source-over');
  });

  it('陰関数・不等式の GPU シェーダーが生成され、破線指定時は CPU フォールバック（null）になる', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: 'i1', latex: 'x^{2}+y^{2}=4', color: '#ff0000' },
            { id: 'i2', latex: 'x^{2}+y^{2}\\le4', color: '#00ff00' },
            { id: 'i3', latex: 'x^{2}+y^{2}=9', color: '#0000ff', style: { dash: 'dashed' } },
          ],
        },
      ],
      'main',
    );
    const p1 = p.plots.find((pl) => pl.rowId === 'i1');
    const p2 = p.plots.find((pl) => pl.rowId === 'i2');
    const p3 = p.plots.find((pl) => pl.rowId === 'i3');
    expect(p1?.kind === 'implicit' && p1.gpuShader).toContain('dFdx(g0)');
    expect(p2?.kind === 'implicit' && p2.gpuShader).toContain('smoothstep');
    expect(p3?.kind === 'implicit' && p3.gpuShader).toBeNull();
  });

  it('for の点群・値リストは 100 万個まで 1 回のコンパイルで生成できる', () => {
    const pPts = build('\\left(\\cos k,\\sin k\\right)\\operatorname{for}k=1,\\ldots,100000');
    expect(pPts.plots.length).toBe(1);
    const pc = pPts.plots[0];
    expect(pc.kind).toBe('point-cloud');
    if (pc.kind === 'point-cloud') {
      expect(pc.count).toBe(100000);
      expect(pc.forValues.length).toBe(100000);
      expect(pc.gpuPointShader).toContain('in vec4 a_p;');
    }

    const pVals = build('k^{2}\\operatorname{for}k=1,\\ldots,100000');
    expect(pVals.results.get('0')).toMatchObject({
      status: 'value',
      totalCount: 100000,
    });
    const res = pVals.results.get('0');
    if (res?.status === 'value') {
      expect(res.values.length).toBe(20);
      expect(res.values.slice(0, 4)).toEqual([1, 4, 9, 16]);
    }

    const pExp = build('y=\\sin\\left(x+0.01k\\right)\\operatorname{for}k=1,\\ldots,5000');
    expect(pExp.plots.length).toBe(1);
    expect(pExp.plots[0].kind).toBe('explicit-batch');
    if (pExp.plots[0].kind === 'explicit-batch') {
      expect(pExp.plots[0].count).toBe(5000);
    }

    const pPar = build('\\left(k\\cos s,k\\sin s\\right)\\operatorname{for}0\\le s\\le2\\pi\n\\operatorname{for}k=1,\\ldots,5000');
    expect(pPar.plots.length).toBe(1);
    expect(pPar.plots[0].kind).toBe('parametric-batch');
    if (pPar.plots[0].kind === 'parametric-batch') {
      expect(pPar.plots[0].count).toBe(5000);
    }
  });

  it('2 変数以上の媒介変数表示 (u, v, ...) -> (x, y) で面（領域）を描け、下段変数に依存する範囲も使える', () => {
    const p1 = build('\\left(v\\cos u,v\\sin u\\right)\\operatorname{for}0\\le u\\le2\\pi,0\\le v\\le2');
    expect(p1.plots.length).toBe(1);
    expect(p1.plots[0].kind).toBe('parametric-region');
    expect(p1.results.get('0')).toMatchObject({ status: 'plot', visual: 'ineq' });

    const p2 = build(
      '\\left(v\\cos u,v\\sin u\\right)\n\\operatorname{for}0\\le v\\le2+0.5\\cos\\left(5u\\right)\n\\operatorname{for}0\\le u\\le2\\pi',
    );
    expect(p2.plots.length).toBe(1);
    const pr = p2.plots[0];
    expect(pr.kind).toBe('parametric-region');
    if (pr.kind === 'parametric-region') {
      expect(pr.ranges.length).toBe(2);
      expect(pr.ranges[0].loFn(NaN, NaN, [])).toBeCloseTo(0);
      expect(pr.ranges[0].hiFn(NaN, NaN, [])).toBeCloseTo(2 * Math.PI);
      expect(pr.ranges[1].hiFn(NaN, NaN, [0])).toBeCloseTo(2.5);
      expect(pr.ranges[1].hiFn(NaN, NaN, [Math.PI / 5])).toBeCloseTo(1.5);
    }

    // 3 変数の媒介変数表示（3次元立体の2次元射影など）も描ける
    const p3 = build('\\left(u+0.5w,v+0.3w\\right)\\operatorname{for}0\\le u\\le1,0\\le v\\le1,0\\le w\\le1');
    expect(p3.plots.length).toBe(1);
    const pr3 = p3.plots[0];
    expect(pr3.kind).toBe('parametric-region');
    if (pr3.kind === 'parametric-region') {
      expect(pr3.ranges.length).toBe(3);
    }
  });

  it('\\rm や分割された \\mathrm{media}223\\mathrm{AMSpec} のような数字入り名前を 1 つの識別子として認識する', () => {
    const p = build(
      '\\mathrm{media}223\\mathrm{AMSpec}(u)=u+1',
      '{\\rm file2}(u)=2u',
      '\\rm song3(u)=3u',
      '\\mathrm{media}223\\mathrm{AMSpec}(10)+{\\rm file2}(5)+\\mathrm{song}3(2)',
    );
    expect(p.results.get('3')).toMatchObject({ status: 'value', values: [27] });
    expect(definedWords('\\mathrm{media}223\\mathrm{AMSpec}(t,f)+{\\rm file2}(x,y)')).toEqual([
      'media223AMSpec',
      'file2',
    ]);
    // \mathrm{for} 20 \le f のようなキーワード直後の数字は結合しない
    const pFor = build('(f, 0.5)\\mathrm{for}20\\le f\\le 100');
    expect(pFor.results.get('0')?.status).not.toBe('error');

    // 下付き添字ラベル付きの定義も補完候補（program.words）に含まれる
    const pSub = build('v_{\\mathrm{max}}=7', 'x_{1}=2', 'f_{base}(u)=u^{2}');
    expect(pSub.words).toContain('v_max');
    expect(pSub.words).toContain('x_1');
    expect(pSub.words).toContain('f_base');
  });

  it('0^0 は既定で未定義でユーザー定義でき、n! は非負整数のみ・\\Gamma(x) と自然対数 \\log が使える', () => {
    expect(value('0^{0}')).toBeNaN();
    expect(value('0^{0}=1', '0^{0}')).toBe(1);
    expect(value('5!')).toBe(120);
    expect(value('0!')).toBe(1);
    expect(value('0.5!')).toBeNaN();
    expect(value('\\Gamma(5)')).toBeCloseTo(24, 8);
    expect(value('\\Gamma(0.5)')).toBeCloseTo(Math.sqrt(Math.PI), 8);
    expect(value('\\log(e)')).toBeCloseTo(1, 10);
    expect(value('\\log_{10}(100)')).toBeCloseTo(2, 10);
  });

  it('陰関数の for 条件は定義域マスクとして扱い、境界線を描かない', () => {
    const p = build('y=x^{2}\\operatorname{for}x^{2}+y^{2}\\le3');
    expect(p.results.get('0')).toMatchObject({ status: 'plot', message: '陰関数' });
    const plot = p.plots[0];
    expect(plot.kind).toBe('implicit');
    if (plot.kind === 'implicit') {
      expect(plot.conds.map((c) => [c.rel, !!c.isDomain])).toEqual([
        ['=', false],
        ['>=', true],
      ]);
      expect(plot.gpuShader).toContain('lineCov = max(lineCov, line0 * fill1)');
      expect(plot.gpuShader).not.toContain('lineCov = max(lineCov, line1');
    }
  });

  it('入れ子の \\operatorname / \\mathrm{=} と空白混じりの >= <= および != を正しく解釈する', () => {
    const nested = '\\operatorname{\\operatorname{\\mathrm{asdf}}(x,y)}\\mathrm{=}0+\\begin{cases}x & x>0\\\\ y & x<0\\end{cases}';
    expect(value(nested, '\\operatorname{asdf}(3,1)')).toBe(3);
    expect(value(nested, '\\operatorname{asdf}(-2,5)')).toBe(5);

    expect(value('\\begin{cases}1 & 2>=2\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(value('\\begin{cases}1 & 2>\\;=2\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(value('\\begin{cases}1 & 1<=1\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(value('\\begin{cases}1 & 1<\\;=1\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(value('\\begin{cases}1 & 1!=2\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(value('\\begin{cases}1 & 2!=2\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(0);
    // 5! = 120 の階乗＋等号を != に誤結合しない
    expect(build('5! = 120').results.get('0')?.status).not.toBe('error');
    // Unicode 比較・演算記号もそのまま解釈する
    expect(value('\\begin{cases}1 & 3≥2\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(value('\\begin{cases}1 & 2≤2\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(value('\\begin{cases}1 & 2≠3\\\\ 0 & \\operatorname{otherwise}\\end{cases}')).toBe(1);
    expect(value('6×7−2')).toBe(40);
  });

  it('陰関数 GPU シェーダーで極・急上昇もやを防ぐ符号反転確認と順方向の smoothstep を使う', () => {
    for (const tex of ['\\frac{1}{xy}=1', '\\left|xy\\right|+\\frac{\\left|(x,y)\\right|^{45}}{4}=1', 'x^2+y^2=1']) {
      const p = build(tex);
      const plot = p.plots[0];
      expect(plot.kind).toBe('implicit');
      if (plot.kind === 'implicit') {
        expect(plot.gpuShader).toContain('float p_im0(float x, float y)');
        expect(plot.gpuShader).toContain('float stepPx0 = halfW + 0.75;');
        expect(plot.gpuShader).toContain('if (!okLine0) line0 = 0.0;');
        expect(plot.gpuShader).not.toContain('explode0');
        expect(plot.gpuShader).toContain('1.0 - smoothstep(max(0.0, halfW - 0.65), halfW + 0.65, d)');
        expect(plot.gpuShader).not.toContain('smoothstep(halfW + 0.65, max(0.0, halfW - 0.65)');
      }
    }

    const pIneq = build('x^2+y^2\\le 3');
    const plotIneq = pIneq.plots[0];
    expect(plotIneq.kind).toBe('implicit');
    if (plotIneq.kind === 'implicit') {
      expect(plotIneq.gpuShader).not.toContain('gr0 <= abs(v0)');
      expect(plotIneq.gpuShader).toContain('if (!okLine0) line0 = 0.0;');
    }
  });

  it('不等式の colorExpr で変数を使っても main() 内の v0/v1 と関数名が衝突しない', () => {
    const prog = buildProgram(
      [
        {
          name: 'main',
          rows: [
            {
              id: 'r1',
              latex: '\\frac{4}{5} \\le x^2 + y^2 \\le 1',
              color: '#9b59b6',
              style: { colorExpr: 'C', colorSpace: 'hsv' },
            },
            {
              id: 'r2',
              latex: 'C=\\left(0.08+\\frac{x+y}{100},0.6,1\\right)',
              color: '#000',
            },
          ],
        },
      ],
      'main',
    );
    const plot = prog.plots[0];
    expect(plot.kind).toBe('implicit');
    if (plot.kind === 'implicit') {
      expect(plot.gpuShader).toContain('p_v0(x, y)');
      expect(plot.gpuShader).not.toMatch(/(?<!p_)v0\(x, y\)/);
    }
  });

  it('スタイル数式欄の補完候補 styleVars に for / where / 媒介変数 / 座標が入る', () => {
    const prog = buildProgram(
      [
        {
          name: 'main',
          rows: [
            {
              id: 'r1',
              latex: '(\\cos s, \\sin s)\\operatorname{for}0\\le s\\le 2\\pi\n\\operatorname{where}a=1',
              color: '#399ee6',
              style: { colorExpr: '(t, 0.5, 1)', colorSpace: 'hsv', widthExpr: '2 + \\sin t' },
            },
          ],
        },
      ],
      'main',
    );
    const vars = prog.styleVars.get('r1') ?? [];
    expect(vars).toEqual(expect.arrayContaining(['s', 'a', 'x', 'y']));
    expect(prog.styleColors.get('r1')).toMatchObject({ dim: 3, varies: false });
  });

  it('limits オプションで一般 for の上限を引き上げられる', () => {
    const rows = [{ id: 'r1', latex: 'x^{2}+y^{2}=k\\operatorname{for}k=1,2,...,2050', color: '#e65050' }];
    const pDef = buildProgram([{ name: 'main', rows }], 'main');
    expect(pDef.results.get('r1')?.status).toBe('error');
    const pRaised = buildProgram([{ name: 'main', rows }], 'main', { limits: { maxInstances: 2500 } });
    expect(pRaised.results.get('r1')?.status).toBe('plot');
  });
});
