// 画像の書き出し（RGB の PNG、CMYK の TIFF）と書き出しサイズの概算

import { rgbToCmyk } from './engine/color';
import { download } from './project';
import { MP4_AUDIO_BITRATE, mp4VideoBitrate } from './video';

export { rgbToCmyk };

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export type ExportSizeSpec =
  | { format: 'png'; width: number; height: number }
  | { format: 'tiff-cmyk'; width: number; height: number }
  | { format: 'mp4'; width: number; height: number; fps: number; durationSec: number; withAudio: boolean }
  | { format: 'gif'; width: number; height: number; frameCount: number };

export interface SizeEstimate {
  minBytes: number;
  maxBytes: number;
  exact?: boolean;
  label: string;
}

// CMYK TIFF のヘッダー（8 + IFD 162 + 追加データ 24）
const CMYK_TIFF_HEADER_BYTES = 194;

// 書き出しファイルのサイズを概算する（CMYK TIFF はほぼ正確、MP4 は目標ビットレート上限、PNG/GIF はレンジ）
export function estimateExportSize(spec: ExportSizeSpec): SizeEstimate {
  const px = Math.max(0, spec.width * spec.height);
  switch (spec.format) {
    case 'tiff-cmyk': {
      const bytes = CMYK_TIFF_HEADER_BYTES + px * 4;
      return { minBytes: bytes, maxBytes: bytes, exact: true, label: `約 ${formatBytes(bytes)}` };
    }
    case 'png': {
      const minBytes = Math.max(1024, px * 0.08);
      const maxBytes = Math.max(4096, px * 1.5);
      return { minBytes, maxBytes, label: `約 ${formatBytes(minBytes)} 〜 ${formatBytes(maxBytes)}` };
    }
    case 'mp4': {
      const dur = Math.max(0, spec.durationSec);
      const bps = mp4VideoBitrate(spec.width, spec.height, spec.fps) + (spec.withAudio ? MP4_AUDIO_BITRATE : 0);
      const maxBytes = Math.max(4096, (bps / 8) * dur * 1.05);
      return { minBytes: maxBytes * 0.2, maxBytes, label: `最大 約 ${formatBytes(maxBytes)}` };
    }
    case 'gif': {
      const n = Math.max(0, spec.frameCount);
      // gifenc はディザリングなしの 256 色減色なので LZW 圧縮が比較的よく効く
      const minBytes = Math.max(1024, px * n * 0.04);
      const maxBytes = Math.max(4096, px * n * 0.25);
      return { minBytes, maxBytes, label: `約 ${formatBytes(minBytes)} 〜 ${formatBytes(maxBytes)}` };
    }
  }
}

// RGBA の画素を PNG にする
export async function encodePng(img: ImageData): Promise<Blob> {
  const c = new OffscreenCanvas(img.width, img.height);
  c.getContext('2d')!.putImageData(img, 0, 0);
  return c.convertToBlob({ type: 'image/png' });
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

// 色モードに合わせて保存する: RGB → PNG、CMYK → CMYK の TIFF（書き出したバイト数を返す）
export async function saveImage(img: ImageData, colorMode: 'rgb' | 'cmyk', name = 'photon'): Promise<number> {
  if (colorMode === 'cmyk') {
    const tiff = encodeCmykTiff(img.width, img.height, img.data);
    const blob = new Blob([tiff as BlobPart], { type: 'image/tiff' });
    download(blob, `${name}-cmyk.tif`);
    return blob.size;
  }
  const blob = await encodePng(img);
  download(blob, `${name}.png`);
  return blob.size;
}
