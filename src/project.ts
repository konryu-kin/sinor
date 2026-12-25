// プロジェクト（ファイルの一覧・表示範囲・作業履歴）の保存・読み込み。
// ブラウザの localStorage に自動保存し、.photon.json として書き出し・読み込みもできる。

import { PRELUDE, ROW_INTERPRETS, type Row, type RowInterpret, type SourceFile } from './engine/program';
import { DEFAULT_VIEW, type View } from './engine/renderer';
import { DEFAULT_GRAPH_STYLE, sanitizeGraphStyle, sanitizeStyle, type GraphStyle } from './engine/style';

// タイムラプス用の作業記録。その時点の、表示していたファイルの全行
export interface Snapshot {
  time: number;
  file: string;
  rows: Omit<Row, 'id'>[];
  // そのときの表示範囲（古い記録にはない）
  view?: View;
}

export interface Project {
  format: 'photon';
  version: 2;
  // プロジェクトの名前。空なら無題（保存・書き出しのファイル名にも使う）
  name: string;
  files: SourceFile[];
  active: string;
  view: View;
  history: Snapshot[];
  // グラフ全体の表示設定（格子・軸・背景）
  graph: GraphStyle;
}

const STORAGE_KEY = 'photon:project';
export const HISTORY_LIMIT = 500;

// 行の色の順番（Ayu の色から、白地でも暗い地でも見える濃さのもの）
export const PALETTE = ['#399ee6', '#e8833a', '#2e9e7c', '#a37acc', '#e65050', '#3a9fbf'];

let nextId = 0;
export const newId = () => `r${Date.now().toString(36)}${(nextId++).toString(36)}`;

const toRows = (items: (string | [string, boolean, RowInterpret?])[]): Row[] =>
  items.map((item, i) => {
    const [latex, hidden, interpret] = typeof item === 'string' ? [item, false, undefined] : item;
    return { id: newId(), latex, color: PALETTE[i % PALETTE.length], hidden, ...(interpret ? { interpret } : {}) };
  });

// 標準ライブラリ。photon の式で書かれていて、ユーザーが自由に書き換えられる
export const PRELUDE_ROWS = (): Row[] =>
  toRows([
    '\\operatorname{lerp}\\left(a,b,s\\right)=a+\\left(b-a\\right)s',
    '\\operatorname{clamp}\\left(v,a,b\\right)=\\min\\left(\\max\\left(v,a\\right),b\\right)',
    '\\operatorname{fract}\\left(v\\right)=v-\\operatorname{floor}\\left(v\\right)',
    '\\operatorname{smoothstep}\\left(a,b,v\\right)=s^{2}\\left(3-2s\\right)\n\\operatorname{where}s=\\operatorname{clamp}\\left(\\frac{v-a}{b-a},0,1\\right)',
    '\\operatorname{hypot}\\left(a,b\\right)=\\sqrt{a^{2}+b^{2}}',
    '\\operatorname{sinc}\\left(v\\right)=\\frac{\\sin v}{v}',
    '\\operatorname{midi}\\left(n\\right)=440\\cdot2^{\\frac{n-69}{12}}',
  ]);

const SAMPLE_ROWS = (): Row[] =>
  toRows([
    'y=\\sin\\left(x+t\\right)',
    'x^{2}+y^{2}=16',
    '\\cos x\\ge1',
    'y=\\left\\{x<0:-x,\\frac{x^{2}}{2}\\right\\}',
    'a_{0}=4',
    'a_{n}=\\frac{a_{n-1}}{2}+1',
    '\\left(n,a_{n}\\right)\\text{ for }n=\\left[0...6\\right]',
    '\\left(3\\cos t,2\\sin3t\\right)\\operatorname{for}0\\le t\\le2\\pi',
    ['0.3\\sin\\left(x\\right)\\sin\\left(y\\right)+0.3', true],
    ['\\left(\\operatorname{midi}\\left(57+12\\left\\{\\sin\\left(\\pi t\\right)>0:1,0\\right\\}\\right),0.2\\right)', true, 'tone'],
  ]);

export function newProject(): Project {
  return {
    format: 'photon',
    version: 2,
    name: '',
    files: [
      { name: 'main', rows: SAMPLE_ROWS() },
      { name: PRELUDE, rows: PRELUDE_ROWS() },
    ],
    active: 'main',
    view: DEFAULT_VIEW,
    history: [],
    graph: DEFAULT_GRAPH_STYLE,
  };
}

export function loadProject(): Project {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return parseProject(raw);
  } catch {
    // 壊れたデータや使えない localStorage は無視してサンプルから始める
  }
  return newProject();
}

export function saveProject(p: Project) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
  } catch {
    // 容量オーバーのときは履歴を減らしてもう一度試す
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...p, history: p.history.slice(-50) }));
    } catch {
      // 保存できなくても動作は続ける
    }
  }
}

const sanitizeInterpret = (v: unknown): RowInterpret | undefined =>
  typeof v === 'string' && v !== 'auto' && (ROW_INTERPRETS as readonly string[]).includes(v) ? (v as RowInterpret) : undefined;

// 読み込んだ行のデータを、正しい値だけの行にする（photon3D の保存データにも使う）
export const parseRows = (rows: unknown): Row[] =>
  (Array.isArray(rows) ? rows : []).map((r: Partial<Row>, i: number) => {
    const interpret = sanitizeInterpret(r.interpret);
    return {
      id: newId(),
      latex: String(r.latex ?? ''),
      color: String(r.color ?? PALETTE[i % PALETTE.length]),
      hidden: Boolean(r.hidden),
      style: sanitizeStyle(r.style),
      ...(interpret ? { interpret } : {}),
      // コメント・フォルダーの行と、フォルダーに入っているかどうか（古いファイルにはない）
      ...(r.kind === 'note' || r.kind === 'folder' ? { kind: r.kind } : {}),
      ...(r.inFolder ? { inFolder: true } : {}),
      ...(r.collapsed ? { collapsed: true } : {}),
    };
  });

// 名前のないファイルを読み込んだときは、ファイル名（untitled.photon (1).json など）から名前を付ける
export function parseProject(text: string, fileName?: string): Project {
  const data = JSON.parse(text);
  if (data?.format !== 'photon') throw new Error('photon のファイルではありません');
  const v = data.view ?? DEFAULT_VIEW;
  const view = { cx: +v.cx || 0, cy: +v.cy || 0, scale: +v.scale || 50 };
  const name = sanitizeProjectName(typeof data.name === 'string' ? data.name : nameFromFile(fileName ?? ''));

  // version 1（ファイルが1つだけ）からの移行
  if (!Array.isArray(data.files)) {
    return {
      ...newProject(),
      name,
      files: [
        { name: 'main', rows: parseRows(data.rows) },
        { name: PRELUDE, rows: PRELUDE_ROWS() },
      ],
      view,
    };
  }

  const files: SourceFile[] = data.files.map((f: { name?: unknown; rows?: unknown }, i: number) => ({
    name: sanitizeName(String(f.name ?? `file${i + 1}`)) || `file${i + 1}`,
    rows: parseRows(f.rows),
  }));
  if (files.length === 0) files.push({ name: 'main', rows: [] });
  const active = files.some((f) => f.name === data.active) ? data.active : files[0].name;
  const history: Snapshot[] = (Array.isArray(data.history) ? data.history : [])
    .filter((s: Snapshot) => typeof s?.time === 'number' && Array.isArray(s.rows))
    .map((s: Snapshot): Snapshot => {
      const v = s.view;
      const ok = !!v && [v.cx, v.cy, v.scale].every(Number.isFinite) && v.scale > 0;
      return { time: s.time, file: s.file, rows: s.rows, ...(ok ? { view: { cx: v.cx, cy: v.cy, scale: v.scale } } : {}) };
    })
    .slice(-HISTORY_LIMIT);
  return { format: 'photon', version: 2, name, files, active, view, history, graph: sanitizeGraphStyle(data.graph) };
}

// ファイル名は import で書けるように英数字だけにする
export const sanitizeName = (s: string) => s.replace(/[^a-zA-Z0-9]/g, '');

// プロジェクトの名前は日本語も空白も使える。改行などの制御文字だけ除き、長すぎる分は切る
export const sanitizeProjectName = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);

// 「untitled.photon (1).json」→「untitled」。名前のないファイルは空（無題）にする
export function nameFromFile(fileName: string): string {
  const base = fileName.replace(/\.json$/i, '').replace(/\s*\(\d+\)$/, '').replace(/\.photon$/i, '').replace(/\s*\(\d+\)$/, '');
  return base === 'untitled' ? '' : base;
}

// 保存・書き出しのファイル名に使う形（Windows で使えない記号は _ に）
export function fileBase(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/, '') || 'untitled';
}

export function download(blob: Blob, filename: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function downloadProject(p: Project) {
  download(new Blob([JSON.stringify(p, null, 2)], { type: 'application/json' }), `${fileBase(p.name)}.photon.json`);
}
