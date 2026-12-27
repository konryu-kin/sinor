// 画像・音声・動画を純粋関数（ExternalSampler）に変換し、IndexedDB で永続化するモジュール。
// - 画像: name(x, y) -> (r, g, b, a)（中央原点、横 [-1, 1]、縦 [-h/w, h/w]）
// - 音声: name(t) -> p（波形 -1..1）と nameSpec(t, Hz) -> b（スペクトログラム 0..1）
// - 動画: name(x, y, t) -> (r, g, b, a)（中央原点、横 [-1, 1]、縦 [-h/w, h/w]）

import { fftMagnitude } from './engine/fft';
import { createExternalSampler, type ExternalSampler, type SamplerBuffer } from './engine/samplers';

export { fftMagnitude };

export type MediaKind = 'image' | 'audio' | 'video';

export interface MediaAsset {
  id: string;
  // 数式内で使う関数名（英数字）
  name: string;
  kind: MediaKind;
  mime: string;
  fileName: string;
  size: number;
  width?: number;
  height?: number;
  duration?: number;
}

export interface DecodedMediaEntry {
  id: string;
  name: string;
  kind: SamplerBuffer['kind'];
  animated: boolean;
  buffer: SamplerBuffer;
}

let mediaVersion = 1;

// モノラル PCM 波形から STFT スペクトログラム（frames x bins, sqrt 量子化 0..255）を計算する
export function computeSpectrogram(
  samples: Float32Array,
  sampleRate: number,
  fftSize = 2048,
  maxFrames = 4096,
): Extract<SamplerBuffer, { kind: 'spec2d' }> {
  const duration = samples.length / Math.max(1, sampleRate);
  const nyquist = sampleRate / 2;
  const bins = fftSize >> 1;
  if (samples.length < fftSize) {
    return { kind: 'spec2d', frames: 1, bins, data: new Uint8Array(bins), duration, nyquist, version: mediaVersion++ };
  }
  const frames = Math.max(1, Math.min(maxFrames, Math.floor((samples.length - fftSize) / (fftSize >> 2)) + 1));
  const hop = frames > 1 ? (samples.length - fftSize) / (frames - 1) : 0;
  const win = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));

  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const data = new Uint8Array(frames * bins);
  for (let f = 0; f < frames; f++) {
    const start = Math.floor(f * hop);
    for (let i = 0; i < fftSize; i++) {
      re[i] = (samples[start + i] ?? 0) * win[i];
      im[i] = 0;
    }
    const mag = fftMagnitude(re, im);
    for (let b = 0; b < bins; b++) {
      // Hann 窓のコヒーレント利得 (0.5) を補正して線形振幅 (0..1) に揃え、sqrt 量子化で -96dB まで保持する
      const lin = Math.min(1, mag[b] * 2.0);
      data[f * bins + b] = Math.round(Math.sqrt(lin) * 255);
    }
  }
  return { kind: 'spec2d', frames, bins, data, duration, nyquist, version: mediaVersion++ };
}

// ---- メディアのデコード（ブラウザ API を使用） ----

export async function decodeMediaAsset(
  asset: MediaAsset,
  bytes: Uint8Array,
): Promise<{ entries: DecodedMediaEntry[]; meta: Partial<MediaAsset> }> {
  const blob = new Blob([bytes as BlobPart], { type: asset.mime });
  if (asset.kind === 'image') {
    const bmp = await createImageBitmap(blob);
    const origW = bmp.width;
    const origH = bmp.height;
    const maxSide = 2048;
    const ratio = Math.min(1, maxSide / Math.max(origW, origH, 1));
    const w = Math.max(1, Math.round(origW * ratio));
    const h = Math.max(1, Math.round(origH * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const img = ctx.getImageData(0, 0, w, h);
    const invAspect = h / w;
    const buffer: SamplerBuffer = {
      kind: 'rgba2d',
      width: w,
      height: h,
      data: img.data,
      xMin: -1,
      xMax: 1,
      yMin: -invAspect,
      yMax: invAspect,
      version: mediaVersion++,
    };
    return {
      entries: [{ id: `media:${asset.id}`, name: asset.name, kind: 'rgba2d', animated: false, buffer }],
      meta: { width: origW, height: origH },
    };
  }

  if (asset.kind === 'audio') {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    try {
      const ab = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
      const len = ab.length;
      const mono = new Float32Array(len);
      for (let ch = 0; ch < ab.numberOfChannels; ch++) {
        const chData = ab.getChannelData(ch);
        for (let i = 0; i < len; i++) mono[i] += chData[i] / ab.numberOfChannels;
      }
      const waveBuf: SamplerBuffer = {
        kind: 'wave1d',
        samples: mono,
        sampleRate: ab.sampleRate,
        duration: ab.duration,
        version: mediaVersion++,
      };
      const specBuf = computeSpectrogram(mono, ab.sampleRate);
      return {
        entries: [
          { id: `media:${asset.id}:wave`, name: asset.name, kind: 'wave1d', animated: false, buffer: waveBuf },
          { id: `media:${asset.id}:spec`, name: `${asset.name}Spec`, kind: 'spec2d', animated: false, buffer: specBuf },
        ],
        meta: { duration: ab.duration },
      };
    } finally {
      ctx.close().catch(() => {});
    }
  }

  // video: フレームを等間隔に抽出して video3d バッファにする
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('動画を読み込めませんでした'));
    });
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
    const vw = video.videoWidth || 320;
    const vh = video.videoHeight || 240;
    const maxSide = 640;
    const ratio = Math.min(1, maxSide / Math.max(vw, vh, 1));
    const w = Math.max(1, Math.round(vw * ratio));
    const h = Math.max(1, Math.round(vh * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const frameCount = Math.min(90, Math.max(12, Math.round(duration * 15)));
    const frames: Uint8ClampedArray[] = [];
    for (let i = 0; i < frameCount; i++) {
      const targetT = frameCount > 1 ? (i / (frameCount - 1)) * Math.max(0, duration - 0.02) : 0;
      await new Promise<void>((resolve) => {
        const done = () => {
          video.removeEventListener('seeked', done);
          resolve();
        };
        video.addEventListener('seeked', done);
        video.currentTime = targetT;
      });
      ctx.drawImage(video, 0, 0, w, h);
      frames.push(ctx.getImageData(0, 0, w, h).data);
    }
    const invAspect = h / w;
    const buffer: SamplerBuffer = {
      kind: 'video3d',
      width: w,
      height: h,
      duration,
      frames,
      xMin: -1,
      xMax: 1,
      yMin: -invAspect,
      yMax: invAspect,
      version: mediaVersion++,
    };
    return {
      entries: [{ id: `media:${asset.id}`, name: asset.name, kind: 'video3d', animated: true, buffer }],
      meta: { width: vw, height: vh, duration },
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function entriesToSamplers(entries: DecodedMediaEntry[]): Map<string, ExternalSampler> {
  const map = new Map<string, ExternalSampler>();
  for (const e of entries) {
    map.set(e.id, createExternalSampler(e.id, e.name, e.kind, e.animated, () => e.buffer));
  }
  return map;
}

// ファイル名から数式で使える関数名を作る（例: "My Photo.png" -> "myPhoto"）
export function mediaNameFromFile(fileName: string, existing: Set<string>): string {
  const stem = fileName.replace(/\.[^.]+$/, '');
  let base = stem.replace(/[^a-zA-Z0-9]/g, '');
  if (!base || /^[0-9]/.test(base)) base = 'media' + base;
  if (base.length === 1) base = base + 'img';
  if (!existing.has(base)) return base;
  let i = 2;
  while (existing.has(`${base}${i}`)) i++;
  return `${base}${i}`;
}

export function extFromMime(mime: string, fileName: string): string {
  const m = /\.([a-zA-Z0-9]+)$/.exec(fileName);
  if (m) return m[1].toLowerCase();
  if (mime.includes('png')) return 'png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('mp4')) return 'mp4';
  if (mime.includes('webm')) return 'webm';
  return 'bin';
}

// ---- IndexedDB 永続化（ブラウザ自動保存用。大きい音声・動画もリロードで消えない） ----

const DB_NAME = 'photon-media-v1';
const STORE_NAME = 'blobs';

function openMediaDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveMediaBlob(id: string, data: Uint8Array): Promise<void> {
  const db = await openMediaDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(data, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function loadMediaBlob(id: string): Promise<Uint8Array | null> {
  const db = await openMediaDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve(req.result instanceof Uint8Array ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function deleteMediaBlob(id: string): Promise<void> {
  const db = await openMediaDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearMediaBlobs(): Promise<void> {
  const db = await openMediaDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
