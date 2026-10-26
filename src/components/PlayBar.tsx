import { useState } from 'react';

interface Props {
  playing: boolean;
  t: number;
  // 再生の速さ（1 = 1秒で t が 1 進む）
  speed: number;
  // 鳴らす tone の数
  tones: number;
  // t を使う式があるか
  animated: boolean;
  onTogglePlay: () => void;
  onResetTime: () => void;
  onSetTime: (t: number) => void;
  onSpeedChange: (speed: number) => void;
}

export const SPEEDS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

// グラフの下の再生バー: 再生 / 停止、t の値、速さ、t を 0 に戻す
export function PlayBar(p: Props) {
  return (
    <div className="play-bar">
      <button
        className="play"
        onClick={p.onTogglePlay}
        title="時間 t を進める（音も鳴ります）。式の入力中でなければ Space でも"
        aria-label={p.playing ? '停止' : '再生'}
      >
        {p.playing ? (
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 1.5 H5 V10.5 H2.5 Z M7 1.5 H9.5 V10.5 H7 Z" fill="currentColor" />
          </svg>
        ) : (
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M3 1.5 L10 6 L3 10.5 Z" fill="currentColor" />
          </svg>
        )}
      </button>
      <TimeInput t={p.t} onSet={p.onSetTime} />
      <select
        className="speed"
        value={p.speed}
        onChange={(e) => p.onSpeedChange(Number(e.target.value))}
        title="再生の速さ（等倍 = 1秒で t が 1 進む）"
        aria-label="再生の速さ"
      >
        {SPEEDS.map((v) => (
          <option key={v} value={v}>
            {v === 1 ? '等倍' : `×${v}`}
          </option>
        ))}
      </select>
      <button onClick={p.onResetTime} title="t を 0 に戻す（Home）" aria-label="t を 0 に戻す">
        ⟲
      </button>
      {p.tones > 0 && <span className="meta-hint">音 {p.tones} 個</span>}
      {!p.animated && <span className="meta-hint">t を使う式がないので画面は変わりません</span>}
    </div>
  );
}

// t の入力欄。編集していないときは今の t を表示し、Enter か欄の外に出たときに設定する
function TimeInput({ t, onSet }: { t: number; onSet: (t: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) {
      const v = Number(draft);
      if (draft.trim() !== '' && Number.isFinite(v)) onSet(v);
    }
    setDraft(null);
  };
  return (
    <label className="meta-t" title="数値を入力して Enter（↑↓ で ±0.1、Shift で ±1）。式の入力中でなければ ← → で t を動かせます">
      <span className="t-var">t</span>=
      <input
        type="number"
        step={0.1}
        value={draft ?? String(Math.round(t * 100) / 100)}
        onFocus={(e) => {
          setDraft(String(Math.round(t * 1000) / 1000));
          e.target.select();
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            // ↑↓ は打ちかけの値から増減して、すぐ反映する
            e.preventDefault();
            const base = Number(draft ?? t);
            const v = Math.round(((Number.isFinite(base) ? base : t) + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 1 : 0.1)) * 1000) / 1000;
            setDraft(String(v));
            onSet(v);
          } else if (e.key === 'Enter') {
            commit();
            (e.target as HTMLInputElement).blur();
          } else if (e.key === 'Escape') {
            setDraft(null);
            (e.target as HTMLInputElement).blur();
          }
        }}
      />
    </label>
  );
}
