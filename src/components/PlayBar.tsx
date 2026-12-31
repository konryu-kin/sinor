import { useEffect, useState, type CSSProperties } from 'react';
import { Compiler } from '../engine/compiler';
import { parseStatement } from '../engine/parser';
import type { TimeEndMode } from '../project';
import { CompactMathField } from './MathInput';

// 再生上限 tMax 欄で定数数式（例: 2pi, 2π, tau, pi/2, sqrt(2), e^2, 1/3）を評価する。
// 変数（x, y, z, t 等）や非正の値・非有限値は null を返す。
export function evalConstTimeExpr(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const plain = Number(s);
  if (Number.isFinite(plain)) return plain > 0 ? plain : null;
  const latex = s
    .replace(/π/g, '\\pi ')
    .replace(/τ/g, '\\tau ')
    .replace(/×/g, '\\cdot ')
    .replace(/÷/g, '/')
    .replace(/(?<![\\a-zA-Z])pi(?![a-zA-Z])/g, '\\pi ')
    .replace(/(?<![\\a-zA-Z])tau(?![a-zA-Z])/g, '\\tau ');
  try {
    const stmt = parseStatement(latex);
    if (stmt.kind !== 'expr' || stmt.ops.length !== 0 || stmt.clauses.length !== 0 || stmt.items.length !== 1) {
      return null;
    }
    const c = new Compiler(new Map(), new Map());
    const deps = c.dependencies(stmt.items[0], []);
    if (deps.size > 0) return null;
    const compiled = c.compile(stmt.items[0], []);
    if (compiled.pair || compiled.fns.length !== 1) return null;
    const v = compiled.fns[0](NaN, NaN, []);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

interface Props {
  playing: boolean;
  t: number;
  // スライダーの末尾（最大値）
  tMax: number;
  // 末尾を数式で入力したときの元の表記（例: "2pi"）
  tMaxExpr?: string;
  // 末尾に達したときの挙動
  tEnd: TimeEndMode;
  // 再生の速さ（1 = 1秒で t が 1 進む）
  speed: number;
  // 鳴らす tone の数
  tones: number;
  // t を使う式があるか
  animated: boolean;
  onTogglePlay: () => void;
  onResetTime: () => void;
  onSetTime: (t: number) => void;
  onSetTimeMax: (tMax: number, expr?: string) => void;
  onSetTimeEnd: (mode: TimeEndMode) => void;
  onSpeedChange: (speed: number) => void;
  // 再生スタイル・速度のドロップダウンをバー内に並べるか（詳細パネル側に出す場合は false）
  showSettings?: boolean;
}

export const SPEEDS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

export const END_MODES: readonly { id: TimeEndMode; label: string }[] = [
  { id: 'loop', label: 'ループ' },
  { id: 'stop', label: '末尾で停止' },
  { id: 'continue', label: 'そのまま進む' },
];

// グラフの下の再生バー: 再生 / 停止、t の値とスライダー（末尾可変）、末尾の挙動、速さ、t を 0 に戻す
export function PlayBar(p: Props) {
  const showSettings = p.showSettings ?? true;
  const max = Math.max(1e-6, p.tMax);
  const clamped = Math.min(Math.max(p.t, 0), max);
  const pct = (clamped / max) * 100;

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
      <div className="play-slider">
        <span className="play-bound">0</span>
        <input
          type="range"
          className="sp-range play-range"
          min={0}
          max={max}
          step="any"
          value={clamped}
          style={{ '--pct': `${pct}%` } as CSSProperties}
          onChange={(e) => p.onSetTime(Math.min(max, Math.max(0, Number(e.target.value))))}
          aria-label="時間 t"
        />
        <TimeMaxInput value={p.tMax} expr={p.tMaxExpr} onSet={p.onSetTimeMax} />
      </div>
      {showSettings && (
        <>
          <select
            className="speed"
            value={p.tEnd}
            onChange={(e) => p.onSetTimeEnd(e.target.value as TimeEndMode)}
            title="末尾に達したときの動き"
            aria-label="末尾に達したときの動き"
          >
            {END_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          <label className="play-speed-wrap" title="再生の速さ（×1 = 1秒で t が 1 進む）">
            <span className="play-speed-label">速度</span>
            <select
              className="speed"
              value={p.speed}
              onChange={(e) => p.onSpeedChange(Number(e.target.value))}
              aria-label="再生の速さ"
            >
              {SPEEDS.map((v) => (
                <option key={v} value={v}>
                  {v === 1 ? '×1 (等倍)' : `×${v}`}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <button onClick={p.onResetTime} title="t を 0 に戻す（Home）" aria-label="t を 0 に戻す">
        ⟲
      </button>
      {p.tones > 0 && <span className="meta-hint">音 {p.tones} 個</span>}
      {!p.animated && <span className="meta-hint">t を使う式がないので画面は変わりません</span>}
    </div>
  );
}

// t の入力欄。負の値は 0 に丸め、末尾を超える値を入れると末尾も自動で広がる
function TimeInput({ t, onSet }: { t: number; onSet: (t: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) {
      const v = Number(draft);
      if (draft.trim() !== '' && Number.isFinite(v)) onSet(Math.max(0, v));
    }
    setDraft(null);
  };
  return (
    <label className="meta-t" title="数値を入力して Enter（0 以上。末尾より大きい値を入れると末尾も更新されます）">
      <span className="t-var">t</span>=
      <input
        type="number"
        min={0}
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
            // ↑↓ は打ちかけの値から増減して、すぐ反映する（0 未満にはしない）
            e.preventDefault();
            const base = Number(draft ?? t);
            const raw = (Number.isFinite(base) ? base : t) + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 1 : 0.1);
            const v = Math.max(0, Math.round(raw * 1000) / 1000);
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

// スライダー末尾（最大値）の数式入力欄。正の定数または定数数式（2\pi, \tau, \frac{\pi}{2}, \sqrt{2} 等）を受け付ける
function TimeMaxInput({
  value,
  expr,
  onSet,
}: {
  value: number;
  expr?: string;
  onSet: (v: number, expr?: string) => void;
}) {
  const shown = expr ?? String(Math.round(value * 100) / 100);
  const [draft, setDraft] = useState(shown);
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    setDraft(shown);
    setInvalid(false);
  }, [shown]);

  const commit = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setDraft(shown);
      setInvalid(false);
      return true;
    }
    const v = evalConstTimeExpr(trimmed);
    if (v === null) {
      setInvalid(true);
      return false;
    }
    const isPlainNum = Number.isFinite(Number(trimmed));
    onSet(v, isPlainNum ? undefined : trimmed);
    setInvalid(false);
    return true;
  };

  return (
    <div
      className={'play-max-wrap' + (invalid ? ' invalid' : '')}
      title={`スライダーの末尾（正の定数・数式を入力して Enter、例: 2π, τ, π/2, √2） / 現在値 ≈ ${Math.round(value * 10000) / 10000}`}
    >
      <CompactMathField
        value={draft}
        placeholder="10"
        ariaLabel="時間 t の末尾"
        words={[]}
        onChange={(v) => {
          setDraft(v);
          if (invalid) setInvalid(false);
        }}
        onBlur={(v) => {
          if (!commit(v)) {
            setDraft(shown);
            setInvalid(false);
          }
        }}
        onEnter={(_shift, v) => {
          commit(v);
        }}
        onEscape={() => {
          setDraft(shown);
          setInvalid(false);
        }}
      />
    </div>
  );
}
