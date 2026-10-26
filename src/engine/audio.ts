// tone(周波数, 音量) を Web Audio API で鳴らす。
//
// 各 tone ごとにオシレーター（正弦波）を1つ作り、再生中は毎フレーム
// 「今の t での周波数と音量」を計算して、少しずつ近づける（急に変えるとプツッと鳴るため）。
// 周波数を変えても位相はオシレーターの中で連続しているので、音は途切れない。

import type { Tone } from './program';

interface Voice {
  osc: OscillatorNode;
  gain: GainNode;
}

// 値を目標へ近づける時間（秒）。小さいほど素早く追従する
const SMOOTHING = 0.015;

export class ToneEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private voices = new Map<string, Voice>();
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
    await this.ctx.resume();
  }

  stop() {
    for (const v of this.voices.values()) this.release(v);
    this.voices.clear();
    this.ctx?.suspend();
  }

  // 今の tone の一覧に合わせて音を作り直し、時刻 t の値に更新する
  update(tones: Tone[]) {
    const ctx = this.ctx;
    if (!ctx || !this.master || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    const alive = new Set<string>();
    this.errors.clear();

    for (const tone of tones) {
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
