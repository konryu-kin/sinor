// 画像の書き出し（PNG、CMYK の TIFF）

import { download } from './project';

export function exportPng(canvas: HTMLCanvasElement) {
  canvas.toBlob((blob) => blob && download(blob, 'photon.png'), 'image/png');
}

// RGB → CMYK の単純な変換（ICC プロファイルによる色管理はしていない）
export function rgbToCmyk(r: number, g: number, b: number): [number, number, number, number] {
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 1];
  return [(1 - r - k) / (1 - k), (1 - g - k) / (1 - k), (1 - b - k) / (1 - k), k];
}

// 非圧縮の CMYK TIFF を作る（PhotometricInterpretation = 5: Separated）
export function encodeCmykTiff(width: number, height: number, rgba: Uint8ClampedArray, dpi = 72): Uint8Array {
  const pixelBytes = width * height * 4;
  const entries: [tag: number, type: number, count: number, value: number][] = [];
  // 値の置き場所: ヘッダー(8) + IFD + 追加データ + 画素
  const tagCount = 13;
  const ifdSize = 2 + tagCount * 12 + 4;
  const extraStart = 8 + ifdSize;
  const bitsOffset = extraStart; // BitsPerSample 8,8,8,8（SHORT×4 = 8 バイト）
  const xResOffset = bitsOffset + 8; // RATIONAL
  const yResOffset = xResOffset + 8;
  const pixelsOffset = yResOffset + 8;

  const SHORT = 3;
  const LONG = 4;
  const RATIONAL = 5;
  entries.push([256, LONG, 1, width]); // ImageWidth
  entries.push([257, LONG, 1, height]); // ImageLength
  entries.push([258, SHORT, 4, bitsOffset]); // BitsPerSample
  entries.push([259, SHORT, 1, 1]); // Compression: なし
  entries.push([262, SHORT, 1, 5]); // PhotometricInterpretation: Separated (CMYK)
  entries.push([273, LONG, 1, pixelsOffset]); // StripOffsets
  entries.push([277, SHORT, 1, 4]); // SamplesPerPixel
  entries.push([278, LONG, 1, height]); // RowsPerStrip
  entries.push([279, LONG, 1, pixelBytes]); // StripByteCounts
  entries.push([282, RATIONAL, 1, xResOffset]); // XResolution
  entries.push([283, RATIONAL, 1, yResOffset]); // YResolution
  entries.push([284, SHORT, 1, 1]); // PlanarConfiguration: まとめて
  entries.push([332, SHORT, 1, 1]); // InkSet: CMYK

  const buf = new Uint8Array(pixelsOffset + pixelBytes);
  const dv = new DataView(buf.buffer);
  // ヘッダー（リトルエンディアン）
  buf[0] = 0x49;
  buf[1] = 0x49;
  dv.setUint16(2, 42, true);
  dv.setUint32(4, 8, true);
  // IFD（タグは番号順）
  dv.setUint16(8, entries.length, true);
  entries.forEach(([tag, type, count, value], i) => {
    const o = 10 + i * 12;
    dv.setUint16(o, tag, true);
    dv.setUint16(o + 2, type, true);
    dv.setUint32(o + 4, count, true);
    if (type === SHORT && count === 1) dv.setUint16(o + 8, value, true);
    else dv.setUint32(o + 8, value, true);
  });
  dv.setUint32(10 + entries.length * 12, 0, true); // 次の IFD はない
  for (let i = 0; i < 4; i++) dv.setUint16(bitsOffset + i * 2, 8, true);
  dv.setUint32(xResOffset, dpi, true);
  dv.setUint32(xResOffset + 4, 1, true);
  dv.setUint32(yResOffset, dpi, true);
  dv.setUint32(yResOffset + 4, 1, true);

  // 画素。透明な部分は白（紙の色）として扱う
  for (let i = 0; i < width * height; i++) {
    const a = rgba[i * 4 + 3] / 255;
    const r = (rgba[i * 4] / 255) * a + (1 - a);
    const g = (rgba[i * 4 + 1] / 255) * a + (1 - a);
    const b = (rgba[i * 4 + 2] / 255) * a + (1 - a);
    const [c, m, y, k] = rgbToCmyk(r, g, b);
    const o = pixelsOffset + i * 4;
    buf[o] = Math.round(c * 255);
    buf[o + 1] = Math.round(m * 255);
    buf[o + 2] = Math.round(y * 255);
    buf[o + 3] = Math.round(k * 255);
  }
  return buf;
}

export function exportCmykTiff(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')!;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const tiff = encodeCmykTiff(canvas.width, canvas.height, data, Math.round(72 * (window.devicePixelRatio || 1)));
  download(new Blob([tiff as BlobPart], { type: 'image/tiff' }), 'photon-cmyk.tif');
}
