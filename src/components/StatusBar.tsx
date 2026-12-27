import { useEffect, useRef, useState } from 'react';
import type { Program } from '../engine/program';
import type { RenderStats } from '../engine/renderer';
import type { GraphStyle } from '../engine/style';
import { timeOrder, type Throughput } from '../timeOrder';

interface Props {
  stats: RenderStats | null;
  program: Program;
  throughput: Throughput;
  step: number;
  graph: GraphStyle;
  cursor: { x: number; y: number } | null;
  viewScale: number;
  onExport: () => void;
}

const STATS_INTERVAL_MS = 500;

// ズーム倍率に合わせてカーソル座標の小数桁数を決める
function fmtCoord(v: number, scale: number): string {
  const decimals = Math.max(2, Math.min(6, Math.ceil(Math.log10(Math.max(1, scale))) + 1));
  const rounded = Math.abs(v) < 10 ** -(decimals + 1) ? 0 : v;
  return rounded.toFixed(decimals);
}

// いちばん下のステータスバー。描画の状況・カーソル座標・設定・書き出しを1行で見せる（詳しくはメタ情報）
export function StatusBar(p: Props) {
  // 再生中に数値が速すぎて読めなくならないよう、描画時間の表示更新は 500ms ごとに間引く
  const [shown, setShown] = useState<RenderStats | null>(p.stats);
  const lastUpdateRef = useRef(0);
  useEffect(() => {
    if (!p.stats) {
      setShown(null);
      return;
    }
    const now = performance.now();
    const elapsed = now - lastUpdateRef.current;
    if (elapsed >= STATS_INTERVAL_MS) {
      lastUpdateRef.current = now;
      setShown(p.stats);
      return;
    }
    const id = window.setTimeout(() => {
      lastUpdateRef.current = performance.now();
      setShown(p.stats);
    }, STATS_INTERVAL_MS - elapsed);
    return () => window.clearTimeout(id);
  }, [p.stats]);

  const s = shown;
  let problems = p.stats?.warnings.size ?? 0;
  for (const r of p.program.results.values()) if (r.status === 'error' || r.status === 'unsupported') problems++;
  const order = s
    ? s.cpuOps > 0
      ? timeOrder(s.cpuOps / p.throughput.opsPerMs)
      : timeOrder(s.ms)
    : null;
  return (
    <footer className="status-bar">
      <span title="直前のフレームの描画時間と時間のオーダー（500ms ごとに更新）">
        描画 {s ? `${s.ms.toFixed(1)} ms` : '—'}
        {order && <span className="sb-order"> (~{order})</span>}
      </span>
      {p.cursor && (
        <span className="sb-coord" title="グラフ上のポインター位置">
          ポインター位置 ({fmtCoord(p.cursor.x, p.viewScale)}, {fmtCoord(p.cursor.y, p.viewScale)})
        </span>
      )}
      {problems > 0 && <span className="sb-err">問題 {problems}</span>}
      <span className="sep" />
      <span className="sb-wide" title="描画精度（ピクセル刻み）">
        精度 {p.step}px
      </span>
      <span title="色モード">{p.graph.colorMode === 'cmyk' ? 'CMYK' : 'RGB'}</span>
      <button type="button" className="sb-export" onClick={p.onExport} title="画像・動画・SVG・連番 PNG を書き出し">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.5v7.5" />
          <path d="M5 7l3 3 3-3" />
          <path d="M3 12.5h10" />
        </svg>
        <span>書き出し</span>
      </button>
    </footer>
  );
}
