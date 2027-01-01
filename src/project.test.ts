import { describe, expect, it } from 'vitest';
import { evalConstTimeExpr } from './components/PlayBar';
import { buildProgram, PRELUDE } from './engine/program';
import {
  decodeHistory,
  encodeHistory,
  fileBase,
  nameFromFile,
  newProject,
  parseClipboardRows,
  parseProject,
  PRELUDE_ROWS,
  sanitizeProjectName,
  serializeClipboardRows,
  type Snapshot,
} from './project';

describe('プロジェクトの名前', () => {
  it('保存した名前を読み込む（日本語・空白も使える）', () => {
    const p = parseProject(JSON.stringify({ ...newProject(), name: '  春の 曲線  ' }));
    expect(p.name).toBe('春の 曲線');
  });

  it('名前のないファイルは、ファイル名から名前を付ける', () => {
    const { name: _, ...noName } = newProject();
    expect(parseProject(JSON.stringify(noName), 'spiral.sinor.json').name).toBe('spiral');
    expect(parseProject(JSON.stringify(noName), 'spiral.sinor (2).json').name).toBe('spiral');
    expect(parseProject(JSON.stringify(noName), 'untitled.sinor (1).json').name).toBe('');
    expect(parseProject(JSON.stringify(noName)).name).toBe('');
  });

  it('改行は除き、長すぎる名前は切る', () => {
    expect(sanitizeProjectName('a\nb')).toBe('ab');
    expect(sanitizeProjectName('x'.repeat(200)).length).toBe(80);
  });

  it('ファイル名に使えない記号は _ にする', () => {
    expect(fileBase('a/b:c?')).toBe('a_b_c_');
    expect(fileBase('')).toBe('untitled');
    expect(nameFromFile('my art.json')).toBe('my art');
  });

  it('行の解釈（interpret）を保存・復元し、不正な値は無視する', () => {
    const raw = {
      ...newProject(),
      files: [
        {
          name: 'main',
          rows: [
            { latex: '(1, 0, 0)', color: '#000', interpret: 'color-hsv' },
            { latex: '440', color: '#000', interpret: 'tone' },
            { latex: 'x', color: '#000', interpret: 'unknown-mode' },
          ],
        },
      ],
    };
    const p = parseProject(JSON.stringify(raw));
    expect(p.files[0].rows[0].interpret).toBe('color-hsv');
    expect(p.files[0].rows[1].interpret).toBe('tone');
    expect(p.files[0].rows[2].interpret).toBeUndefined();
  });

  it('tMax と tEnd を保存・復元し、不正な値は既定値に戻す', () => {
    const p1 = parseProject(JSON.stringify({ ...newProject(), tMax: 6.28, tEnd: 'stop' }));
    expect(p1.tMax).toBe(6.28);
    expect(p1.tEnd).toBe('stop');

    const p2 = parseProject(JSON.stringify({ ...newProject(), tMax: -5, tEnd: 'invalid' }));
    expect(p2.tMax).toBe(10);
    expect(p2.tEnd).toBe('loop');
  });

  it('行の color は #RGB / #RRGGBB のみ許可し不正な値はパレット色にフォールバックする', () => {
    const raw = {
      ...newProject(),
      files: [
        {
          name: 'main',
          rows: [
            { latex: 'x', color: '#12abEF' },
            { latex: 'y', color: 'red; background: url(evil)' },
          ],
        },
      ],
    };
    const p = parseProject(JSON.stringify(raw));
    expect(p.files[0].rows[0].color).toBe('#12abEF');
    expect(p.files[0].rows[1].color).toMatch(/^#[0-9a-fA-F]{6}$/);
  });

  it('history を定期キーフレーム＋行差分で圧縮・復元でき、破損した差分があっても次のキーフレームから復旧する', () => {
    const baseRows = Array.from({ length: 10 }, (_, i) => ({ latex: `y=${i}x`, color: '#399ee6' }));
    const history: Snapshot[] = [];
    for (let i = 0; i < 35; i++) {
      const rows = baseRows.map((r, j) => (j === 3 ? { ...r, latex: `y=${i}x+1` } : r));
      history.push({ time: 1000 + i * 100, file: 'main', rows, view: { cx: i, cy: 0, scale: 50 } });
    }
    // view だけ変わったコマ
    history.push({ time: 5000, file: 'main', rows: history[history.length - 1].rows, view: { cx: 99, cy: 1, scale: 80 } });

    const encoded = encodeHistory(history);
    // 圧縮後のサイズが元の全行保存よりずっと小さいこと
    expect(JSON.stringify(encoded).length).toBeLessThan(JSON.stringify(history).length / 3);
    // 先頭と 25 コマ後（index 26）がキーフレーム、view のみ変更の末尾は rows も patch もない
    expect(encoded[0].rows).toBeDefined();
    expect(encoded[26].rows).toBeDefined();
    expect(encoded[encoded.length - 1].rows).toBeUndefined();
    expect(encoded[encoded.length - 1].patch).toBeUndefined();
    // 完全に元通り復元できること
    expect(decodeHistory(encoded)).toEqual(history);

    // 途中の差分が壊れていても、次のキーフレーム（index 26）以降は無傷で復元されること
    const broken = encoded.map((e, i) => (i === 5 ? { time: e.time, patch: [999, 5] as [number, number] } : e));
    const recovered = decodeHistory(broken);
    expect(recovered.length).toBe(5 + (history.length - 26));
    expect(recovered[recovered.length - 1]).toEqual(history[history.length - 1]);
  });

  it('500 コマを超える履歴も上限で切り捨てられずに保存・復元できる', () => {
    const history: Snapshot[] = Array.from({ length: 650 }, (_, i) => ({
      time: 1000 + i * 100,
      file: 'main',
      rows: [{ latex: `y=x+${i}`, color: '#399ee6' }],
      view: { cx: 0, cy: 0, scale: 50 },
    }));
    const encoded = encodeHistory(history);
    const decoded = decodeHistory(encoded);
    expect(decoded.length).toBe(650);
    expect(decoded[0]).toEqual(history[0]);
    expect(decoded[649]).toEqual(history[649]);

    const parsed = parseProject(JSON.stringify({ ...newProject(), history: encoded }));
    expect(parsed.history.length).toBe(650);
  });

  it('history の時刻 t を差分圧縮・復元できる（t = 0 や省略時の継承も含む）', () => {
    const rows = [{ latex: 'y=\\sin(x+t)', color: '#399ee6' }];
    const history: Snapshot[] = [
      { time: 1000, file: 'main', rows, view: { cx: 0, cy: 0, scale: 50 }, t: 0 },
      { time: 2000, file: 'main', rows, view: { cx: 0, cy: 0, scale: 50 }, t: 0 },
      { time: 3000, file: 'main', rows, view: { cx: 0, cy: 0, scale: 50 }, t: 2.5 },
      { time: 4000, file: 'main', rows, view: { cx: 1, cy: 0, scale: 50 }, t: 2.5 },
      { time: 5000, file: 'main', rows, view: { cx: 1, cy: 0, scale: 50 }, t: 0 },
    ];
    const encoded = encodeHistory(history);
    expect(encoded[0].t).toBe(0);
    expect(encoded[1].t).toBeUndefined();
    expect(encoded[2].t).toBe(2.5);
    expect(encoded[3].t).toBeUndefined();
    expect(encoded[4].t).toBe(0);
    expect(decodeHistory(encoded)).toEqual(history);
  });

  it('history の graph・view3d・dim・import/export・描画設定を差分圧縮・復元できる', () => {
    const rows = [{ latex: 'z=\\sin(x)', color: '#399ee6' }];
    const g1 = { grid: true, minorGrid: true, axes: true, labels: true, background: 'auto' as const, colorMode: 'rgb' as const };
    const g2 = { ...g1, grid: false, minorGrid: false, background: 'dark' as const };
    const v3a = { yaw: -0.9, pitch: 0.45, range: 5, target: [0, 0, 0] as [number, number, number], ortho: false, clip: true, showBox: true, showAxes: true, showGrid: true, ao: true, shadows: false, cullBack: false, rayQuality: 1, surfaceRes: 120, adaptiveQuality: true };
    const v3b = { ...v3a, yaw: 0.5, showGrid: false, shadows: true };
    const history: Snapshot[] = [
      { time: 1000, file: 'main', rows, view: { cx: 0, cy: 0, scale: 50 }, t: 0, graph: g1, view3d: v3a, dim: '2d', imports: ['lib'], renderImports: [], liveInputs: ['pointer'], exports: [{ target: 'viewCenter', varName: 'C' }], step: 1, curveSteps: 1500, tolExp: null },
      { time: 2000, file: 'main', rows, view: { cx: 0, cy: 0, scale: 50 }, t: 0, graph: g2, view3d: v3b, dim: '3d', imports: [], renderImports: ['bg'], liveInputs: [], exports: [], step: 2, curveSteps: 3000, tolExp: -6 },
      { time: 3000, file: 'main', rows, view: { cx: 0, cy: 0, scale: 50 }, t: 0, graph: g2, view3d: v3b, dim: '3d', imports: [], renderImports: ['bg'], liveInputs: [], exports: [], step: 2, curveSteps: 3000, tolExp: null },
    ];
    const encoded = encodeHistory(history);
    expect(encoded[1].graph).toEqual(g2);
    expect(encoded[1].dim).toBe('3d');
    expect(encoded[1].imports).toEqual([]);
    expect(encoded[1].tolExp).toBe(-6);
    expect(encoded[2].graph).toBeUndefined();
    expect(encoded[2].imports).toBeUndefined();
    expect(encoded[2].tolExp).toBeNull();
    expect(decodeHistory(encoded)).toEqual(history);
  });

  it('標準ライブラリの全関数がエラーなく計算できる', () => {
    const prelude = { name: PRELUDE, rows: PRELUDE_ROWS() };
    const evalOne = (latex: string) => {
      const p = buildProgram([prelude, { name: 'main', rows: [{ id: 'm', latex, color: '#000' }] }], 'main');
      const r = p.results.get('m');
      if (!r || r.status !== 'value') throw new Error(JSON.stringify(r));
      return r.values[0] as number;
    };
    expect(evalOne('\\operatorname{atan}_{2}(1,0)')).toBeCloseTo(Math.PI / 2, 10);
    expect(evalOne('\\operatorname{fract}(2.75)')).toBeCloseTo(0.75, 10);
    const h1 = evalOne('\\operatorname{hash}(1)');
    expect(h1).toBeGreaterThanOrEqual(0);
    expect(h1).toBeLessThan(1);
    expect(evalOne('\\operatorname{hash}(1)')).toBe(h1);
    const h2 = evalOne('\\operatorname{hash}_{2}(3,5)');
    expect(h2).toBeGreaterThanOrEqual(0);
    expect(h2).toBeLessThan(1);
    expect(evalOne('\\operatorname{hash}_{2}(3,5)')).toBe(h2);
    expect(evalOne('\\operatorname{sech}(0)')).toBeCloseTo(1, 10);
    expect(evalOne('\\operatorname{csch}(1)')).toBeCloseTo(1 / Math.sinh(1), 10);
    expect(evalOne('\\operatorname{coth}(1)')).toBeCloseTo(1 / Math.tanh(1), 10);
    expect(evalOne('\\operatorname{arcsec}(2)')).toBeCloseTo(Math.PI / 3, 10);
    expect(evalOne('\\operatorname{arccsc}(2)')).toBeCloseTo(Math.PI / 6, 10);
    expect(evalOne('\\operatorname{arccot}(0)')).toBeCloseTo(Math.PI / 2, 10);
  });

  it('行やフォルダーをスタイル・解釈ごとクリップボード形式にシリアライズ＆復元できる', () => {
    const src = [
      { id: 'f1', latex: 'グループ', color: '#399ee6', kind: 'folder' as const, hidden: true },
      {
        id: 'e1',
        latex: 'x^{2}+y^{2}\\le4',
        color: '#ffffff',
        style: { width: 3, dash: 'dashed' as const, fillOpacity: 0.5, lineHidden: true },
        interpret: 'color-rgb' as const,
        inFolder: true,
      },
    ];
    const json = serializeClipboardRows(src);
    const parsed = parseClipboardRows(json);
    expect(parsed).not.toBeNull();
    expect(parsed!.length).toBe(2);
    expect(parsed![0].id).not.toBe('f1');
    expect(parsed![0]).toMatchObject({ latex: 'グループ', kind: 'folder', hidden: true });
    expect(parsed![1]).toMatchObject({
      latex: 'x^{2}+y^{2}\\le4',
      color: '#ffffff',
      style: { width: 3, dash: 'dashed', fillOpacity: 0.5, lineHidden: true },
      interpret: 'color-rgb',
      inFolder: true,
    });
    expect(parseClipboardRows('y=\\sin x')).toBeNull();
    expect(parseClipboardRows('{"format":"other"}')).toBeNull();
  });

  it('export の bgColor は space: hsv を保存・復元し、それ以外の値や他ターゲットでは省略する', () => {
    const raw = {
      ...newProject(),
      files: [
        {
          name: 'space',
          kind: 'space',
          rows: [{ latex: 'B=(0,1,1,0.5)', color: '#000' }],
          exports: [
            { target: 'bgColor', varName: 'B', enabled: true, space: 'hsv' },
            { target: 'camPos', varName: 'C', enabled: true, space: 'hsv' },
          ],
        },
      ],
    };
    const p = parseProject(JSON.stringify(raw));
    expect(p.files[0].exports).toEqual([
      { target: 'bgColor', varName: 'B', space: 'hsv' },
      { target: 'camPos', varName: 'C' },
    ]);

    const rawRgb = {
      ...newProject(),
      files: [
        {
          name: 'space',
          kind: 'space',
          rows: [{ latex: 'B=(1,0,0)', color: '#000' }],
          exports: [{ target: 'bgColor', varName: 'B', enabled: true, space: 'rgb' }],
        },
      ],
    };
    const pRgb = parseProject(JSON.stringify(rawRgb));
    expect(pRgb.files[0].exports).toEqual([{ target: 'bgColor', varName: 'B' }]);
  });

  it('limits（計算上限）を保存・復元し、既定値は省略・範囲外はクランプする', () => {
    const pDef = parseProject(
      JSON.stringify({ ...newProject(), limits: { maxInstances: 2000, maxCurveInstances: 100_000, maxListLength: 1_000_000 } }),
    );
    expect(pDef.limits).toBeUndefined();

    const pCustom = parseProject(
      JSON.stringify({ ...newProject(), limits: { maxInstances: 5000, maxCurveInstances: 999_999_999, maxListLength: 100 } }),
    );
    expect(pCustom.limits).toEqual({ maxInstances: 5000, maxCurveInstances: 1_000_000, maxListLength: 10_000 });
  });

  it('tMaxExpr の定数数式評価と保存・復元', () => {
    expect(evalConstTimeExpr('10')).toBe(10);
    expect(evalConstTimeExpr('2pi')).toBeCloseTo(Math.PI * 2, 10);
    expect(evalConstTimeExpr('2\\pi')).toBeCloseTo(Math.PI * 2, 10);
    expect(evalConstTimeExpr('\\frac{\\pi}{2}')).toBeCloseTo(Math.PI / 2, 10);
    expect(evalConstTimeExpr('\\sqrt{2}')).toBeCloseTo(Math.SQRT2, 10);
    expect(evalConstTimeExpr('2π')).toBeCloseTo(Math.PI * 2, 10);
    expect(evalConstTimeExpr('tau')).toBeCloseTo(Math.PI * 2, 10);
    expect(evalConstTimeExpr('pi/2')).toBeCloseTo(Math.PI / 2, 10);
    expect(evalConstTimeExpr('sqrt(2)')).toBeCloseTo(Math.SQRT2, 10);
    expect(evalConstTimeExpr('e^2')).toBeCloseTo(Math.E ** 2, 10);
    expect(evalConstTimeExpr('x')).toBeNull();
    expect(evalConstTimeExpr('t')).toBeNull();
    expect(evalConstTimeExpr('-1')).toBeNull();
    expect(evalConstTimeExpr('0')).toBeNull();
    expect(evalConstTimeExpr('abc')).toBeNull();

    const p = parseProject(JSON.stringify({ ...newProject(), tMax: Math.PI * 2, tMaxExpr: '2pi' }));
    expect(p.tMax).toBeCloseTo(Math.PI * 2, 10);
    expect(p.tMaxExpr).toBe('2pi');
    const pPlain = parseProject(JSON.stringify({ ...newProject(), tMax: 10, tMaxExpr: '  ' }));
    expect(pPlain.tMaxExpr).toBeUndefined();
  });
});
