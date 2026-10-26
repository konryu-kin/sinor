import { describe, expect, it } from 'vitest';
import { buildProgram } from './engine/program';
import { synthesizeTones } from './video';

describe('音のオフライン合成', () => {
  const tones = (latex: string) =>
    buildProgram([{ name: 'main', rows: [{ id: 'a', latex, color: '#000' }] }], 'main').tones;

  // 上向きに 0 をまたいだ回数から周波数を数える
  const freqOf = (s: Float32Array, sr: number, from: number, to: number) => {
    let n = 0;
    for (let i = Math.round(from * sr) + 1; i < Math.round(to * sr); i++) if (s[i - 1] < 0 && s[i] >= 0) n++;
    return n / (to - from);
  };

  it('一定の周波数', () => {
    const s = synthesizeTones(tones('\\operatorname{tone}(440,0.5)'), { t0: 0, speed: 1, duration: 1, sampleRate: 48000 });
    expect(s.length).toBe(48000);
    expect(freqOf(s, 48000, 0.1, 0.9)).toBeCloseTo(440, -1);
    expect(Math.max(...s)).toBeLessThan(1);
    expect(Math.max(...s)).toBeGreaterThan(0.2);
  });

  it('t で周波数が変わる（速さ 2 倍なら t も 2 倍で進む）', () => {
    const s = synthesizeTones(tones('\\operatorname{tone}(200+100t,0.5)'), { t0: 0, speed: 2, duration: 1, sampleRate: 48000 });
    // 動画の 0.5 秒目は t = 1 → 300Hz あたり
    expect(freqOf(s, 48000, 0.45, 0.55)).toBeGreaterThan(260);
    expect(freqOf(s, 48000, 0.45, 0.55)).toBeLessThan(340);
  });

  it('最初と最後はブツッと鳴らないように 0 から始まり 0 で終わる', () => {
    const s = synthesizeTones(tones('\\operatorname{tone}(440,1)'), { t0: 0, speed: 1, duration: 0.5, sampleRate: 48000 });
    expect(Math.abs(s[0])).toBeLessThan(1e-3);
    expect(Math.abs(s[s.length - 1])).toBeLessThan(1e-3);
  });
});
