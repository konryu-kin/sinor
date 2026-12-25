import { describe, expect, it } from 'vitest';
import { buildProgram, type Program, type Row } from '../engine/program';
import { curvePolylines, eyeOf, project, surfaceMesh, tickStep, viewProjection } from './geometry';
import { buildScene } from './scene';

const rows = (...latex: string[]): Row[] => latex.map((l, i) => ({ id: String(i), latex: l, color: '#ff0000' }));
const build3d = (...latex: string[]): Program => buildProgram([{ name: 'main', rows: rows(...latex) }], 'main', { space: true });
const last = (p: Program, n: number) => p.results.get(String(n - 1))!;

describe('3次元のプログラム', () => {
  it('z = f(x, y) と、x, y の式は曲面', () => {
    for (const l of ['z=x^{2}+y^{2}', 'x^{2}+y^{2}=z', 'xy']) {
      const p = build3d(l);
      expect(p.plots.map((q) => q.kind)).toEqual(['surface']);
      const plot = p.plots[0];
      if (plot.kind === 'surface') expect(plot.fn(1, 2, [])).toBe(l === 'xy' ? 2 : 5);
    }
  });

  it('点と空間曲線', () => {
    const p = build3d('P=\\left(1,2,3\\right)', '\\left(\\cos s,\\sin s,s\\right)\\operatorname{for}0\\le s\\le2\\pi');
    expect(p.plots.map((q) => q.kind)).toEqual(['point', 'parametric']);
    expect(last(p, 2)).toEqual({ status: 'plot', message: '空間曲線（0 ≤ s ≤ 2π）' });
    // 点列は全部の点を描く
    const q = build3d('P_{n}=\\left(0,0,0\\right),\\left(1,1,1\\right)');
    expect(q.plots.map((r) => r.kind)).toEqual(['point', 'point']);
  });

  it('z は予約されていて定義できない。描けない式は案内を出す', () => {
    expect(last(build3d('z=3'), 1).status).toBe('plot');
    expect(last(build3d('x^{2}+y^{2}=1'), 1).status).toBe('unsupported');
    // 2次元では z は普通の名前
    const p2 = buildProgram([{ name: 'main', rows: rows('z=3', 'z+1') }], 'main');
    expect(p2.results.get('1')).toMatchObject({ status: 'value', values: [4] });
  });

  it('定義や値は 2次元と同じ', () => {
    const p = build3d('f\\left(x\\right)=x^{2}', 'f\\left(3\\right)');
    expect(last(p, 2)).toEqual({ status: 'value', values: [9] });
  });

  it('t で動く曲面', () => {
    const p = build3d('z=\\sin\\left(x-t\\right)');
    expect(p.animated).toBe(true);
  });
});

describe('3次元の幾何', () => {
  it('曲面の網目: 値のない所は三角形を作らない', () => {
    const full = surfaceMesh((x, y) => x + y, 1, 4);
    expect(full.positions.length).toBe(25 * 3);
    expect(full.indices.length).toBe(16 * 6);
    // x < 0 では値がない（sqrt）
    const half = surfaceMesh((x) => Math.sqrt(x), 1, 4);
    expect(half.indices.length).toBe(8 * 6);
  });

  it('曲面の法線は傾きに垂直', () => {
    const m = surfaceMesh((x) => x, 1, 2);
    // z = x の法線は (-1, 0, 1)/√2
    expect(m.normals[0]).toBeCloseTo(-Math.SQRT1_2);
    expect(m.normals[2]).toBeCloseTo(Math.SQRT1_2);
  });

  it('空間曲線は値のない所で切れる', () => {
    const lines = curvePolylines([(_x, _y, a) => a[0], (_x, _y, a) => (Math.abs(a[0]) < 0.3 ? NaN : 0)], -1, 1, 1, 10);
    expect(lines.length).toBe(2);
  });

  it('原点は画面の中央に写る', () => {
    const view = { yaw: 0.3, pitch: 0.4, range: 5 };
    const s = project(viewProjection(view, 1.5), [0, 0, 0], 300, 200)!;
    expect(s[0]).toBeCloseTo(150);
    expect(s[1]).toBeCloseTo(100);
    expect(Math.hypot(...eyeOf(view))).toBeCloseTo(6.4);
  });

  it('目盛りの間隔', () => {
    expect(tickStep(5)).toBe(2);
    expect(tickStep(1)).toBe(0.2);
    expect(tickStep(100)).toBe(20);
  });

  it('プログラムから図形を作る', () => {
    const { scene } = buildScene(build3d('z=0', '\\left(1,2,3\\right)', '\\left(s,0,0\\right)\\operatorname{for}0\\le s\\le1'), { range: 5, t: 0, resolution: 10 });
    expect(scene.surfaces.length).toBe(1);
    expect(scene.points[0].p).toEqual([0.2, 0.4, 0.6]);
    expect(scene.lines.length).toBe(1);
  });
});
