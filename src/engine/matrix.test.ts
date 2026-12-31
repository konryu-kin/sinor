import { describe, expect, it } from 'vitest';
import { buildProgram, type MatrixValue, type Row } from './program';

const build = (latexes: string[], opts?: { space?: boolean }) =>
  buildProgram(
    [{ name: 'main', rows: latexes.map((latex, i): Row => ({ id: `r${i}`, latex, color: '#000', hidden: false })) }],
    'main',
    opts,
  );

describe('行列（Matrix）', () => {
  it('pmatrix / bmatrix のリテラルと四則・スカラー倍・行列積', () => {
    const p = build([
      'A = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}',
      'B = \\begin{bmatrix} 5 & 6 \\\\ 7 & 8 \\end{bmatrix}',
      'A + B',
      'A - B',
      '2A',
      'A B',
    ]);
    expect(p.results.get('r0')).toEqual({ status: 'value', values: [{ rows: 2, cols: 2, data: [1, 2, 3, 4] }] });
    // 2×2 行列は 4D 点としてプロットされない
    expect(p.plots).toHaveLength(0);

    const add = p.results.get('r2');
    expect(add?.status).toBe('value');
    if (add?.status === 'value') expect(add.values[0]).toEqual({ rows: 2, cols: 2, data: [6, 8, 10, 12] });

    const sub = p.results.get('r3');
    expect(sub?.status).toBe('value');
    if (sub?.status === 'value') expect(sub.values[0]).toEqual({ rows: 2, cols: 2, data: [-4, -4, -4, -4] });

    const sc = p.results.get('r4');
    expect(sc?.status).toBe('value');
    if (sc?.status === 'value') expect(sc.values[0]).toEqual({ rows: 2, cols: 2, data: [2, 4, 6, 8] });

    const mul = p.results.get('r5');
    expect(mul?.status).toBe('value');
    if (mul?.status === 'value') expect(mul.values[0]).toEqual({ rows: 2, cols: 2, data: [19, 22, 43, 50] });
  });

  it('行列 × タプル（A(1,0) を列ベクトル扱い）と内積の演算子必須化', () => {
    const p = build([
      'A = \\begin{pmatrix} 0 & -1 \\\\ 1 & 0 \\end{pmatrix}',
      'A (1, 0)',
      'A (1, 0)^{\\top}',
      '(1, 0) A',
      '(1, 2) A (3, 4)^{\\top}',
      '(1, 2) (3, 4)',
      '(1, 2) \\cdot (3, 4)',
      '(1, 2) * (3, 4)',
    ]);
    // A (1, 0) はタプルを列ベクトルとして自動解釈し、2×1 列ベクトル [0, 1] になる
    expect(p.results.get('r1')?.status).toBe('plot');
    const softPt = p.plots.find((pl) => pl.rowId === 'r1');
    expect(softPt?.kind).toBe('point');
    if (softPt?.kind === 'point') {
      expect(softPt.fns.map((f) => f(0, 0, []))).toEqual([0, 1]);
    }

    // A (1, 0)^⊤ も従来通り 2×1 列ベクトルで点として描ける
    const colPlot = p.results.get('r2');
    expect(colPlot?.status).toBe('plot');
    const pt = p.plots.find((pl) => pl.rowId === 'r2');
    expect(pt?.kind).toBe('point');
    if (pt?.kind === 'point') {
      expect(pt.fns.map((f) => f(0, 0, []))).toEqual([0, 1]);
    }

    // (1, 0) A は 1×2 行ベクトルで点として描ける
    const rowPt = p.plots.find((pl) => pl.rowId === 'r3');
    expect(rowPt?.kind).toBe('point');
    if (rowPt?.kind === 'point') {
      expect(rowPt.fns.map((f) => f(0, 0, []))).toEqual([0, -1]);
    }

    // 二次形式 (1, 2) A (3, 4)^⊤ = (2, -1) · (3, 4) = 2
    const quad = p.results.get('r4');
    expect(quad?.status).toBe('value');
    if (quad?.status === 'value') expect(quad.values[0]).toBeCloseTo(2);

    // 暗黙の掛け算による内積 (1, 2)(3, 4) はエラー（\cdot または * が必須）
    expect(p.results.get('r5')?.status).toBe('error');

    // 明示的な \cdot と * による内積は有効
    const dotCdot = p.results.get('r6');
    expect(dotCdot?.status).toBe('value');
    if (dotCdot?.status === 'value') expect(dotCdot.values[0]).toBe(11);

    const dotStar = p.results.get('r7');
    expect(dotStar?.status).toBe('value');
    if (dotStar?.status === 'value') expect(dotStar.values[0]).toBe(11);
  });

  it('転置・逆行列・累乗・行列式・トレース（2×2 / 3×3 / 4×4）', () => {
    const p = build([
      'A = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}',
      'A^{\\top}',
      'A^{-1}',
      'A A^{-1}',
      '|A|',
      '\\det(A)',
      '\\operatorname{tr}(A)',
      'B = \\begin{pmatrix} 2 & 1 & 0 \\\\ 0 & 3 & 1 \\\\ 1 & 0 & 2 \\end{pmatrix}',
      '\\det(B)',
      'B B^{-1}',
      'C = \\begin{pmatrix} 2 & 0 & 0 & 0 \\\\ 0 & 3 & 0 & 0 \\\\ 0 & 0 & 4 & 0 \\\\ 0 & 0 & 0 & 5 \\end{pmatrix}',
      '\\det(C)',
      '\\operatorname{tr}(C^{-1})',
      'A^2',
    ]);
    const getVal = (id: string) => {
      const r = p.results.get(id);
      expect(r?.status).toBe('value');
      return r?.status === 'value' ? r.values[0] : null;
    };
    expect(getVal('r1')).toEqual({ rows: 2, cols: 2, data: [1, 3, 2, 4] });
    const invA = getVal('r2') as MatrixValue;
    expect(invA.data[0]).toBeCloseTo(-2);
    expect(invA.data[1]).toBeCloseTo(1);
    expect(invA.data[2]).toBeCloseTo(1.5);
    expect(invA.data[3]).toBeCloseTo(-0.5);

    const eye2 = getVal('r3') as MatrixValue;
    expect(eye2.data[0]).toBeCloseTo(1);
    expect(eye2.data[1]).toBeCloseTo(0);
    expect(eye2.data[2]).toBeCloseTo(0);
    expect(eye2.data[3]).toBeCloseTo(1);

    expect(getVal('r4')).toBeCloseTo(-2);
    expect(getVal('r5')).toBeCloseTo(-2);
    expect(getVal('r6')).toBeCloseTo(5);
    expect(getVal('r8')).toBeCloseTo(13);

    const eye3 = getVal('r9') as MatrixValue;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        expect(eye3.data[r * 3 + c]).toBeCloseTo(r === c ? 1 : 0);
      }
    }

    expect(getVal('r11')).toBeCloseTo(120);
    expect(getVal('r12')).toBeCloseTo(1 / 2 + 1 / 3 + 1 / 4 + 1 / 5);
    expect(getVal('r13')).toEqual({ rows: 2, cols: 2, data: [7, 10, 15, 22] });
  });

  it('成分参照 A_{i, j}（1 始まり、動的添字、式への添字）', () => {
    const p = build([
      'A = \\begin{pmatrix} 10 & 20 & 30 \\\\ 40 & 50 & 60 \\end{pmatrix}',
      'A_{1, 2}',
      'A_{2, 3}',
      '\\sum_{i=1}^{2} A_{i, i}',
      '(A^{\\top})_{3, 2}',
      'A_{3, 1}',
    ]);
    const val = (id: string) => {
      const r = p.results.get(id);
      expect(r?.status).toBe('value');
      return r?.status === 'value' ? r.values[0] : NaN;
    };
    expect(val('r1')).toBe(20);
    expect(val('r2')).toBe(60);
    expect(val('r3')).toBe(60);
    expect(val('r4')).toBe(60);
    expect(val('r5')).toBeNaN();
  });

  it('非正方・異サイズのコンパイル時エラー', () => {
    const p = build([
      'A = \\begin{pmatrix} 1 & 2 & 3 \\\\ 4 & 5 & 6 \\end{pmatrix}',
      'B = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}',
      'A + B',
      'A B',
      'A^{-1}',
      '|A|',
      '\\det(A)',
      '\\operatorname{tr}(A)',
      '(1, 2) + (1, 2)^{\\top}',
    ]);
    for (let i = 2; i <= 8; i++) {
      expect(p.results.get(`r${i}`)?.status).toBe('error');
    }
  });

  it('列ベクトルの媒介変数表示・長さ・GPU シェーダー（mat2 / mat3）', () => {
    const p2d = build([
      'R = \\begin{pmatrix} 0 & -1 \\\\ 1 & 0 \\end{pmatrix}',
      'R (\\cos s, \\sin s)^{\\top} \\operatorname{for} 0 \\le s \\le 2\\pi',
      '(x, y) R^{-1} (x, y)^{\\top} = 1',
      'R (x, y)^{\\top}',
    ]);
    expect(p2d.results.get('r1')?.status).toBe('plot');
    const curve = p2d.plots.find((pl) => pl.rowId === 'r1');
    expect(curve?.kind).toBe('parametric');
    if (curve?.kind === 'parametric') {
      expect(curve.fns[0](0, 0, [0])).toBeCloseTo(0);
      expect(curve.fns[1](0, 0, [0])).toBeCloseTo(1);
    }

    // 2D 陰関数が GPU シェーダー（mat2 / p_inv2）で生成される
    const imp = p2d.plots.find((pl) => pl.rowId === 'r2');
    expect(imp?.kind).toBe('implicit');
    if (imp?.kind === 'implicit') {
      expect(imp.gpuShader).toBeTruthy();
      expect(imp.gpuShader).toContain('mat2');
      expect(imp.gpuShader).toContain('p_inv2');
    }

    // 2D 色マッピングも GPU シェーダーで生成される
    expect(p2d.shader).toBeTruthy();
    expect(p2d.shader).toContain('mat2');

    // 3D 陰関数が GPU シェーダー（mat3）で生成される
    const p3d = build(
      [
        'M = \\begin{pmatrix} 2 & 0 & 0 \\\\ 0 & 1 & 0 \\\\ 0 & 0 & 3 \\end{pmatrix}',
        '(x, y, z) M (x, y, z)^{\\top} = 1',
      ],
      { space: true },
    );
    const imp3 = p3d.plots.find((pl) => pl.rowId === 'r1');
    expect(imp3?.kind).toBe('implicit3d');
    if (imp3?.kind === 'implicit3d') {
      expect(imp3.shader).toBeTruthy();
      expect(imp3.shader).toContain('mat3');
    }
  });

  it('行列を引数・戻り値に取る関数・where・列ベクトルノルム・4×4 GPU シェーダー', () => {
    const p = build([
      'f(M) = M + M^{\\top}',
      'A = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}',
      'f(A)',
      'A_{1, 2} \\operatorname{where} A = \\begin{pmatrix} 7 & 8 \\\\ 9 & 10 \\end{pmatrix}',
      '\\left|A (3, 4)^{\\top}\\right| \\operatorname{where} A = \\begin{pmatrix} 0 & -1 \\\\ 1 & 0 \\end{pmatrix}',
      'D = \\begin{pmatrix} 2 & 0 & 0 & 0 \\\\ 0 & 1 & 0 & 0 \\\\ 0 & 0 & 1 & 0 \\\\ 0 & 0 & 0 & 1 \\end{pmatrix}',
      '\\det(D^{-1}) + x^2 + y^2 = 1',
      '(0.5 + 0.4 \\sin(v_1), 0.5 + 0.4 \\cos(v_2), 0.7) \\operatorname{where} v = \\begin{pmatrix} 0 & -1 \\\\ 1 & 0 \\end{pmatrix} (x, y)^{\\top}',
    ]);
    const r2 = p.results.get('r2');
    expect(r2?.status).toBe('value');
    if (r2?.status === 'value') expect(r2.values[0]).toEqual({ rows: 2, cols: 2, data: [2, 5, 5, 8] });

    const r3 = p.results.get('r3');
    expect(r3?.status).toBe('value');
    if (r3?.status === 'value') expect(r3.values[0]).toBe(8);

    const r4 = p.results.get('r4');
    expect(r4?.status).toBe('value');
    if (r4?.status === 'value') expect(r4.values[0]).toBeCloseTo(5);

    const imp4 = p.plots.find((pl) => pl.rowId === 'r6');
    expect(imp4?.kind).toBe('implicit');
    if (imp4?.kind === 'implicit') {
      expect(imp4.gpuShader).toBeTruthy();
      expect(imp4.gpuShader).toContain('mat4');
      expect(imp4.gpuShader).toContain('p_inv4');
      expect(imp4.gpuShader).toContain('determinant(');
    }

    expect(p.results.get('r7')?.status).toBe('plot');
    expect(p.shader).toBeTruthy();
  });
});
