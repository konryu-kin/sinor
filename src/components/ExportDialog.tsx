// 書き出しのダイアログ。画像・動画・タイムラプスを、範囲と大きさ（画質）を選んで書き出す。
// どれも画面の録画ではなく、1枚ずつ決まった範囲・大きさ・t で描いてから保存する。

import { useMemo, useRef, useState } from 'react';
import { buildProgram, type BuildOptions, type Program, type Row, type SourceFile, type Tone } from '../engine/program';
import { renderSvg, type RenderMode, type View } from '../engine/renderer';
import type { GraphStyle } from '../engine/style';
import { buildZip, encodePng, estimateExportSize, formatBytes, saveImage, saveSvg } from '../exporters';
import { canShareFile, download, downloadMedia, shareFile, type Snapshot } from '../project';
import type { SnapshotFn } from '../renderProtocol';
import { Cancelled, encodeGif, encodeMp4, synthesizeTones, type Progress, type VideoFrameSpec } from '../video';

export type ExportTab = 'image' | 'video' | 'timelapse';

interface Props {
  initialTab: ExportTab;
  snapshot: SnapshotFn;
  view: View;
  // 画面のグラフの大きさ（CSS ピクセル）
  canvasSize: { w: number; h: number };
  step: number;
  dark: boolean;
  mode: RenderMode;
  graph: GraphStyle;
  t: number;
  speed: number;
  tones: Tone[];
  history: Snapshot[];
  files: SourceFile[];
  active: string;
  program: Program;
  options: BuildOptions;
  // 書き出すファイルの名前（拡張子なし）。プロジェクトの名前から作る
  fileName: string;
  onClose: () => void;
}

// 1辺の上限と、全体の画素数の上限（メモリを使いすぎないように）
const MAX_SIDE = 8192;
const MAX_PIXELS = 40_000_000;

interface RangeState {
  mode: 'view' | 'custom';
  xmin: number;
  xmax: number;
  ymin: number;
  ymax: number;
  width: number;
}

// 範囲と幅から、描く表示範囲（View）と画像の大きさを決める（x と y の縮尺は同じ）
function frameOf(r: RangeState, view: View, canvas: { w: number; h: number }, even: boolean) {
  const [xmin, xmax, ymin, ymax] =
    r.mode === 'view'
      ? [
          view.cx - canvas.w / 2 / view.scale,
          view.cx + canvas.w / 2 / view.scale,
          view.cy - canvas.h / 2 / view.scale,
          view.cy + canvas.h / 2 / view.scale,
        ]
      : [r.xmin, r.xmax, r.ymin, r.ymax];
  let w = Math.max(16, Math.round(r.width));
  const scale = w / (xmax - xmin);
  let h = Math.max(16, Math.round((ymax - ymin) * scale));
  // H.264 は縦横が偶数でないといけない
  if (even) {
    w -= w % 2;
    h -= h % 2;
  }
  const ok = Number.isFinite(w) && Number.isFinite(h) && xmax > xmin && ymax > ymin && w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_PIXELS;
  return { view: { cx: (xmin + xmax) / 2, cy: (ymin + ymax) / 2, scale }, w, h, ok };
}

const fmt = (v: number) => String(parseFloat(v.toPrecision(6)));

export function ExportDialog(p: Props) {
  const [tab, setTab] = useState<ExportTab>(p.initialTab);
  const half = { w: p.canvasSize.w / 2 / p.view.scale, h: p.canvasSize.h / 2 / p.view.scale };
  const [range, setRange] = useState<RangeState>({
    mode: 'view',
    xmin: +fmt(p.view.cx - half.w),
    xmax: +fmt(p.view.cx + half.w),
    ymin: +fmt(p.view.cy - half.h),
    ymax: +fmt(p.view.cy + half.h),
    width: Math.round(p.canvasSize.w * (window.devicePixelRatio || 1)),
  });
  const [imageFormat, setImageFormat] = useState<'png' | 'svg'>('png');
  const [transparent, setTransparent] = useState(false);
  const [videoFormat, setVideoFormat] = useState<'mp4' | 'gif' | 'png-seq'>('mp4');
  const [t0, setT0] = useState(+fmt(p.t));
  const [duration, setDuration] = useState(5);
  const [fps, setFps] = useState(30);
  const [withAudio, setWithAudio] = useState(p.tones.length > 0);
  const [frameMs, setFrameMs] = useState(250);
  const [holdSec, setHoldSec] = useState(1);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [lastMedia, setLastMedia] = useState<{ blob: Blob; filename: string } | null>(null);
  const abort = useRef<AbortController | null>(null);

  const isVideo = tab !== 'image';
  const frame = useMemo(
    () => frameOf(range, p.view, p.canvasSize, isVideo && videoFormat === 'mp4'),
    [range, p.view, p.canvasSize, isVideo, videoFormat],
  );
  const cmyk = p.graph.colorMode === 'cmyk';

  const sizeEstimate = useMemo(() => {
    if (!frame.ok) return null;
    if (tab === 'image') {
      const fmt = cmyk ? 'tiff-cmyk' : imageFormat;
      return estimateExportSize({ format: fmt, width: frame.w, height: frame.h });
    }
    if (tab === 'timelapse' && p.history.length === 0) return null;
    if (videoFormat === 'mp4') {
      const durationSec =
        tab === 'video'
          ? Math.max(1, Math.round(duration * fps)) / fps
          : (p.history.length * Math.max(1, frameMs)) / 1000 + Math.max(0, holdSec);
      return estimateExportSize({
        format: 'mp4',
        width: frame.w,
        height: frame.h,
        fps,
        durationSec,
        withAudio: tab === 'video' && withAudio && p.tones.length > 0,
      });
    }
    const frameCount = tab === 'video' ? Math.max(1, Math.round(duration * fps)) : p.history.length;
    return estimateExportSize({ format: videoFormat, width: frame.w, height: frame.h, frameCount });
  }, [frame.ok, frame.w, frame.h, tab, cmyk, imageFormat, videoFormat, duration, fps, withAudio, p.tones.length, p.history.length, frameMs, holdSec]);

  // 解像度プリセットを適用（アスペクト比に合わせて y 範囲を対称に調整する）
  const applyPreset = (pw: number, ph: number) => {
    const curXmin = range.mode === 'view' ? p.view.cx - half.w : range.xmin;
    const curXmax = range.mode === 'view' ? p.view.cx + half.w : range.xmax;
    const curCy = range.mode === 'view' ? p.view.cy : (range.ymin + range.ymax) / 2;
    const halfY = ((curXmax - curXmin) * ph) / (2 * pw);
    setRange({
      mode: 'custom',
      xmin: +fmt(curXmin),
      xmax: +fmt(curXmax),
      ymin: +fmt(curCy - halfY),
      ymax: +fmt(curCy + halfY),
      width: pw,
    });
  };

  // 1枚描く。CMYK の TIFF は分版を自分でするので、表示用の色の制限（ソフトプルーフ）をかけずに描く
  const shoot = (
    t: number,
    rawRgb = false,
    source?: { files: SourceFile[]; active: string; options: BuildOptions },
    view: View = frame.view,
    bgTransparent = false,
    baseScale: number = p.view.scale,
    overrides?: { graph?: GraphStyle; step?: number; curveSteps?: number; view3d?: Snapshot['view3d'] },
  ) => {
    // 書き出し解像度が画面と違っても、図形に対する線幅・点サイズ・文字サイズの見た目を画面と一致させる
    const dpr = baseScale > 0 && view.scale > 0 ? Math.max(0.25, Math.min(16, view.scale / baseScale)) : 1;
    const baseGraph = overrides?.graph ?? p.graph;
    return p.snapshot({
      view,
      ...(overrides?.view3d ? { view3d: overrides.view3d } : {}),
      w: frame.w,
      h: frame.h,
      dpr,
      opts: {
        step: overrides?.step ?? p.step,
        ...(overrides?.curveSteps !== undefined ? { curveSteps: overrides.curveSteps } : {}),
        dark: p.dark,
        mode: p.mode,
        t,
        graph: rawRgb ? { ...baseGraph, colorMode: 'rgb' } : baseGraph,
        ...(bgTransparent ? { transparent: true } : {}),
      },
      source,
    });
  };

  const run = async (job: (signal: AbortSignal) => Promise<string | null>) => {
    const ctrl = new AbortController();
    abort.current = ctrl;
    setMessage(null);
    setProgress({ done: 0, total: 1, phase: '準備しています' });
    try {
      const note = await job(ctrl.signal);
      setMessage(note ?? '書き出しました');
    } catch (e) {
      setMessage(e instanceof Cancelled ? '中止しました' : `書き出せませんでした: ${e instanceof Error ? e.message : e}`);
    } finally {
      setProgress(null);
      abort.current = null;
    }
  };

  const finishMedia = (
    how: Awaited<ReturnType<typeof downloadMedia>>,
    blob: Blob,
    filename: string,
    label: string,
    note?: string,
  ): string => {
    const size = formatBytes(blob.size);
    if (how === 'needs-gesture') {
      setLastMedia({ blob, filename });
      return `${label}の準備ができました。「写真に保存」を押して共有シートを開いてください（${size}）`;
    }
    if (how === 'downloaded' && canShareFile(blob, filename)) {
      setLastMedia({ blob, filename });
    } else {
      setLastMedia(null);
    }
    if (how === 'cancelled') return '保存をキャンセルしました';
    if (how === 'shared') return note ? `${note}（共有・${size}）` : `${label}の共有メニューを開きました（${size}）`;
    if (how === 'insecure') return `${label}をダウンロードしました（共有シートは HTTPS / localhost が必要です・${size}）`;
    return note ? `${note}（${size}）` : `${label}で書き出しました（${size}）`;
  };

  const exportImage = () =>
    run(async () => {
      setLastMedia(null);
      setProgress({ done: 0, total: 1, phase: '描いています' });
      if (!cmyk && imageFormat === 'svg') {
        const prog = p.program ?? buildProgram(p.files, p.active, p.options);
        const svg = renderSvg(frame.w, frame.h, frame.view, prog, {
          step: p.step,
          dark: p.dark,
          t: p.t,
          graph: p.graph,
          transparent,
        });
        const bytes = saveSvg(svg, p.fileName);
        return `SVG で書き出しました（${formatBytes(bytes)}）`;
      }
      const img = await shoot(p.t, cmyk, undefined, frame.view, !cmyk && transparent);
      const saved = await saveImage(img, p.graph.colorMode, p.fileName);
      return finishMedia(saved.how, saved.blob, saved.filename, cmyk ? 'CMYK の TIFF' : 'PNG');
    });

  // 動画・タイムラプス共通: コマの並びを MP4 / GIF / 連番 PNG（ZIP）にする
  const encode = async (frames: number, getFrame: (i: number) => Promise<VideoFrameSpec>, audio: Float32Array | null, signal: AbortSignal, name: string) => {
    if (videoFormat === 'mp4') {
      const { blob, note } = await encodeMp4({
        width: frame.w,
        height: frame.h,
        fps,
        frameCount: frames,
        getFrame,
        audio: audio ? { samples: audio, sampleRate: 48000 } : null,
        onProgress: setProgress,
        signal,
      });
      setLastMedia(null);
      const filename = `${name}.mp4`;
      const how = await downloadMedia(blob, filename);
      return finishMedia(how, blob, filename, 'MP4', note ?? undefined);
    }
    if (videoFormat === 'png-seq') {
      const entries: { name: string; data: Uint8Array }[] = [];
      const pad = Math.max(4, String(frames).length);
      for (let i = 0; i < frames; i++) {
        if (signal.aborted) throw new Cancelled();
        setProgress({ done: i, total: frames, phase: 'PNG を書き出しています' });
        const { image } = await getFrame(i);
        const pngBlob = await encodePng(image);
        const data = new Uint8Array(await pngBlob.arrayBuffer());
        entries.push({ name: `${name}-${String(i + 1).padStart(pad, '0')}.png`, data });
      }
      const zip = buildZip(entries);
      download(zip, `${name}-frames.zip`);
      return `連番 PNG（${frames} 枚・ZIP）で書き出しました（${formatBytes(zip.size)}）`;
    }
    setLastMedia(null);
    const blob = await encodeGif({ width: frame.w, height: frame.h, frameCount: frames, getFrame, onProgress: setProgress, signal });
    const filename = `${name}.gif`;
    const how = await downloadMedia(blob, filename);
    return finishMedia(how, blob, filename, 'GIF');
  };

  const exportVideo = () =>
    run(async (signal) => {
      const frames = Math.max(1, Math.round(duration * fps));
      const us = 1e6 / fps;
      let audio: Float32Array | null = null;
      if (videoFormat === 'mp4' && withAudio && p.tones.length > 0) {
        setProgress({ done: 0, total: frames, phase: '音を合成しています' });
        audio = synthesizeTones(p.tones, { t0, speed: p.speed, duration: frames / fps, sampleRate: 48000 });
      }
      // コマ i の t。再生の速さも反映する
      const bgTransparent = videoFormat === 'png-seq' && transparent;
      const getFrame = async (i: number) => ({
        image: await shoot(t0 + (i / fps) * p.speed, false, undefined, frame.view, bgTransparent),
        durationUs: us,
      });
      return encode(frames, getFrame, audio, signal, p.fileName);
    });

  const exportTimelapse = () =>
    run(async (signal) => {
      const n = p.history.length;
      const getFrame = async (i: number) => {
        const snap = p.history[i];
        const rows: Row[] = snap.rows.map((r, k) => ({ ...r, id: `snap${k}` }));
        const applySnap = (base?: SourceFile): SourceFile => ({
          ...(base ?? { name: snap.file, rows }),
          rows,
          ...(snap.dim ? { dim: snap.dim } : {}),
          ...(snap.imports !== undefined ? { imports: snap.imports.length > 0 ? snap.imports : undefined } : {}),
          ...(snap.renderImports !== undefined ? { renderImports: snap.renderImports.length > 0 ? snap.renderImports : undefined } : {}),
          ...(snap.liveInputs !== undefined ? { liveInputs: snap.liveInputs.length > 0 ? snap.liveInputs : undefined } : {}),
          ...(snap.exports !== undefined ? { exports: snap.exports.length > 0 ? snap.exports : undefined } : {}),
        });
        const files = p.files.some((f) => f.name === snap.file)
          ? p.files.map((f) => (f.name === snap.file ? applySnap(f) : f))
          : [...p.files, applySnap()];
        // 「表示範囲」のときは、記録したときの表示範囲で描く（画像の大きさは全コマ同じ）
        const view =
          range.mode === 'view' && snap.view
            ? { cx: snap.view.cx, cy: snap.view.cy, scale: (snap.view.scale * frame.w) / p.canvasSize.w }
            : frame.view;
        const baseScale = range.mode === 'view' && snap.view ? snap.view.scale : p.view.scale;
        const frameT = snap.t ?? p.t;
        const frameOptions: BuildOptions = {
          ...p.options,
          ...(snap.dim ? { space: snap.dim === '3d' } : {}),
          ...(snap.tolExp !== undefined ? { tolerance: snap.tolExp === null ? 0 : Math.pow(10, snap.tolExp) } : {}),
        };
        const image = await shoot(
          frameT,
          false,
          { files, active: snap.file, options: frameOptions },
          view,
          false,
          baseScale,
          { graph: snap.graph, step: snap.step, curveSteps: snap.curveSteps, view3d: snap.view3d },
        );
        // 最後のコマは余韻のぶん長く表示する
        const durationUs = (frameMs + (i === n - 1 ? holdSec * 1000 : 0)) * 1000;
        return { image, durationUs };
      };
      return encode(n, getFrame, null, signal, `${p.fileName}-timelapse`);
    });

  const busy = progress !== null;
  const set = (patch: Partial<RangeState>) => setRange((r) => ({ ...r, ...patch }));
  const cssW = p.canvasSize.w;

  return (
    <div className="dialog-backdrop" onPointerDown={(e) => e.target === e.currentTarget && !busy && p.onClose()}>
      <div className="dialog" role="dialog" aria-label="書き出し">
        <div className="dialog-tabs">
          {(
            [
              ['image', '画像'],
              ['video', '動画'],
              ['timelapse', 'タイムラプス'],
            ] as const
          ).map(([k, label]) => (
            <button key={k} className={tab === k ? 'active' : ''} disabled={busy} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
          <span className="sep" />
          <button onClick={p.onClose} disabled={busy} title="閉じる">
            ×
          </button>
        </div>

        <section className="dialog-body">
          <fieldset disabled={busy}>
            <legend>範囲</legend>
            <label>
              <input type="radio" checked={range.mode === 'view'} onChange={() => set({ mode: 'view' })} />{' '}
              {tab === 'timelapse' ? '記録したときの表示範囲' : '今の表示範囲'}
            </label>
            <label>
              <input type="radio" checked={range.mode === 'custom'} onChange={() => set({ mode: 'custom' })} /> 範囲を指定
            </label>
            {range.mode === 'custom' && (
              <div className="dialog-grid">
                <NumberField label="x 最小" value={range.xmin} onChange={(v) => set({ xmin: v })} />
                <NumberField label="x 最大" value={range.xmax} onChange={(v) => set({ xmax: v })} />
                <NumberField label="y 最小" value={range.ymin} onChange={(v) => set({ ymin: v })} />
                <NumberField label="y 最大" value={range.ymax} onChange={(v) => set({ ymax: v })} />
              </div>
            )}
          </fieldset>

          <fieldset disabled={busy}>
            <legend>大きさ（画質）</legend>
            <div className="dialog-row">
              <NumberField label="幅 (px)" value={range.width} step={1} onChange={(v) => set({ width: v })} />
              {[0.5, 1, 2, 4].map((k) => (
                <button key={k} onClick={() => set({ width: Math.round(cssW * k) })}>
                  画面の ×{k}
                </button>
              ))}
            </div>
            <div className="dialog-row">
              {(
                [
                  ['1080p', 1920, 1080],
                  ['4K', 3840, 2160],
                  ['正方形 1080', 1080, 1080],
                  ['正方形 2048', 2048, 2048],
                ] as const
              ).map(([label, pw, ph]) => (
                <button key={label} onClick={() => applyPreset(pw, ph)}>
                  {label}
                </button>
              ))}
            </div>
            <div className={frame.ok ? 'meta-hint' : 'meta-err'}>
              {frame.w} × {frame.h} px
              {!frame.ok && `（範囲が正しくないか、大きすぎます。1辺 ${MAX_SIDE}px、全体 ${MAX_PIXELS / 1e6}M 画素まで）`}
            </div>
          </fieldset>

          {tab === 'image' && (
            <fieldset disabled={busy}>
              <legend>形式</legend>
              {cmyk ? (
                <div>CMYK の TIFF（印刷用。RGB からの単純な変換で、ICC プロファイルは使っていません）</div>
              ) : (
                <>
                  <div className="dialog-row">
                    <label>
                      <input type="radio" checked={imageFormat === 'png'} onChange={() => setImageFormat('png')} /> PNG（ラスタ）
                    </label>
                    <label>
                      <input type="radio" checked={imageFormat === 'svg'} onChange={() => setImageFormat('svg')} /> SVG（ベクター）
                    </label>
                  </div>
                  <label>
                    <input type="checkbox" checked={transparent} onChange={(e) => setTransparent(e.target.checked)} /> 背景を透過する
                  </label>
                  {imageFormat === 'svg' && (
                    <div className="meta-hint">陽関数・媒介変数・点・陰関数の線とグリッドをベクター出力します（色マッピングは含まれません）。</div>
                  )}
                </>
              )}
              <div className="meta-hint">画面の色モード（メタ情報の「色」）に合わせて TIFF / PNG が切り替わります。</div>
            </fieldset>
          )}

          {isVideo && (
            <fieldset disabled={busy}>
              <legend>形式</legend>
              <div className="dialog-row">
                <label>
                  <input
                    type="radio"
                    checked={videoFormat === 'mp4'}
                    onChange={() => {
                      setVideoFormat('mp4');
                      setFps(30);
                    }}
                  />{' '}
                  MP4（H.264{tab === 'video' ? '、音つき' : ''}）
                </label>
                <label>
                  <input
                    type="radio"
                    checked={videoFormat === 'gif'}
                    onChange={() => {
                      setVideoFormat('gif');
                      setFps(15);
                    }}
                  />{' '}
                  GIF（音なし、256 色）
                </label>
                <label>
                  <input
                    type="radio"
                    checked={videoFormat === 'png-seq'}
                    onChange={() => {
                      setVideoFormat('png-seq');
                      setFps(30);
                    }}
                  />{' '}
                  連番 PNG（ZIP）
                </label>
              </div>
              {videoFormat === 'png-seq' && (
                <label>
                  <input type="checkbox" checked={transparent} onChange={(e) => setTransparent(e.target.checked)} /> 背景を透過する
                </label>
              )}
              {cmyk && <div className="meta-hint">色モードが CMYK なので、インクで刷ったときの色に制限して書き出します。</div>}
            </fieldset>
          )}

          {tab === 'video' && (
            <fieldset disabled={busy}>
              <legend>時間</legend>
              <div className="dialog-grid">
                <NumberField label="開始の t" value={t0} onChange={setT0} />
                <NumberField label="長さ (秒)" value={duration} step={0.5} onChange={setDuration} />
                <label>
                  コマ数 / 秒
                  <select value={fps} onChange={(e) => setFps(Number(e.target.value))}>
                    {(videoFormat === 'mp4' ? [24, 30, 60] : [10, 15, 20, 25]).map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="meta-hint">再生の速さ ×{p.speed}（1秒で t が {p.speed} 進む）</div>
              </div>
              {videoFormat === 'mp4' && (
                <label>
                  <input type="checkbox" checked={withAudio} disabled={p.tones.length === 0} onChange={(e) => setWithAudio(e.target.checked)} />{' '}
                  音を入れる（音の行を1サンプルずつ計算して合成）
                  {p.tones.length === 0 && '（音の行がありません）'}
                </label>
              )}
              <div className="meta-hint">
                {Math.round(duration * fps)} コマ。1コマずつ描くので、重い式ほど時間がかかります。
              </div>
            </fieldset>
          )}

          {tab === 'timelapse' && (
            <fieldset disabled={busy}>
              <legend>タイムラプス</legend>
              <div className="dialog-grid">
                <NumberField label="1コマの時間 (ms)" value={frameMs} step={50} onChange={setFrameMs} />
                <NumberField label="最後の余韻 (秒)" value={holdSec} step={0.5} onChange={setHoldSec} />
              </div>
              <div className="meta-hint">
                記録 {p.history.length} コマ。各コマが描き終わってから次へ進むので、重い式でもコマは抜けません。
              </div>
            </fieldset>
          )}
        </section>

        <div className="dialog-footer">
          {progress && (
            <div className="dialog-progress">
              <progress max={progress.total} value={progress.done} />
              <span>
                {progress.phase} {progress.total > 1 && `${progress.done} / ${progress.total}`}
              </span>
              <button onClick={() => abort.current?.abort()}>中止</button>
            </div>
          )}
          {!progress && message && <div className="meta-hint">{message}</div>}
          {!progress && lastMedia && (
            <>
              <button
                type="button"
                className="primary"
                onClick={async () => {
                  const res = await shareFile(lastMedia.blob, lastMedia.filename);
                  if (res === 'shared') {
                    setMessage('共有メニューを開きました');
                    setLastMedia(null);
                  } else if (res === 'cancelled') {
                    setMessage('保存をキャンセルしました');
                  } else {
                    download(lastMedia.blob, lastMedia.filename);
                    setMessage('共有できなかったためファイルとしてダウンロードしました');
                    setLastMedia(null);
                  }
                }}
              >
                写真に保存
              </button>
              <button
                type="button"
                onClick={() => {
                  download(lastMedia.blob, lastMedia.filename);
                  setMessage('ファイルとしてダウンロードしました');
                  setLastMedia(null);
                }}
              >
                ファイル保存
              </button>
            </>
          )}
          <span className="sep" />
          {!progress && sizeEstimate && <div className="meta-hint">サイズ目安: {sizeEstimate.label}</div>}
          <button
            className="primary"
            disabled={busy || !frame.ok || (tab === 'timelapse' && p.history.length === 0)}
            onClick={tab === 'image' ? exportImage : tab === 'video' ? exportVideo : exportTimelapse}
          >
            書き出す
          </button>
        </div>
      </div>
    </div>
  );
}

function NumberField(p: { label: string; value: number; step?: number; onChange: (v: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className="dialog-field">
      {p.label}
      <input
        type="number"
        step={p.step ?? 'any'}
        value={draft ?? String(p.value)}
        onChange={(e) => {
          setDraft(e.target.value);
          const v = Number(e.target.value);
          if (e.target.value.trim() !== '' && Number.isFinite(v)) p.onChange(v);
        }}
        onBlur={() => setDraft(null)}
      />
    </label>
  );
}
