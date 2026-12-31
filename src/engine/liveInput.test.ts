import { describe, expect, it } from 'vitest';
import { clock } from './compiler';
import { LiveInputTape } from './liveInput';
import { buildProgram, type SourceFile } from './program';

function makeFiles(rows: string[], liveInputs?: ('pointer')[]): SourceFile[] {
  return [
    {
      name: 'main',
      liveInputs,
      rows: rows.map((latex, i) => ({ id: `r${i + 1}`, latex, color: '#000' })),
    },
  ];
}

function evalScalar(files: SourceFile[], rowIndex: number, tape: LiveInputTape, t: number): number {
  const prog = buildProgram(files, 'main', { liveInputTape: tape });
  const prev = clock.t;
  clock.t = t;
  try {
    const plot = prog.plots[rowIndex];
    if (!plot) return NaN;
    if (plot.kind === 'point') return plot.fns[0](0, 0, []);
    if (plot.kind === 'explicit-y' || plot.kind === 'explicit-x') return plot.fn(0, 0, []);
    return NaN;
  } finally {
    clock.t = prev;
  }
}

describe('LiveInputTape', () => {
  it('未操作時は NaN を返し、t > tRec の未来時刻も常に NaN（因果性）', () => {
    const tape = new LiveInputTape();
    expect(tape.evalPointer(0, 0)).toBeNaN();
    expect(tape.evalPointer(0, 1)).toBeNaN();
    expect(tape.evalPressed(0)).toBeNaN();
    expect(tape.evalClickCount(0)).toBeNaN();

    tape.advanceTo(1.0);
    // 未操作のまま t=1.0 まで進んだ
    expect(tape.evalPointer(0.5, 0)).toBeNaN();
    expect(tape.evalPointer(0.5, 1)).toBeNaN();
    expect(tape.evalPressed(0.5)).toBe(0);
    expect(tape.evalClickCount(0.5)).toBe(0);
    // 未来時刻は NaN
    expect(tape.evalPointer(1.5, 0)).toBeNaN();
    expect(tape.evalPointer(1.5, 1)).toBeNaN();
    expect(tape.evalPressed(1.5)).toBeNaN();
    expect(tape.evalClickCount(1.5)).toBeNaN();
  });

  it('pointer(t) の線形補間・離した後の直前位置保持・pressed(t) を正しく評価する', () => {
    const tape = new LiveInputTape();
    tape.recordPointer(0.0, 0, 0, true, true);
    tape.recordPointer(1.0, 2, 4, true, true);
    tape.recordPointer(2.0, 2, 4, false, true);
    tape.advanceTo(3.0);

    // 線形補間
    expect(tape.evalPointer(0.5, 0)).toBeCloseTo(1, 6);
    expect(tape.evalPointer(0.5, 1)).toBeCloseTo(2, 6);
    expect(tape.evalPressed(0.5)).toBe(1);

    // 離した後も直前位置 (2, 4) を保持する
    expect(tape.evalPointer(2.5, 0)).toBeCloseTo(2, 6);
    expect(tape.evalPointer(2.5, 1)).toBeCloseTo(4, 6);
    expect(tape.evalPressed(2.5)).toBe(0);

    // 未来は NaN
    expect(tape.evalPointer(3.1, 0)).toBeNaN();
    expect(tape.evalPointer(3.1, 1)).toBeNaN();
    expect(tape.evalPressed(3.1)).toBeNaN();
  });

  it('clickCount(t), clickTime(n), clickPos(n) を 1 始まりで記録・評価する', () => {
    const tape = new LiveInputTape();
    tape.advanceTo(0.0);
    tape.recordClick(0.5, 1.5, -2.0, true);
    tape.recordClick(1.2, -3.0, 4.5, true);
    tape.advanceTo(2.0);

    expect(tape.evalClickCount(0.2)).toBe(0);
    expect(tape.evalClickCount(0.5)).toBe(1);
    expect(tape.evalClickCount(1.1)).toBe(1);
    expect(tape.evalClickCount(1.2)).toBe(2);
    expect(tape.evalClickCount(2.5)).toBeNaN();

    expect(tape.evalClickTime(1)).toBeCloseTo(0.5, 6);
    expect(tape.evalClickTime(2)).toBeCloseTo(1.2, 6);
    expect(tape.evalClickTime(0)).toBeNaN();
    expect(tape.evalClickTime(3)).toBeNaN();

    expect(tape.evalClickPos(1, 0)).toBeCloseTo(1.5, 6);
    expect(tape.evalClickPos(1, 1)).toBeCloseTo(-2.0, 6);
    expect(tape.evalClickPos(2, 0)).toBeCloseTo(-3.0, 6);
    expect(tape.evalClickPos(2, 1)).toBeCloseTo(4.5, 6);
    expect(tape.evalClickPos(3, 0)).toBeNaN();
    expect(tape.evalClickPos(3, 1)).toBeNaN();
  });

  it('停止中・巻き戻し中はテープを上書きせず決定的にリプレイする', () => {
    const tape = new LiveInputTape();
    tape.recordClick(0.5, 1, 2, true);
    tape.advanceTo(2.0);

    // 停止中（recording = false）または巻き戻し中（t < tRec）は追記しない
    expect(tape.recordPointer(1.0, 9, 9, true, true)).toBe(false);
    expect(tape.recordClick(1.0, 9, 9, true)).toBe(false);
    expect(tape.recordPointer(3.0, 9, 9, true, false)).toBe(false);
    expect(tape.evalClickCount(1.5)).toBe(1);
    expect(tape.evalPointer(1.0, 0)).toBeCloseTo(1, 6);
    expect(tape.evalPointer(1.0, 1)).toBeCloseTo(2, 6);
  });

  it('snapshot / loadSnapshot で Worker 側へ完全に同期できる', () => {
    const a = new LiveInputTape();
    a.recordClick(0.5, 1, -1, true);
    a.recordPointer(1.5, 3, 5, true, true);
    const snap = a.snapshot();

    const b = new LiveInputTape();
    b.loadSnapshot(snap);
    expect(b.tRec).toBeCloseTo(1.5, 6);
    expect(b.evalPointer(1.0, 0)).toBeCloseTo(2, 6);
    expect(b.evalPointer(1.0, 1)).toBeCloseTo(2, 6);
    expect(b.evalClickPos(1, 0)).toBeCloseTo(1, 6);
    expect(b.evalClickPos(1, 1)).toBeCloseTo(-1, 6);
  });

  it('extractDelta / applyDelta で全配列コピーなしに差分同期できる（同一 t 上書き・リセット含む）', () => {
    const a = new LiveInputTape();
    const b = new LiveInputTape();

    a.recordClick(0.5, 1, -1, true);
    let d = a.extractDelta(0, 0);
    b.applyDelta(d);
    let curS = a.sampleCount;
    let curC = a.clickCount;

    // 同一時刻の上書き + 新規追加 + クリック
    a.recordPointer(0.5, 2, -2, true, true);
    a.recordPointer(1.0, 4, 6, true, true);
    a.recordClick(1.2, 5, 7, true);
    d = a.extractDelta(curS, curC);
    expect(d.reset).toBeUndefined();
    expect(d.startSample).toBe(0);
    expect(d.times.length).toBe(3);
    expect(d.clickTimes.length).toBe(1);
    b.applyDelta(d);
    curS = a.sampleCount;
    curC = a.clickCount;

    expect(b.evalPointer(0.5, 0)).toBeCloseTo(2, 6);
    expect(b.evalPointer(0.75, 0)).toBeCloseTo(3, 6);
    expect(b.evalClickCount(1.2)).toBe(2);
    expect(b.evalClickPos(2, 0)).toBeCloseTo(5, 6);

    // リセット時は全置換になる
    a.reset();
    d = a.extractDelta(curS, curC);
    expect(d.reset).toBe(true);
    b.applyDelta(d);
    expect(b.sampleCount).toBe(0);
    expect(b.clickCount).toBe(0);
    expect(b.tRec).toBe(-Infinity);
  });
});

describe('FRP 因果的入力信号と数式エンジン統合', () => {
  it('usesLiveInput が直接・間接・高階関数経由で自動伝播する', () => {
    const tape = new LiveInputTape();

    // 未使用なら false
    const pUnused = buildProgram(makeFiles(['y = \\sin(x + t)'], ['pointer']), 'main', { liveInputTape: tape });
    expect(pUnused.usesLiveInput).toBe(false);

    // 直接使用
    const pDirect = buildProgram(makeFiles(['\\operatorname{pointer}(t)'], ['pointer']), 'main', { liveInputTape: tape });
    expect(pDirect.usesLiveInput).toBe(true);

    // 変数経由
    const pVar = buildProgram(makeFiles(['p = \\operatorname{pointer}(t)', 'p'], ['pointer']), 'main', { liveInputTape: tape });
    expect(pVar.usesLiveInput).toBe(true);

    // 関数経由
    const pFn = buildProgram(makeFiles(['f(s) = \\operatorname{pressed}(s)', 'y = f(t)'], ['pointer']), 'main', { liveInputTape: tape });
    expect(pFn.usesLiveInput).toBe(true);

    // 高階関数経由
    const pHof = buildProgram(
      makeFiles(['A(g, s) = g(s)', 'y = A(\\operatorname{pressed}, t)'], ['pointer']),
      'main',
      { liveInputTape: tape },
    );
    expect(pHof.usesLiveInput).toBe(true);
  });

  it('pointer(t) の時間微分が後退差分で計算され、t = tRec でも NaN にならない', () => {
    const tape = new LiveInputTape();
    // 傾き (2, -3) の等速運動
    tape.recordPointer(0.0, 0, 0, true, true);
    tape.recordPointer(1.0, 2, -3, true, true);

    const files = makeFiles(['v(s) = \\frac{d}{ds}\\operatorname{pointer}(s)', 'v(t)'], ['pointer']);
    const prog = buildProgram(files, 'main', { liveInputTape: tape });
    expect(prog.usesLiveInput).toBe(true);

    const prev = clock.t;
    clock.t = 1.0; // ちょうど末尾 t = tRec
    try {
      const ptPlot = prog.plots.find((p) => p.kind === 'point');
      expect(ptPlot).toBeDefined();
      if (ptPlot && ptPlot.kind === 'point') {
        expect(ptPlot.fns[0](0, 0, [])).toBeCloseTo(2, 3);
        expect(ptPlot.fns[1](0, 0, [])).toBeCloseTo(-3, 3);
      }
    } finally {
      clock.t = prev;
    }
  });

  it('1 階 ODE が pointer(t) を追従し、t > tRec は即 NaN で打ち切る', () => {
    const tape = new LiveInputTape();
    tape.recordPointer(0.0, 4, -2, true, true);
    tape.advanceTo(1.0);

    const files = makeFiles(
      [
        '\\frac{dP}{dt} = 5(\\operatorname{pointer}(t) - P)\nP(0) = (0, 0)',
        'P(t)',
      ],
      ['pointer'],
    );
    const prog = buildProgram(files, 'main', { liveInputTape: tape });
    expect(prog.usesLiveInput).toBe(true);
    expect(prog.results.get('r1')?.status).not.toBe('error');

    const ptPlot = prog.plots.find((p) => p.kind === 'point');
    expect(ptPlot).toBeDefined();

    const prev = clock.t;
    try {
      // t = 1.0 (<= tRec): 解析解は (4*(1 - e^-5), -2*(1 - e^-5))
      clock.t = 1.0;
      if (ptPlot && ptPlot.kind === 'point') {
        const k = 1 - Math.exp(-5);
        expect(ptPlot.fns[0](0, 0, [])).toBeCloseTo(4 * k, 2);
        expect(ptPlot.fns[1](0, 0, [])).toBeCloseTo(-2 * k, 2);
      }

      // t = 1.5 (> tRec): 因果性により NaN
      clock.t = 1.5;
      if (ptPlot && ptPlot.kind === 'point') {
        expect(Number.isNaN(ptPlot.fns[0](0, 0, []))).toBe(true);
        expect(Number.isNaN(ptPlot.fns[1](0, 0, []))).toBe(true);
      }

      // テープをさらに 2.0 まで伸ばすと、O(1) で続きが積分される
      tape.advanceTo(2.0);
      clock.t = 2.0;
      if (ptPlot && ptPlot.kind === 'point') {
        const k2 = 1 - Math.exp(-10);
        expect(ptPlot.fns[0](0, 0, [])).toBeCloseTo(4 * k2, 2);
        expect(ptPlot.fns[1](0, 0, [])).toBeCloseTo(-2 * k2, 2);
      }
    } finally {
      clock.t = prev;
    }
  });

  it('clickCount / clickTime / clickPos で経過時間を計算できる', () => {
    const tape = new LiveInputTape();
    tape.advanceTo(0.0);
    tape.recordClick(0.4, 2, 3, true);
    tape.advanceTo(1.0);

    const files = makeFiles(
      ['y = t - \\operatorname{clickTime}(\\operatorname{clickCount}(t))'],
      ['pointer'],
    );
    const prog = buildProgram(files, 'main', { liveInputTape: tape });
    expect(prog.results.get('r1')).toEqual(expect.objectContaining({ status: 'plot' }));
    const val = evalScalar(files, 0, tape, 1.0);
    expect(val).toBeCloseTo(0.6, 5);
  });

  it('dt の整数倍でない tRec が連続しても RK4 が未来を参照せず目標点へ正しく収束する', () => {
    const tape = new LiveInputTape();
    tape.advanceTo(0.0);
    tape.recordClick(0.1, 0.82, 1.85, true);

    const files = makeFiles(
      [
        '\\operatorname{target}(s) = \\begin{cases} \\operatorname{pointer}(s) & \\operatorname{clickCount}(s) \\ge 1 \\\\ (0, 0) & \\operatorname{otherwise} \\end{cases}',
        '\\frac{dP}{dt} = V\n\\frac{dV}{dt} = 18(\\operatorname{target}(t) - P) - 4V\nP(0) = (0, 0)\nV(0) = (0, 0)',
        'P(t)',
      ],
      ['pointer'],
    );
    const prog = buildProgram(files, 'main', { liveInputTape: tape });
    const ptPlot = prog.plots.find((p) => p.kind === 'point');
    expect(ptPlot).toBeDefined();

    const prev = clock.t;
    try {
      // 62fps 相当（1/120 の非整数倍）で 5 秒進める
      let t = 0.1;
      for (let i = 0; i < 300; i++) {
        t += 0.0161;
        tape.advanceTo(t);
        clock.t = t;
        if (ptPlot && ptPlot.kind === 'point') {
          ptPlot.fns[0](0, 0, []);
          ptPlot.fns[1](0, 0, []);
        }
      }
      if (ptPlot && ptPlot.kind === 'point') {
        expect(ptPlot.fns[0](0, 0, [])).toBeCloseTo(0.82, 2);
        expect(ptPlot.fns[1](0, 0, [])).toBeCloseTo(1.85, 2);
      }
    } finally {
      clock.t = prev;
    }
  });

  it('大きな時刻 t でもクリック波紋の陰関数円が区間演算で除外されず評価できる', () => {
    const tape = new LiveInputTape();
    tape.advanceTo(400.0);
    tape.recordClick(406.2, 2.0, -1.0, true);
    tape.advanceTo(406.7);

    const files = makeFiles(
      [
        't_c = t - \\operatorname{clickTime}(\\operatorname{clickCount}(t))',
        '\\left|(x, y) - \\operatorname{clickPos}(\\operatorname{clickCount}(t))\\right| = 2.5 t_c',
      ],
      ['pointer'],
    );
    const prog = buildProgram(files, 'main', { liveInputTape: tape });
    const imp = prog.plots.find((p) => p.kind === 'implicit');
    expect(imp).toBeDefined();
    if (!imp || imp.kind !== 'implicit') return;

    const prev = clock.t;
    clock.t = 406.7;
    try {
      // 中心 (2.0, -1.0), 半径 2.5 * 0.5 = 1.25 → 点 (3.25, -1.0) を含むマスが 'no' にならない
      const cond = imp.conds[0];
      const ivVal = cond.g(
        { lo: 3.1, hi: 3.4, def: 2, cont: true },
        { lo: -1.1, hi: -0.9, def: 2, cont: true },
        [],
      );
      expect(ivVal.def).toBeGreaterThan(0);
      expect(ivVal.lo).toBeLessThanOrEqual(0);
      expect(ivVal.hi).toBeGreaterThanOrEqual(0);

      // 大きく離れたマス (0, 0) は 'no' として高速に枝刈りされる
      const farVal = cond.g(
        { lo: -0.1, hi: 0.1, def: 2, cont: true },
        { lo: -0.1, hi: 0.1, def: 2, cont: true },
        [],
      );
      expect(farVal.lo > 0 || farVal.hi < 0).toBe(true);
    } finally {
      clock.t = prev;
    }
  });

  it('クリックした瞬間（t === clickTime）でも区間演算が UNKNOWN に広がらず遠いマスを即枝刈りできる', () => {
    const tape = new LiveInputTape();
    tape.recordClick(1.0, -2.0, 1.5, true);
    tape.recordClick(406.7, 2.0, -1.0, true);

    const files = makeFiles(
      [
        't_c = t - \\operatorname{clickTime}(\\operatorname{clickCount}(t))',
        '\\left|(x, y) - \\operatorname{clickPos}(\\operatorname{clickCount}(t))\\right| = 2.5 t_c',
      ],
      ['pointer'],
    );
    const prog = buildProgram(files, 'main', { liveInputTape: tape });
    const imp = prog.plots.find((p) => p.kind === 'implicit');
    expect(imp).toBeDefined();
    if (!imp || imp.kind !== 'implicit') return;

    const prev = clock.t;
    clock.t = 406.7;
    try {
      const cond = imp.conds[0];
      const farVal = cond.g(
        { lo: -0.5, hi: 0.5, def: 2, cont: true },
        { lo: -0.5, hi: 0.5, def: 2, cont: true },
        [],
      );
      expect(farVal.lo > 0 || farVal.hi < 0).toBe(true);
    } finally {
      clock.t = prev;
    }
  });
});
