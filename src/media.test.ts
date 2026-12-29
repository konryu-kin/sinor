import { describe, expect, it } from 'vitest';
import { computeSpectrogram, fftMagnitude, mediaNameFromFile } from './media';
import { buildProgram } from './engine/program';
import { createExternalSampler, sampleSpec2d } from './engine/samplers';

describe('media', () => {
  it('FFT とスペクトログラムが特定周波数のピークを検出できる', () => {
    const sr = 8000;
    const n = 512;
    const freq = 1000; // 1000 Hz（bin 64 付近）
    const samples = new Float32Array(n * 2);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.sin((2 * Math.PI * freq * i) / sr);
    const spec = computeSpectrogram(samples, sr, n, 16);
    const peakAt1k = sampleSpec2d(spec, 0.05, 1000);
    const noiseAt3k = sampleSpec2d(spec, 0.05, 3000);
    expect(peakAt1k).toBeGreaterThan(0.7);
    expect(noiseAt3k).toBeLessThan(0.3);

    const re = new Float32Array(8);
    const im = new Float32Array(8);
    re.fill(1);
    const mag = fftMagnitude(re, im);
    expect(mag[0]).toBeCloseTo(2);
  });

  it('mediaNameFromFile は英数字の重複しない関数名を作る', () => {
    const used = new Set(['photo']);
    expect(mediaNameFromFile('photo.png', used)).toBe('photo2');
    expect(mediaNameFromFile('123.wav', used)).toBe('media123');
    expect(mediaNameFromFile('my_clip!.mp4', used)).toBe('myclip');
  });

  it('メディアの関数名や出力インポートしたタブ名と同名の変数・関数を定義できない', () => {
    const sampler = createExternalSampler('m1', 'photo', 'rgba2d', false, () => null);
    const samplers = new Map([[sampler.id, sampler]]);
    const pendingMedia = new Set(['clip']);
    const files = [
      {
        name: 'tab1',
        rows: [{ id: 't1', latex: 'x', color: '#000000' }],
      },
      {
        name: 'main',
        renderImports: ['tab1'],
        rows: [
          { id: 'r1', latex: '\\operatorname{photo}=3', color: '#e65050' },
          { id: 'r2', latex: '\\operatorname{photo}(u,v)=u+v', color: '#e65050' },
          { id: 'r3', latex: '\\operatorname{clip}=1', color: '#e65050' },
          { id: 'r4', latex: '\\operatorname{tab1}=2', color: '#e65050' },
          { id: 'r5', latex: '\\operatorname{photo}(x,y)', color: '#e65050' },
        ],
      },
    ];
    const prog = buildProgram(files, 'main', { samplers, pendingMedia });
    const errMsg = (id: string) => {
      const r = prog.results.get(id);
      return r?.status === 'error' ? r.message : '';
    };
    expect(errMsg('r1')).toContain('メディアの関数名');
    expect(errMsg('r2')).toContain('メディアの関数名');
    expect(errMsg('r3')).toContain('メディアの関数名');
    expect(errMsg('r4')).toContain('タブ名');
    expect(prog.results.get('r5')?.status).toBe('plot');
  });
});
