// Canvas 2D で格子・軸・グラフを描く。

import { range, type Iv } from './interval';
import type { Plot } from './program';

type ImplicitPlot = Extract<Plot, { kind: 'implicit' }>;
type ExplicitPlot = Exclude<Plot, ImplicitPlot>;

export interface View {
  // 画面中央の数学座標
  cx: number;
  cy: number;
  // 1単位あたりのピクセル数
  scale: number;
}

export interface RenderOptions {
  // 何ピクセルごとに式を評価するか（小さいほど精細で重い）
  step: number;
  dark: boolean;
}

export interface RenderStats {
  samples: number;
  ops: number;
  ms: number;
}

export const DEFAULT_VIEW: View = { cx: 0, cy: 0, scale: 50 };

export function render(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  view: View,
  plots: Plot[],
  opts: RenderOptions,
): RenderStats {
  const t0 = performance.now();
  const theme = opts.dark
    ? { bg: '#16181d', minor: '#23262d', major: '#30343c', axis: '#8b919c', label: '#8b919c' }
    : { bg: '#ffffff', minor: '#f0f1f3', major: '#dfe1e5', axis: '#5f6670', label: '#5f6670' };

  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);
  drawGrid(ctx, width, height, view, theme);

  let samples = 0;
  let ops = 0;
  for (const plot of plots) {
    if (plot.kind === 'implicit') {
      const n = drawImplicit(ctx, width, height, view, plot, opts.step);
      samples += n;
      // 区間演算は1演算あたり通常の数倍重いので、目安として4倍で数える
      ops += n * Math.max(1, plot.cost) * 4;
      continue;
    }
    const n = plot.kind === 'explicit-y'
      ? drawExplicitY(ctx, width, height, view, plot, opts.step)
      : drawExplicitX(ctx, width, height, view, plot, opts.step);
    samples += n;
    ops += n * Math.max(1, plot.cost);
  }

  return { samples, ops, ms: performance.now() - t0 };
}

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

// 陰関数・不等式: 区間演算 + 四分木（Tupper 2001 の方式を簡略化したもの）
//
// 画面を大きなマスに分け、各マスで g(X, Y) の区間を計算する。
//   - 条件を「絶対に満たさない」マス → 何も描かない
//   - 「全体が必ず満たす」マス       → 塗る（不等式の内側）
//   - 「どちらとも言えない」マス     → 4分割して調べ直す
// 解像度（step ピクセル）まで分割しても決まらないマスは、
// 誤差の範囲内で条件を満たしうる場所なので「成り立つ」とみなして描く。
// cos x ≥ 1 のように解が線や点しかない式も、これで見落とさずに描ける。

type Verdict = 'no' | 'yes' | 'maybe';

function judge(g: Iv, rel: ImplicitPlot['rel']): Verdict {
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
  const g = plot.g;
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
    const v = g(X, Y, noArgs);
    evals++;
    const verdict = judge(v, plot.rel);
    if (verdict === 'no') return;
    if (verdict === 'yes') {
      inside.rect(px, py, size, size);
      return;
    }
    if (size <= step) {
      // 段差（floor など）や極をまたぐマスは、値が 0 を「飛び越えた」だけかもしれないので描かない
      if (v.cont) edge.rect(px - pad, py - pad, size + pad * 2, size + pad * 2);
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
