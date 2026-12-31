// 外部サンプラー（別タブの描画結果・画像・音声・動画）を純粋な数学関数として扱うための共通モジュール。
// CPU 評価（バイリニア／線形補間）と GPU テクスチャ供給の両方で同じデータ構造を使う。

export type SamplerBuffer =
  | {
      kind: 'rgba2d';
      width: number;
      height: number;
      data: Uint8ClampedArray;
      xMin: number;
      xMax: number;
      yMin: number;
      yMax: number;
      version: number;
    }
  | {
      kind: 'video3d';
      width: number;
      height: number;
      duration: number;
      // 等間隔に抽出したフレーム群（RGBA）。frames[i] が時刻 i / (frames.length - 1) * duration に対応
      frames: Uint8ClampedArray[];
      xMin: number;
      xMax: number;
      yMin: number;
      yMax: number;
      version: number;
    }
  | {
      kind: 'wave1d';
      samples: Float32Array;
      sampleRate: number;
      duration: number;
      version: number;
    }
  | {
      kind: 'spec2d';
      frames: number;
      bins: number;
      // 0..255 に量子化した振幅（frames * bins、行優先: frame * bins + bin）
      data: Uint8Array;
      duration: number;
      nyquist: number;
      version: number;
    };

export interface ExternalSampler {
  // テクスチャキャッシュ用の一意 ID（例: "tab:scene", "media:photo", "media:song:spec", "live:pointer"）
  id: string;
  // 数式内で使う関数名（例: "scene", "photo", "song", "song_spec", "pointer"）
  name: string;
  kind: SamplerBuffer['kind'] | 'live';
  argCount: number;
  returnDim: number;
  animated: boolean;
  // 因果的入力信号（pointer(t) 等）なら true（usesLiveInput の自動判定に使う）
  liveInput?: boolean;
  getBuffer: () => SamplerBuffer | null;
  // CPU 用: comp 番目の成分を返す（rgba2d/video3d は 0..3 = R,G,B,A、wave1d/spec2d は 0）
  evalComp: (comp: number, args: number[]) => number;
}

// 2D RGBA バッファからバイリニア補間で comp 成分（0..1）を読む。範囲外は 0
export function sampleRgba2d(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
  x: number,
  y: number,
  comp: number,
): number {
  if (width <= 0 || height <= 0 || !Number.isFinite(x) || !Number.isFinite(y)) return 0;
  const u = (x - xMin) / (xMax - xMin);
  const v = (y - yMin) / (yMax - yMin);
  if (u < 0 || u > 1 || v < 0 || v > 1) return 0;
  const fx = u * (width - 1);
  // 画像の y=0 は上端、数学の yMax が上端なので上下反転
  const fy = (1 - v) * (height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const i00 = (y0 * width + x0) * 4 + comp;
  const i10 = (y0 * width + x1) * 4 + comp;
  const i01 = (y1 * width + x0) * 4 + comp;
  const i11 = (y1 * width + x1) * 4 + comp;
  const top = data[i00] + (data[i10] - data[i00]) * tx;
  const bot = data[i01] + (data[i11] - data[i01]) * tx;
  return (top + (bot - top) * ty) / 255;
}

// 動画バッファから時刻 t のフレームを選び、(x, y) をバイリニア＋フレーム間線形補間で読む
export function sampleVideo3d(
  buf: Extract<SamplerBuffer, { kind: 'video3d' }>,
  x: number,
  y: number,
  t: number,
  comp: number,
): number {
  const n = buf.frames.length;
  if (n === 0 || !Number.isFinite(t)) return 0;
  if (n === 1 || buf.duration <= 0) {
    return sampleRgba2d(buf.frames[0], buf.width, buf.height, buf.xMin, buf.xMax, buf.yMin, buf.yMax, x, y, comp);
  }
  const f = Math.max(0, Math.min(1, t / buf.duration)) * (n - 1);
  const f0 = Math.floor(f);
  const f1 = Math.min(n - 1, f0 + 1);
  const frac = f - f0;
  const v0 = sampleRgba2d(buf.frames[f0], buf.width, buf.height, buf.xMin, buf.xMax, buf.yMin, buf.yMax, x, y, comp);
  if (frac <= 1e-6 || f0 === f1) return v0;
  const v1 = sampleRgba2d(buf.frames[f1], buf.width, buf.height, buf.xMin, buf.xMax, buf.yMin, buf.yMax, x, y, comp);
  return v0 + (v1 - v0) * frac;
}

// 1D 波形バッファから時刻 t（秒）の振幅（-1..1）を線形補間で読む
export function sampleWave1d(buf: Extract<SamplerBuffer, { kind: 'wave1d' }>, t: number): number {
  const n = buf.samples.length;
  if (n === 0 || !Number.isFinite(t) || t < 0 || t > buf.duration) return 0;
  const pos = t * buf.sampleRate;
  const i0 = Math.floor(pos);
  if (i0 < 0 || i0 >= n) return 0;
  const i1 = Math.min(i0 + 1, n - 1);
  const frac = pos - i0;
  return buf.samples[i0] + (buf.samples[i1] - buf.samples[i0]) * frac;
}

// 2D スペクトログラムバッファから時刻 t（秒）・周波数 hz（Hz）の強度（0..1）をバイリニア補間で読む
export function sampleSpec2d(buf: Extract<SamplerBuffer, { kind: 'spec2d' }>, t: number, hz: number): number {
  if (buf.frames <= 0 || buf.bins <= 0 || !Number.isFinite(t) || !Number.isFinite(hz)) return 0;
  if (t < 0 || t > buf.duration || hz < 0 || hz > buf.nyquist) return 0;
  const u = buf.duration > 0 ? t / buf.duration : 0;
  const v = buf.nyquist > 0 ? hz / buf.nyquist : 0;
  const fx = u * (buf.frames - 1);
  const fy = v * (buf.bins - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, buf.frames - 1);
  const y1 = Math.min(y0 + 1, buf.bins - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const v00 = buf.data[x0 * buf.bins + y0];
  const v10 = buf.data[x1 * buf.bins + y0];
  const v01 = buf.data[x0 * buf.bins + y1];
  const v11 = buf.data[x1 * buf.bins + y1];
  const a = v00 + (v10 - v00) * tx;
  const b = v01 + (v11 - v01) * tx;
  const q = (a + (b - a) * ty) / 255;
  return q * q;
}

export function createExternalSampler(
  id: string,
  name: string,
  kind: SamplerBuffer['kind'],
  animated: boolean,
  getBuffer: () => SamplerBuffer | null,
): ExternalSampler {
  const argCount = kind === 'wave1d' ? 1 : kind === 'video3d' ? 3 : 2;
  const returnDim = kind === 'rgba2d' || kind === 'video3d' ? 4 : 1;
  return {
    id,
    name,
    kind,
    argCount,
    returnDim,
    animated,
    getBuffer,
    evalComp(comp, args) {
      const buf = getBuffer();
      if (!buf) return 0;
      switch (buf.kind) {
        case 'rgba2d':
          return sampleRgba2d(buf.data, buf.width, buf.height, buf.xMin, buf.xMax, buf.yMin, buf.yMax, args[0], args[1], comp);
        case 'video3d':
          return sampleVideo3d(buf, args[0], args[1], args[2], comp);
        case 'wave1d':
          return sampleWave1d(buf, args[0]);
        case 'spec2d':
          return sampleSpec2d(buf, args[0], args[1]);
      }
    },
  };
}
