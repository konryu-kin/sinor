// FRP（因果的入力信号）の録画テープと Pointer Events プリミティブ。
// - 連続信号: pointer(t) -> (x, y)（離した後は直前位置を保持・未操作時は NaN）、pressed(t) -> 1 | 0
// - 離散イベント列: clickCount(t), clickTime(n), clickPos(n)（1 始まり）
// - 因果性: t > tRec（確定済み末尾より未来）は必ず NaN を返す
// - 時間管理（案 A）:
//   - t >= tRec で再生中のみ末尾へ追記し、停止・巻き戻し（t < tRec）は追記せず決定的にリプレイする
//   - 式を書き換えてもテープは残し、リセット時だけ reset() で空にする

import type { ExternalSampler } from './samplers';

export type LiveInputKind = 'pointer';

export const LIVE_INPUT_NAMES = ['pointer', 'pressed', 'clickCount', 'clickTime', 'clickPos'] as const;

export interface LiveInputSnapshot {
  tRec: number;
  stableTRec?: number;
  times: number[];
  xs: number[];
  ys: number[];
  pressed: number[];
  clickTimes: number[];
  clickXs: number[];
  clickYs: number[];
  version: number;
}

// 差分同期用メッセージ（全配列コピーを避け、末尾の数要素だけを送る）
export interface LiveInputDelta {
  reset?: boolean;
  tRec: number;
  stableTRec: number;
  startSample: number;
  times: number[];
  xs: number[];
  ys: number[];
  pressed: number[];
  startClick: number;
  clickTimes: number[];
  clickXs: number[];
  clickYs: number[];
  version: number;
}

// 昇順配列 arr で arr[i] <= target となる最大のインデックスを返す（なければ -1）
function upperBoundIdx(arr: number[], target: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export class LiveInputTape {
  tRec = -Infinity;
  // これ以降の書き換えが発生しない確定時刻（ODE キャッシュの安全コミット上限）
  stableTRec = -Infinity;
  version = 0;

  private times: number[] = [];
  private xs: number[] = [];
  private ys: number[] = [];
  private down: number[] = [];
  private clickTimes: number[] = [];
  private clickXs: number[] = [];
  private clickYs: number[] = [];

  // 直近のポインター状態（ホバーなし環境でも離した後に直前位置を保持する）
  private curX = NaN;
  private curY = NaN;
  private curDown = false;

  reset(): void {
    this.tRec = -Infinity;
    this.stableTRec = -Infinity;
    this.times = [];
    this.xs = [];
    this.ys = [];
    this.down = [];
    this.clickTimes = [];
    this.clickXs = [];
    this.clickYs = [];
    this.curX = NaN;
    this.curY = NaN;
    this.curDown = false;
    this.version++;
  }

  // ポインター現在位置を更新する。再生中で t >= tRec のときだけテープ末尾へ追記する
  recordPointer(t: number, x: number, y: number, isDown: boolean, recording: boolean): boolean {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      this.curX = x;
      this.curY = y;
    }
    this.curDown = isDown;
    if (!recording || !Number.isFinite(t) || t < this.tRec) return false;
    this.appendSample(t, this.curX, this.curY, isDown ? 1 : 0);
    return true;
  }

  // pointerdown イベントを記録する。再生中で t >= tRec のときだけテープ末尾へ追記する
  recordClick(t: number, x: number, y: number, recording: boolean): boolean {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      this.curX = x;
      this.curY = y;
    }
    this.curDown = true;
    if (!recording || !Number.isFinite(t) || t < this.tRec) return false;
    this.clickTimes.push(t);
    this.clickXs.push(this.curX);
    this.clickYs.push(this.curY);
    this.appendSample(t, this.curX, this.curY, 1);
    return true;
  }

  // 再生フレームごとに時刻 t をテープ末尾まで進める（ポインターが動いていなくても tRec を更新する）
  advanceTo(t: number): boolean {
    if (!Number.isFinite(t) || t < this.tRec) return false;
    this.appendSample(t, this.curX, this.curY, this.curDown ? 1 : 0);
    return true;
  }

  private appendSample(t: number, x: number, y: number, isDown: number): void {
    const n = this.times.length;
    if (n > 0 && Math.abs(this.times[n - 1] - t) <= 1e-12) {
      this.xs[n - 1] = x;
      this.ys[n - 1] = y;
      this.down[n - 1] = isDown;
    } else {
      if (n > 0) this.stableTRec = this.tRec;
      this.times.push(t);
      this.xs.push(x);
      this.ys.push(y);
      this.down.push(isDown);
    }
    this.tRec = t;
    this.version++;
  }

  // pointer(t) の comp 成分（0 = x, 1 = y）。t > tRec または未操作なら NaN
  evalPointer(t: number, comp: number): number {
    if (!Number.isFinite(t) || t > this.tRec || this.times.length === 0) return NaN;
    const i = upperBoundIdx(this.times, t);
    if (i < 0) return NaN;
    const arr = comp === 0 ? this.xs : this.ys;
    const v0 = arr[i];
    if (!Number.isFinite(v0)) return NaN;
    if (t === this.times[i]) return v0;
    if (i + 1 < this.times.length && this.times[i + 1] > this.times[i]) {
      const v1 = arr[i + 1];
      if (Number.isFinite(v1)) {
        const frac = (t - this.times[i]) / (this.times[i + 1] - this.times[i]);
        return v0 + (v1 - v0) * frac;
      }
    }
    return v0;
  }

  // pressed(t): 押下中なら 1、それ以外は 0。t > tRec またはテープ空なら NaN
  evalPressed(t: number): number {
    if (!Number.isFinite(t) || t > this.tRec || this.times.length === 0) return NaN;
    const i = upperBoundIdx(this.times, t);
    if (i < 0) return 0;
    return this.down[i];
  }

  // clickCount(t): 時刻 t までの pointerdown 回数。t > tRec またはテープ空なら NaN
  evalClickCount(t: number): number {
    if (!Number.isFinite(t) || t > this.tRec || this.times.length === 0) return NaN;
    return upperBoundIdx(this.clickTimes, t) + 1;
  }

  // clickTime(n): n 回目（1 始まり）の pointerdown 時刻。範囲外は NaN
  evalClickTime(n: number): number {
    if (!Number.isInteger(n) || n < 1 || n > this.clickTimes.length) return NaN;
    return this.clickTimes[n - 1];
  }

  // clickPos(n): n 回目（1 始まり）の pointerdown 座標 (x, y)。範囲外は NaN
  evalClickPos(n: number, comp: number): number {
    if (!Number.isInteger(n) || n < 1 || n > this.clickTimes.length) return NaN;
    return comp === 0 ? this.clickXs[n - 1] : this.clickYs[n - 1];
  }

  get sampleCount(): number {
    return this.times.length;
  }

  get clickCount(): number {
    return this.clickTimes.length;
  }

  extractDelta(fromSample: number, fromClick: number): LiveInputDelta {
    const reset = fromSample < 0 || fromClick < 0 || fromSample > this.times.length || fromClick > this.clickTimes.length;
    const startSample = reset ? 0 : Math.max(0, fromSample - 1);
    const startClick = reset ? 0 : fromClick;
    return {
      ...(reset ? { reset: true } : {}),
      tRec: this.tRec,
      stableTRec: this.stableTRec,
      startSample,
      times: this.times.slice(startSample),
      xs: this.xs.slice(startSample),
      ys: this.ys.slice(startSample),
      pressed: this.down.slice(startSample),
      startClick,
      clickTimes: this.clickTimes.slice(startClick),
      clickXs: this.clickXs.slice(startClick),
      clickYs: this.clickYs.slice(startClick),
      version: this.version,
    };
  }

  applyDelta(delta: LiveInputDelta): void {
    if (delta.reset) {
      this.times = delta.times.slice();
      this.xs = delta.xs.slice();
      this.ys = delta.ys.slice();
      this.down = delta.pressed.slice();
      this.clickTimes = delta.clickTimes.slice();
      this.clickXs = delta.clickXs.slice();
      this.clickYs = delta.clickYs.slice();
    } else {
      const s = Math.max(0, Math.min(delta.startSample, this.times.length));
      this.times.length = s;
      this.xs.length = s;
      this.ys.length = s;
      this.down.length = s;
      for (let i = 0; i < delta.times.length; i++) {
        this.times.push(delta.times[i]);
        this.xs.push(delta.xs[i]);
        this.ys.push(delta.ys[i]);
        this.down.push(delta.pressed[i]);
      }
      const c = Math.max(0, Math.min(delta.startClick, this.clickTimes.length));
      this.clickTimes.length = c;
      this.clickXs.length = c;
      this.clickYs.length = c;
      for (let i = 0; i < delta.clickTimes.length; i++) {
        this.clickTimes.push(delta.clickTimes[i]);
        this.clickXs.push(delta.clickXs[i]);
        this.clickYs.push(delta.clickYs[i]);
      }
    }
    this.tRec = delta.tRec;
    this.stableTRec = delta.stableTRec;
    this.version = delta.version;
    const n = this.times.length;
    if (n > 0) {
      this.curX = this.xs[n - 1];
      this.curY = this.ys[n - 1];
      this.curDown = this.down[n - 1] === 1;
    } else {
      this.curX = NaN;
      this.curY = NaN;
      this.curDown = false;
    }
  }

  snapshot(): LiveInputSnapshot {
    return {
      tRec: this.tRec,
      stableTRec: this.stableTRec,
      times: this.times.slice(),
      xs: this.xs.slice(),
      ys: this.ys.slice(),
      pressed: this.down.slice(),
      clickTimes: this.clickTimes.slice(),
      clickXs: this.clickXs.slice(),
      clickYs: this.clickYs.slice(),
      version: this.version,
    };
  }

  loadSnapshot(snap: LiveInputSnapshot): void {
    this.tRec = snap.tRec;
    this.times = snap.times.slice();
    this.stableTRec =
      snap.stableTRec !== undefined
        ? snap.stableTRec
        : this.times.length >= 2
          ? this.times[this.times.length - 2]
          : -Infinity;
    this.xs = snap.xs.slice();
    this.ys = snap.ys.slice();
    this.down = snap.pressed.slice();
    this.clickTimes = snap.clickTimes.slice();
    this.clickXs = snap.clickXs.slice();
    this.clickYs = snap.clickYs.slice();
    this.version = snap.version;
    const n = this.times.length;
    if (n > 0) {
      this.curX = this.xs[n - 1];
      this.curY = this.ys[n - 1];
      this.curDown = this.down[n - 1] === 1;
    } else {
      this.curX = NaN;
      this.curY = NaN;
      this.curDown = false;
    }
  }
}

export function createLiveInputSamplers(tape: LiveInputTape): ExternalSampler[] {
  return [
    {
      id: 'live:pointer',
      name: 'pointer',
      kind: 'live',
      argCount: 1,
      returnDim: 2,
      animated: true,
      liveInput: true,
      getBuffer: () => null,
      evalComp: (comp, args) => tape.evalPointer(args[0], comp),
    },
    {
      id: 'live:pressed',
      name: 'pressed',
      kind: 'live',
      argCount: 1,
      returnDim: 1,
      animated: true,
      liveInput: true,
      getBuffer: () => null,
      evalComp: (_comp, args) => tape.evalPressed(args[0]),
    },
    {
      id: 'live:clickCount',
      name: 'clickCount',
      kind: 'live',
      argCount: 1,
      returnDim: 1,
      animated: true,
      liveInput: true,
      getBuffer: () => null,
      evalComp: (_comp, args) => tape.evalClickCount(args[0]),
    },
    {
      id: 'live:clickTime',
      name: 'clickTime',
      kind: 'live',
      argCount: 1,
      returnDim: 1,
      animated: true,
      liveInput: true,
      getBuffer: () => null,
      evalComp: (_comp, args) => tape.evalClickTime(args[0]),
    },
    {
      id: 'live:clickPos',
      name: 'clickPos',
      kind: 'live',
      argCount: 1,
      returnDim: 2,
      animated: true,
      liveInput: true,
      getBuffer: () => null,
      evalComp: (comp, args) => tape.evalClickPos(args[0], comp),
    },
  ];
}
