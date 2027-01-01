// プロジェクト（ファイルの一覧・表示範囲・作業履歴）の保存・読み込み。
// ブラウザの localStorage に自動保存し、.sinor.json として書き出し・読み込みもできる。

import {
  DEFAULT_COMPUTE_LIMITS,
  PRELUDE,
  ROW_INTERPRETS,
  sanitizeComputeLimits,
  type ComputeLimits,
  type ExportBinding,
  type ExportTarget,
  type LiveInputKind,
  type Row,
  type RowInterpret,
  type RowSlider,
  type SourceFile,
} from './engine/program';
import { DEFAULT_VIEW, type View } from './engine/renderer';
import { DEFAULT_GRAPH_STYLE, sanitizeGraphStyle, sanitizeStyle, type GraphStyle, type RowStyle } from './engine/style';
import { buildZip, readZip } from './exporters';
import { extFromMime, type MediaAsset } from './media';
import { sanitizeView3D, type View3D } from './space/geometry';

// タイムラプス用の作業記録。その時点の、表示していたファイルの全行と見た目・設定
export interface Snapshot {
  time: number;
  file: string;
  rows: Omit<Row, 'id'>[];
  // そのときの表示範囲と時刻 t（古い記録にはない）
  view?: View;
  t?: number;
  // 2D 表示設定（方眼・軸・目盛・背景色・色モード）
  graph?: GraphStyle;
  // 3D 視点と表示設定
  view3d?: View3D;
  // タブの次元モード
  dim?: '2d' | '3d';
  // そのときの import / export 状態
  imports?: string[];
  renderImports?: string[];
  liveInputs?: LiveInputKind[];
  exports?: ExportBinding[];
  // 描画パラメータ（解像度・媒介変数の精度・許容誤差指数）
  step?: number;
  curveSteps?: number;
  tolExp?: number | null;
}

// 再生時に t が末尾（tMax）へ達したときの挙動
export type TimeEndMode = 'loop' | 'stop' | 'continue';
export const DEFAULT_T_MAX = 10;
export const DEFAULT_T_END: TimeEndMode = 'loop';

export interface Project {
  format: 'sinor';
  version: 2;
  // プロジェクトの名前。空なら無題（保存・書き出しのファイル名にも使う）
  name: string;
  files: SourceFile[];
  active: string;
  view: View;
  history: Snapshot[];
  // グラフ全体の表示設定（格子・軸・背景）
  graph: GraphStyle;
  // t スライダーの末尾（最大値）と、末尾を数式で入力したときの表記、末尾に達したときの動き
  tMax: number;
  tMaxExpr?: string;
  tEnd: TimeEndMode;
  // アップロードしたメディア（画像・音声・動画）のメタ情報。実体は IndexedDB / .sinor.zip に保存
  media?: MediaAsset[];
  // 上級者向けの計算上限オーバーライド（既定値のときは省略）
  limits?: ComputeLimits;
  // 媒介変数曲線の分割精度（既定 1500 のときは省略）
  curveSteps?: number;
}

const STORAGE_KEY = 'sinor:project';
const HISTORY_IN_IDB_KEY = 'sinor:historyInIdb';
const HISTORY_DB_NAME = 'sinor-history-v1';
const HISTORY_STORE = 'history';
const HISTORY_RECORD_KEY = 'current';
const KEYFRAME_INTERVAL = 25;

type StoredRow = Omit<Row, 'id'>;

// 保存用の history の1コマ。rows があればキーフレーム（全体）、patch があれば行差分 [開始, 削除数, ...挿入行]、
// どちらもなければ行は直前のコマと同じ（表示範囲だけの変更など）
export interface StoredSnapshot {
  time: number;
  file?: string;
  rows?: StoredRow[];
  patch?: [number, number, ...StoredRow[]];
  view?: View;
  t?: number;
  graph?: GraphStyle;
  view3d?: View3D;
  dim?: '2d' | '3d';
  imports?: string[];
  renderImports?: string[];
  liveInputs?: LiveInputKind[];
  exports?: ExportBinding[];
  step?: number;
  curveSteps?: number;
  tolExp?: number | null;
}

// 既定値と同じ項目を省いて保存サイズを抑える
function compactRow(r: StoredRow): StoredRow {
  const out: StoredRow = { latex: r.latex, color: r.color };
  if (r.hidden) out.hidden = true;
  if (r.style) out.style = r.style;
  if (r.slider) out.slider = r.slider;
  if (r.interpret && r.interpret !== 'auto') out.interpret = r.interpret;
  if (r.kind === 'note' || r.kind === 'folder') out.kind = r.kind;
  if (r.inFolder) out.inFolder = true;
  if (r.collapsed) out.collapsed = true;
  return out;
}

const sameView = (a?: View, b?: View) =>
  a === b || (!!a && !!b && a.cx === b.cx && a.cy === b.cy && a.scale === b.scale);

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const validT = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const validDim = (v: unknown): '2d' | '3d' | undefined =>
  v === '2d' || v === '3d' ? v : undefined;

const validPosNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;

const VALID_EXPORT_TARGETS = new Set<ExportTarget>([
  'camPos',
  'camTarget',
  'camFov',
  'viewRange',
  'lightDir',
  'bgColor',
  'viewCenter',
  'viewScale',
]);

function sanitizeExports(raw: unknown): ExportBinding[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<ExportTarget>();
  const out: ExportBinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Partial<ExportBinding>;
    if (typeof o.target !== 'string' || !VALID_EXPORT_TARGETS.has(o.target as ExportTarget)) continue;
    const target = o.target as ExportTarget;
    if (seen.has(target)) continue;
    const varName = typeof o.varName === 'string' ? o.varName.trim() : '';
    if (!varName) continue;
    seen.add(target);
    const space = target === 'bgColor' && o.space === 'hsv' ? 'hsv' : undefined;
    out.push({
      target,
      varName,
      ...(o.enabled === false ? { enabled: false } : {}),
      ...(space ? { space } : {}),
    });
  }
  return out;
}

function sanitizeTabList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((s) => sanitizeName(String(s))).filter((s) => s && s !== PRELUDE))];
}

function sanitizeLiveInputs(raw: unknown): LiveInputKind[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((s): s is 'pointer' => s === 'pointer'))];
}

const validView = (v: unknown): View | undefined => {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Partial<View>;
  return typeof o.cx === 'number' && typeof o.cy === 'number' && typeof o.scale === 'number' &&
    Number.isFinite(o.cx) && Number.isFinite(o.cy) && Number.isFinite(o.scale) && o.scale > 0
    ? { cx: o.cx, cy: o.cy, scale: o.scale }
    : undefined;
};

// 作業履歴を「定期キーフレーム＋行単位の splice 差分」に圧縮する
export function encodeHistory(history: Snapshot[]): StoredSnapshot[] {
  const out: StoredSnapshot[] = [];
  let prevFile: string | null = null;
  let prevRows: StoredRow[] | null = null;
  let prevKeys: string[] | null = null;
  let prevView: View | undefined;
  let prevT: number | undefined;
  let prevGraph: GraphStyle | undefined;
  let prevView3d: View3D | undefined;
  let prevDim: '2d' | '3d' | undefined;
  let prevImports: string[] | undefined;
  let prevRenderImports: string[] | undefined;
  let prevLiveInputs: LiveInputKind[] | undefined;
  let prevExports: ExportBinding[] | undefined;
  let prevStep: number | undefined;
  let prevCurveSteps: number | undefined;
  let prevTolExp: number | null | undefined;
  let sinceKey = 0;

  const extraKeyFields = (s: Snapshot): Partial<StoredSnapshot> => ({
    ...(s.view ? { view: s.view } : {}),
    ...(s.t !== undefined ? { t: s.t } : {}),
    ...(s.graph ? { graph: s.graph } : {}),
    ...(s.view3d ? { view3d: s.view3d } : {}),
    ...(s.dim ? { dim: s.dim } : {}),
    ...(s.imports !== undefined ? { imports: s.imports } : {}),
    ...(s.renderImports !== undefined ? { renderImports: s.renderImports } : {}),
    ...(s.liveInputs !== undefined ? { liveInputs: s.liveInputs } : {}),
    ...(s.exports !== undefined ? { exports: s.exports } : {}),
    ...(s.step !== undefined ? { step: s.step } : {}),
    ...(s.curveSteps !== undefined ? { curveSteps: s.curveSteps } : {}),
    ...(s.tolExp !== undefined ? { tolExp: s.tolExp } : {}),
  });

  const remember = (s: Snapshot) => {
    prevView = s.view;
    prevT = s.t;
    prevGraph = s.graph;
    prevView3d = s.view3d;
    prevDim = s.dim;
    prevImports = s.imports;
    prevRenderImports = s.renderImports;
    prevLiveInputs = s.liveInputs;
    prevExports = s.exports;
    prevStep = s.step;
    prevCurveSteps = s.curveSteps;
    prevTolExp = s.tolExp;
  };

  for (const s of history) {
    const curRows = s.rows.map(compactRow);
    const curKeys = curRows.map((r) => JSON.stringify(r));
    if (prevRows === null || prevKeys === null || s.file !== prevFile || sinceKey >= KEYFRAME_INTERVAL) {
      out.push({ time: s.time, file: s.file, rows: curRows, ...extraKeyFields(s) });
      prevFile = s.file;
      prevRows = curRows;
      prevKeys = curKeys;
      remember(s);
      sinceKey = 0;
      continue;
    }

    // 先頭と末尾で一致する行を飛ばし、変わった範囲だけ [start, deleteCount, ...inserted] にする
    let head = 0;
    const minLen = Math.min(prevKeys.length, curKeys.length);
    while (head < minLen && prevKeys[head] === curKeys[head]) head++;
    let tail = 0;
    while (tail < minLen - head && prevKeys[prevKeys.length - 1 - tail] === curKeys[curKeys.length - 1 - tail]) tail++;
    const delCount = prevKeys.length - head - tail;
    const inserted = curRows.slice(head, curRows.length - tail);

    // 変更が全体の半分以上なら、差分ではなくキーフレームにする
    if (curRows.length >= 4 && inserted.length * 2 >= curRows.length) {
      out.push({ time: s.time, file: s.file, rows: curRows, ...extraKeyFields(s) });
      prevFile = s.file;
      prevRows = curRows;
      prevKeys = curKeys;
      remember(s);
      sinceKey = 0;
      continue;
    }

    const entry: StoredSnapshot = { time: s.time };
    if (delCount > 0 || inserted.length > 0) entry.patch = [head, delCount, ...inserted];
    if (s.view && !sameView(s.view, prevView)) entry.view = s.view;
    if (s.t !== undefined && s.t !== prevT) entry.t = s.t;
    if (s.graph && !sameJson(s.graph, prevGraph)) entry.graph = s.graph;
    if (s.view3d && !sameJson(s.view3d, prevView3d)) entry.view3d = s.view3d;
    if (s.dim && s.dim !== prevDim) entry.dim = s.dim;
    if (s.imports !== undefined && !sameJson(s.imports, prevImports)) entry.imports = s.imports;
    if (s.renderImports !== undefined && !sameJson(s.renderImports, prevRenderImports)) entry.renderImports = s.renderImports;
    if (s.liveInputs !== undefined && !sameJson(s.liveInputs, prevLiveInputs)) entry.liveInputs = s.liveInputs;
    if (s.exports !== undefined && !sameJson(s.exports, prevExports)) entry.exports = s.exports;
    if (s.step !== undefined && s.step !== prevStep) entry.step = s.step;
    if (s.curveSteps !== undefined && s.curveSteps !== prevCurveSteps) entry.curveSteps = s.curveSteps;
    if (s.tolExp !== undefined && s.tolExp !== prevTolExp) entry.tolExp = s.tolExp;
    out.push(entry);
    prevRows = curRows;
    prevKeys = curKeys;
    if (s.view !== undefined) prevView = s.view;
    if (s.t !== undefined) prevT = s.t;
    if (s.graph !== undefined) prevGraph = s.graph;
    if (s.view3d !== undefined) prevView3d = s.view3d;
    if (s.dim !== undefined) prevDim = s.dim;
    if (s.imports !== undefined) prevImports = s.imports;
    if (s.renderImports !== undefined) prevRenderImports = s.renderImports;
    if (s.liveInputs !== undefined) prevLiveInputs = s.liveInputs;
    if (s.exports !== undefined) prevExports = s.exports;
    if (s.step !== undefined) prevStep = s.step;
    if (s.curveSteps !== undefined) prevCurveSteps = s.curveSteps;
    if (s.tolExp !== undefined) prevTolExp = s.tolExp;
    sinceKey++;
  }
  return out;
}

// 圧縮された履歴（および全行入りの旧形式）を Snapshot[] に展開する。
// 破損した差分フレームがあっても無視し、次のキーフレームから復旧する
export function decodeHistory(raw: unknown): Snapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: Snapshot[] = [];
  let prevFile = 'main';
  let prevRows: StoredRow[] | null = null;
  let prevView: View | undefined;
  let prevT: number | undefined;
  let prevGraph: GraphStyle | undefined;
  let prevView3d: View3D | undefined;
  let prevDim: '2d' | '3d' | undefined;
  let prevImports: string[] | undefined;
  let prevRenderImports: string[] | undefined;
  let prevLiveInputs: LiveInputKind[] | undefined;
  let prevExports: ExportBinding[] | undefined;
  let prevStep: number | undefined;
  let prevCurveSteps: number | undefined;
  let prevTolExp: number | null | undefined;

  const buildSnap = (
    time: number,
    file: string,
    rows: StoredRow[],
    view: View | undefined,
    t: number | undefined,
    graph: GraphStyle | undefined,
    view3d: View3D | undefined,
    dim: '2d' | '3d' | undefined,
    imports: string[] | undefined,
    renderImports: string[] | undefined,
    liveInputs: LiveInputKind[] | undefined,
    exports: ExportBinding[] | undefined,
    step: number | undefined,
    curveSteps: number | undefined,
    tolExp: number | null | undefined,
  ): Snapshot => ({
    time,
    file,
    rows,
    ...(view ? { view } : {}),
    ...(t !== undefined ? { t } : {}),
    ...(graph ? { graph } : {}),
    ...(view3d ? { view3d } : {}),
    ...(dim ? { dim } : {}),
    ...(imports !== undefined ? { imports } : {}),
    ...(renderImports !== undefined ? { renderImports } : {}),
    ...(liveInputs !== undefined ? { liveInputs } : {}),
    ...(exports !== undefined ? { exports } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(curveSteps !== undefined ? { curveSteps } : {}),
    ...(tolExp !== undefined ? { tolExp } : {}),
  });

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const e = item as StoredSnapshot;
    if (typeof e.time !== 'number') continue;
    const v = validView(e.view);
    const t = validT(e.t);
    const g = e.graph && typeof e.graph === 'object' ? sanitizeGraphStyle(e.graph) : undefined;
    const v3 = e.view3d && typeof e.view3d === 'object' ? sanitizeView3D(e.view3d) : undefined;
    const dim = validDim(e.dim);
    const imps = Array.isArray(e.imports) ? sanitizeTabList(e.imports) : undefined;
    const renderImps = Array.isArray(e.renderImports) ? sanitizeTabList(e.renderImports) : undefined;
    const liveImps = Array.isArray(e.liveInputs) ? sanitizeLiveInputs(e.liveInputs) : undefined;
    const exps = Array.isArray(e.exports) ? sanitizeExports(e.exports) : undefined;
    const step = validPosNum(e.step);
    const curveSteps = validPosNum(e.curveSteps);
    const hasTol = Object.prototype.hasOwnProperty.call(e, 'tolExp');
    const tolExp = hasTol ? (e.tolExp === null ? null : typeof e.tolExp === 'number' && Number.isFinite(e.tolExp) ? e.tolExp : undefined) : undefined;

    if (Array.isArray(e.rows)) {
      const rows = parseRows(e.rows).map(({ id: _, ...rest }) => compactRow(rest));
      const file = typeof e.file === 'string' && e.file ? e.file : prevFile;
      out.push(buildSnap(e.time, file, rows, v, t, g, v3, dim, imps, renderImps, liveImps, exps, step, curveSteps, tolExp));
      prevFile = file;
      prevRows = rows;
      prevView = v;
      prevT = t;
      prevGraph = g;
      prevView3d = v3;
      prevDim = dim;
      prevImports = imps;
      prevRenderImports = renderImps;
      prevLiveInputs = liveImps;
      prevExports = exps;
      prevStep = step;
      prevCurveSteps = curveSteps;
      prevTolExp = tolExp;
      continue;
    }

    // キーフレームがまだ来ていない状態での差分は無視
    if (!prevRows) continue;
    let nextRows: StoredRow[] = prevRows;
    if (Array.isArray(e.patch)) {
      const [start, delCount, ...insRaw] = e.patch;
      if (
        typeof start !== 'number' ||
        typeof delCount !== 'number' ||
        !Number.isInteger(start) ||
        !Number.isInteger(delCount) ||
        start < 0 ||
        delCount < 0 ||
        start + delCount > prevRows.length
      ) {
        // 壊れた差分は無視して次のキーフレームを待つ
        prevRows = null;
        continue;
      }
      const inserted = parseRows(insRaw).map(({ id: _, ...rest }) => compactRow(rest));
      nextRows = [...prevRows.slice(0, start), ...inserted, ...prevRows.slice(start + delCount)];
    }
    const file = typeof e.file === 'string' && e.file ? e.file : prevFile;
    const nextView = v ?? prevView;
    const nextT = t ?? prevT;
    const nextGraph = g ?? prevGraph;
    const nextView3d = v3 ?? prevView3d;
    const nextDim = dim ?? prevDim;
    const nextImports = imps !== undefined ? imps : prevImports;
    const nextRenderImports = renderImps !== undefined ? renderImps : prevRenderImports;
    const nextLiveInputs = liveImps !== undefined ? liveImps : prevLiveInputs;
    const nextExports = exps !== undefined ? exps : prevExports;
    const nextStep = step ?? prevStep;
    const nextCurveSteps = curveSteps ?? prevCurveSteps;
    const nextTolExp = hasTol ? tolExp : prevTolExp;
    out.push(buildSnap(e.time, file, nextRows, nextView, nextT, nextGraph, nextView3d, nextDim, nextImports, nextRenderImports, nextLiveInputs, nextExports, nextStep, nextCurveSteps, nextTolExp));
    prevFile = file;
    prevRows = nextRows;
    prevView = nextView;
    prevT = nextT;
    prevGraph = nextGraph;
    prevView3d = nextView3d;
    prevDim = nextDim;
    prevImports = nextImports;
    prevRenderImports = nextRenderImports;
    prevLiveInputs = nextLiveInputs;
    prevExports = nextExports;
    prevStep = nextStep;
    prevCurveSteps = nextCurveSteps;
    prevTolExp = nextTolExp;
  }
  return out;
}

function serializeProject(p: Project) {
  return { ...p, history: encodeHistory(p.history) };
}

// 行の色の順番（Ayu の色から、白地でも暗い地でも見える濃さのもの）
export const PALETTE = ['#399ee6', '#e8833a', '#2e9e7c', '#a37acc', '#e65050', '#3a9fbf'];

let nextId = 0;
export const newId = () => `r${Date.now().toString(36)}${(nextId++).toString(36)}`;

const toRows = (items: (string | [string, boolean, RowInterpret?, RowStyle?])[]): Row[] =>
  items.map((item, i) => {
    const [latex, hidden, interpret, style] = typeof item === 'string' ? [item, false, undefined, undefined] : item;
    return {
      id: newId(),
      latex,
      color: PALETTE[i % PALETTE.length],
      hidden,
      ...(interpret ? { interpret } : {}),
      ...(style ? { style } : {}),
    };
  });

// 標準ライブラリ。sinor の式で書かれていて、ユーザーが自由に書き換えられる
export const PRELUDE_ROWS = (): Row[] =>
  toRows([
    '\\operatorname{atan}_{2}\\left(y,x\\right)=\\arg\\left(x+iy\\right)',
    '\\operatorname{fract}\\left(x\\right)=x-\\operatorname{floor}\\left(x\\right)',
    '\\operatorname{hash}\\left(x\\right)=\\operatorname{fract}\\left(\\sin\\left(127.1x\\right)\\cdot43758.5453123\\right)',
    '\\operatorname{hash}_{2}\\left(x,y\\right)=\\operatorname{fract}\\left(\\sin\\left(12.9898x+78.233y\\right)\\cdot43758.5453123\\right)',
    '\\operatorname{sech}\\left(x\\right)=\\frac{1}{\\cosh x}',
    '\\operatorname{csch}\\left(x\\right)=\\frac{1}{\\sinh x}',
    '\\operatorname{coth}\\left(x\\right)=\\frac{1}{\\tanh x}',
    '\\operatorname{arcsec}\\left(x\\right)=\\arccos\\left(\\frac{1}{x}\\right)',
    '\\operatorname{arccsc}\\left(x\\right)=\\arcsin\\left(\\frac{1}{x}\\right)',
    '\\operatorname{arccot}\\left(x\\right)=\\frac{\\pi}{2}-\\arctan x',
  ]);

const SAMPLE_ROWS = (): Row[] =>
  toRows([
    [
      '\\frac{4}{5}\\le\\operatorname{Re}\\left(\\left(\\left(x+yi\\right)^{6}\\right)^{\\frac{1}{6}}\\right)\\le1',
      false,
      undefined,
      { colorExpr: 'C', colorSpace: 'hsv', fillOpacity: 1, lineHidden: true },
    ],
    [
      '\\prod_{n=0}^{2}\\left(x,y\\right)\\cdot\\left(\\cos\\theta,\\sin\\theta\\right)=0\n\\operatorname{for}\\operatorname{fract}\\left(\\frac{1}{\\left|\\left(x,y\\right)\\right|}\\right)\\ge\\frac{1}{2}\n\\operatorname{where}\\theta=\\frac{n}{3}\\tau',
      false,
      undefined,
      { colorExpr: 'C', colorSpace: 'hsv', width: 6 },
    ],
    'C=\\left(0.122+\\frac{x+y}{100},0.824,1\\right)',
  ]);

export function newProject(): Project {
  return {
    format: 'sinor',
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
    tMax: DEFAULT_T_MAX,
    tEnd: DEFAULT_T_END,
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

function openHistoryDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(HISTORY_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(HISTORY_STORE)) db.createObjectStore(HISTORY_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function hasHistoryInIdb(): boolean {
  try {
    return localStorage.getItem(HISTORY_IN_IDB_KEY) === '1';
  } catch {
    return false;
  }
}

export async function saveHistoryToIdb(history: Snapshot[]): Promise<void> {
  const db = await openHistoryDb();
  if (!db) return;
  const encoded = encodeHistory(history);
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(HISTORY_STORE, 'readwrite');
      tx.objectStore(HISTORY_STORE).put(encoded, HISTORY_RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function loadHistoryFromIdb(): Promise<Snapshot[]> {
  const db = await openHistoryDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(HISTORY_STORE, 'readonly');
      const req = tx.objectStore(HISTORY_STORE).get(HISTORY_RECORD_KEY);
      req.onsuccess = () => resolve(Array.isArray(req.result) ? decodeHistory(req.result) : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function clearHistoryFromIdb(): Promise<void> {
  try {
    localStorage.removeItem(HISTORY_IN_IDB_KEY);
  } catch {
    // 無視
  }
  const db = await openHistoryDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(HISTORY_STORE, 'readwrite');
      tx.objectStore(HISTORY_STORE).delete(HISTORY_RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function saveProject(p: Project) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(serializeProject(p)));
    // localStorage に収まった場合は IndexedDB 側の退避フラグを消す
    if (hasHistoryInIdb()) void clearHistoryFromIdb();
  } catch {
    // 容量オーバーのときは本体を localStorage に、全履歴を IndexedDB に退避して保存する
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...p, history: [] }));
      localStorage.setItem(HISTORY_IN_IDB_KEY, '1');
      void saveHistoryToIdb(p.history);
    } catch {
      // 保存できなくても動作は続ける
    }
  }
}

const sanitizeInterpret = (v: unknown): RowInterpret | undefined =>
  typeof v === 'string' && v !== 'auto' && (ROW_INTERPRETS as readonly string[]).includes(v) ? (v as RowInterpret) : undefined;

const sanitizeSlider = (v: unknown): RowSlider | undefined => {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Partial<RowSlider>;
  if (typeof o.min !== 'number' || typeof o.max !== 'number' || !Number.isFinite(o.min) || !Number.isFinite(o.max) || o.min >= o.max) {
    return undefined;
  }
  const step = typeof o.step === 'number' && Number.isFinite(o.step) && o.step > 0 ? o.step : undefined;
  return step !== undefined ? { min: o.min, max: o.max, step } : { min: o.min, max: o.max };
};

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const sanitizeColor = (v: unknown, fallback: string): string =>
  typeof v === 'string' && HEX_COLOR.test(v.trim()) ? v.trim() : fallback;

// 読み込んだ行のデータを、正しい値だけの行にする（sinor3D の保存データにも使う）
export const parseRows = (rows: unknown): Row[] =>
  (Array.isArray(rows) ? rows : []).map((r: Partial<Row>, i: number) => {
    const interpret = sanitizeInterpret(r.interpret);
    const slider = sanitizeSlider(r.slider);
    return {
      id: newId(),
      latex: String(r.latex ?? ''),
      color: sanitizeColor(r.color, PALETTE[i % PALETTE.length]),
      hidden: Boolean(r.hidden),
      style: sanitizeStyle(r.style),
      ...(slider ? { slider } : {}),
      ...(interpret ? { interpret } : {}),
      // コメント・フォルダーの行と、フォルダーに入っているかどうか（古いファイルにはない）
      ...(r.kind === 'note' || r.kind === 'folder' ? { kind: r.kind } : {}),
      ...(r.inFolder ? { inFolder: true } : {}),
      ...(r.collapsed ? { collapsed: true } : {}),
    };
  });

// 名前のないファイルを読み込んだときは、ファイル名（untitled.sinor (1).json など）から名前を付ける
export function parseProject(text: string, fileName?: string): Project {
  const data = JSON.parse(text);
  if (data?.format !== 'sinor') throw new Error('sinor のファイルではありません');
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

  const files: SourceFile[] = data.files.map(
    (
      f: {
        name?: unknown;
        rows?: unknown;
        imports?: unknown;
        renderImports?: unknown;
        liveInputs?: unknown;
        exports?: unknown;
        dim?: unknown;
        view?: unknown;
        view3d?: unknown;
      },
      i: number,
    ) => {
      const imps = sanitizeTabList(f.imports);
      const renderImps = sanitizeTabList(f.renderImports);
      const liveImps = sanitizeLiveInputs(f.liveInputs);
      const exps = sanitizeExports(f.exports);
      const fv = validView(f.view);
      const fv3 = sanitizeView3D(f.view3d);
      return {
        name: sanitizeName(String(f.name ?? `file${i + 1}`)) || `file${i + 1}`,
        rows: parseRows(f.rows),
        ...(imps.length > 0 ? { imports: imps } : {}),
        ...(renderImps.length > 0 ? { renderImports: renderImps } : {}),
        ...(liveImps.length > 0 ? { liveInputs: liveImps } : {}),
        ...(exps.length > 0 ? { exports: exps } : {}),
        ...(f.dim === '3d' ? { dim: '3d' as const } : {}),
        ...(fv ? { view: fv } : {}),
        ...(fv3 ? { view3d: fv3 } : {}),
      };
    },
  );
  if (files.length === 0) files.push({ name: 'main', rows: [] });
  const active = files.some((f) => f.name === data.active) ? data.active : files[0].name;
  const history = decodeHistory(data.history);
  const tMax = typeof data.tMax === 'number' && Number.isFinite(data.tMax) && data.tMax > 0 ? data.tMax : DEFAULT_T_MAX;
  const tMaxExpr =
    typeof data.tMaxExpr === 'string' && data.tMaxExpr.trim() !== '' && data.tMaxExpr.length <= 256
      ? data.tMaxExpr.trim()
      : undefined;
  const tEnd: TimeEndMode =
    data.tEnd === 'loop' || data.tEnd === 'stop' || data.tEnd === 'continue' ? data.tEnd : DEFAULT_T_END;
  const media: MediaAsset[] = Array.isArray(data.media)
    ? data.media
        .filter((m: unknown): m is MediaAsset => !!m && typeof m === 'object' && typeof (m as MediaAsset).id === 'string' && typeof (m as MediaAsset).name === 'string')
        .map((m: MediaAsset) => ({
          id: String(m.id),
          name: sanitizeName(String(m.name)) || 'media',
          kind: m.kind === 'audio' || m.kind === 'video' ? m.kind : 'image',
          mime: String(m.mime ?? 'application/octet-stream'),
          fileName: String(m.fileName ?? ''),
          size: Number(m.size) || 0,
          ...(typeof m.width === 'number' ? { width: m.width } : {}),
          ...(typeof m.height === 'number' ? { height: m.height } : {}),
          ...(typeof m.duration === 'number' ? { duration: m.duration } : {}),
        }))
    : [];
  const rawLimits = sanitizeComputeLimits(data.limits);
  const customLimits: ComputeLimits = {};
  if (rawLimits.maxInstances !== DEFAULT_COMPUTE_LIMITS.maxInstances) customLimits.maxInstances = rawLimits.maxInstances;
  if (rawLimits.maxCurveInstances !== DEFAULT_COMPUTE_LIMITS.maxCurveInstances) customLimits.maxCurveInstances = rawLimits.maxCurveInstances;
  if (rawLimits.maxListLength !== DEFAULT_COMPUTE_LIMITS.maxListLength) customLimits.maxListLength = rawLimits.maxListLength;
  const hasCustomLimits = Object.keys(customLimits).length > 0;
  const rawCurveSteps = typeof data.curveSteps === 'number' && Number.isFinite(data.curveSteps)
    ? Math.round(Math.min(50000, Math.max(200, data.curveSteps)))
    : 1500;
  return {
    format: 'sinor',
    version: 2,
    name,
    files,
    active,
    view,
    history,
    graph: sanitizeGraphStyle(data.graph),
    tMax,
    ...(tMaxExpr ? { tMaxExpr } : {}),
    tEnd,
    ...(media.length > 0 ? { media } : {}),
    ...(hasCustomLimits ? { limits: customLimits } : {}),
    ...(rawCurveSteps !== 1500 ? { curveSteps: rawCurveSteps } : {}),
  };
}

// ファイル名は import で書けるように英数字だけにする
export const sanitizeName = (s: string) => s.replace(/[^a-zA-Z0-9]/g, '');

// プロジェクトの名前は日本語も空白も使える。改行などの制御文字だけ除き、長すぎる分は切る
export const sanitizeProjectName = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);

// 「untitled.sinor (1).json」→「untitled」。名前のないファイルは空（無題）にする
export function nameFromFile(fileName: string): string {
  const base = fileName.replace(/\.json$/i, '').replace(/\s*\(\d+\)$/, '').replace(/\.sinor$/i, '').replace(/\s*\(\d+\)$/, '');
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

export type MediaSaveResult = 'shared' | 'needs-gesture' | 'downloaded' | 'cancelled' | 'insecure';

export function canShareFile(blob: Blob, filename: string): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (typeof navigator.share !== 'function' || typeof File !== 'function') return false;
  try {
    return navigator.canShare?.({ files: [new File([blob], filename, { type: blob.type || 'application/octet-stream' })] }) ?? false;
  } catch {
    return false;
  }
}

export async function shareFile(blob: Blob, filename: string): Promise<'shared' | 'cancelled' | 'failed'> {
  try {
    const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
    // title を混ぜると一部モバイルブラウザでファイル共有が弾かれるため files のみ渡す
    await navigator.share({ files: [file] });
    return 'shared';
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled';
    return 'failed';
  }
}

// 画像・動画はモバイルでは共有シート（「写真に保存」等）を優先し、
// 生成待ちで操作期限が切れた場合は needs-gesture を返してボタンからの再タップで確実に開く
export async function downloadMedia(blob: Blob, filename: string): Promise<MediaSaveResult> {
  const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 800px), (pointer: coarse)').matches;
  if (isMobile) {
    if (!window.isSecureContext) {
      download(blob, filename);
      return 'insecure';
    }
    if (canShareFile(blob, filename)) {
      const res = await shareFile(blob, filename);
      if (res === 'shared' || res === 'cancelled') return res;
      return 'needs-gesture';
    }
  }
  download(blob, filename);
  return 'downloaded';
}

export function downloadProject(p: Project, mediaBlobs?: Map<string, Uint8Array>) {
  const json = JSON.stringify(serializeProject(p), null, 2);
  const assets = p.media ?? [];
  if (assets.length > 0 && mediaBlobs && mediaBlobs.size > 0) {
    const enc = new TextEncoder();
    const entries: { name: string; data: Uint8Array }[] = [{ name: 'project.json', data: enc.encode(json) }];
    for (const a of assets) {
      const data = mediaBlobs.get(a.id);
      if (!data) continue;
      entries.push({ name: `media/${a.id}.${extFromMime(a.mime, a.fileName)}`, data });
    }
    download(buildZip(entries), `${fileBase(p.name)}.sinor.zip`);
    return;
  }
  download(new Blob([json], { type: 'application/json' }), `${fileBase(p.name)}.sinor.json`);
}

// .sinor.json と .sinor.zip の両方を読み込む
export async function readProjectFile(file: File): Promise<{ project: Project; blobs: Map<string, Uint8Array> }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isZip =
    file.name.toLowerCase().endsWith('.zip') ||
    (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04);
  if (isZip) {
    const entries = await readZip(bytes);
    const pjBytes = entries.get('project.json');
    if (!pjBytes) throw new Error('ZIP 内に project.json が見つかりません');
    const text = new TextDecoder('utf-8').decode(pjBytes);
    const project = parseProject(text, file.name.replace(/\.sinor\.zip$/i, '.sinor.json'));
    const blobs = new Map<string, Uint8Array>();
    for (const a of project.media ?? []) {
      const exact = entries.get(`media/${a.id}.${extFromMime(a.mime, a.fileName)}`);
      if (exact) {
        blobs.set(a.id, exact);
        continue;
      }
      for (const [k, v] of entries) {
        if (k.startsWith(`media/${a.id}.`)) {
          blobs.set(a.id, v);
          break;
        }
      }
    }
    return { project, blobs };
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  return { project: parseProject(text, file.name), blobs: new Map() };
}

// 行やフォルダーをスタイル・解釈ごとクリップボードへ書き出す／読み戻す
export function serializeClipboardRows(rows: Row[]): string {
  return JSON.stringify({
    format: 'sinor-rows',
    version: 1,
    rows: rows.map(({ id: _, ...rest }) => compactRow(rest)),
  });
}

export function parseClipboardRows(text: string): Row[] | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const data = JSON.parse(trimmed);
    if (data?.format !== 'sinor-rows' || !Array.isArray(data.rows) || data.rows.length === 0) return null;
    return parseRows(data.rows);
  } catch {
    return null;
  }
}
