// 式のプログラム（3次元として組み立てたもの）から、描く図形（Scene）とカメラ上書き（CameraOverride）を作る。

import { clock } from '../engine/compiler';
import { hexToRgb, type Program } from '../engine/program';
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
  const scene: Scene = { surfaces: [], implicits: [], lines: [], points: [], pointClouds: [] };
  const errors = new Map<string, string>();
  const span = o.clip === false ? 2.5 : 1;
  for (const plot of program.plots) {
    const color = hexToRgb(plot.color);
    const { opacity, width, pointSize } = plot.style;
    try {
      switch (plot.kind) {
        case 'surface':
          scene.surfaces.push({
            mesh: surfaceMesh(plot.fn, o.range, o.resolution ?? 120, plot.axis ?? 'z', span),
            color,
            opacity,
          });
          break;
        case 'parametric-surface':
          scene.surfaces.push({
            mesh: parametricSurfaceMesh(plot.fns, plot.ranges, o.range, 96, 96),
            color,
            opacity,
          });
          break;
        case 'implicit3d':
          (scene.implicits ??= []).push({ shader: plot.shader, color, opacity });
          break;
        case 'parametric': {
          const tMin = plot.tMinFn ? plot.tMinFn(NaN, NaN, []) : plot.tMin;
          const tMax = plot.tMaxFn ? plot.tMaxFn(NaN, NaN, []) : plot.tMax;
          if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMin >= tMax) break;
          for (const points of curvePolylines(plot.fns, tMin, tMax, o.range, o.curveSteps ?? 1500)) {
            scene.lines.push({ points, color, width, opacity });
          }
          break;
        }
        case 'point': {
          const p = pointOf(
            plot.fns.map((f) => f(NaN, NaN, [])),
            o.range,
          );
          if (p) scene.points.push({ p, color, size: pointSize, opacity });
          break;
        }
        case 'point-cloud': {
          const positions = new Float32Array(plot.count * 3);
          const arg = new Array<number>(plot.forStride);
          let outCount = 0;
          const invR = 1 / o.range;
          const [fx, fy, fz] = plot.fns;
          for (let i = 0; i < plot.count; i++) {
            const base = i * plot.forStride;
            for (let s = 0; s < plot.forStride; s++) arg[s] = plot.forValues[base + s];
            const px = fx(NaN, NaN, arg) * invR;
            const py = fy(NaN, NaN, arg) * invR;
            const pz = fz ? fz(NaN, NaN, arg) * invR : 0;
            if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
              positions[outCount * 3] = px;
              positions[outCount * 3 + 1] = py;
              positions[outCount * 3 + 2] = pz;
              outCount++;
            }
          }
          if (outCount > 0) {
            (scene.pointClouds ??= []).push({
              positions: positions.subarray(0, outCount * 3),
              count: outCount,
              color,
              size: pointSize,
              opacity,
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
