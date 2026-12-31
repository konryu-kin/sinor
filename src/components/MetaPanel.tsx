import { useEffect, useRef, useState } from 'react';
import { DEFAULT_COMPUTE_LIMITS, type ComputeLimits, type ExportTarget, type Program } from '../engine/program';
import type { RenderStats, View } from '../engine/renderer';
import { DEFAULT_GRAPH_STYLE, type GraphStyle } from '../engine/style';
import { DEFAULT_FOV, DEFAULT_VIEW_3D, eyeOf, MAX_FOV, MIN_FOV, type View3D } from '../space/geometry';
import { compact, sci, timeOrder, type Throughput } from '../timeOrder';
import type { TimeEndMode } from '../project';
import { END_MODES, SPEEDS } from './PlayBar';

interface Props {
  stats: RenderStats | null;
  program: Program;
  view: View;
  onViewChange: (v: View) => void;
  view3d?: View3D;
  onView3dChange?: (v: View3D) => void;
  canvasSize: { w: number; h: number };
  step: number;
  onStepChange: (step: number) => void;
  curveSteps?: number;
  onCurveStepsChange?: (steps: number) => void;
  maxDepth: number;
  onMaxDepthChange: (depth: number) => void;
  // 許容誤差の指数（10^tolExp）。null は 0
  tolExp: number | null;
  onTolExpChange: (exp: number | null) => void;
  // 上級者向けの計算上限（for の要素数・曲線本数・リスト長）
  limits?: ComputeLimits;
  onLimitsChange?: (limits: ComputeLimits) => void;
  graph: GraphStyle;
  onGraphChange: (g: GraphStyle) => void;
  onExportImage: () => void;
  onExportVideo: () => void;
  onTimelapse: () => void;
  // この端末の速さ（演算/ms）
  throughput: Throughput;
  // 表示中のファイルの行の順番（内訳に行番号を出すため）
  rowIds: string[];
  // 再生設定（詳細パネル内で操作する場合）
  playback?: {
    tEnd: TimeEndMode;
    onSetTimeEnd: (mode: TimeEndMode) => void;
    speed: number;
    onSpeedChange: (speed: number) => void;
  };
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
      {/* 1. 再生設定（スライダーのすぐ下に置く） */}
      {p.playback && (
        <section className="meta-section">
          <div className="meta-heading">再生</div>
          <div className="meta-controls">
            <label title="末尾に達したときの動き">
              スタイル
              <select
                value={p.playback.tEnd}
                onChange={(e) => p.playback!.onSetTimeEnd(e.target.value as TimeEndMode)}
                aria-label="再生スタイル"
              >
                {END_MODES.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label title="再生の速さ（×1 = 1秒で t が 1 進む）">
              速度
              <select
                value={p.playback.speed}
                onChange={(e) => p.playback!.onSpeedChange(Number(e.target.value))}
                aria-label="再生速度"
              >
                {SPEEDS.map((v) => (
                  <option key={v} value={v}>
                    {v === 1 ? '×1 (等倍)' : `×${v}`}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </section>
      )}

      {/* 2. 表示範囲 */}
      <section className="meta-section">
        <div className="meta-heading">表示範囲</div>
        {p.program.space && p.view3d ? (
          <>
            <div className="meta-range-text">
              x, y, z ∈ [-{fmt(p.view3d.range, 4)}, {fmt(p.view3d.range, 4)}]
            </div>
            <div className="meta-cam-info">
              {(() => {
                const v = p.view3d;
                const e = eyeOf(v);
                const tgt = v.target ?? [0, 0, 0];
                const fovDeg = Math.round(((v.fov ?? DEFAULT_FOV) * 180) / Math.PI);
                const clean = (n: number) => (Math.abs(n) < 1e-6 ? 0 : n);
                return (
                  <>
                    <span>位置 ({fmt(clean(e[0] * v.range), 3)}, {fmt(clean(e[1] * v.range), 3)}, {fmt(clean(e[2] * v.range), 3)})</span>
                    <span>注視点 ({fmt(clean(tgt[0]), 3)}, {fmt(clean(tgt[1]), 3)}, {fmt(clean(tgt[2]), 3)})</span>
                    <span>{v.ortho ? '平行投影' : `画角 ${fovDeg}°`}</span>
                  </>
                );
              })()}
            </div>
            {p.onView3dChange && <View3dInputs view={p.view3d} onChange={p.onView3dChange} />}
          </>
        ) : (
          <>
            <div className="meta-range-text">
              x ∈ {range(p.view.cx, halfW)}　y ∈ {range(p.view.cy, halfH)}
            </div>
            <ViewInputs view={p.view} onChange={p.onViewChange} />
          </>
        )}
      </section>

      {/* 2. 描画設定 */}
      <section className="meta-section">
        <div className="meta-heading">描画設定</div>
        <div className="meta-controls">
          <label>
            解像度
            <select value={p.step} onChange={(e) => p.onStepChange(Number(e.target.value))}>
              <option value={0.5}>0.5 px（精細）</option>
              <option value={1}>1 px</option>
              <option value={2}>2 px</option>
              <option value={4}>4 px（軽量）</option>
            </select>
          </label>
          {p.onCurveStepsChange && (
            <label title="2D / 3D 媒介変数曲線（for a ≤ s ≤ b）の分割精度。長い範囲や急な曲線（ローレンツ系など）がカクつくときに上げてください">
              媒介変数の精度
              <select
                value={p.curveSteps ?? 1500}
                onChange={(e) => p.onCurveStepsChange!(Number(e.target.value))}
              >
                <option value={500}>軽量（500）</option>
                <option value={1500}>標準（1,500）</option>
                <option value={4000}>精細（4,000）</option>
                <option value={10000}>超精細（10,000）</option>
                <option value={20000}>最高（20,000）</option>
              </select>
            </label>
          )}
          <label title="画面の色モード。CMYK にすると、インクで刷ったときに出せる色に制限して表示します（式の色のデータは RGB のまま）。画像の書き出しも PNG（RGB）/ TIFF（CMYK）が切り替わります">
            色モード
            <select
              value={p.graph.colorMode}
              onChange={(e) => p.onGraphChange({ ...p.graph, colorMode: e.target.value as 'rgb' | 'cmyk' })}
            >
              <option value="rgb">RGB</option>
              <option value="cmyk">CMYK（印刷の色）</option>
            </select>
          </label>
          <label title="再帰する関数・数列を何段まで呼べるか。大きくするとブラウザの上限に先に達することがあります">
            再帰上限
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
          {p.onLimitsChange && (
            <details className="cost-breakdown">
              <summary>計算上限を変更する（非推奨）</summary>
              <LimitsControls limits={p.limits} onChange={p.onLimitsChange} />
            </details>
          )}
        </div>
      </section>

      {/* 3. 計測・内訳 */}
      <section className="meta-section">
        <div className="meta-heading">計測・内訳</div>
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
          <div title="ユーザー定義の関数・数列を呼んだ回数（再帰の重さの目安）">
            <dt>関数呼び出し</dt>
            <dd>{p.stats ? compact(p.stats.calls) : '—'}</dd>
          </div>
          <div className="wide">
            <dt>式</dt>
            <dd>
              描画 {counts.plot} / 定義 {counts.definition}
              {counts.error + runtimeErrors > 0 && <span className="meta-err"> / 問題 {counts.error + runtimeErrors}</span>}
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
        {p.stats && p.stats.perRow.size > 0 && (
          <CostBreakdown stats={p.stats} rowIds={p.rowIds} program={p.program} opsPerMs={p.throughput.opsPerMs} />
        )}
      </section>

      {/* 4. 書き出し */}
      <section className="meta-section">
        <div className="meta-heading">書き出し</div>
        <div className="meta-controls">
          <button onClick={p.onExportImage} title="範囲と大きさを選んで画像に（RGB は PNG、CMYK は TIFF）">
            画像（{p.graph.colorMode === 'cmyk' ? 'CMYK TIFF' : 'PNG'}）
          </button>
          <button onClick={p.onExportVideo} title="MP4（音つき）か GIF に">
            動画（MP4 / GIF）
          </button>
          <button onClick={p.onTimelapse}>タイムラプス</button>
        </div>
      </section>
    </div>
  );
}

// 上級者向け: for / リスト / 曲線の上限を警告付きで変更する
function LimitsControls({ limits, onChange }: { limits?: ComputeLimits; onChange: (l: ComputeLimits) => void }) {
  const cur = {
    maxInstances: limits?.maxInstances ?? DEFAULT_COMPUTE_LIMITS.maxInstances,
    maxCurveInstances: limits?.maxCurveInstances ?? DEFAULT_COMPUTE_LIMITS.maxCurveInstances,
    maxListLength: limits?.maxListLength ?? DEFAULT_COMPUTE_LIMITS.maxListLength,
  };
  const raised =
    cur.maxInstances > DEFAULT_COMPUTE_LIMITS.maxInstances ||
    cur.maxCurveInstances > DEFAULT_COMPUTE_LIMITS.maxCurveInstances ||
    cur.maxListLength > DEFAULT_COMPUTE_LIMITS.maxListLength;
  const setOne = (key: keyof Required<ComputeLimits>, raw: string, min: number, max: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    const clamped = Math.round(Math.min(max, Math.max(min, n)));
    const next: ComputeLimits = { ...limits };
    if (clamped === DEFAULT_COMPUTE_LIMITS[key]) delete next[key];
    else next[key] = clamped;
    onChange(next);
  };
  return (
    <div className="limits-controls">
      {raised && (
        <div className="meta-warn">上限を既定値より引き上げています。ブラウザが重くなったりメモリ不足になることがあります。</div>
      )}
      <label className="view-num-field">
        <span>一般 for 上限</span>
        <input
          type="number"
          min={100}
          max={50000}
          step={500}
          value={cur.maxInstances}
          onChange={(e) => setOne('maxInstances', e.target.value, 100, 50000)}
        />
      </label>
      <label className="view-num-field">
        <span>曲線 for 上限</span>
        <input
          type="number"
          min={1000}
          max={1000000}
          step={10000}
          value={cur.maxCurveInstances}
          onChange={(e) => setOne('maxCurveInstances', e.target.value, 1000, 1000000)}
        />
      </label>
      <label className="view-num-field">
        <span>リスト・点群上限</span>
        <input
          type="number"
          min={10000}
          max={10000000}
          step={100000}
          value={cur.maxListLength}
          onChange={(e) => setOne('maxListLength', e.target.value, 10000, 10000000)}
        />
      </label>
      {(raised ||
        cur.maxInstances !== DEFAULT_COMPUTE_LIMITS.maxInstances ||
        cur.maxCurveInstances !== DEFAULT_COMPUTE_LIMITS.maxCurveInstances ||
        cur.maxListLength !== DEFAULT_COMPUTE_LIMITS.maxListLength) && (
        <button type="button" onClick={() => onChange({})}>
          既定値に戻す
        </button>
      )}
    </div>
  );
}

// 3D の表示範囲 r を直接数値入力する
function View3dInputs({ view, onChange }: { view: View3D; onChange: (v: View3D) => void }) {
  const [rangeStr, setRangeStr] = useState(fmt(view.range, 6));
  useEffect(() => {
    setRangeStr(fmt(view.range, 6));
  }, [view.range]);
  const apply = (raw: string) => {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 1e-4 && n < 1e6) onChange({ ...view, range: n });
    else setRangeStr(fmt(view.range, 6));
  };
  return (
    <div className="view-inputs">
      <label className="view-num-field">
        <span>範囲 r</span>
        <input
          type="number"
          step="any"
          value={rangeStr}
          onChange={(e) => setRangeStr(e.target.value)}
          onBlur={(e) => apply(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') apply(e.currentTarget.value);
          }}
        />
      </label>
    </div>
  );
}

// 中心座標 (cx, cy) と拡大率 (scale) を直接数値入力する
function ViewInputs({ view, onChange }: { view: View; onChange: (v: View) => void }) {
  const [cx, setCx] = useState(fmt(view.cx, 6));
  const [cy, setCy] = useState(fmt(view.cy, 6));
  const [scale, setScale] = useState(fmt(view.scale, 6));
  useEffect(() => {
    setCx(fmt(view.cx, 6));
    setCy(fmt(view.cy, 6));
    setScale(fmt(view.scale, 6));
  }, [view.cx, view.cy, view.scale]);

  const apply = (patch: Partial<{ cx: string; cy: string; scale: string }>) => {
    const ncx = Number(patch.cx ?? cx);
    const ncy = Number(patch.cy ?? cy);
    const ns = Number(patch.scale ?? scale);
    if (Number.isFinite(ncx) && Number.isFinite(ncy) && Number.isFinite(ns) && ns > 0) {
      onChange({ cx: ncx, cy: ncy, scale: ns });
    } else {
      setCx(fmt(view.cx, 6));
      setCy(fmt(view.cy, 6));
      setScale(fmt(view.scale, 6));
    }
  };

  const field = (label: string, val: string, set: (s: string) => void, key: 'cx' | 'cy' | 'scale') => (
    <label className="view-num-field">
      <span>{label}</span>
      <input
        type="number"
        step="any"
        value={val}
        onChange={(e) => set(e.target.value)}
        onBlur={() => apply({ [key]: val })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') apply({ [key]: val });
        }}
      />
    </label>
  );

  return (
    <div className="view-inputs">
      {field('中心 x', cx, setCx, 'cx')}
      {field('中心 y', cy, setCy, 'cy')}
      {field('倍率', scale, setScale, 'scale')}
    </div>
  );
}

// グラフ全体の表示設定（格子・軸・目盛り・背景）。スタイル編集パネルと統一したポップオーバー UI
export function GraphSettings({ graph, onChange }: { graph: GraphStyle; onChange: (g: GraphStyle) => void }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const anyGuide = graph.grid || graph.minorGrid || graph.axes || graph.labels;
  const setAllGuides = (v: boolean) => onChange({ ...graph, grid: v, minorGrid: v, axes: v, labels: v });

  const guideCheck = (key: 'grid' | 'minorGrid' | 'axes' | 'labels', label: string, icon: React.ReactNode) => (
    <label key={key} className="gs-check-item">
      <input
        type="checkbox"
        checked={graph[key]}
        onChange={() => onChange({ ...graph, [key]: !graph[key] })}
      />
      <span className="gs-check-icon" aria-hidden="true">{icon}</span>
      <span>{label}</span>
    </label>
  );

  const bgOpts: { value: GraphStyle['background']; label: string; chip: string }[] = [
    { value: 'auto', label: '自動', chip: 'auto' },
    { value: 'light', label: '白', chip: 'light' },
    { value: 'dark', label: '黒', chip: 'dark' },
  ];

  return (
    <div className="graph-settings" ref={wrapRef}>
      <button
        type="button"
        className={'gs-trigger' + (open ? ' active' : '')}
        aria-expanded={open}
        title="格子・軸・背景の表示設定"
        onClick={() => setOpen((o) => !o)}
      >
        表示
      </button>
      {open && (
        <div className="gs-panel" role="dialog" aria-label="表示設定">
          <div className="sp-section">
            <div className="gs-head">
              <span className="sp-label">ガイド</span>
              <button type="button" className="gs-all-btn" onClick={() => setAllGuides(!anyGuide)}>
                {anyGuide ? 'すべてオフ' : 'すべてオン'}
              </button>
            </div>
            <div className="gs-check-list">
              {guideCheck(
                'grid',
                '格子',
                <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                  <path d="M1 5H13M1 9H13M5 1V13M9 1V13" stroke="currentColor" strokeWidth="1.2" fill="none" />
                </svg>,
              )}
              {guideCheck(
                'minorGrid',
                '細かい格子',
                <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                  <path d="M1 4H13M1 7H13M1 10H13M4 1V13M7 1V13M10 1V13" stroke="currentColor" strokeWidth="0.9" fill="none" opacity="0.85" />
                </svg>,
              )}
              {guideCheck(
                'axes',
                '軸',
                <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                  <path d="M1 7H13M7 1V13" stroke="currentColor" strokeWidth="1.5" fill="none" />
                </svg>,
              )}
              {guideCheck(
                'labels',
                '目盛り',
                <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                  <text x="1.5" y="10.5" fontSize="8.5" fontFamily="monospace" fill="currentColor">12</text>
                </svg>,
              )}
            </div>
          </div>

          <div className="sp-section">
            <div className="sp-head">
              <span className="sp-label">背景</span>
            </div>
            <div className="gs-check-list">
              {bgOpts.map((o) => (
                <label key={o.value} className="gs-check-item">
                  <input
                    type="radio"
                    name="graph-bg"
                    checked={graph.background === o.value}
                    onChange={() => onChange({ ...graph, background: o.value })}
                  />
                  <span className={`gs-chip ${o.chip}`} aria-hidden="true" />
                  <span>{o.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="sp-footer">
            <button type="button" onClick={() => onChange({ ...DEFAULT_GRAPH_STYLE, colorMode: graph.colorMode })}>
              デフォルトに戻す
            </button>
            <button type="button" onClick={() => setOpen(false)}>
              閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// 3D タブ用の表示設定ポップオーバー（投影方式・画角・背景色・範囲クリップ・箱/軸/曲面格子・陰影・品質）
export function SpaceSettings({
  view,
  onChange,
  fovLocked = false,
  overrideFov,
  bgLocked = false,
  onOpenExport,
}: {
  view: View3D;
  onChange: (v: View3D) => void;
  fovLocked?: boolean;
  overrideFov?: number;
  bgLocked?: boolean;
  onOpenExport?: (target: ExportTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const showBox = view.showBox !== false;
  const showAxes = view.showAxes !== false;
  const showGrid = view.showGrid !== false;
  const clip = view.clip !== false;
  const ortho = view.ortho === true;
  const ao = view.ao !== false;
  const shadows = view.shadows === true;
  const cullBack = view.cullBack === true;
  const rayQuality = view.rayQuality ?? 1;
  const surfaceRes = view.surfaceRes ?? (view.clip === false ? 200 : 120);
  const adaptiveQuality = view.adaptiveQuality !== false;
  const bgMode = view.bgMode ?? 'auto';
  const bgOpts: { value: 'auto' | 'light' | 'dark'; label: string; chip: string }[] = [
    { value: 'auto', label: '自動', chip: 'auto' },
    { value: 'light', label: '白', chip: 'light' },
    { value: 'dark', label: '黒', chip: 'dark' },
  ];
  const openExport = (target: ExportTarget) => {
    setOpen(false);
    onOpenExport?.(target);
  };
  const fovRad = fovLocked && overrideFov !== undefined ? overrideFov : (view.fov ?? DEFAULT_FOV);
  const fovDeg = Math.round((fovRad * 180) / Math.PI);
  const fovDisabled = ortho || fovLocked;
  const fovSliderVal = Math.min(120, Math.max(10, fovDeg));
  const setFovDeg = (deg: number) => {
    if (!Number.isFinite(deg)) return;
    const rad = Math.min(MAX_FOV, Math.max(MIN_FOV, (deg * Math.PI) / 180));
    onChange({ ...view, fov: rad });
  };
  const fovHint = fovLocked
    ? 'export で制御中'
    : ortho
      ? '平行投影では画角は使われません'
      : '透視投影の画角（Alt + ホイールでも変更できます）';

  return (
    <div className="graph-settings" ref={wrapRef}>
      <button
        type="button"
        className={'gs-trigger' + (open ? ' active' : '')}
        aria-expanded={open}
        title="3D の投影・画角・範囲クリップ・ガイド表示設定"
        onClick={() => setOpen((o) => !o)}
      >
        表示
      </button>
      {open && (
        <div className="gs-panel" role="dialog" aria-label="3D 表示設定">
          <div className="sp-section">
            <div className="sp-head">
              <span className="sp-label">投影</span>
            </div>
            <div className="sp-row">
              <button
                type="button"
                className={'sp-toggle' + (!ortho ? ' active' : '')}
                aria-pressed={!ortho}
                onClick={() => onChange({ ...view, ortho: false })}
              >
                透視
              </button>
              <button
                type="button"
                className={'sp-toggle' + (ortho ? ' active' : '')}
                aria-pressed={ortho}
                onClick={() => onChange({ ...view, ortho: true })}
              >
                平行
              </button>
            </div>
            <div className={'gs-fov-wrap' + (fovDisabled ? ' is-disabled' : '')} title={fovHint}>
              <div className="gs-fov-head">
                <span className="sp-slider-label">画角</span>
                <span className="sp-num-wrap">
                  <input
                    type="number"
                    className="sp-num"
                    aria-label="画角（度）"
                    min={5}
                    max={140}
                    step={1}
                    disabled={fovDisabled}
                    value={fovDeg}
                    onChange={(e) => setFovDeg(Number(e.target.value))}
                  />
                  <span className="sp-unit">°</span>
                </span>
              </div>
              <input
                type="range"
                className="sp-range"
                aria-label="画角"
                min={10}
                max={120}
                step={1}
                disabled={fovDisabled}
                value={fovSliderVal}
                style={{ '--pct': `${((fovSliderVal - 10) / 110) * 100}%` } as React.CSSProperties}
                onChange={(e) => setFovDeg(Number(e.target.value))}
              />
              {onOpenExport && (
                <div className="gs-export-row">
                  <button
                    type="button"
                    className="gs-export-link"
                    onClick={() => openExport('camFov')}
                  >
                    {fovLocked ? 'export で制御中（編集）' : 'export で数式指定 →'}
                  </button>
                </div>
              )}
              {!onOpenExport && fovLocked && <span className="gs-fov-note">export で制御中</span>}
            </div>
          </div>

          <div className="sp-section">
            <div className="sp-head">
              <span className="sp-label">背景色</span>
            </div>
            <div className={'gs-check-list' + (bgLocked ? ' is-disabled' : '')}>
              {bgOpts.map((o) => (
                <label key={o.value} className="gs-check-item">
                  <input
                    type="radio"
                    name="space-bg"
                    disabled={bgLocked}
                    checked={bgMode === o.value}
                    onChange={() => onChange({ ...view, bgMode: o.value })}
                  />
                  <span className={`gs-chip ${o.chip}`} aria-hidden="true" />
                  <span>{o.label}</span>
                </label>
              ))}
            </div>
            {onOpenExport && (
              <div className="gs-export-row">
                <button
                  type="button"
                  className="gs-export-link"
                  onClick={() => openExport('bgColor')}
                >
                  {bgLocked ? 'export で制御中（編集）' : 'export で RGBA 指定 →'}
                </button>
              </div>
            )}
          </div>

          <div className="sp-section">
            <div className="sp-head">
              <span className="sp-label">範囲とガイド</span>
            </div>
            <div className="gs-check-list">
              <label className="gs-check-item" title="[-r, r]³ の箱の外側を切り抜く">
                <input
                  type="checkbox"
                  checked={clip}
                  onChange={() => onChange({ ...view, clip: !clip })}
                />
                <span>範囲の制限</span>
              </label>
              <label className="gs-check-item">
                <input
                  type="checkbox"
                  checked={showBox}
                  onChange={() => onChange({ ...view, showBox: !showBox })}
                />
                <span>ボックスの表示</span>
              </label>
              <label className="gs-check-item">
                <input
                  type="checkbox"
                  checked={showAxes}
                  onChange={() => onChange({ ...view, showAxes: !showAxes })}
                />
                <span>軸・目盛りの表示</span>
              </label>
              <label className="gs-check-item">
                <input
                  type="checkbox"
                  checked={showGrid}
                  onChange={() => onChange({ ...view, showGrid: !showGrid })}
                />
                <span>曲面にグリッドを表示</span>
              </label>
            </div>
          </div>

          <div className="sp-section">
            <div className="sp-head">
              <span className="sp-label">陰影・カリング</span>
            </div>
            <div className="sp-row">
              <button
                type="button"
                className={'sp-toggle' + (ao ? ' active' : '')}
                aria-pressed={ao}
                title="くぼみに自然な影を落とす（環境遮蔽・曲面/陰関数）"
                onClick={() => onChange({ ...view, ao: !ao })}
              >
                AO
              </button>
              <button
                type="button"
                className={'sp-toggle' + (shadows ? ' active' : '')}
                aria-pressed={shadows}
                title="光源方向のソフトシャドウ（やや重くなります）"
                onClick={() => onChange({ ...view, shadows: !shadows })}
              >
                シャドウ
              </button>
            </div>
            <div className="sp-row">
              <button
                type="button"
                className={'sp-toggle' + (cullBack ? ' active' : '')}
                aria-pressed={cullBack}
                title="曲面の裏面を描画せず軽量化する"
                onClick={() => onChange({ ...view, cullBack: !cullBack })}
              >
                背面を描画しない
              </button>
            </div>
          </div>

          <div className="sp-section">
            <div className="sp-head">
              <span className="sp-label">品質</span>
            </div>
            <div className="gs-quality-list">
              <label className="gs-select-row">
                <span>レイマーチング</span>
                <select
                  value={rayQuality}
                  onChange={(e) => onChange({ ...view, rayQuality: Number(e.target.value) })}
                >
                  <option value={0.5}>軽量 (0.5×)</option>
                  <option value={1}>標準 (1×)</option>
                  <option value={1.5}>精細 (1.5×)</option>
                  <option value={2}>超精細 (2×)</option>
                </select>
              </label>
              <label className="gs-select-row">
                <span>曲面解像度</span>
                <select
                  value={surfaceRes}
                  onChange={(e) => onChange({ ...view, surfaceRes: Number(e.target.value) })}
                >
                  <option value={60}>軽量 (60)</option>
                  <option value={120}>標準 (120)</option>
                  <option value={200}>精細 (200)</option>
                  <option value={280}>超精細 (280)</option>
                </select>
              </label>
              <label className="gs-check-item" title="ドラッグ・ズーム中は一時的にステップ数と格子解像度を落として滑らかに操作する">
                <input
                  type="checkbox"
                  checked={adaptiveQuality}
                  onChange={() => onChange({ ...view, adaptiveQuality: !adaptiveQuality })}
                />
                <span>操作中は軽量化する</span>
              </label>
            </div>
          </div>

          <div className="sp-footer">
            <button type="button" onClick={() => onChange({ ...DEFAULT_VIEW_3D })}>
              デフォルトに戻す
            </button>
            <button type="button" onClick={() => setOpen(false)}>
              閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// 許容誤差のスライダーの左端（10^-15）。その1つ左は 0
const TOL_MIN = -15;

function fmt(v: number, digits: number): string {
  return String(parseFloat(v.toPrecision(digits)));
}
