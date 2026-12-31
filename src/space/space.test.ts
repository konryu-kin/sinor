import { describe, expect, it } from 'vitest';
import { clock } from '../engine/compiler';
import { buildProgram, evalPlotStyle, parseExportVarName, rgbTupleToHex, type ExportBinding, type Program, type Row } from '../engine/program';
import { parseProject } from '../project';
import {
  DEFAULT_FOV,
  DEFAULT_VIEW_3D,
  curvePolylines,
  eyeOf,
  invert4,
  MAX_FOV,
  MIN_FOV,
  multiply,
  parametricSurfaceMesh,
  project,
  resetView3DPose,
  sanitizeView3D,
  surfaceMesh,
  tickStep,
  viewProjection,
  viewProjection64,
} from './geometry';
import { buildScene, evalCameraOverride } from './scene';

const rows = (...latex: string[]): Row[] => latex.map((l, i) => ({ id: String(i), latex: l, color: '#ff0000' }));
const build3d = (...latex: string[]): Program => buildProgram([{ name: 'main', rows: rows(...latex) }], 'main', { space: true });
const build3dWithExports = (exports: ExportBinding[], ...latex: string[]): Program =>
  buildProgram([{ name: 'main', rows: rows(...latex), exports }], 'main', { space: true });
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
    expect(last(p, 2)).toMatchObject({ status: 'plot', message: '空間曲線（0 ≤ s ≤ 2π）', visual: 'curve3d' });
    // 点列は全部の点を描く
    const q = build3d('P_{n}=\\left(0,0,0\\right),\\left(1,1,1\\right)');
    expect(q.plots.map((r) => r.kind)).toEqual(['point', 'point']);
  });

  it('z は予約されていて定義できない。陰関数・不等式は 3D GPU 描画になる', () => {
    expect(last(build3d('z=3'), 1).status).toBe('plot');
    expect(last(build3d('x^{2}+y^{2}=1'), 1)).toMatchObject({ status: 'plot', message: '陰関数曲面', visual: 'surface' });
    // 2次元では z は普通の名前
    const p2 = buildProgram([{ name: 'main', rows: rows('z=3', 'z+1') }], 'main');
    expect(p2.results.get('1')).toMatchObject({ status: 'value', values: [4] });
  });

  it('3次元の陰関数曲面・不等式立体・for 条件クリップ・t アニメーション', () => {
    const p = build3d(
      'x^{2}+y^{2}+z^{2}=9',
      'x^{2}+y^{2}+z^{2}\\le9',
      '1\\le x^{2}+y^{2}+z^{2}\\le4',
      '\\sin\\left(x+t\\right)+\\sin y+\\sin z=0\\operatorname{for}z\\ge0',
    );
    expect(p.plots.map((q) => q.kind)).toEqual(['implicit3d', 'implicit3d', 'implicit3d', 'implicit3d']);
    expect(p.animated).toBe(true);
    expect(p.results.get('0')).toMatchObject({ status: 'plot', visual: 'surface' });
    expect(p.results.get('1')).toMatchObject({ status: 'plot', visual: 'solid' });
    expect(p.results.get('2')).toMatchObject({ status: 'plot', visual: 'solid' });
    expect(p.results.get('3')).toMatchObject({ status: 'plot', visual: 'surface' });
    const { scene } = buildScene(p, { range: 5, t: 0 });
    expect(scene.implicits?.length).toBe(4);
    expect(scene.implicits?.[0].shader).toContain('gl_FragDepth');
    expect(scene.implicits?.[0].shader).toContain('const vec3 dirs[14]');
    expect(scene.implicits?.[0].shader).toContain('f0 * f1 <= 0.0 && p_in(q) >= 0.0');
    expect(scene.implicits?.[1].shader).toContain('p_in');
    expect(scene.implicits?.[1].shader).toContain('const vec3 dirs[14]');
    expect(scene.implicits?.[3].shader).toContain('u_t');
  });

  it('行スタイル数式（表面色・不透明度・点群色/サイズ・where/for スコープ）・3D ボリューム・光源/背景 export', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: '0', latex: 'L=\\left(\\cos t,\\sin t,1\\right)', color: '#ff0000' },
            { id: '1', latex: 'B=\\left(0.1,0.12,0.2\\right)', color: '#ff0000' },
            {
              id: '2',
              latex: 'x^{2}+y^{2}+z^{2}=9',
              color: '#399ee6',
              style: { colorExpr: '\\left(0.5+0.5\\sin x,0.7,0.9\\right)', colorSpace: 'hsv', opacityExpr: '0.8' },
            },
            {
              id: '3',
              latex: 'z=\\sin\\left(x+y\\right)',
              color: '#2e9e7c',
              style: { colorExpr: '\\left(0.2,0.5+0.5\\cos z,0.8\\right)' },
            },
            {
              id: '4',
              latex: '\\left(\\cos k,\\sin k,k/10\\right)\n\\operatorname{where}s=k/20\n\\operatorname{for}k=1,2,\\ldots,20',
              color: '#e8833a',
              style: { colorExpr: '\\left(s,0.8,1\\right)', colorSpace: 'hsv', pointSizeExpr: '2+6s' },
            },
            {
              id: '5',
              latex: '\\exp\\left(-\\left(x^{2}+y^{2}+z^{2}\\right)/4\\right)',
              color: '#a37acc',
            },
          ],
          exports: [
            { target: 'lightDir', varName: 'L' },
            { target: 'bgColor', varName: 'B' },
          ],
        },
      ],
      'main',
      { space: true },
    );
    expect(p.exportErrors.size).toBe(0);
    expect(p.styleErrors.size).toBe(0);
    expect(p.animated).toBe(true);
    expect(p.plots.map((q) => q.kind)).toEqual(['point', 'point', 'implicit3d', 'surface', 'point-cloud', 'volume3d']);
    const { scene } = buildScene(p, { range: 5, t: 0 });
    expect(scene.implicits?.[0].shader).toContain('p_hsv');
    expect(scene.implicits?.[0].shader).toContain('p_surfOpacity');
    // 定数の不透明度 0.8 はシェーダーに埋め込まれず uniform（scene.implicits[0].opacity）で渡る
    expect(scene.implicits?.[0].opacity).toBeCloseTo(0.8);
    expect(scene.implicits?.[0].shader).toContain('return uOpacity;');
    // z=sin(x+y) 自身の色数式だけがあり、他の行には影響しない
    expect(scene.surfaces[0].shader).toContain('p_surfColor');
    expect(scene.pointClouds?.[0].colors?.length).toBe(20 * 4);
    expect(scene.pointClouds?.[0].sizes?.length).toBe(20);
    expect(scene.pointClouds?.[0].sizes?.[19]).toBeCloseTo(8);
    expect(scene.volumes?.length).toBe(1);
    const ov = evalCameraOverride(p, 0)!;
    expect(ov.lightDir).toEqual([1, 0, 1]);
    expect(ov.bgColor).toEqual([0.1, 0.12, 0.2]);

    // 4 成分 RGBA の bgColor export（透明度つき）も受け付ける
    const p4 = buildProgram(
      [
        {
          name: 'main',
          exports: [{ target: 'bgColor', varName: 'B' }],
          rows: [{ id: '1', latex: 'B=\\left(0.1,0.2,0.3,0.4\\right)', color: '#a37acc' }],
        },
      ],
      'main',
      { space: true },
    );
    expect(p4.exportErrors.size).toBe(0);
    expect(evalCameraOverride(p4, 0)?.bgColor).toEqual([0.1, 0.2, 0.3, 0.4]);

    // HSV（3 成分 / 4 成分）の bgColor export も RGB へ変換される
    const pHsv = buildProgram(
      [
        {
          name: 'main',
          exports: [{ target: 'bgColor', varName: 'B', space: 'hsv' }],
          rows: [{ id: '1', latex: 'B=\\left(0,1,1,0.5\\right)', color: '#a37acc' }],
        },
      ],
      'main',
      { space: true },
    );
    expect(pHsv.exportErrors.size).toBe(0);
    expect(evalCameraOverride(pHsv, 0)?.bgColor).toEqual([1, 0, 0, 0.5]);
  });

  it('スタイル数式に構文エラーや未定義変数があると styleErrors に記録される', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [{ id: '0', latex: 'y=x', color: '#399ee6', style: { colorExpr: 'unknownVar' } }],
        },
      ],
      'main',
    );
    expect(p.styleErrors.has('0')).toBe(true);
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

  it('x = f(y, z) と y = f(x, z) の曲面と for 条件クリップ', () => {
    const p = build3d('x=y^{2}+z^{2}', 'y=\\sin\\left(x\\right)\\operatorname{for}x^{2}+z^{2}\\le4');
    expect(p.plots.map((q) => (q.kind === 'surface' ? q.axis : q.kind))).toEqual(['x', 'y']);
    const { scene } = buildScene(p, { range: 5, t: 0, resolution: 8, clip: false });
    expect(scene.surfaces.length).toBe(2);
    // clip: false だと span=10 の広いグリッドでサンプルされる（axis='x' は fn(NaN, y, [z])）
    const unclipped = surfaceMesh((_x, y, a) => y + a[0], 1, 4, 'x', 10);
    expect(Math.max(...Array.from(unclipped.positions))).toBeGreaterThan(9);
  });

  it('2変数媒介変数曲面 (x, y, z) for u, v', () => {
    const p = build3d('\\left(\\cos u\\sin v,\\sin u\\sin v,\\cos v\\right)\\operatorname{for}0\\le u\\le2\\pi,0\\le v\\le\\pi');
    expect(p.plots.map((q) => q.kind)).toEqual(['parametric-surface']);
    expect(last(p, 1)).toMatchObject({ status: 'plot', message: '媒介変数曲面（u, v）' });
    const { scene } = buildScene(p, { range: 2, t: 0, resolution: 10 });
    expect(scene.surfaces.length).toBe(1);
    expect(scene.surfaces[0].mesh.indices.length).toBeGreaterThan(0);

    const m = parametricSurfaceMesh(
      [(_x, _y, a) => a[0], (_x, _y, a) => a[1], () => 0],
      [
        { loFn: () => -1, hiFn: () => 1 },
        { loFn: () => -1, hiFn: () => 1 },
      ],
      1,
      4,
      4,
    );
    expect(m.indices.length).toBe(16 * 6);
    // 平面 z = 0 の法線は (0, 0, ±1)
    expect(Math.abs(m.normals[2])).toBeCloseTo(1);
  });

  it('3D 大量点群 (for k = 1, ..., 100)', () => {
    const p = build3d('\\left(\\cos k,\\sin k,k/50\\right)\\operatorname{for}k=1,2,\\ldots,100');
    expect(p.plots.map((q) => q.kind)).toEqual(['point-cloud']);
    const { scene } = buildScene(p, { range: 5, t: 0 });
    expect(scene.pointClouds?.length).toBe(1);
    expect(scene.pointClouds?.[0].count).toBe(100);
  });

  it('平行投影と注視点パン、および invert4 の逆行列精度', () => {
    const view = { yaw: 0, pitch: 0.3, range: 5, target: [1, 2, 0] as [number, number, number], ortho: true };
    // target が正規化座標 (0.2, 0.4, 0) で画面中央に写る
    const mOrtho = viewProjection(view, 1.5);
    const s = project(mOrtho, [0.2, 0.4, 0], 300, 200)!;
    expect(s[0]).toBeCloseTo(150);
    expect(s[1]).toBeCloseTo(100);
    for (const m of [mOrtho, viewProjection({ yaw: 0.5, pitch: 0.4, range: 5 }, 1.6)]) {
      const id = multiply(m, invert4(m));
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          expect(id[c * 4 + r]).toBeCloseTo(r === c ? 1 : 0, 4);
        }
      }
    }
  });

  it('真上 (pitch = π/2) でも yaw に応じて回転でき、固定されない', () => {
    const m0 = viewProjection({ yaw: 0, pitch: Math.PI / 2, range: 5 }, 1);
    const m1 = viewProjection({ yaw: Math.PI / 2, pitch: Math.PI / 2, range: 5 }, 1);
    const p0 = project(m0, [0.5, 0, 0], 200, 200)!;
    const p1 = project(m1, [0.5, 0, 0], 200, 200)!;
    // yaw が 90° 回ると、(0.5, 0, 0) の投影位置も 90° 回転する
    expect(Math.hypot(p0[0] - p1[0], p0[1] - p1[1])).toBeGreaterThan(10);
  });

  it('画角 (fov) は範囲が検証され、透視投影の倍率に反映される', () => {
    expect(MIN_FOV).toBeLessThan(DEFAULT_FOV);
    expect(DEFAULT_FOV).toBeLessThan(MAX_FOV);
    expect(sanitizeView3D({ fov: 1.0 }).fov).toBeCloseTo(1.0);
    expect(sanitizeView3D({ fov: 0.01 }).fov).toBeUndefined();
    expect(sanitizeView3D({ fov: Math.PI }).fov).toBeUndefined();
    const narrow = viewProjection({ yaw: 0, pitch: 0, range: 5, fov: 0.35 }, 1);
    const wide = viewProjection({ yaw: 0, pitch: 0, range: 5, fov: 1.2 }, 1);
    const pn = project(narrow, [0, 0.5, 0], 200, 200)!;
    const pw = project(wide, [0, 0.5, 0], 200, 200)!;
    // 狭角（望遠）のほうが原点から大きく写る
    expect(Math.abs(pn[0] - 100)).toBeGreaterThan(Math.abs(pw[0] - 100));
  });
});

describe('export 欄（カメラ・表示範囲の変数バインディング）', () => {
  it('3D の camPos / camTarget / camFov / viewRange を評価し、t 依存なら animated にする', () => {
    const p = build3dWithExports(
      [
        { target: 'camPos', varName: 'C' },
        { target: 'camTarget', varName: 'T' },
        { target: 'camFov', varName: 'f' },
        { target: 'viewRange', varName: 'R' },
      ],
      'C=\\left(10\\cos t,10\\sin t,5\\right)',
      'T=\\left(0,0,1\\right)',
      'f=\\frac{\\pi}{3}',
      'R=5',
    );
    expect(p.exportErrors.size).toBe(0);
    expect(p.animated).toBe(true);
    const ov = evalCameraOverride(p, 0)!;
    expect(ov.range).toBe(5);
    expect(ov.fov).toBeCloseTo(Math.PI / 3);
    // evalCameraOverride はワールド座標を返し、eyeOf / targetOf が range で正規化する
    expect(ov.eye).toEqual([10, 0, 5]);
    expect(ov.target).toEqual([0, 0, 1]);
    const normEye = eyeOf({ yaw: 0, pitch: 0, range: 5 }, ov);
    expect(normEye[0]).toBeCloseTo(2);
    expect(normEye[1]).toBeCloseTo(0);
    expect(normEye[2]).toBeCloseTo(1);
  });

  it('無効化された export は無視され、型違い・未定義変数はエラーを返す', () => {
    const p = build3dWithExports(
      [
        { target: 'camPos', varName: 'a' },
        { target: 'viewRange', varName: 'missing' },
        { target: 'camFov', varName: 'f', enabled: false },
      ],
      'a=3',
      'f=1',
    );
    expect(p.exportErrors.has('camPos')).toBe(true);
    expect(p.exportErrors.has('viewRange')).toBe(true);
    expect(p.exportFns.has('camFov')).toBe(false);
  });

  it('parseExportVarName は単一の変数名のみ許可し、式や数値を拒否する', () => {
    expect(parseExportVarName('C')).toBe('C');
    expect(parseExportVarName('\\phi')).toBe('phi');
    expect(parseExportVarName('p_{1}')).toBe('p_{1}');
    expect(parseExportVarName('p_{cam}')).toBe('p_{cam}');
    expect(parseExportVarName('p_{\\mathrm{cam}}')).toBe('p_{cam}');
    expect(parseExportVarName('\\mathrm{cam}')).toBe('cam');
    expect(parseExportVarName('\\operatorname{cam}')).toBe('cam');
    expect(parseExportVarName('a+b')).toBeNull();
    expect(parseExportVarName('123')).toBeNull();
    expect(parseExportVarName('f\\left(x\\right)')).toBeNull();
    expect(parseExportVarName('')).toBeNull();
  });

  it('2D の viewCenter / viewScale バインディングとプロジェクト保存・復元', () => {
    const p2 = buildProgram(
      [
        {
          name: 'main',
          rows: rows('P=\\left(2,-3\\right)', 's=80'),
          exports: [
            { target: 'viewCenter', varName: 'P' },
            { target: 'viewScale', varName: 's' },
          ],
        },
      ],
      'main',
    );
    expect(p2.exportErrors.size).toBe(0);
    expect(p2.exportFns.get('viewCenter')?.map((fn) => fn(0, 0, []))).toEqual([2, -3]);
    expect(p2.exportFns.get('viewScale')?.[0](0, 0, [])).toBe(80);

    const parsed = parseProject(
      JSON.stringify({
        format: 'sinor',
        version: 2,
        name: 'test3d',
        active: 'main',
        view: { cx: 0, cy: 0, scale: 50 },
        files: [
          {
            name: 'main',
            dim: '3d',
            rows: [],
            exports: [{ target: 'camPos', varName: 'C' }, { target: 'camFov', varName: 'f', enabled: false }],
            view3d: { yaw: 1, pitch: 0.5, range: 8, target: [1, 2, 3], ortho: true, clip: false, showBox: false },
          },
        ],
      }),
    );
    expect(parsed.files[0].exports).toEqual([
      { target: 'camPos', varName: 'C' },
      { target: 'camFov', varName: 'f', enabled: false },
    ]);
    expect(sanitizeView3D(parsed.files[0].view3d)).toMatchObject({
      yaw: 1,
      pitch: 0.5,
      range: 8,
      target: [1, 2, 3],
      ortho: true,
      clip: false,
      showBox: false,
    });
  });

  it('4 成分 (r, g, b, a) のスタイル色数式は第 4 成分を不透明度として使う', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            {
              id: '0',
              latex: 'z=x+y',
              color: '#399ee6',
              style: { colorExpr: '\\left(0.2,0.5,0.8,0.25\\right)', opacityExpr: '0.9' },
            },
            {
              id: '1',
              latex: 'x^{2}+y^{2}+z^{2}=4',
              color: '#e8833a',
              style: { colorExpr: '\\left(0.5+0.5\\sin x,0.3,0.7,0.5+0.5\\cos y\\right)' },
            },
          ],
        },
      ],
      'main',
      { space: true },
    );
    expect(p.styleErrors.size).toBe(0);
    const surf = p.plots[0];
    expect(surf.styleFns?.color?.length).toBe(4);
    const st = evalPlotStyle(surf, 0, 0, []);
    expect(st.rgb[0]).toBeCloseTo(0.2);
    expect(st.rgb[1]).toBeCloseTo(0.5);
    expect(st.rgb[2]).toBeCloseTo(0.8);
    expect(st.opacity).toBeCloseTo(0.25);

    const imp = p.plots[1];
    expect(imp.kind).toBe('implicit3d');
    if (imp.kind === 'implicit3d') {
      expect(imp.shader).toContain('p_surfOpacity');
      expect(imp.shader).toContain('cos');
    }
  });

  it('未ロードのメディア参照は TypeError にならず読み込み中メッセージになる', () => {
    const rows: Row[] = [
      { id: '2', latex: '\\mathrm{bubble}\\left(x,y,t\\right)', color: '#399ee6' },
      { id: '3', latex: 'z=\\sin x+\\sin y', color: '#e8833a', style: { colorExpr: '\\mathrm{bubble}\\left(x,y,t\\right)' } },
    ];
    const pLoading = buildProgram([{ name: 'main', rows }], 'main', {
      space: true,
      pendingMedia: new Set(['bubble']),
    });
    expect(pLoading.results.get('2')).toMatchObject({
      status: 'unsupported',
      message: 'メディア "bubble" を読み込み中…',
    });
    expect(pLoading.styleErrors.get('3')).toBe('色の数式: メディア "bubble" を読み込み中…');

    const pMissing = buildProgram([{ name: 'main', rows }], 'main', { space: true });
    expect(pMissing.results.get('2')).toMatchObject({
      status: 'error',
      message: '"bubble" が定義されていません',
    });
  });

  it('for で t を指定したときスタイル数式の t は時間ではなく for 変数を使う', () => {
    const prevT = clock.t;
    clock.t = 999;
    try {
      const p = buildProgram(
        [
          {
            name: 'main',
            rows: [
              {
                id: '1',
                latex: '\\left(\\cos t,\\sin t,t\\right)\n\\operatorname{for}0\\le t\\le 2',
                color: '#000000',
                style: { colorExpr: '\\left(t/2,0,0\\right)' },
              },
            ],
          },
        ],
        'main',
        { space: true },
      );
      expect(p.animated).toBe(false);
      expect(p.styleErrors.size).toBe(0);
      const { scene } = buildScene(p, { range: 5, t: 999, curveSteps: 20 });
      expect(scene.lines.length).toBe(1);
      const colors = scene.lines[0].colors!;
      expect(colors).toBeDefined();
      expect(colors[0]).toBeLessThan(0.15);
      expect(colors[colors.length - 4]).toBeGreaterThan(0.85);
    } finally {
      clock.t = prevT;
    }
  });

  it('3D の 16 本以上の媒介変数曲線（parametric-batch）も描画される', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            {
              id: '1',
              latex: '\\left(\\cos s+2\\cos 2s,\\sin s-2\\sin 2s,\\sin 3s\\right)+\\left(u/2,0,0\\right)\n\\operatorname{for}0\\le s\\le 2\\pi\n\\operatorname{for}u=1,2,\\ldots,30',
              color: '#a37acc',
              style: { colorExpr: '\\left(u/30,0.8,1\\right)', colorSpace: 'hsv' },
            },
          ],
        },
      ],
      'main',
      { space: true },
    );
    expect(p.styleErrors.size).toBe(0);
    expect(p.results.get('1')).toMatchObject({ status: 'plot', message: '空間曲線 × 30', visual: 'curve3d' });
    expect(p.plots[0].kind).toBe('parametric-batch');
    const { scene } = buildScene(p, { range: 5, t: 0, curveSteps: 40 });
    expect(scene.lines.length).toBe(1);
    expect(scene.lines[0].segments?.length).toBe(30);
    expect(scene.lines[0].segments?.[0].colors).toBeDefined();
    expect(scene.lines[0].segments?.[29].colors).toBeDefined();
  });

  it('styleColors が定数色・4 成分色・座標/変数依存色を正しく分類する（非表示行も含む）', () => {
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            {
              id: 'const',
              latex: 'x^{2}+y^{2}+z^{2}=4',
              color: '#a37acc',
              hidden: true,
              style: { colorExpr: '\\left(0.92,0.72,0.38\\right)' },
            },
            {
              id: 'alphaOnly',
              latex: 'z=\\sin x',
              color: '#399ee6',
              style: { colorExpr: '\\left(0.25,0.65,0.95,0.45+0.45\\sin x\\right)' },
            },
            {
              id: 'variesParam',
              latex: '\\left(\\cos s,\\sin s,s\\right)\\operatorname{for}0\\le s\\le2\\pi',
              color: '#e8833a',
              style: { colorExpr: '\\left(\\frac{s}{2\\pi},0.8,1\\right)', colorSpace: 'hsv' },
            },
          ],
        },
      ],
      'main',
      { space: true },
    );
    const c = p.styleColors.get('const')!;
    expect(c.varies).toBe(false);
    expect(rgbTupleToHex([c.fns![0](0, 0, []), c.fns![1](0, 0, []), c.fns![2](0, 0, [])])).toBe('#ebb861');

    const a = p.styleColors.get('alphaOnly')!;
    expect(a.varies).toBe(false);
    expect(a.dim).toBe(4);
    expect(rgbTupleToHex([a.fns![0](0, 0, []), a.fns![1](0, 0, []), a.fns![2](0, 0, [])])).toBe('#40a6f2');

    const v = p.styleColors.get('variesParam')!;
    expect(v.varies).toBe(true);
  });

  it('定数の 4 次元タプルも 3D ボリューム（色+密度）として解釈され、値への切替もできる', () => {
    const p = build3d('\\left(1,0.5,0.2,0.3\\right)');
    expect(p.results.get('0')).toMatchObject({
      status: 'plot',
      message: '色+密度: (R, G, B, A)',
      interpret: 'volume-rgb',
    });
    expect(p.plots[0].kind).toBe('volume3d');
    const { scene } = buildScene(p, { range: 5, t: 0 });
    expect(scene.volumes?.length).toBe(1);

    const pVal = buildProgram(
      [{ name: 'main', rows: [{ id: '0', latex: '\\left(1,0.5,0.2,0.3\\right)', color: '#399ee6', interpret: 'value' }] }],
      'main',
      { space: true },
    );
    expect(pVal.results.get('0')).toMatchObject({ status: 'value' });
    expect(pVal.plots).toEqual([]);
  });

  it('3D の点形状・線種・合成モード・品質設定が正しく引き継がれる', () => {
    const v = sanitizeView3D({ cullBack: true, rayQuality: 1.5, surfaceRes: 200, adaptiveQuality: false });
    expect(v.cullBack).toBe(true);
    expect(v.rayQuality).toBe(1.5);
    expect(v.surfaceRes).toBe(200);
    expect(v.adaptiveQuality).toBe(false);
    const vClamp = sanitizeView3D({ rayQuality: 99, surfaceRes: 9999 });
    expect(vClamp.rayQuality).toBe(2);
    expect(vClamp.surfaceRes).toBe(320);

    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            { id: 'pt', latex: '\\left(1,2,3\\right)', color: '#e65050', style: { pointShape: 'cross', blend: 'add' } },
            {
              id: 'ln',
              latex: '\\left(\\cos s,\\sin s,0\\right)\\operatorname{for}0\\le s\\le 2\\pi',
              color: '#399ee6',
              style: { dash: 'dashed', blend: 'screen' },
            },
            { id: 'sf', latex: 'z=x+y', color: '#2e9e7c', style: { blend: 'multiply' } },
          ],
        },
      ],
      'main',
      { space: true },
    );
    const { scene } = buildScene(p, { range: 5, t: 0, resolution: 16, curveSteps: 20 });
    expect(scene.points[0].shape).toBe('cross');
    expect(scene.points[0].blend).toBe('add');
    expect(scene.lines[0].dash).toBe('dashed');
    expect(scene.lines[0].blend).toBe('screen');
    expect(scene.surfaces[0].blend).toBe('multiply');
  });

  it('resetView3DPose は表示・品質・背景色・投影・画角を維持して向き・注視点・範囲だけ戻す', () => {
    const custom = {
      ...DEFAULT_VIEW_3D,
      yaw: 1.2,
      pitch: -0.3,
      range: 12,
      target: [1, 2, 3] as [number, number, number],
      fov: 0.9,
      ortho: true,
      clip: false,
      showBox: false,
      showAxes: false,
      showGrid: false,
      ao: false,
      shadows: true,
      cullBack: true,
      rayQuality: 1.5,
      surfaceRes: 200,
      adaptiveQuality: false,
      bgMode: 'dark' as const,
    };
    const next = resetView3DPose(custom);
    expect(next.yaw).toBe(DEFAULT_VIEW_3D.yaw);
    expect(next.pitch).toBe(DEFAULT_VIEW_3D.pitch);
    expect(next.range).toBe(DEFAULT_VIEW_3D.range);
    expect(next.target).toEqual([0, 0, 0]);
    expect(next.fov).toBe(0.9);
    expect(next.ortho).toBe(true);
    expect(next.clip).toBe(false);
    expect(next.showBox).toBe(false);
    expect(next.showAxes).toBe(false);
    expect(next.showGrid).toBe(false);
    expect(next.ao).toBe(false);
    expect(next.shadows).toBe(true);
    expect(next.cullBack).toBe(true);
    expect(next.rayQuality).toBe(1.5);
    expect(next.surfaceRes).toBe(200);
    expect(next.adaptiveQuality).toBe(false);
    expect(next.bgMode).toBe('dark');
  });

  it('viewProjection64 と invert4 は大きな target オフセットでも精度を保ち、3D シェーダーは発散/不連続対策を含む', () => {
    const view = { yaw: 0.7, pitch: 0.4, range: 0.001, target: [10, -5, 2] as [number, number, number] };
    const mvp64 = viewProjection64(view, 1.5);
    // float64 計算のまま target/range を投影したとき画面中央 (0, 0) に一致すること
    const tx = view.target[0] / view.range;
    const ty = view.target[1] / view.range;
    const tz = view.target[2] / view.range;
    const cx = mvp64[0] * tx + mvp64[4] * ty + mvp64[8] * tz + mvp64[12];
    const cy = mvp64[1] * tx + mvp64[5] * ty + mvp64[9] * tz + mvp64[13];
    const cw = mvp64[3] * tx + mvp64[7] * ty + mvp64[11] * tz + mvp64[15];
    expect(cx / cw).toBeCloseTo(0, 6);
    expect(cy / cw).toBeCloseTo(0, 6);
    const inv = invert4(mvp64);
    const id = multiply(new Float32Array(mvp64), inv);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        expect(id[c * 4 + r]).toBeCloseTo(r === c ? 1 : 0, 1);
      }
    }

    const pImp = build3d('\\frac{1}{x}-y=0');
    const imp = buildScene(pImp, { range: 5, t: 0 }).scene.implicits?.[0];
    expect(imp?.shader).toContain('abs(fEnd) <= max(1e-3, 0.25 * fMaxEnd)');
    expect(imp?.shader).toContain('any(isnan(g)) || any(isinf(g))');

    const vol = buildScene(
      buildProgram([{ name: 'main', rows: [{ id: '0', latex: '(0.5,0.2,0.8,0.3)', color: '#fff', interpret: 'volume-rgb' }] }], 'main', { space: true }),
      { range: 5, t: 0 },
    ).scene.volumes?.[0];
    expect(vol?.shader).toContain('any(isinf(col))');
    expect(vol?.shader).toContain('float jitter = fract(sin(');
  });
});
