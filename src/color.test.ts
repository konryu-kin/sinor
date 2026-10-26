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

  it('画素の並びをその場で置き換える', () => {
    const px = new Uint8ClampedArray([0, 0, 255, 255, 255, 255, 255, 255]);
    proofImage(px);
    expect(px[2]).toBeLessThan(230);
    expect([px[4], px[5], px[6], px[7]]).toEqual([255, 255, 255, 255]);
  });
});
