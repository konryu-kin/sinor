// 式のプログラム（3次元として組み立てたもの）から、描く図形（Scene）を作る。

import { clock } from '../engine/compiler';
import { hexToRgb, type Program } from '../engine/program';
import { curvePolylines, pointOf, surfaceMesh } from './geometry';
import type { Scene } from './renderer3d';

export interface SceneOptions {
  range: number;
  t: number;
  // 曲面の格子の分割数
  resolution?: number;
  // 空間曲線の分割数
  curveSteps?: number;
}

// 描いている途中のエラー（深すぎる再帰など）は行ごとに返す
export function buildScene(program: Program, o: SceneOptions): { scene: Scene; errors: Map<string, string> } {
  clock.t = o.t;
  const scene: Scene = { surfaces: [], lines: [], points: [] };
  const errors = new Map<string, string>();
  for (const plot of program.plots) {
    const color = hexToRgb(plot.color);
    const { opacity, width, pointSize } = plot.style;
    try {
      switch (plot.kind) {
        case 'surface':
          scene.surfaces.push({ mesh: surfaceMesh(plot.fn, o.range, o.resolution ?? 120), color, opacity });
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
        default:
          // 2次元の図形は 3次元のプログラムには入らない
          break;
      }
    } catch (e) {
      errors.set(plot.rowId, e instanceof RangeError ? '再帰が深すぎます' : e instanceof Error ? e.message : String(e));
    }
  }
  return { scene, errors };
}
