import { useEffect, useRef, useState, type RefObject } from 'react';
import { buildProgram, type BuildOptions, type Program, type SourceFile } from '../engine/program';
import { clock } from '../engine/compiler';
import type { LiveInputTape } from '../engine/liveInput';
import { graphTheme, render, type RenderMode, type RenderStats, type View } from '../engine/renderer';
import type { GraphStyle } from '../engine/style';
import type { DecodedMediaEntry } from '../media';
import type { FromWorker, RenderMessage, SnapshotFn, SnapshotMessage } from '../renderProtocol';
import type { View3D } from '../space/geometry';
import { render3dTabDep } from '../space/render3dDep';

interface Props {
  view: View;
  view3d?: View3D;
  onViewChange: (update: (v: View) => View) => void;
  // メインスレッドで組み立てたプログラム（Worker が使えないときの描画と、アニメーションの判定に使う）
  program: Program;
  // Worker にプログラムを組み立てさせるための元データ
  source: { files: SourceFile[]; active: string; options: BuildOptions };
  // デコード済みメディア（Worker へ同期する）
  mediaEntries?: DecodedMediaEntry[];
  step: number;
  curveSteps?: number;
  dark: boolean;
  mode: RenderMode;
  t: number;
  graph: GraphStyle;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  // 書き出し用の1枚を描く関数をここに入れる（画像・動画の書き出しで使う）
  snapshotRef: RefObject<SnapshotFn | null>;
  onStats: (s: RenderStats, size: { w: number; h: number }) => void;
  onHoverCoord?: (coord: { x: number; y: number } | null) => void;
  // export で拡大率が固定されているときはホイール操作を無視する
  lockScale?: boolean;
  // 因果的入力信号（pointer(t) 等）の録画テープ同期と操作モード
  liveInputTape?: LiveInputTape;
  liveInputVersion?: number;
  liveInputResetSeq?: number;
  inputMode?: 'camera' | 'input';
  onLivePointer?: (ev: { kind: 'down' | 'move' | 'up'; x: number; y: number; down: boolean }) => void;
}

// Worker で描けるか（OffscreenCanvas から画像を取り出せる必要がある）
const canUseWorker =
  typeof Worker !== 'undefined' &&
  typeof OffscreenCanvas !== 'undefined' &&
  'transferToImageBitmap' in OffscreenCanvas.prototype;

// 式のない空のプログラム（最初の画像が届くまで、格子と軸だけを先に描くのに使う）
const EMPTY_PROGRAM = buildProgram([], '');

// この時間より長く Worker が計算していたら「計算中…」を出す
const BUSY_NOTICE_MS = 300;

interface Frame {
  bitmap: ImageBitmap;
  view: View;
  w: number;
  h: number;
}

export function GraphCanvas(props: Props) {
  const {
    view,
    view3d,
    onViewChange,
    program,
    source,
    mediaEntries,
    step,
    curveSteps,
    dark,
    mode,
    t,
    graph,
    canvasRef,
    snapshotRef,
    onStats,
    onHoverCoord,
    lockScale,
    liveInputTape,
    liveInputVersion,
    liveInputResetSeq,
    inputMode = 'camera',
    onLivePointer,
  } = props;
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = canvasRef;
  const [size, setSize] = useState({ w: 0, h: 0 });
  const onStatsRef = useRef(onStats);
  onStatsRef.current = onStats;
  // 時間に依存しない描画なら、t が進んでも描き直さない
  const frameT = program.animated ? t : 0;
  const [useWorker, setUseWorker] = useState(canUseWorker);
  const [computing, setComputing] = useState(false);
  const busyTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize({ w: Math.floor(width), h: Math.floor(height) });
    });
    ro.observe(wrap.current!);
    return () => ro.disconnect();
  }, []);

  // ---- Web Worker で描く ----

  const workerRef = useRef<Worker | null>(null);
  const busy = useRef(false);
  // Worker が描いている間に来た依頼のうち、いちばん新しいもの（古いものは捨てる）
  const pending = useRef<RenderMessage | null>(null);
  const lastFrame = useRef<Frame | null>(null);
  const reqId = useRef(0);
  // 書き出し用の1枚の返事を待っているもの
  const snapshots = useRef(new Map<number, { resolve: (img: ImageData) => void; reject: (e: Error) => void }>());
  const programRef = useRef(program);
  programRef.current = program;

  // 書き出し用の1枚。Worker があれば Worker に、なければこのスレッドで描く
  useEffect(() => {
    snapshotRef.current = (req) => {
      const worker = workerRef.current;
      if (useWorker && worker) {
        const id = ++reqId.current;
        return new Promise<ImageData>((resolve, reject) => {
          snapshots.current.set(id, { resolve, reject });
          const msg: SnapshotMessage = { type: 'snapshot', id, view3d, ...req };
          worker.postMessage(msg);
        });
      }
      return new Promise<ImageData>((resolve, reject) => {
        try {
          const prog = req.source ? buildProgram(req.source.files, req.source.active, req.source.options) : programRef.current;
          const dpr = req.dpr && req.dpr > 0 ? req.dpr : 1;
          const c = document.createElement('canvas');
          c.width = req.w;
          c.height = req.h;
          const ctx = c.getContext('2d', { willReadFrequently: true })!;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          clock.t = req.opts.t;
          render(ctx, req.w / dpr, req.h / dpr, { ...req.view, scale: req.view.scale / dpr }, prog, {
            ...req.opts,
            dpr,
            render3dDep: (dep, dw, dh, rt, rdark) => render3dTabDep(dep, dw, dh, view3d, rt, rdark),
          });
          resolve(ctx.getImageData(0, 0, req.w, req.h));
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    };
    return () => {
      snapshotRef.current = null;
    };
  }, [useWorker, snapshotRef]);
  const version = useRef(0);
  // 最新の表示範囲と背景色（届いた画像を、今の表示範囲に合わせて貼るため）
  const latest = useRef({ view, size, bg: '#fff' });
  latest.current = {
    view,
    size,
    bg: graphTheme(graph.background === 'auto' ? dark : graph.background === 'dark').bg,
  };

  // 画像を今の表示範囲・大きさに合わせて貼る。描いたときと違えば、ずらして拡大・縮小する
  // （パネルの大きさを変えた直後も、引き伸ばさずに前の画像を正しい位置に置いておく）
  const paint = (f: Frame) => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const { view: v, size: cur } = latest.current;
    const [W, H] = cur.w > 0 ? [cur.w, cur.h] : [f.w, f.h];
    const [cw, ch] = [Math.round(W * dpr), Math.round(H * dpr)];
    if (c.width !== cw || c.height !== ch) {
      c.width = cw;
      c.height = ch;
    }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (v.cx === f.view.cx && v.cy === f.view.cy && v.scale === f.view.scale && W === f.w && H === f.h) {
      ctx.drawImage(f.bitmap, 0, 0, f.w, f.h);
      return;
    }
    // 描いたときの画面座標（中央が f.view）を、今の画面座標（中央が v）に写す
    // 余白に方眼が見えるよう先に現在の方眼を描いてから古い画像をずらして重ねる
    const k = v.scale / f.view.scale;
    const dx = (-f.w / 2) * k + W / 2 + (f.view.cx - v.cx) * v.scale;
    const dy = (-f.h / 2) * k + H / 2 - (f.view.cy - v.cy) * v.scale;
    render(ctx, W, H, v, EMPTY_PROGRAM, { step, dark, mode, dpr, t: 0, graph });
    ctx.drawImage(f.bitmap, dx, dy, f.w * k, f.h * k);
  };

  const paintGridOnly = () => {
    const c = canvas.current;
    if (!c || size.w === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(size.w * dpr);
    const ch = Math.round(size.h * dpr);
    if (c.width !== cw || c.height !== ch) {
      c.width = cw;
      c.height = ch;
    }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render(ctx, size.w, size.h, view, EMPTY_PROGRAM, { step, dark, mode, dpr, t: 0, graph });
  };

  const send = (m: RenderMessage) => {
    busy.current = true;
    workerRef.current!.postMessage(m);
    clearTimeout(busyTimer.current);
    busyTimer.current = window.setTimeout(() => setComputing(true), BUSY_NOTICE_MS);
  };

  const idle = () => {
    clearTimeout(busyTimer.current);
    setComputing(false);
  };

  useEffect(() => {
    if (!useWorker) return;
    let worker: Worker;
    try {
      worker = new Worker(new URL('../render.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      setUseWorker(false);
      return;
    }
    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      const f = e.data;
      if (f.type === 'snapshot') {
        const wait = snapshots.current.get(f.id);
        snapshots.current.delete(f.id);
        if (!wait) return;
        if (f.error || !f.data) wait.reject(new Error(f.error ?? '描けませんでした'));
        else wait.resolve(new ImageData(new Uint8ClampedArray(f.data), f.width, f.height));
        return;
      }
      busy.current = false;
      if (!pending.current) idle();
      const frame = { bitmap: f.bitmap, view: f.view, w: f.w, h: f.h };
      lastFrame.current?.bitmap.close();
      lastFrame.current = frame;
      paint(frame);
      onStatsRef.current(
        { ...f.stats, warnings: new Map(f.stats.warnings), perRow: new Map(f.stats.perRow), thread: 'worker' },
        { w: f.w, h: f.h },
      );
      const next = pending.current;
      pending.current = null;
      if (next) send(next);
    };
    // Worker が動かなければ、メインスレッドで描く方に切り替える
    worker.onerror = () => {
      worker.terminate();
      workerRef.current = null;
      setUseWorker(false);
    };
    workerRef.current = worker;
    return () => {
      worker.terminate();
      workerRef.current = null;
      busy.current = false;
      pending.current = null;
      for (const w of snapshots.current.values()) w.reject(new Error('描画が中断されました'));
      snapshots.current.clear();
      idle();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useWorker]);

  // デコード済みメディアが変わったら Worker に同期する
  useEffect(() => {
    const worker = workerRef.current;
    if (!useWorker || !worker) return;
    worker.postMessage({ type: 'media', entries: mediaEntries ?? [] });
  }, [useWorker, mediaEntries]);

  // 因果的入力信号の録画テープが変わったら Worker に差分同期する（O(1)）
  const lastResetSeqRef = useRef(liveInputResetSeq ?? 0);
  const syncedCursorRef = useRef({ samples: 0, clicks: 0 });
  useEffect(() => {
    const worker = workerRef.current;
    if (!useWorker || !worker || !liveInputTape) return;
    const seq = liveInputResetSeq ?? 0;
    const rebuild = seq !== lastResetSeqRef.current;
    lastResetSeqRef.current = seq;
    if (rebuild) {
      syncedCursorRef.current = { samples: -1, clicks: -1 };
    }
    const delta = liveInputTape.extractDelta(syncedCursorRef.current.samples, syncedCursorRef.current.clicks);
    syncedCursorRef.current = { samples: liveInputTape.sampleCount, clicks: liveInputTape.clickCount };
    worker.postMessage({ type: 'liveInput', delta, ...(rebuild ? { rebuild: true } : {}) });
  }, [useWorker, liveInputTape, liveInputVersion, liveInputResetSeq]);

  // タブ切り替え時は前のタブの古い画像を捨て、重い描画の前に新しい方眼をすぐ描く
  const prevActiveRef = useRef(source.active);
  useEffect(() => {
    if (prevActiveRef.current !== source.active) {
      prevActiveRef.current = source.active;
      lastFrame.current?.bitmap.close();
      lastFrame.current = null;
      paintGridOnly();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source.active]);

  // 式や設定が変わったら、Worker にプログラムを組み立て直させる（描画の依頼より先に送る）
  useEffect(() => {
    const worker = workerRef.current;
    if (!useWorker || !worker) return;
    version.current++;
    worker.postMessage({
      type: 'program',
      version: version.current,
      files: source.files,
      active: source.active,
      options: source.options,
    });
    // source は呼び出し側で useMemo しておく（毎回作り直すと、そのたびに組み立て直しになる）
  }, [useWorker, source]);

  useEffect(() => {
    if (!useWorker || !workerRef.current || size.w === 0) return;
    const msg: RenderMessage = {
      type: 'render',
      id: ++reqId.current,
      view,
      view3d,
      w: size.w,
      h: size.h,
      dpr: window.devicePixelRatio || 1,
      opts: { step, ...(curveSteps !== undefined ? { curveSteps } : {}), dark, mode, t: frameT, graph },
    };
    // 前の画像をすぐ今の表示範囲に合わせて貼っておく（ドラッグ中も止まって見えないように）。
    // まだ画像がなければ、格子と軸だけをこのスレッドで先に描く（式の計算はしないのですぐ終わる）
    if (lastFrame.current) paint(lastFrame.current);
    else paintGridOnly();
    if (busy.current) pending.current = msg;
    else send(msg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useWorker, size, view, view3d, program, step, curveSteps, dark, mode, frameT, graph, liveInputVersion]);

  // ---- メインスレッドで描く（Worker が使えないとき） ----

  useEffect(() => {
    if (useWorker) return;
    const c = canvas.current;
    if (!c || size.w === 0) return;
    // 重い本描画を始める前に方眼を先にコミットする
    paintGridOnly();
    const id = requestAnimationFrame(() => {
      const dpr = window.devicePixelRatio || 1;
      c.width = Math.round(size.w * dpr);
      c.height = Math.round(size.h * dpr);
      const ctx = c.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const stats = render(ctx, size.w, size.h, view, program, {
        step,
        ...(curveSteps !== undefined ? { curveSteps } : {}),
        dark,
        mode,
        dpr,
        t: frameT,
        graph,
        render3dDep: (dep, dw, dh, rt, rdark) => render3dTabDep(dep, dw, dh, view3d, rt, rdark),
      });
      onStatsRef.current({ ...stats, thread: 'main' }, size);
    });
    return () => cancelAnimationFrame(id);
  }, [useWorker, size, view, view3d, program, step, curveSteps, dark, mode, frameT, graph, canvas, liveInputVersion]);

  // ---- 操作 ----

  // ホイールでズーム（カーソル位置を中心に）。preventDefault するため passive: false で登録する
  const lockScaleRef = useRef(lockScale);
  lockScaleRef.current = lockScale;
  const inputModeRef = useRef(inputMode);
  inputModeRef.current = inputMode;
  useEffect(() => {
    const el = canvas.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (lockScaleRef.current || inputModeRef.current === 'input') return;
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left - rect.width / 2;
      const my = e.clientY - rect.top - rect.height / 2;
      const factor = Math.exp(-e.deltaY * 0.0015);
      onViewChange((v) => {
        const scale = Math.min(Math.max(v.scale * factor, 1e-6), 1e9);
        const wx = v.cx + mx / v.scale;
        const wy = v.cy - my / v.scale;
        return { scale, cx: wx - mx / scale, cy: wy + my / scale };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onViewChange, canvas]);

  // ドラッグで移動・2本指ピンチで拡大縮小＆パン
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinch = useRef<{ dist: number; mx: number; my: number } | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);

  const toMathCoord = (e: React.PointerEvent): { x: number; y: number } | null => {
    const el = canvas.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const mx = e.clientX - rect.left - rect.width / 2;
    const my = e.clientY - rect.top - rect.height / 2;
    return { x: view.cx + mx / view.scale, y: view.cy - my / view.scale };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (inputMode === 'input') {
      (e.target as Element).setPointerCapture(e.pointerId);
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const pt = toMathCoord(e);
      if (pt && onLivePointer) onLivePointer({ kind: 'down', x: pt.x, y: pt.y, down: true });
      return;
    }
    (e.target as Element).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = Array.from(pointers.current.values());
      pinch.current = {
        dist: Math.hypot(b.x - a.x, b.y - a.y),
        mx: (a.x + b.x) / 2,
        my: (a.y + b.y) / 2,
      };
      drag.current = null;
    } else if (pointers.current.size === 1) {
      drag.current = { x: e.clientX, y: e.clientY };
      pinch.current = null;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const el = canvas.current;
    if (el && onHoverCoord && e.pointerType === 'mouse') {
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left - rect.width / 2;
      const my = e.clientY - rect.top - rect.height / 2;
      onHoverCoord({ x: view.cx + mx / view.scale, y: view.cy - my / view.scale });
    }
    if (inputMode === 'input') {
      const pt = toMathCoord(e);
      const isDown = pointers.current.has(e.pointerId) || e.buttons > 0;
      if (pt && onLivePointer) onLivePointer({ kind: 'move', x: pt.x, y: pt.y, down: isDown });
      return;
    }
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.current.size >= 2 && pinch.current && el) {
      const [a, b] = Array.from(pointers.current.values());
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const prev = pinch.current;
      pinch.current = { dist, mx, my };
      if (prev.dist <= 0 || dist <= 0) return;

      const rect = el.getBoundingClientRect();
      const pmx = prev.mx - rect.left - rect.width / 2;
      const pmy = prev.my - rect.top - rect.height / 2;
      const nmx = mx - rect.left - rect.width / 2;
      const nmy = my - rect.top - rect.height / 2;
      const factor = lockScaleRef.current ? 1 : dist / prev.dist;

      onViewChange((v) => {
        const scale = Math.min(Math.max(v.scale * factor, 1e-6), 1e9);
        const wx = v.cx + pmx / v.scale;
        const wy = v.cy - pmy / v.scale;
        return { scale, cx: wx - nmx / scale, cy: wy + nmy / scale };
      });
      return;
    }

    if (!drag.current) return;
    const dx = e.clientX - drag.current.x;
    const dy = e.clientY - drag.current.y;
    drag.current = { x: e.clientX, y: e.clientY };
    const effScale = latest.current.view.scale;
    onViewChange((v) => ({ ...v, cx: v.cx - dx / effScale, cy: v.cy + dy / effScale }));
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (inputMode === 'input') {
      pointers.current.delete(e.pointerId);
      const pt = toMathCoord(e);
      if (pt && onLivePointer) onLivePointer({ kind: 'up', x: pt.x, y: pt.y, down: false });
      return;
    }
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 1) {
      const [rem] = Array.from(pointers.current.values());
      drag.current = { x: rem.x, y: rem.y };
      pinch.current = null;
    } else if (pointers.current.size === 0) {
      drag.current = null;
      pinch.current = null;
    }
  };
  const onPointerLeave = () => {
    onHoverCoord?.(null);
  };

  return (
    <div className="graph" ref={wrap}>
      {computing && <div className="graph-busy">計算中…</div>}
      <canvas
        ref={canvas}
        style={{ width: size.w, height: size.h }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerLeave}
      />
    </div>
  );
}
