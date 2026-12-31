/// <reference lib="webworker" />
// 描画用の Web Worker。重い計算（陰関数の区間演算、色マッピング、∑ や再帰など）を
// 画面の操作とは別のスレッドで行い、描けた画像（ImageBitmap）をメインスレッドに送り返す。
//
// コンパイル済みの式（JS の関数）はスレッドをまたいで送れないので、
// Worker は式の元のデータ（ファイルと設定）を受け取って、自分でプログラムを組み立てる。

import { clock } from './engine/compiler';
import { LiveInputTape } from './engine/liveInput';
import { buildProgram, type Program } from './engine/program';
import { render } from './engine/renderer';
import type { ExternalSampler } from './engine/samplers';
import { entriesToSamplers } from './media';
import type { FrameMessage, ProgramMessage, SnapshotReply, ToWorker } from './renderProtocol';
import { render3dTabDep } from './space/render3dDep';

let program: Program | null = null;
let lastProgramMsg: ProgramMessage | null = null;
let samplers: Map<string, ExternalSampler> | undefined;
const liveTape = new LiveInputTape();
let version = -1;
let canvas: OffscreenCanvas | null = null;

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.type === 'liveInput') {
    if (m.delta) liveTape.applyDelta(m.delta);
    else if (m.snapshot) liveTape.loadSnapshot(m.snapshot);
    if (m.rebuild && lastProgramMsg) {
      program = buildProgram(lastProgramMsg.files, lastProgramMsg.active, { ...lastProgramMsg.options, samplers, liveInputTape: liveTape });
    }
    return;
  }
  if (m.type === 'media') {
    samplers = m.entries.length > 0 ? entriesToSamplers(m.entries) : undefined;
    if (lastProgramMsg) {
      program = buildProgram(lastProgramMsg.files, lastProgramMsg.active, { ...lastProgramMsg.options, samplers, liveInputTape: liveTape });
    }
    return;
  }
  if (m.type === 'program') {
    lastProgramMsg = m;
    program = buildProgram(m.files, m.active, { ...m.options, samplers, liveInputTape: liveTape });
    version = m.version;
    return;
  }

  const post = (msg: FrameMessage | SnapshotReply, transfer: Transferable[] = []) =>
    (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer);

  if (m.type === 'snapshot') {
    // 書き出し用の1枚。画面用のキャンバスとは別に描く
    try {
      const prog = m.source ? buildProgram(m.source.files, m.source.active, { ...m.source.options, samplers, liveInputTape: liveTape }) : program;
      if (!prog) throw new Error('プログラムがまだ届いていません');
      const dpr = m.dpr && m.dpr > 0 ? m.dpr : 1;
      const c = new OffscreenCanvas(m.w, m.h);
      const cctx = c.getContext('2d', { willReadFrequently: true })!;
      cctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      clock.t = m.opts.t;
      render(cctx, m.w / dpr, m.h / dpr, { ...m.view, scale: m.view.scale / dpr }, prog, {
        ...m.opts,
        dpr,
        render3dDep: (dep, dw, dh, t, dark) => render3dTabDep(dep, dw, dh, m.view3d, t, dark),
      });
      const img = cctx.getImageData(0, 0, m.w, m.h);
      post({ type: 'snapshot', id: m.id, width: m.w, height: m.h, data: img.data.buffer, error: null }, [img.data.buffer]);
    } catch (e) {
      post({ type: 'snapshot', id: m.id, width: 0, height: 0, data: null, error: String(e instanceof Error ? e.message : e) });
    }
    return;
  }

  // 描画の依頼。まだ新しいプログラムが届いていなければ、手元のプログラムで描く
  if (!program) return;
  const { w, h, dpr } = m;
  canvas ??= new OffscreenCanvas(1, 1);
  canvas.width = Math.max(1, Math.round(w * dpr));
  canvas.height = Math.max(1, Math.round(h * dpr));
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  clock.t = m.opts.t;
  const stats = render(ctx, w, h, m.view, program, {
    ...m.opts,
    dpr,
    render3dDep: (dep, dw, dh, t, dark) => render3dTabDep(dep, dw, dh, m.view3d, t, dark),
  });
  const bitmap = canvas.transferToImageBitmap();
  const reply: FrameMessage = {
    type: 'frame',
    id: m.id,
    version,
    bitmap,
    view: m.view,
    w,
    h,
    stats: { ...stats, warnings: [...stats.warnings], perRow: [...stats.perRow] },
  };
  post(reply, [bitmap]);
};
