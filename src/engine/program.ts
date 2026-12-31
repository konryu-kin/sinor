// 入力された全行をまとめて「プログラム」にする。
//   1. ファイルの import をたどり、使う行を集める
//   2. 各行をパースする（1行の中で改行された式もそのまま読む）
//   3. 定義（f(x)=…, a=…, a_{n}=…）を集める
//   4. 残りの行を「何を描くか」に分類する（陽関数、陰関数、点、色、音 …）
//   5. 描画する式をコンパイルする

import { bin, children, fnKey, num, subBindKey, substitute, type Clause, type CmpOp, type Cond, type ListSpec, type Node, type Statement } from './ast';
import { CONSTANTS } from './builtins';
import {
  COMPLEX,
  CompileError,
  Compiler,
  DEFAULT_MAX_DEPTH,
  RecursionError,
  ShapeError,
  displayName,
  slots,
  type Compiled,
  type Evaluator,
  type FnDef,
  type IvEvaluator,
  type PairEvaluator,
  type Param,
  type VarDef,
} from './compiler';
import {
  generateImplicit3dShader,
  generateImplicitShader,
  generateMesh3dShader,
  generatePointCloudVertexShader,
  generateShader,
  generateVolume3dShader,
  GlslUnsupported,
  type GlslImplicitCond,
  type GlslStyleExpr,
} from './glsl';
import { compileFast } from './jsgen';
import { specializeHigherOrder } from './higherOrder';
import { createLiveInputSamplers, LIVE_INPUT_NAMES, LiveInputTape, type LiveInputKind } from './liveInput';
export type { LiveInputKind };
import { isMatrixShape, shapeDims, shapeFromDims } from './matrix';
import { OdeSolver, rewriteOdeStateCalls, type OdeSystemSpec, type OdeVarSpec } from './ode';
import { resolveStyle, type BlendMode, type RowStyle, type Style } from './style';
import { definedWords, parseRowStatements, ParseError } from './parser';
import { createExternalSampler, type ExternalSampler, type SamplerBuffer } from './samplers';

export type { Evaluator, IvEvaluator } from './compiler';

// 行の解釈（描画・出力の方法）。未指定または 'auto' なら式の特徴から既定を選ぶ
export type RowInterpret =
  | 'auto'
  | 'explicit-y'
  | 'point'
  | 'parametric'
  | 'color-alpha'
  | 'color-gray'
  | 'color-hv'
  | 'color-rgb'
  | 'color-hsv'
  | 'color-hsl'
  | 'color-domain'
  | 'volume-rgb'
  | 'volume-hsv'
  | 'volume-alpha'
  | 'tone'
  | 'tone-wave'
  | 'tone-spec'
  | 'value'
  | 'equation';

export type ResolvedInterpret = Exclude<RowInterpret, 'auto'>;

export type ColorSpace = 'alpha' | 'gray' | 'hv' | 'rgb' | 'hsv' | 'hsl' | 'domain';

export interface InterpretOption {
  id: ResolvedInterpret;
  label: string;
}

export const ROW_INTERPRETS: readonly RowInterpret[] = [
  'auto',
  'explicit-y',
  'point',
  'parametric',
  'color-alpha',
  'color-gray',
  'color-hv',
  'color-rgb',
  'color-hsv',
  'color-hsl',
  'color-domain',
  'volume-rgb',
  'volume-hsv',
  'volume-alpha',
  'tone',
  'tone-wave',
  'tone-spec',
  'value',
  'equation',
];

export interface RowSlider {
  min: number;
  max: number;
  step?: number;
}

export interface Row {
  id: string;
  // 式。コメントの行は本文、フォルダーの行は名前
  latex: string;
  color: string;
  hidden?: boolean;
  style?: RowStyle;
  // 定数定義の行（a = 1.5 等）に付けるスライダーの範囲・刻み
  slider?: RowSlider;
  // この行の出力をどう解釈するか（未指定・'auto' は自動）
  interpret?: RowInterpret;
  // 行の種類。なければ式。note はコメント（計算しない）、folder は式をまとめるフォルダー
  kind?: 'note' | 'folder';
  // すぐ上のフォルダーに入っているか（フォルダーの行から下に続く、この印のついた行がその中身）
  inFolder?: boolean;
  // フォルダーを閉じているか（中身の行を一覧に出さない）
  collapsed?: boolean;
}

// 行がどのフォルダーに入っているか。フォルダーの行のすぐ下から、inFolder の行が続く間がその中身。
// 返り値は行ごとの「入っているフォルダーの行」（入っていなければ null）
export function folderOf(rows: Row[]): (Row | null)[] {
  let current: Row | null = null;
  return rows.map((r) => {
    if (r.kind === 'folder') {
      current = r;
      return null;
    }
    if (!r.inFolder) current = null;
    return current;
  });
}

// 計算に使う行だけにする。コメントとフォルダーの行は除き、隠したフォルダーの中の式は隠す（定義は使える）
export function computableRows(rows: Row[]): Row[] {
  const folders = folderOf(rows);
  const out: Row[] = [];
  rows.forEach((r, i) => {
    if (r.kind) return;
    const f = folders[i];
    out.push(f?.hidden && !r.hidden ? { ...r, hidden: true } : r);
  });
  return out;
}

export interface TabView2D {
  cx: number;
  cy: number;
  scale: number;
}

export interface TabView3D {
  yaw: number;
  pitch: number;
  range: number;
  target?: [number, number, number];
  fov?: number;
  ortho?: boolean;
  clip?: boolean;
  showBox?: boolean;
  showAxes?: boolean;
  showGrid?: boolean;
  ao?: boolean;
  shadows?: boolean;
  cullBack?: boolean;
  rayQuality?: number;
  surfaceRes?: number;
  adaptiveQuality?: boolean;
  bgMode?: 'auto' | 'light' | 'dark';
}

export type ExportTarget =
  | 'camPos'
  | 'camTarget'
  | 'camFov'
  | 'viewRange'
  | 'lightDir'
  | 'bgColor'
  | 'viewCenter'
  | 'viewScale';

export interface ExportBinding {
  target: ExportTarget;
  varName: string;
  enabled?: boolean;
  // bgColor 等の色空間解釈（未指定は 'rgb'）
  space?: 'rgb' | 'hsv';
}

export interface SourceFile {
  name: string;
  rows: Row[];
  // 定義を読み込む別ファイルの名前（UI の import チップで管理）
  imports?: string[];
  // 描画結果を関数 tab(x, y) -> (r, g, b, a) として読み込む別ファイルの名前
  renderImports?: string[];
  // 因果的入力信号（pointer 等）の import（UI の import チップで管理）
  liveInputs?: LiveInputKind[];
  // 数式の変数をカメラ・表示範囲などの外部パラメータへ出力する対応付け（UI の export 欄で管理）
  exports?: ExportBinding[];
  // タブごとの次元モード（既定は '2d'）
  dim?: '2d' | '3d';
  // タブ固有の視点（出力インポート時もこの視点の範囲で固定描画する）
  view?: TabView2D;
  view3d?: TabView3D;
}

// 別タブの描画結果を関数として参照するための依存情報
export interface TabDep {
  name: string;
  id: string;
  dim: '2d' | '3d';
  view?: TabView2D;
  view3d?: TabView3D;
  program: Program;
  buffer: SamplerBuffer | null;
  lastKey: string;
  version: number;
}

// 標準ライブラリのファイル名。どのファイルからも自動で読み込まれる
export const PRELUDE = 'prelude';

// 描画中に起きたエラー（深すぎる再帰など）を、描画側から書き込む
export interface Runtime {
  error: string | null;
}

// プロジェクトごとに警告付きで引き上げられる計算上限（上級者設定）
export interface ComputeLimits {
  maxInstances?: number;
  maxCurveInstances?: number;
  maxListLength?: number;
}

export const DEFAULT_COMPUTE_LIMITS: Required<ComputeLimits> = {
  maxInstances: 2000,
  maxCurveInstances: 100_000,
  maxListLength: 1_000_000,
};

export function sanitizeComputeLimits(raw: unknown): Required<ComputeLimits> {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_COMPUTE_LIMITS };
  const o = raw as Partial<ComputeLimits>;
  const clamp = (v: unknown, def: number, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : def;
  return {
    maxInstances: clamp(o.maxInstances, DEFAULT_COMPUTE_LIMITS.maxInstances, 100, 50_000),
    maxCurveInstances: clamp(o.maxCurveInstances, DEFAULT_COMPUTE_LIMITS.maxCurveInstances, 1_000, 1_000_000),
    maxListLength: clamp(o.maxListLength, DEFAULT_COMPUTE_LIMITS.maxListLength, 10_000, 10_000_000),
  };
}

// 行のスタイルパネルに入力された数式をコンパイルした結果
export interface StyleColorPreview {
  dim: number;
  varies: boolean;
  fns?: Evaluator[];
  colorSpace: 'rgb' | 'hsv';
}

export interface StyleFns {
  color?: Evaluator[];
  colorSpace?: 'rgb' | 'hsv';
  colorNode?: Node;
  width?: Evaluator;
  pointSize?: Evaluator;
  opacity?: Evaluator;
  opacityNode?: Node;
  fillOpacity?: Evaluator;
  fillOpacityNode?: Node;
  // x, y, z 座標に依存するか
  needsCoords?: boolean;
}

interface PlotBase {
  rowId: string;
  color: string;
  style: Style;
  styleFns?: StyleFns;
  // 1回評価するのにかかる演算数の概算
  cost: number;
  runtime: Runtime;
  // 時間 t に依存するか（false なら静的キャッシュに乗る）
  animated?: boolean;
}

export type ImplicitRel = '=' | '>' | '>=';

export type Plot =
  | (PlotBase & {
      // 'explicit-y' なら y = f(x)（x を動かして y を求める）、'explicit-x' なら x = g(y)
      kind: 'explicit-y' | 'explicit-x';
      fn: Evaluator;
    })
  | (PlotBase & {
      // 陰関数・不等式。すべての条件 g(x, y) rel 0 を満たす場所を描く
      kind: 'implicit';
      // g: 区間版（見落とさないための判定）、fn: 数値版（線を細く引く位置の計算）、isDomain: for 条件由来（境界線は引かずマスクのみ）
      conds: { g: IvEvaluator; fn: Evaluator; rel: ImplicitRel; isDomain?: boolean }[];
      // GPU で並列描画できるときのフラグメントシェーダー（未対応や破線のときは null で CPU フォールバック）
      gpuShader?: string | null;
    })
  | (PlotBase & {
      // 媒介変数表示。各成分は t を引数 a[0] として受け取る
      kind: 'parametric';
      fns: Evaluator[];
      tMin: number;
      tMax: number;
      // 範囲が t に依存するときは描画時に評価する
      tMinFn?: Evaluator;
      tMaxFn?: Evaluator;
    })
  | (PlotBase & {
      // 2 変数以上の媒介変数領域 (u_0, ..., u_{d-1}) -> (x, y)。各範囲はより下段の変数 a[0..k-1] に依存してもよい
      kind: 'parametric-region';
      fns: Evaluator[]; // a[0..d-1] = u_0..u_{d-1}
      ranges: { loFn: Evaluator; hiFn: Evaluator }[];
    })
  | (PlotBase & { kind: 'point'; fns: Evaluator[] })
  | (PlotBase & {
      // for で生成した大量の陽関数曲線（1 つのコンパイル済み関数 + フラット配列、最大 10 万本）
      kind: 'explicit-batch';
      axis: 'y' | 'x';
      fn: Evaluator;
      forStride: number;
      forValues: Float32Array;
      count: number;
    })
  | (PlotBase & {
      // for で生成した大量の媒介変数曲線（1 つのコンパイル済み関数 + フラット配列、最大 10 万本）
      kind: 'parametric-batch';
      fns: Evaluator[]; // a[0] = 媒介変数, a[1..] = for 変数
      loFn: Evaluator; // a[0..] = for 変数
      hiFn: Evaluator;
      forStride: number;
      forValues: Float32Array;
      count: number;
    })
  | (PlotBase & {
      // for で生成した大量の点群（1 つのコンパイル済み関数 + フラット配列、最大 100 万点）
      kind: 'point-cloud';
      fns: Evaluator[];
      forStride: number;
      forValues: Float32Array;
      count: number;
      // 座標計算ごと WebGL2 頂点シェーダーで並列実行できるときのシェーダー
      gpuPointShader?: string | null;
    })
  // 3次元の陽関数曲面 z = f(x, y) / x = f(y, z) / y = f(x, z)
  | (PlotBase & { kind: 'surface'; axis?: 'z' | 'x' | 'y'; fn: Evaluator; meshShader?: string | null })
  // 3次元の媒介変数曲面 (u, v) -> (x, y, z)
  | (PlotBase & {
      kind: 'parametric-surface';
      fns: Evaluator[];
      ranges: { loFn: Evaluator; hiFn: Evaluator }[];
      meshShader?: string | null;
    })
  // 3次元の陰関数曲面・不等式立体（GPU レイマーチング）
  | (PlotBase & {
      kind: 'implicit3d';
      shader: string;
      hasEq: boolean;
    })
  // 3次元の空間ボリューム（霧・発光・密度場の GPU レイマーチング）
  | (PlotBase & {
      kind: 'volume3d';
      shader: string;
    });

// 色マッピング（x, y を含む式、または定数・t の式を色として解釈したもの）
export interface ColorField {
  rowId: string;
  dims: 1 | 2 | 3 | 4;
  space: ColorSpace;
  fns: Evaluator[];
  // 複素数の色マッピング（領域彩色）なら、(実部, 虚部) をまとめて返す関数
  complex?: PairEvaluator;
  color: string;
  // 色マッピング全体に掛ける不透明度（行のスタイルの「不透明度」または数式）
  opacity: number;
  opacityFn?: Evaluator;
  opacityNode?: Node;
  blend: BlendMode;
  cost: number;
  runtime: Runtime;
  animated?: boolean;
}

export type Tone =
  | {
      kind?: 'osc';
      key: string;
      rowId: string;
      freq: Evaluator;
      amp: Evaluator;
    }
  | {
      kind: 'wave';
      key: string;
      rowId: string;
      fn: Evaluator;
    }
  | {
      kind: 'spec';
      key: string;
      rowId: string;
      freq: Evaluator; // a[0] = 媒介変数 s
      amp: Evaluator; // a[0] = 媒介変数 s
      tMin: number;
      tMax: number;
      tMinFn?: Evaluator;
      tMaxFn?: Evaluator;
    };

// 行の値。数か、点（成分の配列）
// 行の値。数、点（成分の並び）、複素数（実部と虚部）
export interface MatrixValue {
  rows: number;
  cols: number;
  data: number[];
}

export type Value = number | number[] | ComplexValue | MatrixValue;
export interface ComplexValue {
  re: number;
  im: number;
}

export interface BuildOptions {
  // 再帰の深さの上限
  maxDepth?: number;
  // 許容誤差。条件分岐の比較と陰関数・不等式の判定で、これ以内のずれなら成り立つとみなす
  tolerance?: number;
  // 3次元（sinor3D）として組み立てる。z も予約され、z = f(x, y) や x, y の式は曲面になる
  space?: boolean;
  // プロジェクト単位の計算上限（省略時は既定値）
  limits?: ComputeLimits;
  // メディア等の外部サンプラー（name -> ExternalSampler）
  samplers?: Map<string, ExternalSampler>;
  // 因果的入力信号（pointer(t) 等）の録画テープ
  liveInputTape?: LiveInputTape;
  // まだ読み込み・デコード中のメディア関数名（未定義エラーの代わりに読み込み中と表示する）
  pendingMedia?: ReadonlySet<string>;
  // 出力インポートの循環検出用（内部利用）
  _renderStack?: Set<string>;
}

export type RowVisual =
  | 'line'
  | 'ineq'
  | 'point'
  | 'color-alpha'
  | 'color-gray'
  | 'color-multi'
  | 'tone'
  // 3次元: 空間曲線・点・曲面・立体
  | 'curve3d'
  | 'point3d'
  | 'surface'
  | 'solid';

export interface QuickFix {
  label: string;
  interpret: RowInterpret;
}

export type RowResult =
  | { status: 'empty' }
  | { status: 'error'; message: string; quickFix?: QuickFix }
  | { status: 'definition'; message: string; visual?: RowVisual }
  | { status: 'value'; values: Value[]; totalCount?: number; interpret?: ResolvedInterpret; options?: InterpretOption[] }
  | { status: 'plot'; message: string; visual?: RowVisual; interpret?: ResolvedInterpret; options?: InterpretOption[] }
  | { status: 'unsupported'; message: string };

export interface Program {
  results: Map<string, RowResult>;
  plots: Plot[];
  fields: ColorField[];
  tones: Tone[];
  // 時間 t に依存する描画があるか（再生中に描き直す必要があるか）
  animated: boolean;
  // 許容誤差（描画時の陰関数・不等式の判定に使う）
  tolerance: number;
  // 色マッピングのシェーダー。GPU で描けないときは null
  shader: string | null;
  shaderError: string | null;
  // ローマン体の複数文字の名前（エディタの入力補助に使う）
  words: string[];
  // import で読み込んだファイル
  imports: string[];
  // import チップごとのエラー（循環 import・存在しないファイルなど）
  importErrors: Map<string, string>;
  // 3次元として組み立てたか
  space: boolean;
  // 出力インポートされた別タブの依存リスト
  tabDeps: TabDep[];
  // このプログラムが参照する外部サンプラー（id -> ExternalSampler）
  externalSamplers: Map<string, ExternalSampler>;
  // スタイルパネルの数式で起きたコンパイルエラー（行 ID -> メッセージ）
  styleErrors: Map<string, string>;
  // 行ごとのスタイル色数式のプレビュー情報（アイコンの色同期用）
  styleColors: Map<string, StyleColorPreview>;
  // 行ごとのスタイル数式補完で優先表示する変数名（for / where / 媒介変数 / 座標）
  styleVars: Map<string, string[]>;
  // 読み込み・デコード中のメディア関数名
  pendingMedia?: ReadonlySet<string>;
  // export 欄で紐付けた外部パラメータ評価関数（カメラ位置・注視点・表示範囲など）
  exportFns: Map<ExportTarget, Evaluator[]>;
  exportSpaces: Map<ExportTarget, 'rgb' | 'hsv'>;
  exportErrors: Map<ExportTarget, string>;
  // export 欄の候補に出す定義済み変数名（表示用）
  exportCandidates: string[];
  // 1 階 ODE のソルバー（発散時刻の警告表示・FRP 連携用）
  odeSolvers: Map<string, OdeSolver>;
  // 因果的入力信号（pointer(t) 等）を直接または間接に使用しているか（操作モード切替 UI の表示条件）
  usesLiveInput: boolean;
}

const RESERVED = new Set(['x', 'y', 't', ...Object.keys(CONSTANTS)]);
const RESERVED_3D = new Set([...RESERVED, 'z']);
// 添字の引数として無効にする名前（x, y, z, t と数学定数）
const SUB_RESERVED = new Set(['x', 'y', 'z', 't', ...Object.keys(CONSTANTS)]);
let activeLimits: Required<ComputeLimits> = { ...DEFAULT_COMPUTE_LIMITS };
let activeSpecializeExpr: ((n: Node, localNames?: Iterable<string>) => Node) | null = null;
let activeSubEntries: SubEntry[] = [];

type ExprStatement = Extract<Statement, { kind: 'expr' }>;

interface Parsed {
  row: Row;
  file: string;
  stmt: ExprStatement;
  // 同じ式枠の中に改行で並んだ複数の定義文（数列・関数列のベースケース＋一般項など）
  group?: ExprStatement[];
}

// 添字つき定義のパターン情報（呼び出し側の添字をラベルと引数に分けるのに使う）
interface SubEntry {
  base: string;
  // 各添字位置: ラベル文字列、または引数スロット (null)
  pattern: (string | null)[];
  canonical: string;
  labelCount: number;
}

export function buildProgram(sourceFiles: SourceFile[], activeName: string, options: BuildOptions = {}): Program {
  // コメントとフォルダーの行は計算しない。隠したフォルダーの中の式は描かない
  const files = sourceFiles.map((f) => (f.rows.some((r) => r.kind || r.inFolder) ? { ...f, rows: computableRows(f.rows) } : f));
  const results = new Map<string, RowResult>();
  const program: Program = {
    results,
    plots: [],
    fields: [],
    tones: [],
    animated: false,
    tolerance: options.tolerance ?? 0,
    shader: null,
    shaderError: null,
    words: [],
    imports: [],
    importErrors: new Map(),
    space: !!options.space,
    tabDeps: [],
    externalSamplers: new Map(),
    styleErrors: new Map(),
    styleColors: new Map(),
    styleVars: new Map(),
    pendingMedia: options.pendingMedia,
    exportFns: new Map(),
  exportSpaces: new Map(),
    exportErrors: new Map(),
    exportCandidates: [],
    odeSolvers: new Map(),
    usesLiveInput: false,
  };
  const reserved = program.space ? RESERVED_3D : RESERVED;
  const mediaNames = new Set<string>();
  if (options.samplers) {
    for (const s of options.samplers.values()) mediaNames.add(s.name);
  }
  if (options.pendingMedia) {
    for (const name of options.pendingMedia) mediaNames.add(name);
  }
  const byName = new Map(files.map((f) => [f.name, f]));
  const active = byName.get(activeName);
  if (!active) return program;
  const hasPointerImport = !!active.liveInputs?.includes('pointer');
  if (hasPointerImport) {
    for (const name of LIVE_INPUT_NAMES) mediaNames.add(name);
  }
  const renderTabNames = new Set<string>();
  for (const tabName of active.renderImports ?? []) {
    if (tabName !== PRELUDE && byName.has(tabName)) renderTabNames.add(tabName);
  }

  // 1. ローマン体の複数文字の名前を全ファイルから集める（補完候補に使う）
  const words = new Set<string>();
  for (const f of files) for (const r of f.rows) definedWords(r.latex).forEach((w) => words.add(w));
  program.words = [...words];

  const prevLimits = activeLimits;
  const prevSpec = activeSpecializeExpr;
  const prevSubs = activeSubEntries;
  activeLimits = sanitizeComputeLimits(options.limits);
  try {
  // 2. パース。各ファイルの imports をたどって、読み込むファイルの順番（優先度の低い順）を決める
  const parsedFiles = new Map<string, Parsed[]>();
  const parseFile = (f: SourceFile, report: boolean) => {
    if (parsedFiles.has(f.name)) return parsedFiles.get(f.name)!;
    const out = parseRows(f, report ? results : null);
    parsedFiles.set(f.name, out);
    return out;
  };

  const order: string[] = [];
  const visiting = new Set<string>();
  const visit = (name: string, fromActive: boolean) => {
    if (order.includes(name)) return;
    const f = byName.get(name);
    if (!f) {
      if (fromActive) program.importErrors.set(name, `ファイル "${name}" がありません`);
      return;
    }
    if (visiting.has(name)) {
      if (fromActive) program.importErrors.set(name, `"${name}" の import が循環しています`);
      return;
    }
    visiting.add(name);
    parseFile(f, name === activeName);
    for (const imp of f.imports ?? []) {
      if (imp === PRELUDE) continue;
      visit(imp, name === activeName);
    }
    visiting.delete(name);
    order.push(name);
  };
  if (activeName !== PRELUDE && byName.has(PRELUDE)) visit(PRELUDE, false);
  visit(activeName, false);
  program.imports = order.filter((n) => n !== activeName);

  // 3. 定義を集める。後のファイル（優先度が高い）の定義は前のファイルの定義を上書きする。
  //    右辺が別の添字つき関数（z_{lo} 等）を呼ぶときにラベルと引数を正しく区別するため、
  //    先に添字パターンを収束させてから本登録する
  const runCollect = (knownSubs: SubEntry[], reportErrors: boolean) => {
    const fns = new Map<string, FnDef & { file: string }>();
    const vars = new Map<string, VarDef & { file: string }>();
    const subEntries: SubEntry[] = [];
    const others: Parsed[] = [];
    const odeSystems: (OdeSystemSpec & { file: string })[] = [];
    let zeroPowZeroNode: { node: Node; rowId: string; isActive: boolean } | null = null;
    for (const name of order) {
      const isActive = name === activeName;
      const fnsHere = new Set<string>();
      for (const p of parsedFiles.get(name)!) {
        // 0^0 = 定数 のユーザー定義（既定は未定義 NaN）
        if (
          p.stmt.ops.length === 1 &&
          p.stmt.ops[0] === '=' &&
          p.stmt.clauses.length === 0 &&
          !p.stmt.rhsList &&
          p.stmt.items[0].k === 'bin' &&
          p.stmt.items[0].op === '^' &&
          p.stmt.items[0].a.k === 'num' &&
          p.stmt.items[0].a.v === 0 &&
          p.stmt.items[0].b.k === 'num' &&
          p.stmt.items[0].b.v === 0
        ) {
          zeroPowZeroNode = { node: p.stmt.items[1], rowId: p.row.id, isActive };
          continue;
        }
        try {
          const handled = collectDefinition(
            p,
            fns,
            vars,
            subEntries,
            knownSubs,
            fnsHere,
            reserved,
            odeSystems,
            mediaNames,
            isActive ? renderTabNames : undefined,
          );
          if (!handled && isActive) others.push(p);
        } catch (e) {
          if (reportErrors && isActive) {
            results.set(p.row.id, {
              status: 'error',
              message: errorMessage(e),
              ...(e instanceof DuplicateDefError ? { quickFix: { label: '方程式として解釈する', interpret: 'equation' as const } } : {}),
            });
          }
        }
      }
    }
    return { fns, vars, subEntries, others, odeSystems, zeroPowZeroNode };
  };

  let knownSubs: SubEntry[] = [];
  let prevSig = '';
  for (let pass = 0; pass < 4; pass++) {
    const probe = runCollect(knownSubs, false);
    const sig = probe.subEntries.map((e) => `${e.base}:${e.canonical}`).join('|');
    knownSubs = probe.subEntries;
    if (sig === prevSig) break;
    prevSig = sig;
  }
  const { fns, vars, subEntries, others, odeSystems, zeroPowZeroNode } = runCollect(knownSubs, true);
  activeSubEntries = subEntries;

  // 出力インポートされた別タブ（tab(x, y) -> (r, g, b, a)）とメディア等の外部サンプラーを関数として登録する
  const renderStack = options._renderStack ?? new Set<string>([activeName]);
  for (const tabName of active.renderImports ?? []) {
    if (tabName === PRELUDE) continue;
    const depFile = byName.get(tabName);
    if (!depFile) {
      program.importErrors.set(tabName, `ファイル "${tabName}" がありません`);
      continue;
    }
    if (renderStack.has(tabName)) {
      program.importErrors.set(tabName, `"${tabName}" の出力インポートが循環しています`);
      continue;
    }
    const depProg = buildProgram(sourceFiles, tabName, {
      ...options,
      space: depFile.dim === '3d',
      _renderStack: new Set([...renderStack, tabName]),
    });
    const dep: TabDep = {
      name: tabName,
      id: `tab:${tabName}`,
      dim: depFile.dim === '3d' ? '3d' : '2d',
      ...(depFile.view ? { view: depFile.view } : {}),
      ...(depFile.view3d ? { view3d: depFile.view3d } : {}),
      program: depProg,
      buffer: null,
      lastKey: '',
      version: 0,
    };
    program.tabDeps.push(dep);
    if (depProg.animated) program.animated = true;
    const sampler = createExternalSampler(dep.id, tabName, 'rgba2d', depProg.animated, () => dep.buffer);
    program.externalSamplers.set(sampler.id, sampler);
    const key = fnKey(tabName, 0);
    if (!fns.has(key)) {
      fns.set(key, {
        key,
        name: tabName,
        subCount: 0,
        argCount: 2,
        general: null,
        cases: [],
        external: sampler,
        file: tabName,
      });
    }
    words.add(tabName);
  }
  if (options.samplers) {
    for (const sampler of options.samplers.values()) {
      program.externalSamplers.set(sampler.id, sampler);
      const key = fnKey(sampler.name, 0);
      if (!fns.has(key)) {
        fns.set(key, {
          key,
          name: sampler.name,
          subCount: 0,
          argCount: sampler.argCount,
          general: null,
          cases: [],
          external: sampler,
          file: PRELUDE,
        });
      }
      if (sampler.name.length >= 2) words.add(sampler.name);
    }
  }
  // 因果的入力信号（pointer(t), pressed(t), clickCount(t), clickTime(n), clickPos(n)）を登録する
  const liveTape = options.liveInputTape ?? new LiveInputTape();
  if (hasPointerImport) {
    for (const sampler of createLiveInputSamplers(liveTape)) {
      const key = fnKey(sampler.name, 0);
      if (!fns.has(key)) {
        fns.set(key, {
          key,
          name: sampler.name,
          subCount: 0,
          argCount: sampler.argCount,
          general: null,
          cases: [],
          external: sampler,
          file: PRELUDE,
        });
      }
      words.add(sampler.name);
    }
  }
  if (options.pendingMedia) {
    for (const name of options.pendingMedia) {
      if (name.length >= 2) words.add(name);
    }
  }
  for (const v of vars.keys()) {
    if (v.length >= 2 && /^[a-zA-Z][a-zA-Z0-9]*$/.test(v)) words.add(v);
  }
  for (const def of fns.values()) {
    if (def.name.length >= 2 && /^[a-zA-Z][a-zA-Z0-9]*$/.test(def.name)) words.add(def.name);
  }
  // 下付き添字ラベル付きの定義（例: v_{max}, x_1, hash_2）も補完候補に出す
  for (const e of subEntries) {
    const labels = e.pattern.filter((p): p is string => p !== null);
    if (labels.length > 0 && /^[a-zA-Z][a-zA-Z0-9]*$/.test(e.base)) {
      const sub = labels.join(',');
      if (/^[a-zA-Z0-9,]+$/.test(sub)) words.add(`${e.base}_${sub}`);
    }
  }
  program.words = [...words];

  // 集めた定義の添字パターンに合わせて、すべての式の添字（ラベルと引数）を解決する
  if (subEntries.length > 0) {
    const resolve = (n: Node) => resolveSubscripts(n, subEntries);
    for (const v of vars.values()) v.body = resolve(v.body);
    for (const f of fns.values()) {
      if (f.general) f.general.body = resolve(f.general.body);
      for (const c of f.cases) c.body = resolve(c.body);
    }
    for (const o of others) {
      o.stmt = {
        ...o.stmt,
        items: o.stmt.items.map(resolve),
        clauses: o.stmt.clauses.map((cl) =>
          cl.kind === 'where'
            ? { kind: 'where', defs: cl.defs.map((d) => ({ ...d, value: resolve(d.value) })) }
            : {
                kind: 'for',
                items: cl.items.map((f) =>
                  f.kind === 'list'
                    ? { ...f, list: { ...f.list, items: f.list.items.map(resolve) } }
                    : f.kind === 'cond'
                      ? { ...f, cond: { ...f.cond, items: f.cond.items.map(resolve) } }
                      : { ...f, lo: resolve(f.lo), hi: resolve(f.hi) },
                ),
              },
        ),
      };
    }
    for (const sys of odeSystems) {
      for (const v of sys.vars) {
        v.rhs = resolve(v.rhs);
        v.t0Node = resolve(v.t0Node);
        v.initNode = resolve(v.initNode);
      }
    }
  }

  // 高階関数（関数を引数に取る関数）を呼び出しごとに単相化する（CPU / 区間演算 / GPU GLSL 共通対応）
  const hofErrorRows = new Set<string>();
  const hof = specializeHigherOrder(fns, vars, others, (rowId, err) => {
    hofErrorRows.add(rowId);
    if (active.rows.some((r) => r.id === rowId)) {
      results.set(rowId, { status: 'error', message: errorMessage(err) });
    }
  });
  activeSpecializeExpr = hof.specializeExpr;

  let zeroPowZero = NaN;
  if (zeroPowZeroNode) {
    const tmp = new Compiler(fns, vars, options.maxDepth ?? DEFAULT_MAX_DEPTH, program.tolerance, NaN);
    try {
      const resolved = subEntries.length > 0 ? resolveSubscripts(zeroPowZeroNode.node, subEntries) : zeroPowZeroNode.node;
      if (tmp.dependencies(resolved).size > 0) throw new CompileError('0^0 の定義は定数にしてください');
      zeroPowZero = tmp.compileScalar(resolved, [], '0^0 の定義').fn(NaN, NaN, []);
      if (zeroPowZeroNode.isActive) {
        results.set(zeroPowZeroNode.rowId, { status: 'definition', message: `定義（0^0 = ${fmt(zeroPowZero)}）` });
      }
    } catch (e) {
      if (zeroPowZeroNode.isActive) results.set(zeroPowZeroNode.rowId, { status: 'error', message: errorMessage(e) });
    }
  }

  const compiler = new Compiler(fns, vars, options.maxDepth ?? DEFAULT_MAX_DEPTH, program.tolerance, zeroPowZero);
  const isActiveRow = new Set(active.rows.map((r) => r.id));

  // 1 階 ODE システムをコンパイルして OdeSolver を各状態関数に紐付ける
  for (const sys of odeSystems) {
    try {
      const stateNames = new Set(sys.vars.map((v) => v.name));
      // 1. 初期時刻 t_0 の評価（連立系は全員同じ t_0）
      let t0 = NaN;
      for (const v of sys.vars) {
        const t0Node = hof.specializeExpr(v.t0Node);
        const t0Deps = compiler.dependencies(t0Node);
        if (t0Deps.size > 0) throw new CompileError('ODE の初期時刻には定数を書いてください');
        const val = compiler.compileScalar(t0Node, [], 'ODE の初期時刻').fn(NaN, NaN, []);
        if (!Number.isFinite(val)) throw new CompileError('ODE の初期時刻が有限な実数になっていません');
        if (Number.isNaN(t0)) t0 = val;
        else if (Math.abs(val - t0) > 1e-12) throw new CompileError('連立 ODE の初期時刻はすべて同じ値にしてください');
      }

      // 2. 初期値 y_0 と各状態変数の shape を決定（実数初期値でも右辺が複素数なら COMPLEX に昇格する）
      const initCompiled = sys.vars.map((v) => {
        const initNode = hof.specializeExpr(v.initNode);
        const initDeps = compiler.dependencies(initNode);
        if (initDeps.size > 0) throw new CompileError(`ODE の初期値 ${v.name}(${fmt(t0)}) に x, y, z, t は使えません`);
        const c = compiler.compile(initNode, []);
        const shape = c.pair
          ? COMPLEX
          : c.mat
            ? shapeFromDims(c.mat[0], c.mat[1])
            : c.fns.length;
        return { spec: v, compiled: c, shape };
      });
      const rewrittenRhs = sys.vars.map((v) => hof.specializeExpr(rewriteOdeStateCalls(v.rhs, stateNames, 't')));

      // 初期値が実数(1)でも右辺が複素数（例: dw/dt = i w, w(0) = 1）なら COMPLEX に昇格
      const shapes = initCompiled.map((ic) => ic.shape);
      for (let pass = 0; pass < shapes.length; pass++) {
        let promoted = false;
        let off = 0;
        const probeParams: Param[] = [
          { name: 't', offset: 0, dim: 1 },
          ...initCompiled.map((ic, idx): Param => {
            const s = shapes[idx];
            const d = slots(s);
            const p: Param =
              s === COMPLEX
                ? { name: ic.spec.name, offset: 1 + off, dim: 2, complex: true }
                : isMatrixShape(s)
                  ? { name: ic.spec.name, offset: 1 + off, dim: d, mat: shapeDims(s)! }
                  : { name: ic.spec.name, offset: 1 + off, dim: d };
            off += d;
            return p;
          }),
        ];
        for (let idx = 0; idx < shapes.length; idx++) {
          if (shapes[idx] === 1 && compiler.shape(rewrittenRhs[idx], probeParams) === COMPLEX) {
            shapes[idx] = COMPLEX;
            promoted = true;
          }
        }
        if (!promoted) break;
      }

      const varInfos: { spec: OdeVarSpec; shape: number; offset: number; dim: number }[] = [];
      const y0List: number[] = [];
      let offset = 0;
      for (let idx = 0; idx < initCompiled.length; idx++) {
        const ic = initCompiled[idx];
        const shape = shapes[idx];
        const dim = slots(shape);
        if (shape === COMPLEX) {
          if (ic.compiled.pair) {
            const [re, im] = ic.compiled.pair(NaN, NaN, []);
            y0List.push(re, im);
          } else {
            y0List.push(ic.compiled.fns[0](NaN, NaN, []), 0);
          }
        } else {
          for (const f of ic.compiled.fns) y0List.push(f(NaN, NaN, []));
        }
        varInfos.push({ spec: ic.spec, shape, offset, dim });
        offset += dim;
      }

      // 3. 右辺のコンパイル（独立変数 t が引数 0、続いて各状態変数のスロット）
      const rhsParams: Param[] = [
        { name: 't', offset: 0, dim: 1 },
        ...varInfos.map((vi): Param =>
          vi.shape === COMPLEX
            ? { name: vi.spec.name, offset: 1 + vi.offset, dim: 2, complex: true }
            : isMatrixShape(vi.shape)
              ? { name: vi.spec.name, offset: 1 + vi.offset, dim: vi.dim, mat: shapeDims(vi.shape)! }
              : { name: vi.spec.name, offset: 1 + vi.offset, dim: vi.dim },
        ),
      ];
      const rhsParamNames = ['t', ...varInfos.map((vi) => vi.spec.name)];
      const rhsFns: Evaluator[] = [];
      for (let idx = 0; idx < varInfos.length; idx++) {
        const vi = varInfos[idx];
        const rewritten = rewrittenRhs[idx];
        const rhsDeps = compiler.dependencies(rewritten, rhsParamNames);
        if (rhsDeps.has('x') || rhsDeps.has('y') || rhsDeps.has('z')) {
          throw new CompileError('1階 ODE の右辺に座標変数 x, y, z は使えません');
        }
        const rhsShape = compiler.shape(rewritten, rhsParams);
        if (rhsShape !== null && rhsShape !== vi.shape && !(vi.shape === COMPLEX && rhsShape === 1)) {
          throw new ShapeError(`d${vi.spec.name}/dt の右辺と初期値 ${vi.spec.name}(${fmt(t0)}) の形が合いません`);
        }
        const compiledRhs = compiler.compile(rewritten, rhsParams);
        if (vi.shape === COMPLEX) {
          const pairFn = compiledRhs.pair ?? ((x: number, y: number, a: number[]) => [compiledRhs.fns[0](x, y, a), 0] as [number, number]);
          rhsFns.push(
            (x, y, a) => pairFn(x, y, a)[0],
            (x, y, a) => pairFn(x, y, a)[1],
          );
        } else {
          const fast = compileFast(compiler, rewritten, rhsParams);
          const fnsList = fast ?? compiledRhs.fns;
          if (fnsList.length !== vi.dim) {
            throw new ShapeError(`d${vi.spec.name}/dt の右辺と初期値 ${vi.spec.name}(${fmt(t0)}) の次元が合いません`);
          }
          rhsFns.push(...fnsList);
        }
      }

      const sysUsesLive = rewrittenRhs.some((r) => compiler.usesLiveInput(r, rhsParamNames));
      const solver = new OdeSolver(t0, Float64Array.from(y0List), rhsFns, { usesLiveInput: sysUsesLive });
      if (sysUsesLive) {
        solver.liveInputLimit = () => liveTape.tRec;
        solver.liveInputStableLimit = () => liveTape.stableTRec;
        solver.liveInputVersion = () => liveTape.version;
        program.usesLiveInput = true;
      }
      program.odeSolvers.set(sys.rowId, solver);
      for (const vi of varInfos) {
        const def = fns.get(fnKey(vi.spec.name, 0));
        if (def) {
          def.ode = { solver, offset: vi.offset, returnShape: vi.shape, usesLiveInput: sysUsesLive };
        }
      }
      if (isActiveRow.has(sys.rowId)) {
        const names = varInfos.map((vi) => `${vi.spec.name}(t)`).join(', ');
        const prefix = varInfos.length > 1 ? '連立 1階 ODE' : '1階 ODE';
        results.set(sys.rowId, { status: 'definition', message: `${prefix}: ${names}（初期値 t = ${fmt(t0)}）` });
      }
    } catch (e) {
      for (const v of sys.vars) fns.delete(fnKey(v.name, 0));
      if (isActiveRow.has(sys.rowId)) {
        results.set(sys.rowId, { status: 'error', message: errorMessage(e) });
      }
    }
  }

  // export 候補の変数名を集め、紐付けられた export ターゲットを評価関数にコンパイルする
  const candidateNames = new Set<string>();
  for (const name of vars.keys()) {
    // 内部表記 v_{max} をユーザー向けの v_max にも見せる
    const m = /^([a-zA-Z][a-zA-Z0-9]*)_\{([a-zA-Z0-9,]+)\}$/.exec(name);
    candidateNames.add(m ? `${m[1]}_${m[2]}` : name);
  }
  program.exportCandidates = [...candidateNames];

  const EXPORT_DIMS: Record<ExportTarget, { dims: number[]; label: string }> = {
    camPos: { dims: [3], label: '3 次元の点 (x, y, z)' },
    camTarget: { dims: [3], label: '3 次元の点 (x, y, z)' },
    camFov: { dims: [1], label: '数（ラジアン）' },
    viewRange: { dims: [1], label: '正の数' },
    lightDir: { dims: [3], label: '3 次元の方向 (x, y, z)' },
    bgColor: { dims: [3, 4], label: 'RGB / HSV の組 (r, g, b[, a]) / (h, s, v[, a])' },
    viewCenter: { dims: [2], label: '2 次元の点 (x, y)' },
    viewScale: { dims: [1], label: '正の数' },
  };
  for (const b of active.exports ?? []) {
    if (b.enabled === false) continue;
    const rawName = b.varName.trim();
    if (!rawName) continue;
    const parsedVar = parseExportVarName(rawName);
    if (!parsedVar) {
      program.exportErrors.set(b.target, 'export には変数名のみ指定できます');
      continue;
    }
    const subM = /^([a-zA-Z][a-zA-Z0-9]*)_([a-zA-Z0-9,]+)$/.exec(rawName);
    const canonical = subM ? `${subM[1]}_{${subM[2]}}` : parsedVar;
    const vdef = vars.get(parsedVar) ?? vars.get(rawName) ?? vars.get(canonical);
    if (!vdef) {
      program.exportErrors.set(b.target, `変数 "${parsedVar}" が定義されていません`);
      continue;
    }
    try {
      const deps = compiler.dependencies(vdef.body);
      if (deps.has('x') || deps.has('y') || deps.has('z')) {
        program.exportErrors.set(b.target, 'export に指定する変数は x, y, z を含まない式にしてください');
        continue;
      }
      const compiled = compiler.compile(vdef.body, []);
      const exp = EXPORT_DIMS[b.target];
      if (compiled.pair || (compiled.mat && compiled.mat[1] >= 2) || !exp.dims.includes(compiled.fns.length)) {
        program.exportErrors.set(b.target, `${exp.label} が必要です`);
        continue;
      }
      const fast = compileFast(compiler, vdef.body, []);
      program.exportFns.set(b.target, fast ?? compiled.fns);
      if (b.target === 'bgColor' && b.space === 'hsv') program.exportSpaces.set(b.target, 'hsv');
      if (deps.has('t')) program.animated = true;
    } catch (e) {
      program.exportErrors.set(b.target, errorMessage(e));
    }
  }

  // 定義そのものにエラーがないか確かめる（表示中のファイルの行だけ報告する）
  for (const def of fns.values()) {
    if (def.ode) continue;
    if (hof.generatedKeys.has(def.key)) continue;
    const rowIds = [...(def.general ? [def.general.rowId] : []), ...def.cases.map((c) => c.rowId)];
    if (!rowIds.some((id) => isActiveRow.has(id))) continue;
    if (hof.hofMasks.has(def.key) || hof.fnReturnKeys.has(def.key)) {
      const mask = hof.hofMasks.get(def.key);
      const sampleParams = def.general?.params.slice(def.subCount) ?? def.cases[0]?.params.slice(def.subCount) ?? [];
      const sig = sampleParams.map((p, i) => (mask?.[i] ? `${p}` : p)).join(', ');
      const kindLabel = hof.fnReturnKeys.has(def.key) && !mask?.some(Boolean) ? '関数返し' : '高階関数';
      for (const id of rowIds) {
        if (!results.has(id)) {
          results.set(id, { status: 'definition', message: `${kindLabel} ${def.name}(${sig})` });
        }
      }
      continue;
    }
    try {
      // 引数がすべて数のときで試す。点を受け取る関数は、数では形が合わないことがあるが
      // それは呼び出す側で決まるので、ここでは形の誤り（ShapeError）は報告しない
      compiler.fnEntry(def.key, Array(def.subCount + def.argCount).fill(1));
    } catch (e) {
      if (!(e instanceof ShapeError)) {
        for (const id of rowIds) results.set(id, { status: 'error', message: errorMessage(e) });
        continue;
      }
    }
    // 有限の点の列（P_n = (1, 2), (3, 4)）は、全部の点を描く（点の定義 P = (1, 2) と同じ）
    let isPoints = false;
    if (def.length && def.subCount === 1 && def.argCount === 0) {
      try {
        const shape = compiler.fnShape(def.key, [1]);
        if (shape !== null && shape >= 2) {
          isPoints = true;
          const row = active.rows.find((r) => r.id === rowIds[0]);
          if (row && !row.hidden) {
            for (let k = 1; k <= def.length; k++) {
              const term = compiler.compile({ k: 'apply', name: def.name, sub: [num(k)], args: null }, []);
              const isAnim = compiler.dependencies({ k: 'apply', name: def.name, sub: [num(k)], args: null }).has('t');
              if (isAnim) program.animated = true;
              program.plots.push({
                rowId: row.id,
                color: row.color,
                style: resolveStyle(row.style),
                cost: term.cost,
                runtime: { error: null },
                animated: isAnim,
                kind: 'point',
                fns: term.fns,
              });
            }
          }
        }
      } catch (e) {
        for (const id of rowIds) results.set(id, { status: 'error', message: errorMessage(e) });
        continue;
      }
    }
    for (const id of rowIds) {
      if (!results.has(id)) results.set(id, { status: 'definition', message: describeFn(def, isPoints), ...(isPoints ? { visual: 'point' as const } : {}) });
    }
  }
  const rowsById = new Map(active.rows.map((r) => [r.id, r]));
  const varRowDone = new Set<string>();
  for (const def of vars.values()) {
    if (!isActiveRow.has(def.rowId) || hofErrorRows.has(def.rowId)) continue;
    // 関数値（h = g, h = \sin, h = f \circ g, h = x \mapsto ..., h = shift(g, 1)）は数値評価せず定義として扱う
    if (hof.fnVarNames.has(def.name)) {
      if (!varRowDone.has(def.rowId)) {
        varRowDone.add(def.rowId);
        results.set(def.rowId, { status: 'definition', message: `関数 ${def.name}` });
      }
      continue;
    }
    try {
      const deps = compiler.dependencies(def.body);
      const compiled = compiler.compile(def.body, []);
      const dim = compiled.fns.length;
      if (varRowDone.has(def.rowId)) continue;
      varRowDone.add(def.rowId);
      if (deps.has('x') || deps.has('y')) {
        results.set(def.rowId, { status: 'definition', message: `定義（${[...deps].join(', ')} に依存する式）` });
        continue;
      }
      // 点の定義 P = (1, 2) や列ベクトル v = A(1, 0)^\top は、その点も描く（複素数や 2×2 以上の行列は描かない）
      const isMat = !!compiled.mat && compiled.mat[1] >= 2;
      const row = rowsById.get(def.rowId)!;
      if (dim >= 2 && !compiled.pair && !isMat) {
        const isAnim = deps.has('t');
        if (isAnim) program.animated = true;
        if (!row.hidden) {
          program.plots.push({
            rowId: row.id,
            color: row.color,
            style: resolveStyle(row.style),
            cost: compiled.cost,
            runtime: { error: null },
            animated: isAnim,
            kind: 'point',
            fns: compiled.fns,
          });
        }
      }
      if (deps.size === 0) results.set(def.rowId, { status: 'value', values: [evaluate(compiled)] });
      else
        results.set(def.rowId, {
          status: 'definition',
          message: compiled.pair
            ? '定義（t で動く複素数）'
            : isMat
              ? `定義（t で動く ${compiled.mat![0]}×${compiled.mat![1]} 行列）`
              : dim >= 2
                ? `定義（t で動く ${dim} 次元の点）`
                : '定義（t に依存する式）',
          ...(!compiled.pair && !isMat && dim >= 2 ? { visual: 'point' as const } : {}),
        });
    } catch (e) {
      results.set(def.rowId, { status: 'error', message: errorMessage(e) });
    }
  }

  // 4. 描画する行を分類してコンパイルする
  for (const p of others) {
    if (hofErrorRows.has(p.row.id)) continue;
    try {
      const fastFor = tryCompileParameterizedFor(p.stmt, p.row, compiler, program);
      if (fastFor) {
        results.set(p.row.id, fastFor);
        continue;
      }
      const instances = expandLists(expandClauses(p.stmt, compiler), compiler);
      const values: Value[] = [];
      let message = '';
      let visual: RowVisual | undefined;
      let interpret: ResolvedInterpret | undefined;
      let options: InterpretOption[] | undefined;
      for (const [i, inst] of instances.entries()) {
        const r = compileRow(inst.items, p.stmt.ops, inst.ranges, inst.conds, p.row, `${p.row.id}#${i}`, compiler, program, inst.env);
        if (r.interpret) interpret = r.interpret;
        if (r.options) options = r.options;
        if (r.kind === 'value') values.push(r.value);
        else {
          message = r.message;
          visual = r.visual;
        }
      }
      if (instances.length === 0) results.set(p.row.id, { status: 'definition', message: 'for のリストが空です' });
      else if (values.length > 0) results.set(p.row.id, { status: 'value', values, interpret, options });
      else
        results.set(p.row.id, {
          status: 'plot',
          message: instances.length > 1 ? `${message} × ${instances.length}` : message,
          visual,
          interpret,
          options,
        });
    } catch (e) {
      const msg = errorMessage(e);
      const loadingMsg = pendingMediaMessage(msg, options.pendingMedia);
      results.set(p.row.id, {
        status: loadingMsg || e instanceof Unsupported ? 'unsupported' : 'error',
        message: loadingMsg ?? msg,
      });
    }
  }

  // 3次元では線・点のアイコンとスタイルを 3D 用に分ける
  if (program.space) {
    for (const [id, r] of results) {
      if ((r.status === 'plot' || r.status === 'definition') && (r.visual === 'line' || r.visual === 'point')) {
        results.set(id, { ...r, visual: r.visual === 'line' ? 'curve3d' : 'point3d' });
      }
    }
  }

  // アクティブ行（描画・変数・export・ODE）が因果的入力信号を実際に参照しているか判定する
  if (hasPointerImport && !program.usesLiveInput) {
    const checkNode = (n: Node, params: string[] = []): boolean => compiler.usesLiveInput(n, params);
    outer: for (const p of others) {
      for (const item of p.stmt.items) {
        if (checkNode(item)) {
          program.usesLiveInput = true;
          break outer;
        }
      }
      for (const c of p.stmt.clauses) {
        if (c.kind === 'where') {
          for (const d of c.defs) {
            if (checkNode(d.value)) {
              program.usesLiveInput = true;
              break outer;
            }
          }
        } else {
          for (const s of c.items) {
            if (s.kind === 'range' && (checkNode(s.lo) || checkNode(s.hi))) {
              program.usesLiveInput = true;
              break outer;
            }
            if (s.kind === 'cond' && s.cond.items.some((it) => checkNode(it))) {
              program.usesLiveInput = true;
              break outer;
            }
            if (s.kind === 'list' && s.list.items.some((it) => checkNode(it))) {
              program.usesLiveInput = true;
              break outer;
            }
          }
        }
      }
    }
    if (!program.usesLiveInput) {
      for (const def of vars.values()) {
        if (isActiveRow.has(def.rowId) && checkNode(def.body)) {
          program.usesLiveInput = true;
          break;
        }
      }
    }
    if (!program.usesLiveInput) {
      for (const b of active.exports ?? []) {
        if (b.enabled === false) continue;
        const vdef = vars.get(b.varName.trim());
        if (vdef && checkNode(vdef.body)) {
          program.usesLiveInput = true;
          break;
        }
      }
    }
  }

  // 5. 色マッピングを GPU 用のシェーダーにする
  if (program.fields.length > 0) {
    try {
      program.shader = generateShader(
        compiler,
        program.fields.map((f) => ({
          node: (f as ColorField & { node: Node }).node,
          space: f.space,
          rgb: hexToRgb(f.color),
          opacity: f.opacity,
          ...(f.opacityNode ? { opacityNode: f.opacityNode } : {}),
          blend: f.blend,
        })),
      );
    } catch (e) {
      program.shaderError = e instanceof GlslUnsupported ? e.message : String(e);
    }
  }

  return program;
  } finally {
    activeLimits = prevLimits;
    activeSpecializeExpr = prevSpec;
    activeSubEntries = prevSubs;
  }
}

class Unsupported extends Error {}

// x, y, t に依存しない式の値
function evaluate(c: Compiled): Value {
  if (c.pair) {
    const [re, im] = c.pair(NaN, NaN, []);
    return { re, im };
  }
  const vs = c.fns.map((f) => f(NaN, NaN, []));
  if (c.mat && c.mat[1] >= 2) {
    return { rows: c.mat[0], cols: c.mat[1], data: vs };
  }
  return vs.length === 1 ? vs[0] : vs;
}

function pendingMediaMessage(msg: string, pendingMedia?: ReadonlySet<string>, label?: string): string | null {
  if (!pendingMedia || pendingMedia.size === 0) return null;
  const m = /^"([^"]+)" が定義されていません$/.exec(msg);
  if (m && pendingMedia.has(m[1])) {
    return `${label ? `${label}の数式: ` : ''}メディア "${m[1]}" を読み込み中…`;
  }
  return null;
}

function errorMessage(e: unknown): string {
  if (e instanceof CompileError || e instanceof ParseError || e instanceof RecursionError || e instanceof Unsupported) {
    return e.message;
  }
  if (e instanceof RangeError) return '再帰が深すぎます';
  return String(e);
}

// export 欄に入力された LaTeX が「単一の変数名」かどうかを検証し、正規化した変数名を返す（式や数は null）
export function parseExportVarName(latex: string): string | null {
  const trimmed = latex.trim();
  if (!trimmed) return null;
  try {
    const stmts = parseRowStatements(trimmed);
    if (stmts.length !== 1) return null;
    const st = stmts[0];
    if (st.ops.length !== 0 || st.clauses.length !== 0 || st.items.length !== 1) return null;
    const n = st.items[0];
    if (n.k === 'var') return n.name;
    if (n.k === 'apply' && !n.args && n.sub && n.sub.length > 0) {
      const parts: string[] = [];
      for (let i = 0; i < n.sub.length; i++) {
        const raw = n.subRaw?.[i];
        const s = n.sub[i];
        if (raw) parts.push(raw);
        else if (s.k === 'var') parts.push(s.name);
        else if (s.k === 'num' && Number.isInteger(s.v) && s.v >= 0) parts.push(String(s.v));
        else return null;
      }
      return `${n.name}_{${parts.join(',')}}`;
    }
    return null;
  } catch {
    return null;
  }
}
function parseRows(file: SourceFile, results: Map<string, RowResult> | null): Parsed[] {
  const parsed: Parsed[] = [];

  for (const row of file.rows) {
    if (row.latex.trim() === '') {
      results?.set(row.id, { status: 'empty' });
      continue;
    }
    try {
      const stmts = parseRowStatements(row.latex);
      if (stmts.length === 1) {
        parsed.push({ row, file: file.name, stmt: stmts[0] });
      } else {
        parsed.push({ row, file: file.name, stmt: stmts[0], group: stmts });
      }
    } catch (e) {
      results?.set(row.id, { status: 'error', message: errorMessage(e) });
    }
  }
  return parsed;
}

// 式に含まれる変数名を集める（where / for の参照方向チェックに使う）
function collectVars(n: Node, out: Set<string>) {
  if (n.k === 'var') {
    out.add(n.name);
    return;
  }
  for (const ch of children(n)) collectVars(ch, out);
}

// 補足節（where / for）のルールを検証する:
// - 同じ変数名を 2 回定義しない
// - 各段が参照できるのは「より下の段」で定義された変数だけ（同じ段のカンマ区切りや上の段は不可）
function validateClauses(clauses: Clause[]) {
  const upper = new Set<string>();
  let rangeCount = 0;

  for (const cl of clauses) {
    const here = new Set<string>();
    const names =
      cl.kind === 'where'
        ? cl.defs.map((d) => d.name)
        : cl.items.filter((f): f is Extract<typeof f, { kind: 'list' | 'range' }> => f.kind !== 'cond').map((f) => f.name);
    for (const name of names) {
      if (upper.has(name) || here.has(name)) {
        throw new CompileError(`where / for で "${name}" が2回定義されています`);
      }
      here.add(name);
    }

    const exprs: Node[] = [];
    if (cl.kind === 'where') {
      for (const d of cl.defs) exprs.push(d.value);
    } else {
      for (const f of cl.items) {
        if (f.kind === 'list') {
          exprs.push(...f.list.items);
        } else if (f.kind === 'cond') {
          exprs.push(...f.cond.items);
        } else {
          rangeCount++;
          if (rangeCount > 8) throw new CompileError('連続した範囲の for（媒介変数）は 8 つまでです');
          if (RESERVED.has(f.name) && f.name !== 't') throw new CompileError(`"${f.name}" は媒介変数に使えません`);
          exprs.push(f.lo, f.hi);
        }
      }
    }

    const used = new Set<string>();
    for (const e of exprs) collectVars(e, used);
    for (const v of used) {
      if (here.has(v)) {
        throw new CompileError(`同じ行（カンマ区切り）の "${v}" は参照できません（下の行に分けて書いてください）`);
      }
      if (upper.has(v)) {
        throw new CompileError(`上の行の "${v}" は参照できません（下の行が上の行を補足する順に書いてください）`);
      }
    }

    for (const name of here) upper.add(name);
  }
}

// 定義の行の where を下の段から順に解決して本体へ埋め込む（関数の引数と同じ名前は置き換えない）
function applyWhere(stmt: ExprStatement): ExprStatement {
  if (stmt.clauses.length === 0) return stmt;
  validateClauses(stmt.clauses);

  let env = new Map<string, Node>();
  for (let k = stmt.clauses.length - 1; k >= 0; k--) {
    const cl = stmt.clauses[k];
    if (cl.kind !== 'where') continue;
    const next = new Map(env);
    for (const d of cl.defs) {
      next.set(d.name, env.size > 0 ? substitute(d.value, env) : d.value);
    }
    env = next;
  }

  const lhs = stmt.items[0];
  const isDefEq = stmt.ops.length >= 1 && stmt.ops.every((o) => o === '=');
  const shadow =
    stmt.ops.length === 1 && stmt.ops[0] === '=' && lhs.k === 'apply'
      ? [...(lhs.sub ?? []), ...(lhs.args ?? [])].flatMap((a) => {
          if (a.k === 'var') return [a.name];
          const sk = subBindKey(a);
          return sk ? [sk] : [];
        })
      : [];
  const lastIdx = stmt.items.length - 1;
  const items = stmt.items.map((n, i) => (isDefEq && i < lastIdx ? n : substitute(n, env, shadow)));
  const rhsList = stmt.rhsList && { ...stmt.rhsList, items: stmt.rhsList.items.map((n) => substitute(n, env, shadow)) };
  return rhsList ? { ...stmt, items, clauses: [], rhsList } : { ...stmt, items, clauses: [] };
}

// 添字つき定義の内部名を作る。ラベルがなければベース名そのまま、ラベルがあれば f_{unc,*} の形
function canonicalName(base: string, pattern: (string | null)[]): string {
  if (pattern.every((p) => p === null)) return base;
  return `${base}_{${pattern.map((p) => (p === null ? '*' : p)).join(',')}}`;
}

// 添字パターンをレジストリに登録する（同じパターンがすでにあれば上書き）
function registerSubEntry(entries: SubEntry[], base: string, pattern: (string | null)[], canonical: string) {
  if (pattern.length === 0) return;
  const labelCount = pattern.filter((p) => p !== null).length;
  const idx = entries.findIndex((e) => e.base === base && e.pattern.length === pattern.length && e.pattern.every((p, i) => p === pattern[i]));
  const entry: SubEntry = { base, pattern, canonical, labelCount };
  if (idx >= 0) entries[idx] = entry;
  else entries.push(entry);
}

// 添字つき呼び出しに最もよく一致する定義パターンを返す（ラベル数が多い方を優先）
function matchSubEntry(n: Extract<Node, { k: 'apply' }>, entries: SubEntry[]): SubEntry | null {
  if (!n.sub) return null;
  let best: SubEntry | null = null;
  for (const e of entries) {
    if (e.base !== n.name || e.pattern.length !== n.sub.length) continue;
    let ok = true;
    for (let i = 0; i < e.pattern.length; i++) {
      if (e.pattern[i] !== null && n.subRaw?.[i] !== e.pattern[i]) {
        ok = false;
        break;
      }
    }
    if (ok && (!best || e.labelCount > best.labelCount)) best = e;
  }
  return best;
}

// 右辺で使われている変数名を集める。
// 自分自身の再帰呼び出し（f_{p, n+1, m}）の同じ添字位置に単一の変数名としてそのまま書かれているだけ（p）や、
// 別関数の既知のラベル位置（z_{lo} の lo）は「変数の使用」としては数えない。
function collectRhsVars(n: Node, selfName: string, selfSubLen: number, knownSubs: SubEntry[], out: Set<string>) {
  if (n.k === 'var') {
    out.add(n.name);
    return;
  }
  if (n.k === 'apply' && n.sub && n.sub.length > 0) {
    if (n.name === selfName && n.sub.length === selfSubLen) {
      for (const s of n.sub) {
        if (s.k !== 'var') collectRhsVars(s, selfName, selfSubLen, knownSubs, out);
      }
      for (const a of n.args ?? []) collectRhsVars(a, selfName, selfSubLen, knownSubs, out);
      return;
    }
    const match = matchSubEntry(n, knownSubs);
    if (match) {
      for (let i = 0; i < n.sub.length; i++) {
        if (match.pattern[i] === null) collectRhsVars(n.sub[i], selfName, selfSubLen, knownSubs, out);
      }
      for (const a of n.args ?? []) collectRhsVars(a, selfName, selfSubLen, knownSubs, out);
      return;
    }
  }
  for (const ch of children(n)) collectRhsVars(ch, selfName, selfSubLen, knownSubs, out);
}

// 定義の左辺の添字を「ラベル」と「引数」に分類する。
// 変数のルール（1文字または複数文字立体）を満たし、x,y,z,t・定数・()内の引数に含まれず、
// かつ右辺に同名の変数が現れる（または有限列 b_n = 1, 2, ... の添字の）ときだけ引数になる。
function classifySubscripts(
  lhs: Extract<Node, { k: 'apply' }>,
  rhs: Node,
  argParams: string[],
  isList: boolean,
  knownSubs: SubEntry[],
): { pattern: (string | null)[]; subParams: string[] } {
  const sub = lhs.sub ?? [];
  const raw = lhs.subRaw ?? [];
  const rhsVars = new Set<string>();
  collectRhsVars(rhs, lhs.name, sub.length, knownSubs, rhsVars);
  const argSet = new Set(argParams);
  const pattern: (string | null)[] = [];
  const subParams: string[] = [];

  for (let i = 0; i < sub.length; i++) {
    const s = sub[i];
    const isValidVar = s.k === 'var' && !s.name.startsWith('#label:') && !SUB_RESERVED.has(s.name) && !argSet.has(s.name);
    if (isValidVar && (isList || rhsVars.has(s.name))) {
      pattern.push(null);
      subParams.push(s.name);
    } else {
      const label = raw[i];
      if (!label) throw new CompileError('定義の左辺の添字に式は書けません');
      pattern.push(label);
    }
  }
  return { pattern, subParams };
}

// x, y, z, t や定数そのもの（添字なし）は定義できないが、t_1, x_0 のように添字つきなら定義できる
const canDefineApply = (lhs: Extract<Node, { k: 'apply' }>, reserved: Set<string>) =>
  !reserved.has(lhs.name) || (lhs.sub !== null && lhs.sub.length > 0);

// 既に定義された名前の再定義エラー（方程式として解釈するクイックフィックスを案内する）
class DuplicateDefError extends CompileError {}

// 左辺の変数パターン（a、p_1、p_x、(p_1, p_2, p_3) 等）かどうか
function isVarPattern(n: Node, reserved: Set<string>): boolean {
  if (n.k === 'var') return !reserved.has(n.name);
  if (n.k === 'apply') return canDefineApply(n, reserved) && !n.args && subBindKey(n) !== null;
  if (n.k === 'tuple') return n.items.length >= 2 && n.items.every((it) => isVarPattern(it, reserved));
  return false;
}

// 関数の仮引数パターン（x、または (p_x, p_y) のようなタプル分解）かどうか
function isArgPattern(n: Node): boolean {
  if (n.k === 'var') return true;
  if (n.k === 'apply') return !n.args && subBindKey(n) !== null;
  if (n.k === 'tuple') return n.items.length >= 2 && n.items.every(isArgPattern);
  return false;
}

// 仮引数パターンを置換マップに展開する（タプル分解 L((p_x, p_y)) 用）
function bindArgPattern(pat: Node, val: Node, map: Map<string, Node>) {
  if (pat.k === 'var') {
    map.set(pat.name, val);
    return;
  }
  const sk = subBindKey(pat);
  if (sk) {
    map.set(sk, val);
    return;
  }
  if (pat.k === 'tuple') {
    for (let i = 0; i < pat.items.length; i++) {
      bindArgPattern(pat.items[i], { k: 'member', a: val, index: i }, map);
    }
  }
}

// 定義の行（または1式枠内の複数定義グループ）なら fns / vars に登録して true を返す
function assertNotExternalName(
  name: string,
  mediaNames?: ReadonlySet<string>,
  renderTabNames?: ReadonlySet<string>,
): void {
  if (mediaNames?.has(name)) {
    throw new CompileError(`"${name}" はメディアの関数名と重なるため定義できません`);
  }
  if (renderTabNames?.has(name)) {
    throw new CompileError(`"${name}" は出力インポートしたタブ名と重なるため定義できません`);
  }
}

function collectDefinition(
  p: Parsed,
  fns: Map<string, FnDef & { file: string }>,
  vars: Map<string, VarDef & { file: string }>,
  subEntries: SubEntry[],
  knownSubs: SubEntry[],
  fnsHere: Set<string>,
  reserved: Set<string>,
  odeSystems: (OdeSystemSpec & { file: string })[],
  mediaNames?: ReadonlySet<string>,
  renderTabNames?: ReadonlySet<string>,
): boolean {
  if (p.row.interpret === 'equation') return false;
  if (p.group) {
    collectDefinitionGroup(p.group, p.row, p.file, fns, vars, subEntries, knownSubs, fnsHere, reserved, odeSystems, mediaNames, renderTabNames);
    return true;
  }
  const { row, file } = p;
  let stmt = p.stmt;
  if (stmt.ops.length === 0 || !stmt.ops.every((o) => o === '=')) return false;
  const hasFor = stmt.clauses.some((cl) => cl.kind === 'for');

  // 連鎖等式（a = b = 1、p = (p_1, p_2, p_3) = (1, 2, 3)）またはタプル分解（(p_x, p_y) = P）
  const lhsList = stmt.items.slice(0, -1);
  if ((stmt.ops.length >= 2 || stmt.items[0].k === 'tuple') && lhsList.every((it) => isVarPattern(it, reserved))) {
    if (hasFor) throw new CompileError('定義の行には for を使えません');
    if (stmt.rhsList) throw new CompileError('複数定義の右辺にカンマ列は書けません');
    stmt = applyWhere(stmt);
    const rhs = stmt.items[stmt.items.length - 1];
    const registerVar = (name: string, body: Node, subInfo?: { base: string; pattern: string[] }) => {
      assertNotExternalName(name, mediaNames, renderTabNames);
      const prev = vars.get(name) ?? fns.get(name);
      if (prev && prev.file === file) throw new DuplicateDefError(`"${name}" は既に定義されています`);
      fns.delete(name);
      vars.set(name, { name, body, rowId: row.id, file });
      if (subInfo) registerSubEntry(subEntries, subInfo.base, subInfo.pattern, name);
    };
    const bindPattern = (pat: Node, val: Node) => {
      if (pat.k === 'var') {
        registerVar(pat.name, val);
        return;
      }
      if (pat.k === 'apply' && pat.sub) {
        const labels: string[] = [];
        for (let i = 0; i < pat.sub.length; i++) {
          const raw = pat.subRaw?.[i];
          if (raw) labels.push(raw);
          else if (pat.sub[i].k === 'num') labels.push(String((pat.sub[i] as { v: number }).v));
          else if (pat.sub[i].k === 'var') labels.push((pat.sub[i] as { name: string }).name);
          else throw new CompileError('定義の左辺の添字に式は書けません');
        }
        const canonical = canonicalName(pat.name, labels);
        registerVar(canonical, val, { base: pat.name, pattern: labels });
        return;
      }
      if (pat.k === 'tuple') {
        if (val.k === 'tuple') {
          if (pat.items.length !== val.items.length) {
            throw new CompileError(`左辺（${pat.items.length} 成分）と右辺（${val.items.length} 成分）の数が合いません`);
          }
          for (let i = 0; i < pat.items.length; i++) bindPattern(pat.items[i], val.items[i]);
        } else {
          for (let i = 0; i < pat.items.length; i++) bindPattern(pat.items[i], { k: 'member', a: val, index: i });
        }
      }
    };
    for (let i = 0; i < stmt.items.length - 1; i++) bindPattern(stmt.items[i], rhs);
    return true;
  }

  if (stmt.ops.length !== 1) return false;
  // 多段括弧の定義（例: shift(f, a)(x) = f(x - a)）を shift(f, a) = x \mapsto f(x - a) に脱糖する
  let uncurriedLhs = stmt.items[0];
  let uncurriedRhs = stmt.items[1];
  while (uncurriedLhs.k === 'callExpr') {
    const cArgs = uncurriedLhs.args;
    if (!cArgs.every((a) => a.k === 'var')) break;
    uncurriedRhs = { k: 'lambda', params: cArgs.map((a) => (a as { k: 'var'; name: string }).name), body: uncurriedRhs };
    uncurriedLhs = uncurriedLhs.callee;
  }
  if (uncurriedLhs !== stmt.items[0]) {
    stmt = { ...stmt, items: [uncurriedLhs, uncurriedRhs] };
  }
  const rawLhs = stmt.items[0];
  const canDef =
    (rawLhs.k === 'var' && !reserved.has(rawLhs.name)) ||
    (rawLhs.k === 'apply' && canDefineApply(rawLhs, reserved));
  if (hasFor && canDef) {
    throw new CompileError('定義の行には for を使えません');
  }
  const isDefLhs =
    (rawLhs.k === 'var' && !reserved.has(rawLhs.name)) ||
    (rawLhs.k === 'apply' && canDefineApply(rawLhs, reserved) && (rawLhs.args ?? []).every(isArgPattern));
  if (!isDefLhs) return false;

  stmt = applyWhere(stmt);
  const [lhs, rawRhs] = stmt.items;
  let rhs = rawRhs;

  if (lhs.k === 'var' && !reserved.has(lhs.name)) {
    assertNotExternalName(lhs.name, mediaNames, renderTabNames);
    const prev = vars.get(lhs.name) ?? fns.get(lhs.name);
    if (prev && prev.file === file) throw new DuplicateDefError(`"${lhs.name}" は既に定義されています`);
    fns.delete(lhs.name);
    vars.set(lhs.name, { name: lhs.name, body: rhs, rowId: row.id, file });
    return true;
  }

  if (lhs.k !== 'apply' || !canDefineApply(lhs, reserved)) return false;
  const args = lhs.args ?? [];
  if (!args.every(isArgPattern)) return false;
  const argBindMap = new Map<string, Node>();
  const argParams = args.map((a, idx) => {
    if (a.k === 'var') return a.name;
    const pname = `$arg${idx}`;
    bindArgPattern(a, { k: 'var', name: pname }, argBindMap);
    return pname;
  });
  if (argBindMap.size > 0) rhs = substitute(rhs, argBindMap);
  const { pattern, subParams } = classifySubscripts(lhs, rhs, argParams, !!stmt.rhsList, knownSubs);
  const canonical = canonicalName(lhs.name, pattern);

  // 添字の引数も括弧の引数もない（例: f_1 = 1、v_{\mathrm{max}} = 7）→ 普通の変数として定義
  if (subParams.length === 0 && argParams.length === 0 && !stmt.rhsList) {
    assertNotExternalName(canonical, mediaNames, renderTabNames);
    const prev = vars.get(canonical) ?? fns.get(canonical);
    if (prev && prev.file === file) throw new DuplicateDefError(`"${canonical}" は既に定義されています`);
    fns.delete(canonical);
    vars.set(canonical, { name: canonical, body: rhs, rowId: row.id, file });
    registerSubEntry(subEntries, lhs.name, pattern, canonical);
    return true;
  }

  assertNotExternalName(canonical, mediaNames, renderTabNames);
  const key = fnKey(canonical, subParams.length);
  const prev = fns.get(key);
  if (prev && prev.file === file && fnsHere.has(key)) {
    throw new DuplicateDefError(`${displayName(prev)} は既に定義されています`);
  }
  const def: FnDef & { file: string } = {
    key,
    name: canonical,
    subCount: subParams.length,
    argCount: argParams.length,
    general: null,
    cases: [],
    file,
  };
  vars.delete(canonical);
  fns.set(key, def);
  fnsHere.add(key);
  registerSubEntry(subEntries, lhs.name, pattern, canonical);

  // 列の定義 b_n = 1, 2, 3（添字 1 から順に項を並べる）
  if (stmt.rhsList) {
    if (subParams.length !== 1) {
      throw new CompileError('カンマで区切った列は、b_n = 1, 2, 3 のように添字の引数が1つの定義の右辺に書いてください');
    }
    defineList(def, subParams[0], argParams, stmt.rhsList, row.id);
    return true;
  }

  def.general = { params: [...subParams, ...argParams], body: rhs, rowId: row.id };
  return true;
}

// 1つの式枠内に改行で並んだ複数の定義（1階 ODE または数列・関数列のベースケース＋一般項）をまとめて登録する
function collectDefinitionGroup(
  group: ExprStatement[],
  row: Row,
  file: string,
  fns: Map<string, FnDef & { file: string }>,
  vars: Map<string, VarDef & { file: string }>,
  subEntries: SubEntry[],
  knownSubs: SubEntry[],
  fnsHere: Set<string>,
  reserved: Set<string>,
  odeSystems: (OdeSystemSpec & { file: string })[],
  mediaNames?: ReadonlySet<string>,
  renderTabNames?: ReadonlySet<string>,
) {
  if (group.some((st) => st.items[0]?.k === 'deriv')) {
    collectOdeGroup(group, row, file, fns, vars, fnsHere, reserved, odeSystems, mediaNames, renderTabNames);
    return;
  }
  type Item = {
    lhs: Extract<Node, { k: 'apply' }>;
    rhs: Node;
    argParams: string[];
    pattern: (string | null)[];
    subParams: string[];
  };
  const items: Item[] = [];
  for (const rawStmt of group) {
    if (rawStmt.clauses.some((cl) => cl.kind === 'for')) throw new CompileError('定義の行には for を使えません');
    const stmt = applyWhere(rawStmt);
    if (stmt.rhsList) throw new CompileError('カンマで区切った列は、ベースケースと一緒には書けません');
    const [lhs, rhs] = stmt.items;
    if (lhs.k !== 'apply' || !canDefineApply(lhs, reserved) || !lhs.sub || lhs.sub.length === 0) {
      throw new CompileError('複数段の定義は、同じ数列・関数列の初期値と一般項を並べて書いてください');
    }
    const args = lhs.args ?? [];
    if (!args.every((a) => a.k === 'var')) throw new CompileError('関数の引数は変数名にしてください');
    const argParams = args.map((a) => (a as { name: string }).name);
    const { pattern, subParams } = classifySubscripts(lhs, rhs, argParams, false, knownSubs);
    items.push({ lhs, rhs, argParams, pattern, subParams });
  }

  const base = items[0].lhs.name;
  const subLen = items[0].lhs.sub!.length;
  const argCount = items[0].argParams.length;
  if (!items.every((it) => it.lhs.name === base && it.lhs.sub!.length === subLen && it.argParams.length === argCount)) {
    throw new CompileError('同じ式の中の複数段の定義は、同じ名前・同じ添字数・同じ引数数にしてください');
  }

  const generals = items.filter((it) => it.subParams.length > 0);
  if (generals.length > 1) throw new CompileError('一般項の定義は1つだけにしてください');

  // 一般項があればそのパターンを使い、なければ（初期値だけの数列なら）数値の位置を引数スロットとする
  let pattern: (string | null)[];
  if (generals.length === 1) {
    pattern = generals[0].pattern;
  } else {
    pattern = Array.from({ length: subLen }, (_, i) => {
      const allNum = items.every((it) => constNum(it.lhs.sub![i]) !== null);
      if (allNum) return null;
      const first = items[0].lhs.subRaw?.[i];
      if (first && items.every((it) => it.lhs.subRaw?.[i] === first)) return first;
      throw new CompileError('初期値の添字はすべて数にしてください');
    });
    if (!pattern.some((p) => p === null)) throw new CompileError('複数段の定義には、変化する添字（数や変数）が必要です');
  }

  const subCount = pattern.filter((p) => p === null).length;
  const canonical = canonicalName(base, pattern);
  assertNotExternalName(canonical, mediaNames, renderTabNames);
  const key = fnKey(canonical, subCount);
  const prev = fns.get(key);
  if (prev && prev.file === file && fnsHere.has(key)) {
    throw new CompileError(`${displayName(prev)} は既に定義されています`);
  }

  const def: FnDef & { file: string } = {
    key,
    name: canonical,
    subCount,
    argCount,
    general: null,
    cases: [],
    file,
  };
  vars.delete(canonical);
  fns.set(key, def);
  fnsHere.add(key);
  registerSubEntry(subEntries, base, pattern, canonical);

  for (const it of items) {
    if (it === generals[0]) {
      def.general = { params: [...it.subParams, ...it.argParams], body: it.rhs, rowId: row.id };
      continue;
    }
    const keyVals: number[] = [];
    for (let i = 0; i < subLen; i++) {
      if (pattern[i] !== null) {
        if (it.lhs.subRaw?.[i] !== pattern[i]) {
          throw new CompileError(`初期値の添字のラベルが一般項（${pattern[i]}）と一致していません`);
        }
      } else {
        const v = constNum(it.lhs.sub![i]);
        if (v === null) throw new CompileError('初期値の添字は数にしてください');
        keyVals.push(v);
      }
    }
    if (def.cases.some((c) => c.key.every((k, i) => k === keyVals[i]))) {
      throw new CompileError(`${base}_{${keyVals.join(',')}} は既に定義されています`);
    }
    const params = [...keyVals.map((_, i) => `#${i}`), ...it.argParams];
    def.cases.push({ key: keyVals, params, body: it.rhs, rowId: row.id });
  }
}

// 1 階 ODE の式枠（例: dS/dt = ... と S(0) = ...、または連立 du/dt = v, dv/dt = -u, u(0) = 1, v(0) = 0）を収集する
function collectOdeGroup(
  group: ExprStatement[],
  row: Row,
  file: string,
  fns: Map<string, FnDef & { file: string }>,
  vars: Map<string, VarDef & { file: string }>,
  fnsHere: Set<string>,
  reserved: Set<string>,
  odeSystems: (OdeSystemSpec & { file: string })[],
  mediaNames?: ReadonlySet<string>,
  renderTabNames?: ReadonlySet<string>,
) {
  const rules = new Map<string, Node>();
  const inits = new Map<string, { t0Node: Node; initNode: Node }>();
  const order: string[] = [];
  const remember = (name: string) => {
    if (!order.includes(name)) order.push(name);
  };

  for (const rawStmt of group) {
    if (rawStmt.clauses.some((cl) => cl.kind === 'for')) throw new CompileError('ODE の定義には for を使えません');
    if (rawStmt.ops.length !== 1 || rawStmt.ops[0] !== '=') {
      throw new CompileError('1階 ODE は「dS/dt = …」と「S(0) = …」の等式で書いてください');
    }
    const stmt = applyWhere(rawStmt);
    if (stmt.rhsList) throw new CompileError('ODE の右辺にカンマ列は書けません');
    const [lhs, rhs] = stmt.items;

    if (lhs.k === 'deriv') {
      if (lhs.order || lhs.body.k === 'deriv') {
        throw new CompileError('ODE は 1 階のみ対応です（2 階以上は (位置, 速度) の連立 1 階に書き直してください）');
      }
      if (lhs.v !== 't') {
        throw new CompileError('1階 ODE の独立変数は t にしてください（例: dS/dt = …）');
      }
      let name: string | null = null;
      if (lhs.body.k === 'var') name = lhs.body.name;
      else if (
        lhs.body.k === 'apply' &&
        !lhs.body.sub &&
        lhs.body.args &&
        lhs.body.args.length === 1 &&
        lhs.body.args[0].k === 'var' &&
        lhs.body.args[0].name === 't'
      ) {
        name = lhs.body.name;
      }
      if (!name) throw new CompileError('ODE の左辺は dS/dt または d/dt S の形にしてください');
      if (reserved.has(name)) {
        throw new CompileError(`ODE の状態変数に "${name}" は使えません（S, P, u, v, w, θ などを使ってください）`);
      }
      if (rules.has(name)) throw new CompileError(`d${name}/dt が重複して定義されています`);
      rules.set(name, rhs);
      remember(name);
      continue;
    }

    if (lhs.k === 'apply' && !lhs.sub && lhs.args && lhs.args.length === 1) {
      const name = lhs.name;
      if (reserved.has(name)) {
        throw new CompileError(`ODE の状態変数に "${name}" は使えません（S, P, u, v, w, θ などを使ってください）`);
      }
      if (inits.has(name)) throw new CompileError(`${name} の初期値が重複して定義されています`);
      inits.set(name, { t0Node: lhs.args[0], initNode: rhs });
      remember(name);
      continue;
    }

    throw new CompileError('1階 ODE は「dS/dt = …」と「S(0) = …」の組で書いてください');
  }

  for (const name of order) {
    if (!rules.has(name)) throw new CompileError(`ODE の変化のルール d${name}/dt = … が書かれていません`);
    if (!inits.has(name)) throw new CompileError(`ODE の初期値 ${name}(0) = … が書かれていません`);
  }

  const odeVars: OdeVarSpec[] = [];
  for (const name of order) {
    assertNotExternalName(name, mediaNames, renderTabNames);
    const key = fnKey(name, 0);
    const prev = fns.get(key) ?? vars.get(name);
    if (prev && prev.file === file && (fnsHere.has(key) || vars.has(name))) {
      throw new DuplicateDefError(`"${name}" は既に定義されています`);
    }
    vars.delete(name);
    fns.set(key, {
      key,
      name,
      subCount: 0,
      argCount: 1,
      general: null,
      cases: [],
      file,
    });
    fnsHere.add(key);
    const init = inits.get(name)!;
    odeVars.push({ name, rhs: rules.get(name)!, t0Node: init.t0Node, initNode: init.initNode, rowId: row.id });
  }
  odeSystems.push({ rowId: row.id, file, vars: odeVars });
}

// 式の中の添字つき呼び出し（apply）を、定義の添字パターンに合わせて正規化する
function resolveSubscripts(n: Node, entries: SubEntry[]): Node {
  const r = (c: Node) => resolveSubscripts(c, entries);
  const rc = (c: { items: Node[]; ops: CmpOp[] }) => ({ items: c.items.map(r), ops: c.ops });
  switch (n.k) {
    case 'num':
    case 'var':
      return n;
    case 'bin':
      return { ...n, a: r(n.a), b: r(n.b) };
    case 'neg':
      return { ...n, a: r(n.a) };
    case 'call':
      return { ...n, args: n.args.map(r) };
    case 'apply': {
      const args = n.args?.map(r) ?? null;
      if (!n.sub) return args ? { ...n, args } : n;
      const best = matchSubEntry(n, entries);
      if (!best) {
        return { ...n, sub: n.sub.map(r), args };
      }
      const argSubs: Node[] = [];
      for (let i = 0; i < best.pattern.length; i++) {
        if (best.pattern[i] === null) argSubs.push(r(n.sub[i]));
      }
      if (argSubs.length === 0 && !args) return { k: 'var', name: best.canonical };
      return { k: 'apply', name: best.canonical, sub: argSubs.length > 0 ? argSubs : null, args };
    }
    case 'piecewise':
      return {
        ...n,
        branches: n.branches.map((b) => ({ cond: rc(b.cond), value: r(b.value) })),
        otherwise: n.otherwise ? r(n.otherwise) : null,
      };
    case 'tuple':
      return { ...n, items: n.items.map(r) };
    case 'member':
      return n.at ? { ...n, a: r(n.a), at: r(n.at) } : { ...n, a: r(n.a) };
    case 'bigop':
    case 'integral':
      return { ...n, lo: r(n.lo), hi: r(n.hi), body: r(n.body) };
    case 'deriv':
      return { ...n, body: r(n.body), at: n.at ? r(n.at) : null, ...(n.order ? { order: r(n.order) } : {}) };
    case 'lambda':
      return { ...n, body: r(n.body) };
    case 'compose':
      return { ...n, f: r(n.f), g: r(n.g) };
    case 'callExpr':
      return { ...n, callee: r(n.callee), args: n.args.map(r) };
    case 'matrix':
      return { k: 'matrix', rows: n.rows.map((row) => row.map(r)) };
    case 'transpose':
      return { ...n, a: r(n.a) };
    case 'matIndex':
      return { k: 'matIndex', a: r(n.a), row: r(n.row), col: r(n.col) };
  }
}

// 数で書かれた項の値（-3 も）。数でなければ null
const constNum = (n: Node): number | null => (n.k === 'num' ? n.v : n.k === 'neg' && n.a.k === 'num' ? -n.a.v : null);

// 列の定義を、添字 1, 2, … の初期値の行（... があれば等差数列の一般項）にする
function defineList(def: FnDef, n: string, argParams: string[], list: ListSpec, rowId: string) {
  const { items, dotsAt } = list;
  def.subNames = [n];
  if (dotsAt === null) {
    // 初期値の行では添字は引数ではないので、引数の位置を空けておく
    const params = ['#0', ...argParams];
    items.forEach((body, i) => def.cases.push({ key: [i + 1], params, body, rowId }));
    def.length = items.length;
    return;
  }
  // 1, 2, 3, ..., 10: 「...」の前の項の差で、最後の値まで続ける
  const usage = '「...」を使う列は、1, 2, 3, ..., 10 のように数を並べて、最後の値で終わらせてください';
  const vals = items.map(constNum);
  if (vals.some((v) => v === null) || items.length - dotsAt !== 1) throw new CompileError(usage);
  const before = vals.slice(0, dotsAt) as number[];
  const end = vals[dotsAt]!;
  const first = before[0];
  const d = before.length >= 2 ? before[1] - before[0] : end >= first ? 1 : -1;
  const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  if (d === 0 || !before.every((v, i) => close(v, first + i * d))) throw new CompileError('「...」の前の項は、同じ差で増える（減る）ように並べてください');
  const count = Math.round((end - first) / d) + 1;
  if (count < before.length || !close(first + (count - 1) * d, end)) {
    throw new CompileError(`終わりの値 ${end} が、${first} から ${d} ずつ進む列の項になっていません`);
  }
  if (count > activeLimits.maxListLength) throw new CompileError(`列の項が多すぎます（${activeLimits.maxListLength.toLocaleString()} 項まで）`);
  // 一般項: 添字が 1 から count までの整数なら first + (n − 1)d、それ以外は未定義
  const v: Node = { k: 'var', name: n };
  const inRange: Node = {
    k: 'piecewise',
    branches: [{ cond: { items: [num(1), v, num(count)], ops: ['<=', '<='] }, value: bin('+', num(first), bin('*', bin('-', v, num(1)), num(d))) }],
    otherwise: null,
  };
  const body: Node = {
    k: 'piecewise',
    branches: [{ cond: { items: [{ k: 'call', name: 'floor', args: [v] }, v], ops: ['='] }, value: inRange }],
    otherwise: null,
  };
  def.general = { params: [n, ...argParams], body, rowId };
  def.length = count;
}

// 式の行に列の名前だけ（b）が書かれていたら、for と同じように項ごとに展開する（b → b_1, b_2, …）。
// y = b なら横線を項の数だけ、b^2 なら各項の2乗の値の一覧。点の列 P なら全部の点を描く。
// 複数の列があれば同じ番号の項どうしを組にして、短い方の長さに合わせる
function expandLists(instances: ExpandedInstance[], c: Compiler): ExpandedInstance[] {
  const out: ExpandedInstance[] = [];
  for (const inst of instances) {
    const lists = new Map<string, number>();
    for (const n of inst.items) collectBareLists(n, c, [], lists);
    if (lists.size === 0) {
      out.push(inst);
      continue;
    }
    const len = Math.min(...lists.values());
    if (out.length + len > activeLimits.maxInstances) throw new CompileError(`列が長すぎます（${activeLimits.maxInstances.toLocaleString()} 個まで描けます）`);
    for (let k = 1; k <= len; k++) {
      const map = new Map<string, Node>([...lists.keys()].map((name) => [name, { k: 'apply', name, sub: [num(k)], args: null }]));
      const nextEnv = new Map(inst.env);
      for (const [name, node] of map) nextEnv.set(name, node);
      out.push({
        items: inst.items.map((n) => substitute(n, map)),
        ranges: inst.ranges,
        conds: inst.conds.map((cd) => ({ items: cd.items.map((n) => substitute(n, map)), ops: cd.ops })),
        env: nextEnv,
      });
    }
  }
  return out;
}

// 式の中の「添字のない列の名前」と、その列の長さを集める。∑ の添字などで隠れた名前と、|b| の中は除く
function collectBareLists(n: Node, c: Compiler, bound: string[], out: Map<string, number>) {
  if (n.k === 'var') {
    const len = bound.includes(n.name) ? null : c.listLength(n.name);
    if (len !== null) out.set(n.name, len);
    return;
  }
  if (n.k === 'call' && n.name === 'abs' && n.args.length === 1 && n.args[0].k === 'var' && c.listLength(n.args[0].name) !== null) {
    return;
  }
  if (n.k === 'bigop' || n.k === 'integral') {
    collectBareLists(n.lo, c, bound, out);
    collectBareLists(n.hi, c, bound, out);
    collectBareLists(n.body, c, [...bound, n.v], out);
    return;
  }
  if (n.k === 'deriv') {
    if (n.order) collectBareLists(n.order, c, bound, out);
    if (n.at) {
      collectBareLists(n.at, c, bound, out);
      collectBareLists(n.body, c, [...bound, n.v], out);
    } else {
      collectBareLists(n.body, c, bound, out);
    }
    return;
  }
  for (const ch of children(n)) collectBareLists(ch, c, bound, out);
}

function describeFn(def: FnDef, isPoints = false): string {
  const name = displayName(def);
  if (def.subCount > 0) {
    const kind = def.argCount > 0 ? '関数列' : isPoints ? '点列' : '数列';
    // 有限の列は項の数、漸化式は初期値の数
    const extra = def.length ? `（${def.length} 項）` : def.cases.length > 0 ? `（初期値 ${def.cases.length} 個）` : '';
    return `${kind} ${name}${extra}`;
  }
  return `関数 ${def.name}(${def.general?.params.join(', ') ?? ''})`;
}

// for 0 <= t <= 1 の範囲（媒介変数）。t に依存するときは loFn / hiFn を使う
interface ParamRange {
  name: string;
  lo: number;
  hi: number;
  loFn?: Evaluator;
  hiFn?: Evaluator;
  dynamic?: boolean;
}

interface ExpandedInstance {
  items: Node[];
  ranges: ParamRange[];
  conds: Cond[];
  env?: Map<string, Node>;
}

// where / for の補足節を「下の段が上の段を補足する」向き（下から上）に展開する
function expandClauses(stmt: ExprStatement, c: Compiler): ExpandedInstance[] {
  if (stmt.clauses.length === 0) return [{ items: stmt.items, ranges: [], conds: [] }];
  validateClauses(stmt.clauses);

  type RawRange = { name: string; lo: Node; hi: Node };
  type State = { env: Map<string, Node>; ranges: RawRange[]; conds: Cond[] };
  let states: State[] = [{ env: new Map(), ranges: [], conds: [] }];

  for (let k = stmt.clauses.length - 1; k >= 0; k--) {
    const cl = stmt.clauses[k];
    if (cl.kind === 'where') {
      for (const st of states) {
        const nextEnv = new Map(st.env);
        for (const d of cl.defs) {
          nextEnv.set(d.name, st.env.size > 0 ? substitute(d.value, st.env) : d.value);
        }
        st.env = nextEnv;
      }
      continue;
    }

    const listItems = cl.items.filter((f): f is Extract<typeof f, { kind: 'list' }> => f.kind === 'list');
    const rangeItems = cl.items.filter((f): f is Extract<typeof f, { kind: 'range' }> => f.kind === 'range');
    const condItems = cl.items.filter((f): f is Extract<typeof f, { kind: 'cond' }> => f.kind === 'cond');
    const nextStates: State[] = [];

    for (const st of states) {
      const ranges =
        rangeItems.length > 0
          ? [
              ...st.ranges,
              ...rangeItems.map((r) => ({
                name: r.name,
                lo: st.env.size > 0 ? substitute(r.lo, st.env) : r.lo,
                hi: st.env.size > 0 ? substitute(r.hi, st.env) : r.hi,
              })),
            ]
          : st.ranges;
      const conds =
        condItems.length > 0
          ? [
              ...st.conds,
              ...condItems.map((ci) => ({
                items: st.env.size > 0 ? ci.cond.items.map((n) => substitute(n, st.env)) : ci.cond.items,
                ops: ci.cond.ops,
              })),
            ]
          : st.conds;
      if (listItems.length === 0) {
        nextStates.push({ env: st.env, ranges, conds });
        continue;
      }
      // 同じ for 行内のカンマ区切りは並列に st.env で評価し、直積をとる
      const valueLists = listItems.map((f) => ({
        name: f.name,
        values: listValues(
          st.env.size > 0 ? { ...f.list, items: f.list.items.map((n) => substitute(n, st.env)) } : f.list,
          c,
        ),
      }));
      let combos: Map<string, Node>[] = [st.env];
      for (const vl of valueLists) {
        const grown: Map<string, Node>[] = [];
        for (const env of combos) {
          for (const v of vl.values) {
            const e = new Map(env);
            e.set(vl.name, num(v));
            grown.push(e);
            if (nextStates.length + grown.length > activeLimits.maxInstances) {
              throw new CompileError(`for の組み合わせが多すぎます（${activeLimits.maxInstances.toLocaleString()} 個まで）`);
            }
          }
        }
        combos = grown;
      }
      for (const env of combos) nextStates.push({ env, ranges, conds });
    }
    states = nextStates;
  }

  return states.map((st) => {
    const compiledRanges: ParamRange[] = [];
    const outerNames: string[] = [];
    for (let i = 0; i < st.ranges.length; i++) {
      const r = st.ranges[i];
      compiledRanges.push(compileRange(r.name, r.lo, r.hi, c, outerNames));
      outerNames.push(r.name);
    }
    return {
      items: st.env.size > 0 ? stmt.items.map((n) => substitute(n, st.env)) : stmt.items,
      ranges: compiledRanges,
      conds: st.conds.map((cd) => ({
        items: st.env.size > 0 ? cd.items.map((n) => substitute(n, st.env)) : cd.items,
        ops: cd.ops,
      })),
      ...(st.env.size > 0 ? { env: st.env } : {}),
    };
  });
}

function compileRange(name: string, loNode: Node, hiNode: Node, c: Compiler, outerNames: string[] = []): ParamRange {
  const outerParams: Param[] = outerNames.map((n, idx) => ({ name: n, offset: idx, dim: 1 }));
  const loDeps = c.dependencies(loNode, outerNames);
  const hiDeps = c.dependencies(hiNode, outerNames);
  if (loDeps.has('x') || loDeps.has('y') || hiDeps.has('x') || hiDeps.has('y')) {
    throw new CompileError('媒介変数の範囲は x, y を含まない式にしてください');
  }
  const loFn = compileFast(c, loNode, outerParams)?.[0] ?? c.compileScalar(loNode, outerParams, '媒介変数の下限').fn;
  const hiFn = compileFast(c, hiNode, outerParams)?.[0] ?? c.compileScalar(hiNode, outerParams, '媒介変数の上限').fn;
  const dynamic = loDeps.has('t') || hiDeps.has('t') || outerNames.length > 0;
  const lo = outerNames.length > 0 ? NaN : loFn(NaN, NaN, []);
  const hi = outerNames.length > 0 ? NaN : hiFn(NaN, NaN, []);
  if (!dynamic && !(lo < hi)) throw new CompileError('媒介変数の範囲は「下限 < 上限」にしてください');
  return dynamic ? { name, lo, hi, loFn, hiFn, dynamic: true } : { name, lo, hi, loFn, hiFn };
}

function constant(n: Node, c: Compiler): number {
  if (c.dependencies(n).size > 0) throw new CompileError('範囲やリストの値は x, y, t を含まない式にしてください');
  return c.compileScalar(n, [], '範囲やリストの値').fn(NaN, NaN, []);
}

function listValues(list: { items: Node[]; dotsAt: number | null }, c: Compiler): number[] {
  // for k = b（定義済みの有限数列をそのまま渡す）
  if (list.dotsAt === null && list.items.length === 1 && list.items[0].k === 'var') {
    const name = list.items[0].name;
    const len = c.listLength(name);
    if (len !== null) {
      const out: number[] = [];
      for (let k = 1; k <= len; k++) {
        out.push(constant({ k: 'apply', name, sub: [num(k)], args: null }, c));
      }
      return out;
    }
  }
  const vals = list.items.map((n) => constant(n, c));
  if (list.dotsAt === null) return vals;
  // [a ... b] は 1 刻み、[a, b ... c] は (b - a) 刻み
  const before = vals.slice(0, list.dotsAt);
  const end = vals[list.dotsAt];
  const start = before[before.length - 1];
  const step = before.length >= 2 ? before[before.length - 1] - before[before.length - 2] : start <= end ? 1 : -1;
  if (step === 0 || Math.sign(end - start) * Math.sign(step) < 0) return before;
  const out = before.slice(0, -1);
  for (let i = 0; ; i++) {
    const v = start + step * i;
    if ((step > 0 && v > end + 1e-9 * Math.abs(step)) || (step < 0 && v < end - 1e-9 * Math.abs(step))) break;
    out.push(parseFloat(v.toPrecision(12)));
    if (out.length > activeLimits.maxInstances) throw new CompileError(`リストが長すぎます（${activeLimits.maxInstances.toLocaleString()} 個まで）`);
  }
  return [...out, ...vals.slice(list.dotsAt + 1)];
}

// for リストを AST 複製なしでフラットな Float64Array に展開し、点群・値（最大 100 万）や陽関数・媒介変数曲線（最大 10 万）を 1 回のコンパイルで扱う
function tryCompileParameterizedFor(
  stmt: ExprStatement,
  row: Row,
  c: Compiler,
  program: Program,
): RowResult | null {
  if (stmt.clauses.length === 0) return null;
  if (stmt.ops.length > 1 || (stmt.ops.length === 1 && stmt.ops[0] !== '=')) return null;
  if (program.space && stmt.ops.length > 0) return null;
  let hasListFor = false;
  let rangeCount = 0;
  let rangeRaw: { name: string; lo: Node; hi: Node } | null = null;
  for (const cl of stmt.clauses) {
    if (cl.kind !== 'for') continue;
    for (const f of cl.items) {
      if (f.kind === 'list') hasListFor = true;
      else if (f.kind === 'cond') return null;
      else rangeCount++;
    }
  }
  if (!hasListFor || rangeCount >= 2) return null;

  validateClauses(stmt.clauses);

  // 下から上に where を記号展開しつつ、for 変数の組み合わせをフラットな Float64Array に積む
  let whereEnv = new Map<string, Node>();
  let varNames: string[] = [];
  let count = 1;
  let grid = new Float64Array(0);

  for (let k = stmt.clauses.length - 1; k >= 0; k--) {
    const cl = stmt.clauses[k];
    if (cl.kind === 'where') {
      const nextWhere = new Map(whereEnv);
      for (const d of cl.defs) {
        nextWhere.set(d.name, whereEnv.size > 0 ? substitute(d.value, whereEnv) : d.value);
      }
      whereEnv = nextWhere;
      continue;
    }

    const rangeItems = cl.items.filter((f): f is Extract<typeof f, { kind: 'range' }> => f.kind === 'range');
    if (rangeItems.length === 1) {
      const r = rangeItems[0];
      rangeRaw = {
        name: r.name,
        lo: whereEnv.size > 0 ? substitute(r.lo, whereEnv) : r.lo,
        hi: whereEnv.size > 0 ? substitute(r.hi, whereEnv) : r.hi,
      };
    }

    const listItems = cl.items.filter((f): f is Extract<typeof f, { kind: 'list' }> => f.kind === 'list');
    if (listItems.length === 0) continue;

    const prevParams: Param[] = varNames.map((name, idx) => ({ name, offset: idx, dim: 1 }));
    const prevStride = varNames.length;
    const itemFns = listItems.map((f) => {
      const nodes = whereEnv.size > 0 ? f.list.items.map((n) => substitute(n, whereEnv)) : f.list.items;
      // for k = b（定義済みの有限数列参照）
      if (f.list.dotsAt === null && nodes.length === 1 && nodes[0].k === 'var') {
        const seqName = nodes[0].name;
        const seqLen = c.listLength(seqName);
        if (seqLen !== null) {
          const seqVals: number[] = [];
          for (let idx = 1; idx <= seqLen; idx++) {
            seqVals.push(constant({ k: 'apply', name: seqName, sub: [num(idx)], args: null }, c));
          }
          return { name: f.name, dotsAt: null as number | null, fns: [] as Evaluator[], fixed: seqVals };
        }
      }
      const fns = nodes.map((n) => {
        const deps = c.dependencies(n, varNames);
        if (deps.has('x') || deps.has('y') || deps.has('t')) {
          throw new CompileError('範囲やリストの値は x, y, t を含まない式にしてください');
        }
        return compileFast(c, n, prevParams)?.[0] ?? c.compileScalar(n, prevParams, '範囲やリストの値').fn;
      });
      return { name: f.name, dotsAt: f.list.dotsAt, fns, fixed: null as number[] | null };
    });

    const addCount = listItems.length;
    const nextStride = prevStride + addCount;
    let cap = Math.max(64, Math.min(activeLimits.maxListLength, count * 8));
    let nextGrid = new Float64Array(cap * nextStride);
    let nextCount = 0;
    const argBuf = new Array<number>(prevStride);

    const evalOneList = (item: (typeof itemFns)[number]): number[] => {
      if (item.fixed) return item.fixed;
      const vals = item.fns.map((fn) => fn(NaN, NaN, argBuf));
      if (item.dotsAt === null) return vals;
      const before = vals.slice(0, item.dotsAt);
      const end = vals[item.dotsAt];
      const start = before[before.length - 1];
      const step = before.length >= 2 ? before[before.length - 1] - before[before.length - 2] : start <= end ? 1 : -1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step) || step === 0 || Math.sign(end - start) * Math.sign(step) < 0) {
        return before;
      }
      const out = before.slice(0, -1);
      for (let i = 0; ; i++) {
        const v = start + step * i;
        if ((step > 0 && v > end + 1e-9 * Math.abs(step)) || (step < 0 && v < end - 1e-9 * Math.abs(step))) break;
        out.push(parseFloat(v.toPrecision(12)));
        if (out.length > activeLimits.maxListLength) {
          throw new CompileError(`リストが長すぎます（${activeLimits.maxListLength.toLocaleString()} 個まで）`);
        }
      }
      return [...out, ...vals.slice(item.dotsAt + 1)];
    };

    const ensureCap = (need: number) => {
      if (need <= cap) return;
      let nc = cap;
      while (nc < need) nc = Math.min(activeLimits.maxListLength, nc * 2);
      const grown = new Float64Array(nc * nextStride);
      grown.set(nextGrid.subarray(0, nextCount * nextStride));
      nextGrid = grown;
      cap = nc;
    };

    const curAdded = new Float64Array(addCount);
    const emitCombos = (lists: number[][], depth: number, rowOffset: number) => {
      if (depth === lists.length) {
        if (nextCount >= activeLimits.maxListLength) {
          throw new CompileError(`for の組み合わせが多すぎます（${activeLimits.maxListLength.toLocaleString()} 個まで）`);
        }
        ensureCap(nextCount + 1);
        const dst = nextCount * nextStride;
        for (let p = 0; p < prevStride; p++) nextGrid[dst + p] = grid[rowOffset + p];
        for (let a = 0; a < addCount; a++) nextGrid[dst + prevStride + a] = curAdded[a];
        nextCount++;
        return;
      }
      for (const v of lists[depth]) {
        curAdded[depth] = v;
        emitCombos(lists, depth + 1, rowOffset);
      }
    };

    for (let r = 0; r < count; r++) {
      const rowOffset = r * prevStride;
      for (let p = 0; p < prevStride; p++) argBuf[p] = grid[rowOffset + p];
      const lists = itemFns.map(evalOneList);
      emitCombos(lists, 0, rowOffset);
    }

    varNames = [...varNames, ...listItems.map((f) => f.name)];
    grid = nextGrid;
    count = nextCount;
    if (count === 0) return { status: 'definition', message: 'for のリストが空です' };
  }

  const items = whereEnv.size > 0 ? stmt.items.map((n) => substitute(n, whereEnv)) : stmt.items;
  const params: Param[] = varNames.map((name, idx) => ({ name, offset: idx, dim: 1 }));
  // 数列の名前そのもの（リストブロードキャスト）を含む式は既存パスに任せる
  const broadcastLists = new Map<string, number>();
  for (const it of items) collectBareLists(it, c, varNames, broadcastLists);
  if (broadcastLists.size > 0) {
    if (count > activeLimits.maxInstances) {
      throw new CompileError(`この式の種類の for は ${activeLimits.maxInstances.toLocaleString()} 個までです（点・値は ${activeLimits.maxListLength.toLocaleString()} 個、曲線は ${activeLimits.maxCurveInstances.toLocaleString()} 本まで対応）`);
    }
    return null;
  }

  // 等式 y = f(x) / x = g(y) の大量 for（最大 10 万本）
  if (stmt.ops.length === 1 && stmt.ops[0] === '=') {
    if (rangeRaw) return null;
    const [lhs, rhs] = items;
    const isVarNode = (n: Node, name: string) => n.k === 'var' && n.name === name;
    let axis: 'y' | 'x' | null = null;
    let rhsBody: Node | null = null;
    if (isVarNode(lhs, 'y') && !c.dependencies(rhs, varNames).has('y')) {
      axis = 'y';
      rhsBody = rhs;
    } else if (isVarNode(rhs, 'y') && !c.dependencies(lhs, varNames).has('y')) {
      axis = 'y';
      rhsBody = lhs;
    } else if (isVarNode(lhs, 'x') && !c.dependencies(rhs, varNames).has('x')) {
      axis = 'x';
      rhsBody = rhs;
    } else if (isVarNode(rhs, 'x') && !c.dependencies(lhs, varNames).has('x')) {
      axis = 'x';
      rhsBody = lhs;
    }
    if (!axis || !rhsBody) {
      if (count > activeLimits.maxInstances) {
        throw new CompileError(`陰関数・不等式の for は ${activeLimits.maxInstances.toLocaleString()} 個までです`);
      }
      return null;
    }
    if (program.space) return null;
    if (count > activeLimits.maxCurveInstances) {
      throw new CompileError(`曲線の for は ${activeLimits.maxCurveInstances.toLocaleString()} 本までです`);
    }
    if (count < 16) return null;
    const deps = c.dependencies(rhsBody, varNames);
    if (!deps.has('x') && !deps.has('y')) return null;
    const { fn, cost } = c.compileScalar(rhsBody, params, `${axis} = f(${axis === 'y' ? 'x' : 'y'}) の右辺`);
    const fast = !row.hidden ? compileFast(c, rhsBody, params)?.[0] : null;
    const isAnim = deps.has('t');
    if (isAnim) program.animated = true;
    const stride = varNames.length;
    const forValues = new Float32Array(count * stride);
    for (let i = 0; i < count * stride; i++) forValues[i] = grid[i];
    const styleFns = compileStyleExprs(row, whereEnv, params, c, program);
    if (!row.hidden) {
      program.plots.push({
        rowId: row.id,
        color: row.color,
        style: resolveStyle(row.style),
        ...(styleFns ? { styleFns } : {}),
        cost,
        runtime: { error: null },
        animated: isAnim,
        kind: 'explicit-batch',
        axis,
        fn: fast ?? fn,
        forStride: stride,
        forValues,
        count,
      });
    }
    const label = axis === 'y' ? 'y = f(x)' : 'x = g(y)';
    return { status: 'plot', message: `${label} × ${count.toLocaleString()}`, visual: 'line' };
  }

  const body = items[0];

  // 媒介変数表示 (fx(s), fy(s)) for lo <= s <= hi + for リスト（最大 10 万本）
  if (rangeRaw) {
    if (count > activeLimits.maxCurveInstances) {
      throw new CompileError(`媒介変数表示の for は ${activeLimits.maxCurveInstances.toLocaleString()} 本までです`);
    }
    if (count < 16) return null;
    const loDeps = c.dependencies(rangeRaw.lo, varNames);
    const hiDeps = c.dependencies(rangeRaw.hi, varNames);
    if (loDeps.has('x') || loDeps.has('y') || hiDeps.has('x') || hiDeps.has('y')) {
      throw new CompileError('媒介変数の範囲は x, y を含まない式にしてください');
    }
    const paramNames = [rangeRaw.name, ...varNames];
    const pParams: Param[] = paramNames.map((name, idx) => ({ name, offset: idx, dim: 1 }));
    let pShape: number | null = null;
    try {
      pShape = c.shape(body, pParams);
    } catch {
      return null;
    }
    if (pShape === null || pShape === COMPLEX || pShape < 2 || (program.space && pShape > 3)) return null;
    const pDeps = c.dependencies(body, paramNames);
    if (pDeps.has('x') || pDeps.has('y') || (program.space && pDeps.has('z'))) return null;
    const compiled = c.compile(body, pParams);
    const fast = !row.hidden ? compileFast(c, body, pParams) : null;
    const loFn = compileFast(c, rangeRaw.lo, params)?.[0] ?? c.compileScalar(rangeRaw.lo, params, '媒介変数の下限').fn;
    const hiFn = compileFast(c, rangeRaw.hi, params)?.[0] ?? c.compileScalar(rangeRaw.hi, params, '媒介変数の上限').fn;
    const isAnim = pDeps.has('t') || loDeps.has('t') || hiDeps.has('t');
    if (isAnim) program.animated = true;
    const stride = varNames.length;
    const forValues = new Float32Array(count * stride);
    for (let i = 0; i < count * stride; i++) forValues[i] = grid[i];
    const styleFns = compileStyleExprs(row, whereEnv, pParams, c, program);
    if (!row.hidden) {
      program.plots.push({
        rowId: row.id,
        color: row.color,
        style: resolveStyle(row.style),
        ...(styleFns ? { styleFns } : {}),
        cost: compiled.cost,
        runtime: { error: null },
        animated: isAnim,
        kind: 'parametric-batch',
        fns: fast ?? compiled.fns,
        loFn,
        hiFn,
        forStride: stride,
        forValues,
        count,
      });
    }
    return {
      status: 'plot',
      message: `${program.space ? '空間曲線' : '媒介変数表示'} × ${count.toLocaleString()}`,
      visual: program.space ? 'curve3d' : 'line',
    };
  }

  let shape: number | null = null;
  try {
    shape = c.shape(body, params);
  } catch {
    if (count > activeLimits.maxInstances) throw new CompileError(`for の組み合わせが多すぎます（${activeLimits.maxInstances.toLocaleString()} 個まで）`);
    return null;
  }
  if (shape === null) return null;

  const complex = shape === COMPLEX;
  const dim = complex ? 1 : shape;
  const deps = c.dependencies(body, varNames);
  const { chosen, options } = resolveInterpret(dim, complex, deps, row.interpret);
  const label = options.find((o) => o.id === chosen)?.label ?? '点';

  if (chosen === 'explicit-y' && !complex && dim === 1 && count >= 16) {
    if (count > activeLimits.maxCurveInstances) {
      throw new CompileError(`曲線の for は ${activeLimits.maxCurveInstances.toLocaleString()} 本までです`);
    }
    const compiled = c.compile(body, params);
    const fast = !row.hidden ? compileFast(c, body, params)?.[0] : null;
    const isAnim = deps.has('t');
    if (isAnim) program.animated = true;
    const stride = varNames.length;
    const forValues = new Float32Array(count * stride);
    for (let i = 0; i < count * stride; i++) forValues[i] = grid[i];
    const styleFns = compileStyleExprs(row, whereEnv, params, c, program);
    if (!row.hidden) {
      program.plots.push({
        rowId: row.id,
        color: row.color,
        style: resolveStyle(row.style),
        ...(styleFns ? { styleFns } : {}),
        cost: compiled.cost,
        runtime: { error: null },
        animated: isAnim,
        kind: 'explicit-batch',
        axis: 'y',
        fn: fast ?? compiled.fns[0],
        forStride: stride,
        forValues,
        count,
      });
    }
    return {
      status: 'plot',
      message: `${label} × ${count.toLocaleString()}`,
      visual: 'line',
      interpret: chosen,
      options,
    };
  }

  if (chosen === 'point' && !complex && dim >= 2 && count >= 16) {
    if (program.space && dim > 3) return null;
    let compiled: Compiled;
    try {
      compiled = c.compile(body, params);
    } catch {
      if (count > activeLimits.maxInstances) throw new CompileError(`for の組み合わせが多すぎます（${activeLimits.maxInstances.toLocaleString()} 個まで）`);
      return null;
    }
    const fast = !row.hidden ? compileFast(c, body, params) : null;
    const fns = fast ?? compiled.fns;
    const isAnim = deps.has('t');
    if (isAnim) program.animated = true;
    const stride = varNames.length;
    const forValues = new Float32Array(count * stride);
    for (let i = 0; i < count * stride; i++) forValues[i] = grid[i];
    const styleFns = compileStyleExprs(row, whereEnv, params, c, program);
    let gpuPointShader: string | null = null;
    if (!row.hidden && stride <= 4 && !styleFns) {
      try {
        gpuPointShader = generatePointCloudVertexShader(c, body, varNames);
      } catch (e) {
        if (!(e instanceof GlslUnsupported)) throw e;
      }
    }
    if (!row.hidden) {
      program.plots.push({
        rowId: row.id,
        color: row.color,
        style: resolveStyle(row.style),
        ...(styleFns ? { styleFns } : {}),
        cost: compiled.cost,
        runtime: { error: null },
        animated: isAnim,
        kind: 'point-cloud',
        fns,
        forStride: stride,
        forValues,
        count,
        gpuPointShader,
      });
    }
    return {
      status: 'plot',
      message: count > 1 ? `${label} × ${count.toLocaleString()}` : label,
      visual: 'point',
      interpret: chosen,
      options,
    };
  }

  if (chosen === 'value') {
    let compiled: Compiled;
    try {
      compiled = c.compile(body, params);
    } catch {
      if (count > activeLimits.maxInstances) throw new CompileError(`for の組み合わせが多すぎます（${activeLimits.maxInstances.toLocaleString()} 個まで）`);
      return null;
    }
    const fast = compileFast(c, body, params);
    const fns = fast ?? compiled.fns;
    const stride = varNames.length;
    const previewCount = Math.min(count, 20);
    const values: Value[] = [];
    const argBuf = new Array<number>(stride);
    for (let i = 0; i < previewCount; i++) {
      for (let p = 0; p < stride; p++) argBuf[p] = grid[i * stride + p];
      if (compiled.pair) {
        const [re, im] = compiled.pair(NaN, NaN, argBuf);
        values.push({ re, im });
      } else {
        const vs = fns.map((f) => f(NaN, NaN, argBuf));
        values.push(vs.length === 1 ? vs[0] : vs);
      }
    }
    return {
      status: 'value',
      values,
      ...(count > previewCount ? { totalCount: count } : {}),
      interpret: chosen,
      options,
    };
  }

  if (count > activeLimits.maxInstances) {
    throw new CompileError(`この式の種類の for は ${activeLimits.maxInstances.toLocaleString()} 個までです（点・値のリストは ${activeLimits.maxListLength.toLocaleString()} 個まで対応）`);
  }
  return null;
}

type RowOutcome =
  | { kind: 'value'; value: Value; interpret?: ResolvedInterpret; options?: InterpretOption[] }
  | { kind: 'plot'; message: string; visual?: RowVisual; interpret?: ResolvedInterpret; options?: InterpretOption[] };

const COLOR_SPACES: Partial<Record<ResolvedInterpret, ColorSpace>> = {
  'color-alpha': 'alpha',
  'color-gray': 'gray',
  'color-hv': 'hv',
  'color-rgb': 'rgb',
  'color-hsv': 'hsv',
  'color-hsl': 'hsl',
  'color-domain': 'domain',
};

// 式が特定の種別の外部サンプラー（wave1d / spec2d）を参照しているか調べる
function usesSamplerKind(node: Node, c: Compiler, target: 'wave1d' | 'spec2d', seen = new Set<string>()): boolean {
  const walk = (n: Node): boolean => {
    if (n.k === 'apply') {
      const key = fnKey(n.name, n.sub?.length ?? 0);
      const def = c.fns.get(key);
      if (def?.external?.kind === target) return true;
      if (def && !seen.has(key)) {
        seen.add(key);
        if (def.general && walk(def.general.body)) return true;
        if (def.cases.some((cs) => walk(cs.body))) return true;
      }
      if ((n.sub ?? []).some(walk) || (n.args ?? []).some(walk)) return true;
      return false;
    }
    if (n.k === 'var' && c.vars.has(n.name) && !seen.has('v:' + n.name)) {
      seen.add('v:' + n.name);
      return walk(c.vars.get(n.name)!.body);
    }
    return children(n).some(walk);
  };
  return walk(node);
}

// 式の次元・複素数かどうか・依存変数から、選べる解釈の候補と既定（auto）を決める
function resolveInterpret(
  dim: number,
  isComplex: boolean,
  deps: Set<string>,
  requested: RowInterpret | undefined,
  preferWave = false,
): { chosen: ResolvedInterpret; options: InterpretOption[] } {
  const hasX = deps.has('x');
  const hasY = deps.has('y');
  const hasXY = hasX || hasY;
  const hasT = deps.has('t');
  const options: InterpretOption[] = [];
  let def: ResolvedInterpret;

  if (isComplex) {
    options.push({ id: 'color-domain', label: '色: 領域彩色' });
    if (!hasXY && !hasT) options.push({ id: 'value', label: '値のみ' });
    def = hasXY || hasT ? 'color-domain' : 'value';
  } else if (dim === 1) {
    if (!hasY) options.push({ id: 'explicit-y', label: 'y = f(x)' });
    options.push({ id: 'color-alpha', label: '色: 単色（濃淡）' });
    options.push({ id: 'color-gray', label: '色: グレースケール' });
    if (!hasXY) {
      options.push({ id: 'tone-wave', label: '音: 波形' });
      options.push({ id: 'tone', label: '音: 周波数' });
    }
    if (!hasXY && !hasT) options.push({ id: 'value', label: '値のみ' });
    def = hasY ? 'color-alpha' : preferWave && !hasXY ? 'tone-wave' : hasX || hasT ? 'explicit-y' : 'value';
  } else if (dim === 2) {
    if (!hasXY) options.push({ id: 'point', label: '2 次元の点' });
    options.push({ id: 'color-hv', label: '色: (色相, 明るさ)' });
    if (!hasXY) options.push({ id: 'tone', label: '音: (周波数, 音量)' });
    if (!hasXY && !hasT) options.push({ id: 'value', label: '値のみ' });
    def = hasXY ? 'color-hv' : 'point';
  } else if (dim === 3) {
    if (!hasXY) options.push({ id: 'point', label: '3 次元の点' });
    options.push({ id: 'color-rgb', label: '色: (R, G, B)' });
    options.push({ id: 'color-hsv', label: '色: (H, S, V)' });
    options.push({ id: 'color-hsl', label: '色: (H, S, L)' });
    if (!hasXY && !hasT) options.push({ id: 'value', label: '値のみ' });
    def = hasXY ? 'color-rgb' : 'point';
  } else if (dim === 4) {
    if (!hasXY) options.push({ id: 'point', label: '4 次元の点' });
    options.push({ id: 'color-rgb', label: '色: (R, G, B, A)' });
    options.push({ id: 'color-hsv', label: '色: (H, S, V, A)' });
    options.push({ id: 'color-hsl', label: '色: (H, S, L, A)' });
    if (!hasXY && !hasT) options.push({ id: 'value', label: '値のみ' });
    def = hasXY ? 'color-rgb' : 'point';
  } else {
    if (hasXY) throw new CompileError('色マッピングの成分は 4 つまでです');
    options.push({ id: 'point', label: `${dim} 次元の点` });
    if (!hasT) options.push({ id: 'value', label: '値のみ' });
    def = 'point';
  }

  const chosen = requested && requested !== 'auto' && options.some((o) => o.id === requested) ? requested : def;
  return { chosen, options };
}

// 式に for の条件（定義域制限）を重ねる
function wrapWithConds(node: Node, conds: Cond[]): Node {
  let cur = node;
  for (let i = conds.length - 1; i >= 0; i--) {
    cur = { k: 'piecewise', branches: [{ cond: conds[i], value: cur }], otherwise: null };
  }
  return cur;
}

// 行のスタイルパネルに入力された数式（色・太さ・大きさ・不透明度・塗り）を、
// その行自身の where / for / 媒介変数スコープを使ってコンパイルする
function compileStyleExprs(
  row: Row,
  env: Map<string, Node> | undefined,
  params: Param[],
  c: Compiler,
  program: Program,
): StyleFns | undefined {
  // スタイル数式欄の入力補完で優先表示する変数（for / where / 媒介変数 / 座標）を常に記録する
  const styleVarSet = new Set<string>();
  for (const p of params) styleVarSet.add(p.name);
  if (env) for (const k of env.keys()) styleVarSet.add(k);
  styleVarSet.add('x');
  styleVarSet.add('y');
  if (program.space) styleVarSet.add('z');
  const prevStyleVars = program.styleVars.get(row.id);
  if (prevStyleVars) {
    for (const v of styleVarSet) {
      if (!prevStyleVars.includes(v)) prevStyleVars.push(v);
    }
  } else {
    program.styleVars.set(row.id, [...styleVarSet]);
  }

  const st = row.style;
  if (!st) return undefined;
  const colorRaw = st.colorExpr?.trim() ?? '';
  const widthRaw = st.widthExpr?.trim() ?? '';
  const pointSizeRaw = st.pointSizeExpr?.trim() ?? '';
  const opacityRaw = st.opacityExpr?.trim() ?? '';
  const fillOpacityRaw = st.fillOpacityExpr?.trim() ?? '';
  if (!colorRaw && !widthRaw && !pointSizeRaw && !opacityRaw && !fillOpacityRaw) return undefined;

  const baseNames = params.map((p) => p.name);
  const nextOff = params.reduce((m, p) => Math.max(m, p.offset + p.dim), 0);
  const styleParams: Param[] = program.space ? [...params, { name: 'z', offset: nextOff, dim: 1 }] : params;
  const paramNames = program.space ? [...baseNames, 'z'] : baseNames;

  const parseExpr = (raw: string, label: string): { node: Node; deps: Set<string> } => {
    const stmts = parseRowStatements(raw);
    if (stmts.length !== 1 || stmts[0].ops.length !== 0 || stmts[0].clauses.length !== 0 || stmts[0].items.length !== 1) {
      throw new CompileError(`${label}の数式は単一の式で書いてください`);
    }
    let node = stmts[0].items[0];
    if (activeSubEntries.length > 0) node = resolveSubscripts(node, activeSubEntries);
    if (env && env.size > 0) node = substitute(node, env);
    if (activeSpecializeExpr) node = activeSpecializeExpr(node, baseNames);
    const deps = c.dependencies(node, baseNames);
    if (deps.has('t')) program.animated = true;
    return { node, deps };
  };

  const out: StyleFns = {};
  let hasAny = false;
  const hasXYZ = (deps: Set<string>) => deps.has('x') || deps.has('y') || (program.space && deps.has('z'));
  // 3D では t 依存・定数は uColor/uOpacity uniform で毎フレーム反映できるため、GLSL 埋め込みは座標依存のみにする
  // 2D では implicit GPU シェーダー用に座標または t 依存を埋め込む
  const needsGlsl = (deps: Set<string>) => hasXYZ(deps) || (!program.space && deps.has('t'));
  const markCoords = (deps: Set<string>) => {
    if (hasXYZ(deps)) out.needsCoords = true;
  };

  const compileScalarStyle = (raw: string, label: string): { fn: Evaluator; node: Node; needsGlsl: boolean } | null => {
    if (!raw) return null;
    const { node, deps } = parseExpr(raw, label);
    if (hasXYZ(deps)) out.needsCoords = true;
    const compiled = c.compile(node, styleParams);
    if (compiled.pair || compiled.fns.length !== 1) {
      throw new CompileError(`${label}の数式は実数の式にしてください`);
    }
    const fast = !row.hidden ? compileFast(c, node, styleParams) : null;
    return { fn: fast?.[0] ?? compiled.fns[0], node, needsGlsl: needsGlsl(deps) };
  };

  let currentLabel = '';
  try {
    if (colorRaw) {
      currentLabel = '色';
      const { node, deps } = parseExpr(colorRaw, '色');
      const ng = needsGlsl(deps);
      markCoords(deps);
      const compiled = c.compile(node, styleParams);
      if (compiled.pair || (compiled.fns.length !== 1 && compiled.fns.length !== 3 && compiled.fns.length !== 4)) {
        throw new CompileError('色の数式は 1 成分、3 成分 (r, g, b)、または 4 成分 (r, g, b, a) にしてください');
      }
      const fast = !row.hidden ? compileFast(c, node, styleParams) : null;
      const colorFns = fast ?? compiled.fns;
      const colorSpace = st.colorSpace ?? 'rgb';
      out.color = colorFns;
      out.colorSpace = colorSpace;
      if (ng) out.colorNode = node;
      // アイコンの色同期用（4 成分のときは RGB の 3 成分だけで変化有無を判定する）
      const paramSet = new Set(baseNames);
      const usesParam = (n: Node, shadowed: Set<string>): boolean => {
        if (n.k === 'var') return !shadowed.has(n.name) && paramSet.has(n.name);
        if (n.k === 'bigop' || n.k === 'integral') {
          if (usesParam(n.lo, shadowed) || usesParam(n.hi, shadowed)) return true;
          const next = new Set(shadowed);
          next.add(n.v);
          return usesParam(n.body, next);
        }
        if (n.k === 'deriv' && n.at) {
          if (usesParam(n.at, shadowed) || (n.order ? usesParam(n.order, shadowed) : false)) return true;
          const next = new Set(shadowed);
          next.add(n.v);
          return usesParam(n.body, next);
        }
        return children(n).some((ch) => usesParam(ch, shadowed));
      };
      const emptySet = new Set<string>();
      const colorTargets = node.k === 'tuple' && node.items.length === 4 ? node.items.slice(0, 3) : [node];
      const colorVaries = colorTargets.some((tNode) => {
        const tDeps = c.dependencies(tNode, baseNames);
        return hasXYZ(tDeps) || usesParam(tNode, emptySet);
      });
      program.styleColors.set(row.id, {
        dim: colorFns.length,
        varies: colorVaries,
        ...(colorVaries ? {} : { fns: colorFns }),
        colorSpace,
      });
      hasAny = true;
    }
    currentLabel = '太さ';
    const w = compileScalarStyle(widthRaw, '太さ');
    if (w) {
      out.width = w.fn;
      hasAny = true;
    }
    currentLabel = '点の大きさ';
    const ps = compileScalarStyle(pointSizeRaw, '点の大きさ');
    if (ps) {
      out.pointSize = ps.fn;
      hasAny = true;
    }
    currentLabel = '不透明度';
    const op = compileScalarStyle(opacityRaw, '不透明度');
    if (op) {
      out.opacity = op.fn;
      if (op.needsGlsl) out.opacityNode = op.node;
      hasAny = true;
    }
    currentLabel = '塗りの濃さ';
    const fo = compileScalarStyle(fillOpacityRaw, '塗りの濃さ');
    if (fo) {
      out.fillOpacity = fo.fn;
      if (fo.needsGlsl) out.fillOpacityNode = fo.node;
      hasAny = true;
    }
  } catch (e) {
    if (!program.styleErrors.has(row.id)) {
      const msg = errorMessage(e);
      program.styleErrors.set(row.id, pendingMediaMessage(msg, program.pendingMedia, currentLabel) ?? msg);
    }
    return undefined;
  }

  void paramNames;
  return hasAny ? out : undefined;
}

// 1つの式（for を展開した後）を分類してコンパイルし、program に追加する
function compileRow(
  items: Node[],
  ops: CmpOp[],
  ranges: ParamRange[],
  forConds: Cond[],
  row: Row,
  key: string,
  c: Compiler,
  program: Program,
  env?: Map<string, Node>,
): RowOutcome {
  const style = resolveStyle(row.style);
  const rangeParams: Param[] = ranges.map((r, idx) => ({ name: r.name, offset: idx, dim: 1 }));
  const styleFns = compileStyleExprs(row, env, rangeParams, c, program);
  const base = (cost: number): PlotBase => ({
    rowId: row.id,
    color: row.color,
    style,
    ...(styleFns ? { styleFns } : {}),
    cost,
    runtime: { error: null },
  });
  const push = (p: Plot, deps: Set<string>) => {
    const isAnim = deps.has('t');
    if (isAnim) program.animated = true;
    if (!row.hidden) program.plots.push(isAnim ? { ...p, animated: true } : p);
  };
  const range = ranges.length === 1 ? ranges[0] : null;
  if (program.space) {
    return compileRow3d(items, ops, ranges, forConds, row, key, c, base, push, program, styleFns);
  }

  if (ops.length === 0) {
    const e = forConds.length > 0 ? wrapWithConds(items[0], forConds) : items[0];

    // 2 変数以上の媒介変数表示 (u_0, ..., u_{d-1}) -> (x, y)（像の領域を塗る）
    if (ranges.length >= 2) {
      const names = ranges.map((r) => r.name);
      const params: Param[] = names.map((name, idx) => ({ name, offset: idx, dim: 1 }));
      const compiled = c.compile(e, params);
      const fastFns = !row.hidden && !compiled.pair ? compileFast(c, e, params) : null;
      const fns = fastFns ?? compiled.fns;
      const dim = fns.length;
      const deps = c.dependencies(e, names);
      if (dim < 2) throw new Unsupported('多変数の媒介変数表示は、点 (a, b) の式にだけ使えます');
      if (deps.has('x') || deps.has('y')) throw new Unsupported('媒介変数表示の式に x, y は使えません');
      if (ranges.some((r) => r.dynamic)) deps.add('t');
      push(
        {
          ...base(compiled.cost),
          kind: 'parametric-region',
          fns,
          ranges: ranges.map((r) => ({ loFn: r.loFn ?? (() => r.lo), hiFn: r.hiFn ?? (() => r.hi) })),
        },
        deps,
      );
      return {
        kind: 'plot',
        message: `媒介変数領域（${names.join(', ')}）`,
        visual: 'ineq',
      };
    }

    // for 0 <= t <= 1 があるときだけ媒介変数表示
    const params: Param[] = range ? [{ name: range.name, offset: 0, dim: 1 }] : [];
    const compiled = c.compile(e, params);
    const fastFns = !row.hidden && !compiled.pair ? compileFast(c, e, params) : null;
    const fns = fastFns ?? compiled.fns;
    const dim = fns.length;
    const deps = c.dependencies(e, range ? [range.name] : []);

    if (compiled.mat && compiled.mat[1] >= 2) {
      if (range || deps.size > 0) {
        throw new Unsupported(`${compiled.mat[0]}×${compiled.mat[1]} 行列はそのまま描けません（ベクトルを掛けるか、成分 A_{i,j} や det / tr を取り出してください）`);
      }
      return { kind: 'value', value: evaluate(compiled) };
    }

    if (range) {
      if (dim < 2) throw new Unsupported('連続した範囲の for（媒介変数表示）は、点 (a, b) の式にだけ使えます');
      if (deps.has('x') || deps.has('y')) throw new Unsupported('媒介変数表示の式に x, y は使えません');
      if (range.dynamic) deps.add('t');
      const preferSpec = usesSamplerKind(e, c, 'spec2d');
      const rangeOptions: InterpretOption[] = [
        { id: 'parametric', label: '媒介変数表示' },
        { id: 'tone-spec', label: '音: スペクトル (周波数, 音量)' },
      ];
      const chosenRange: ResolvedInterpret =
        row.interpret === 'tone-spec' || row.interpret === 'parametric'
          ? row.interpret
          : preferSpec
            ? 'tone-spec'
            : 'parametric';
      if (chosenRange === 'tone-spec') {
        if (!row.hidden) {
          program.tones.push({
            kind: 'spec',
            key,
            rowId: row.id,
            freq: fns[0],
            amp: fns[1],
            tMin: range.lo,
            tMax: range.hi,
            ...(range.dynamic ? { tMinFn: range.loFn, tMaxFn: range.hiFn } : {}),
          });
        }
        program.animated = true;
        return {
          kind: 'plot',
          message: range.dynamic
            ? `音: スペクトル（${range.name}・▶ 再生で鳴ります）`
            : `音: スペクトル（${fmt(range.lo)} ≤ ${range.name} ≤ ${fmt(range.hi)}・▶ 再生で鳴ります）`,
          visual: 'tone',
          interpret: chosenRange,
          options: rangeOptions,
        };
      }
      push(
        {
          ...base(compiled.cost),
          kind: 'parametric',
          fns,
          tMin: range.lo,
          tMax: range.hi,
          ...(range.dynamic ? { tMinFn: range.loFn, tMaxFn: range.hiFn } : {}),
        },
        deps,
      );
      return {
        kind: 'plot',
        message: range.dynamic ? `媒介変数表示（${range.name}）` : `媒介変数表示（${fmt(range.lo)} ≤ ${range.name} ≤ ${fmt(range.hi)}）`,
        visual: 'line',
        interpret: chosenRange,
        options: rangeOptions,
      };
    }

    const preferWave = dim === 1 && usesSamplerKind(e, c, 'wave1d');
    const { chosen, options } = resolveInterpret(dim, !!compiled.pair, deps, row.interpret, preferWave);
    const label = options.find((o) => o.id === chosen)!.label;

    if (chosen === 'value') {
      return { kind: 'value', value: evaluate(compiled), interpret: chosen, options };
    }
    if (chosen === 'tone-wave') {
      if (!row.hidden) program.tones.push({ kind: 'wave', key, rowId: row.id, fn: fns[0] });
      program.animated = true;
      return { kind: 'plot', message: `${label}（▶ 再生で鳴ります）`, visual: 'tone', interpret: chosen, options };
    }
    if (chosen === 'tone') {
      const freq = fns[0];
      const amp = dim >= 2 ? fns[1] : () => 0.5;
      if (!row.hidden) program.tones.push({ kind: 'osc', key, rowId: row.id, freq, amp });
      program.animated = true;
      return { kind: 'plot', message: `${label}（▶ 再生で鳴ります）`, visual: 'tone', interpret: chosen, options };
    }
    const space = COLOR_SPACES[chosen];
    if (space) {
      addField(program, row, fastFns ? { ...compiled, fns: fastFns } : compiled, e, deps, space, env, c);
      const visual: RowVisual = space === 'alpha' ? 'color-alpha' : space === 'gray' ? 'color-gray' : 'color-multi';
      return { kind: 'plot', message: label, visual, interpret: chosen, options };
    }
    if (chosen === 'explicit-y') {
      push({ ...base(compiled.cost), kind: 'explicit-y', fn: fns[0] }, deps);
      return { kind: 'plot', message: label, visual: 'line', interpret: chosen, options };
    }
    push({ ...base(compiled.cost), kind: 'point', fns }, deps);
    return { kind: 'plot', message: label, visual: 'point', interpret: chosen, options };
  }

  if (ranges.length > 0) throw new Unsupported('連続した範囲の for（媒介変数表示）は、点 (a, b) の式にだけ使えます');
  if (ops.includes('!=') || forConds.some((cd) => cd.ops.includes('!='))) throw new Unsupported('≠ は条件分岐の中でだけ使えます');
  const deps = new Set([
    ...items.flatMap((n) => [...c.dependencies(n)]),
    ...forConds.flatMap((cd) => cd.items.flatMap((n) => [...c.dependencies(n)])),
  ]);
  if (!deps.has('x') && !deps.has('y')) throw new Unsupported('x か y を含む式にしてください');

  if (ops.length === 1 && ops[0] === '=') {
    const [lhs, rhs] = items;
    const condDeps = new Set(forConds.flatMap((cd) => cd.items.flatMap((n) => [...c.dependencies(n)])));
    // y = f(x) の形なら速い陽関数として描く（for 条件が従属変数を含まない場合）
    const isVar = (n: Node, name: string) => n.k === 'var' && n.name === name;
    const explicit = (kind: 'explicit-y' | 'explicit-x', body: Node): RowOutcome => {
      const restricted = forConds.length > 0 ? wrapWithConds(body, forConds) : body;
      const { fn, cost } = c.compileScalar(restricted, [], kind === 'explicit-y' ? 'y = … の右辺' : 'x = … の右辺');
      const fast = !row.hidden ? compileFast(c, restricted, [])?.[0] : null;
      push({ ...base(cost), kind, fn: fast ?? fn }, c.dependencies(restricted));
      return { kind: 'plot', message: kind === 'explicit-y' ? 'y = f(x)' : 'x = g(y)', visual: 'line' };
    };
    if (isVar(lhs, 'y') && !c.dependencies(rhs).has('y') && !condDeps.has('y')) return explicit('explicit-y', rhs);
    if (isVar(rhs, 'y') && !c.dependencies(lhs).has('y') && !condDeps.has('y')) return explicit('explicit-y', lhs);
    if (isVar(lhs, 'x') && !c.dependencies(rhs).has('x') && !condDeps.has('x')) return explicit('explicit-x', rhs);
    if (isVar(rhs, 'x') && !c.dependencies(lhs).has('x') && !condDeps.has('x')) return explicit('explicit-x', lhs);
  }

  // 陰関数・不等式: 隣り合う2項ごと（および for 条件）を「g rel 0」の形にそろえる（< は左右を入れ替える）
  let cost = 0;
  const glslConds: { node: Node; rel: ImplicitRel; isDomain?: boolean }[] = [];
  const allPairs: { a: Node; b: Node; op: CmpOp; isDomain?: boolean }[] = [];
  for (let i = 0; i < ops.length; i++) allPairs.push({ a: items[i], b: items[i + 1], op: ops[i] });
  for (const cd of forConds) {
    for (let i = 0; i < cd.ops.length; i++) allPairs.push({ a: cd.items[i], b: cd.items[i + 1], op: cd.ops[i], isDomain: true });
  }
  const conds = allPairs.map(({ a, b, op, isDomain }) => {
    const flip = op === '<' || op === '<=';
    const body = flip ? bin('-', b, a) : bin('-', a, b);
    const numeric = c.compileScalar(body, [], '陰関数・不等式の両辺');
    const fast = !row.hidden ? compileFast(c, body, [])?.[0] : null;
    cost += numeric.cost;
    const rel: ImplicitRel = op === '=' ? '=' : op === '<' || op === '>' ? '>' : '>=';
    glslConds.push({ node: body, rel, ...(isDomain ? { isDomain: true } : {}) });
    return { g: c.compileIntervalScalar(body, []), fn: fast ?? numeric.fn, rel, ...(isDomain ? { isDomain: true } : {}) };
  });
  const plotBase = base(cost);
  let gpuShader: string | null = null;
  if (!row.hidden && plotBase.style.dash === 'solid') {
    try {
      const styleExpr: GlslStyleExpr | undefined =
        plotBase.styleFns &&
        (plotBase.styleFns.colorNode ||
          plotBase.styleFns.opacityNode ||
          plotBase.styleFns.fillOpacityNode ||
          plotBase.styleFns.width)
          ? {
              colorNode: plotBase.styleFns.colorNode,
              colorSpace: plotBase.styleFns.colorSpace,
              opacityNode: plotBase.styleFns.opacityNode,
              fillOpacityNode: plotBase.styleFns.fillOpacityNode,
              ...(row.style?.widthExpr?.trim()
                ? {
                    widthNode: (() => {
                      const stmts = parseRowStatements(row.style!.widthExpr!);
                      let n = stmts[0].items[0];
                      if (env && env.size > 0) n = substitute(n, env);
                      return n;
                    })(),
                  }
                : {}),
            }
          : undefined;
      const evalSt = plotBase.styleFns ? evalPlotStyle(plotBase, NaN, NaN, []) : null;
      const effStyle: Style = evalSt
        ? {
            ...plotBase.style,
            width: plotBase.styleFns?.needsCoords ? plotBase.style.width : evalSt.width,
            opacity: plotBase.styleFns?.opacityNode ? plotBase.style.opacity : evalSt.opacity,
            fillOpacity: plotBase.styleFns?.fillOpacityNode ? plotBase.style.fillOpacity : evalSt.fillOpacity,
          }
        : plotBase.style;
      const effRgb: [number, number, number] = evalSt && !plotBase.styleFns?.colorNode ? evalSt.rgb : hexToRgb(row.color);
      gpuShader = generateImplicitShader(c, glslConds, effStyle, effRgb, program.tolerance, styleExpr);
    } catch (e) {
      if (!(e instanceof GlslUnsupported)) throw e;
    }
  }
  push({ ...plotBase, kind: 'implicit', conds, gpuShader }, deps);
  const isEq = ops.every((o) => o === '=');
  return { kind: 'plot', message: isEq ? '陰関数' : '不等式', visual: isEq ? 'line' : 'ineq' };
}

// 3次元（sinor3D）の行の分類。描けるのは曲面（z=f(x,y), x=f(y,z), y=f(x,z)）、媒介変数曲面、空間曲線、点、音
function compileRow3d(
  items: Node[],
  ops: CmpOp[],
  ranges: ParamRange[],
  forConds: Cond[],
  row: Row,
  key: string,
  c: Compiler,
  base: (cost: number) => PlotBase,
  push: (p: Plot, deps: Set<string>) => void,
  program: Program,
  styleFns?: StyleFns,
): RowOutcome {
  const buildMeshShader = (): string | null => {
    if (!styleFns?.needsCoords || (!styleFns.colorNode && !styleFns.opacityNode)) return null;
    try {
      return generateMesh3dShader(c, {
        colorNode: styleFns.colorNode,
        colorSpace: styleFns.colorSpace,
        opacityNode: styleFns.opacityNode,
      });
    } catch (e) {
      if (e instanceof GlslUnsupported) return null;
      throw e;
    }
  };
  const surface = (axis: 'z' | 'x' | 'y', rawBody: Node): RowOutcome => {
    const body = forConds.length > 0 ? wrapWithConds(rawBody, forConds) : rawBody;
    const params: Param[] = axis === 'z' ? [] : [{ name: 'z', offset: 0, dim: 1 }];
    const paramNames = axis === 'z' ? [] : ['z'];
    const { fn, cost } = c.compileScalar(body, params, `${axis} = … の右辺`);
    const fast = !row.hidden ? compileFast(c, body, params)?.[0] : null;
    const meshShader = !row.hidden ? buildMeshShader() : null;
    push({ ...base(cost), kind: 'surface', axis, fn: fast ?? fn, ...(meshShader ? { meshShader } : {}) }, c.dependencies(body, paramNames));
    const label = axis === 'z' ? '曲面 z = f(x, y)' : axis === 'x' ? '曲面 x = f(y, z)' : '曲面 y = f(x, z)';
    return { kind: 'plot', message: label, visual: 'surface' };
  };
  const usage = '3次元で描けるのは、曲面（z = f(x, y) 等）、媒介変数曲面、空間曲線、点 (a, b, c) です';

  if (ops.length === 0) {
    const e = forConds.length > 0 ? wrapWithConds(items[0], forConds) : items[0];

    // 2 変数の媒介変数曲面 (u, v) -> (x, y, z)
    if (ranges.length === 2) {
      const names = ranges.map((r) => r.name);
      const params: Param[] = names.map((name, idx) => ({ name, offset: idx, dim: 1 }));
      const compiled = c.compile(e, params);
      const fastFns = !row.hidden && !compiled.pair ? compileFast(c, e, params) : null;
      const fns = fastFns ?? compiled.fns;
      const dim = fns.length;
      const deps = c.dependencies(e, names);
      if (dim < 2 || dim > 3) throw new Unsupported('3次元の媒介変数曲面は (x, y, z) の式に for を 2 つ付けて書きます');
      if (deps.has('x') || deps.has('y') || deps.has('z')) throw new Unsupported('媒介変数曲面の式に x, y, z は使えません');
      if (ranges.some((r) => r.dynamic)) deps.add('t');
      const meshShader = !row.hidden ? buildMeshShader() : null;
      push(
        {
          ...base(compiled.cost),
          kind: 'parametric-surface',
          fns,
          ranges: ranges.map((r) => ({ loFn: r.loFn ?? (() => r.lo), hiFn: r.hiFn ?? (() => r.hi) })),
          ...(meshShader ? { meshShader } : {}),
        },
        deps,
      );
      return {
        kind: 'plot',
        message: `媒介変数曲面（${names.join(', ')}）`,
        visual: 'surface',
      };
    }
    if (ranges.length > 2) throw new Unsupported('3次元の媒介変数表示は 2 変数（曲面）までです');

    const range = ranges.length === 1 ? ranges[0] : null;
    if (!range) {
      // 3D の空間ボリューム（x, y, z に依存する 3〜4 成分、または z を含むスカラー、または明示指定）
      const zParam: Param[] = [{ name: 'z', offset: 0, dim: 1 }];
      const depsAll = c.dependencies(e, []);
      const hasXYZ = depsAll.has('x') || depsAll.has('y') || depsAll.has('z');
      const hasZ = depsAll.has('z');
      const shape3 = c.shape(e, zParam);
      const wants3dVol =
        row.interpret === 'volume-rgb' ||
        row.interpret === 'volume-hsv' ||
        row.interpret === 'volume-alpha';
      const wantsValue = row.interpret === 'value' && !hasXYZ;
      if (
        !wantsValue &&
        shape3 !== null &&
        shape3 !== COMPLEX &&
        (wants3dVol || shape3 === 4 || (shape3 >= 3 && hasXYZ) || (shape3 === 1 && hasZ))
      ) {
        const opts3: InterpretOption[] =
          shape3 === 1
            ? [{ id: 'volume-alpha', label: '色+密度' }]
            : shape3 === 4
              ? [
                  { id: 'volume-rgb', label: '色+密度: (R, G, B, A)' },
                  { id: 'volume-hsv', label: '色+密度: (H, S, V, A)' },
                ]
              : [
                  { id: 'volume-rgb', label: '色+密度: (R, G, B)' },
                  { id: 'volume-hsv', label: '色+密度: (H, S, V)' },
                ];
        if (!hasXYZ) opts3.push({ id: 'value', label: '値' });
        const chosen: ResolvedInterpret =
          row.interpret && row.interpret !== 'auto' && opts3.some((o) => o.id === row.interpret)
            ? row.interpret
            : opts3[0].id;
        if (chosen !== 'value') {
          try {
            const volSpace = chosen === 'volume-alpha' ? 'alpha' : chosen === 'volume-hsv' ? 'hsv' : 'rgb';
            const shader = generateVolume3dShader(c, e, volSpace);
            push({ ...base(16), kind: 'volume3d', shader }, depsAll);
            return {
              kind: 'plot',
              message: opts3.find((o) => o.id === chosen)?.label ?? '色+密度',
              visual: volSpace === 'alpha' ? 'color-alpha' : 'color-multi',
              interpret: chosen,
              options: opts3,
            };
          } catch (err) {
            if (err instanceof GlslUnsupported) throw new Unsupported(`3D 色表現に未対応: ${err.message}`);
            throw err;
          }
        }
      }
    }
    const params: Param[] = range ? [{ name: range.name, offset: 0, dim: 1 }] : [];
    const compiled = c.compile(e, params);
    const fastFns = !row.hidden && !compiled.pair ? compileFast(c, e, params) : null;
    const fns = fastFns ?? compiled.fns;
    const dim = fns.length;
    const deps = c.dependencies(e, range ? [range.name] : []);
    if (compiled.pair) {
      if (deps.size > 0) throw new Unsupported('3次元では複素数の式は描けません（Re、Im で実数にしてください）');
      return { kind: 'value', value: evaluate(compiled) };
    }
    if (compiled.mat && compiled.mat[1] >= 2) {
      if (range || deps.size > 0) {
        throw new Unsupported(`${compiled.mat[0]}×${compiled.mat[1]} 行列はそのまま描けません（ベクトルを掛けるか、成分 A_{i,j} や det / tr を取り出してください）`);
      }
      return { kind: 'value', value: evaluate(compiled) };
    }
    if (range) {
      if (dim < 2 || dim > 3) throw new Unsupported('空間曲線は (a, b, c) の式に for 0 ≤ s ≤ 1 をつけて書きます');
      if (deps.has('x') || deps.has('y') || deps.has('z')) throw new Unsupported('空間曲線の式に x, y, z は使えません');
      if (range.dynamic) deps.add('t');
      push(
        {
          ...base(compiled.cost),
          kind: 'parametric',
          fns,
          tMin: range.lo,
          tMax: range.hi,
          ...(range.dynamic ? { tMinFn: range.loFn, tMaxFn: range.hiFn } : {}),
        },
        deps,
      );
      return {
        kind: 'plot',
        message: range.dynamic ? `空間曲線（${range.name}）` : `空間曲線（${fmt(range.lo)} ≤ ${range.name} ≤ ${fmt(range.hi)}）`,
        visual: 'line',
      };
    }
    const hasXY = deps.has('x') || deps.has('y');
    if (row.interpret === 'tone' && !hasXY && dim <= 2) {
      const freq = fns[0];
      const amp = dim >= 2 ? fns[1] : () => 0.5;
      if (!row.hidden) program.tones.push({ key, rowId: row.id, freq, amp });
      program.animated = true;
      return { kind: 'plot', message: dim === 1 ? '音: 周波数' : '音: (周波数, 音量)', visual: 'tone' };
    }
    if (row.interpret === 'value' && !hasXY && !deps.has('z') && (dim === 4 || dim === 3 || dim === 1)) {
      const opts3: InterpretOption[] =
        dim === 1
          ? [{ id: 'volume-alpha', label: '色+密度' }, { id: 'value', label: '値' }]
          : dim === 4
            ? [
                { id: 'volume-rgb', label: '色+密度: (R, G, B, A)' },
                { id: 'volume-hsv', label: '色+密度: (H, S, V, A)' },
                { id: 'value', label: '値' },
              ]
            : [
                { id: 'volume-rgb', label: '色+密度: (R, G, B)' },
                { id: 'volume-hsv', label: '色+密度: (H, S, V)' },
                { id: 'value', label: '値' },
              ];
      return { kind: 'value', value: evaluate(compiled), interpret: 'value', options: opts3 };
    }
    if (dim >= 2) {
      if (dim > 3) throw new Unsupported('3次元で描ける点は 3 次元までです');
      if (hasXY) throw new Unsupported(usage);
      push({ ...base(compiled.cost), kind: 'point', fns }, deps);
      return { kind: 'plot', message: `${dim} 次元の点`, visual: 'point' };
    }
    // x, y（や t）の式はそのまま高さにして曲面を描く
    if (deps.size > 0) return surface('z', items[0]);
    return { kind: 'value', value: fns[0](NaN, NaN, []) };
  }

  if (ranges.length > 0) throw new Unsupported('連続した範囲の for（媒介変数表示）は、点 (a, b, c) の式にだけ使えます');
  const isVar = (n: Node, name: string) => n.k === 'var' && n.name === name;
  if (ops.length === 1 && ops[0] === '=') {
    const [lhs, rhs] = items;
    if (isVar(lhs, 'z') && !c.dependencies(rhs).has('z')) return surface('z', rhs);
    if (isVar(rhs, 'z') && !c.dependencies(lhs).has('z')) return surface('z', lhs);
    if (isVar(lhs, 'x') && !c.dependencies(rhs, ['z']).has('x')) return surface('x', rhs);
    if (isVar(rhs, 'x') && !c.dependencies(lhs, ['z']).has('x')) return surface('x', lhs);
    if (isVar(lhs, 'y') && !c.dependencies(rhs, ['z']).has('y')) return surface('y', rhs);
    if (isVar(rhs, 'y') && !c.dependencies(lhs, ['z']).has('y')) return surface('y', lhs);
  }
  // 3次元の陰関数曲面（F(x, y, z) = 0）・不等式立体（F(x, y, z) <= 0 等）→ GPU レイマーチング
  if (ops.length >= 1) {
    const conds: GlslImplicitCond[] = [];
    const pushCmp = (a: Node, op: CmpOp, b: Node) => {
      if (op === '=') conds.push({ node: bin('-', a, b), rel: '=' });
      else if (op === '<=') conds.push({ node: bin('-', b, a), rel: '>=' });
      else if (op === '<') conds.push({ node: bin('-', b, a), rel: '>' });
      else if (op === '>=') conds.push({ node: bin('-', a, b), rel: '>=' });
      else if (op === '>') conds.push({ node: bin('-', a, b), rel: '>' });
    };
    for (let i = 0; i < ops.length; i++) pushCmp(items[i], ops[i], items[i + 1]);
    for (const fc of forConds) {
      for (let i = 0; i < fc.ops.length; i++) pushCmp(fc.items[i], fc.ops[i], fc.items[i + 1]);
    }
    if (conds.length > 0) {
      const deps = new Set<string>();
      for (const cd of conds) {
        for (const d of c.dependencies(cd.node, ['z'])) deps.add(d);
      }
      try {
        const styleExpr =
          styleFns && (styleFns.colorNode || styleFns.opacityNode)
            ? {
                colorNode: styleFns.colorNode,
                colorSpace: styleFns.colorSpace,
                opacityNode: styleFns.opacityNode,
              }
            : undefined;
        const shader = generateImplicit3dShader(c, conds, styleExpr);
        const hasEq = conds.some((cd) => cd.rel === '=');
        push({ ...base(12), kind: 'implicit3d', shader, hasEq }, deps);
        return {
          kind: 'plot',
          message: hasEq ? '陰関数曲面' : '3次元不等式',
          visual: hasEq ? 'surface' : 'solid',
        };
      } catch (e) {
        if (e instanceof GlslUnsupported) throw new Unsupported(`3次元陰関数の GPU 描画に未対応: ${e.message}`);
        throw e;
      }
    }
  }
  throw new Unsupported(usage);
}

function addField(
  program: Program,
  row: Row,
  compiled: Compiled,
  node: Node,
  deps: Set<string>,
  space: ColorSpace,
  env: Map<string, Node> | undefined,
  c: Compiler,
) {
  const styleFns = compileStyleExprs(row, env, [], c, program);
  const opacityExprRaw = row.style?.opacityExpr?.trim() ?? '';
  let opacityAnimated = false;
  if (opacityExprRaw && compiled.fns.length !== 4) {
    try {
      const stmts = parseRowStatements(opacityExprRaw);
      if (stmts.length === 1 && stmts[0].items.length === 1) {
        let on = stmts[0].items[0];
        if (activeSubEntries.length > 0) on = resolveSubscripts(on, activeSubEntries);
        if (env && env.size > 0) on = substitute(on, env);
        opacityAnimated = c.dependencies(on, []).has('t');
      }
    } catch {
      // エラーは compileStyleExprs 側で styleErrors に記録済み
    }
  }
  const isAnim = deps.has('t') || opacityAnimated;
  if (isAnim) program.animated = true;
  if (row.hidden) return;
  const baseOpacity = resolveStyle(row.style).opacity;
  const constOpacity =
    styleFns?.opacity && !styleFns.opacityNode && compiled.fns.length !== 4
      ? (() => {
          const v = styleFns.opacity(NaN, NaN, []);
          return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : baseOpacity;
        })()
      : baseOpacity;
  const field: ColorField & { node: Node } = {
    rowId: row.id,
    dims: compiled.fns.length as 1 | 2 | 3 | 4,
    space,
    complex: compiled.pair,
    fns: compiled.fns,
    color: row.color,
    opacity: constOpacity,
    ...(styleFns?.opacity && compiled.fns.length !== 4 ? { opacityFn: styleFns.opacity } : {}),
    ...(styleFns?.opacityNode && compiled.fns.length !== 4 ? { opacityNode: styleFns.opacityNode } : {}),
    blend: resolveStyle(row.style).blend,
    cost: compiled.cost,
    runtime: { error: null },
    animated: isAnim,
    node,
  };
  program.fields.push(field);
}

const fmt = (v: number) => {
  const r = v / Math.PI;
  if (Math.abs(r - Math.round(r)) < 1e-9 && v !== 0) return `${Math.round(r) === 1 ? '' : Math.round(r)}π`;
  return String(parseFloat(v.toPrecision(4)));
};

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return [0.5, 0.5, 0.5];
  return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255];
}

export function hsvToRgbTuple(h: number, s: number, v: number): [number, number, number] {
  const hh = ((h % 1) + 1) % 1;
  const ss = Math.min(1, Math.max(0, s));
  const vv = Math.min(1, Math.max(0, v));
  const k = (n: number) => (n + hh * 6) % 6;
  const f = (n: number) => vv - vv * ss * Math.max(0, Math.min(k(n), 4 - k(n), 1));
  return [f(5), f(3), f(1)];
}

export function rgbTupleToCss(rgb: [number, number, number]): string {
  const c = (u: number) => Math.round(Math.min(1, Math.max(0, u)) * 255);
  return `rgb(${c(rgb[0])}, ${c(rgb[1])}, ${c(rgb[2])})`;
}

export function rgbTupleToHex(rgb: [number, number, number]): string {
  const h = (u: number) =>
    Math.round(Math.min(1, Math.max(0, u)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`;
}

// 行の styleFns を指定の座標・for引数・時刻 (clock.t) で評価する
export function evalPlotStyle(
  plot: { color: string; style: Style; styleFns?: StyleFns },
  x: number,
  y: number,
  args: number[],
): {
  rgb: [number, number, number];
  width: number;
  pointSize: number;
  opacity: number;
  fillOpacity: number;
} {
  let rgb = hexToRgb(plot.color);
  let width = plot.style.width;
  let pointSize = plot.style.pointSize;
  let opacity = plot.style.opacity;
  let fillOpacity = plot.style.fillOpacity;
  const sf = plot.styleFns;
  if (!sf) return { rgb, width, pointSize, opacity, fillOpacity };

  const hasColorAlpha = !!sf.color && sf.color.length >= 4;
  if (sf.color) {
    if (sf.color.length === 1) {
      const v = sf.color[0](x, y, args);
      if (Number.isFinite(v)) {
        const g = Math.min(1, Math.max(0, v));
        rgb = [g, g, g];
      }
    } else if (sf.color.length >= 3) {
      const c0 = sf.color[0](x, y, args);
      const c1 = sf.color[1](x, y, args);
      const c2 = sf.color[2](x, y, args);
      if (Number.isFinite(c0) && Number.isFinite(c1) && Number.isFinite(c2)) {
        rgb =
          sf.colorSpace === 'hsv'
            ? hsvToRgbTuple(c0, c1, c2)
            : [Math.min(1, Math.max(0, c0)), Math.min(1, Math.max(0, c1)), Math.min(1, Math.max(0, c2))];
      }
      if (hasColorAlpha) {
        const a = sf.color[3](x, y, args);
        if (Number.isFinite(a)) opacity = Math.min(1, Math.max(0, a));
      }
    }
  }
  if (sf.width) {
    const v = sf.width(x, y, args);
    if (Number.isFinite(v)) width = Math.min(200, Math.max(0, v));
  }
  if (sf.pointSize) {
    const v = sf.pointSize(x, y, args);
    if (Number.isFinite(v)) pointSize = Math.min(200, Math.max(0, v));
  }
  if (!hasColorAlpha && sf.opacity) {
    const v = sf.opacity(x, y, args);
    if (Number.isFinite(v)) opacity = Math.min(1, Math.max(0, v));
  }
  if (sf.fillOpacity) {
    const v = sf.fillOpacity(x, y, args);
    if (Number.isFinite(v)) fillOpacity = Math.min(1, Math.max(0, v));
  }
  return { rgb, width, pointSize, opacity, fillOpacity };
}
