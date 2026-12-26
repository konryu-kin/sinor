import { describe, expect, it } from 'vitest';
import { encodeCmykTiff, estimateExportSize, formatBytes, rgbToCmyk } from './exporters';

describe('CMYK 書き出し', () => {
  it('RGB → CMYK', () => {
    expect(rgbToCmyk(1, 1, 1)).toEqual([0, 0, 0, 0]);
    expect(rgbToCmyk(0, 0, 0)).toEqual([0, 0, 0, 1]);
    expect(rgbToCmyk(1, 0, 0)).toEqual([0, 1, 1, 0]);
  });

  it('TIFF の構造', () => {
    // 2×1 画素: 赤と透明
    const rgba = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 0, 0]);
    const tiff = encodeCmykTiff(2, 1, rgba);
    const dv = new DataView(tiff.buffer);
    expect(String.fromCharCode(tiff[0], tiff[1])).toBe('II');
    expect(dv.getUint16(2, true)).toBe(42);
    const ifd = dv.getUint32(4, true);
    const n = dv.getUint16(ifd, true);
    const tags = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const o = ifd + 2 + i * 12;
      const type = dv.getUint16(o + 2, true);
      tags.set(dv.getUint16(o, true), type === 3 && dv.getUint32(o + 4, true) === 1 ? dv.getUint16(o + 8, true) : dv.getUint32(o + 8, true));
    }
    expect(tags.get(256)).toBe(2);
    expect(tags.get(262)).toBe(5);
    expect(tags.get(277)).toBe(4);
    const px = tags.get(273)!;
    // 赤 = C0 M255 Y255 K0、透明 = 白 = 0,0,0,0
    expect([...tiff.slice(px, px + 8)]).toEqual([0, 255, 255, 0, 0, 0, 0, 0]);
    expect(tiff.length).toBe(px + 8);
  });
});

describe('書き出しサイズ概算', () => {
  it('formatBytes が単位を適切に整形する', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(120 * 1024)).toBe('120 KB');
    expect(formatBytes(2.5 * 1024 * 1024)).toBe('2.5 MB');
    expect(formatBytes(45 * 1024 * 1024)).toBe('45 MB');
    expect(formatBytes(1.25 * 1024 ** 3)).toBe('1.25 GB');
  });

  it('CMYK TIFF は実際の出力バイト数と一致する', () => {
    const rgba = new Uint8ClampedArray(10 * 5 * 4);
    const actual = encodeCmykTiff(10, 5, rgba).length;
    const est = estimateExportSize({ format: 'tiff-cmyk', width: 10, height: 5 });
    expect(est.exact).toBe(true);
    expect(est.minBytes).toBe(actual);
    expect(est.maxBytes).toBe(actual);
  });

  it('PNG / MP4 / GIF の目安ラベルを返す', () => {
    const png = estimateExportSize({ format: 'png', width: 1920, height: 1080 });
    expect(png.minBytes).toBeLessThan(png.maxBytes);
    expect(png.label).toContain('〜');

    const mp4NoAudio = estimateExportSize({ format: 'mp4', width: 1280, height: 720, fps: 30, durationSec: 5, withAudio: false });
    const mp4Audio = estimateExportSize({ format: 'mp4', width: 1280, height: 720, fps: 30, durationSec: 5, withAudio: true });
    expect(mp4Audio.maxBytes).toBeGreaterThan(mp4NoAudio.maxBytes);
    expect(mp4Audio.label).toMatch(/^最大 約 /);

    const gif = estimateExportSize({ format: 'gif', width: 640, height: 480, frameCount: 30 });
    expect(gif.minBytes).toBeLessThan(gif.maxBytes);
    expect(gif.label).toContain('〜');
  });
});
