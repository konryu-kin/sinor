// 式のプログラム（3次元として組み立てたもの）から、描く図形（Scene）とカメラ上書き（CameraOverride）を作る。

import { clock } from '../engine/compiler';
import { evalPlotStyle, hsvToRgbTuple, type Program } from '../engine/program';
import { curvePolylines, parametricSurfaceMesh, pointOf, surfaceMesh, type CameraOverride, type Vec3 } from './geometry';
import type { Scene } from './renderer3d';

export interface SceneOptions {
  range: number;
  t: number;
  // 定義域クリップ OFF のときは陽関数曲面を少し広めにサンプルする
  clip?: boolean;
  // 曲面の格子の分割数
  resolution?: number;
  // 媒介変数曲面の格子の分割数
  parametricRes?: number;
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
    if (bgColor && (bgColor.length === 3 || bgColor.length === 4)) {
      const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
      const c0 = bgColor[0](NaN, NaN, []);
      const c1 = bgColor[1](NaN, NaN, []);
      const c2 = bgColor[2](NaN, NaN, []);
      if ([c0, c1, c2].every(Number.isFinite)) {
        const isHsv = program.exportSpaces.get('bgColor') === 'hsv';
        const rgb = isHsv
          ? hsvToRgbTuple(c0, clamp01(c1), clamp01(c2))
          : ([clamp01(c0), clamp01(c1), clamp01(c2)] as [number, number, number]);
        if (bgColor.length === 4) {
          const a = clamp01(bgColor[3](NaN, NaN, []));
          if (Number.isFinite(a)) {
            out.bgColor = [rgb[0], rgb[1], rgb[2], a];
            any = true;
          }
        } else {
          out.bgColor = rgb;
          any = true;
        }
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
    range: o.range,
    surfaces: [],
    implicits: [],
    volumes: [],
    lines: [],
    points: [],
    pointClouds: [],
  };
  const errors = new Map<string, string>();
  const span = o.clip === false ? 10 : 1;
  const surfRes = o.resolution ?? (o.clip === false ? 200 : 120);
  const paramRes = o.parametricRes ?? 96;
  for (const plot of program.plots) {
    const { material, blend, dash, pointShape } = plot.style;
    const baseSt = evalPlotStyle(plot, NaN, NaN, [NaN]);
    try {
      switch (plot.kind) {
        case 'surface':
          scene.surfaces.push({
            mesh: surfaceMesh(plot.fn, o.range, surfRes, plot.axis ?? 'z', span),
            color: baseSt.rgb,
            // 4 成分 colorExpr（tex2d 等）は NaN 評価で 0 になり得るため、シェーダー側評価時は静的 opacity を使う
            opacity: plot.meshShader && plot.styleFns?.color && plot.styleFns.color.length >= 4 ? plot.style.opacity : baseSt.opacity,
            material,
            blend,
            ...(plot.meshShader ? { shader: plot.meshShader } : {}),
          });
          break;
        case 'parametric-surface':
          scene.surfaces.push({
            mesh: parametricSurfaceMesh(plot.fns, plot.ranges, o.range, paramRes, paramRes),
            color: baseSt.rgb,
            opacity: plot.meshShader && plot.styleFns?.color && plot.styleFns.color.length >= 4 ? plot.style.opacity : baseSt.opacity,
            material,
            blend,
            zoomInvariant: true,
            ...(plot.meshShader ? { shader: plot.meshShader } : {}),
          });
          break;
        case 'implicit3d':
          (scene.implicits ??= []).push({
            shader: plot.shader,
            color: baseSt.rgb,
            opacity: plot.styleFns?.color && plot.styleFns.color.length >= 4 ? plot.style.opacity : baseSt.opacity,
            material,
            blend,
          });
          break;
        case 'volume3d':
          (scene.volumes ??= []).push({ shader: plot.shader, color: baseSt.rgb, opacity: baseSt.opacity, blend });
          break;
        case 'parametric': {
          if (plot.style.lineHidden) break;
          const tMin = plot.tMinFn ? plot.tMinFn(NaN, NaN, []) : plot.tMin;
          const tMax = plot.tMaxFn ? plot.tMaxFn(NaN, NaN, []) : plot.tMax;
          if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMin >= tMax) break;
          const steps = o.curveSteps ?? 1500;
          if (!plot.styleFns) {
            const polylines = curvePolylines(plot.fns, tMin, tMax, o.range, steps);
            if (polylines.length === 1) {
              scene.lines.push({ points: polylines[0], color: baseSt.rgb, width: baseSt.width, opacity: baseSt.opacity, dash, blend });
            } else if (polylines.length > 1) {
              scene.lines.push({
                points: [],
                segments: polylines.map((points) => ({ points })),
                color: baseSt.rgb,
                width: baseSt.width,
                opacity: baseSt.opacity,
                dash,
                blend,
              });
            }
            break;
          }
          // スタイル数式があるときは頂点ごとの色・太さ・不透明度を 1 本のポリラインにまとめて送る（大量のドローコールを避ける）
          const pArg = [0];
          const sArg = [0, 0];
          const invR = 1 / o.range;
          const hasDynColor = !!(plot.styleFns.color || plot.styleFns.opacity);
          const hasDynWidth = !!plot.styleFns.width;
          const segs: { points: Vec3[]; colors?: Float32Array; widths?: Float32Array }[] = [];
          let curPts: Vec3[] = [];
          let curCols: number[] = [];
          let curWidths: number[] = [];
          const flush = () => {
            if (curPts.length > 1) {
              segs.push({
                points: curPts,
                ...(hasDynColor ? { colors: new Float32Array(curCols) } : {}),
                ...(hasDynWidth ? { widths: new Float32Array(curWidths) } : {}),
              });
            }
            curPts = [];
            curCols = [];
            curWidths = [];
          };
          for (let i = 0; i <= steps; i++) {
            const u = tMin + ((tMax - tMin) * i) / steps;
            pArg[0] = u;
            const wx = plot.fns[0] ? plot.fns[0](NaN, NaN, pArg) : 0;
            const wy = plot.fns[1] ? plot.fns[1](NaN, NaN, pArg) : 0;
            const wz = plot.fns[2] ? plot.fns[2](NaN, NaN, pArg) : 0;
            if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) {
              flush();
              continue;
            }
            curPts.push([wx * invR, wy * invR, wz * invR]);
            if (hasDynColor || hasDynWidth) {
              sArg[0] = u;
              sArg[1] = wz;
              const st = evalPlotStyle(plot, wx, wy, sArg);
              if (hasDynColor) curCols.push(st.rgb[0], st.rgb[1], st.rgb[2], st.opacity);
              if (hasDynWidth) curWidths.push(st.width);
            }
          }
          flush();
          if (segs.length === 1) {
            scene.lines.push({ ...segs[0], color: baseSt.rgb, width: baseSt.width, opacity: baseSt.opacity, dash, blend });
          } else if (segs.length > 1) {
            scene.lines.push({ points: [], segments: segs, color: baseSt.rgb, width: baseSt.width, opacity: baseSt.opacity, dash, blend });
          }
          break;
        }
        case 'parametric-batch': {
          if (plot.style.lineHidden || plot.count === 0) break;
          const invR = 1 / o.range;
          const steps = Math.max(24, Math.min(o.curveSteps ?? 1500, Math.round(60000 / Math.max(1, plot.count))));
          const hasStyle = !!plot.styleFns;
          const hasDynColor = !!(plot.styleFns?.color || plot.styleFns?.opacity);
          const hasDynWidth = !!plot.styleFns?.width;
          const rangeArg = new Array<number>(plot.forStride);
          const pArg = new Array<number>(1 + plot.forStride);
          const sArg = new Array<number>(1 + plot.forStride + 1);
          const [fx, fy, fz] = plot.fns;
          const segs: { points: Vec3[]; colors?: Float32Array; widths?: Float32Array }[] = [];
          for (let ci = 0; ci < plot.count; ci++) {
            const off = ci * plot.forStride;
            for (let k = 0; k < plot.forStride; k++) {
              const v = plot.forValues[off + k];
              rangeArg[k] = v;
              pArg[k + 1] = v;
              sArg[k + 1] = v;
            }
            const tMin = plot.loFn(NaN, NaN, rangeArg);
            const tMax = plot.hiFn(NaN, NaN, rangeArg);
            if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMin >= tMax) continue;
            let curPts: Vec3[] = [];
            let curCols: number[] = [];
            let curWidths: number[] = [];
            const flush = () => {
              if (curPts.length > 1) {
                segs.push({
                  points: curPts,
                  ...(hasDynColor ? { colors: new Float32Array(curCols) } : {}),
                  ...(hasDynWidth ? { widths: new Float32Array(curWidths) } : {}),
                });
              }
              curPts = [];
              curCols = [];
              curWidths = [];
            };
            for (let i = 0; i <= steps; i++) {
              const u = tMin + ((tMax - tMin) * i) / steps;
              pArg[0] = u;
              const wx = fx ? fx(NaN, NaN, pArg) : 0;
              const wy = fy ? fy(NaN, NaN, pArg) : 0;
              const wz = fz ? fz(NaN, NaN, pArg) : 0;
              if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) {
                flush();
                continue;
              }
              curPts.push([wx * invR, wy * invR, wz * invR]);
              if (hasStyle && (hasDynColor || hasDynWidth)) {
                sArg[0] = u;
                sArg[1 + plot.forStride] = wz;
                const st = evalPlotStyle(plot, wx, wy, sArg);
                if (hasDynColor) curCols.push(st.rgb[0], st.rgb[1], st.rgb[2], st.opacity);
                if (hasDynWidth) curWidths.push(st.width);
              }
            }
            flush();
          }
          // 大量の空間曲線を 1 ドローコールにまとめる
          if (segs.length > 0) {
            scene.lines.push({
              points: [],
              segments: segs,
              color: baseSt.rgb,
              width: baseSt.width,
              opacity: baseSt.opacity,
              dash,
              blend,
            });
          }
          break;
        }
        case 'point': {
          const coords = plot.fns.map((f) => f(NaN, NaN, []));
          const p = pointOf(coords, o.range);
          if (p) {
            const st = plot.styleFns ? evalPlotStyle(plot, coords[0] ?? 0, coords[1] ?? 0, [coords[2] ?? 0]) : baseSt;
            scene.points.push({ p, color: st.rgb, size: st.pointSize, opacity: st.opacity, shape: pointShape, blend });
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
              shape: pointShape,
              blend,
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
