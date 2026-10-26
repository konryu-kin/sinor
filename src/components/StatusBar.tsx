import type { Program } from '../engine/program';
import type { RenderMode, RenderStats } from '../engine/renderer';
import type { GraphStyle } from '../engine/style';
import { compact, sci, timeOrder, type Throughput } from '../timeOrder';

interface Props {
  stats: RenderStats | null;
  program: Program;
  throughput: Throughput;
  mode: RenderMode;
  step: number;
  // 許容誤差の指数（10^tolExp）。null は 0
  tolExp: number | null;
  graph: GraphStyle;
  onExport: () => void;
}

// いちばん下のステータスバー。描画の状況と今の設定を1行で見せる（詳しくはメタ情報）
export function StatusBar(p: Props) {
  const s = p.stats;
  let problems = s?.warnings.size ?? 0;
  for (const r of p.program.results.values()) if (r.status === 'error' || r.status === 'unsupported') problems++;
  return (
    <footer className="status-bar">
      <span title="描画の計算をしたスレッド。Worker なら重い式でも画面の操作は止まりません">
        <span className={'sb-dot' + (s?.thread === 'main' ? ' main' : '')} aria-hidden="true" />
        {s?.thread === 'main' ? 'メインスレッド' : 'Worker'}
      </span>
      <span>描画 {s ? `${s.ms.toFixed(1)} ms` : '—'}</span>
      <span className="sb-wide">評価 {s ? compact(s.samples) : '—'}</span>
      <span className="sb-wide" title="推定演算数と、この端末での時間の桁">
        演算 {s ? sci(s.ops) : '—'}
        {/* GPU だけで描いたときは CPU の時間がないので出さない */}
        {s && s.cpuOps > 0 && ` · ~${timeOrder(s.cpuOps / p.throughput.opsPerMs)}`}
      </span>
      {problems > 0 && <span className="sb-err">問題 {problems}</span>}
      <span className="sep" />
      <span className="sb-wide">
        {p.mode === 'gpu' ? 'GPU' : 'CPU'} · {p.step} px
      </span>
      <span className="sb-wide">誤差 {p.tolExp === null ? '0' : `10^${p.tolExp}`}</span>
      <span>{p.graph.colorMode === 'cmyk' ? 'CMYK' : 'RGB'}</span>
      <button onClick={p.onExport} title="画像・動画の書き出し">
        書き出し
      </button>
    </footer>
  );
}
