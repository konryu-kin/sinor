// 元に戻す / やり直し（Ctrl+Z / Ctrl+Shift+Z）の履歴。
// 式・ファイル・グラフの設定をまとめた「文書」を丸ごと積む（表示範囲や t は含めない）。
// 同じ行を続けて打っている間は1つの操作にまとめる。

import type { GraphStyle } from './engine/style';
import type { SourceFile } from './engine/program';

export interface Doc {
  files: SourceFile[];
  graph: GraphStyle;
}

export interface UndoState {
  past: Doc[];
  present: Doc;
  future: Doc[];
  // 直前の変更の種類（同じ行・同じ設定）と時刻。続けて同じ所を変えたらまとめる
  lastKey: string | null;
  lastTime: number;
  groupStart: number;
}

const LIMIT = 200;
// この間隔より短く続けて同じ所を変えたら1つにまとめる。ただしまとめるのはこの長さまで
const MERGE_GAP_MS = 1000;
const MERGE_SPAN_MS = 5000;

export function initUndo(doc: Doc): UndoState {
  return { past: [], present: doc, future: [], lastKey: null, lastTime: 0, groupStart: 0 };
}

// 変わった場所。1つの行だけ・グラフの設定だけが変わったときは、その場所を返す
export interface Where {
  key: string | null;
  file: string | null;
  rowId: string | null;
}

export function whereChanged(a: Doc, b: Doc): Where {
  const none: Where = { key: null, file: null, rowId: null };
  if (a.graph !== b.graph) return a.files === b.files ? { ...none, key: 'graph' } : none;
  if (a.files.length !== b.files.length) return none;
  let found: Where | null = null;
  for (let i = 0; i < a.files.length; i++) {
    const fa = a.files[i];
    const fb = b.files[i];
    if (fa === fb) continue;
    if (found || fa.name !== fb.name || fa.rows.length !== fb.rows.length) return { ...none, file: fb.name };
    for (let k = 0; k < fa.rows.length; k++) {
      const ra = fa.rows[k];
      const rb = fb.rows[k];
      if (ra === rb) continue;
      if (found || ra.id !== rb.id) return { ...none, file: fb.name };
      found = { key: `${fb.name}/${rb.id}`, file: fb.name, rowId: rb.id };
    }
    // 行は同じで、ファイルの他の部分だけが変わった
    found ??= { ...none, file: fb.name };
  }
  return found ?? none;
}

// 新しい内容を記録する
export function record(s: UndoState, doc: Doc, now: number): UndoState {
  if (doc.files === s.present.files && doc.graph === s.present.graph) return s;
  const { key } = whereChanged(s.present, doc);
  const merge = key !== null && key === s.lastKey && now - s.lastTime < MERGE_GAP_MS && now - s.groupStart < MERGE_SPAN_MS;
  if (merge) return { ...s, present: doc, future: [], lastTime: now };
  return {
    past: [...s.past, s.present].slice(-LIMIT),
    present: doc,
    future: [],
    lastKey: key,
    lastTime: now,
    groupStart: now,
  };
}

export function undo(s: UndoState): UndoState | null {
  if (s.past.length === 0) return null;
  return {
    past: s.past.slice(0, -1),
    present: s.past[s.past.length - 1],
    future: [s.present, ...s.future],
    lastKey: null,
    lastTime: 0,
    groupStart: 0,
  };
}

export function redo(s: UndoState): UndoState | null {
  if (s.future.length === 0) return null;
  return {
    past: [...s.past, s.present],
    present: s.future[0],
    future: s.future.slice(1),
    lastKey: null,
    lastTime: 0,
    groupStart: 0,
  };
}
