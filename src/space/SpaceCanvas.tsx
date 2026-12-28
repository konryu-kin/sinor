// photon3D のグラフ。ドラッグで回し、Shift+ドラッグ（または右ドラッグ）でパン、ホイールで拡大・縮小する。
// WebGL のキャンバスの上に、軸の名前と目盛りの数を書く 2D のキャンバスを重ねる。

import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Program } from '../engine/program';
import type { SnapshotFn } from '../renderProtocol';
import {
  cameraBasis,
  clampPitch,
  DEFAULT_FOV,
  project,
  tickStep,
  type CameraOverride,
  type Vec3,
  viewProjection,
  type View3D,
} from './geometry';
import { type RGB, SpaceRenderer, type Theme } from './renderer3d';
import { buildScene, evalCameraOverride } from './scene';

interface Props {
  program: Program;
  t: number;
  view: View3D;
  dark: boolean;
  onViewChange: (update: (v: View3D) => View3D) => void;
  // 描いている途中のエラー（行ごと）
  onErrors: (errors: Map<string, string>) => void;
  // 画像・動画書き出し用の 1 枚生成関数を登録する
  snapshotRef?: RefObject<SnapshotFn | null>;
  // キャンバスサイズ変化を親へ通知する（書き出しダイアログの既定解像度に使う）
  onSize?: (size: { w: number; h: number }) => void;
  // 3D の描画時間（ms）をステータスバー・メタ情報へ通知する
  onDrawMs?: (ms: number) => void;
}

const LIGHT: Theme & { text: string } = { background: rgb('#fcfcfc'), frame: rgb('#6b6e73'), text: '#5c6166' };
const DARK: Theme & { text: string } = { background: rgb('#242936'), frame: rgb('#8a9199'), text: '#cccac2' };

export function SpaceCanvas({ program, t, view, dark, onViewChange, onErrors, snapshotRef, onSize, onDrawMs }: Props) {
  const glRef = useRef<HTMLCanvasElement>(null);
  const labelRef = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<SpaceRenderer | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const onSizeRef = useRef(onSize);
  onSizeRef.current = onSize;
  const onDrawMsRef = useRef(onDrawMs);
  onDrawMsRef.current = onDrawMs;
  const [failure, setFailure] = useState<string | null>(null);
  const theme = dark ? DARK : LIGHT;
  const override = evalCameraOverride(program, t);
  const overrideRef = useRef(override);
  overrideRef.current = override;
  const effRange = override?.range ?? view.range;

  useEffect(() => {
    try {
      renderer.current = new SpaceRenderer(glRef.current!);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    }
    const ro = new ResizeObserver(([entry]) => {
      const r = entry.contentRect;
      const next = { w: Math.round(r.width), h: Math.round(r.height) };
      setSize(next);
      onSizeRef.current?.(next);
    });
    ro.observe(glRef.current!.parentElement!);
    return () => {
      ro.disconnect();
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, []);

  // キャンバスの画素数を表示の大きさ × 画面の倍率にそろえる
  useEffect(() => {
    const dpr = window.devicePixelRatio || 1;
    for (const c of [glRef.current!, labelRef.current!]) {
      c.width = Math.max(1, Math.round(size.w * dpr));
      c.height = Math.max(1, Math.round(size.h * dpr));
    }
  }, [size]);

  // 書き出し用の 1 枚（PNG / 透過 PNG / 連番 PNG / MP4 / GIF 対応）
  useEffect(() => {
    if (!snapshotRef) return;
    snapshotRef.current = async ({ w, h, opts }) => {
      const snapT = opts.t;
      const off = document.createElement('canvas');
      off.width = Math.max(1, Math.round(w));
      off.height = Math.max(1, Math.round(h));
      const snapRenderer = new SpaceRenderer(off);
      try {
        const snapOv = evalCameraOverride(program, snapT);
        const snapRange = snapOv?.range ?? view.range;
        const { scene } = buildScene(program, { range: snapRange, t: snapT, clip: view.clip });
        snapRenderer.setScene(scene);
        const snapTheme = opts.dark ? DARK : LIGHT;
        snapRenderer.draw(view, snapTheme, !!opts.transparent, snapOv, snapT);
        const out = document.createElement('canvas');
        out.width = off.width;
        out.height = off.height;
        const ctx = out.getContext('2d')!;
        ctx.drawImage(off, 0, 0);
        return ctx.getImageData(0, 0, out.width, out.height);
      } finally {
        snapRenderer.dispose();
      }
    };
    return () => {
      snapshotRef.current = null;
    };
  }, [snapshotRef, program, view]);

  const prevErrorsEmpty = useRef(true);
  // 式・t・表示範囲・クリップ設定が変わったら図形を作り直す
  useEffect(() => {
    const r = renderer.current;
    if (!r) return;
    const { scene, errors } = buildScene(program, { range: effRange, t, clip: view.clip });
    r.setScene(scene);
    if (errors.size > 0 || !prevErrorsEmpty.current) {
      prevErrorsEmpty.current = errors.size === 0;
      onErrors(errors);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [program, t, effRange, view.clip]);

  // override は毎レンダー新しいオブジェクトになり得るので、中身が変わったときだけ再描画する
  const ovKey = override
    ? `${override.eye?.join(',') ?? ''}|${override.target?.join(',') ?? ''}|${override.fov ?? ''}|${override.range ?? ''}|${override.lightDir?.join(',') ?? ''}|${override.bgColor?.join(',') ?? ''}`
    : '';
  const lastDrawMsAt = useRef(0);
  useEffect(() => {
    const r = renderer.current;
    if (!r) return;
    const t0 = performance.now();
    r.draw(view, theme, false, override, t);
    drawLabels(labelRef.current!, view, theme.text, override);
    const now = performance.now();
    if (now - lastDrawMsAt.current >= 500) {
      lastDrawMsAt.current = now;
      onDrawMsRef.current?.(now - t0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [program, view, theme, ovKey, t, size]);

  // ドラッグで回転、Shift+ドラッグ または 右ドラッグでパン
  const drag = useRef<{ x: number; y: number; pan: boolean } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 2 };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const dx = e.clientX - drag.current.x;
    const dy = e.clientY - drag.current.y;
    const pan = drag.current.pan;
    drag.current = { x: e.clientX, y: e.clientY, pan };
    if (pan) {
      onViewChange((v) => {
        const { right, up } = cameraBasis(v, override);
        const k = (effRange * 3.2) / Math.max(200, Math.min(size.w, size.h));
        const cur = v.target ?? [0, 0, 0];
        const next: Vec3 = [
          cur[0] + (-dx * right[0] + dy * up[0]) * k,
          cur[1] + (-dx * right[1] + dy * up[1]) * k,
          cur[2] + (-dx * right[2] + dy * up[2]) * k,
        ];
        return { ...v, target: next };
      });
    } else if (override?.eye && !override?.target) {
      // カメラ位置だけ export で固定されているときは、その位置から見回す（視線方向を回転させる）
      const eye = override.eye;
      onViewChange((v) => {
        const cur = v.target ?? [0, 0, 0];
        const rx = cur[0] - eye[0];
        const ry = cur[1] - eye[1];
        const rz = cur[2] - eye[2];
        const dist = Math.hypot(rx, ry, rz) || effRange;
        const yaw = Math.atan2(ry, rx) + dx * 0.006;
        const pitch = clampPitch(Math.asin(Math.max(-1, Math.min(1, rz / dist))) + dy * 0.006);
        const c = Math.cos(pitch);
        return {
          ...v,
          target: [eye[0] + dist * c * Math.cos(yaw), eye[1] + dist * c * Math.sin(yaw), eye[2] + dist * Math.sin(pitch)],
        };
      });
    } else {
      onViewChange((v) => ({ ...v, yaw: v.yaw - dx * 0.008, pitch: clampPitch(v.pitch + dy * 0.008) }));
    }
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  // ホイールで拡大・縮小（カメラ位置が固定で画角が自由なときは画角ズーム、それ以外は表示範囲を変える）
  useEffect(() => {
    const el = labelRef.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const k = Math.exp(e.deltaY * 0.0015);
      const ov = overrideRef.current;
      if (ov?.eye && ov.fov === undefined) {
        onViewChange((v) => ({ ...v, fov: Math.min(2.5, Math.max(0.08, (v.fov ?? DEFAULT_FOV) * k)) }));
      } else {
        onViewChange((v) => ({ ...v, range: Math.min(1e6, Math.max(1e-4, v.range * k)) }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onViewChange]);

  return (
    <div className="space-canvas">
      <canvas ref={glRef} />
      <canvas
        ref={labelRef}
        className="space-labels"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={(e) => e.preventDefault()}
      />
      {failure && <div className="space-failure">{failure}</div>}
    </div>
  );
}

// 軸の名前（x, y, z）と目盛りの数を、軸の位置に書く
function drawLabels(canvas: HTMLCanvasElement, view: View3D, color: string, override?: CameraOverride) {
  const ctx = canvas.getContext('2d')!;
  const dpr = canvas.width / Math.max(1, canvas.clientWidth);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (view.showAxes === false) return;
  const effRange = override?.range ?? view.range;
  const m = viewProjection(view, w / Math.max(1, h), override);
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const put = (p: Vec3, text: string) => {
    const s = project(m, p, w, h);
    if (s) ctx.fillText(text, s[0], s[1]);
  };
  ctx.font = 'italic 15px "Times New Roman", serif';
  put([1.12, 0, 0], 'x');
  put([0, 1.12, 0], 'y');
  put([0, 0, 1.12], 'z');
  // 目盛りの数（0 は省く）
  const step = tickStep(effRange);
  const n = Math.floor(effRange / step + 1e-9);
  ctx.font = '11px system-ui, sans-serif';
  ctx.globalAlpha = 0.75;
  for (let k = -n; k <= n; k++) {
    if (k === 0) continue;
    const v = k * step;
    const s = v / effRange;
    const text = String(parseFloat(v.toPrecision(6)));
    put([s, -0.06, 0], text);
    put([-0.06, s, 0], text);
    put([0.06, 0.06, s], text);
  }
  ctx.globalAlpha = 1;
}

function rgb(hex: string): RGB {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
