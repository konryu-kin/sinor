// 画像の書き出し（RGB の PNG、CMYK の TIFF）と書き出しサイズの概算

import { rgbToCmyk } from './engine/color';
import { download, downloadMedia, type MediaSaveResult } from './project';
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
  | { format: 'svg'; width: number; height: number }
  | { format: 'tiff-cmyk'; width: number; height: number }
  | { format: 'mp4'; width: number; height: number; fps: number; durationSec: number; withAudio: boolean }
  | { format: 'gif'; width: number; height: number; frameCount: number }
  | { format: 'png-seq'; width: number; height: number; frameCount: number };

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
    case 'svg': {
      return { minBytes: 4096, maxBytes: 512 * 1024, label: '約 数 KB 〜 数百 KB（式の複雑さによる）' };
    }
    case 'png-seq': {
      const n = Math.max(1, spec.frameCount);
      const minBytes = Math.max(1024, px * 0.08 * n);
      const maxBytes = Math.max(4096, px * 1.5 * n);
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

// 色モードに合わせて保存する: RGB → PNG、CMYK → CMYK の TIFF（モバイルでは写真アプリ保存向けの共有シートを優先）
export async function saveImage(
  img: ImageData,
  colorMode: 'rgb' | 'cmyk',
  name = 'photon',
): Promise<{ size: number; blob: Blob; filename: string; how: MediaSaveResult }> {
  if (colorMode === 'cmyk') {
    const tiff = encodeCmykTiff(img.width, img.height, img.data);
    const blob = new Blob([tiff as BlobPart], { type: 'image/tiff' });
    const filename = `${name}-cmyk.tif`;
    const how = await downloadMedia(blob, filename);
    return { size: blob.size, blob, filename, how };
  }
  const blob = await encodePng(img);
  const filename = `${name}.png`;
  const how = await downloadMedia(blob, filename);
  return { size: blob.size, blob, filename, how };
}

export function saveSvg(svg: string, name = 'photon'): number {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  download(blob, `${name}.svg`);
  return blob.size;
}

// 非圧縮（STORE）の標準 ZIP アーカイブを組み立てる（連番 PNG の書き出し用・外部依存なし）
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZip(entries: { name: string; data: Uint8Array }[]): Blob {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const crc = crc32(e.data);
    const size = e.data.length;

    const local = new Uint8Array(30 + nameBytes.length + size);
    const ldv = new DataView(local.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true); // UTF-8 ファイル名
    ldv.setUint16(8, 0, true); // STORE
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, size, true);
    ldv.setUint32(22, size, true);
    ldv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(e.data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(central.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true); // UTF-8 ファイル名
    cdv.setUint16(10, 0, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, size, true);
    cdv.setUint32(24, size, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralSize = centrals.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, centralSize, true);
  edv.setUint32(16, offset, true);

  return new Blob([...locals, ...centrals, eocd] as BlobPart[], { type: 'application/zip' });
}

// ZIP アーカイブを展開して「ファイル名 → バイト列」の Map を返す（STORE と DEFLATE に対応・外部依存なし）
export async function readZip(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // 末尾から EOCD (0x06054b50) を探す
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP ファイルの形式が正しくありません');
  const total = dv.getUint16(eocd + 10, true);
  let pos = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder('utf-8');
  const out = new Map<string, Uint8Array>();

  for (let n = 0; n < total; n++) {
    if (pos + 46 > bytes.length || dv.getUint32(pos, true) !== 0x02014b50) break;
    const method = dv.getUint16(pos + 10, true);
    const compSize = dv.getUint32(pos + 20, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localOff = dv.getUint32(pos + 42, true);
    const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (localOff + 30 > bytes.length || dv.getUint32(localOff, true) !== 0x04034b50) continue;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = bytes.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      out.set(name, new Uint8Array(raw));
    } else if (method === 8 && typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(new Uint8Array(raw));
      writer.close();
      const ab = await new Response(ds.readable).arrayBuffer();
      out.set(name, new Uint8Array(ab));
    } else {
      throw new Error(`未対応の ZIP 圧縮方式です (method=${method})`);
    }
  }
  return out;
}
