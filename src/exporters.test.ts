import { describe, expect, it } from 'vitest';
import { encodeCmykTiff, rgbToCmyk } from './exporters';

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
