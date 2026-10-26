import { useEffect, useRef, useState } from 'react';
import type { Snapshot } from '../project';

interface Props {
  history: Snapshot[];
  index: number;
  // グラフが描き終わるたびに増える数。これが増えるまで次のコマへ進まない
  frameSeq: number;
  onIndexChange: (i: number) => void;
  onExport: () => void;
  onClose: () => void;
}

// 1コマを表示する時間（ミリ秒）と、最後のコマの余韻
const FRAME_MS = 250;
const HOLD_MS = 1000;

export function Timelapse({ history, index, frameSeq, onIndexChange, onExport, onClose }: Props) {
  const [playing, setPlaying] = useState(false);
  const shownAt = useRef({ index: -1, seq: -1, time: 0 });

  // 再生: 今のコマが描き終わってから FRAME_MS 待って次のコマへ（重い式でもコマが抜けない）。
  // 最後のコマは HOLD_MS だけ余韻をとってから止まる
  useEffect(() => {
    if (!playing) return;
    if (shownAt.current.index !== index) shownAt.current = { index, seq: frameSeq, time: 0 };
    // まだ描き終わっていない
    if (frameSeq === shownAt.current.seq) return;
    if (shownAt.current.time === 0) shownAt.current.time = performance.now();
    const last = index >= history.length - 1;
    const wait = Math.max(0, (last ? FRAME_MS + HOLD_MS : FRAME_MS) - (performance.now() - shownAt.current.time));
    const id = setTimeout(() => {
      if (last) setPlaying(false);
      else onIndexChange(index + 1);
    }, wait);
    return () => clearTimeout(id);
  }, [playing, index, frameSeq, history.length, onIndexChange]);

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
        <button
          onClick={() => {
            if (!playing && index >= history.length - 1) onIndexChange(0);
            setPlaying((v) => !v);
          }}
        >
          {playing ? '⏸' : '▶'}
        </button>
        <input
          type="range"
          min={0}
          max={history.length - 1}
          value={index}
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
        <button onClick={onExport} title="1コマずつ描いて MP4 / GIF に（最後に余韻つき）">
          動画で書き出し
        </button>
        <button onClick={onClose}>閉じる</button>
      </div>
    </div>
  );
}
