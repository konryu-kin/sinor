import { useEffect, useRef, useState } from 'react';
import type { Plot } from '../engine/program';
import { render, type RenderStats, type View } from '../engine/renderer';

interface Props {
  view: View;
  onViewChange: (update: (v: View) => View) => void;
  plots: Plot[];
  step: number;
  dark: boolean;
  onStats: (s: RenderStats, size: { w: number; h: number }) => void;
}

export function GraphCanvas({ view, onViewChange, plots, step, dark, onStats }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const onStatsRef = useRef(onStats);
  onStatsRef.current = onStats;

  useEffect(() => {
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize({ w: Math.floor(width), h: Math.floor(height) });
    });
    ro.observe(wrap.current!);
    return () => ro.disconnect();
  }, []);

  // 描画。連続して状態が変わってもフレームごとに1回だけ描く
  useEffect(() => {
    const c = canvas.current;
    if (!c || size.w === 0) return;
    const id = requestAnimationFrame(() => {
      const dpr = window.devicePixelRatio || 1;
      c.width = size.w * dpr;
      c.height = size.h * dpr;
      const ctx = c.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      onStatsRef.current(render(ctx, size.w, size.h, view, plots, { step, dark }), size);
    });
    return () => cancelAnimationFrame(id);
  }, [size, view, plots, step, dark]);

  // ホイールでズーム（カーソル位置を中心に）。preventDefault するため passive: false で登録する
  useEffect(() => {
    const el = canvas.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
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
  }, [onViewChange]);

  // ドラッグで移動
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
    onViewChange((v) => ({ ...v, cx: v.cx - dx / v.scale, cy: v.cy + dy / v.scale }));
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  return (
    <div className="graph" ref={wrap}>
      <canvas
        ref={canvas}
        style={{ width: size.w, height: size.h }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />
    </div>
  );
}
