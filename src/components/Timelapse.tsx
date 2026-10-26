import { useEffect, useRef, useState, type RefObject } from 'react';
import { download, type Snapshot } from '../project';

interface Props {
  history: Snapshot[];
  index: number;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  onIndexChange: (i: number) => void;
  onClose: () => void;
}

// 1コマを表示する時間（ミリ秒）
const FRAME_MS = 250;

export function Timelapse({ history, index, canvasRef, onIndexChange, onClose }: Props) {
  const [playing, setPlaying] = useState(false);
  const [recording, setRecording] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const latestIndex = useRef(index);
  latestIndex.current = index;

  // 再生: 一定間隔で次のコマへ。最後まで行ったら止まる（録画中なら録画も終わる）
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      const next = latestIndex.current + 1;
      if (next >= history.length) {
        setPlaying(false);
        recorder.current?.stop();
        return;
      }
      onIndexChange(next);
    }, FRAME_MS);
    return () => clearInterval(id);
  }, [playing, history.length, onIndexChange]);

  const record = () => {
    const canvas = canvasRef.current;
    if (!canvas || typeof MediaRecorder === 'undefined') {
      alert('このブラウザは動画の書き出しに対応していません');
      return;
    }
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm' });
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.onstop = () => {
      setRecording(false);
      download(new Blob(chunks, { type: 'video/webm' }), 'photon-timelapse.webm');
    };
    recorder.current = rec;
    onIndexChange(0);
    rec.start();
    setRecording(true);
    setPlaying(true);
  };

  if (history.length === 0) {
    return (
      <div className="timelapse">
        <p>まだ作業の記録がありません。式を編集すると、数秒ごとに自動で記録されます。</p>
        <button onClick={onClose}>閉じる</button>
      </div>
    );
  }

  const snap = history[Math.min(index, history.length - 1)];
  return (
    <div className="timelapse">
      <div className="timelapse-row">
        <button onClick={() => setPlaying((v) => !v)} disabled={recording}>
          {playing ? '⏸' : '▶'}
        </button>
        <input
          type="range"
          min={0}
          max={history.length - 1}
          value={index}
          disabled={recording}
          onChange={(e) => onIndexChange(Number(e.target.value))}
        />
        <span className="timelapse-pos">
          {index + 1} / {history.length}
        </span>
      </div>
      <div className="timelapse-row">
        <span className="meta-hint">
          {new Date(snap.time).toLocaleString()}（{snap.file}）
        </span>
        <span className="sep" />
        <button onClick={record} disabled={recording}>
          {recording ? '録画中…' : '動画で書き出し'}
        </button>
        <button onClick={onClose} disabled={recording}>
          閉じる
        </button>
      </div>
    </div>
  );
}
