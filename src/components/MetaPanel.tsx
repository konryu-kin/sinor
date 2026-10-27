import type { Program } from '../engine/program';
import type { RenderMode, RenderStats, View } from '../engine/renderer';
import type { GraphStyle } from '../engine/style';
import { compact, sci, timeOrder, type Throughput } from '../timeOrder';

interface Props {
  stats: RenderStats | null;
  program: Program;
  view: View;
  canvasSize: { w: number; h: number };
  step: number;
  mode: RenderMode;
  onStepChange: (step: number) => void;
  maxDepth: number;
  onMaxDepthChange: (depth: number) => void;
  // 許容誤差の指数（10^tolExp）。null は 0
  tolExp: number | null;
  onTolExpChange: (exp: number | null) => void;
  onModeChange: (mode: RenderMode) => void;
  graph: GraphStyle;
  onGraphChange: (g: GraphStyle) => void;
  onResetView: () => void;
  onExport: () => void;
  onImport: () => void;
  // 使える式をまとめたサンプルのファイルを開く
  onSamples: () => void;
  onExportImage: () => void;
  onExportVideo: () => void;
  onTimelapse: () => void;
  // この端末の速さ（演算/ms）
  throughput: Throughput;
  // 表示中のファイルの行の順番（内訳に行番号を出すため）
  rowIds: string[];
}

// 行ごとの演算数と時間の桁（重い順）
function CostBreakdown(p: { stats: RenderStats; rowIds: string[]; program: Program; opsPerMs: number }) {
  const total = p.stats.ops || 1;
  const rows = [...p.stats.perRow.entries()].sort((a, b) => b[1].ops - a[1].ops);
  return (
    <details className="cost-breakdown">
      <summary>行ごとの内訳</summary>
      <table>
        <tbody>
          {rows.map(([id, c]) => {
            const r = p.program.results.get(id);
            const kind = r && (r.status === 'plot' || r.status === 'definition') ? r.message : '';
            return (
              <tr key={id}>
                <td>{p.rowIds.indexOf(id) + 1} 行目</td>
                <td className="num">{sci(c.ops)} 演算</td>
                <td className="num">{c.gpu ? 'GPU（並列）' : timeOrder(c.ops / p.opsPerMs)}</td>
                <td className="num">{Math.round((c.ops / total) * 100)}%</td>
                <td className="kind">{kind}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </details>
  );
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
          <dd>{p.stats ? sci(p.stats.ops) : '—'}</dd>
        </div>
        <div
          title={`推定演算数（CPU の分）を、この端末の実測の速さ（約 ${sci(p.throughput.opsPerMs)} 演算/ms）で割った時間の桁${
            p.throughput.measured ? '' : '（まだ測っていないので仮の速さ）'
          }`}
        >
          <dt>時間のオーダー</dt>
          <dd>{p.stats ? timeOrder(p.stats.cpuOps / p.throughput.opsPerMs) : '—'}</dd>
        </div>
        <div title="描画の計算をしたスレッド。Worker なら重い式でも画面の操作は止まりません">
          <dt>描画</dt>
          <dd>{p.stats?.thread === 'worker' ? 'Worker（別スレッド）' : p.stats ? 'メインスレッド' : '—'}</dd>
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
        {p.stats && p.stats.perRow.size > 0 && (
          <div className="wide">
            <CostBreakdown stats={p.stats} rowIds={p.rowIds} program={p.program} opsPerMs={p.throughput.opsPerMs} />
          </div>
        )}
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
        <label title="画面の色モード。CMYK にすると、インクで刷ったときに出せる色に制限して表示します（式の色のデータは RGB のまま）。画像の書き出しも PNG（RGB）/ TIFF（CMYK）が切り替わります">
          色
          <select
            value={p.graph.colorMode}
            onChange={(e) => p.onGraphChange({ ...p.graph, colorMode: e.target.value as 'rgb' | 'cmyk' })}
          >
            <option value="rgb">RGB</option>
            <option value="cmyk">CMYK（印刷の色）</option>
          </select>
        </label>
        <GraphSettings graph={p.graph} onChange={p.onGraphChange} />
        <button onClick={p.onResetView}>原点に戻す</button>
        <span className="sep" />
        <button onClick={p.onExport} title=".photon.json として保存">
          保存
        </button>
        <button onClick={p.onImport}>読み込み</button>
        <button onClick={p.onSamples} title="photon で使える式を話題ごとにまとめたファイルを足して開きます">
          サンプル
        </button>
        <button onClick={p.onExportImage} title="範囲と大きさを選んで画像に（RGB は PNG、CMYK は TIFF）">
          画像
        </button>
        <button onClick={p.onExportVideo} title="MP4（音つき）か GIF に">
          動画
        </button>
        <button onClick={p.onTimelapse}>タイムラプス</button>
      </div>
    </div>
  );
}

// グラフ全体の表示設定（格子・軸・目盛り・背景）
function GraphSettings({ graph, onChange }: { graph: GraphStyle; onChange: (g: GraphStyle) => void }) {
  const toggle = (key: 'grid' | 'minorGrid' | 'axes' | 'labels', label: string) => (
    <label className="gs-check">
      <input type="checkbox" checked={graph[key]} onChange={(e) => onChange({ ...graph, [key]: e.target.checked })} />
      {label}
    </label>
  );
  return (
    <details className="graph-settings">
      <summary>表示</summary>
      <div className="gs-panel">
        {toggle('grid', '格子')}
        {toggle('minorGrid', '細かい格子')}
        {toggle('axes', '軸')}
        {toggle('labels', '目盛りの数値')}
        <label className="gs-check">
          背景
          <select value={graph.background} onChange={(e) => onChange({ ...graph, background: e.target.value as GraphStyle['background'] })}>
            <option value="auto">自動（画面に合わせる）</option>
            <option value="light">白</option>
            <option value="dark">黒</option>
          </select>
        </label>
      </div>
    </details>
  );
}

// 許容誤差のスライダーの左端（10^-15）。その1つ左は 0
const TOL_MIN = -15;

function fmt(v: number, digits: number): string {
  return String(parseFloat(v.toPrecision(digits)));
}
