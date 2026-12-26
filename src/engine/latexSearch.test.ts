import { describe, expect, it } from 'vitest';
import { findLatexMatches, latexToPlain, matchesLatex, matchesPlain, replaceLatex, replacePlain } from './latexSearch';

describe('latexSearch', () => {
  it('LaTeX 命令名や \\operatorname{...} の内部を誤って置換しない', () => {
    const src = 'y = a\\sin(a x) + \\operatorname{hash}(a)';
    expect(findLatexMatches(src, 'a').length).toBe(3); // a, a, a（\operatorname{hash} の a は保護）
    expect(replaceLatex(src, 'a', 'b')).toBe('y = b\\sin(b x) + \\operatorname{hash}(b)');
    // \operatorname や \frac 自体は壊れない
    expect(replaceLatex('\\frac{a}{2} + \\operatorname{sin}(a)', 'a', 'k')).toBe('\\frac{k}{2} + \\operatorname{sin}(k)');
    // 部分文字列でも検索だけはヒットする
    expect(matchesLatex('\\operatorname{mywave}(x)', 'myw')).toBe(true);
  });

  it('LaTeX 命令や数式パターンの検索・置換ができる', () => {
    expect(matchesLatex('y = \\sin(x) + \\cos(x)', '\\sin')).toBe(true);
    expect(replaceLatex('y = \\sin(x) + \\sin(2x)', '\\sin', '\\cos')).toBe('y = \\cos(x) + \\cos(2x)');
    expect(replaceLatex('x_{1}^{2} + y_{1}^{2} = r^{2}', '_{1}', '_{2}')).toBe('x_{2}^{2} + y_{2}^{2} = r^{2}');
  });

  it('未定義の関数名（\\operatorname / \\mathrm / \\text / \\rm）をそのまま英字や \\rm で検索・置換できる', () => {
    expect(replaceLatex('y = \\operatorname{undefinedFunc}(x)', 'undefinedFunc', '\\sin')).toBe('y = \\sin(x)');
    expect(replaceLatex('y = \\operatorname{undefinedFunc}(x)', '\\mathrm{undefinedFunc}', '\\operatorname{mywave}')).toBe(
      'y = \\operatorname{mywave}(x)',
    );
    expect(replaceLatex('y = \\operatorname{undefinedFunc}(x)', '\\text{undefinedFunc}', '\\sin')).toBe('y = \\sin(x)');
    expect(replaceLatex('y = \\operatorname{undefinedFunc}(x)', '{\\rm undefinedFunc}', '\\sin')).toBe('y = \\sin(x)');
    expect(replaceLatex('y = \\operatorname{undefinedFunc}(x)', '\\rm undefinedFunc', '\\sin')).toBe('y = \\sin(x)');
    expect(replaceLatex('y = \\mathrm{foo}(x)', '\\operatorname{foo}', 'f')).toBe('y = f(x)');
  });

  it('コメントやフォルダー名では \\operatorname を剥がして照合・置換できる', () => {
    expect(latexToPlain('\\operatorname{mywave}')).toBe('mywave');
    expect(matchesPlain('4. 閉じたフォルダー mywave テスト', '\\operatorname{mywave}')).toBe(true);
    expect(replacePlain('mywave のテスト', '\\operatorname{mywave}', '\\operatorname{newwave}')).toBe('newwave のテスト');
  });
});
