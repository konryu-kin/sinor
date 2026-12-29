// photon3D のグラフ。ドラッグで回し、Shift+ドラッグ（または右ドラッグ）でパン、ホイールで拡大・縮小する。
// WebGL のキャンバスの上に、軸の名前と目盛りの数を書く 2D のキャンバスを重ねる。

import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Program } from '../engine/program';
import type { SamplerBuffer } from '../engine/samplers';
import type { SnapshotFn } from '../renderProtocol';
import {
  cameraBasis,
  clampPitch,
  DEFAULT_FOV,
  eyeOf,
  MAX_FOV,
  MIN_FOV,
  project,
  targetOf,
  tickStep,
  type CameraOverride,
  type Vec3,
  viewProjection,
  type View3D,
} from './geometry';
import { type RGB, type Scene, SpaceRenderer, type Theme } from './renderer3d';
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
  const [computing, setComputing] = useState(false);
  const theme = dark ? DARK : LIGHT;
  const override = evalCameraOverride(program, t);
  const overrideRef = useRef(override);
  overrideRef.current = override;
  const viewRef = useRef(view);
  viewRef.current = view;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const tRef = useRef(t);
  tRef.current = t;
  const programRef = useRef(program);
  programRef.current = program;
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
        snapRenderer.draw(view, snapTheme, !!opts.transparent, snapOv, snapT, collectTextures(program));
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
  const compilingRef = useRef(false);
  const mountedBuildRef = useRef(false);
  const prevTRef = useRef(t);
  // 陽関数曲面 z=f(x,y) 等がある場合のみ表示範囲（ズーム）変化で図形を作り直す。
  // 媒介変数曲線・曲面・点・点群は GPU の uScale で拡大縮小するため再計算しない
  const hasDomainSurface = program.plots.some((p) => p.kind === 'surface');
  const buildRange = hasDomainSurface ? effRange : 0;

  const applyBuildErrors = (errors: Map<string, string>) => {
    if (errors.size > 0 || !prevErrorsEmpty.current) {
      prevErrorsEmpty.current = errors.size === 0;
      onErrors(errors);
    }
  };

  // program / clip / buildRange 変化時のシーン構築とシェーダーコンパイル。
  // t の変化ではキャンセルしない（再生中に陰関数シェーダーが毎回キャンセルされて固まるのを防ぐ）
  useEffect(() => {
    const r = renderer.current;
    if (!r) return;
    mountedBuildRef.current = true;
    prevTRef.current = tRef.current;
    const commitScene = (scene: Scene, errors: Map<string, string>, builtT: number) => {
      let finalScene = scene;
      let finalErrors = errors;
      if (builtT !== tRef.current && program.animated) {
        const latest = buildScene(program, { range: effRange, t: tRef.current, clip: view.clip });
        finalScene = latest.scene;
        finalErrors = latest.errors;
      }
      r.setScene(finalScene);
      r.draw(viewRef.current, themeRef.current, false, overrideRef.current, tRef.current, collectTextures(programRef.current));
      if (labelRef.current) drawLabels(labelRef.current, viewRef.current, themeRef.current.text, overrideRef.current);
      applyBuildErrors(finalErrors);
      compilingRef.current = false;
      setComputing(false);
    };
    // 未コンパイルのシェーダーがあるときは buildScene より前に「計算中…」を確定描画し、
    // シェーダーを 1 つずつ区切ってコンパイルする
    if (r.hasPendingProgramShaders(program)) {
      let cancelled = false;
      let timer: number | undefined;
      let raf2: number | undefined;
      compilingRef.current = true;
      setComputing(true);
      // 2 回の rAF を挟んでブラウザが「計算中…」を実際に画面へ描いてから重いコンパイルを始める
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          if (cancelled || renderer.current !== r) return;
          const builtT = tRef.current;
          const { scene, errors } = buildScene(program, { range: effRange, t: builtT, clip: view.clip });
          const step = () => {
            if (cancelled || renderer.current !== r) return;
            if (r.compileNextPendingShader(scene)) {
              timer = window.setTimeout(step, 0);
            } else {
              // 最後の描画（ドライバの遅延コンパイル含む）も少し譲って「計算中…」を維持する
              timer = window.setTimeout(() => {
                if (cancelled || renderer.current !== r) return;
                commitScene(scene, errors, builtT);
              }, 0);
            }
          };
          timer = window.setTimeout(step, 0);
        });
      });
      return () => {
        cancelled = true;
        compilingRef.current = false;
        window.cancelAnimationFrame(raf1);
        if (raf2 !== undefined) window.cancelAnimationFrame(raf2);
        if (timer !== undefined) window.clearTimeout(timer);
      };
    }
    compilingRef.current = false;
    const { scene, errors } = buildScene(program, { range: effRange, t: tRef.current, clip: view.clip });
    r.setScene(scene);
    applyBuildErrors(errors);
    setComputing(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [program, view.clip, buildRange]);

  // 再生・シークで t だけが変わったときの図形更新（シェーダーコンパイル中は割り込まない）
  useEffect(() => {
    if (!mountedBuildRef.current || prevTRef.current === t) return;
    prevTRef.current = t;
    const r = renderer.current;
    if (!r || compilingRef.current) return;
    const { scene, errors } = buildScene(program, { range: effRange, t, clip: view.clip });
    r.setScene(scene);
    applyBuildErrors(errors);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t]);

  // override は毎レンダー新しいオブジェクトになり得るので、中身が変わったときだけ再描画する
  const ovKey = override
    ? `${override.eye?.join(',') ?? ''}|${override.target?.join(',') ?? ''}|${override.fov ?? ''}|${override.range ?? ''}|${override.lightDir?.join(',') ?? ''}|${override.bgColor?.join(',') ?? ''}`
    : '';
  const lastDrawMsAt = useRef(0);
  useEffect(() => {
    const r = renderer.current;
    if (!r) return;
    const t0 = performance.now();
    r.draw(view, theme, false, override, t, collectTextures(program));
    drawLabels(labelRef.current!, view, theme.text, override);
    const now = performance.now();
    if (now - lastDrawMsAt.current >= 500) {
      lastDrawMsAt.current = now;
      onDrawMsRef.current?.(now - t0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [program, view, theme, ovKey, t, size]);

  const orbitBy = (dx: number, dy: number, speed = 0.008) => {
    const ov = overrideRef.current;
    if (ov?.eye && !ov?.target) {
      // カメラ位置だけ export で固定されているときは、その位置から見回す（視線方向を回転させる）
      const eye = ov.eye;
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
      onViewChange((v) => ({ ...v, yaw: v.yaw - dx * speed, pitch: clampPitch(v.pitch + dy * speed) }));
    }
  };

  // ドラッグで回転、Shift+ドラッグ / 右ドラッグでパン、2本指ピンチで拡大縮小＆パン
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinch = useRef<{ dist: number; mx: number; my: number } | null>(null);
  const drag = useRef<{ x: number; y: number; pan: boolean } | null>(null);

  const panBy = (dx: number, dy: number) => {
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
  };

  const onPointerDown = (e: React.PointerEvent) => {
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
      drag.current = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 2 };
      pinch.current = null;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.current.size >= 2 && pinch.current) {
      const [a, b] = Array.from(pointers.current.values());
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const prev = pinch.current;
      pinch.current = { dist, mx, my };
      const dx = mx - prev.mx;
      const dy = my - prev.my;
      if (dx !== 0 || dy !== 0) panBy(dx, dy);
      if (prev.dist > 0 && dist > 0) {
        const k = prev.dist / dist;
        const ov = overrideRef.current;
        if (ov?.eye && ov?.fov === undefined) {
          onViewChange((v) =>
            v.ortho
              ? { ...v, range: Math.min(1e6, Math.max(1e-4, v.range * k)) }
              : { ...v, fov: Math.min(MAX_FOV, Math.max(MIN_FOV, (v.fov ?? DEFAULT_FOV) * k)) },
          );
        } else {
          onViewChange((v) => ({ ...v, range: Math.min(1e6, Math.max(1e-4, v.range * k)) }));
        }
      }
      return;
    }

    if (!drag.current) return;
    const dx = e.clientX - drag.current.x;
    const dy = e.clientY - drag.current.y;
    const pan = drag.current.pan;
    drag.current = { x: e.clientX, y: e.clientY, pan };
    if (pan) panBy(dx, dy);
    else orbitBy(dx, dy);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 1) {
      const [rem] = Array.from(pointers.current.values());
      drag.current = { x: rem.x, y: rem.y, pan: false };
      pinch.current = null;
    } else if (pointers.current.size === 0) {
      drag.current = null;
      pinch.current = null;
    }
  };

  // ホイールで拡大・縮小（Alt+ホイール、またはカメラ位置が固定で画角が自由なときは透視投影で画角を変える）
  useEffect(() => {
    const el = labelRef.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const k = Math.exp(e.deltaY * 0.0015);
      const ov = overrideRef.current;
      if ((e.altKey || ov?.eye) && ov?.fov === undefined) {
        onViewChange((v) =>
          v.ortho
            ? { ...v, range: Math.min(1e6, Math.max(1e-4, v.range * k)) }
            : { ...v, fov: Math.min(MAX_FOV, Math.max(MIN_FOV, (v.fov ?? DEFAULT_FOV) * k)) },
        );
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
      <ViewGizmo
        view={view}
        override={override}
        onOrbit={(dx, dy) => orbitBy(dx, dy, 0.012)}
        onSnap={(yaw, pitch) => onViewChange((v) => ({ ...v, yaw, pitch }))}
      />
      {computing && <div className="graph-busy">計算中…</div>}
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

interface GizmoAxis {
  id: string;
  label: string;
  dir: Vec3;
  color: string;
  positive: boolean;
  yaw: number;
  pitch: number;
  oppYaw: number;
  oppPitch: number;
}

const GIZMO_AXES: GizmoAxis[] = [
  { id: '+x', label: 'X', dir: [1, 0, 0], color: '#e65050', positive: true, yaw: 0, pitch: 0, oppYaw: Math.PI, oppPitch: 0 },
  { id: '-x', label: '-X', dir: [-1, 0, 0], color: '#e65050', positive: false, yaw: Math.PI, pitch: 0, oppYaw: 0, oppPitch: 0 },
  { id: '+y', label: 'Y', dir: [0, 1, 0], color: '#2e9e7c', positive: true, yaw: Math.PI / 2, pitch: 0, oppYaw: -Math.PI / 2, oppPitch: 0 },
  { id: '-y', label: '-Y', dir: [0, -1, 0], color: '#2e9e7c', positive: false, yaw: -Math.PI / 2, pitch: 0, oppYaw: Math.PI / 2, oppPitch: 0 },
  { id: '+z', label: 'Z', dir: [0, 0, 1], color: '#399ee6', positive: true, yaw: -Math.PI / 2, pitch: Math.PI / 2, oppYaw: -Math.PI / 2, oppPitch: -Math.PI / 2 },
  { id: '-z', label: '-Z', dir: [0, 0, -1], color: '#399ee6', positive: false, yaw: -Math.PI / 2, pitch: -Math.PI / 2, oppYaw: -Math.PI / 2, oppPitch: Math.PI / 2 },
];

function angleDiff(a: number, b: number): number {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

// Blender 風の 3D 軸ギズモ（ドラッグで回転、各軸の丸をクリックでその向きへスナップ）
function ViewGizmo({
  view,
  override,
  onOrbit,
  onSnap,
}: {
  view: View3D;
  override?: CameraOverride;
  onOrbit: (dx: number, dy: number) => void;
  onSnap: (yaw: number, pitch: number) => void;
}) {
  const dragRef = useRef<{ x: number; y: number; startX: number; startY: number; axis: GizmoAxis | null; moved: boolean } | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);

  const eye = eyeOf(view, override);
  const tgt = targetOf(view, override);
  const dx0 = eye[0] - tgt[0];
  const dy0 = eye[1] - tgt[1];
  const dz0 = eye[2] - tgt[2];
  const len = Math.hypot(dx0, dy0, dz0) || 1;
  const toward: Vec3 = [dx0 / len, dy0 / len, dz0 / len];
  const { right, up } = cameraBasis(view, override);

  const C = 44;
  const R = 29;
  const projected = GIZMO_AXES.map((axis) => {
    const sx = C + (axis.dir[0] * right[0] + axis.dir[1] * right[1] + axis.dir[2] * right[2]) * R;
    const sy = C - (axis.dir[0] * up[0] + axis.dir[1] * up[1] + axis.dir[2] * up[2]) * R;
    const depth = axis.dir[0] * toward[0] + axis.dir[1] * toward[1] + axis.dir[2] * toward[2];
    return { axis, sx, sy, depth };
  }).sort((a, b) => a.depth - b.depth);

  const snapToAxis = (axis: GizmoAxis) => {
    const isPole = Math.abs(axis.pitch) > Math.PI / 2 - 0.01;
    const alreadyHere = isPole
      ? Math.abs(view.pitch - axis.pitch) < 0.04
      : Math.abs(view.pitch - axis.pitch) < 0.04 && angleDiff(view.yaw, axis.yaw) < 0.04;
    if (alreadyHere) {
      onSnap(axis.oppYaw, axis.oppPitch);
    } else {
      onSnap(axis.yaw, axis.pitch);
    }
  };

  const onPointerDown = (e: React.PointerEvent, axis: GizmoAxis | null) => {
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, axis, moved: false };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    e.stopPropagation();
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    const total = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
    if (total > 3) d.moved = true;
    d.x = e.clientX;
    d.y = e.clientY;
    if (d.moved) onOrbit(dx, dy);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    e.stopPropagation();
    if (!d.moved && d.axis) snapToAxis(d.axis);
  };

  return (
    <div
      className="view-gizmo"
      title="ドラッグで回転 / 各軸をクリックで視点切替（再クリックで反対側）"
      onPointerDown={(e) => onPointerDown(e, null)}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onContextMenu={(e) => e.preventDefault()}
    >
      <svg width="88" height="88" viewBox="0 0 88 88" aria-label="3D 視点ギズモ">
        <circle className="view-gizmo-bg" cx={C} cy={C} r="40" />
        {/* 棒を先にすべて描き、丸と文字が必ず上に来るようにする */}
        {projected.map(({ axis, sx, sy, depth }) => {
          if (!axis.positive) return null;
          const alpha = depth < -0.15 ? 0.62 : 1;
          return (
            <line
              key={`line-${axis.id}`}
              x1={C}
              y1={C}
              x2={sx}
              y2={sy}
              stroke={axis.color}
              strokeWidth="2.2"
              strokeLinecap="round"
              style={{ opacity: alpha }}
              pointerEvents="none"
            />
          );
        })}
        {projected.map(({ axis, sx, sy, depth }) => {
          const isHover = hoverId === axis.id;
          const alpha = axis.positive ? (depth < -0.15 ? 0.62 : 1) : isHover ? 0.95 : depth < -0.15 ? 0.35 : 0.65;
          const r = axis.positive ? 9 : 6.5;
          return (
            <g
              key={axis.id}
              className="view-gizmo-axis"
              style={{ opacity: alpha }}
              onPointerEnter={() => setHoverId(axis.id)}
              onPointerLeave={() => setHoverId((cur) => (cur === axis.id ? null : cur))}
              onPointerDown={(e) => onPointerDown(e, axis)}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              <circle
                cx={sx}
                cy={sy}
                r={r}
                fill={axis.positive ? axis.color : isHover ? axis.color : 'transparent'}
                stroke={axis.color}
                strokeWidth={axis.positive ? (isHover ? 1.8 : 0) : 1.5}
              />
              {(axis.positive || isHover) && (
                <text
                  x={sx}
                  y={sy + 0.5}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="#ffffff"
                  fontSize={axis.positive ? '10.5' : '8.5'}
                  fontWeight="700"
                  fontFamily="system-ui, sans-serif"
                  pointerEvents="none"
                >
                  {axis.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function collectTextures(program: Program): Map<string, SamplerBuffer> | undefined {
  if (program.externalSamplers.size === 0) return undefined;
  const map = new Map<string, SamplerBuffer>();
  for (const [id, s] of program.externalSamplers) {
    const buf = s.getBuffer();
    if (buf) map.set(id, buf);
  }
  return map.size > 0 ? map : undefined;
}

function rgb(hex: string): RGB {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
