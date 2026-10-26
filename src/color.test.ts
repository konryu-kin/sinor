import { describe, expect, it } from 'vitest';
import { cmykToProofRgb, proofImage, rgbToCmyk } from './engine/color';

describe('CMYK の色', () => {
  it('白と黒はそのまま', () => {
    expect(cmykToProofRgb(...rgbToCmyk(1, 1, 1)).map((v) => Math.round(v * 255))).toEqual([255, 255, 255]);
    const black = cmykToProofRgb(...rgbToCmyk(0, 0, 0)).map((v) => Math.round(v * 255));
    expect(Math.max(...black)).toBeLessThan(40);
  });

  it('RGB の鮮やかな青・緑はインクでは出せないのでくすむ', () => {
    const blue = cmykToProofRgb(...rgbToCmyk(0, 0, 1)).map((v) => Math.round(v * 255));
    expect(blue[2]).toBeLessThan(230);
    const green = cmykToProofRgb(...rgbToCmyk(0, 1, 0)).map((v) => Math.round(v * 255));
    expect(green[1]).toBeLessThan(230);
  });

  it('インクで出せる中間の色は、ほぼ元の明るさのまま（白っぽく薄くならない）', () => {
    // 50% の灰色・インク 50% のシアン
    const grey = cmykToProofRgb(...rgbToCmyk(0.5, 0.5, 0.5)).map((v) => v * 255);
    for (const v of grey) expect(Math.abs(v - 128)).toBeLessThan(20);
    expect(cmykToProofRgb(0.5, 0, 0, 0)[0] * 255).toBeCloseTo(127.5, 0);
    // 行の色によく使う青（#399ee6）: 赤の成分は元と同じ。緑と青はインクの分だけ暗くくすむが、明るくはならない
    const src = [0x39, 0x9e, 0xe6].map((v) => v / 255) as [number, number, number];
    const p = cmykToProofRgb(...rgbToCmyk(...src));
    expect(Math.abs(p[0] - src[0]) * 255).toBeLessThan(3);
    for (let ch = 0; ch < 3; ch++) expect(p[ch]).toBeLessThanOrEqual(src[ch] + 1 / 255);
  });

  it('画素の並びをその場で置き換える', () => {
    const px = new Uint8ClampedArray([0, 0, 255, 255, 255, 255, 255, 255]);
    proofImage(px);
    expect(px[2]).toBeLessThan(230);
    expect([px[4], px[5], px[6], px[7]]).toEqual([255, 255, 255, 255]);
  });
});
