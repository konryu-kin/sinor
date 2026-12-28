// 見た目の設定。行ごとのスタイル（線の太さ・種類など）と、グラフ全体の表示設定。

export type LineDash = 'solid' | 'dashed' | 'dotted';
export type PointShape = 'circle' | 'ring' | 'square' | 'cross';
export type BlendMode = 'normal' | 'add' | 'multiply' | 'screen' | 'difference';
export const BLEND_MODES: readonly BlendMode[] = ['normal', 'add', 'multiply', 'screen', 'difference'];
export type Material3D = 'standard' | 'emissive' | 'matte' | 'metallic';
export const MATERIALS_3D: readonly Material3D[] = ['standard', 'emissive', 'matte', 'metallic'];

// 行ごとのスタイル。保存するのは標準から変えた項目だけ
export interface RowStyle {
  width?: number;
  dash?: LineDash;
  // 線・点の不透明度
  opacity?: number;
  // 領域（不等式）と色マッピングの濃さ
  fillOpacity?: number;
  pointSize?: number;
  pointShape?: PointShape;
  // 線・塗りの個別非表示（太さや濃さの数値を保ったままオン／オフできる）
  lineHidden?: boolean;
  fillHidden?: boolean;
  // レイヤー合成モード（線・点・不等式・色マッピング共通）
  blend?: BlendMode;
  // 3D の質感（曲面・立体）
  material?: Material3D;
  // 数式によるスタイル上書き（空文字・未指定なら上の静的値を使用）
  colorExpr?: string;
  colorSpace?: 'rgb' | 'hsv';
  widthExpr?: string;
  pointSizeExpr?: string;
  opacityExpr?: string;
  fillOpacityExpr?: string;
}

export type Style = Required<RowStyle>;

export const DEFAULT_STYLE: Style = {
  width: 2.5,
  dash: 'solid',
  opacity: 1,
  fillOpacity: 0.3,
  pointSize: 4.5,
  pointShape: 'circle',
  lineHidden: false,
  fillHidden: false,
  blend: 'normal',
  material: 'standard',
  colorExpr: '',
  colorSpace: 'rgb',
  widthExpr: '',
  pointSizeExpr: '',
  opacityExpr: '',
  fillOpacityExpr: '',
};

export const resolveStyle = (s?: RowStyle): Style => ({ ...DEFAULT_STYLE, ...s });

// 読み込んだデータを、正しい値だけのスタイルにする
export function sanitizeStyle(raw: unknown): RowStyle | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, lo: number, hi: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined;
  const pick = <T extends string>(v: unknown, opts: readonly T[]) => (opts.includes(v as T) ? (v as T) : undefined);
  const exprStr = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.slice(0, 1000) : undefined);
  const s: RowStyle = {
    width: num(r.width, 0, 200),
    dash: pick(r.dash, ['solid', 'dashed', 'dotted'] as const),
    opacity: num(r.opacity, 0, 1),
    fillOpacity: num(r.fillOpacity, 0, 1),
    pointSize: num(r.pointSize, 0, 200),
    pointShape: pick(r.pointShape, ['circle', 'ring', 'square', 'cross'] as const),
    lineHidden: typeof r.lineHidden === 'boolean' ? r.lineHidden : undefined,
    fillHidden: typeof r.fillHidden === 'boolean' ? r.fillHidden : undefined,
    blend: pick(r.blend, BLEND_MODES),
    material: pick(r.material, MATERIALS_3D),
    colorExpr: exprStr(r.colorExpr),
    colorSpace: pick(r.colorSpace, ['rgb', 'hsv'] as const),
    widthExpr: exprStr(r.widthExpr),
    pointSizeExpr: exprStr(r.pointSizeExpr),
    opacityExpr: exprStr(r.opacityExpr),
    fillOpacityExpr: exprStr(r.fillOpacityExpr),
  };
  const entries = Object.entries(s).filter(([, v]) => v !== undefined);
  return entries.length ? (Object.fromEntries(entries) as RowStyle) : undefined;
}

// 線の種類を Canvas の破線の指定にする（太さに合わせて間隔を変える）
export function dashPattern(dash: LineDash, width: number): number[] {
  switch (dash) {
    case 'solid':
      return [];
    case 'dashed':
      return [width * 4, width * 2.5];
    case 'dotted':
      // 長さ 0 の線分 + 丸い端で点になる
      return [0.01, width * 2.2];
  }
}

// グラフ全体の表示設定
export interface GraphStyle {
  grid: boolean;
  minorGrid: boolean;
  axes: boolean;
  labels: boolean;
  background: 'auto' | 'light' | 'dark';
  // 画面の色モード。CMYK にすると、インクで刷ったときの色に制限して表示する（データは RGB のまま）
  colorMode: 'rgb' | 'cmyk';
}

export const DEFAULT_GRAPH_STYLE: GraphStyle = {
  grid: true,
  minorGrid: true,
  axes: true,
  labels: true,
  background: 'auto',
  colorMode: 'rgb',
};

export function sanitizeGraphStyle(raw: unknown): GraphStyle {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  return {
    grid: bool(r.grid, true),
    minorGrid: bool(r.minorGrid, true),
    axes: bool(r.axes, true),
    labels: bool(r.labels, true),
    background: r.background === 'light' || r.background === 'dark' ? r.background : 'auto',
    colorMode: r.colorMode === 'cmyk' ? 'cmyk' : 'rgb',
  };
}
