// sinor3D: 式から 3 次元の図形（曲面 z = f(x, y)、点、空間曲線）を描くアプリ。
// 式の言語と入力欄は sinor（2次元）と同じものを使い、3次元として組み立てて WebGL で描く。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExpressionList, type RowKind } from '../components/ExpressionList';
import { SpaceSettings } from '../components/MetaPanel';
import { MobileSheetBar, useMobileSheet } from '../components/MobileSheet';
import { PlayBar } from '../components/PlayBar';
import { Splitter } from '../components/Splitter';
import { ToneEngine } from '../engine/audio';
import { clock } from '../engine/compiler';
import { buildProgram, folderOf, PRELUDE, type Row } from '../engine/program';
import type { RowStyle } from '../engine/style';
import { DEFAULT_T_END, DEFAULT_T_MAX, newId, PALETTE, parseRows, PRELUDE_ROWS, type TimeEndMode } from '../project';
import { usePrefersDark } from '../usePrefersDark';
import { DEFAULT_VIEW_3D, resetView3DPose, sanitizeView3D, type View3D } from './geometry';
import { SpaceCanvas } from './SpaceCanvas';

const STORAGE_KEY = 'sinor3d:project';

interface Saved {
  rows: Row[];
  view: View3D;
  left: number;
  speed: number;
}

const row = (latex: string, i: number): Row => ({ id: newId(), latex, color: PALETTE[i % PALETTE.length] });

// 初めて開いたときの式
const firstRows = (): Row[] =>
  [
    'z=\\sin x\\cos y',
    '\\left(3\\cos s,3\\sin s,\\frac{s}{4}-1\\right)\\operatorname{for}0\\le s\\le4\\pi',
    'P=\\left(2,-2,3\\right)',
  ].map(row);

function load(): Saved {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (data) {
      return {
        rows: parseRows(data.rows),
        view: sanitizeView3D(data.view),
        left: typeof data.left === 'number' ? Math.min(0.85, Math.max(0.2, data.left)) : 0.6,
        speed: typeof data.speed === 'number' && data.speed > 0 ? data.speed : 1,
      };
    }
  } catch {
    // 壊れた保存データは使わない
  }
  return { rows: firstRows(), view: DEFAULT_VIEW_3D, left: 0.6, speed: 1 };
}

export function SpaceApp() {
  const [initial] = useState(load);
  const [rows, setRows] = useState<Row[]>(initial.rows);
  const [view, setView] = useState<View3D>(initial.view);
  const [left, setLeft] = useState(initial.left);
  const mobileSheet = useMobileSheet();
  const [speed, setSpeed] = useState(initial.speed);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [t, setT] = useState(0);
  const [tMax, setTMax] = useState(DEFAULT_T_MAX);
  const [tMaxExpr, setTMaxExpr] = useState<string | undefined>(undefined);
  const [tEnd, setTEnd] = useState<TimeEndMode>(DEFAULT_T_END);
  const tMaxRef = useRef(tMax);
  tMaxRef.current = tMax;
  const tEndRef = useRef(tEnd);
  tEndRef.current = tEnd;
  const [playing, setPlaying] = useState(false);
  const [warnings, setWarnings] = useState<Map<string, string>>(new Map());
  const dark = usePrefersDark();
  const appRef = useRef<HTMLDivElement>(null);
  const audio = useRef<ToneEngine | null>(null);
  audio.current ??= new ToneEngine();

  // 標準ライブラリ（lerp など）は 2次元の sinor と同じものを使う
  const prelude = useMemo(() => PRELUDE_ROWS(), []);
  const source = useMemo(
    () => ({
      files: [
        { name: PRELUDE, rows: prelude },
        { name: 'main', rows },
      ],
      active: 'main',
      options: { space: true },
    }),
    [prelude, rows],
  );
  const program = useMemo(() => buildProgram(source.files, source.active, source.options), [source]);
  const programRef = useRef(program);
  programRef.current = program;

  // 少し間をおいて自動保存
  useEffect(() => {
    const id = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ rows, view, left, speed }));
      } catch {
        // 保存できなくても動作は続ける
      }
    }, 300);
    return () => clearTimeout(id);
  }, [rows, view, left, speed]);

  // ---- 再生 ----
  const tRef = useRef(0);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  useEffect(() => {
    if (!playing) return;
    let last: number | null = null;
    let raf = 0;
    const tick = (now: number) => {
      const dt = last === null ? 0 : Math.min(Math.max((now - last) / 1000, 0), 0.1);
      last = now;
      let tt = tRef.current + dt * speedRef.current;
      const max = tMaxRef.current;
      const endMode = tEndRef.current;
      if (tt >= max) {
        if (endMode === 'loop') {
          tt = max > 0 ? tt % max : 0;
        } else if (endMode === 'stop') {
          tRef.current = max;
          clock.t = max;
          setT(max);
          setPlaying(false);
          audio.current!.stop();
          return;
        } else {
          tMaxRef.current = tt;
          setTMax(tt);
          setTMaxExpr(undefined);
        }
      }
      tRef.current = tt;
      clock.t = tt;
      setT(tt);
      audio.current!.update(programRef.current.tones);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  const togglePlay = async () => {
    if (playing) {
      setPlaying(false);
      audio.current!.stop();
    } else {
      if (tEndRef.current === 'stop' && tRef.current >= tMaxRef.current) {
        tRef.current = 0;
        clock.t = 0;
        setT(0);
      }
      await audio.current!.start();
      setPlaying(true);
    }
  };
  const setTime = useCallback((v: number) => {
    if (!Number.isFinite(v)) return;
    const clamped = Math.max(0, v);
    const eps = Math.max(1e-12, tMaxRef.current * 1e-12);
    if (clamped > tMaxRef.current + eps) {
      tMaxRef.current = clamped;
      setTMax(clamped);
      setTMaxExpr(undefined);
    } else if (clamped > tMaxRef.current) {
      tRef.current = tMaxRef.current;
      clock.t = tMaxRef.current;
      setT(tMaxRef.current);
      return;
    }
    tRef.current = clamped;
    clock.t = clamped;
    setT(clamped);
  }, []);
  const setTimeMax = useCallback((v: number, expr?: string) => {
    if (!Number.isFinite(v) || v <= 0) return;
    tMaxRef.current = v;
    setTMax(v);
    setTMaxExpr(expr);
    if (tEndRef.current !== 'continue' && tRef.current > v) {
      tRef.current = v;
      clock.t = v;
      setT(v);
    }
  }, []);

  // ---- 行の編集 ----
  const makeRow = (index: number): Row => ({ id: newId(), latex: '', color: PALETTE[index % PALETTE.length] });
  const insertAfter = (id: string) => {
    const r = makeRow(rows.length);
    setRows((rs) => {
      const i = rs.findIndex((x) => x.id === id);
      const inside = folderOf(rs)[i] !== null || (rs[i].kind === 'folder' && !rs[i].collapsed);
      return [...rs.slice(0, i + 1), inside ? { ...r, inFolder: true } : r, ...rs.slice(i + 1)];
    });
    setFocusId(r.id);
  };
  const addRow = (kind: RowKind = 'expr') => {
    const base = makeRow(rows.length);
    const r: Row = kind === 'expr' ? base : { ...base, kind };
    setRows((rs) => [...rs, r]);
    setFocusId(r.id);
  };
  const deleteRow = (id: string) => {
    const i = rows.findIndex((r) => r.id === id);
    let rest = rows.filter((r) => r.id !== id);
    // フォルダーを消しても中の式は残す
    if (rows[i]?.kind === 'folder') {
      const owner = folderOf(rows);
      rest = rest.map((r) => (owner[rows.indexOf(r)] === rows[i] ? { ...r, inFolder: false } : r));
    }
    setRows(rest);
    setFocusId(rest[Math.max(0, i - 1)]?.id ?? null);
  };
  const update = (id: string, patch: (r: Row) => Row) => setRows((rs) => rs.map((r) => (r.id === id ? patch(r) : r)));

  const onViewChange = useCallback((u: (v: View3D) => View3D) => setView(u), []);
  const onErrors = useCallback((errors: Map<string, string>) => setWarnings(errors), []);

  const playBarEl = (
    <PlayBar
      playing={playing}
      t={t}
      tMax={tMax}
      tMaxExpr={tMaxExpr}
      tEnd={tEnd}
      speed={speed}
      tones={program.tones.length}
      animated={program.animated}
      onTogglePlay={togglePlay}
      onResetTime={() => setTime(0)}
      onSetTime={setTime}
      onSetTimeMax={setTimeMax}
      onSetTimeEnd={setTEnd}
      onSpeedChange={setSpeed}
    />
  );

  return (
    <div className="shell">
      <div ref={appRef} className="app" style={{ '--left': `${left * 100}%` } as React.CSSProperties}>
        <section className="left">
          <div className="graph-area">
            <SpaceCanvas program={program} source={source} t={t} view={view} dark={dark} onViewChange={onViewChange} onErrors={onErrors} />
            <div className="graph-tools">
              <div className="graph-tools-left">
                <button onClick={() => setView(resetView3DPose)} title="向き・注視点・表示範囲を最初の状態に戻す">
                  ⟲ 視点を戻す
                </button>
              </div>
              <div className="graph-tools-right">
                <SpaceSettings view={view} onChange={setView} />
              </div>
            </div>
          </div>
          {!mobileSheet.isMobile && playBarEl}
        </section>
        <Splitter
          orientation="vertical"
          title="ドラッグでグラフと式の幅を変える"
          onDrag={(x) => {
            const rect = appRef.current!.getBoundingClientRect();
            setLeft(Math.min(Math.max((x - rect.left) / rect.width, 0.2), 0.85));
          }}
          onDoubleClick={() => setLeft(0.6)}
        />
        <section className={'right' + mobileSheet.sheetClass} style={mobileSheet.sheetStyle}>
          {mobileSheet.isMobile && (
            <MobileSheetBar
              tab={mobileSheet.tab}
              metaLabel="再生"
              detent={mobileSheet.detent}
              playing={playing}
              t={t}
              animated={program.animated}
              onSelectTab={mobileSheet.selectTab}
              onTogglePeek={mobileSheet.togglePeek}
              onTogglePlay={togglePlay}
              handleProps={mobileSheet.handleProps}
            />
          )}
          {mobileSheet.isMobile && mobileSheet.tab === 'meta' ? (
            <div className="sheet-meta-scroll">{playBarEl}</div>
          ) : (
            <div className="sheet-expr-scroll">
              <header className="toolbar">
                <span className="logo">sinor3D</span>
                <span className="sep" />
                <a className="app-switch" href="./" title="2次元の sinor を開く">
                  2D の sinor へ
                </a>
              </header>
              <div className="subbar">
                <span>ドラッグで回転 / ホイールで拡大・縮小。描けるのは z = f(x, y)、点 (a, b, c)、(…) for 0 ≤ s ≤ 1 の空間曲線</span>
              </div>
              <ExpressionList
                rows={rows}
                results={program.results}
                warnings={warnings}
                focusId={focusId}
                words={program.words}
                onChange={(id, latex) => update(id, (r) => ({ ...r, latex }))}
                onInsertAfter={insertAfter}
                onDelete={deleteRow}
                onToggleHidden={(id) => update(id, (r) => ({ ...r, hidden: !r.hidden }))}
                onStyleChange={(id, color: string, style: RowStyle | undefined) => update(id, (r) => ({ ...r, color, style }))}
                onFocus={setFocusId}
                onAdd={addRow}
                onToggleCollapsed={(id) => update(id, (r) => ({ ...r, collapsed: !r.collapsed }))}
                onToggleInFolder={(id) => update(id, (r) => ({ ...r, inFolder: !r.inFolder }))}
              />
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
