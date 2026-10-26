// プロジェクト（式の一覧と表示範囲）の保存・読み込み。
// ブラウザの localStorage に自動保存し、.photon.json として書き出し・読み込みもできる。

import type { Row } from './engine/program';
import { DEFAULT_VIEW, type View } from './engine/renderer';

export interface Project {
  format: 'photon';
  version: 1;
  rows: Row[];
  view: View;
}

const STORAGE_KEY = 'photon:project';

export const PALETTE = ['#e5484d', '#3e63dd', '#30a46c', '#8e4ec6', '#f76b15', '#0d74ce'];

let nextId = 0;
export const newId = () => `r${Date.now().toString(36)}${(nextId++).toString(36)}`;

export const SAMPLE_ROWS: Row[] = [
  '\\sin x',
  'f\\left(x\\right)=\\frac{x^{2}}{4}-2',
  'y=f\\left(x\\right)',
  'a=3',
  'y=\\frac{1}{a}\\tan\\left(x\\right)',
  'x=\\cos\\left(2y\\right)+4',
  'x^{2}+y^{2}=16',
  '\\cos x\\ge1',
].map((latex, i) => ({ id: newId(), latex, color: PALETTE[i % PALETTE.length] }));

export function loadProject(): Project {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return parseProject(raw);
  } catch {
    // 壊れたデータや使えない localStorage は無視してサンプルから始める
  }
  return { format: 'photon', version: 1, rows: SAMPLE_ROWS, view: DEFAULT_VIEW };
}

export function saveProject(p: Project) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
  } catch {
    // 保存できなくても動作は続ける
  }
}

export function parseProject(text: string): Project {
  const data = JSON.parse(text);
  if (data?.format !== 'photon' || !Array.isArray(data.rows)) throw new Error('photon のファイルではありません');
  const rows: Row[] = data.rows.map((r: Partial<Row>, i: number) => ({
    id: newId(),
    latex: String(r.latex ?? ''),
    color: String(r.color ?? PALETTE[i % PALETTE.length]),
    hidden: Boolean(r.hidden),
  }));
  const v = data.view ?? DEFAULT_VIEW;
  return { format: 'photon', version: 1, rows, view: { cx: +v.cx || 0, cy: +v.cy || 0, scale: +v.scale || 50 } };
}

export function downloadProject(p: Project) {
  const blob = new Blob([JSON.stringify(p, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'untitled.photon.json';
  a.click();
  URL.revokeObjectURL(a.href);
}
