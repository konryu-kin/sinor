import { describe, expect, it } from 'vitest';
import { buildProgram, computableRows, folderOf, PRELUDE, type Row } from './engine/program';
import { newProject, PRELUDE_ROWS } from './project';
import { sample3dFile, sampleFile } from './samples';
import { buildScene } from './space/scene';

describe('サンプルのファイル', () => {
  const file = sampleFile('samples');
  const program = buildProgram([file, { name: PRELUDE, rows: PRELUDE_ROWS() }], 'samples');

  it('どの式もエラーにならない', () => {
    const bad = file.rows
      .filter((r) => !r.kind)
      .map((r) => ({ latex: r.latex, result: program.results.get(r.id) }))
      .filter((x) => !x.result || x.result.status === 'error' || x.result.status === 'unsupported');
    expect(bad).toEqual([]);
  });

  it('初回起動時の main の式もエラーにならない', () => {
    const proj = newProject();
    const p = buildProgram(proj.files, 'main');
    const main = proj.files.find((f) => f.name === 'main')!;
    const bad = main.rows
      .filter((r) => !r.kind)
      .map((r) => ({ latex: r.latex, result: p.results.get(r.id) }))
      .filter((x) => !x.result || x.result.status === 'error' || x.result.status === 'unsupported');
    expect(bad).toEqual([]);
  });

  it('最初のフォルダーだけ表示し、ほかは閉じて非表示', () => {
    const folders = file.rows.filter((r) => r.kind === 'folder');
    expect(folders.length).toBeGreaterThan(8);
    expect(folders[0].hidden).toBe(false);
    expect(folders.slice(1).every((f) => f.hidden && f.collapsed)).toBe(true);
    // 表示しているのは最初のフォルダーの式だけ
    const owner = folderOf(file.rows);
    const plotted = new Set(program.plots.map((p) => p.rowId));
    for (const id of plotted) expect(owner[file.rows.findIndex((r) => r.id === id)]).toBe(folders[0]);
  });
});

describe('3D サンプルのファイル', () => {
  const file = sample3dFile('samples3d');
  const prelude = { name: PRELUDE, rows: PRELUDE_ROWS() };
  const program = buildProgram([file, prelude], 'samples3d', { space: true });

  it('どの式もエラー・スタイルエラーにならず、最初のフォルダーだけ表示される', () => {
    const bad = file.rows
      .filter((r) => !r.kind)
      .map((r) => ({ latex: r.latex, result: program.results.get(r.id) }))
      .filter((x) => !x.result || x.result.status === 'error' || x.result.status === 'unsupported');
    expect(bad).toEqual([]);
    expect([...program.styleErrors.entries()]).toEqual([]);
    expect([...program.exportErrors.entries()]).toEqual([]);

    const folders = file.rows.filter((r) => r.kind === 'folder');
    expect(folders.length).toBeGreaterThanOrEqual(7);
    expect(folders[0].hidden).toBe(false);
    expect(folders.slice(1).every((f) => f.hidden && f.collapsed)).toBe(true);
    const owner = folderOf(file.rows);
    const plotted = new Set(program.plots.map((p) => p.rowId));
    for (const id of plotted) expect(owner[file.rows.findIndex((r) => r.id === id)]).toBe(folders[0]);
  });

  it('全フォルダーを有効にしてもエラーなく buildScene でき、export 割り当てを有効化できる', () => {
    const allShown = {
      ...file,
      rows: file.rows.map((r) => ({ ...r, hidden: false, collapsed: false })),
      exports: file.exports?.map((e) => ({ ...e, enabled: true })),
    };
    const pAll = buildProgram([allShown, prelude], 'samples3d', { space: true });
    const bad = allShown.rows
      .filter((r) => !r.kind)
      .map((r) => ({ latex: r.latex, result: pAll.results.get(r.id) }))
      .filter((x) => !x.result || x.result.status === 'error' || x.result.status === 'unsupported');
    expect(bad).toEqual([]);
    expect([...pAll.styleErrors.entries()]).toEqual([]);
    expect([...pAll.exportErrors.entries()]).toEqual([]);
    const { errors } = buildScene(pAll, { range: 5, t: 0, resolution: 12, curveSteps: 40 });
    expect([...errors.entries()]).toEqual([]);
  });
});

describe('コメントとフォルダー', () => {
  const row = (latex: string, extra: Partial<Row> = {}): Row => ({ id: latex, latex, color: '#000', ...extra });

  it('フォルダーの中身は、フォルダーの行のすぐ下から inFolder の行が続く間', () => {
    const rows = [row('a'), row('F', { kind: 'folder' }), row('b', { inFolder: true }), row('c', { inFolder: true }), row('d'), row('e', { inFolder: true })];
    expect(folderOf(rows).map((f) => f?.id ?? null)).toEqual([null, null, 'F', 'F', null, null]);
  });

  it('コメントは計算しない。隠したフォルダーの式は描かないが、定義は使える', () => {
    const rows = [
      row('どんな文章でも計算しない: y = (', { kind: 'note' }),
      row('定義', { kind: 'folder', hidden: true }),
      row('f\\left(x\\right)=2x', { inFolder: true }),
      row('y=x^{2}', { inFolder: true }),
      row('f\\left(3\\right)'),
    ];
    expect(computableRows(rows).map((r) => [r.latex, !!r.hidden])).toEqual([
      ['f\\left(x\\right)=2x', true],
      ['y=x^{2}', true],
      ['f\\left(3\\right)', false],
    ]);
    const p = buildProgram([{ name: 'main', rows }], 'main');
    expect(p.plots).toEqual([]);
    expect(p.results.get('f\\left(3\\right)')).toMatchObject({ status: 'value', values: [6] });
    expect(p.results.has('どんな文章でも計算しない: y = (')).toBe(false);
  });
});
