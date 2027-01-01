import { describe, expect, it } from 'vitest';
import { DEFAULT_GRAPH_STYLE } from './engine/style';
import type { SourceFile } from './engine/program';
import { initUndo, record, redo, undo, whereChanged, type Doc } from './undo';

const doc = (...latex: string[]): Doc => ({
  files: [{ name: 'main', rows: latex.map((l, i) => ({ id: `r${i}`, latex: l, color: '#000' })) }],
  graph: DEFAULT_GRAPH_STYLE,
});
// 1行だけ書き換える（他の行とファイルは同じオブジェクトのまま）
const edit = (d: Doc, i: number, latex: string): Doc => ({
  ...d,
  files: d.files.map((f): SourceFile => ({ ...f, rows: f.rows.map((r, k) => (k === i ? { ...r, latex } : r)) })),
});

describe('元に戻す / やり直し', () => {
  it('続けて同じ行を打った分は1回で戻る', () => {
    const a = doc('x', 'y');
    let s = initUndo(a);
    let d = a;
    for (const [k, l] of ['x+', 'x+1', 'x+12'].entries()) {
      d = edit(d, 0, l);
      s = record(s, d, 1000 + k * 200);
    }
    expect(s.past.length).toBe(1);
    const u = undo(s)!;
    expect(u.present).toBe(a);
    expect(redo(u)!.present).toBe(d);
  });

  it('間があいたり、別の行を変えたりしたら別の操作になる', () => {
    const a = doc('x', 'y');
    let s = initUndo(a);
    const b = edit(a, 0, 'x+1');
    s = record(s, b, 1000);
    const c = edit(b, 0, 'x+12');
    s = record(s, c, 3000); // 2 秒あいた
    const d = edit(c, 1, 'y+1'); // 別の行
    s = record(s, d, 3100);
    expect(s.past).toEqual([a, b, c]);
    expect(undo(undo(undo(s)!)!)!.present).toBe(a);
    expect(undo(undo(undo(undo(s)!)!)!)).toBeNull();
  });

  it('戻したあとに編集すると、やり直しの履歴は消える', () => {
    const a = doc('x');
    let s = record(initUndo(a), edit(a, 0, 'y'), 1000);
    s = undo(s)!;
    s = record(s, edit(a, 0, 'z'), 5000);
    expect(s.future).toEqual([]);
    expect(redo(s)).toBeNull();
  });

  it('変わった行を見つける（戻したときにそこへ移るため）', () => {
    const a = doc('x', 'y');
    expect(whereChanged(a, edit(a, 1, 'y+1'))).toMatchObject({ file: 'main', rowId: 'r1' });
    // 行の追加は「ファイルが変わった」だけ
    const added: Doc = { ...a, files: [{ ...a.files[0], rows: [...a.files[0].rows, { id: 'r2', latex: '', color: '#000' }] }] };
    expect(whereChanged(a, added)).toEqual({ key: null, file: 'main', rowId: null });
  });

  it('200 件を超える編集履歴も上限なしで保持できる', () => {
    let d = doc('x');
    let s = initUndo(d);
    for (let i = 1; i <= 250; i++) {
      d = edit(d, 0, `x+${i}`);
      s = record(s, d, i * 2000);
    }
    expect(s.past.length).toBe(250);
  });
});
