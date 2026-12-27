import { describe, expect, it } from 'vitest';
import { fftInPlace } from './engine/fft';
import { buildProgram } from './engine/program';
import { createExternalSampler } from './engine/samplers';
import { computeSpectrogram } from './media';
import { synthesizeTones } from './video';

describe('音のオフライン合成', () => {
  const tones = (latex: string) =>
    buildProgram([{ name: 'main', rows: [{ id: 'a', latex, color: '#000', interpret: 'tone' }] }], 'main').tones;

  // 上向きに 0 をまたいだ回数から周波数を数える
  const freqOf = (s: Float32Array, sr: number, from: number, to: number) => {
    let n = 0;
    for (let i = Math.round(from * sr) + 1; i < Math.round(to * sr); i++) if (s[i - 1] < 0 && s[i] >= 0) n++;
    return n / (to - from);
  };

  it('一定の周波数', () => {
    const s = synthesizeTones(tones('(440,0.5)'), { t0: 0, speed: 1, duration: 1, sampleRate: 48000 });
    expect(s.length).toBe(48000);
    expect(freqOf(s, 48000, 0.1, 0.9)).toBeCloseTo(440, -1);
    expect(Math.max(...s)).toBeLessThan(1);
    expect(Math.max(...s)).toBeGreaterThan(0.2);
  });

  it('t で周波数が変わる（速さ 2 倍なら t も 2 倍で進む）', () => {
    const s = synthesizeTones(tones('(200+100t,0.5)'), { t0: 0, speed: 2, duration: 1, sampleRate: 48000 });
    // 動画の 0.5 秒目は t = 1 → 300Hz あたり
    expect(freqOf(s, 48000, 0.45, 0.55)).toBeGreaterThan(260);
    expect(freqOf(s, 48000, 0.45, 0.55)).toBeLessThan(340);
  });

  it('最初と最後はブツッと鳴らないように 0 から始まり 0 で終わる', () => {
    const s = synthesizeTones(tones('(440,1)'), { t0: 0, speed: 1, duration: 0.5, sampleRate: 48000 });
    expect(Math.abs(s[0])).toBeLessThan(1e-3);
    expect(Math.abs(s[s.length - 1])).toBeLessThan(1e-3);
  });

  it('波形（tone-wave）とスペクトル（tone-spec）もオフライン合成できる', () => {
    const waveP = buildProgram(
      [{ name: 'main', rows: [{ id: 'w', latex: '\\sin(2\\pi\\cdot 440 t)', color: '#000', interpret: 'tone-wave' }] }],
      'main',
    );
    expect(waveP.tones).toHaveLength(1);
    expect(waveP.tones[0].kind).toBe('wave');
    const sw = synthesizeTones(waveP.tones, { t0: 0, speed: 1, duration: 0.5, sampleRate: 48000 });
    expect(freqOf(sw, 48000, 0.1, 0.4)).toBeCloseTo(440, -1);

    const specP = buildProgram(
      [
        {
          name: 'main',
          rows: [
            {
              id: 'sp',
              latex: '(f, 0.5)\\operatorname{for}200<f<800',
              color: '#000',
              interpret: 'tone-spec',
            },
          ],
        },
      ],
      'main',
    );
    expect(specP.tones).toHaveLength(1);
    expect(specP.tones[0].kind).toBe('spec');
    const ss = synthesizeTones(specP.tones, { t0: 0, speed: 1, duration: 0.3, sampleRate: 48000 });
    expect(Math.max(...ss)).toBeGreaterThan(0.1);
  });

  it('スペクトル合成（SPSI + ISTFT）で 20..2000Hz のローパスフィルタが機能する', () => {
    const sr = 44100;
    const dur = 0.8;
    const n = Math.round(sr * dur);
    const src = new Float32Array(n);
    // 300Hz（通過域）と 5000Hz（阻止域）の合成信号
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      src[i] = 0.4 * Math.sin(2 * Math.PI * 300 * t) + 0.4 * Math.sin(2 * Math.PI * 5000 * t);
    }
    const specBuf = computeSpectrogram(src, sr);
    const sampler = createExternalSampler('media:test:spec', 'songSpec', 'spec2d', false, () => specBuf);
    const p = buildProgram(
      [
        {
          name: 'main',
          rows: [
            {
              id: 'lp',
              latex: '(f, \\operatorname{songSpec}(t, f))\\operatorname{for}20\\le f\\le 2000',
              color: '#000',
              interpret: 'tone-spec',
            },
          ],
        },
      ],
      'main',
      { samplers: new Map([[sampler.name, sampler]]) },
    );
    expect(p.tones).toHaveLength(1);
    expect(p.tones[0].kind).toBe('spec');

    const out = synthesizeTones(p.tones, { t0: 0, speed: 1, duration: dur, sampleRate: sr });
    // 中央 4096 サンプルの FFT で 300Hz と 5000Hz のエネルギー比を測る
    const winN = 4096;
    const re = new Float32Array(winN);
    const im = new Float32Array(winN);
    const start = Math.floor((out.length - winN) / 2);
    for (let i = 0; i < winN; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winN - 1)));
      re[i] = out[start + i] * w;
    }
    fftInPlace(re, im, false);
    const bandPower = (fLo: number, fHi: number) => {
      const k0 = Math.max(1, Math.floor((fLo * winN) / sr));
      const k1 = Math.min((winN >> 1) - 1, Math.ceil((fHi * winN) / sr));
      let sum = 0;
      for (let k = k0; k <= k1; k++) sum += re[k] * re[k] + im[k] * im[k];
      return sum;
    };
    const p300 = bandPower(220, 380);
    const p5000 = bandPower(4500, 5500);
    expect(p300).toBeGreaterThan(100);
    // 5000Hz は 300Hz より 30dB 以上減衰していること
    expect(10 * Math.log10((p5000 + 1e-12) / (p300 + 1e-12))).toBeLessThan(-30);
  });
});
