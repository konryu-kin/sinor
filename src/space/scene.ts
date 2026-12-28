// 式のプログラム（3次元として組み立てたもの）から、描く図形（Scene）とカメラ上書き（CameraOverride）を作る。

import { clock } from '../engine/compiler';
import { evalPlotStyle, type Program } from '../engine/program';
import { curvePolylines, parametricSurfaceMesh, pointOf, surfaceMesh, type CameraOverride, type Vec3 } from './geometry';
import type { Scene } from './renderer3d';

export interface SceneOptions {
  range: number;
  t: number;
  // 定義域クリップ OFF のときは陽関数曲面を少し広めにサンプルする
  clip?: boolean;
  // 曲面の格子の分割数
  resolution?: number;
  // 空間曲線の分割数
  curveSteps?: number;
}

// export 欄に紐付けられたカメラ変数を時刻 t で評価する
export function evalCameraOverride(program: Program, t: number): CameraOverride | undefined {
  if (program.exportFns.size === 0) return undefined;
  const saved = clock.t;
  clock.t = t;
  const out: CameraOverride = {};
  let any = false;
  try {
    const camPos = program.exportFns.get('camPos');
    if (camPos && camPos.length === 3) {
      const p: Vec3 = [camPos[0](NaN, NaN, []), camPos[1](NaN, NaN, []), camPos[2](NaN, NaN, [])];
      if (p.every(Number.isFinite)) {
        out.eye = p;
        any = true;
      }
    }
    const camTarget = program.exportFns.get('camTarget');
    if (camTarget && camTarget.length === 3) {
      const p: Vec3 = [camTarget[0](NaN, NaN, []), camTarget[1](NaN, NaN, []), camTarget[2](NaN, NaN, [])];
      if (p.every(Number.isFinite)) {
        out.target = p;
        any = true;
      }
    }
    const camFov = program.exportFns.get('camFov');
    if (camFov && camFov.length === 1) {
      const v = camFov[0](NaN, NaN, []);
      if (Number.isFinite(v) && v > 0.05 && v < Math.PI - 0.05) {
        out.fov = v;
        any = true;
      }
    }
    const viewRange = program.exportFns.get('viewRange');
    if (viewRange && viewRange.length === 1) {
      const v = viewRange[0](NaN, NaN, []);
      if (Number.isFinite(v) && v > 1e-4 && v < 1e6) {
        out.range = v;
        any = true;
      }
    }
    const lightDir = program.exportFns.get('lightDir');
    if (lightDir && lightDir.length === 3) {
      const p: Vec3 = [lightDir[0](NaN, NaN, []), lightDir[1](NaN, NaN, []), lightDir[2](NaN, NaN, [])];
      if (p.every(Number.isFinite) && Math.hypot(p[0], p[1], p[2]) > 1e-6) {
        out.lightDir = p;
        any = true;
      }
    }
    const bgColor = program.exportFns.get('bgColor');
    if (bgColor && bgColor.length === 3) {
      const c: [number, number, number] = [
        Math.min(1, Math.max(0, bgColor[0](NaN, NaN, []))),
        Math.min(1, Math.max(0, bgColor[1](NaN, NaN, []))),
        Math.min(1, Math.max(0, bgColor[2](NaN, NaN, []))),
      ];
      if (c.every(Number.isFinite)) {
        out.bgColor = c;
        any = true;
      }
    }
  } catch {
    // 評価エラー時は手動カメラへフォールバック
  } finally {
    clock.t = saved;
  }
  return any ? out : undefined;
}

// 描いている途中のエラー（深すぎる再帰など）は行ごとに返す
export function buildScene(program: Program, o: SceneOptions): { scene: Scene; errors: Map<string, string> } {
  clock.t = o.t;
  const scene: Scene = {
    surfaces: [],
    implicits: [],
    volumes: [],
    lines: [],
    points: [],
    pointClouds: [],
  };
  const errors = new Map<string, string>();
  const span = o.clip === false ? 2.5 : 1;
  for (const plot of program.plots) {
    const { material } = plot.style;
    const baseSt = evalPlotStyle(plot, NaN, NaN, [NaN]);
    try {
      switch (plot.kind) {
        case 'surface':
          scene.surfaces.push({
            mesh: surfaceMesh(plot.fn, o.range, o.resolution ?? 120, plot.axis ?? 'z', span),
            color: baseSt.rgb,
            opacity: baseSt.opacity,
            material,
            ...(plot.meshShader ? { shader: plot.meshShader } : {}),
          });
          break;
        case 'parametric-surface':
          scene.surfaces.push({
            mesh: parametricSurfaceMesh(plot.fns, plot.ranges, o.range, 96, 96),
            color: baseSt.rgb,
            opacity: baseSt.opacity,
            material,
            ...(plot.meshShader ? { shader: plot.meshShader } : {}),
          });
          break;
        case 'implicit3d':
          (scene.implicits ??= []).push({
            shader: plot.shader,
            color: baseSt.rgb,
            opacity: baseSt.opacity,
            material,
          });
          break;
        case 'volume3d':
          (scene.volumes ??= []).push({ shader: plot.shader, color: baseSt.rgb, opacity: baseSt.opacity });
          break;
        case 'parametric': {
          if (plot.style.lineHidden) break;
          const tMin = plot.tMinFn ? plot.tMinFn(NaN, NaN, []) : plot.tMin;
          const tMax = plot.tMaxFn ? plot.tMaxFn(NaN, NaN, []) : plot.tMax;
          if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMin >= tMax) break;
          const st = plot.styleFns ? evalPlotStyle(plot, NaN, NaN, [tMin]) : baseSt;
          for (const points of curvePolylines(plot.fns, tMin, tMax, o.range, o.curveSteps ?? 1500)) {
            scene.lines.push({ points, color: st.rgb, width: st.width, opacity: st.opacity });
          }
          break;
        }
        case 'point': {
          const coords = plot.fns.map((f) => f(NaN, NaN, []));
          const p = pointOf(coords, o.range);
          if (p) {
            const st = plot.styleFns ? evalPlotStyle(plot, coords[0] ?? 0, coords[1] ?? 0, [coords[2] ?? 0]) : baseSt;
            scene.points.push({ p, color: st.rgb, size: st.pointSize, opacity: st.opacity });
          }
          break;
        }
        case 'point-cloud': {
          const positions = new Float32Array(plot.count * 3);
          const hasDynColor = !!(plot.styleFns?.color || plot.styleFns?.opacity);
          const hasDynSize = !!plot.styleFns?.pointSize;
          const colors = hasDynColor ? new Float32Array(plot.count * 4) : undefined;
          const sizes = hasDynSize ? new Float32Array(plot.count) : undefined;
          const arg = new Array<number>(plot.forStride + 1);
          let outCount = 0;
          const invR = 1 / o.range;
          const [fx, fy, fz] = plot.fns;
          for (let i = 0; i < plot.count; i++) {
            const base = i * plot.forStride;
            for (let s = 0; s < plot.forStride; s++) arg[s] = plot.forValues[base + s];
            const wx = fx(NaN, NaN, arg);
            const wy = fy(NaN, NaN, arg);
            const wz = fz ? fz(NaN, NaN, arg) : 0;
            const px = wx * invR;
            const py = wy * invR;
            const pz = wz * invR;
            if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
              positions[outCount * 3] = px;
              positions[outCount * 3 + 1] = py;
              positions[outCount * 3 + 2] = pz;
              if (colors || sizes) {
                arg[plot.forStride] = wz;
                const st = evalPlotStyle(plot, wx, wy, arg);
                if (colors) {
                  colors[outCount * 4] = st.rgb[0];
                  colors[outCount * 4 + 1] = st.rgb[1];
                  colors[outCount * 4 + 2] = st.rgb[2];
                  colors[outCount * 4 + 3] = st.opacity;
                }
                if (sizes) sizes[outCount] = st.pointSize;
              }
              outCount++;
            }
          }
          if (outCount > 0) {
            (scene.pointClouds ??= []).push({
              positions: positions.subarray(0, outCount * 3),
              count: outCount,
              color: baseSt.rgb,
              size: baseSt.pointSize,
              opacity: baseSt.opacity,
              ...(colors ? { colors: colors.subarray(0, outCount * 4) } : {}),
              ...(sizes ? { sizes: sizes.subarray(0, outCount) } : {}),
            });
          }
          break;
        }
        default:
          break;
      }
    } catch (e) {
      errors.set(plot.rowId, e instanceof RangeError ? '再帰が深すぎます' : e instanceof Error ? e.message : String(e));
    }
  }
  return { scene, errors };
}
