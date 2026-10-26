import type { Program } from '../engine/program';
import type { RenderStats, View } from '../engine/renderer';

interface Props {
  stats: RenderStats | null;
  program: Program;
  view: View;
  canvasSize: { w: number; h: number };
  step: number;
  onStepChange: (step: number) => void;
  onResetView: () => void;
  onExport: () => void;
  onImport: () => void;
}

export function MetaPanel(p: Props) {
  const counts = { plot: 0, definition: 0, error: 0 };
  for (const r of p.program.results.values()) {
    if (r.status === 'plot') counts.plot++;
    else if (r.status === 'definition' || r.status === 'value') counts.definition++;
    else if (r.status === 'error' || r.status === 'unsupported') counts.error++;
  }

  const halfW = p.canvasSize.w / 2 / p.view.scale;
  const halfH = p.canvasSize.h / 2 / p.view.scale;
  // 拡大すると両端の値が近くなるので、違いが見える桁数まで表示する
  const range = (c: number, h: number) => {
    const d = Math.ceil(Math.log10(Math.abs(c) / h + 1)) + 3;
    // 起動直後はキャンバスの大きさが 0 で h = 0 になる
    const digits = Number.isFinite(d) ? Math.min(17, Math.max(4, d)) : 4;
    return `[${fmt(c - h, digits)}, ${fmt(c + h, digits)}]`;
  };

  return (
    <div className="meta">
      <dl className="meta-stats">
        <div>
          <dt>描画時間</dt>
          <dd>{p.stats ? `${p.stats.ms.toFixed(1)} ms` : '—'}</dd>
        </div>
        <div>
          <dt>評価回数</dt>
          <dd>{p.stats ? compact(p.stats.samples) : '—'}</dd>
        </div>
        <div title="評価回数 × 式1回あたりの演算数の目安（sin は四則演算約8回分など）">
          <dt>推定演算数</dt>
          <dd>{p.stats ? compact(p.stats.ops) : '—'}</dd>
        </div>
        <div>
          <dt>式</dt>
          <dd>
            描画 {counts.plot} / 定義 {counts.definition}
            {counts.error > 0 && <span className="meta-err"> / 問題 {counts.error}</span>}
          </dd>
        </div>
        <div className="wide">
          <dt>表示範囲</dt>
          <dd>
            x ∈ {range(p.view.cx, halfW)}　y ∈ {range(p.view.cy, halfH)}
          </dd>
        </div>
      </dl>
      <div className="meta-controls">
        <label>
          モード
          <select value="cpu" onChange={() => {}}>
            <option value="cpu">CPU · Canvas 2D</option>
            <option value="gpu" disabled>
              GPU · シェーダー（予定）
            </option>
          </select>
        </label>
        <label>
          解像度
          <select value={p.step} onChange={(e) => p.onStepChange(Number(e.target.value))}>
            <option value={0.5}>0.5 px（精細）</option>
            <option value={1}>1 px</option>
            <option value={2}>2 px</option>
            <option value={4}>4 px（軽量）</option>
          </select>
        </label>
        <button onClick={p.onResetView}>原点に戻す</button>
        <button onClick={p.onExport}>書き出し</button>
        <button onClick={p.onImport}>読み込み</button>
      </div>
    </div>
  );
}

function fmt(v: number, digits: number): string {
  return String(parseFloat(v.toPrecision(digits)));
}

function compact(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'G';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}
