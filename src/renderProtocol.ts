// メインスレッドと描画用 Web Worker の間でやりとりするメッセージの型

import type { BuildOptions, SourceFile } from './engine/program';
import type { RenderOptions, RenderStats, RowCost, View } from './engine/renderer';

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
  w: number;
  h: number;
  dpr: number;
  opts: Omit<RenderOptions, 'dpr'>;
}

export type ToWorker = ProgramMessage | RenderMessage;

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
