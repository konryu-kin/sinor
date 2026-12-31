// Canvas 2D で格子・軸・グラフを描く。色マッピングは CPU か GPU（シェーダー）で描いて下に敷く。

import { proofImage } from './color';
import { domainColor } from './complex';
import { clock, counters, RecursionError } from './compiler';
import { ShaderRenderer, VectorGpuRenderer } from './gpu';
import { range, type Iv } from './interval';
import { evalPlotStyle, hexToRgb, rgbTupleToCss, type ColorField, type ColorSpace, type ImplicitRel, type Plot, type Program, type TabDep } from './program';
import type { SamplerBuffer } from './samplers';
import { dashPattern, DEFAULT_GRAPH_STYLE, type BlendMode, type GraphStyle, type Style } from './style';

const CANVAS_BLEND: Record<BlendMode, GlobalCompositeOperation> = {
  normal: 'source-over',
  add: 'lighter',
  multiply: 'multiply',
  screen: 'screen',
  difference: 'difference',
};

function blendRgb(mode: BlendMode, dr: number, dg: number, db: number, sr: number, sg: number, sb: number, sa: number): [number, number, number] {
  switch (mode) {
    case 'add':
      return [Math.min(1, dr + sr * sa), Math.min(1, dg + sg * sa), Math.min(1, db + sb * sa)];
    case 'multiply':
      return [dr + (dr * sr - dr) * sa, dg + (dg * sg - dg) * sa, db + (db * sb - db) * sa];
    case 'screen':
      return [
        dr + (1 - (1 - dr) * (1 - sr) - dr) * sa,
        dg + (1 - (1 - dg) * (1 - sg) - dg) * sa,
        db + (1 - (1 - db) * (1 - sb) - db) * sa,
      ];
    case 'difference':
      return [
        dr + (Math.abs(dr - sr) - dr) * sa,
        dg + (Math.abs(dg - sg) - dg) * sa,
        db + (Math.abs(db - sb) - db) * sa,
      ];
    default:
      return [dr + (sr - dr) * sa, dg + (sg - dg) * sa, db + (sb - db) * sa];
  }
}

type ImplicitPlot = Extract<Plot, { kind: 'implicit' }>;
type ExplicitPlot = Extract<Plot, { kind: 'explicit-y' | 'explicit-x' }>;
type ParametricPlot = Extract<Plot, { kind: 'parametric' }>;
type PointPlot = Extract<Plot, { kind: 'point' }>;
type PointCloudPlot = Extract<Plot, { kind: 'point-cloud' }>;
type ExplicitBatchPlot = Extract<Plot, { kind: 'explicit-batch' }>;
type ParametricBatchPlot = Extract<Plot, { kind: 'parametric-batch' }>;
type ParametricRegionPlot = Extract<Plot, { kind: 'parametric-region' }>;

// 2 変数以上の媒介変数領域 (u_0, ..., u_{d-1}) -> (x, y) を格子メッシュで塗る。
// 2 変数は 64×64 メッシュ＋周期継ぎ目を省いた境界線、3 変数以上は全軸ペアの断面三角形で射影領域を隙間なく塗る。
function drawParametricRegion(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  plot: ParametricRegionPlot,
  opts: RenderOptions,
): number {
  const { fillHidden, fillOpacity, lineHidden, width, opacity } = plot.style;
  const doFill = !fillHidden && fillOpacity > 0;
  const doLine = !lineHidden && width > 0 && opacity > 0;
  if (!doFill && !doLine) return 0;

  const fx = plot.fns[0];
  const fy = plot.fns[1];
  const D = plot.ranges.length;
  if (!fx || !fy || D < 2) return 0;

  // 総頂点数が約 4,000〜5,000 点に収まるよう各軸の分割数を決める
  const targetPts = opts.step > 1.5 ? 1600 : 4096;
  const segs = D === 2 ? (opts.step > 1.5 ? 40 : 64) : Math.max(2, Math.floor(Math.pow(targetPts, 1 / D)) - 1);
  const dimSize = segs + 1;
  const strides = new Array<number>(D);
  let total = 1;
  for (let d = D - 1; d >= 0; d--) {
    strides[d] = total;
    total *= dimSize;
  }

  const gx = new Float32Array(total);
  const gy = new Float32Array(total);
  const ok = new Uint8Array(total);
  const args = new Array<number>(D).fill(0);
  let evals = 0;

  // 下段の変数（d = 0）から順に範囲を評価しながら全格子点を埋める
  const sampleGrid = (d: number, baseIdx: number) => {
    const r = plot.ranges[d];
    const lo = r.loFn(NaN, NaN, args);
    const hi = r.hiFn(NaN, NaN, args);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) return;
    const st = strides[d];
    if (d === D - 1) {
      for (let i = 0; i <= segs; i++) {
        args[d] = lo + ((hi - lo) * i) / segs;
        const x = fx(NaN, NaN, args);
        const y = fy(NaN, NaN, args);
        evals += 2;
        const idx = baseIdx + i * st;
        if (Number.isFinite(x) && Number.isFinite(y)) {
          gx[idx] = clampPx(w / 2 + (x - view.cx) * view.scale, w);
          gy[idx] = clampPx(h / 2 - (y - view.cy) * view.scale, h);
          ok[idx] = 1;
        }
      }
      return;
    }
    for (let i = 0; i <= segs; i++) {
      args[d] = lo + ((hi - lo) * i) / segs;
      sampleGrid(d + 1, baseIdx + i * st);
    }
  };
  sampleGrid(0, 0);

  const jumpMax = Math.max(w, h);
  const triOk = (a: number, b: number, c: number) =>
    ok[a] &&
    ok[b] &&
    ok[c] &&
    Math.hypot(gx[a] - gx[b], gy[a] - gy[b]) <= jumpMax &&
    Math.hypot(gx[b] - gx[c], gy[b] - gy[c]) <= jumpMax &&
    Math.hypot(gx[c] - gx[a], gy[c] - gy[a]) <= jumpMax;

  if (doFill) {
    let vertCount = 0;
    const pushQuad = (a: number, b: number, c: number, d: number) => {
      if (triOk(a, b, d)) {
        const buf = ensureVecBuf((vertCount + 3) * 2);
        const o = vertCount * 2;
        buf[o] = gx[a];
        buf[o + 1] = gy[a];
        buf[o + 2] = gx[b];
        buf[o + 3] = gy[b];
        buf[o + 4] = gx[d];
        buf[o + 5] = gy[d];
        vertCount += 3;
      }
      if (triOk(a, d, c)) {
        const buf = ensureVecBuf((vertCount + 3) * 2);
        const o = vertCount * 2;
        buf[o] = gx[a];
        buf[o + 1] = gy[a];
        buf[o + 2] = gx[d];
        buf[o + 3] = gy[d];
        buf[o + 4] = gx[c];
        buf[o + 5] = gy[c];
        vertCount += 3;
      }
    };

    // 任意の 2 軸 (d1, d2) の断面四角形をすべて三角形化する（3 変数以上でもどの射影方向でも隙間が出ない）
    for (let d1 = 0; d1 < D; d1++) {
      for (let d2 = d1 + 1; d2 < D; d2++) {
        const s1 = strides[d1];
        const s2 = strides[d2];
        const walk = (d: number, baseIdx: number) => {
          if (d === D) {
            for (let i = 0; i < segs; i++) {
              for (let j = 0; j < segs; j++) {
                const a = baseIdx + i * s1 + j * s2;
                pushQuad(a, a + s1, a + s2, a + s1 + s2);
              }
            }
            return;
          }
          if (d === d1 || d === d2) {
            walk(d + 1, baseIdx);
            return;
          }
          const st = strides[d];
          for (let k = 0; k <= segs; k++) walk(d + 1, baseIdx + k * st);
        };
        walk(0, 0);
      }
    }

    if (vertCount > 0) {
      let drewGpu = false;
      if (opts.mode === 'gpu' && typeof ctx.drawImage === 'function') {
        vecGpu ??= new VectorGpuRenderer();
        if (vecGpu.available) {
          const dw = Math.max(1, Math.round(w * opts.dpr));
          const dh = Math.max(1, Math.round(h * opts.dpr));
          const canvas = vecGpu.drawTriangles(dw, dh, opts.dpr, vecBuf, vertCount, hexToRgb(plot.color));
          ctx.globalAlpha = fillOpacity;
          ctx.drawImage(canvas, 0, 0, w, h);
          ctx.globalAlpha = 1;
          drewGpu = true;
        }
      }
      if (!drewGpu) {
        ctx.globalAlpha = fillOpacity;
        ctx.fillStyle = plot.color;
        ctx.beginPath();
        for (let k = 0; k < vertCount; k += 3) {
          const o = k * 2;
          ctx.moveTo(vecBuf[o], vecBuf[o + 1]);
          ctx.lineTo(vecBuf[o + 2], vecBuf[o + 3]);
          ctx.lineTo(vecBuf[o + 4], vecBuf[o + 5]);
          ctx.closePath();
        }
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
  }

  // 2 変数のときだけ外周境界線を描く（周期的な継ぎ目には内側の線を引かない）
  if (doLine && D === 2) {
    const s0 = strides[0];
    const s1 = strides[1];
    const edgeClosed = (idxA: (k: number) => number, idxB: (k: number) => number) => {
      let checked = 0;
      for (let k = 0; k <= segs; k += Math.max(1, segs >> 3)) {
        const a = idxA(k);
        const b = idxB(k);
        if (!ok[a] || !ok[b]) continue;
        checked++;
        if (Math.hypot(gx[a] - gx[b], gy[a] - gy[b]) > 1.5) return false;
      }
      return checked > 0;
    };
    const uClosed = edgeClosed((j) => j * s1, (j) => segs * s0 + j * s1);
    const vClosed = edgeClosed((i) => i * s0, (i) => i * s0 + segs * s1);

    const traceEdge = (idxAt: (k: number) => number) => {
      let hasPrev = false;
      let px = 0;
      let py = 0;
      for (let k = 0; k <= segs; k++) {
        const idx = idxAt(k);
        if (!ok[idx]) {
          hasPrev = false;
          continue;
        }
        const cx = gx[idx];
        const cy = gy[idx];
        if (!hasPrev || Math.hypot(cx - px, cy - py) > jumpMax) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
        px = cx;
        py = cy;
        hasPrev = true;
      }
    };

    beginLine(ctx, plot.color, plot.style);
    ctx.beginPath();
    if (!vClosed) {
      traceEdge((i) => i * s0);
      traceEdge((i) => i * s0 + segs * s1);
    }
    if (!uClosed) {
      traceEdge((j) => j * s1);
      traceEdge((j) => segs * s0 + j * s1);
    }
    ctx.stroke();
    endLine(ctx);
  }

  return evals;
}

function resolvePlotStyle<T extends Plot>(plot: T, x: number, y: number, args: number[]): T {
  if (!plot.styleFns) return plot;
  const st = evalPlotStyle(plot, x, y, args);
  return {
    ...plot,
    color: rgbTupleToCss(st.rgb),
    style: {
      ...plot.style,
      width: st.width,
      pointSize: st.pointSize,
      opacity: st.opacity,
      fillOpacity: st.fillOpacity,
    },
  };
}

// for で生成した大量の陽関数曲線（最大 10 万本）を 1 パス（実線 GPU 時は 1 インスタンス描画）で描く
function drawExplicitBatch(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  plot: ExplicitBatchPlot,
  opts: RenderOptions,
): number {
  const dynStyle = !!plot.styleFns;
  if (plot.style.lineHidden || (!dynStyle && (plot.style.width <= 0 || plot.style.opacity <= 0)) || plot.count === 0) return 0;
  const useGpu = !dynStyle && opts.mode === 'gpu' && plot.style.dash === 'solid' && typeof ctx.drawImage === 'function';
  if (useGpu) vecGpu ??= new VectorGpuRenderer();
  const gpuReady = useGpu && !!vecGpu?.available;

  const stride = plot.forStride;
  const src = plot.forValues;
  const args = new Array<number>(stride);
  const fn = plot.fn;
  const isY = plot.axis === 'y';
  const primary = isY ? w : h;
  const secondary = isY ? h : w;
  const step = Math.max(opts.step, 1);
  const jump = secondary * 1.5;

  let segCount = 0;
  let evals = 0;
  if (!gpuReady && !dynStyle) {
    beginLine(ctx, plot.color, plot.style);
    ctx.beginPath();
  }

  for (let i = 0; i < plot.count; i++) {
    const o = i * stride;
    for (let k = 0; k < stride; k++) args[k] = src[o + k];
    let skipCurve = false;
    if (dynStyle) {
      const st = evalPlotStyle(plot, NaN, NaN, args);
      if (st.width <= 0 || st.opacity <= 0) skipCurve = true;
      else {
        beginLine(ctx, rgbTupleToCss(st.rgb), { ...plot.style, width: st.width, opacity: st.opacity });
        ctx.beginPath();
      }
    }
    if (skipCurve) continue;
    let hasPrev = false;
    let prevX = 0;
    let prevY = 0;
    for (let p = 0; p <= primary; p += step) {
      let q: number;
      if (isY) {
        const y = fn(view.cx + (p - w / 2) / view.scale, NaN, args);
        q = Number.isFinite(y) ? h / 2 - (y - view.cy) * view.scale : NaN;
      } else {
        const x = fn(NaN, view.cy - (p - h / 2) / view.scale, args);
        q = Number.isFinite(x) ? w / 2 + (x - view.cx) * view.scale : NaN;
      }
      evals++;
      if (!Number.isFinite(q)) {
        hasPrev = false;
        continue;
      }
      const cx = isY ? p : clampPx(q, w);
      const cy = isY ? clampPx(q, h) : p;
      if (hasPrev && Math.hypot(cx - prevX, cy - prevY) <= jump) {
        if (gpuReady) {
          const buf = ensureVecBuf((segCount + 1) * 4);
          const so = segCount * 4;
          buf[so] = prevX;
          buf[so + 1] = prevY;
          buf[so + 2] = cx;
          buf[so + 3] = cy;
          segCount++;
        } else {
          ctx.lineTo(cx, cy);
        }
      } else if (!gpuReady) {
        ctx.moveTo(cx, cy);
      }
      prevX = cx;
      prevY = cy;
      hasPrev = true;
    }
    if (dynStyle) {
      ctx.stroke();
      endLine(ctx);
    }
  }

  if (gpuReady) {
    if (segCount > 0) {
      const dw = Math.max(1, Math.round(w * opts.dpr));
      const dh = Math.max(1, Math.round(h * opts.dpr));
      const canvas = vecGpu!.drawSegments(
        dw,
        dh,
        opts.dpr,
        vecBuf,
        segCount,
        hexToRgb(plot.color),
        plot.style.opacity,
        plot.style.width,
        plot.style.blend === 'add',
      );
      ctx.drawImage(canvas, 0, 0, w, h);
    }
  } else if (!dynStyle) {
    ctx.stroke();
    endLine(ctx);
  }
  return evals;
}

// for で生成した大量の媒介変数曲線（最大 10 万本）を 1 パス（実線 GPU 時は 1 インスタンス描画）で描く
function drawParametricBatch(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  plot: ParametricBatchPlot,
  opts: RenderOptions,
): number {
  const dynStyle = !!plot.styleFns;
  if (plot.style.lineHidden || (!dynStyle && (plot.style.width <= 0 || plot.style.opacity <= 0)) || plot.count === 0) return 0;
  const fx = plot.fns[0];
  const fy = plot.fns[1];
  if (!fx || !fy) return 0;
  const useGpu = !dynStyle && opts.mode === 'gpu' && plot.style.dash === 'solid' && typeof ctx.drawImage === 'function';
  if (useGpu) vecGpu ??= new VectorGpuRenderer();
  const gpuReady = useGpu && !!vecGpu?.available;

  const stride = plot.forStride;
  const src = plot.forValues;
  const rangeArgs = new Array<number>(stride);
  const fnArgs = new Array<number>(stride + 1);
  const jumpMax = Math.max(w, h);
  const segsPerCurve = opts.step > 1.5 ? 48 : 96;

  let segCount = 0;
  let evals = 0;
  if (!gpuReady && !dynStyle) {
    beginLine(ctx, plot.color, plot.style);
    ctx.beginPath();
  }

  for (let i = 0; i < plot.count; i++) {
    const o = i * stride;
    for (let k = 0; k < stride; k++) {
      const v = src[o + k];
      rangeArgs[k] = v;
      fnArgs[k + 1] = v;
    }
    const lo = plot.loFn(NaN, NaN, rangeArgs);
    const hi = plot.hiFn(NaN, NaN, rangeArgs);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) continue;

    if (dynStyle) {
      fnArgs[0] = lo;
      const st = evalPlotStyle(plot, NaN, NaN, fnArgs);
      if (st.width <= 0 || st.opacity <= 0) continue;
      beginLine(ctx, rgbTupleToCss(st.rgb), { ...plot.style, width: st.width, opacity: st.opacity });
      ctx.beginPath();
    }

    let hasPrev = false;
    let prevX = 0;
    let prevY = 0;
    for (let s = 0; s <= segsPerCurve; s++) {
      fnArgs[0] = lo + ((hi - lo) * s) / segsPerCurve;
      const x = fx(NaN, NaN, fnArgs);
      const y = fy(NaN, NaN, fnArgs);
      evals += 2;
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        hasPrev = false;
        continue;
      }
      const cx = clampPx(w / 2 + (x - view.cx) * view.scale, w);
      const cy = clampPx(h / 2 - (y - view.cy) * view.scale, h);
      if (hasPrev && Math.hypot(cx - prevX, cy - prevY) <= jumpMax) {
        if (gpuReady) {
          const buf = ensureVecBuf((segCount + 1) * 4);
          const so = segCount * 4;
          buf[so] = prevX;
          buf[so + 1] = prevY;
          buf[so + 2] = cx;
          buf[so + 3] = cy;
          segCount++;
        } else {
          ctx.lineTo(cx, cy);
        }
      } else if (!gpuReady) {
        ctx.moveTo(cx, cy);
      }
      prevX = cx;
      prevY = cy;
      hasPrev = true;
    }
    if (dynStyle) {
      ctx.stroke();
      endLine(ctx);
    }
  }

  if (gpuReady) {
    if (segCount > 0) {
      const dw = Math.max(1, Math.round(w * opts.dpr));
      const dh = Math.max(1, Math.round(h * opts.dpr));
      const canvas = vecGpu!.drawSegments(
        dw,
        dh,
        opts.dpr,
        vecBuf,
        segCount,
        hexToRgb(plot.color),
        plot.style.opacity,
        plot.style.width,
        plot.style.blend === 'add',
      );
      ctx.drawImage(canvas, 0, 0, w, h);
    }
  } else if (!dynStyle) {
    ctx.stroke();
    endLine(ctx);
  }
  return evals;
}

// for で生成した大量の点群（最大 100 万点）を描く。GPU 頂点シェーダーが使えれば座標計算ごと GPU で並列実行する
function drawPointCloud(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  plot: PointCloudPlot,
  opts: RenderOptions,
): { evals: number; gpu: boolean } {
  const { pointSize: r, pointShape, opacity, blend } = plot.style;
  const dynStyle = !!plot.styleFns;
  if ((!dynStyle && (r <= 0 || opacity <= 0)) || plot.count === 0) return { evals: 0, gpu: false };

  if (dynStyle) {
    const fx = plot.fns[0];
    const fy = plot.fns[1];
    if (!fx || !fy) return { evals: 0, gpu: false };
    const stride = plot.forStride;
    const src = plot.forValues;
    const args = new Array<number>(stride);
    for (let i = 0; i < plot.count; i++) {
      const o = i * stride;
      for (let k = 0; k < stride; k++) args[k] = src[o + k];
      const x = fx(NaN, NaN, args);
      const y = fy(NaN, NaN, args);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const st = evalPlotStyle(plot, x, y, args);
      if (st.pointSize <= 0 || st.opacity <= 0) continue;
      const px = w / 2 + (x - view.cx) * view.scale;
      const py = h / 2 - (y - view.cy) * view.scale;
      const css = rgbTupleToCss(st.rgb);
      const sr = st.pointSize;
      ctx.globalAlpha = st.opacity;
      ctx.fillStyle = css;
      ctx.strokeStyle = css;
      ctx.lineWidth = Math.max(1.5, sr / 2.5);
      ctx.beginPath();
      switch (pointShape) {
        case 'circle':
        case 'ring':
          ctx.arc(px, py, sr, 0, Math.PI * 2);
          break;
        case 'square':
          ctx.rect(px - sr, py - sr, sr * 2, sr * 2);
          break;
        case 'cross':
          ctx.moveTo(px - sr, py - sr);
          ctx.lineTo(px + sr, py + sr);
          ctx.moveTo(px + sr, py - sr);
          ctx.lineTo(px - sr, py + sr);
          break;
      }
      if (pointShape === 'ring' || pointShape === 'cross') ctx.stroke();
      else ctx.fill();
    }
    ctx.globalAlpha = 1;
    return { evals: plot.count * 2, gpu: false };
  }

  if (opts.mode === 'gpu' && plot.gpuPointShader && typeof ctx.drawImage === 'function') {
    try {
      vecGpu ??= new VectorGpuRenderer();
      if (vecGpu.available) {
        const dw = Math.max(1, Math.round(w * opts.dpr));
        const dh = Math.max(1, Math.round(h * opts.dpr));
        const canvas = vecGpu.drawPointCloud(
          plot.gpuPointShader,
          dw,
          dh,
          opts.dpr,
          view.cx,
          view.cy,
          view.scale * opts.dpr,
          opts.t,
          plot.forValues,
          plot.forStride,
          plot.count,
          hexToRgb(plot.color),
          opacity,
          r,
          pointShape,
          blend === 'add',
        );
        ctx.drawImage(canvas, 0, 0, w, h);
        return { evals: plot.count * 2, gpu: true };
      }
    } catch {
      // GPU 失敗時は CPU ループへフォールバック
    }
  }

  // CPU 評価フォールバック（1 つのコンパイル済み関数をループで呼ぶ）
  const fx = plot.fns[0];
  const fy = plot.fns[1];
  if (!fx || !fy) return { evals: 0, gpu: false };
  const stride = plot.forStride;
  const src = plot.forValues;
  const args = new Array<number>(stride);
  let visible = 0;
  for (let i = 0; i < plot.count; i++) {
    const o = i * stride;
    for (let k = 0; k < stride; k++) args[k] = src[o + k];
    const x = fx(NaN, NaN, args);
    const y = fy(NaN, NaN, args);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const buf = ensureVecBuf((visible + 1) * 2);
    buf[visible * 2] = w / 2 + (x - view.cx) * view.scale;
    buf[visible * 2 + 1] = h / 2 - (y - view.cy) * view.scale;
    visible++;
  }
  if (visible === 0) return { evals: plot.count * 2, gpu: false };

  if (opts.mode === 'gpu' && visible >= 4 && typeof ctx.drawImage === 'function') {
    vecGpu ??= new VectorGpuRenderer();
    if (vecGpu.available) {
      const dw = Math.max(1, Math.round(w * opts.dpr));
      const dh = Math.max(1, Math.round(h * opts.dpr));
      const canvas = vecGpu.drawPoints(dw, dh, opts.dpr, vecBuf, visible, hexToRgb(plot.color), opacity, r, pointShape, blend === 'add');
      ctx.drawImage(canvas, 0, 0, w, h);
      return { evals: plot.count * 2, gpu: false };
    }
  }

  ctx.globalAlpha = opacity;
  ctx.fillStyle = plot.color;
  ctx.strokeStyle = plot.color;
  ctx.lineWidth = Math.max(1.5, r / 2.5);
  ctx.beginPath();
  for (let k = 0; k < visible; k++) {
    const px = vecBuf[k * 2];
    const py = vecBuf[k * 2 + 1];
    switch (pointShape) {
      case 'circle':
      case 'ring':
        ctx.moveTo(px + r, py);
        ctx.arc(px, py, r, 0, Math.PI * 2);
        break;
      case 'square':
        ctx.rect(px - r, py - r, r * 2, r * 2);
        break;
      case 'cross':
        ctx.moveTo(px - r, py - r);
        ctx.lineTo(px + r, py + r);
        ctx.moveTo(px + r, py - r);
        ctx.lineTo(px - r, py + r);
        break;
    }
  }
  if (pointShape === 'circle' || pointShape === 'square') ctx.fill();
  else ctx.stroke();
  ctx.globalAlpha = 1;
  return { evals: plot.count * 2, gpu: false };
}
// メインスレッドの Canvas と、Web Worker の OffscreenCanvas の両方で描けるようにする
export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

// Worker の中には document がないので、使えるなら OffscreenCanvas を作る
export function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

type Guard = (rowId: string, runtime: { error: string | null }, f: () => void) => void;

export interface View {
  // 画面中央の数学座標
  cx: number;
  cy: number;
  // 1単位あたりのピクセル数
  scale: number;
}

export type RenderMode = 'cpu' | 'gpu';

export interface RenderOptions {
  // 何ピクセルごとに式を評価するか（小さいほど精細で重い）
  step: number;
  // 媒介変数曲線の分割精度（省略時は標準 1500）
  curveSteps?: number;
  // 画面全体がダークモードか（背景が「自動」のときに使う）
  dark: boolean;
  mode: RenderMode;
  dpr: number;
  t: number;
  graph?: GraphStyle;
  // 背景を塗らず透過にする（PNG / SVG 書き出し用）
  transparent?: boolean;
  // 3D タブの出力インポートを描画するための任意フック
  render3dDep?: (dep: TabDep, width: number, height: number, t: number, dark: boolean) => SamplerBuffer | null;
}

const depCanvasCache = new WeakMap<TabDep, AnyCanvas>();

// 出力インポートされた別タブを描画する際の基準サイズ（読み込み先の画面サイズや視点に左右されないよう固定）
const DEP_LOGICAL_W = 800;
const DEP_LOGICAL_H = 600;
const DEP_PIXEL_W = 1024;
const DEP_PIXEL_H = 768;

// 別タブの出力インポートを描画して SamplerBuffer を更新し、全外部サンプラーのテクスチャ Map を返す
export function prepareTextures(
  program: Program,
  opts: RenderOptions,
): Map<string, SamplerBuffer> {
  const textures = new Map<string, SamplerBuffer>();
  for (const dep of program.tabDeps) {
    const dw = DEP_PIXEL_W;
    const dh = DEP_PIXEL_H;
    const v2 = dep.view ?? DEFAULT_VIEW;
    const v3Key = dep.view3d
      ? `${dep.view3d.yaw},${dep.view3d.pitch},${dep.view3d.range},${dep.view3d.target?.join(',') ?? ''},${dep.view3d.fov ?? ''},${dep.view3d.ortho ? 1 : 0},${dep.view3d.clip !== false ? 1 : 0},${dep.view3d.ao !== false ? 1 : 0},${dep.view3d.shadows ? 1 : 0},${dep.view3d.cullBack ? 1 : 0}`
      : 'def';
    const key =
      dep.dim === '3d'
        ? `3d|${dw}x${dh}|${v3Key}|${opts.dark ? 1 : 0}|${dep.program.animated ? opts.t : 0}`
        : `2d|${dw}x${dh}|${v2.cx},${v2.cy},${v2.scale}|${opts.dark ? 1 : 0}|${dep.program.animated ? opts.t : 0}`;
    if (!dep.buffer || dep.lastKey !== key) {
      if (dep.dim === '3d') {
        const buf3d = opts.render3dDep?.(dep, dw, dh, opts.t, opts.dark) ?? null;
        if (buf3d) {
          dep.buffer = buf3d;
          dep.lastKey = key;
        }
      } else if (typeof OffscreenCanvas !== 'undefined' || typeof document !== 'undefined') {
        let c = depCanvasCache.get(dep);
        if (!c) {
          c = makeCanvas(dw, dh);
          depCanvasCache.set(dep, c);
        }
        if (c.width !== dw || c.height !== dh) {
          c.width = dw;
          c.height = dh;
        }
        const dctx = c.getContext('2d', { willReadFrequently: true }) as Ctx2D | null;
        if (dctx) {
          const depScale = v2.scale * (dw / DEP_LOGICAL_W);
          const depView: View = { cx: v2.cx, cy: v2.cy, scale: depScale };
          render(dctx, dw, dh, depView, dep.program, {
            ...opts,
            dpr: 1,
            transparent: true,
            graph: { ...DEFAULT_GRAPH_STYLE, grid: false, minorGrid: false, axes: false, labels: false, background: opts.dark ? 'dark' : 'light' },
          });
          const img = dctx.getImageData(0, 0, dw, dh);
          const xMin = v2.cx - DEP_LOGICAL_W / 2 / v2.scale;
          const xMax = v2.cx + DEP_LOGICAL_W / 2 / v2.scale;
          const yMin = v2.cy - DEP_LOGICAL_H / 2 / v2.scale;
          const yMax = v2.cy + DEP_LOGICAL_H / 2 / v2.scale;
          dep.buffer = {
            kind: 'rgba2d',
            width: dw,
            height: dh,
            data: img.data,
            xMin,
            xMax,
            yMin,
            yMax,
            version: ++dep.version,
          };
          dep.lastKey = key;
        }
      }
    }
    if (dep.buffer) textures.set(dep.id, dep.buffer);
  }
  for (const [id, sampler] of program.externalSamplers) {
    if (textures.has(id)) continue;
    const buf = sampler.getBuffer();
    if (buf) textures.set(id, buf);
  }
  return textures;
}

// 背景が暗いか明るいかで、格子・軸の色を変える
export function graphTheme(dark: boolean) {
  // 画面の色（Ayu Light / Ayu Mirage）に合わせる
  return dark
    ? { bg: '#242936', minor: '#2a3040', major: '#353c4e', axis: '#6c7686', label: '#8a9199' }
    : { bg: '#fcfcfc', minor: '#f0f1f3', major: '#e2e5e8', axis: '#a9aeb5', label: '#6b6e73' };
}

export interface RenderStats {
  samples: number;
  ops: number;
  ms: number;
  // ユーザー定義関数を呼んだ回数（再帰の重さがわかる）
  calls: number;
  // 色マッピングを実際にどちらで描いたか
  fieldMode: RenderMode | null;
  fieldNote: string | null;
  // 描画中に起きたエラー（行 id → メッセージ）
  warnings: Map<string, string>;
  // どのスレッドで描いたか（画面側で付ける）
  thread?: 'worker' | 'main';
  // CPU で計算した演算数（GPU で描いた色マッピングを除く。時間の見積もりに使う）
  cpuOps: number;
  // 行ごとの内訳（行 id → 評価回数・演算数・GPU で描いたか）
  perRow: Map<string, RowCost>;
}

export interface RowCost {
  samples: number;
  ops: number;
  gpu: boolean;
}

export const DEFAULT_VIEW: View = { cx: 0, cy: 0, scale: 50 };

let gpu: ShaderRenderer | null = null;
let vecGpu: VectorGpuRenderer | null = null;
let vecBuf = new Float32Array(4096);

function ensureVecBuf(needed: number): Float32Array {
  if (vecBuf.length < needed) {
    let cap = vecBuf.length;
    while (cap < needed) cap *= 2;
    const next = new Float32Array(cap);
    next.set(vecBuf);
    vecBuf = next;
  }
  return vecBuf;
}

// t に依存しない静的レイヤー（背景・静的色マッピング・グリッド・先頭の静的プロット群）のキャッシュ。
// 再生中に t だけが変わるフレームでは、ここを 1 回の drawImage で再利用して動く式だけ描き直す。
interface StaticLayerCache {
  canvas: AnyCanvas;
  program: Program;
  key: string;
  fieldMode: RenderMode | null;
  fieldNote: string | null;
  warnings: Map<string, string>;
}
let staticCache: StaticLayerCache | null = null;

function drawPlots(
  ctx: Ctx2D,
  width: number,
  height: number,
  view: View,
  plots: Plot[],
  start: number,
  end: number,
  opts: RenderOptions,
  tolerance: number,
  stats: RenderStats,
  guard: Guard,
  textures?: Map<string, SamplerBuffer>,
) {
  const step = opts.step;
  for (let i = start; i < end; i++) {
    const plot = plots[i];

    // 同じ見た目の点が連続するとき（for で生成した大量の点など）は 1 バッチで GPU / Canvas 2D 描画する
    if (plot.kind === 'point' && !plot.styleFns) {
      let j = i + 1;
      while (
        j < end &&
        plots[j].kind === 'point' &&
        !plots[j].styleFns &&
        plots[j].color === plot.color &&
        plots[j].style.blend === plot.style.blend &&
        plots[j].style.opacity === plot.style.opacity &&
        plots[j].style.pointSize === plot.style.pointSize &&
        plots[j].style.pointShape === plot.style.pointShape
      ) {
        j++;
      }
      if (j - i >= 2) {
        drawPointBatch(ctx, width, height, view, plots as PointPlot[], i, j, opts, stats, guard);
        i = j - 1;
        continue;
      }
    }

    // 同じ見た目の実線媒介変数曲線が連続するとき（for で生成した大量の曲線など）は GPU インスタンス描画で 1 パスにまとめる
    if (
      plot.kind === 'parametric' &&
      !plot.styleFns &&
      opts.mode === 'gpu' &&
      plot.style.dash === 'solid' &&
      !plot.style.lineHidden &&
      plot.style.width > 0 &&
      plot.style.opacity > 0 &&
      typeof ctx.drawImage === 'function'
    ) {
      let j = i + 1;
      while (
        j < end &&
        plots[j].kind === 'parametric' &&
        !plots[j].styleFns &&
        plots[j].color === plot.color &&
        plots[j].style.blend === plot.style.blend &&
        plots[j].style.opacity === plot.style.opacity &&
        plots[j].style.width === plot.style.width &&
        plots[j].style.dash === 'solid' &&
        !plots[j].style.lineHidden
      ) {
        j++;
      }
      if (j - i >= 2) {
        vecGpu ??= new VectorGpuRenderer();
        if (vecGpu.available) {
          drawParametricBatchGpu(ctx, width, height, view, plots as ParametricPlot[], i, j, opts, stats, guard);
          i = j - 1;
          continue;
        }
      }
    }

    guard(plot.rowId, plot.runtime, () => {
      let n = 0;
      let factor = 1;
      let usedGpu = false;
      const comp = CANVAS_BLEND[plot.style.blend];
      if (comp !== 'source-over') ctx.globalCompositeOperation = comp;
      try {
        switch (plot.kind) {
          case 'implicit': {
            if (opts.mode === 'gpu' && plot.gpuShader && typeof ctx.drawImage === 'function') {
              try {
                gpu ??= new ShaderRenderer();
                if (gpu.available) {
                  const dw = Math.max(1, Math.round(width * opts.dpr));
                  const dh = Math.max(1, Math.round(height * opts.dpr));
                  const canvas = gpu.draw(plot.gpuShader, {
                    width: dw,
                    height: dh,
                    cx: view.cx,
                    cy: view.cy,
                    scale: view.scale * opts.dpr,
                    t: opts.t,
                    bg: [0, 0, 0],
                    dpr: opts.dpr,
                    textures,
                  });
                  ctx.drawImage(canvas, 0, 0, width, height);
                  n = dw * dh;
                  usedGpu = true;
                  break;
                }
              } catch {
                // WebGL2 が失敗した式だけ CPU 区間演算へフォールバックする
              }
            }
            const r = drawImplicit(ctx, width, height, view, resolvePlotStyle(plot, NaN, NaN, []), step, tolerance);
            n = r.evals;
            // 区間演算は1演算あたり通常の数倍重いので、目安として4倍で数える
            factor = 4;
            if (r.truncated) stats.warnings.set(plot.rowId, '計算が多すぎるため、途中までしか描けませんでした（解像度を粗くすると最後まで描けます）');
            break;
          }
          case 'explicit-y':
            n = drawExplicitY(ctx, width, height, view, resolvePlotStyle(plot, NaN, NaN, []), step);
            break;
          case 'explicit-x':
            n = drawExplicitX(ctx, width, height, view, resolvePlotStyle(plot, NaN, NaN, []), step);
            break;
          case 'parametric':
            n = drawParametric(ctx, width, height, view, plot, step, opts);
            break;
          case 'parametric-region':
            n = drawParametricRegion(
              ctx,
              width,
              height,
              view,
              resolvePlotStyle(plot, NaN, NaN, plot.ranges.map((r) => r.loFn(NaN, NaN, []))),
              opts,
            );
            break;
          case 'point':
            n = drawPoint(ctx, width, height, view, plot);
            break;
          case 'point-cloud': {
            const r = drawPointCloud(ctx, width, height, view, plot, opts);
            n = r.evals;
            usedGpu = r.gpu;
            break;
          }
          case 'explicit-batch':
            n = drawExplicitBatch(ctx, width, height, view, plot, opts);
            break;
          case 'parametric-batch':
            n = drawParametricBatch(ctx, width, height, view, plot, opts);
            break;
        }
      } finally {
        if (comp !== 'source-over') ctx.globalCompositeOperation = 'source-over';
      }
      addCost(stats, plot.rowId, n, n * Math.max(1, plot.cost) * factor, usedGpu);
    });
  }
}

export function render(
  ctx: Ctx2D,
  width: number,
  height: number,
  view: View,
  program: Program,
  opts: RenderOptions,
): RenderStats {
  const t0 = performance.now();
  counters.calls = 0;
  const graph = opts.graph ?? DEFAULT_GRAPH_STYLE;
  const theme = graphTheme(graph.background === 'auto' ? opts.dark : graph.background === 'dark');
  const stats: RenderStats = {
    samples: 0,
    ops: 0,
    cpuOps: 0,
    ms: 0,
    calls: 0,
    fieldMode: null,
    fieldNote: null,
    warnings: new Map(),
    perRow: new Map(),
  };

  // エラーが出た描画は、その行だけ止めて他の行は描き続ける
  const guard: Guard = (rowId, runtime, f) => {
    try {
      f();
      runtime.error = null;
    } catch (e) {
      const msg = e instanceof RecursionError ? e.message : e instanceof RangeError ? '再帰が深すぎます' : String(e);
      runtime.error = msg;
      stats.warnings.set(rowId, msg);
    }
  };

  // 出力インポートされた別タブの描画と外部サンプラーのテクスチャ準備
  const textures =
    program.tabDeps.length > 0 || program.externalSamplers.size > 0
      ? prepareTextures(program, opts)
      : undefined;

  // 先頭の t 非依存レイヤー（背景 + 静的色マッピング + グリッド + 最初の動く式より前の静的プロット）をキャッシュ可能か判定
  const fieldsStatic = program.fields.every((f) => !f.animated);
  let staticPlotCount = 0;
  if (fieldsStatic) {
    while (staticPlotCount < program.plots.length && !program.plots[staticPlotCount].animated) staticPlotCount++;
  }
  const canCacheStatic =
    !opts.transparent &&
    program.tabDeps.length === 0 &&
    program.externalSamplers.size === 0 &&
    program.animated &&
    fieldsStatic &&
    (staticPlotCount > 0 || program.fields.length > 0) &&
    typeof ctx.drawImage === 'function' &&
    (typeof OffscreenCanvas !== 'undefined' || typeof document !== 'undefined');

  if (canCacheStatic) {
    const key = `${width}x${height}@${opts.dpr}|${view.cx},${view.cy},${view.scale}|${opts.step}|${opts.mode}|${theme.bg}|${graph.grid ? 1 : 0}${graph.minorGrid ? 1 : 0}${graph.axes ? 1 : 0}${graph.labels ? 1 : 0}`;
    if (staticCache && staticCache.program === program && staticCache.key === key) {
      ctx.drawImage(staticCache.canvas, 0, 0, width, height);
      stats.fieldMode = staticCache.fieldMode;
      stats.fieldNote = staticCache.fieldNote;
      for (const [k, v] of staticCache.warnings) stats.warnings.set(k, v);
    } else {
      const cw = Math.max(1, Math.round(width * opts.dpr));
      const ch = Math.max(1, Math.round(height * opts.dpr));
      const cacheCanvas = staticCache?.canvas ?? makeCanvas(cw, ch);
      if (cacheCanvas.width !== cw || cacheCanvas.height !== ch) {
        cacheCanvas.width = cw;
        cacheCanvas.height = ch;
      }
      const cctx = cacheCanvas.getContext('2d') as Ctx2D | null;
      if (cctx) {
        if (typeof cctx.setTransform === 'function') cctx.setTransform(opts.dpr, 0, 0, opts.dpr, 0, 0);
        cctx.fillStyle = theme.bg;
        cctx.fillRect(0, 0, width, height);
        if (program.fields.length > 0) drawFields(cctx, width, height, view, program, opts, theme.bg, stats, guard);
        drawGrid(cctx, width, height, view, theme, graph);
        drawPlots(cctx, width, height, view, program.plots, 0, staticPlotCount, opts, program.tolerance, stats, guard);
        staticCache = {
          canvas: cacheCanvas,
          program,
          key,
          fieldMode: stats.fieldMode,
          fieldNote: stats.fieldNote,
          warnings: new Map(stats.warnings),
        };
        ctx.drawImage(cacheCanvas, 0, 0, width, height);
      } else {
        ctx.fillStyle = theme.bg;
        ctx.fillRect(0, 0, width, height);
        if (program.fields.length > 0) drawFields(ctx, width, height, view, program, opts, theme.bg, stats, guard);
        drawGrid(ctx, width, height, view, theme, graph);
        drawPlots(ctx, width, height, view, program.plots, 0, staticPlotCount, opts, program.tolerance, stats, guard);
      }
    }
    drawPlots(ctx, width, height, view, program.plots, staticPlotCount, program.plots.length, opts, program.tolerance, stats, guard);
  } else {
    if (opts.transparent) {
      ctx.clearRect(0, 0, width, height);
    } else {
      ctx.fillStyle = theme.bg;
      ctx.fillRect(0, 0, width, height);
    }
    if (program.fields.length > 0) drawFields(ctx, width, height, view, program, opts, theme.bg, stats, guard, textures);
    drawGrid(ctx, width, height, view, theme, graph);
    drawPlots(ctx, width, height, view, program.plots, 0, program.plots.length, opts, program.tolerance, stats, guard, textures);
  }

  // CMYK モード: 描き終わった画面全体を、インクで刷ったときの色に置き換える
  if (graph.colorMode === 'cmyk') {
    const { width: cw, height: ch } = ctx.canvas;
    const img = ctx.getImageData(0, 0, cw, ch);
    proofImage(img.data);
    ctx.putImageData(img, 0, 0);
  }

  for (const [rowId, solver] of program.odeSolvers) {
    const tDiv = solver.divergedAt ?? solver.bwdDivergedAt;
    if (tDiv !== null && !stats.warnings.has(rowId)) {
      stats.warnings.set(rowId, `ODE が t ≈ ${parseFloat(tDiv.toPrecision(4))} で発散・未定義に到達しました`);
    }
  }

  stats.calls = counters.calls;
  stats.ms = performance.now() - t0;
  return stats;
}

const SVG_BLEND: Record<BlendMode, string> = {
  normal: '',
  add: 'plus-lighter',
  multiply: 'multiply',
  screen: 'screen',
  difference: 'difference',
};

const r2 = (v: number) => Math.round(v * 100) / 100;

// ベクター図形（陽関数・媒介変数・点・陰関数の線と領域・グリッド）を SVG 文字列として書き出す
export function renderSvg(
  width: number,
  height: number,
  view: View,
  program: Program,
  opts: { step: number; dark: boolean; t: number; graph?: GraphStyle; transparent?: boolean },
): string {
  const savedT = clock.t;
  clock.t = opts.t;
  try {
    const graph = opts.graph ?? DEFAULT_GRAPH_STYLE;
    const theme = graphTheme(graph.background === 'auto' ? opts.dark : graph.background === 'dark');
    const out: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    ];
    if (!opts.transparent) {
      out.push(`  <rect width="100%" height="100%" fill="${theme.bg}" />`);
    }

    // グリッド・軸
    const xMin = view.cx - width / 2 / view.scale;
    const xMax = view.cx + width / 2 / view.scale;
    const yMin = view.cy - height / 2 / view.scale;
    const yMax = view.cy + height / 2 / view.scale;
    const toPxX = (x: number) => width / 2 + (x - view.cx) * view.scale;
    const toPxY = (y: number) => height / 2 - (y - view.cy) * view.scale;
    const major = gridStep(view.scale);
    if (graph.grid) {
      const gridLines: string[] = [];
      for (let x = Math.ceil(xMin / major) * major; x <= xMax; x += major) {
        const px = r2(toPxX(x));
        gridLines.push(`M${px} 0V${height}`);
      }
      for (let y = Math.ceil(yMin / major) * major; y <= yMax; y += major) {
        const py = r2(toPxY(y));
        gridLines.push(`M0 ${py}H${width}`);
      }
      if (gridLines.length > 0) {
        out.push(`  <path d="${gridLines.join('')}" stroke="${theme.major}" stroke-width="1" fill="none" />`);
      }
    }
    if (graph.axes) {
      const ax: string[] = [];
      const x0 = toPxX(0);
      const y0 = toPxY(0);
      if (x0 >= 0 && x0 <= width) ax.push(`M${r2(x0)} 0V${height}`);
      if (y0 >= 0 && y0 <= height) ax.push(`M0 ${r2(y0)}H${width}`);
      if (ax.length > 0) out.push(`  <path d="${ax.join('')}" stroke="${theme.axis}" stroke-width="1.5" fill="none" />`);
    }

    const step = Math.max(opts.step, 1);
    const jumpY = height * 1.5;
    const jumpX = width * 1.5;
    const jumpMax = Math.max(width, height);
    const noArgs: number[] = [];

    const strokeAttrs = (color: string, style: Style) => {
      const dash = dashPattern(style.dash, style.width);
      const blend = SVG_BLEND[style.blend];
      return (
        `stroke="${color}" stroke-width="${r2(style.width)}" stroke-linecap="round" stroke-linejoin="round" fill="none"` +
        (style.opacity < 1 ? ` stroke-opacity="${r2(style.opacity)}"` : '') +
        (dash.length ? ` stroke-dasharray="${dash.map(r2).join(' ')}"` : '') +
        (blend ? ` style="mix-blend-mode:${blend}"` : '')
      );
    };

    const emitPath = (d: string, color: string, style: Style) => {
      if (d) out.push(`  <path d="${d}" ${strokeAttrs(color, style)} />`);
    };

    const emitPoint = (px: number, py: number, color: string, style: Style) => {
      const r = style.pointSize;
      const blend = SVG_BLEND[style.blend];
      const op = style.opacity < 1 ? ` opacity="${r2(style.opacity)}"` : '';
      const st = blend ? ` style="mix-blend-mode:${blend}"` : '';
      const lw = r2(Math.max(1.5, r / 2.5));
      switch (style.pointShape) {
        case 'circle':
          out.push(`  <circle cx="${r2(px)}" cy="${r2(py)}" r="${r2(r)}" fill="${color}"${op}${st} />`);
          break;
        case 'ring':
          out.push(`  <circle cx="${r2(px)}" cy="${r2(py)}" r="${r2(r)}" fill="none" stroke="${color}" stroke-width="${lw}"${op}${st} />`);
          break;
        case 'square':
          out.push(`  <rect x="${r2(px - r)}" y="${r2(py - r)}" width="${r2(r * 2)}" height="${r2(r * 2)}" fill="${color}"${op}${st} />`);
          break;
        case 'cross':
          out.push(
            `  <path d="M${r2(px - r)} ${r2(py - r)}L${r2(px + r)} ${r2(py + r)}M${r2(px + r)} ${r2(py - r)}L${r2(px - r)} ${r2(py + r)}" stroke="${color}" stroke-width="${lw}" fill="none"${op}${st} />`,
          );
          break;
      }
    };

    for (const plot of program.plots) {
      try {
        switch (plot.kind) {
          case 'explicit-y':
          case 'explicit-x': {
            if (plot.style.lineHidden || plot.style.width <= 0 || plot.style.opacity <= 0) break;
            const isY = plot.kind === 'explicit-y';
            const primary = isY ? width : height;
            const jump = isY ? jumpY : jumpX;
            const parts: string[] = [];
            let hasPrev = false;
            let prev = 0;
            for (let p = 0; p <= primary; p += step) {
              const v = isY
                ? toPxY(plot.fn(view.cx + (p - width / 2) / view.scale, NaN, noArgs))
                : toPxX(plot.fn(NaN, view.cy - (p - height / 2) / view.scale, noArgs));
              if (!Number.isFinite(v)) {
                hasPrev = false;
                continue;
              }
              const q = clampPx(v, isY ? height : width);
              const x = isY ? p : q;
              const y = isY ? q : p;
              parts.push(!hasPrev || Math.abs(q - prev) > jump ? `M${r2(x)} ${r2(y)}` : `L${r2(x)} ${r2(y)}`);
              prev = q;
              hasPrev = true;
            }
            emitPath(parts.join(''), plot.color, plot.style);
            break;
          }
          case 'explicit-batch': {
            if (plot.style.lineHidden || plot.style.width <= 0 || plot.style.opacity <= 0) break;
            const isY = plot.axis === 'y';
            const primary = isY ? width : height;
            const jump = isY ? jumpY : jumpX;
            const parts: string[] = [];
            const args = new Array<number>(plot.forStride);
            for (let i = 0; i < plot.count; i++) {
              for (let k = 0; k < plot.forStride; k++) args[k] = plot.forValues[i * plot.forStride + k];
              let hasPrev = false;
              let prev = 0;
              for (let p = 0; p <= primary; p += step) {
                const v = isY
                  ? toPxY(plot.fn(view.cx + (p - width / 2) / view.scale, NaN, args))
                  : toPxX(plot.fn(NaN, view.cy - (p - height / 2) / view.scale, args));
                if (!Number.isFinite(v)) {
                  hasPrev = false;
                  continue;
                }
                const q = clampPx(v, isY ? height : width);
                const x = isY ? p : q;
                const y = isY ? q : p;
                parts.push(!hasPrev || Math.abs(q - prev) > jump ? `M${r2(x)} ${r2(y)}` : `L${r2(x)} ${r2(y)}`);
                prev = q;
                hasPrev = true;
              }
            }
            emitPath(parts.join(''), plot.color, plot.style);
            break;
          }
          case 'parametric': {
            if (plot.style.lineHidden || plot.style.width <= 0 || plot.style.opacity <= 0) break;
            const parts: string[] = [];
            let lx = NaN;
            let ly = NaN;
            sampleParametricSegments(width, height, view, plot, step, (x0, y0, x1, y1) => {
              if (x0 !== lx || y0 !== ly) parts.push(`M${r2(x0)} ${r2(y0)}`);
              parts.push(`L${r2(x1)} ${r2(y1)}`);
              lx = x1;
              ly = y1;
            });
            emitPath(parts.join(''), plot.color, plot.style);
            break;
          }
          case 'parametric-batch': {
            if (plot.style.lineHidden || plot.style.width <= 0 || plot.style.opacity <= 0) break;
            const parts: string[] = [];
            const rArgs = new Array<number>(plot.forStride);
            const fArgs = new Array<number>(plot.forStride + 1);
            const segs = 96;
            for (let i = 0; i < plot.count; i++) {
              for (let k = 0; k < plot.forStride; k++) {
                const v = plot.forValues[i * plot.forStride + k];
                rArgs[k] = v;
                fArgs[k + 1] = v;
              }
              const lo = plot.loFn(NaN, NaN, rArgs);
              const hi = plot.hiFn(NaN, NaN, rArgs);
              if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) continue;
              let hasPrev = false;
              let px = 0;
              let py = 0;
              for (let s = 0; s <= segs; s++) {
                fArgs[0] = lo + ((hi - lo) * s) / segs;
                const x = plot.fns[0](NaN, NaN, fArgs);
                const y = plot.fns[1](NaN, NaN, fArgs);
                if (!Number.isFinite(x) || !Number.isFinite(y)) {
                  hasPrev = false;
                  continue;
                }
                const cx = clampPx(toPxX(x), width);
                const cy = clampPx(toPxY(y), height);
                parts.push(!hasPrev || Math.hypot(cx - px, cy - py) > jumpMax ? `M${r2(cx)} ${r2(cy)}` : `L${r2(cx)} ${r2(cy)}`);
                px = cx;
                py = cy;
                hasPrev = true;
              }
            }
            emitPath(parts.join(''), plot.color, plot.style);
            break;
          }
          case 'point': {
            if (plot.style.pointSize <= 0 || plot.style.opacity <= 0) break;
            const x = plot.fns[0]?.(NaN, NaN, noArgs);
            const y = plot.fns[1]?.(NaN, NaN, noArgs);
            if (Number.isFinite(x) && Number.isFinite(y)) emitPoint(toPxX(x), toPxY(y), plot.color, plot.style);
            break;
          }
          case 'point-cloud': {
            if (plot.style.pointSize <= 0 || plot.style.opacity <= 0) break;
            const args = new Array<number>(plot.forStride);
            const cap = Math.min(plot.count, 50_000);
            for (let i = 0; i < cap; i++) {
              for (let k = 0; k < plot.forStride; k++) args[k] = plot.forValues[i * plot.forStride + k];
              const x = plot.fns[0](NaN, NaN, args);
              const y = plot.fns[1](NaN, NaN, args);
              if (Number.isFinite(x) && Number.isFinite(y)) emitPoint(toPxX(x), toPxY(y), plot.color, plot.style);
            }
            break;
          }
          case 'implicit': {
            // 陰関数・不等式の境界をマーチングスクエアで SVG パス化
            if (plot.style.lineHidden || plot.style.width <= 0 || plot.style.opacity <= 0) break;
            const cell = Math.max(step * 2, 4);
            const nx = Math.ceil(width / cell);
            const ny = Math.ceil(height / cell);
            const segs: number[] = [];
            let sx = 0;
            let sy = 0;
            const collector = {
              moveTo(x: number, y: number) {
                sx = x;
                sy = y;
              },
              lineTo(x: number, y: number) {
                segs.push(sx, sy, x, y);
              },
            };
            for (const c of plot.conds) {
              if (c.rel === '>' || c.isDomain) continue;
              const vals = new Float64Array((nx + 1) * (ny + 1));
              for (let j = 0; j <= ny; j++) {
                const y = view.cy - (j * cell - height / 2) / view.scale;
                for (let i = 0; i <= nx; i++) {
                  const x = view.cx + (i * cell - width / 2) / view.scale;
                  vals[j * (nx + 1) + i] = c.fn(x, y, noArgs);
                }
              }
              for (let j = 0; j < ny; j++) {
                for (let i = 0; i < nx; i++) {
                  const tl = vals[j * (nx + 1) + i];
                  const tr = vals[j * (nx + 1) + i + 1];
                  const br = vals[(j + 1) * (nx + 1) + i + 1];
                  const bl = vals[(j + 1) * (nx + 1) + i];
                  if (!Number.isFinite(tl) || !Number.isFinite(tr) || !Number.isFinite(br) || !Number.isFinite(bl)) continue;
                  const xm = view.cx + ((i + 0.5) * cell - width / 2) / view.scale;
                  const ym = view.cy - ((j + 0.5) * cell - height / 2) / view.scale;
                  const mid = c.fn(xm, ym, noArgs);
                  marchingSquares(collector, i * cell, j * cell, cell, tl, tr, br, bl, mid);
                }
              }
            }
            const chains = stitch(segs);
            const d = chains
              .map((ch) => {
                let s = '';
                for (let k = 0; k < ch.length; k += 2) {
                  s += `${k === 0 ? 'M' : 'L'}${r2(ch[k])} ${r2(ch[k + 1])}`;
                }
                return s;
              })
              .join('');
            emitPath(d, plot.color, plot.style);
            break;
          }
        }
      } catch {
        // 1 行のエラーで SVG 全体を止めない
      }
    }

    out.push('</svg>');
    return out.join('\n');
  } finally {
    clock.t = savedT;
  }
}

// 演算数を合計と行ごとの内訳に足す。for で1行から複数描くときは同じ行にまとめる
function addCost(stats: RenderStats, rowId: string, samples: number, ops: number, gpu: boolean) {
  stats.samples += samples;
  stats.ops += ops;
  if (!gpu) stats.cpuOps += ops;
  const r = stats.perRow.get(rowId) ?? { samples: 0, ops: 0, gpu };
  r.samples += samples;
  r.ops += ops;
  r.gpu = r.gpu && gpu;
  stats.perRow.set(rowId, r);
}

// ---- 色マッピング ----

function drawFields(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  program: Program,
  opts: RenderOptions,
  bgHex: string,
  stats: RenderStats,
  guard: Guard,
  textures?: Map<string, SamplerBuffer>,
) {
  const bg = hexToRgb(bgHex);
  if (opts.mode === 'gpu') {
    if (program.shader) {
      try {
        gpu ??= new ShaderRenderer();
        const dw = Math.round(w * opts.dpr);
        const dh = Math.round(h * opts.dpr);
        const canvas = gpu.draw(program.shader, {
          width: dw,
          height: dh,
          cx: view.cx,
          cy: view.cy,
          scale: view.scale * opts.dpr,
          t: opts.t,
          bg,
          textures,
        });
        ctx.drawImage(canvas, 0, 0, w, h);
        stats.fieldMode = 'gpu';
        for (const f of program.fields) addCost(stats, f.rowId, dw * dh, dw * dh * Math.max(1, f.cost), true);
        return;
      } catch (e) {
        stats.fieldNote = `GPU で描けなかったため CPU で描きました（${e instanceof Error ? e.message : e}）`;
      }
    } else {
      stats.fieldNote = `GPU で描けない式のため CPU で描きました（${program.shaderError}）`;
    }
  }
  stats.fieldMode = 'cpu';
  drawFieldsCpu(ctx, w, h, view, program.fields, opts.step, bg, stats, guard);
}

let fieldCanvas: AnyCanvas | null = null;

function drawFieldsCpu(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  fields: ColorField[],
  step: number,
  bg: [number, number, number],
  stats: RenderStats,
  guard: Guard,
) {
  // CPU は重いので、最低でも 2px 四方を1マスとして計算する
  const cell = Math.max(step, 2);
  const nx = Math.ceil(w / cell);
  const ny = Math.ceil(h / cell);
  const buf = new Float32Array(nx * ny * 4); // 色（RGB）と不透明度
  for (let o = 0; o < buf.length; o += 4) {
    buf[o] = bg[0];
    buf[o + 1] = bg[1];
    buf[o + 2] = bg[2];
    buf[o + 3] = 1;
  }
  const noArgs: number[] = [];

  for (const f of fields) {
    const rgb = hexToRgb(f.color);
    guard(f.rowId, f.runtime, () => {
      const vals = new Array<number>(f.dims);
      for (let j = 0; j < ny; j++) {
        const y = view.cy - ((j + 0.5) * cell - h / 2) / view.scale;
        for (let i = 0; i < nx; i++) {
          const x = view.cx + ((i + 0.5) * cell - w / 2) / view.scale;
          let r: number, g: number, b: number, a0: number;
          if (f.complex) {
            // 複素数は領域彩色（実部と虚部は1回の計算でまとめて求める）
            const [re, im] = f.complex(x, y, noArgs);
            if (re !== re || im !== im) continue;
            [r, g, b] = domainColor(re, im);
            a0 = 1;
          } else {
            let ok = true;
            for (let k = 0; k < f.dims; k++) {
              const v = f.fns[k](x, y, noArgs);
              if (v !== v) ok = false;
              vals[k] = v;
            }
            if (!ok) continue;
            [r, g, b, a0] = fieldColor(f.space, vals, rgb);
          }
          const rawOp = f.opacityFn ? f.opacityFn(x, y, noArgs) : f.opacity;
          const a = a0 * (Number.isFinite(rawOp) ? Math.min(1, Math.max(0, rawOp)) : 0);
          if (a <= 0) continue;
          const o = (j * nx + i) * 4;
          const [nr, ng, nb] = blendRgb(f.blend, buf[o], buf[o + 1], buf[o + 2], r, g, b, a);
          buf[o] = nr;
          buf[o + 1] = ng;
          buf[o + 2] = nb;
        }
      }
      addCost(stats, f.rowId, nx * ny, nx * ny * Math.max(1, f.cost), false);
    });
  }

  const img = new ImageData(nx, ny);
  for (let i = 0; i < nx * ny * 4; i++) img.data[i] = Math.round(buf[i] * 255);
  fieldCanvas ??= makeCanvas(nx, ny);
  fieldCanvas.width = nx;
  fieldCanvas.height = ny;
  (fieldCanvas.getContext('2d') as Ctx2D).putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = cell > 2;
  ctx.drawImage(fieldCanvas, 0, 0, nx * cell, ny * cell);
  ctx.imageSmoothingEnabled = true;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

const hsvToRgb = (h0: number, s0: number, v0: number): [number, number, number] => {
  const h = h0 - Math.floor(h0);
  const s = clamp01(s0);
  const val = clamp01(v0);
  const f = (n: number) => {
    const k = (n + h * 6) % 6;
    return val - val * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)];
};

const hslToRgb = (h0: number, s0: number, l0: number): [number, number, number] => {
  const h = h0 - Math.floor(h0);
  const s = clamp01(s0);
  const l = clamp01(l0);
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h * 12) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
};

// 色空間に応じて式の値を [R, G, B, A]（各 0〜1）に変換する
export function fieldColor(space: ColorSpace, v: number[], rgb: [number, number, number]): [number, number, number, number] {
  const a = v.length >= 4 ? clamp01(v[3]) : 1;
  switch (space) {
    case 'alpha':
      return [rgb[0], rgb[1], rgb[2], clamp01(v[0])];
    case 'gray': {
      const g = clamp01(v[0]);
      return [g, g, g, 1];
    }
    case 'hv':
      return [...hsvToRgb(v[0], 1, v[1]), 1];
    case 'hsv':
      return [...hsvToRgb(v[0], v[1], v[2]), a];
    case 'hsl':
      return [...hslToRgb(v[0], v[1], v[2]), a];
    default:
      return [clamp01(v[0]), clamp01(v[1]), clamp01(v[2]), a];
  }
}

// ---- 格子 ----

// 画面上の目盛り間隔を 1, 2, 5 × 10^k から選ぶ
function gridStep(scale: number): number {
  const target = 100 / scale;
  const pow = Math.pow(10, Math.floor(Math.log10(target)));
  for (const m of [1, 2, 5, 10]) {
    if (m * pow >= target) return m * pow;
  }
  return 10 * pow;
}

function drawGrid(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  theme: { minor: string; major: string; axis: string; label: string },
  graph: GraphStyle,
) {
  const step = gridStep(view.scale);
  const minor = step / 5;
  const toPx = (x: number) => w / 2 + (x - view.cx) * view.scale;
  const toPy = (y: number) => h / 2 - (y - view.cy) * view.scale;
  const xMin = view.cx - w / 2 / view.scale;
  const xMax = view.cx + w / 2 / view.scale;
  const yMin = view.cy - h / 2 / view.scale;
  const yMax = view.cy + h / 2 / view.scale;

  const lines = (s: number, color: string) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = Math.ceil(xMin / s) * s; x <= xMax; x += s) {
      const px = Math.round(toPx(x)) + 0.5;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
    }
    for (let y = Math.ceil(yMin / s) * s; y <= yMax; y += s) {
      const py = Math.round(toPy(y)) + 0.5;
      ctx.moveTo(0, py);
      ctx.lineTo(w, py);
    }
    ctx.stroke();
  };
  if (graph.grid && graph.minorGrid) lines(minor, theme.minor);
  if (graph.grid) lines(step, theme.major);

  // 軸
  const ax = Math.round(toPx(0)) + 0.5;
  const ay = Math.round(toPy(0)) + 0.5;
  if (graph.axes) {
    ctx.strokeStyle = theme.axis;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(ax, 0);
    ctx.lineTo(ax, h);
    ctx.moveTo(0, ay);
    ctx.lineTo(w, ay);
    ctx.stroke();
  }

  // 目盛りの数値。軸が画面外に出たときは端に寄せて表示する
  if (!graph.labels) return;
  ctx.fillStyle = theme.label;
  ctx.font = '12px system-ui, sans-serif';
  const fmt = (v: number) => String(parseFloat(v.toPrecision(10)));
  const labelY = Math.min(Math.max(ay + 4, 4), h - 16);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let x = Math.ceil(xMin / step) * step; x <= xMax; x += step) {
    if (Math.abs(x) < step / 2) continue;
    ctx.fillText(fmt(x), toPx(x), labelY);
  }
  const labelX = Math.min(Math.max(ax - 6, 30), w - 4);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let y = Math.ceil(yMin / step) * step; y <= yMax; y += step) {
    if (Math.abs(y) < step / 2) continue;
    ctx.fillText(fmt(y), labelX, toPy(y));
  }
}

// ---- 陽関数 ----

// 画面外へ極端に飛んだ座標を Canvas が扱える範囲に収める
const clampPx = (v: number, size: number) => Math.min(Math.max(v, -size * 10), size * 11);

// y = f(x) / x = g(y) の共通の適応的サンプリング描画。
// なだらかな区間は粗く飛ばし、曲がりや高周波の振動（sin(x²) 等）・定義域の境界だけサブピクセル精度まで細分化する
function drawExplicit(
  ctx: Ctx2D,
  span: number,
  cross: number,
  plot: ExplicitPlot,
  step: number,
  evalCross: (u: number) => number,
  horizontal: boolean,
): number {
  if (plot.style.lineHidden || plot.style.width <= 0 || plot.style.opacity <= 0) return 0;
  const base = Math.max(step * 4, 4);
  const tol = Math.max(step, 0.5) * 0.45;
  const maxDepth = step > 1.5 ? 3 : 5; // 4px / 2^5 = 0.125px（最大 8 点/px）
  const sampleCap = step > 1.5 ? 6000 : 20000;
  const poleCut = Math.max(step, 1);
  let samples = 0;

  type Pt = { u: number; v: number; ok: boolean };
  const sample = (u: number): Pt => {
    samples++;
    const v = evalCross(u);
    return Number.isFinite(v) ? { u, v, ok: true } : { u, v: NaN, ok: false };
  };

  const offscreen = (a: Pt, b: Pt) => {
    if (!a.ok || !b.ok) return false;
    const m = 64;
    return (a.v < -m && b.v < -m) || (a.v > cross + m && b.v > cross + m);
  };

  const pts: Pt[] = [];
  const subdivide = (a: Pt, b: Pt, depth: number) => {
    if (depth >= maxDepth || samples >= sampleCap || offscreen(a, b)) {
      pts.push(b);
      return;
    }
    const du = b.u - a.u;
    if (!a.ok && !b.ok) {
      if (depth >= 2) {
        pts.push(b);
        return;
      }
      const mid = sample((a.u + b.u) * 0.5);
      if (mid.ok) {
        subdivide(a, mid, depth + 1);
        subdivide(mid, b, depth + 1);
      } else {
        pts.push(b);
      }
      return;
    }
    if (a.ok && b.ok) {
      const dv = Math.abs(b.v - a.v);
      // 1px 以下まで詰めてなお画面サイズ以上跳ぶなら漸近線（tan x など）とみなして打ち切る
      if (dv > cross && du <= poleCut) {
        pts.push(b);
        return;
      }
      // すでにサブピクセルで変化も小さければ十分
      if (du <= step && dv <= tol) {
        pts.push(b);
        return;
      }
    }
    const mid = sample((a.u + b.u) * 0.5);
    let needMore = !a.ok || !b.ok || !mid.ok;
    if (!needMore) {
      const dv = Math.abs(b.v - a.v);
      const linMid = (a.v + b.v) * 0.5;
      const err = Math.abs(mid.v - linMid);
      // 点列の直線からのズレが大きいか、急峻に変化している区間を細分化する
      needMore = err > tol || (dv > Math.max(step * 2, 2) && du > step * 0.5);
    }
    if (needMore) {
      subdivide(a, mid, depth + 1);
      subdivide(mid, b, depth + 1);
    } else {
      pts.push(mid, b);
    }
  };

  let prev = sample(0);
  pts.push(prev);
  for (let u = base; u <= span + base; u += base) {
    const cur = sample(Math.min(u, span));
    subdivide(prev, cur, 0);
    prev = cur;
    if (u >= span) break;
  }

  beginLine(ctx, plot.color, plot.style);
  ctx.beginPath();
  let lastV: number | null = null;
  for (const p of pts) {
    if (!p.ok) {
      lastV = null;
      continue;
    }
    const cv = clampPx(p.v, cross);
    const jump = lastV === null || Math.abs(p.v - lastV) > cross;
    if (horizontal) {
      if (jump) ctx.moveTo(p.u, cv);
      else ctx.lineTo(p.u, cv);
    } else {
      if (jump) ctx.moveTo(cv, p.u);
      else ctx.lineTo(cv, p.u);
    }
    lastV = p.v;
  }
  ctx.stroke();
  endLine(ctx);
  return samples;
}

// y = f(x)
function drawExplicitY(ctx: Ctx2D, w: number, h: number, view: View, plot: ExplicitPlot, step: number): number {
  const f = plot.fn;
  const noArgs: number[] = [];
  return drawExplicit(
    ctx,
    w,
    h,
    plot,
    step,
    (px) => {
      const y = f(view.cx + (px - w / 2) / view.scale, NaN, noArgs);
      return Number.isFinite(y) ? h / 2 - (y - view.cy) * view.scale : NaN;
    },
    true,
  );
}

// x = g(y)
function drawExplicitX(ctx: Ctx2D, w: number, h: number, view: View, plot: ExplicitPlot, step: number): number {
  const f = plot.fn;
  const noArgs: number[] = [];
  return drawExplicit(
    ctx,
    h,
    w,
    plot,
    step,
    (py) => {
      const x = f(NaN, view.cy - (py - h / 2) / view.scale, noArgs);
      return Number.isFinite(x) ? w / 2 + (x - view.cx) * view.scale : NaN;
    },
    false,
  );
}

// ---- 媒介変数表示と点 ----

// 連続する同スタイルの点群をまとめて描く（WebGL2 なら 1 ドローコール、CPU でも 1 パス）
function drawPointBatch(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  plots: PointPlot[],
  start: number,
  end: number,
  opts: RenderOptions,
  stats: RenderStats,
  guard: Guard,
) {
  const first = plots[start];
  const { pointSize: r, pointShape, opacity, blend } = first.style;
  if (r <= 0 || opacity <= 0) return;

  let count = 0;
  const noArgs: number[] = [];
  for (let i = start; i < end; i++) {
    const pl = plots[i];
    guard(pl.rowId, pl.runtime, () => {
      const fx = pl.fns[0];
      const fy = pl.fns[1];
      if (!fx || !fy) return;
      const x = fx(NaN, NaN, noArgs);
      const y = fy(NaN, NaN, noArgs);
      addCost(stats, pl.rowId, 2, 2 * Math.max(1, pl.cost), false);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const buf = ensureVecBuf((count + 1) * 2);
      buf[count * 2] = w / 2 + (x - view.cx) * view.scale;
      buf[count * 2 + 1] = h / 2 - (y - view.cy) * view.scale;
      count++;
    });
  }
  if (count === 0) return;

  const comp = CANVAS_BLEND[blend];
  if (comp !== 'source-over') ctx.globalCompositeOperation = comp;
  try {
    if (opts.mode === 'gpu' && count >= 4 && typeof ctx.drawImage === 'function') {
      vecGpu ??= new VectorGpuRenderer();
      if (vecGpu.available) {
        const dw = Math.max(1, Math.round(w * opts.dpr));
        const dh = Math.max(1, Math.round(h * opts.dpr));
        const canvas = vecGpu.drawPoints(dw, dh, opts.dpr, vecBuf, count, hexToRgb(first.color), opacity, r, pointShape, blend === 'add');
        ctx.drawImage(canvas, 0, 0, w, h);
        return;
      }
    }
    ctx.globalAlpha = opacity;
    ctx.fillStyle = first.color;
    ctx.strokeStyle = first.color;
    ctx.lineWidth = Math.max(1.5, r / 2.5);
    ctx.beginPath();
    for (let k = 0; k < count; k++) {
      const px = vecBuf[k * 2];
      const py = vecBuf[k * 2 + 1];
      switch (pointShape) {
        case 'circle':
        case 'ring':
          ctx.moveTo(px + r, py);
          ctx.arc(px, py, r, 0, Math.PI * 2);
          break;
        case 'square':
          ctx.rect(px - r, py - r, r * 2, r * 2);
          break;
        case 'cross':
          ctx.moveTo(px - r, py - r);
          ctx.lineTo(px + r, py + r);
          ctx.moveTo(px + r, py - r);
          ctx.lineTo(px - r, py + r);
          break;
      }
    }
    if (pointShape === 'circle' || pointShape === 'square') ctx.fill();
    else ctx.stroke();
    ctx.globalAlpha = 1;
  } finally {
    if (comp !== 'source-over') ctx.globalCompositeOperation = 'source-over';
  }
}

// 連続する同スタイルの媒介変数曲線をまとめてサンプリングし、1 回の WebGL2 インスタンス描画で描く
function drawParametricBatchGpu(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  plots: ParametricPlot[],
  start: number,
  end: number,
  opts: RenderOptions,
  stats: RenderStats,
  guard: Guard,
) {
  const first = plots[start];
  let segCount = 0;
  const emitSeg = (x0: number, y0: number, x1: number, y1: number) => {
    const buf = ensureVecBuf((segCount + 1) * 4);
    const o = segCount * 4;
    buf[o] = x0;
    buf[o + 1] = y0;
    buf[o + 2] = x1;
    buf[o + 3] = y1;
    segCount++;
  };
  for (let i = start; i < end; i++) {
    const pl = plots[i];
    guard(pl.rowId, pl.runtime, () => {
      const n = sampleParametricSegments(w, h, view, pl, opts.step, emitSeg, opts.curveSteps);
      addCost(stats, pl.rowId, n, n * Math.max(1, pl.cost), false);
    });
  }
  if (segCount === 0) return;

  const comp = CANVAS_BLEND[first.style.blend];
  if (comp !== 'source-over') ctx.globalCompositeOperation = comp;
  try {
    const dw = Math.max(1, Math.round(w * opts.dpr));
    const dh = Math.max(1, Math.round(h * opts.dpr));
    const canvas = vecGpu!.drawSegments(
      dw,
      dh,
      opts.dpr,
      vecBuf,
      segCount,
      hexToRgb(first.color),
      first.style.opacity,
      first.style.width,
      first.style.blend === 'add',
    );
    ctx.drawImage(canvas, 0, 0, w, h);
  } finally {
    if (comp !== 'source-over') ctx.globalCompositeOperation = 'source-over';
  }
}

function sampleParametricSegments(
  w: number,
  h: number,
  view: View,
  plot: ParametricPlot,
  step: number,
  onSeg: (x0: number, y0: number, x1: number, y1: number, u: number) => void,
  curveSteps?: number,
): number {
  const fx = plot.fns[0];
  const fy = plot.fns[1];
  if (!fx || !fy) return 0;
  const tMin = plot.tMinFn ? plot.tMinFn(NaN, NaN, []) : plot.tMin;
  const tMax = plot.tMaxFn ? plot.tMaxFn(NaN, NaN, []) : plot.tMax;
  if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMin >= tMax) return 0;

  const args = [0];
  const jumpMax = Math.max(w, h);
  const tol = Math.max(step, 0.5) * 0.45;
  const minSeg = Math.max(step, 1);
  const targetSteps = curveSteps ?? 1500;
  const maxDepth = curveSteps !== undefined
    ? (targetSteps >= 10000 ? 7 : targetSteps >= 1000 ? 6 : 4)
    : (step > 1.5 ? 4 : 6);
  let evals = 0;

  let sx = NaN;
  let sy = NaN;
  let sok = false;
  const sample = (t: number) => {
    args[0] = t;
    const x = fx(NaN, NaN, args);
    const y = fy(NaN, NaN, args);
    evals += 2;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      sx = NaN;
      sy = NaN;
      sok = false;
    } else {
      sx = clampPx(w / 2 + (x - view.cx) * view.scale, w);
      sy = clampPx(h / 2 - (y - view.cy) * view.scale, h);
      sok = true;
    }
  };

  let lastX = NaN;
  let lastY = NaN;
  let hasLast = false;
  const emitPt = (px: number, py: number, ok: boolean, u: number) => {
    if (!ok) {
      hasLast = false;
      return;
    }
    if (hasLast && Math.hypot(px - lastX, py - lastY) <= jumpMax) onSeg(lastX, lastY, px, py, u);
    lastX = px;
    lastY = py;
    hasLast = true;
  };

  const m = 64;
  const subdivide = (at: number, ax: number, ay: number, aok: boolean, bt: number, bx: number, by: number, bok: boolean, depth: number) => {
    if (
      depth >= maxDepth ||
      (aok && bok && ((ax < -m && bx < -m) || (ax > w + m && bx > w + m) || (ay < -m && by < -m) || (ay > h + m && by > h + m)))
    ) {
      emitPt(bx, by, bok, bt);
      return;
    }
    if (!aok && !bok) {
      if (depth >= 2) {
        emitPt(bx, by, bok, bt);
        return;
      }
      const mt = (at + bt) * 0.5;
      sample(mt);
      if (sok) {
        const mx = sx, my = sy;
        subdivide(at, ax, ay, false, mt, mx, my, true, depth + 1);
        subdivide(mt, mx, my, true, bt, bx, by, false, depth + 1);
      } else {
        emitPt(bx, by, false, bt);
      }
      return;
    }
    const dx = bx - ax;
    const dy = by - ay;
    const dist = aok && bok ? Math.hypot(dx, dy) : Infinity;
    if (dist <= minSeg) {
      emitPt(bx, by, bok, bt);
      return;
    }
    const mt = (at + bt) * 0.5;
    sample(mt);
    const mx = sx, my = sy, mok = sok;
    let needMore = !aok || !bok || !mok;
    if (!needMore) {
      if (dist > jumpMax) {
        needMore = true;
      } else {
        const cross = Math.abs((mx - ax) * dy - (my - ay) * dx) / dist;
        const off = Math.hypot(mx - (ax + bx) * 0.5, my - (ay + by) * 0.5);
        needMore = cross > tol || off > tol * 4 || dist > 80;
      }
    }
    if (needMore) {
      subdivide(at, ax, ay, aok, mt, mx, my, mok, depth + 1);
      subdivide(mt, mx, my, mok, bt, bx, by, bok, depth + 1);
    } else {
      emitPt(mx, my, mok, mt);
      emitPt(bx, by, bok, bt);
    }
  };

  const n0 = curveSteps !== undefined ? Math.min(2048, Math.max(16, Math.round(targetSteps / 24))) : 64;
  sample(tMin);
  let pt = tMin, px = sx, py = sy, pok = sok;
  emitPt(px, py, pok, tMin);
  for (let i = 1; i <= n0; i++) {
    const ct = tMin + ((tMax - tMin) * i) / n0;
    sample(ct);
    const cx = sx, cy = sy, cok = sok;
    subdivide(pt, px, py, pok, ct, cx, cy, cok, 0);
    pt = ct;
    px = cx;
    py = cy;
    pok = cok;
  }
  return evals;
}

function drawParametric(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  plot: ParametricPlot,
  step: number,
  opts?: RenderOptions,
): number {
  if (plot.style.lineHidden) return 0;
  if (!plot.styleFns) {
    if (plot.style.width <= 0 || plot.style.opacity <= 0) return 0;
    beginLine(ctx, plot.color, plot.style);
    ctx.beginPath();
    let lastX = NaN;
    let lastY = NaN;
    const evals = sampleParametricSegments(w, h, view, plot, step, (x0, y0, x1, y1) => {
      if (x0 !== lastX || y0 !== lastY) ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      lastX = x1;
      lastY = y1;
    }, opts?.curveSteps);
    ctx.stroke();
    endLine(ctx);
    return evals;
  }

  // スタイル変化付きの実線はマイター接合の WebGL2 インスタンス描画で継ぎ目・重なりなく 1 ドローコール描画する
  const useGpu =
    opts !== undefined &&
    opts.mode === 'gpu' &&
    plot.style.dash === 'solid' &&
    vecGpu !== null &&
    vecGpu.available &&
    vecGpu.supportsColoredSegments;
  if (useGpu) {
    const pArg = [0];
    let segCount = 0;
    const dpr = opts.dpr;
    interface StyledPt {
      x: number;
      y: number;
      r: number;
      g: number;
      b: number;
      a: number;
      hw: number;
    }
    let run: StyledPt[] = [];
    const flushRun = () => {
      const n = run.length;
      if (n < 2) {
        run = [];
        return;
      }
      // 各線分の単位法線を求める
      const nx = new Float64Array(n - 1);
      const ny = new Float64Array(n - 1);
      for (let i = 0; i < n - 1; i++) {
        const dx = run[i + 1].x - run[i].x;
        const dy = run[i + 1].y - run[i].y;
        const len = Math.hypot(dx, dy);
        if (len > 1e-4) {
          nx[i] = -dy / len;
          ny[i] = dx / len;
        } else if (i > 0) {
          nx[i] = nx[i - 1];
          ny[i] = ny[i - 1];
        } else {
          nx[i] = 0;
          ny[i] = 1;
        }
      }
      // 隣接線分と共有するマイター法線を出す（急反転のときはスパイク防止で分割）
      const m0x = new Float64Array(n - 1);
      const m0y = new Float64Array(n - 1);
      const m1x = new Float64Array(n - 1);
      const m1y = new Float64Array(n - 1);
      m0x[0] = nx[0];
      m0y[0] = ny[0];
      m1x[n - 2] = nx[n - 2];
      m1y[n - 2] = ny[n - 2];
      for (let i = 1; i < n - 1; i++) {
        const bx = nx[i - 1] + nx[i];
        const by = ny[i - 1] + ny[i];
        const bl = Math.hypot(bx, by);
        if (bl < 0.25) {
          m1x[i - 1] = nx[i - 1];
          m1y[i - 1] = ny[i - 1];
          m0x[i] = nx[i];
          m0y[i] = ny[i];
        } else {
          const ux = bx / bl;
          const uy = by / bl;
          const denom = ux * nx[i] + uy * ny[i];
          const sc = Math.min(2.0, 1.0 / Math.max(0.5, denom));
          const mx = ux * sc;
          const my = uy * sc;
          m1x[i - 1] = mx;
          m1y[i - 1] = my;
          m0x[i] = mx;
          m0y[i] = my;
        }
      }
      for (let i = 0; i < n - 1; i++) {
        const a = run[i];
        const b = run[i + 1];
        const buf = ensureVecBuf((segCount + 1) * 18);
        const o = segCount * 18;
        buf[o] = a.x;
        buf[o + 1] = a.y;
        buf[o + 2] = m0x[i];
        buf[o + 3] = m0y[i];
        buf[o + 4] = a.r;
        buf[o + 5] = a.g;
        buf[o + 6] = a.b;
        buf[o + 7] = a.a;
        buf[o + 8] = a.hw;
        buf[o + 9] = b.x;
        buf[o + 10] = b.y;
        buf[o + 11] = m1x[i];
        buf[o + 12] = m1y[i];
        buf[o + 13] = b.r;
        buf[o + 14] = b.g;
        buf[o + 15] = b.b;
        buf[o + 16] = b.a;
        buf[o + 17] = b.hw;
        segCount++;
      }
      run = [];
    };
    let lastX = NaN;
    let lastY = NaN;
    const evals = sampleParametricSegments(w, h, view, plot, step, (x0, y0, x1, y1, u) => {
      pArg[0] = u;
      const wx = view.cx + (x1 - w / 2) / view.scale;
      const wy = view.cy - (y1 - h / 2) / view.scale;
      const st = evalPlotStyle(plot, wx, wy, pArg);
      if (st.width <= 0 || st.opacity <= 0) {
        flushRun();
        lastX = NaN;
        lastY = NaN;
        return;
      }
      const hw = Math.max(0.5, st.width * dpr * 0.5);
      if (run.length === 0 || x0 !== lastX || y0 !== lastY) {
        flushRun();
        const wx0 = view.cx + (x0 - w / 2) / view.scale;
        const wy0 = view.cy - (y0 - h / 2) / view.scale;
        const st0 = evalPlotStyle(plot, wx0, wy0, pArg);
        run.push({
          x: x0,
          y: y0,
          r: st0.rgb[0],
          g: st0.rgb[1],
          b: st0.rgb[2],
          a: st0.opacity,
          hw: st0.width > 0 ? Math.max(0.5, st0.width * dpr * 0.5) : hw,
        });
      }
      run.push({ x: x1, y: y1, r: st.rgb[0], g: st.rgb[1], b: st.rgb[2], a: st.opacity, hw });
      lastX = x1;
      lastY = y1;
    });
    flushRun();
    if (segCount > 0) {
      const comp = CANVAS_BLEND[plot.style.blend];
      if (comp !== 'source-over') ctx.globalCompositeOperation = comp;
      try {
        const dw = Math.max(1, Math.round(w * dpr));
        const dh = Math.max(1, Math.round(h * dpr));
        const canvas = vecGpu!.drawColoredSegments(dw, dh, dpr, vecBuf, segCount, plot.style.blend === 'add');
        ctx.drawImage(canvas, 0, 0, w, h);
      } finally {
        if (comp !== 'source-over') ctx.globalCompositeOperation = 'source-over';
      }
    }
    return evals;
  }

  // スタイル数式があるときは媒介変数 u を渡して評価し、色・太さ・不透明度が変わる区間で線を引き分ける
  const pArg = [0];
  let hasStroke = false;
  let curKey = '';
  let lastX = NaN;
  let lastY = NaN;
  const flush = () => {
    if (hasStroke) {
      ctx.stroke();
      endLine(ctx);
      hasStroke = false;
    }
  };
  const evals = sampleParametricSegments(w, h, view, plot, step, (x0, y0, x1, y1, u) => {
    pArg[0] = u;
    const wx = view.cx + (x1 - w / 2) / view.scale;
    const wy = view.cy - (y1 - h / 2) / view.scale;
    const st = evalPlotStyle(plot, wx, wy, pArg);
    if (st.width <= 0 || st.opacity <= 0) {
      flush();
      lastX = NaN;
      lastY = NaN;
      return;
    }
    const css = rgbTupleToCss(st.rgb);
    const key = `${css}|${st.width.toFixed(2)}|${st.opacity.toFixed(3)}`;
    if (!hasStroke || key !== curKey) {
      flush();
      beginLine(ctx, css, { ...plot.style, width: st.width, opacity: st.opacity });
      ctx.beginPath();
      hasStroke = true;
      curKey = key;
      lastX = NaN;
      lastY = NaN;
    }
    if (x0 !== lastX || y0 !== lastY) ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    lastX = x1;
    lastY = y1;
  });
  flush();
  return evals;
}

function drawPoint(ctx: Ctx2D, w: number, h: number, view: View, plot: PointPlot): number {
  const fx = plot.fns[0];
  const fy = plot.fns[1];
  if (!fx || !fy) return 0;
  const x = fx(NaN, NaN, []);
  const y = fy(NaN, NaN, []);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return 1;
  const resolved = plot.styleFns ? resolvePlotStyle(plot, x, y, []) : plot;
  const { pointSize: r, pointShape, opacity } = resolved.style;
  if (r <= 0 || opacity <= 0) return 1;
  const px = w / 2 + (x - view.cx) * view.scale;
  const py = h / 2 - (y - view.cy) * view.scale;
  ctx.globalAlpha = opacity;
  ctx.fillStyle = resolved.color;
  ctx.strokeStyle = resolved.color;
  ctx.lineWidth = Math.max(1.5, r / 2.5);
  ctx.beginPath();
  switch (pointShape) {
    case 'circle':
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'ring':
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case 'square':
      ctx.rect(px - r, py - r, r * 2, r * 2);
      ctx.fill();
      break;
    case 'cross':
      ctx.moveTo(px - r, py - r);
      ctx.lineTo(px + r, py + r);
      ctx.moveTo(px + r, py - r);
      ctx.lineTo(px - r, py + r);
      ctx.stroke();
      break;
  }
  ctx.globalAlpha = 1;
  return plot.fns.length;
}

// 行のスタイルを線の描き方に反映する。描き終わったら endLine で戻す
function beginLine(ctx: Ctx2D, color: string, style: Style) {
  ctx.strokeStyle = color;
  ctx.lineWidth = style.width;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.globalAlpha = style.opacity;
  ctx.setLineDash(dashPattern(style.dash, style.width));
}

function endLine(ctx: Ctx2D) {
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  ctx.lineCap = 'butt';
}

// ---- 陰関数・不等式 ----
//
// 区間演算 + 四分木（Tupper 2001 の方式を簡略化したもの）
//
// 画面を大きなマスに分け、各マスで g(X, Y) の区間を計算する。
//   - 条件を「絶対に満たさない」マス → 何も描かない
//   - 「全体が必ず満たす」マス       → 塗る（不等式の内側）
//   - 「どちらとも言えない」マス     → 4分割して調べ直す
// 解像度（step ピクセル）まで分割しても決まらないマスは、
// 誤差の範囲内で条件を満たしうる場所なので「成り立つ」とみなして描く。
// cos x ≥ 1 のように解が線や点しかない式も、これで見落とさずに描ける。
// 0 < y < sin x のような連続した不等式は、すべての条件の判定を組み合わせる。
//
// 許容誤差 eps（メタ情報で設定）を大きくすると、「g = 0」は |g| ≤ eps、
// 「g > 0」「g ≥ 0」は g > −eps、g ≥ −eps として判定する（そのぶん線が太く・領域が広くなる）。

type Verdict = 'no' | 'yes' | 'maybe';

export function judge(g: Iv, rel: ImplicitRel, eps: number): Verdict {
  if (g.def === 0) return 'no';
  switch (rel) {
    case '=':
      if (g.lo > eps || g.hi < -eps) return 'no';
      // マス全体で |g| ≤ eps なら、マス全体が「誤差の範囲で成り立つ」
      return eps > 0 && g.def === 2 && g.lo >= -eps && g.hi <= eps ? 'yes' : 'maybe';
    case '>=':
      if (g.hi < -eps) return 'no';
      return g.def === 2 && g.lo >= -eps ? 'yes' : 'maybe';
    case '>':
      if (g.hi <= -eps) return 'no';
      return g.def === 2 && g.lo > -eps ? 'yes' : 'maybe';
  }
}

// 数値で条件を満たすか（塗る位置の判定用）
function satisfies(v: number, rel: ImplicitRel, eps: number): boolean {
  if (v !== v) return false;
  switch (rel) {
    case '=':
      return Math.abs(v) <= eps;
    case '>=':
      return v >= -eps;
    case '>':
      return v > -eps;
  }
}

// マーチングスクエア法: マスの4隅の値から、g = 0 になる線分を補間して path に足す。
// 隅の並びは 左上 v00、右上 v10、右下 v11、左下 v01。vc は中央の値（鞍点の判定用）。
// 線分を足したら true
export function marchingSquares(
  path: Path2D | { moveTo(x: number, y: number): void; lineTo(x: number, y: number): void },
  px: number,
  py: number,
  s: number,
  v00: number,
  v10: number,
  v11: number,
  v01: number,
  vc: number,
): boolean {
  if (![v00, v10, v11, v01].every(Number.isFinite)) return false;
  const pos = (v: number) => v >= 0;
  // 上・右・下・左の辺で符号が変わる位置（なければ null）
  const cross = (va: number, vb: number, ax: number, ay: number, bx: number, by: number): [number, number] | null => {
    if (pos(va) === pos(vb)) return null;
    const t = va / (va - vb);
    return [ax + (bx - ax) * t, ay + (by - ay) * t];
  };
  const top = cross(v00, v10, px, py, px + s, py);
  const right = cross(v10, v11, px + s, py, px + s, py + s);
  const bottom = cross(v11, v01, px + s, py + s, px, py + s);
  const left = cross(v01, v00, px, py + s, px, py);
  const seg = (a: [number, number] | null, b: [number, number] | null) => {
    if (!a || !b) return;
    path.moveTo(a[0], a[1]);
    path.lineTo(b[0], b[1]);
  };
  const pts = [top, right, bottom, left].filter((p) => p !== null);
  if (pts.length === 0) return false;
  if (pts.length === 4) {
    // 鞍点: 中央の符号が左上と同じなら、右上と左下の隅を囲むようにつなぐ
    if (pos(vc) === pos(v00)) {
      seg(top, right);
      seg(bottom, left);
    } else {
      seg(top, left);
      seg(right, bottom);
    }
    return true;
  }
  seg(pts[0], pts[1]);
  return true;
}

// 1回の描画で評価する回数の上限（激しく振動する式で固まらないように）。
// 画像が大きいほど必要な回数も増えるので、一番細かいマス1つあたりの回数で決める（小さい画面でも最低この回数）。
// 固定の上限だと、大きく書き出したときに上から途中までしか描けなかった
const IMPLICIT_BUDGET = 3_000_000;
const IMPLICIT_BUDGET_PER_CELL = 16;

function drawImplicit(
  ctx: Ctx2D,
  w: number,
  h: number,
  view: View,
  plot: ImplicitPlot,
  step: number,
  eps: number,
): { evals: number; truncated: boolean } {
  // 完全に透明な陰関数・不等式は計算ごとスキップする
  if (plot.style.opacity <= 0 && plot.style.fillOpacity <= 0) {
    return { evals: 0, truncated: false };
  }
  const conds = plot.conds;
  const budget = Math.max(IMPLICIT_BUDGET, IMPLICIT_BUDGET_PER_CELL * Math.ceil(w / step) * Math.ceil(h / step));
  // 許容誤差 0 の等式は「線」、不等式と許容誤差つきの等式（|g| ≤ eps の帯）は「領域」として描く
  const isCurve = (c: ImplicitPlot['conds'][number]) => c.rel === '=' && eps === 0;
  const allRegion = !conds.some(isCurve);
  // 等式だけの式で「必ず成り立つ」マスは、許容誤差の帯としての線なので、薄くせずに塗る
  const onlyEquations = conds.every((c) => c.rel === '=');
  const noArgs: Iv[] = [];
  const noNum: number[] = [];
  const toX = (px: number) => view.cx + (px - w / 2) / view.scale;
  const toY = (py: number) => view.cy - (py - h / 2) / view.scale;
  const inside = new Path2D(); // 塗り（領域の内側）
  const lines = segmentCollector(); // 細い線（マーチングスクエアの線分）
  const dots = new Path2D(); // 接するだけの解（cos x ≥ 1 など）の点
  const dotSize = Math.max(1.5, plot.style.width * 0.6);
  let evals = 0;

  // マス全体の判定（区間演算）。絶対に満たさなければ null
  const cellVerdict = (px: number, py: number, size: number): { verdict: Verdict; cont: boolean } | null => {
    const X = range(toX(px), toX(px + size));
    const Y = range(toY(py + size), toY(py));
    let verdict: Verdict = 'yes';
    let cont = true;
    for (const c of conds) {
      const v = c.g(X, Y, noArgs);
      evals++;
      const j = judge(v, c.rel, eps);
      if (j === 'no') return null;
      if (j === 'maybe') {
        verdict = 'maybe';
        cont = cont && v.cont;
      }
    }
    return { verdict, cont };
  };

  // 符号が変わらないのに区間演算では「かもしれない」マス。
  // g が 0 に接するだけの解（|h| = 0、cos x ≥ 1 など）か、区間演算の見積もりが広かっただけ。
  // 4隅と中央の数値から「条件を満たす場所までの距離」を |g| ÷（g の変化の速さ）で見積もり、
  // マスの中にありそうなときだけ点を打つ。V 字型（|h|）や放物線型（cos x − 1）の解もこれで拾える。
  // （区間演算でさらに細かく調べる方法は、f(8x) のように見積もりが広い式では絞り込めず、計算も重かった）
  const touch = (px: number, py: number, size: number, corners: number[][], center: number[]) => {
    // 隅と中央の位置（ピクセル）
    const pos: [number, number][] = [
      [px, py],
      [px + size, py],
      [px + size, py + size],
      [px, py + size],
      [px + size / 2, py + size / 2],
    ];
    // 点同士の組（4辺と、中央と各隅）と、その距離
    const pairs: [number, number, number][] = [
      [0, 1, size],
      [1, 2, size],
      [2, 3, size],
      [3, 0, size],
      ...[0, 1, 2, 3].map((k) => [4, k, size * Math.SQRT1_2] as [number, number, number]),
    ];
    // 条件を満たすまでの不足分（0 なら満たしている）
    const deficit = (v: number, rel: ImplicitRel) =>
      rel === '=' ? Math.max(0, Math.abs(v) - eps) : Math.max(0, -(v + eps));
    const score = [0, 0, 0, 0, 0];
    for (let i = 0; i < conds.length; i++) {
      const vals = [...corners[i], center[i]];
      // g の変化の速さ（1ピクセルあたり）の見積もり
      let rate = 0;
      for (const [a, b, d] of pairs) {
        if (Number.isFinite(vals[a]) && Number.isFinite(vals[b])) rate = Math.max(rate, Math.abs(vals[a] - vals[b]) / d);
      }
      let best = Infinity;
      vals.forEach((v, k) => {
        if (!Number.isFinite(v)) {
          score[k] = Infinity;
          return;
        }
        const def = deficit(v, conds[i].rel);
        best = Math.min(best, def);
        score[k] += rate > 0 ? def / rate : def > 0 ? Infinity : 0;
      });
      // いちばん近い点からでも、マスの半分より遠そうなら、この条件を満たす場所はマスの中にない
      if (!(best <= rate * size * 0.5)) return false;
    }
    // 満たす場所にいちばん近そうな点
    const k = score.indexOf(Math.min(...score));
    if (!Number.isFinite(score[k])) return false;
    // 上の見積もりは「g がなめらか」という前提。z_n(c) のように急に何桁も変わる式では、
    // どこでも「近そう」になって外側一面に点が出てしまう。そこで、その点からニュートン法で
    // 実際に満たす場所へ近づけるか確かめてから打つ
    const at = approach(pos[k][0], pos[k][1], px, py, size, deficit);
    if (!at) return false;
    dots.rect(at[0] - dotSize / 2, at[1] - dotSize / 2, dotSize, dotSize);
    return true;
  };

  // すべての条件の不足分のうち、いちばん大きいもの（0 なら全部満たしている）
  const totalDeficit = (qx: number, qy: number, deficit: (v: number, rel: ImplicitRel) => number) => {
    let d = 0;
    for (const c of conds) {
      const v = c.fn(toX(qx), toY(qy), noNum);
      evals++;
      if (!Number.isFinite(v)) return Infinity;
      d = Math.max(d, deficit(v, c.rel));
    }
    return d;
  };

  // (qx, qy) から不足分が 0 になる方へニュートン法で数歩進む。
  // 満たす場所に着くか、不足分が 1/64 以下に減れば（接する解なら 1 歩で 1/4 ほどになる）、その位置を返す。
  // マスから大きく外れたり、減らなかったりしたら、マスの中に解はないとみて null
  const approach = (
    qx: number,
    qy: number,
    px: number,
    py: number,
    size: number,
    deficit: (v: number, rel: ImplicitRel) => number,
  ): [number, number] | null => {
    const h = size / 8;
    const d0 = totalDeficit(qx, qy, deficit);
    if (d0 === 0) return [qx, qy];
    if (!Number.isFinite(d0)) return null;
    let d = d0;
    for (let step = 0; step < 6; step++) {
      const gx = (totalDeficit(qx + h, qy, deficit) - totalDeficit(qx - h, qy, deficit)) / (2 * h);
      const gy = (totalDeficit(qx, qy + h, deficit) - totalDeficit(qx, qy - h, deficit)) / (2 * h);
      const g2 = gx * gx + gy * gy;
      if (!(g2 > 0) || !Number.isFinite(g2)) return null;
      qx -= (d * gx) / g2;
      qy -= (d * gy) / g2;
      // マスから半分以上はみ出したら、この解はこのマスのものではない
      if (qx < px - size / 2 || qx > px + size * 1.5 || qy < py - size / 2 || qy > py + size * 1.5) return null;
      const next = totalDeficit(qx, qy, deficit);
      if (!(next < d)) return null;
      d = next;
      if (d === 0 || d <= d0 / 64) {
        // 点はマスの中に収める
        return [Math.min(Math.max(qx, px), px + size), Math.min(Math.max(qy, py), py + size)];
      }
    }
    return null;
  };

  // 解像度の大きさのマス。数値で線の位置を計算し、線が引けなければ接する解かどうか調べる
  const finest = (px: number, py: number, size: number) => {
    const [x0, x1] = [toX(px), toX(px + size)];
    const [y0, y1] = [toY(py), toY(py + size)];
    const xc = toX(px + size / 2);
    const yc = toY(py + size / 2);
    const center = conds.map((c) => c.fn(xc, yc, noNum));
    // 各条件の4隅の値（左上・右上・右下・左下）
    const corners = conds.map((c) => [c.fn(x0, y0, noNum), c.fn(x1, y0, noNum), c.fn(x1, y1, noNum), c.fn(x0, y1, noNum)]);
    evals += conds.length * 5;
    const okAt = (vals: number[]) => conds.every((c, i) => satisfies(vals[i], c.rel, eps));
    let drew = false;

    // 中央だけが満たして4隅はどれも満たさないなら、マスより細い解（cos x ≥ 1 の x = 0 など）。
    // 薄い塗りでは見えないので、塗らずに下の touch で点として描く
    const cornerOk = [0, 1, 2, 3].some((k) => okAt(corners.map((v) => v[k])));
    if (allRegion && okAt(center) && cornerOk) {
      inside.rect(px, py, size, size);
      drew = true;
    }
    conds.forEach((c, i) => {
      // 許容誤差つきの等式は帯として塗るだけ、for 条件（定義域マスク）は境界線を引かない
      if ((c.rel === '=' && eps > 0) || c.isDomain) return;
      // 連続した不等式では、他の条件を満たす場所の境界だけを引く
      if (!conds.every((o, j) => j === i || satisfies(center[j], o.rel, eps))) return;
      const [v00, v10, v11, v01] = corners[i];
      if (marchingSquares(lines, px, py, size, v00, v10, v11, v01, center[i])) drew = true;
    });

    if (!drew) touch(px, py, size, corners, center);
  };

  const visit = (px: number, py: number, size: number) => {
    if (evals >= budget) return;
    const r = cellVerdict(px, py, size);
    if (!r) return;
    if (r.verdict === 'yes') {
      inside.rect(px, py, size, size);
      return;
    }
    if (size <= step) {
      if (r.cont) finest(px, py, size);
      // 段差（floor など）や極をまたぐマスでは、線は値が 0 を「飛び越えた」だけかもしれないので引かない。
      // 塗りだけの式は、捨てると段差に沿って隙間ができるので、マスの中央の値で塗るかどうか決める
      else if (allRegion) {
        const xc = toX(px + size / 2);
        const yc = toY(py + size / 2);
        evals += conds.length;
        if (conds.every((c) => satisfies(c.fn(xc, yc, noNum), c.rel, eps))) inside.rect(px, py, size, size);
      }
      return;
    }
    const half = size / 2;
    visit(px, py, half);
    visit(px + half, py, half);
    visit(px, py + half, half);
    visit(px + half, py + half, half);
  };

  // 最初のマスの大きさは step の 2 の累乗倍にして、分割が step ちょうどで止まるようにする
  const tile = step * 64;
  for (let ty = 0; ty < h; ty += tile) {
    for (let tx = 0; tx < w; tx += tile) visit(tx, ty, tile);
  }

  const { style } = plot;
  ctx.fillStyle = plot.color;
  // 許容誤差つきの等式の帯は線の仲間なので線の不透明度、不等式の内側は塗りの濃さ
  const showInside = onlyEquations ? !style.lineHidden && style.opacity > 0 : !style.fillHidden && style.fillOpacity > 0;
  if (showInside) {
    ctx.globalAlpha = onlyEquations ? style.opacity : style.fillOpacity;
    ctx.fill(inside);
  }
  if (!style.lineHidden && style.opacity > 0) {
    ctx.globalAlpha = style.opacity;
    ctx.fill(dots);
  }
  if (!style.lineHidden && style.width > 0 && style.opacity > 0) {
    // マスごとの短い線分を1本の折れ線につなげてから描く（破線・点線の模様が途切れないように）
    beginLine(ctx, plot.color, style);
    const path = new Path2D();
    for (const pts of stitch(lines.segs)) {
      path.moveTo(pts[0], pts[1]);
      for (let k = 2; k < pts.length; k += 2) path.lineTo(pts[k], pts[k + 1]);
    }
    ctx.stroke(path);
    endLine(ctx);
  }
  ctx.globalAlpha = 1;
  return { evals, truncated: evals >= budget };
}

// 線分を集める入れ物（marchingSquares に渡す）
function segmentCollector() {
  const segs: number[] = [];
  let sx = 0;
  let sy = 0;
  return {
    segs,
    moveTo(x: number, y: number) {
      sx = x;
      sy = y;
    },
    lineTo(x: number, y: number) {
      segs.push(sx, sy, x, y);
    },
  };
}

// 端点を共有する線分をつないで折れ線にする。隣り合うマスは同じ辺の上で同じ点を計算するので、端点はぴったり一致する
// 返り値は折れ線ごとの座標の並び [x0, y0, x1, y1, ...]
export function stitch(segs: number[]): number[][] {
  const polylines: number[][] = [];
  const n = segs.length / 4;
  const key = (x: number, y: number) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`;
  // 端点 → その点を端に持つ線分の番号
  const ends = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    for (const k of [key(segs[i * 4], segs[i * 4 + 1]), key(segs[i * 4 + 2], segs[i * 4 + 3])]) {
      const list = ends.get(k);
      if (list) list.push(i);
      else ends.set(k, [i]);
    }
  }
  const used = new Uint8Array(n);
  // 点 (x, y) から、まだ使っていない線分をたどって伸ばす
  const extend = (x: number, y: number, out: number[]) => {
    for (;;) {
      const next = (ends.get(key(x, y)) ?? []).find((j) => !used[j]);
      if (next === undefined) return;
      used[next] = 1;
      const [ax, ay, bx, by] = segs.slice(next * 4, next * 4 + 4);
      [x, y] = key(ax, ay) === key(x, y) ? [bx, by] : [ax, ay];
      out.push(x, y);
    }
  };
  for (let i = 0; i < n; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const [ax, ay, bx, by] = segs.slice(i * 4, i * 4 + 4);
    // 両方向に伸ばして1本にする
    const forward: number[] = [bx, by];
    extend(bx, by, forward);
    const backward: number[] = [];
    extend(ax, ay, backward);
    const pts: number[] = [];
    for (let k = backward.length - 2; k >= 0; k -= 2) pts.push(backward[k], backward[k + 1]);
    pts.push(ax, ay, ...forward);
    polylines.push(pts);
  }
  return polylines;
}
