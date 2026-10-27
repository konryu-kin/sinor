// photon3D のグラフ。ドラッグで回し、ホイールで拡大・縮小する。
// WebGL のキャンバスの上に、軸の名前と目盛りの数を書く 2D のキャンバスを重ねる。

import { useEffect, useRef, useState } from 'react';
import type { Program } from '../engine/program';
import { clampPitch, project, tickStep, type Vec3, viewProjection, type View3D } from './geometry';
import { type RGB, SpaceRenderer, type Theme } from './renderer3d';
import { buildScene } from './scene';

interface Props {
  program: Program;
  t: number;
  view: View3D;
  dark: boolean;
  onViewChange: (update: (v: View3D) => View3D) => void;
  // 描いている途中のエラー（行ごと）
  onErrors: (errors: Map<string, string>) => void;
}

const LIGHT: Theme & { text: string } = { background: rgb('#fcfcfc'), frame: rgb('#6b6e73'), text: '#5c6166' };
const DARK: Theme & { text: string } = { background: rgb('#242936'), frame: rgb('#8a9199'), text: '#cccac2' };

export function SpaceCanvas({ program, t, view, dark, onViewChange, onErrors }: Props) {
  const glRef = useRef<HTMLCanvasElement>(null);
  const labelRef = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<SpaceRenderer | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [failure, setFailure] = useState<string | null>(null);
  const theme = dark ? DARK : LIGHT;

  useEffect(() => {
    try {
      renderer.current = new SpaceRenderer(glRef.current!);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    }
    const ro = new ResizeObserver(([entry]) => {
      const r = entry.contentRect;
      setSize({ w: Math.round(r.width), h: Math.round(r.height) });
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

  // 式・t・表示範囲が変わったら図形を作り直す
  useEffect(() => {
    const r = renderer.current;
    if (!r) return;
    const { scene, errors } = buildScene(program, { range: view.range, t });
    r.setScene(scene);
    onErrors(errors);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [program, t, view.range]);

  // 毎回描き直す（回すときは行列が変わるだけなので軽い）
  useEffect(() => {
    renderer.current?.draw(view, theme);
    drawLabels(labelRef.current!, view, theme.text);
  });

  // ドラッグで回す
  const drag = useRef<{ x: number; y: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const dx = e.clientX - drag.current.x;
    const dy = e.clientY - drag.current.y;
    drag.current = { x: e.clientX, y: e.clientY };
    onViewChange((v) => ({ ...v, yaw: v.yaw - dx * 0.008, pitch: clampPitch(v.pitch + dy * 0.008) }));
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  // ホイールで拡大・縮小（表示範囲を変える）。ページがスクロールしないように passive にしない
  useEffect(() => {
    const el = labelRef.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const k = Math.exp(e.deltaY * 0.0015);
      onViewChange((v) => ({ ...v, range: Math.min(1e6, Math.max(1e-4, v.range * k)) }));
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
      />
      {failure && <div className="space-failure">{failure}</div>}
    </div>
  );
}

// 軸の名前（x, y, z）と目盛りの数を、軸の位置に書く
function drawLabels(canvas: HTMLCanvasElement, view: View3D, color: string) {
  const ctx = canvas.getContext('2d')!;
  const dpr = canvas.width / Math.max(1, canvas.clientWidth);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const m = viewProjection(view, w / Math.max(1, h));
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
  const step = tickStep(view.range);
  const n = Math.floor(view.range / step + 1e-9);
  ctx.font = '11px system-ui, sans-serif';
  ctx.globalAlpha = 0.75;
  for (let k = -n; k <= n; k++) {
    if (k === 0) continue;
    const v = k * step;
    const s = v / view.range;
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
