// メインスレッドと描画用 Web Worker の間でやりとりするメッセージの型

import type { BuildOptions, SourceFile } from './engine/program';
import type { LiveInputDelta, LiveInputSnapshot } from './engine/liveInput';
import type { RenderOptions, RenderStats, RowCost, View } from './engine/renderer';
import type { DecodedMediaEntry } from './media';
import type { View3D } from './space/geometry';

// メディア（画像・音声・動画）のデコード済みバッファを Worker へ送る
export interface MediaMessage {
  type: 'media';
  entries: DecodedMediaEntry[];
}

// 式が変わったとき: Worker にプログラムを組み立て直させる
export interface ProgramMessage {
  type: 'program';
  version: number;
  files: SourceFile[];
  active: string;
  options: BuildOptions;
}

// 描画の依頼
export interface RenderMessage {
  type: 'render';
  id: number;
  view: View;
  view3d?: View3D;
  w: number;
  h: number;
  dpr: number;
  opts: Omit<RenderOptions, 'dpr' | 'render3dDep'>;
}

// 書き出し用の1枚。画面とは別の大きさ・範囲・t で描き、画素（RGBA）を返す。
// source があれば、そのファイルの内容で描く（タイムラプスの各コマ用）
export interface SnapshotMessage {
  type: 'snapshot';
  id: number;
  view: View;
  view3d?: View3D;
  w: number;
  h: number;
  // 画面と同じ見た目の線幅・点サイズ・文字サイズを保つ倍率（省略時は 1）
  dpr?: number;
  opts: Omit<RenderOptions, 'dpr' | 'render3dDep'>;
  source?: ProgramSource;
}

export interface ProgramSource {
  files: SourceFile[];
  active: string;
  options: BuildOptions;
}

// 因果的入力信号（pointer(t) 等）の録画テープを Worker へ同期する（O(1) 差分同期対応）
export interface LiveInputMessage {
  type: 'liveInput';
  snapshot?: LiveInputSnapshot;
  delta?: LiveInputDelta;
  // リセット時など ODE キャッシュを再構築したいときは true
  rebuild?: boolean;
}

export type ToWorker = ProgramMessage | RenderMessage | SnapshotMessage | MediaMessage | LiveInputMessage;

export interface SnapshotReply {
  type: 'snapshot';
  id: number;
  width: number;
  height: number;
  data: ArrayBuffer | null;
  error: string | null;
}

export type FromWorker = FrameMessage | SnapshotReply;

// 書き出し用の1枚を描く関数（Worker があれば Worker で、なければこのスレッドで）
export type SnapshotFn = (req: Omit<SnapshotMessage, 'type' | 'id'>) => Promise<ImageData>;

// 描けた画像と、計算量などの記録（Map は送れないので配列にする）
export interface FrameMessage {
  type: 'frame';
  id: number;
  version: number;
  bitmap: ImageBitmap;
  view: View;
  w: number;
  h: number;
  stats: Omit<RenderStats, 'warnings' | 'perRow'> & { warnings: [string, string][]; perRow: [string, RowCost][] };
}
