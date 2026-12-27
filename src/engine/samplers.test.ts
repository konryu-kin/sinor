import { describe, expect, it } from 'vitest';
import { sampleRgba2d, sampleSpec2d, sampleWave1d, type SamplerBuffer } from './samplers';

describe('samplers', () => {
  it('sampleRgba2d は中央原点・縦 [-1, 1] 座標をバイリニア補間し範囲外は 0 を返す', () => {
    // 2x2 画像: 左上=赤(255,0,0,255), 右上=緑(0,255,0,255), 左下=青(0,0,255,255), 右下=白(255,255,255,255)
    const data = new Uint8ClampedArray([
      255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 255, 255, 255, 255,
    ]);
    // 左上 (-1, 1) → 赤
    expect(sampleRgba2d(data, 2, 2, -1, 1, -1, 1, -1, 1, 0)).toBeCloseTo(1);
    expect(sampleRgba2d(data, 2, 2, -1, 1, -1, 1, -1, 1, 1)).toBeCloseTo(0);
    // 中央 (0, 0) → 4 隅の平均: R=0.5, G=0.5, B=0.5, A=1
    expect(sampleRgba2d(data, 2, 2, -1, 1, -1, 1, 0, 0, 0)).toBeCloseTo(0.5);
    expect(sampleRgba2d(data, 2, 2, -1, 1, -1, 1, 0, 0, 3)).toBeCloseTo(1);
    // 範囲外 → 0
    expect(sampleRgba2d(data, 2, 2, -1, 1, -1, 1, 2, 0, 0)).toBe(0);
  });

  it('sampleWave1d は時刻 t の振幅を線形補間し範囲外は 0 を返す', () => {
    const buf: Extract<SamplerBuffer, { kind: 'wave1d' }> = {
      kind: 'wave1d',
      samples: new Float32Array([0, 1, -1, 0]),
      sampleRate: 2,
      duration: 1.5,
      version: 1,
    };
    expect(sampleWave1d(buf, 0.25)).toBeCloseTo(0.5);
    expect(sampleWave1d(buf, 0.5)).toBeCloseTo(1);
    expect(sampleWave1d(buf, -0.1)).toBe(0);
    expect(sampleWave1d(buf, 2.0)).toBe(0);
  });

  it('sampleSpec2d は (t, Hz) をバイリニア補間する', () => {
    const buf: Extract<SamplerBuffer, { kind: 'spec2d' }> = {
      kind: 'spec2d',
      frames: 2,
      bins: 2,
      data: new Uint8Array([0, 255, 255, 0]),
      duration: 2,
      nyquist: 1000,
      version: 1,
    };
    expect(sampleSpec2d(buf, 0, 1000)).toBeCloseTo(1);
    // sqrt 量子化されているため、中央 (q = 0.5) の線形振幅は 0.5^2 = 0.25
    expect(sampleSpec2d(buf, 1, 500)).toBeCloseTo(0.25);
    expect(sampleSpec2d(buf, 3, 500)).toBe(0);
  });
});
