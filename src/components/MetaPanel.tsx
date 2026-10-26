import type { Program } from '../engine/program';
import type { RenderMode, RenderStats, View } from '../engine/renderer';

interface Props {
  stats: RenderStats | null;
  program: Program;
  view: View;
  canvasSize: { w: number; h: number };
  step: number;
  mode: RenderMode;
  playing: boolean;
  t: number;
  onStepChange: (step: number) => void;
  maxDepth: number;
  onMaxDepthChange: (depth: number) => void;
  // 許容誤差の指数（10^tolExp）。null は 0
  tolExp: number | null;
  onTolExpChange: (exp: number | null) => void;
  onModeChange: (mode: RenderMode) => void;
  onTogglePlay: () => void;
  onResetTime: () => void;
  onResetView: () => void;
  onExport: () => void;
  onImport: () => void;
  onExportPng: () => void;
  onExportCmyk: () => void;
  onTimelapse: () => void;
}

export function MetaPanel(p: Props) {
  const counts = { plot: 0, definition: 0, error: 0 };
  for (const r of p.program.results.values()) {
    if (r.status === 'plot') counts.plot++;
    else if (r.status === 'definition' || r.status === 'value') counts.definition++;
    else if (r.status === 'error' || r.status === 'unsupported') counts.error++;
  }
  const runtimeErrors = p.stats?.warnings.size ?? 0;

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
      <div className="meta-play">
        <button className="play" onClick={p.onTogglePlay} title="時間 t を進める（音も鳴ります）">
          {p.playing ? '⏸ 停止' : '▶ 再生'}
        </button>
        <span className="meta-t">t = {p.t.toFixed(2)}</span>
        <button onClick={p.onResetTime} title="t を 0 に戻す">
          ⟲
        </button>
        {p.program.tones.length > 0 && <span className="meta-hint">音 {p.program.tones.length} 個</span>}
        {!p.program.animated && <span className="meta-hint">（t を使う式がないので画面は変わりません）</span>}
      </div>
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
        <div title="ユーザー定義の関数・数列を呼んだ回数（再帰の重さの目安）">
          <dt>関数呼び出し</dt>
          <dd>{p.stats ? compact(p.stats.calls) : '—'}</dd>
        </div>
        <div className="wide">
          <dt>式</dt>
          <dd>
            描画 {counts.plot} / 定義 {counts.definition}
            {counts.error + runtimeErrors > 0 && <span className="meta-err"> / 問題 {counts.error + runtimeErrors}</span>}
            {p.program.imports.length > 0 && <span className="meta-hint"> 読み込み: {p.program.imports.join(', ')}</span>}
          </dd>
        </div>
        <div className="wide">
          <dt>表示範囲</dt>
          <dd>
            x ∈ {range(p.view.cx, halfW)}　y ∈ {range(p.view.cy, halfH)}
          </dd>
        </div>
        {p.stats?.fieldMode && !p.stats.fieldNote && (
          <div className="wide">
            <dd className="meta-hint">色マッピング: {p.stats.fieldMode === 'gpu' ? 'GPU（シェーダー）' : 'CPU'} で描画</dd>
          </div>
        )}
        {p.stats?.fieldNote && (
          <div className="wide">
            <dd className="meta-warn">{p.stats.fieldNote}</dd>
          </div>
        )}
      </dl>
      <div className="meta-controls">
        <label title="色マッピングの描き方（線や陰関数は常に CPU）">
          モード
          <select value={p.mode} onChange={(e) => p.onModeChange(e.target.value as RenderMode)}>
            <option value="gpu">GPU · シェーダー</option>
            <option value="cpu">CPU · Canvas 2D</option>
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
        <label title="再帰する関数・数列を何段まで呼べるか。大きくするとブラウザの上限に先に達することがあります">
          再帰
          <select value={p.maxDepth} onChange={(e) => p.onMaxDepthChange(Number(e.target.value))}>
            {[100, 500, 1000, 2000, 5000, 10000].map((d) => (
              <option key={d} value={d}>
                {d} 段{d === 1000 ? '（標準）' : ''}
              </option>
            ))}
          </select>
        </label>
        <label
          className="tolerance"
          title="陰関数・不等式と条件分岐の比較で、このずれ以内なら成り立つとみなす（対数目盛。左端は 0 = 丸め誤差だけ）"
        >
          許容誤差
          <input
            type="range"
            min={TOL_MIN - 1}
            max={0}
            step={1}
            value={p.tolExp ?? TOL_MIN - 1}
            onChange={(e) => {
              const v = Number(e.target.value);
              p.onTolExpChange(v < TOL_MIN ? null : v);
            }}
          />
          <span className="tol-value">
            {p.tolExp === null ? (
              '0'
            ) : (
              <>
                10<sup>{p.tolExp}</sup>
              </>
            )}
          </span>
        </label>
        <button onClick={p.onResetView}>原点に戻す</button>
        <span className="sep" />
        <button onClick={p.onExport} title=".photon.json として保存">
          書き出し
        </button>
        <button onClick={p.onImport}>読み込み</button>
        <button onClick={p.onExportPng}>PNG</button>
        <button onClick={p.onExportCmyk} title="印刷用の CMYK の TIFF 画像">
          CMYK
        </button>
        <button onClick={p.onTimelapse}>タイムラプス</button>
      </div>
    </div>
  );
}

// 許容誤差のスライダーの左端（10^-15）。その1つ左は 0
const TOL_MIN = -15;

function fmt(v: number, digits: number): string {
  return String(parseFloat(v.toPrecision(digits)));
}

function compact(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'G';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}
