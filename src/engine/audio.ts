// 音の出力を Web Audio API で鳴らす。
// - 'osc' : サイン波オシレーター（周波数 Hz, 音量 0..1）
// - 'wave': 波形 PCM（値 -1..1 を 1 サンプルごとに評価）
// - 'spec': 連続スペクトル (freq(s), amp(s)) for lo <= s <= hi（SPSI 位相復元 + Overlap-Add 逆 FFT 合成）

import { clock } from './compiler';
import { fftInPlace } from './fft';
import type { Tone } from './program';

interface Voice {
  osc: OscillatorNode;
  gain: GainNode;
}

// 値を目標へ近づける時間（秒）。小さいほど素早く追従する
const SMOOTHING = 0.015;

// Overlap-Add 逆 FFT（ISTFT）のフレーム長とホップ幅（75% オーバーラップ Hann 窓）
const ISTFT_N = 2048;
const ISTFT_HOP = 512;
const ISTFT_HALF = ISTFT_N >> 1;

const SYNTH_WIN = (() => {
  const w = new Float32Array(ISTFT_N);
  for (let i = 0; i < ISTFT_N; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (ISTFT_N - 1)));
  return w;
})();

// Hann 窓 75% オーバーラップの二乗和（厳密に 1.5）
const WIN_SQ_SUM = (() => {
  let s = 0;
  for (let i = 0; i < ISTFT_N; i += ISTFT_HOP) s += SYNTH_WIN[i] * SYNTH_WIN[i];
  return Math.max(1e-6, s);
})();

// SPSI（Single Pass Spectrogram Inversion）+ Overlap-Add 逆 FFT によるスペクトル音合成器。
// リアルタイム再生（ToneEngine）とオフライン書き出し（synthesizeTones）の両方で共有する。
export class SpecSynth {
  private phases = new Float64Array(ISTFT_HALF + 1);
  private mags = new Float32Array(ISTFT_HALF + 1);
  private magWt = new Float32Array(ISTFT_HALF + 1);
  private locked = new Uint8Array(ISTFT_HALF + 1);
  private ire = new Float32Array(ISTFT_N);
  private iim = new Float32Array(ISTFT_N);
  private ola = new Float32Array(ISTFT_N);
  private ready = new Float32Array(ISTFT_HOP);
  private readyPos = ISTFT_HOP;
  private arg = [0];

  constructor() {
    // 初期位相を黄金角で分散し、インパルス性のクリック感を防ぐ
    for (let k = 0; k <= ISTFT_HALF; k++) this.phases[k] = (k * 2.399963229728653) % (2 * Math.PI);
  }

  // 1 ホップ（ISTFT_HOP サンプル）分を合成して ready に詰める
  private stepFrame(tone: Extract<Tone, { kind: 'spec' }>, t: number, sr: number): void {
    clock.t = t;
    let lo = tone.tMin;
    let hi = tone.tMax;
    if (tone.tMinFn) lo = tone.tMinFn(NaN, NaN, []);
    if (tone.tMaxFn) hi = tone.tMaxFn(NaN, NaN, []);

    const mags = this.mags;
    const magWt = this.magWt;
    mags.fill(0);
    magWt.fill(0);

    const nyquist = sr * 0.5;
    const df = sr / ISTFT_N;
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) {
      // 範囲の両端と中央から周波数幅を推定し、各 FFT ビンを漏れなく覆うサンプル点数を決める
      this.arg[0] = lo;
      const f0 = tone.freq(NaN, NaN, this.arg);
      this.arg[0] = hi;
      const f1 = tone.freq(NaN, NaN, this.arg);
      this.arg[0] = (lo + hi) * 0.5;
      const fm = tone.freq(NaN, NaN, this.arg);
      const span = Math.max(
        Number.isFinite(f0) && Number.isFinite(f1) ? Math.abs(f1 - f0) : 0,
        Number.isFinite(f0) && Number.isFinite(fm) ? Math.abs(fm - f0) * 2 : 0,
      );
      const steps = Math.max(128, Math.min(ISTFT_HALF, Math.ceil(span / df) * 2));
      const inv = 1 / (steps - 1);
      for (let j = 0; j < steps; j++) {
        this.arg[0] = lo + (hi - lo) * (j * inv);
        const f = tone.freq(NaN, NaN, this.arg);
        const a = tone.amp(NaN, NaN, this.arg);
        if (!Number.isFinite(f) || f <= 0 || f >= nyquist || !Number.isFinite(a) || a <= 0) continue;
        const amp = Math.min(2, a);
        const kb = f / df;
        const k0 = Math.floor(kb);
        const frac = kb - k0;
        if (k0 >= 1 && k0 < ISTFT_HALF) {
          mags[k0] += amp * (1 - frac);
          magWt[k0] += 1 - frac;
        }
        if (k0 + 1 >= 1 && k0 + 1 < ISTFT_HALF) {
          mags[k0 + 1] += amp * frac;
          magWt[k0 + 1] += frac;
        }
      }
      for (let k = 1; k < ISTFT_HALF; k++) {
        mags[k] = magWt[k] > 0 ? mags[k] / magWt[k] : 0;
      }
    }

    // SPSI 位相推定: 極大ピークの真の周波数を放物線補間し、周囲のビンの位相をピークにロックする
    const phases = this.phases;
    const locked = this.locked;
    locked.fill(0);
    const hopFactor = (2 * Math.PI * ISTFT_HOP) / ISTFT_N;
    for (let k = 1; k < ISTFT_HALF - 1; k++) {
      const beta = mags[k];
      if (beta <= 1e-6) continue;
      const alpha = mags[k - 1];
      const gamma = mags[k + 1];
      if (beta > alpha && beta >= gamma) {
        const denom = alpha - 2 * beta + gamma;
        const delta = Math.abs(denom) > 1e-12 ? Math.max(-0.5, Math.min(0.5, (0.5 * (alpha - gamma)) / denom)) : 0;
        const ph = (phases[k] + (k + delta) * hopFactor) % (2 * Math.PI);
        phases[k] = ph;
        locked[k] = 1;
        let j = k - 1;
        while (j >= 1 && mags[j] <= mags[j + 1] && mags[j] > 1e-6) {
          phases[j] = ph + (((k - j) & 1) ? Math.PI : 0);
          locked[j] = 1;
          j--;
        }
        j = k + 1;
        while (j < ISTFT_HALF && mags[j] <= mags[j - 1] && mags[j] > 1e-6) {
          phases[j] = ph + (((j - k) & 1) ? Math.PI : 0);
          locked[j] = 1;
          j++;
        }
      }
    }
    for (let k = 1; k < ISTFT_HALF; k++) {
      if (!locked[k]) phases[k] = (phases[k] + k * hopFactor) % (2 * Math.PI);
    }

    const ire = this.ire;
    const iim = this.iim;
    ire.fill(0);
    iim.fill(0);
    const scale = ISTFT_HALF / WIN_SQ_SUM;
    for (let k = 1; k < ISTFT_HALF; k++) {
      const m = mags[k] * scale;
      if (m > 0) {
        const ph = phases[k];
        const cr = m * Math.cos(ph);
        const ci = m * Math.sin(ph);
        ire[k] = cr;
        iim[k] = ci;
        ire[ISTFT_N - k] = cr;
        iim[ISTFT_N - k] = -ci;
      }
    }
    fftInPlace(ire, iim, true);

    const ola = this.ola;
    for (let i = 0; i < ISTFT_N; i++) ola[i] += ire[i] * SYNTH_WIN[i];
    this.ready.set(ola.subarray(0, ISTFT_HOP));
    ola.copyWithin(0, ISTFT_HOP);
    ola.fill(0, ISTFT_N - ISTFT_HOP);
    this.readyPos = 0;
  }

  // out[0..len-1] に加算合成する
  renderAdd(
    out: Float32Array,
    len: number,
    tone: Extract<Tone, { kind: 'spec' }>,
    t0: number,
    speed: number,
    sr: number,
    onError?: (err: unknown) => void,
  ): void {
    let i = 0;
    while (i < len) {
      if (this.readyPos >= ISTFT_HOP) {
        try {
          this.stepFrame(tone, t0 + (i / sr) * speed, sr);
        } catch (e) {
          onError?.(e);
          return;
        }
      }
      const take = Math.min(len - i, ISTFT_HOP - this.readyPos);
      for (let j = 0; j < take; j++) out[i + j] += this.ready[this.readyPos + j];
      this.readyPos += take;
      i += take;
    }
  }
}

export class ToneEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private voices = new Map<string, Voice>();
  private proc: ScriptProcessorNode | null = null;
  private streamTones: Extract<Tone, { kind: 'wave' | 'spec' }>[] = [];
  private specSynths = new Map<string, SpecSynth>();
  private streamT = 0;
  private streamSpeed = 1;
  private running = false;
  errors = new Map<string, string>();

  // 再生ボタンを押したとき（ユーザー操作の中で）呼ぶ。ブラウザは操作なしに音を出せない
  async start() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      // 複数の音が重なっても割れないように、コンプレッサーを通す
      const comp = this.ctx.createDynamicsCompressor();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.5;
      this.master.connect(comp);
      comp.connect(this.ctx.destination);
    }
    this.running = true;
    await this.ctx.resume();
  }

  stop() {
    this.running = false;
    this.streamTones = [];
    for (const v of this.voices.values()) this.release(v);
    this.voices.clear();
    this.ctx?.suspend();
  }

  private ensureProcessor() {
    if (this.proc || !this.ctx || !this.master) return;
    // 1024 サンプル（約 21ms = ISTFT_HOP × 2）ごとに波形・スペクトル式を評価する
    const proc = this.ctx.createScriptProcessor(1024, 0, 1);
    proc.onaudioprocess = (ev) => {
      const out = ev.outputBuffer.getChannelData(0);
      out.fill(0);
      if (!this.running || this.streamTones.length === 0) return;
      const sr = ev.outputBuffer.sampleRate;
      const savedT = clock.t;
      const baseT = this.streamT;
      const speed = this.streamSpeed;
      try {
        for (const tone of this.streamTones) {
          if (tone.kind === 'wave') {
            for (let i = 0; i < out.length; i++) {
              clock.t = baseT + (i / sr) * speed;
              let v: number;
              try {
                v = tone.fn(NaN, NaN, []);
              } catch (e) {
                this.errors.set(tone.rowId, String(e instanceof Error ? e.message : e));
                break;
              }
              if (Number.isFinite(v)) out[i] += Math.max(-2, Math.min(2, v));
            }
          } else {
            let synth = this.specSynths.get(tone.key);
            if (!synth) {
              synth = new SpecSynth();
              this.specSynths.set(tone.key, synth);
            }
            synth.renderAdd(out, out.length, tone, baseT, speed, sr, (e) => {
              this.errors.set(tone.rowId, String(e instanceof Error ? e.message : e));
            });
          }
        }
        for (let i = 0; i < out.length; i++) out[i] = Math.tanh(out[i]);
        this.streamT = baseT + (out.length / sr) * speed;
      } finally {
        clock.t = savedT;
      }
    };
    proc.connect(this.master);
    this.proc = proc;
  }

  // 今の tone の一覧に合わせて音を作り直し、時刻 t の値に更新する
  update(tones: Tone[], t = clock.t, speed = 1) {
    const ctx = this.ctx;
    if (!ctx || !this.master || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    const alive = new Set<string>();
    const aliveSpecs = new Set<string>();
    this.errors.clear();

    // 波形・スペクトル系の再生時刻を同期（大きくずれたら即座に追従）
    this.streamSpeed = speed;
    if (Math.abs(this.streamT - t) > 0.08) this.streamT = t;

    const streams: Extract<Tone, { kind: 'wave' | 'spec' }>[] = [];
    for (const tone of tones) {
      if (tone.kind === 'wave' || tone.kind === 'spec') {
        streams.push(tone);
        if (tone.kind === 'spec') aliveSpecs.add(tone.key);
        continue;
      }
      alive.add(tone.key);
      let f: number;
      let b: number;
      try {
        f = tone.freq(NaN, NaN, []);
        b = tone.amp(NaN, NaN, []);
      } catch (e) {
        this.errors.set(tone.rowId, String(e instanceof Error ? e.message : e));
        f = NaN;
        b = 0;
      }
      // 聞こえる範囲外や未定義のときは音量 0
      const ok = Number.isFinite(f) && f > 0 && f < 20000 && Number.isFinite(b);
      const volume = ok ? Math.min(Math.max(b, 0), 1) : 0;

      let v = this.voices.get(tone.key);
      if (!v) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        gain.gain.value = 0;
        osc.frequency.value = ok ? f : 440;
        osc.connect(gain);
        gain.connect(this.master);
        osc.start();
        v = { osc, gain };
        this.voices.set(tone.key, v);
      }
      if (ok) v.osc.frequency.setTargetAtTime(f, now, SMOOTHING);
      v.gain.gain.setTargetAtTime(volume, now, SMOOTHING);
    }

    this.streamTones = streams;
    if (streams.length > 0) this.ensureProcessor();

    for (const key of this.specSynths.keys()) {
      if (!aliveSpecs.has(key)) this.specSynths.delete(key);
    }
    for (const [key, v] of this.voices) {
      if (!alive.has(key)) {
        this.release(v);
        this.voices.delete(key);
      }
    }
  }

  private release(v: Voice) {
    const ctx = this.ctx!;
    v.gain.gain.setTargetAtTime(0, ctx.currentTime, SMOOTHING);
    v.osc.stop(ctx.currentTime + 0.1);
  }
}
