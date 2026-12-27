// 動画の書き出し（MP4、GIF）と、音のオフライン合成。
//
// 画面を録画するのではなく、1コマずつ決まった t で描いてからつなげる（オフラインレンダリング）。
// だから描くのに時間がかかる式でも、コマが抜けたりずれたりしない。
// 音も同じように、決まった t の値から波形を1サンプルずつ計算して作る。

import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { SpecSynth } from './engine/audio';
import { clock } from './engine/compiler';
import type { Tone } from './engine/program';

export interface Progress {
  done: number;
  total: number;
  phase: string;
}

// 書き出す動画の1コマ: 画像と、表示する長さ（マイクロ秒）
export interface VideoFrameSpec {
  image: ImageData;
  durationUs: number;
}

export class Cancelled extends Error {}

// ---- 音 ----

// 周波数・音量の変化を追従させる時間（秒）。再生中の音（audio.ts）と同じ
const SMOOTHING = 0.015;
// 何サンプルごとに式を計算し直すか（48000Hz なら 1.5kHz ごと）
const CONTROL = 32;

// tone を t0 から duration 秒ぶん（t は speed 倍で進む）合成して、モノラルの波形を返す
export function synthesizeTones(
  tones: Tone[],
  opts: { t0: number; speed: number; duration: number; sampleRate: number },
): Float32Array {
  const { t0, speed, duration, sampleRate: sr } = opts;
  const n = Math.max(0, Math.round(duration * sr));
  const out = new Float32Array(n);
  const k = 1 - Math.exp(-1 / (sr * SMOOTHING));
  const saved = clock.t;
  try {
    for (const tone of tones) {
      if (tone.kind === 'wave') {
        for (let i = 0; i < n; i++) {
          clock.t = t0 + (i / sr) * speed;
          let v: number;
          try {
            v = tone.fn(NaN, NaN, []);
          } catch {
            v = 0;
          }
          if (Number.isFinite(v)) out[i] += Math.max(-2, Math.min(2, v));
        }
        continue;
      }
      if (tone.kind === 'spec') {
        const synth = new SpecSynth();
        synth.renderAdd(out, n, tone, t0, speed, sr);
        continue;
      }
      let phase = 0;
      let f = 0;
      let a = 0;
      let first = true;
      for (let s = 0; s < n; s += CONTROL) {
        clock.t = t0 + (s / sr) * speed;
        let ft: number;
        let at: number;
        try {
          ft = tone.freq(NaN, NaN, []);
          at = tone.amp(NaN, NaN, []);
        } catch {
          ft = NaN;
          at = 0;
        }
        const ok = Number.isFinite(ft) && ft > 0 && ft < 20000 && Number.isFinite(at);
        const targetA = ok ? Math.min(Math.max(at, 0), 1) : 0;
        const targetF = ok ? ft : f;
        if (first) {
          f = targetF;
          first = false;
        }
        const end = Math.min(n, s + CONTROL);
        for (let i = s; i < end; i++) {
          // 少しずつ目標へ近づける（急に変えるとプツッと鳴る）
          f += (targetF - f) * k;
          a += (targetA - a) * k;
          // 位相を積み重ねるので、周波数が変わっても波がつながる
          phase += (2 * Math.PI * f) / sr;
          if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
          out[i] += a * Math.sin(phase);
        }
      }
    }
  } finally {
    clock.t = saved;
  }
  // 全体の音量（再生中と同じ 0.5）と、重なって大きくなりすぎたときの柔らかい頭打ち
  for (let i = 0; i < n; i++) out[i] = Math.tanh(out[i] * 0.5);
  // 最初と最後をごく短くフェードして、ブツッという音を防ぐ
  const fade = Math.min(n >> 1, Math.round(sr * 0.005));
  for (let i = 0; i < fade; i++) {
    out[i] *= i / fade;
    out[n - 1 - i] *= i / fade;
  }
  return out;
}

// ---- MP4 ----

export const MP4_AUDIO_BITRATE = 192_000;

export function mp4VideoBitrate(width: number, height: number, fps: number): number {
  // 細い線がつぶれないように、画素数に合わせて多めに
  return Math.min(50e6, Math.max(4e6, width * height * fps * 0.25));
}

async function pickVideoCodec(width: number, height: number, fps: number): Promise<string> {
  // H.264 の High → Main → Baseline の順に、この大きさで使えるものを探す
  for (const codec of ['avc1.640034', 'avc1.4d0034', 'avc1.640028', 'avc1.42003e', 'avc1.42001f']) {
    const r = await VideoEncoder.isConfigSupported({ codec, width, height, framerate: fps, bitrate: 8e6 });
    if (r.supported) return codec;
  }
  throw new Error('このブラウザは H.264 の書き出しに対応していません（Chrome / Edge を使ってください）');
}

async function pickAudioCodec(sampleRate: number): Promise<{ codec: string; muxer: 'aac' | 'opus' } | null> {
  if (typeof AudioEncoder === 'undefined') return null;
  for (const [codec, muxer] of [
    ['mp4a.40.2', 'aac'],
    ['opus', 'opus'],
  ] as const) {
    const r = await AudioEncoder.isConfigSupported({ codec, sampleRate, numberOfChannels: 1, bitrate: MP4_AUDIO_BITRATE });
    if (r.supported) return { codec, muxer };
  }
  return null;
}

export async function encodeMp4(opts: {
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  getFrame: (i: number) => Promise<VideoFrameSpec>;
  audio?: { samples: Float32Array; sampleRate: number } | null;
  onProgress: (p: Progress) => void;
  signal: AbortSignal;
}): Promise<{ blob: Blob; note: string | null }> {
  if (typeof VideoEncoder === 'undefined') throw new Error('このブラウザは動画の書き出し（WebCodecs）に対応していません');
  const { width, height, fps, frameCount } = opts;
  const videoCodec = await pickVideoCodec(width, height, fps);
  const audioCodec = opts.audio ? await pickAudioCodec(opts.audio.sampleRate) : null;
  const note = opts.audio && !audioCodec ? 'このブラウザでは音を圧縮できないため、音なしで書き出しました' : null;

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width, height, frameRate: fps },
    audio: audioCodec && opts.audio ? { codec: audioCodec.muxer, numberOfChannels: 1, sampleRate: opts.audio.sampleRate } : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let failure: Error | null = null;
  const ve = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => (failure = e as Error),
  });
  ve.configure({
    codec: videoCodec,
    width,
    height,
    framerate: fps,
    bitrate: mp4VideoBitrate(width, height, fps),
    avc: { format: 'avc' },
  });

  let timestamp = 0;
  let encoded = 0;
  const step = 1e6 / fps;
  for (let i = 0; i < frameCount; i++) {
    if (opts.signal.aborted) throw new Cancelled();
    if (failure) throw failure;
    opts.onProgress({ done: i, total: frameCount, phase: 'コマを描いています' });
    const { image, durationUs } = await opts.getFrame(i);
    // 長く映すコマ（タイムラプスの余韻など）は 1/fps ごとに同じ絵を繰り返す。
    // 最後のコマの長さを無視するプレーヤーがあるので、長さだけに頼らない
    const end = timestamp + durationUs;
    while (end - timestamp > 1) {
      const d = Math.min(step, end - timestamp);
      const frame = new VideoFrame(image.data, {
        format: 'RGBA',
        codedWidth: width,
        codedHeight: height,
        timestamp: Math.round(timestamp),
        duration: Math.round(d),
      });
      ve.encode(frame, { keyFrame: encoded % Math.max(1, Math.round(fps * 2)) === 0 });
      frame.close();
      encoded++;
      timestamp += d;
      // 圧縮が追いつくのを待つ（メモリを使いすぎないように）
      while (ve.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 5));
    }
  }
  await ve.flush();
  ve.close();

  if (audioCodec && opts.audio) {
    opts.onProgress({ done: frameCount, total: frameCount, phase: '音を圧縮しています' });
    const { samples, sampleRate } = opts.audio;
    const ae = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (e) => (failure = e as Error),
    });
    ae.configure({ codec: audioCodec.codec, sampleRate, numberOfChannels: 1, bitrate: MP4_AUDIO_BITRATE });
    const BLOCK = 1024;
    for (let s = 0; s < samples.length; s += BLOCK) {
      const data = samples.slice(s, Math.min(samples.length, s + BLOCK));
      const ad = new AudioData({
        format: 'f32-planar',
        sampleRate,
        numberOfFrames: data.length,
        numberOfChannels: 1,
        timestamp: Math.round((s / sampleRate) * 1e6),
        data,
      });
      ae.encode(ad);
      ad.close();
    }
    await ae.flush();
    ae.close();
  }
  if (failure) throw failure;

  muxer.finalize();
  return { blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }), note };
}

// ---- GIF ----

export async function encodeGif(opts: {
  width: number;
  height: number;
  frameCount: number;
  getFrame: (i: number) => Promise<VideoFrameSpec>;
  onProgress: (p: Progress) => void;
  signal: AbortSignal;
}): Promise<Blob> {
  const gif = GIFEncoder();
  for (let i = 0; i < opts.frameCount; i++) {
    if (opts.signal.aborted) throw new Cancelled();
    opts.onProgress({ done: i, total: opts.frameCount, phase: 'コマを描いています' });
    const { image, durationUs } = await opts.getFrame(i);
    // GIF は 256 色まで。コマごとに色を選び直す
    const palette = quantize(image.data, 256);
    const index = applyPalette(image.data, palette);
    gif.writeFrame(index, opts.width, opts.height, { palette, delay: Math.round(durationUs / 1000) });
    // 画面が固まらないように、ときどき休む
    await new Promise((r) => setTimeout(r, 0));
  }
  gif.finish();
  return new Blob([gif.bytes() as BlobPart], { type: 'image/gif' });
}
