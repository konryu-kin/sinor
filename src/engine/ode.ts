// 1 階常微分方程式（ODE）の同時 RK4 ソルバーと軌道キャッシュ。
// 単一状態（dS/dt = …, S(0) = …）および連立系（du/dt = v, dv/dt = -u, u(0) = 1, v(0) = 0）を
// 固定長の Float64Array にフラット化して積分する。
// - 再生中の前進は末尾から Δt 分だけ継ぎ足す O(1)
// - 軌道曲線 P(s) for 0 ≤ s ≤ 40 はキャッシュからの補間読み出し O(N)
// - 負方向 t < t_0 や動画書き出し時の決定的な再現に対応
// - 10,000 要素以上の大規模状態ではチェックポイント間引きに自動切替
// - 発散・NaN 到達時は到達時刻を記録して O(1) で打ち切る

import type { Node } from './ast';
import type { Evaluator } from './compiler';

export const DEFAULT_ODE_DT = 1 / 120;
export const MAX_ODE_STEPS = 200_000;
const LARGE_STATE_THRESHOLD = 10_000;
const CHECKPOINT_STRIDE = 32;

export interface OdeVarSpec {
  name: string;
  rhs: Node;
  t0Node: Node;
  initNode: Node;
  rowId: string;
}

export interface OdeSystemSpec {
  rowId: string;
  vars: OdeVarSpec[];
}

export interface OdeBinding {
  solver: OdeSolver;
  offset: number;
  returnShape: number;
  usesLiveInput: boolean;
}

// ODE の右辺に書かれた状態参照 S(t) を変数参照 S にそろえる（dS/dt = A S と dS/dt = A S(t) の両方を許可）
export function rewriteOdeStateCalls(node: Node, stateNames: ReadonlySet<string>, indepVar = 't'): Node {
  const r = (n: Node): Node => rewriteOdeStateCalls(n, stateNames, indepVar);
  switch (node.k) {
    case 'num':
    case 'var':
      return node;
    case 'neg':
      return { k: 'neg', a: r(node.a) };
    case 'bin':
      return { ...node, a: r(node.a), b: r(node.b) };
    case 'call':
      return { ...node, args: node.args.map(r) };
    case 'apply': {
      if (!node.sub && node.args && stateNames.has(node.name)) {
        // S(t) → S（現在の状態変数参照）
        if (node.args.length === 1 && node.args[0].k === 'var' && node.args[0].name === indepVar) {
          return { k: 'var', name: node.name };
        }
        // u(28 - w) → u * (28 - w)（ODE 右辺での暗黙の掛け算）
        const args = node.args.map(r);
        return { k: 'bin', op: '*', a: { k: 'var', name: node.name }, b: args.length === 1 ? args[0] : { k: 'tuple', items: args } };
      }
      return { ...node, sub: node.sub?.map(r) ?? null, args: node.args?.map(r) ?? null };
    }
    case 'piecewise':
      return {
        ...node,
        branches: node.branches.map((b) => ({
          cond: { items: b.cond.items.map(r), ops: b.cond.ops },
          value: r(b.value),
        })),
        otherwise: node.otherwise ? r(node.otherwise) : null,
      };
    case 'tuple':
      return { k: 'tuple', items: node.items.map(r) };
    case 'member':
      return node.at ? { ...node, a: r(node.a), at: r(node.at) } : { ...node, a: r(node.a) };
    case 'bigop':
    case 'integral':
      return {
        ...node,
        lo: r(node.lo),
        hi: r(node.hi),
        body: node.v === indepVar || stateNames.has(node.v) ? node.body : r(node.body),
      };
    case 'deriv':
      return {
        ...node,
        body: r(node.body),
        at: node.at ? r(node.at) : null,
        ...(node.order ? { order: r(node.order) } : {}),
      };
    case 'lambda':
      return { ...node, body: r(node.body) };
    case 'compose':
      return { ...node, f: r(node.f), g: r(node.g) };
    case 'callExpr':
      return { ...node, callee: r(node.callee), args: node.args.map(r) };
    case 'matrix':
      return { k: 'matrix', rows: node.rows.map((row) => row.map(r)) };
    case 'transpose':
      return { ...node, a: r(node.a) };
    case 'matIndex':
      return { k: 'matIndex', a: r(node.a), row: r(node.row), col: r(node.col) };
  }
}

class StateHistory {
  private buf: Float64Array;
  private cap: number;
  count = 0;

  constructor(private readonly dim: number, initialCap = 256) {
    this.cap = Math.max(16, initialCap);
    this.buf = new Float64Array(this.cap * dim);
  }

  push(state: Float64Array): void {
    if (this.count >= this.cap) {
      this.cap *= 2;
      const next = new Float64Array(this.cap * this.dim);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf.set(state, this.count * this.dim);
    this.count++;
  }

  copyInto(index: number, dst: Float64Array): void {
    const start = index * this.dim;
    dst.set(this.buf.subarray(start, start + this.dim));
  }

  lerpInto(i0: number, i1: number, frac: number, dst: Float64Array): void {
    const o0 = i0 * this.dim;
    const o1 = i1 * this.dim;
    const w0 = 1 - frac;
    for (let j = 0; j < this.dim; j++) {
      dst[j] = this.buf[o0 + j] * w0 + this.buf[o1 + j] * frac;
    }
  }
}

export class OdeSolver {
  readonly t0: number;
  readonly totalDim: number;
  readonly dt: number;
  readonly usesLiveInput: boolean;
  // FRP（因果的入力信号）連携用: usesLiveInput = true のとき t > liveInputLimit() を即 NaN にする
  liveInputLimit: (() => number) | null = null;
  // 今後上書きされない確定時刻（この時刻までのフルステップのみ fwd キャッシュへ永続化する）
  liveInputStableLimit: (() => number) | null = null;
  // 同一 t での上書きを検知し lastT キャッシュを無効化するためのバージョン
  liveInputVersion: (() => number) | null = null;
  // 発散・NaN 到達時刻（前進・後退それぞれ最初に到達した時刻）
  divergedAt: number | null = null;
  bwdDivergedAt: number | null = null;

  private readonly y0: Float64Array;
  private readonly rhs: Evaluator[];
  private readonly stride: number;
  private readonly fwd: StateHistory;
  private readonly bwd: StateHistory;
  private fwdSteps = 0;
  private bwdSteps = 0;
  private readonly fwdCur: Float64Array;
  private readonly bwdCur: Float64Array;

  // RK4 計算用の再利用バッファ（アロケーションなし）
  private readonly argBuf: number[];
  private readonly k1: Float64Array;
  private readonly k2: Float64Array;
  private readonly k3: Float64Array;
  private readonly k4: Float64Array;
  private readonly tmp: Float64Array;
  private readonly scratchA: Float64Array;
  private readonly scratchB: Float64Array;

  // 直前に評価した時刻の結果を保持（同じ t で複数成分・複数変数を読むときの O(1) キャッシュ）
  private lastT = NaN;
  private lastLiveVer = -1;
  private lastValid = false;
  private readonly lastOut: Float64Array;

  constructor(
    t0: number,
    y0: Float64Array,
    rhs: Evaluator[],
    options?: { dt?: number; usesLiveInput?: boolean },
  ) {
    this.t0 = t0;
    this.totalDim = y0.length;
    this.dt = options?.dt ?? DEFAULT_ODE_DT;
    this.usesLiveInput = !!options?.usesLiveInput;
    this.y0 = new Float64Array(y0);
    this.rhs = rhs;
    this.stride = this.totalDim >= LARGE_STATE_THRESHOLD ? CHECKPOINT_STRIDE : 1;

    this.fwd = new StateHistory(this.totalDim);
    this.bwd = new StateHistory(this.totalDim);
    this.fwd.push(this.y0);
    this.bwd.push(this.y0);
    this.fwdCur = new Float64Array(this.y0);
    this.bwdCur = new Float64Array(this.y0);

    this.argBuf = new Array<number>(1 + this.totalDim).fill(0);
    this.k1 = new Float64Array(this.totalDim);
    this.k2 = new Float64Array(this.totalDim);
    this.k3 = new Float64Array(this.totalDim);
    this.k4 = new Float64Array(this.totalDim);
    this.tmp = new Float64Array(this.totalDim);
    this.scratchA = new Float64Array(this.totalDim);
    this.scratchB = new Float64Array(this.totalDim);
    this.lastOut = new Float64Array(this.totalDim);

    for (let i = 0; i < this.totalDim; i++) {
      if (!Number.isFinite(this.y0[i])) {
        this.divergedAt = t0;
        this.bwdDivergedAt = t0;
        break;
      }
    }
  }

  private evalRhs(t: number, y: Float64Array, out: Float64Array): boolean {
    this.argBuf[0] = t;
    for (let i = 0; i < this.totalDim; i++) this.argBuf[i + 1] = y[i];
    let ok = true;
    for (let i = 0; i < this.totalDim; i++) {
      const v = this.rhs[i](NaN, NaN, this.argBuf);
      out[i] = v;
      if (!Number.isFinite(v)) ok = false;
    }
    return ok;
  }

  private rk4Step(t: number, h: number, y: Float64Array): boolean {
    const half = 0.5 * h;
    if (!this.evalRhs(t, y, this.k1)) return false;
    for (let i = 0; i < this.totalDim; i++) this.tmp[i] = y[i] + half * this.k1[i];
    if (!this.evalRhs(t + half, this.tmp, this.k2)) return false;
    for (let i = 0; i < this.totalDim; i++) this.tmp[i] = y[i] + half * this.k2[i];
    if (!this.evalRhs(t + half, this.tmp, this.k3)) return false;
    for (let i = 0; i < this.totalDim; i++) this.tmp[i] = y[i] + h * this.k3[i];
    if (!this.evalRhs(t + h, this.tmp, this.k4)) return false;
    const w = h / 6;
    for (let i = 0; i < this.totalDim; i++) {
      const next = y[i] + w * (this.k1[i] + 2 * this.k2[i] + 2 * this.k3[i] + this.k4[i]);
      if (!Number.isFinite(next)) return false;
      y[i] = next;
    }
    return true;
  }

  private advanceForward(targetStep: number): boolean {
    while (this.fwdSteps < targetStep) {
      if (this.divergedAt !== null) return false;
      const t = this.t0 + this.fwdSteps * this.dt;
      if (!this.rk4Step(t, this.dt, this.fwdCur)) {
        this.divergedAt = t + this.dt;
        return false;
      }
      this.fwdSteps++;
      if (this.fwdSteps % this.stride === 0) this.fwd.push(this.fwdCur);
    }
    return true;
  }

  private advanceBackward(targetStep: number): boolean {
    while (this.bwdSteps < targetStep) {
      if (this.bwdDivergedAt !== null) return false;
      const t = this.t0 - this.bwdSteps * this.dt;
      if (!this.rk4Step(t, -this.dt, this.bwdCur)) {
        this.bwdDivergedAt = t - this.dt;
        return false;
      }
      this.bwdSteps++;
      if (this.bwdSteps % this.stride === 0) this.bwd.push(this.bwdCur);
    }
    return true;
  }

  private readState(history: StateHistory, step: number, sign: 1 | -1, dst: Float64Array): boolean {
    if (this.stride === 1) {
      history.copyInto(step, dst);
      return true;
    }
    const ckIdx = Math.floor(step / this.stride);
    const baseStep = ckIdx * this.stride;
    history.copyInto(ckIdx, dst);
    const h = sign * this.dt;
    for (let s = baseStep; s < step; s++) {
      if (!this.rk4Step(this.t0 + s * h, h, dst)) return false;
    }
    return true;
  }

  evalAt(tVal: number): Float64Array | null {
    if (!Number.isFinite(tVal)) return null;
    const limit = this.usesLiveInput && this.liveInputLimit ? this.liveInputLimit() : Infinity;
    if (this.usesLiveInput && tVal > limit) return null;
    const liveVer = this.usesLiveInput && this.liveInputVersion ? this.liveInputVersion() : -1;
    if (tVal === this.lastT && liveVer === this.lastLiveVer) return this.lastValid ? this.lastOut : null;

    this.lastT = tVal;
    this.lastLiveVer = liveVer;
    const rel = tVal - this.t0;
    if (rel === 0) {
      if (this.divergedAt === this.t0) {
        this.lastValid = false;
        return null;
      }
      this.lastOut.set(this.y0);
      this.lastValid = true;
      return this.lastOut;
    }

    const forward = rel > 0;
    const sign: 1 | -1 = forward ? 1 : -1;
    if (forward && this.divergedAt !== null && tVal >= this.divergedAt) {
      this.lastValid = false;
      return null;
    }
    if (!forward && this.bwdDivergedAt !== null && tVal <= this.bwdDivergedAt) {
      this.lastValid = false;
      return null;
    }

    const exact = Math.abs(rel) / this.dt;
    const k0 = Math.floor(exact);
    const frac = exact - k0;
    const need = frac > 1e-12 ? k0 + 1 : k0;
    if (need > MAX_ODE_STEPS) {
      this.lastValid = false;
      return null;
    }

    // 因果的入力信号を使う前進積分では、上書きされ得る末尾（stableLimit より先）を
    // キャッシュへ確定させず、さらに tVal を超える RK4 ステージ評価（未来の NaN 参照）も避ける
    if (forward && this.usesLiveInput) {
      const stable = this.liveInputStableLimit ? Math.min(limit, this.liveInputStableLimit()) : limit;
      let maxCommitStep = stable >= this.t0 ? Math.floor((stable - this.t0) / this.dt) : 0;
      while (maxCommitStep > 0 && this.t0 + maxCommitStep * this.dt > stable) maxCommitStep--;

      if (need > maxCommitStep) {
        if (!this.advanceForward(maxCommitStep)) {
          this.lastValid = false;
          return null;
        }
        if (!this.readState(this.fwd, maxCommitStep, 1, this.scratchA)) {
          this.lastValid = false;
          return null;
        }
        let s = maxCommitStep;
        while (s < k0) {
          const tCur = this.t0 + s * this.dt;
          if (!this.rk4Step(tCur, this.dt, this.scratchA)) {
            this.lastValid = false;
            return null;
          }
          s++;
        }
        const tBase = this.t0 + k0 * this.dt;
        const rem = tVal - tBase;
        if (rem > 1e-12) {
          if (!this.rk4Step(tBase, rem, this.scratchA)) {
            this.lastValid = false;
            return null;
          }
        }
        this.lastOut.set(this.scratchA);
        this.lastValid = true;
        return this.lastOut;
      }
    }

    const ok = forward ? this.advanceForward(need) : this.advanceBackward(need);
    if (!ok) {
      this.lastValid = false;
      return null;
    }

    const hist = forward ? this.fwd : this.bwd;
    if (this.stride === 1) {
      if (need === k0) hist.copyInto(k0, this.lastOut);
      else hist.lerpInto(k0, k0 + 1, frac, this.lastOut);
    } else {
      if (!this.readState(hist, k0, sign, this.scratchA)) {
        this.lastValid = false;
        return null;
      }
      if (need === k0) {
        this.lastOut.set(this.scratchA);
      } else {
        this.scratchB.set(this.scratchA);
        const h = sign * this.dt;
        if (!this.rk4Step(this.t0 + k0 * h, h, this.scratchB)) {
          this.lastValid = false;
          return null;
        }
        const w0 = 1 - frac;
        for (let j = 0; j < this.totalDim; j++) {
          this.lastOut[j] = this.scratchA[j] * w0 + this.scratchB[j] * frac;
        }
      }
    }

    this.lastValid = true;
    return this.lastOut;
  }

  evalComp(comp: number, tVal: number): number {
    const state = this.evalAt(tVal);
    return state ? state[comp] : NaN;
  }
}
