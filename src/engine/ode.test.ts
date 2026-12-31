import { describe, expect, it } from 'vitest';
import { OdeSolver } from './ode';
import { buildProgram, type ComplexValue, type Row } from './program';

const build = (latexes: string[], opts?: { space?: boolean }) =>
  buildProgram(
    [{ name: 'main', rows: latexes.map((latex, i): Row => ({ id: `r${i}`, latex, color: '#000', hidden: false })) }],
    'main',
    opts,
  );

describe('1 階 ODE（常微分方程式）', () => {
  it('スカラー 1 階 ODE（dS/dt、d/dt S、順不同、負方向 t < t0、非ゼロ初期時刻）', () => {
    const p = build([
      '\\frac{dS}{dt} = S\nS(0) = 1',
      'S(1)',
      'S(-1)',
      'Q(1) = 2\n\\frac{d}{dt} Q = 3',
      'Q(4)',
      'Q(0)',
    ]);
    expect(p.results.get('r0')).toEqual({ status: 'definition', message: '1階 ODE: S(t)（初期値 t = 0）' });
    const r1 = p.results.get('r1');
    expect(r1?.status).toBe('value');
    if (r1?.status === 'value') expect(r1.values[0]).toBeCloseTo(Math.E, 5);

    const r2 = p.results.get('r2');
    expect(r2?.status).toBe('value');
    if (r2?.status === 'value') expect(r2.values[0]).toBeCloseTo(1 / Math.E, 5);

    const r4 = p.results.get('r4');
    expect(r4?.status).toBe('value');
    if (r4?.status === 'value') expect(r4.values[0]).toBeCloseTo(11, 5);

    const r5 = p.results.get('r5');
    expect(r5?.status).toBe('value');
    if (r5?.status === 'value') expect(r5.values[0]).toBeCloseTo(-1, 5);
  });

  it('連立 1 階 ODE（単振動 + 軌道曲線 + 陽関数グラフ）', () => {
    const p = build([
      '\\frac{du}{dt} = v\n\\frac{dv}{dt} = -u\nu(0) = 1\nv(0) = 0',
      'u(\\pi/2)',
      'v(\\pi/2)',
      'u(\\pi)',
      '(u(s), v(s)) \\operatorname{for} 0 \\le s \\le 2\\pi',
      'y = u(x)',
    ]);
    expect(p.results.get('r0')).toEqual({ status: 'definition', message: '連立 1階 ODE: u(t), v(t)（初期値 t = 0）' });
    const val = (id: string) => {
      const r = p.results.get(id);
      expect(r?.status).toBe('value');
      return r?.status === 'value' ? (r.values[0] as number) : NaN;
    };
    expect(val('r1')).toBeCloseTo(0, 4);
    expect(val('r2')).toBeCloseTo(-1, 4);
    expect(val('r3')).toBeCloseTo(-1, 4);

    const curve = p.plots.find((pl) => pl.rowId === 'r4');
    expect(curve?.kind).toBe('parametric');
    if (curve?.kind === 'parametric') {
      expect(curve.fns[0](0, 0, [Math.PI])).toBeCloseTo(-1, 4);
      expect(curve.fns[1](0, 0, [Math.PI])).toBeCloseTo(0, 4);
    }

    const expY = p.plots.find((pl) => pl.rowId === 'r5');
    expect(expY?.kind).toBe('explicit-y');
    if (expY?.kind === 'explicit-y') {
      expect(expY.fn(0, 0, [])).toBeCloseTo(1, 5);
      expect(expY.fn(Math.PI, 0, [])).toBeCloseTo(-1, 5);
    }
  });

  it('行列・タプル・複素数状態の 1 階 ODE（dS/dt = A S、dP/dt = (-P_2, P_1)、dz/dt = i z）', () => {
    const p = build([
      'A = \\begin{pmatrix} 0 & -1 \\\\ 1 & 0 \\end{pmatrix}',
      '\\frac{dS}{dt} = A S\nS(0) = (1, 0)^{\\top}',
      'S(\\pi/2)',
      'S(s) \\operatorname{for} 0 \\le s \\le 2\\pi',
      '\\frac{dP}{dt} = (-p_2, p_1) \\operatorname{where} (p_1, p_2) = P\nP(0) = (1, 0)',
      'P(\\pi/2)',
      '\\frac{dw}{dt} = i w\nw(0) = 1',
      'w(\\pi/2)',
    ]);

    // 行列線形系 S(π/2) = (0, 1)^⊤（点として描ける）
    const sPt = p.plots.find((pl) => pl.rowId === 'r2');
    expect(sPt?.kind).toBe('point');
    if (sPt?.kind === 'point') {
      expect(sPt.fns[0](0, 0, [])).toBeCloseTo(0, 4);
      expect(sPt.fns[1](0, 0, [])).toBeCloseTo(1, 4);
    }
    const sCurve = p.plots.find((pl) => pl.rowId === 'r3');
    expect(sCurve?.kind).toBe('parametric');

    // タプル状態 P(π/2) = (0, 1)
    const pPt = p.plots.find((pl) => pl.rowId === 'r5');
    expect(pPt?.kind).toBe('point');
    if (pPt?.kind === 'point') {
      expect(pPt.fns[0](0, 0, [])).toBeCloseTo(0, 4);
      expect(pPt.fns[1](0, 0, [])).toBeCloseTo(1, 4);
    }

    // 複素数状態 w(π/2) = i
    const r7 = p.results.get('r7');
    expect(r7?.status).toBe('value');
    if (r7?.status === 'value') {
      const c = r7.values[0] as ComplexValue;
      expect(c.re).toBeCloseTo(0, 4);
      expect(c.im).toBeCloseTo(1, 4);
    }
  });

  it('3D ローレンツ系（連立 1 階 ODE の空間曲線）', () => {
    const p = build(
      [
        '\\frac{du}{dt} = 10(v - u)\n\\frac{dv}{dt} = u(28 - w) - v\n\\frac{dw}{dt} = u v - \\frac{8}{3} w\nu(0) = 1\nv(0) = 1\nw(0) = 1',
        '(u(s), v(s), w(s)) \\operatorname{for} 0 \\le s \\le 10',
      ],
      { space: true },
    );
    expect(p.results.get('r0')?.status).toBe('definition');
    const curve = p.plots.find((pl) => pl.rowId === 'r1');
    expect(curve?.kind).toBe('parametric');
    if (curve?.kind === 'parametric') {
      const [ux, vy, wz] = curve.fns.map((f) => f(0, 0, [5]));
      expect(Number.isFinite(ux)).toBe(true);
      expect(Number.isFinite(vy)).toBe(true);
      expect(Number.isFinite(wz)).toBe(true);
    }
  });

  it('発散・NaN 到達時刻の記録と O(1) 打ち切り', () => {
    const p = build([
      '\\frac{dS}{dt} = S^2\nS(0) = 1',
      'S(0.5)',
      'S(2)',
    ]);
    const r1 = p.results.get('r1');
    expect(r1?.status).toBe('value');
    if (r1?.status === 'value') expect(r1.values[0]).toBeCloseTo(2, 4);

    const r2 = p.results.get('r2');
    expect(r2?.status).toBe('value');
    if (r2?.status === 'value') expect(r2.values[0]).toBeNaN();

    const solver = p.odeSolvers.get('r0');
    expect(solver).toBeTruthy();
    expect(solver!.divergedAt).not.toBeNull();
    expect(solver!.divergedAt!).toBeGreaterThan(0.95);
    expect(solver!.divergedAt!).toBeLessThan(1.1);
  });

  it('FRP usesLiveInput フラグ: t > t_rec は積分せず即 NaN', () => {
    let calls = 0;
    const solver = new OdeSolver(
      0,
      Float64Array.from([1]),
      [
        (_x, _y, a) => {
          calls++;
          return a[1];
        },
      ],
      { usesLiveInput: true },
    );
    solver.liveInputLimit = () => 1.0;
    expect(solver.evalComp(0, 0.5)).toBeCloseTo(Math.exp(0.5), 4);
    const callsBefore = calls;
    // t > t_rec は即 NaN（RHS を 1 回も呼ばない）
    expect(solver.evalComp(0, 5.0)).toBeNaN();
    expect(calls).toBe(callsBefore);
  });

  it('エラー検査（予約座標変数・2 階微分・初期値欠落・形不一致・x 依存右辺）', () => {
    const p2 = build([
      '\\frac{dx}{dt} = x\nx(0) = 1',
      '\\frac{d^2 u}{dt^2} = -u\nu(0) = 1',
      '\\frac{du}{dt} = v\n\\frac{dv}{dt} = -u\nu(0) = 1',
      '\\frac{dS}{dt} = (1, 2)\nS(0) = 1',
      '\\frac{dQ}{dt} = x Q\nQ(0) = 1',
    ]);
    for (let i = 0; i < 5; i++) {
      expect(p2.results.get(`r${i}`)?.status).toBe('error');
    }

    const p3 = build(['\\frac{dz}{dt} = z\nz(0) = 1'], { space: true });
    expect(p3.results.get('r0')?.status).toBe('error');
  });
});
