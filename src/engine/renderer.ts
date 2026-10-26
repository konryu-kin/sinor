// Canvas 2D で格子・軸・グラフを描く。色マッピングは CPU か GPU（シェーダー）で描いて下に敷く。

import { counters, RecursionError } from './compiler';
import { ShaderRenderer } from './gpu';
import { range, type Iv } from './interval';
import { hexToRgb, type ColorField, type ImplicitRel, type Plot, type Program } from './program';

type ImplicitPlot = Extract<Plot, { kind: 'implicit' }>;
type ExplicitPlot = Extract<Plot, { kind: 'explicit-y' | 'explicit-x' }>;
type ParametricPlot = Extract<Plot, { kind: 'parametric' }>;
type PointPlot = Extract<Plot, { kind: 'point' }>;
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
  dark: boolean;
  mode: RenderMode;
  dpr: number;
  t: number;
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
}

export const DEFAULT_VIEW: View = { cx: 0, cy: 0, scale: 50 };

let gpu: ShaderRenderer | null = null;

export function render(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  view: View,
  program: Program,
  opts: RenderOptions,
): RenderStats {
  const t0 = performance.now();
  counters.calls = 0;
  const theme = opts.dark
    ? { bg: '#16181d', minor: '#23262d', major: '#30343c', axis: '#8b919c', label: '#8b919c' }
    : { bg: '#ffffff', minor: '#f0f1f3', major: '#dfe1e5', axis: '#5f6670', label: '#5f6670' };
  const stats: RenderStats = { samples: 0, ops: 0, ms: 0, calls: 0, fieldMode: null, fieldNote: null, warnings: new Map() };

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

  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  if (program.fields.length > 0) drawFields(ctx, width, height, view, program, opts, stats, guard);

  drawGrid(ctx, width, height, view, theme);

  for (const plot of program.plots) {
    guard(plot.rowId, plot.runtime, () => {
      let n = 0;
      let factor = 1;
      switch (plot.kind) {
        case 'implicit':
          n = drawImplicit(ctx, width, height, view, plot, opts.step);
          // 区間演算は1演算あたり通常の数倍重いので、目安として4倍で数える
          factor = 4;
          break;
        case 'explicit-y':
          n = drawExplicitY(ctx, width, height, view, plot, opts.step);
          break;
        case 'explicit-x':
          n = drawExplicitX(ctx, width, height, view, plot, opts.step);
          break;
        case 'parametric':
          n = drawParametric(ctx, width, height, view, plot, program.axes, opts.step);
          break;
        case 'point':
          n = drawPoint(ctx, width, height, view, plot, program.axes);
          break;
      }
      stats.samples += n;
      stats.ops += n * Math.max(1, plot.cost) * factor;
    });
  }

  stats.calls = counters.calls;
  stats.ms = performance.now() - t0;
  return stats;
}

// ---- 色マッピング ----

function drawFields(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: View,
  program: Program,
  opts: RenderOptions,
  stats: RenderStats,
  guard: Guard,
) {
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
        });
        ctx.drawImage(canvas, 0, 0, w, h);
        stats.fieldMode = 'gpu';
        stats.samples += dw * dh * program.fields.length;
        stats.ops += dw * dh * program.fields.reduce((s, f) => s + Math.max(1, f.cost), 0);
        return;
      } catch (e) {
        stats.fieldNote = `GPU で描けなかったため CPU で描きました（${e instanceof Error ? e.message : e}）`;
      }
    } else {
      stats.fieldNote = `GPU で描けない式のため CPU で描きました（${program.shaderError}）`;
    }
  }
  stats.fieldMode = 'cpu';
  drawFieldsCpu(ctx, w, h, view, program.fields, opts.step, stats, guard);
}

let fieldCanvas: HTMLCanvasElement | null = null;

function drawFieldsCpu(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: View,
  fields: ColorField[],
  step: number,
  stats: RenderStats,
  guard: Guard,
) {
  // CPU は重いので、最低でも 2px 四方を1マスとして計算する
  const cell = Math.max(step, 2);
  const nx = Math.ceil(w / cell);
  const ny = Math.ceil(h / cell);
  const buf = new Float32Array(nx * ny * 4); // 色（RGB）と不透明度
  const noArgs: number[] = [];

  for (const f of fields) {
    const rgb = hexToRgb(f.color);
    guard(f.rowId, f.runtime, () => {
      const vals = new Array<number>(f.dims);
      for (let j = 0; j < ny; j++) {
        const y = view.cy - ((j + 0.5) * cell - h / 2) / view.scale;
        for (let i = 0; i < nx; i++) {
          const x = view.cx + ((i + 0.5) * cell - w / 2) / view.scale;
          let ok = true;
          for (let k = 0; k < f.dims; k++) {
            const v = f.fns[k](x, y, noArgs);
            if (v !== v) ok = false;
            vals[k] = v;
          }
          if (!ok) continue;
          const [r, g, b, a] = fieldColor(f.dims, vals, rgb);
          const o = (j * nx + i) * 4;
          // 下の色の上に重ねる（over 合成）
          const da = buf[o + 3];
          const na = a + da * (1 - a);
          if (na <= 0) continue;
          buf[o] = (r * a + buf[o] * da * (1 - a)) / na;
          buf[o + 1] = (g * a + buf[o + 1] * da * (1 - a)) / na;
          buf[o + 2] = (b * a + buf[o + 2] * da * (1 - a)) / na;
          buf[o + 3] = na;
        }
      }
      stats.samples += nx * ny;
      stats.ops += nx * ny * Math.max(1, f.cost);
    });
  }

  const img = new ImageData(nx, ny);
  for (let i = 0; i < nx * ny * 4; i++) img.data[i] = Math.round(buf[i] * 255);
  fieldCanvas ??= document.createElement('canvas');
  fieldCanvas.width = nx;
  fieldCanvas.height = ny;
  fieldCanvas.getContext('2d')!.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = cell > 2;
  ctx.drawImage(fieldCanvas, 0, 0, nx * cell, ny * cell);
  ctx.imageSmoothingEnabled = true;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

// 1成分: 行の色の濃淡、2成分: (色相, 明るさ)、3成分: (R, G, B)
export function fieldColor(dims: number, v: number[], rgb: [number, number, number]): [number, number, number, number] {
  if (dims === 1) return [rgb[0], rgb[1], rgb[2], clamp01(v[0])];
  if (dims === 2) {
    const h = v[0] - Math.floor(v[0]);
    const val = clamp01(v[1]);
    const f = (n: number) => {
      const k = (n + h * 6) % 6;
      return val - val * Math.max(0, Math.min(k, 4 - k, 1));
    };
    return [f(5), f(3), f(1), 1];
  }
  return [clamp01(v[0]), clamp01(v[1]), clamp01(v[2]), 1];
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
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: View,
  theme: { minor: string; major: string; axis: string; label: string },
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
  lines(minor, theme.minor);
  lines(step, theme.major);

  // 軸
  const ax = Math.round(toPx(0)) + 0.5;
  const ay = Math.round(toPy(0)) + 0.5;
  ctx.strokeStyle = theme.axis;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(ax, 0);
  ctx.lineTo(ax, h);
  ctx.moveTo(0, ay);
  ctx.lineTo(w, ay);
  ctx.stroke();

  // 目盛りの数値。軸が画面外に出たときは端に寄せて表示する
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

// y = f(x): 横方向に step ピクセルごとに評価して線でつなぐ
function drawExplicitY(ctx: CanvasRenderingContext2D, w: number, h: number, view: View, plot: ExplicitPlot, step: number): number {
  const f = plot.fn;
  const noArgs: number[] = [];
  ctx.strokeStyle = plot.color;
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  let prev: number | null = null;
  let samples = 0;
  for (let px = 0; px <= w + step; px += step) {
    const x = view.cx + (px - w / 2) / view.scale;
    const y = f(x, NaN, noArgs);
    samples++;
    if (!Number.isFinite(y)) {
      prev = null;
      continue;
    }
    const py = h / 2 - (y - view.cy) * view.scale;
    // 1ステップで画面の高さ以上跳んだら漸近線とみなして線を切る（tan x など）
    if (prev === null || Math.abs(py - prev) > h) ctx.moveTo(px, clampPx(py, h));
    else ctx.lineTo(px, clampPx(py, h));
    prev = py;
  }
  ctx.stroke();
  return samples;
}

// x = g(y): 縦方向に評価する
function drawExplicitX(ctx: CanvasRenderingContext2D, w: number, h: number, view: View, plot: ExplicitPlot, step: number): number {
  const f = plot.fn;
  const noArgs: number[] = [];
  ctx.strokeStyle = plot.color;
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  let prev: number | null = null;
  let samples = 0;
  for (let py = 0; py <= h + step; py += step) {
    const y = view.cy - (py - h / 2) / view.scale;
    const x = f(NaN, y, noArgs);
    samples++;
    if (!Number.isFinite(x)) {
      prev = null;
      continue;
    }
    const px = w / 2 + (x - view.cx) * view.scale;
    if (prev === null || Math.abs(px - prev) > w) ctx.moveTo(clampPx(px, w), py);
    else ctx.lineTo(clampPx(px, w), py);
    prev = px;
  }
  ctx.stroke();
  return samples;
}

// ---- 媒介変数表示と点 ----

function drawParametric(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  view: View,
  plot: ParametricPlot,
  axes: [number, number],
  step: number,
): number {
  const fx = plot.fns[axes[0]];
  const fy = plot.fns[axes[1]];
  if (!fx || !fy) return 0;
  const n = Math.round(2000 / Math.max(step, 0.5));
  const args = [0];
  ctx.strokeStyle = plot.color;
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  let prev: [number, number] | null = null;
  for (let i = 0; i <= n; i++) {
    args[0] = plot.tMin + ((plot.tMax - plot.tMin) * i) / n;
    if (plot.mask && Number.isNaN(plot.mask(NaN, NaN, args))) {
      prev = null;
      continue;
    }
    const x = fx(NaN, NaN, args);
    const y = fy(NaN, NaN, args);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      prev = null;
      continue;
    }
    const px = clampPx(w / 2 + (x - view.cx) * view.scale, w);
    const py = clampPx(h / 2 - (y - view.cy) * view.scale, h);
    if (prev === null || Math.hypot(px - prev[0], py - prev[1]) > Math.max(w, h)) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
    prev = [px, py];
  }
  ctx.stroke();
  return (n + 1) * plot.fns.length;
}

function drawPoint(ctx: CanvasRenderingContext2D, w: number, h: number, view: View, plot: PointPlot, axes: [number, number]): number {
  const fx = plot.fns[axes[0]];
  const fy = plot.fns[axes[1]];
  if (!fx || !fy) return 0;
  const x = fx(NaN, NaN, []);
  const y = fy(NaN, NaN, []);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return 1;
  const px = w / 2 + (x - view.cx) * view.scale;
  const py = h / 2 - (y - view.cy) * view.scale;
  ctx.fillStyle = plot.color;
  ctx.beginPath();
  ctx.arc(px, py, 4.5, 0, Math.PI * 2);
  ctx.fill();
  return plot.fns.length;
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

type Verdict = 'no' | 'yes' | 'maybe';

function judge(g: Iv, rel: ImplicitRel): Verdict {
  if (g.def === 0) return 'no';
  switch (rel) {
    case '=':
      return g.lo > 0 || g.hi < 0 ? 'no' : 'maybe';
    case '>=':
      if (g.hi < 0) return 'no';
      return g.def === 2 && g.lo >= 0 ? 'yes' : 'maybe';
    case '>':
      if (g.hi <= 0) return 'no';
      return g.def === 2 && g.lo > 0 ? 'yes' : 'maybe';
  }
}

// 1回の描画で評価する回数の上限（激しく振動する式で固まらないように）
const IMPLICIT_BUDGET = 3_000_000;

function drawImplicit(ctx: CanvasRenderingContext2D, w: number, h: number, view: View, plot: ImplicitPlot, step: number): number {
  const conds = plot.conds;
  const noArgs: Iv[] = [];
  const toX = (px: number) => view.cx + (px - w / 2) / view.scale;
  const toY = (py: number) => view.cy - (py - h / 2) / view.scale;
  // 内側（塗り）と、解像度まで分割しても決まらなかった場所（線）を別々に集めて最後にまとめて描く
  const inside = new Path2D();
  const edge = new Path2D();
  // 線が細くなりすぎないように、最小のマスは 2px 程度に広げて描く
  const pad = Math.max(0, (2 - step) / 2);
  let evals = 0;

  const visit = (px: number, py: number, size: number) => {
    if (evals >= IMPLICIT_BUDGET) return;
    const X = range(toX(px), toX(px + size));
    const Y = range(toY(py + size), toY(py));
    let verdict: Verdict = 'yes';
    let cont = true;
    for (const c of conds) {
      const v = c.g(X, Y, noArgs);
      evals++;
      const j = judge(v, c.rel);
      if (j === 'no') return;
      if (j === 'maybe') {
        verdict = 'maybe';
        cont = cont && v.cont;
      }
    }
    if (verdict === 'yes') {
      inside.rect(px, py, size, size);
      return;
    }
    if (size <= step) {
      // 段差（floor など）や極をまたぐマスは、値が 0 を「飛び越えた」だけかもしれないので描かない
      if (cont) edge.rect(px - pad, py - pad, size + pad * 2, size + pad * 2);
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

  ctx.fillStyle = plot.color;
  ctx.globalAlpha = 0.3;
  ctx.fill(inside);
  ctx.globalAlpha = 1;
  ctx.fill(edge);
  return evals;
}
