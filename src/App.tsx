import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExportBar } from './components/ExportBar';
import { ExportDialog, type ExportTab } from './components/ExportDialog';
import { ExpressionList, type RowKind, type StyleColorEntry } from './components/ExpressionList';
import { FileTabs } from './components/FileTabs';
import { GraphCanvas } from './components/GraphCanvas';
import { ImportBar } from './components/ImportBar';
import { GraphSettings, MetaPanel, SpaceSettings } from './components/MetaPanel';
import { MobileSheetBar, useMobileSheet } from './components/MobileSheet';
import { PlayBar, SPEEDS } from './components/PlayBar';
import { ProjectName } from './components/ProjectName';
import { StatusBar } from './components/StatusBar';
import { Splitter } from './components/Splitter';
import { Timelapse } from './components/Timelapse';
import { ToneEngine } from './engine/audio';
import { DEFAULT_VIEW_3D, resetView3DPose, type View3D } from './space/geometry';
import { SpaceCanvas } from './space/SpaceCanvas';
import { evalCameraOverride } from './space/scene';
import { clock, DEFAULT_MAX_DEPTH } from './engine/compiler';
import { LiveInputTape } from './engine/liveInput';
import { buildProgram, folderOf, hsvToRgbTuple, PRELUDE, rgbTupleToHex, type ComputeLimits, type ExportBinding, type ExportTarget, type LiveInputKind, type Row, type SourceFile } from './engine/program';
import { DEFAULT_VIEW, type RenderStats, type View } from './engine/renderer';
import { DEFAULT_GRAPH_STYLE, type GraphStyle, type RowStyle } from './engine/style';
import type { SnapshotFn } from './renderProtocol';
import { sample3dFile, sampleFile } from './samples';
import { Throughput } from './timeOrder';
import { initUndo, record, redo, undo, whereChanged } from './undo';
import { usePrefersDark } from './usePrefersDark';
import {
  clearHistoryFromIdb,
  DEFAULT_T_END,
  DEFAULT_T_MAX,
  downloadProject,
  fileBase,
  hasHistoryInIdb,
  loadHistoryFromIdb,
  loadProject,
  newId,
  PALETTE,
  parseClipboardRows,
  PRELUDE_ROWS,
  readProjectFile,
  sanitizeName,
  saveProject,
  serializeClipboardRows,
  type Snapshot,
  type TimeEndMode,
} from './project';
import {
  clearMediaBlobs,
  decodeMediaAsset,
  deleteMediaBlob,
  entriesToSamplers,
  loadMediaBlob,
  mediaNameFromFile,
  saveMediaBlob,
  type DecodedMediaEntry,
  type MediaAsset,
  type MediaKind,
} from './media';

const initial = loadProject();

export function App() {
  const [name, setName] = useState(initial.name);
  const [files, setFiles] = useState<SourceFile[]>(initial.files);
  const [active, setActive] = useState(initial.active);
  // 標準ライブラリは普段タブに出さず、＋ メニューから開いたときだけ表示する（裏では常に読み込む）
  const [showPrelude, setShowPrelude] = useState(initial.active === PRELUDE);
  const [view, setView] = useState<View>(() => {
    const f = initial.files.find((x) => x.name === initial.active);
    return f?.view ?? initial.view;
  });
  const [view3d, setView3d] = useState<View3D>(() => {
    const f = initial.files.find((x) => x.name === initial.active);
    return f?.view3d ?? DEFAULT_VIEW_3D;
  });
  const [errors3d, setErrors3d] = useState<Map<string, string>>(() => new Map());
  const [ms3d, setMs3d] = useState<number | null>(null);
  // export がオンの状態でキャンバスを操作しようとしたときにグラフ右下へ出す案内
  const [exportLockHint, setExportLockHint] = useState(false);
  const [exportFocus, setExportFocus] = useState<{ target: ExportTarget; seq: number } | null>(null);
  const exportFocusSeq = useRef(0);
  const exportHintTimer = useRef<number | null>(null);
  const [history, setHistory] = useState<Snapshot[]>(initial.history);
  // localStorage 容量超過で履歴が IndexedDB に退避されている場合は、読み込み完了まで上書き保存しない
  const historyReadyRef = useRef(!hasHistoryInIdb());
  useEffect(() => {
    if (historyReadyRef.current) return;
    let cancelled = false;
    loadHistoryFromIdb().then((loaded) => {
      if (cancelled) return;
      historyReadyRef.current = true;
      if (loaded.length > 0) setHistory((cur) => [...loaded, ...cur]);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const [graph, setGraph] = useState<GraphStyle>(initial.graph);
  const [step, setStep] = useState(1);
  const [maxDepth, setMaxDepth] = useState(DEFAULT_MAX_DEPTH);
  // 許容誤差の指数（10 のべき）。null は 0（丸め誤差だけ）
  const [tolExp, setTolExp] = useState<number | null>(null);
  const tolerance = tolExp === null ? 0 : Math.pow(10, tolExp);
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const [t, setT] = useState(0);
  // FRP（因果的入力信号）の録画テープと操作モード
  const liveTapeRef = useRef<LiveInputTape | null>(null);
  liveTapeRef.current ??= new LiveInputTape();
  const [liveVersion, setLiveVersion] = useState(0);
  const [liveResetSeq, setLiveResetSeq] = useState(0);
  const [inputMode, setInputMode] = useState<'camera' | 'input'>('camera');
  const [tMax, setTMax] = useState(initial.tMax);
  const [tMaxExpr, setTMaxExpr] = useState<string | undefined>(initial.tMaxExpr);
  const [tEnd, setTEnd] = useState<TimeEndMode>(initial.tEnd);
  const [limits, setLimits] = useState<ComputeLimits>(() => initial.limits ?? {});
  const [curveSteps, setCurveSteps] = useState<number>(() => initial.curveSteps ?? 1500);
  const [media, setMedia] = useState<MediaAsset[]>(() => initial.media ?? []);
  const [mediaEntries, setMediaEntries] = useState<DecodedMediaEntry[]>([]);
  const [loadingMediaIds, setLoadingMediaIds] = useState<Set<string>>(
    () => new Set((initial.media ?? []).map((m) => m.id)),
  );
  const mediaBlobsRef = useRef<Map<string, Uint8Array>>(new Map());
  // 起動時に IndexedDB から保存済みメディアのバイナリを読み出してデコードする
  useEffect(() => {
    const assets = initial.media ?? [];
    if (assets.length === 0) return;
    let cancelled = false;
    (async () => {
      const decoded: DecodedMediaEntry[] = [];
      for (const a of assets) {
        try {
          const bytes = await loadMediaBlob(a.id);
          if (!bytes || cancelled) continue;
          mediaBlobsRef.current.set(a.id, bytes);
          const { entries } = await decodeMediaAsset(a, bytes);
          decoded.push(...entries);
        } catch {
          // 壊れたメディアは無視
        } finally {
          if (!cancelled) {
            setLoadingMediaIds((prev) => {
              if (!prev.has(a.id)) return prev;
              const next = new Set(prev);
              next.delete(a.id);
              return next;
            });
          }
        }
      }
      if (!cancelled && decoded.length > 0) setMediaEntries(decoded);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const tMaxRef = useRef(tMax);
  tMaxRef.current = tMax;
  const tEndRef = useRef(tEnd);
  tEndRef.current = tEnd;
  const [stats, setStats] = useState<RenderStats | null>(null);
  const [hoverCoord, setHoverCoord] = useState<{ x: number; y: number } | null>(null);
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 });
  const [focusId, setFocusId] = useState<string | null>(null);
  // コピーした行・フォルダーのフォールバック保持（クリップボード読み取り不可時にも貼り付けられるように）
  const [copiedPayload, setCopiedPayload] = useState<string | null>(null);
  // コピー・切り取りのフィードバック（トースト表示と対象行のハイライト）
  const [toast, setToast] = useState<string | null>(null);
  const [copiedRowId, setCopiedRowId] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const flashToast = (msg: string, rowId?: string) => {
    setToast(msg);
    setCopiedRowId(rowId ?? null);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      setToast(null);
      setCopiedRowId(null);
    }, 1400);
  };
  useEffect(
    () => () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    },
    [],
  );
  const focusIdRef = useRef<string | null>(null);
  focusIdRef.current = focusId;
  // タイムラプス表示中なら、表示しているコマの番号
  const [timelapse, setTimelapse] = useState<number | null>(null);
  const dark = usePrefersDark();
  const fileInput = useRef<HTMLInputElement>(null);
  const appRef = useRef<HTMLDivElement>(null);
  const leftRef = useRef<HTMLElement>(null);
  const graphAreaRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<Layout>(loadLayout);
  const mobileSheet = useMobileSheet();
  // 再生ループから最新の速度を読むため
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  useEffect(() => saveLayout(layout), [layout]);
  const [fullscreen, setFullscreen] = useState(false);
  const [pseudoFullscreen, setPseudoFullscreen] = useState(false);
  const isFullscreen = fullscreen || pseudoFullscreen;
  useEffect(() => {
    const on = () => setFullscreen(document.fullscreenElement === graphAreaRef.current);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.pseudoFs = pseudoFullscreen ? 'true' : 'false';
    return () => {
      document.documentElement.dataset.pseudoFs = 'false';
    };
  }, [pseudoFullscreen]);
  // Esc でグラフだけの表示 / 疑似全画面から戻る（ネイティブ全画面はブラウザが Esc で戻す）
  useEffect(() => {
    if (!layout.graphOnly && !pseudoFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.fullscreenElement) return;
      if (pseudoFullscreen) setPseudoFullscreen(false);
      else setLayout((l) => ({ ...l, graphOnly: false }));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [layout.graphOnly, pseudoFullscreen]);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    if (pseudoFullscreen) {
      setPseudoFullscreen(false);
      return;
    }
    const el = graphAreaRef.current;
    const enterPseudo = () => {
      window.mathVirtualKeyboard?.hide();
      setPseudoFullscreen(true);
    };
    if (el && document.fullscreenEnabled && typeof el.requestFullscreen === 'function') {
      el.requestFullscreen().catch(enterPseudo);
    } else {
      enterPseudo();
    }
  };
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const snapshotRef = useRef<SnapshotFn | null>(null);
  // 開いている書き出しのダイアログ
  const [exporting, setExporting] = useState<ExportTab | null>(null);
  // 未保存の変更がある状態で「読み込む」「新規」を押したときの確認ダイアログ
  const [confirmAction, setConfirmAction] = useState<'load' | 'new' | null>(null);
  const [savedSig, setSavedSig] = useState<string | null>(loadSavedSig);
  const currentSig = useMemo(() => projectSig(name, files, graph), [name, files, graph]);
  const hasUnsaved = savedSig !== currentSig;
  const markSaved = (sig: string) => {
    setSavedSig(sig);
    saveSavedSig(sig);
  };
  // グラフが描き終わるたびに増える（タイムラプスの再生が、描き終わりを待つのに使う）
  const [frameSeq, setFrameSeq] = useState(0);
  const audio = useRef<ToneEngine | null>(null);
  audio.current ??= new ToneEngine();

  const activeFile = files.find((f) => f.name === active) ?? files[0];
  const rows = activeFile.rows;

  // タイムラプス中は、記録したコマの内容・次元・import/export を表示する
  const snap = timelapse !== null && history.length > 0 ? history[Math.min(timelapse, history.length - 1)] : null;
  const shownFiles = useMemo(() => {
    if (!snap) return files;
    const snapRows: Row[] = snap.rows.map((r, i) => ({ ...r, id: `snap${i}` }));
    const applySnap = (base?: SourceFile): SourceFile => ({
      ...(base ?? { name: snap.file, rows: snapRows }),
      rows: snapRows,
      ...(snap.dim ? { dim: snap.dim } : {}),
      ...(snap.imports !== undefined ? { imports: snap.imports.length > 0 ? snap.imports : undefined } : {}),
      ...(snap.renderImports !== undefined ? { renderImports: snap.renderImports.length > 0 ? snap.renderImports : undefined } : {}),
      ...(snap.liveInputs !== undefined ? { liveInputs: snap.liveInputs.length > 0 ? snap.liveInputs : undefined } : {}),
      ...(snap.exports !== undefined ? { exports: snap.exports.length > 0 ? snap.exports : undefined } : {}),
    });
    return files.some((f) => f.name === snap.file)
      ? files.map((f) => (f.name === snap.file ? applySnap(f) : f))
      : [...files, applySnap()];
  }, [files, snap]);
  const shownActive = snap ? snap.file : activeFile.name;
  // 記録した表示範囲・時刻 t・表示設定・描画設定があればそれを見せる（そのあいだはグラフを動かせない）
  const shownView = snap?.view ?? view;
  const shownView3d = snap?.view3d ?? view3d;
  const shownT = snap?.t ?? t;
  const shownGraph = snap?.graph ?? graph;
  const shownDim: '2d' | '3d' = snap?.dim ?? (activeFile.dim === '3d' ? '3d' : '2d');
  const shownStep = snap?.step ?? step;
  const shownCurveSteps = snap?.curveSteps ?? curveSteps;
  const shownTolExp = snap?.tolExp !== undefined ? snap.tolExp : tolExp;
  const shownTolerance = shownTolExp === null ? 0 : Math.pow(10, shownTolExp);
  const shownRows = shownFiles.find((f) => f.name === shownActive)?.rows ?? [];

  const hasCustomLimits = Object.keys(limits).length > 0;
  // アクティブタブ自身の view / view3d 保存だけで program が再コンパイル（ODE キャッシュ破棄等）されないようにする
  // （別タブの view / view3d は出力インポートで参照するためそのまま比較する）
  const prevProgramFilesRef = useRef<SourceFile[] | null>(null);
  const programFiles = useMemo(() => {
    const prev = prevProgramFilesRef.current;
    if (
      prev &&
      prev.length === shownFiles.length &&
      prev.every((pf, i) => {
        const nf = shownFiles[i];
        if (pf === nf) return true;
        if (pf.name !== shownActive || nf.name !== shownActive) return false;
        return (
          pf.rows === nf.rows &&
          pf.imports === nf.imports &&
          pf.renderImports === nf.renderImports &&
          pf.liveInputs === nf.liveInputs &&
          pf.exports === nf.exports &&
          pf.dim === nf.dim
        );
      })
    ) {
      return prev;
    }
    prevProgramFilesRef.current = shownFiles;
    return shownFiles;
  }, [shownFiles, shownActive]);
  // 式の元データ。描画用の Web Worker にも同じものを送って、Worker 側でもプログラムを組み立てる
  const source = useMemo(
    () => ({ files: programFiles, active: shownActive, options: { maxDepth, tolerance: shownTolerance, space: shownDim === '3d', ...(hasCustomLimits ? { limits } : {}) } }),
    [programFiles, shownActive, maxDepth, shownTolerance, shownDim, hasCustomLimits, limits],
  );
  const mediaSamplers = useMemo(() => (mediaEntries.length > 0 ? entriesToSamplers(mediaEntries) : undefined), [mediaEntries]);
  const pendingMedia = useMemo(() => {
    if (loadingMediaIds.size === 0) return undefined;
    const names = new Set<string>();
    for (const m of media) {
      if (!loadingMediaIds.has(m.id)) continue;
      names.add(m.name);
      if (m.kind === 'audio') names.add(`${m.name}Spec`);
    }
    return names.size > 0 ? names : undefined;
  }, [media, loadingMediaIds]);
  const program = useMemo(
    () => buildProgram(source.files, source.active, { ...source.options, samplers: mediaSamplers, pendingMedia, liveInputTape: liveTapeRef.current! }),
    [source, mediaSamplers, pendingMedia, liveResetSeq],
  );
  const programRef = useRef(program);
  programRef.current = program;
  const activeInputMode: 'camera' | 'input' = program.usesLiveInput ? inputMode : 'camera';

  // 2D の export 欄（viewCenter / viewScale）が有効なときは表示範囲を上書きする
  const effectiveView = useMemo(() => {
    if (snap?.view || shownDim === '3d' || program.exportFns.size === 0) return shownView;
    const prevT = clock.t;
    clock.t = shownT;
    let cx = shownView.cx;
    let cy = shownView.cy;
    let scale = shownView.scale;
    try {
      const centerFns = program.exportFns.get('viewCenter');
      if (centerFns && centerFns.length === 2) {
        const vx = centerFns[0](0, 0, []);
        const vy = centerFns[1](0, 0, []);
        if (Number.isFinite(vx) && Number.isFinite(vy)) {
          cx = vx;
          cy = vy;
        }
      }
      const scaleFns = program.exportFns.get('viewScale');
      if (scaleFns && scaleFns.length === 1) {
        const vs = scaleFns[0](0, 0, []);
        if (Number.isFinite(vs) && vs > 0) scale = vs;
      }
    } finally {
      clock.t = prevT;
    }
    if (cx === shownView.cx && cy === shownView.cy && scale === shownView.scale) return shownView;
    return { cx, cy, scale };
  }, [snap?.view, shownDim, program, shownView, shownT]);

  // 少し間をおいて自動保存
  useEffect(() => {
    if (!historyReadyRef.current) return;
    const id = setTimeout(
      () => saveProject({ format: 'sinor', version: 2, name, files, active, view, history, graph, tMax, ...(tMaxExpr ? { tMaxExpr } : {}), tEnd, ...(media.length > 0 ? { media } : {}), ...(hasCustomLimits ? { limits } : {}), ...(curveSteps !== 1500 ? { curveSteps } : {}) }),
      300,
    );
    return () => clearTimeout(id);
  }, [name, files, active, view, history, graph, tMax, tMaxExpr, tEnd, media, hasCustomLimits, limits, curveSteps]);

  // 視点移動が落ち着いたら現在のタブに視点を保存（出力インポート時にタブ固有の視点で固定描画するため）
  useEffect(() => {
    const id = setTimeout(() => {
      setFiles((fs) =>
        fs.map((f) => {
          if (f.name !== active) return f;
          if (f.dim === '3d') {
            if (f.view3d && JSON.stringify(f.view3d) === JSON.stringify(view3d)) return f;
            return { ...f, view3d };
          }
          if (f.view && f.view.cx === view.cx && f.view.cy === view.cy && f.view.scale === view.scale) return f;
          return { ...f, view };
        }),
      );
    }, 250);
    return () => clearTimeout(id);
  }, [active, view, view3d]);

  const selectFile = (nextName: string) => {
    if (nextName === active) return;
    // タブを切り替える前に、今のタブの最新状態を即座にタイムラプスへ残す
    flushHistory();
    // 切り替える前に今のタブの視点を即座に保存し、移動先タブの視点を復元する
    setFiles((fs) =>
      fs.map((f) =>
        f.name === active ? (f.dim === '3d' ? { ...f, view3d } : { ...f, view }) : f,
      ),
    );
    const target = files.find((f) => f.name === nextName);
    if (target) {
      if (target.dim === '3d') setView3d(target.view3d ?? DEFAULT_VIEW_3D);
      else setView(target.view ?? DEFAULT_VIEW);
    }
    setActive(nextName);
    setFocusId(null);
  };

  // タブの題名にもプロジェクトの名前を出す
  useEffect(() => {
    document.title = name ? `${name} — sinor` : 'sinor';
  }, [name]);

  // 元に戻す / やり直し: 式・ファイル・グラフの設定が変わるたびに履歴に積む
  const undoRef = useRef(initUndo({ files, graph }));
  useEffect(() => {
    undoRef.current = record(undoRef.current, { files, graph }, performance.now());
  }, [files, graph]);

  const undoRedo = (dir: 'undo' | 'redo') => {
    const cur = undoRef.current;
    const next = dir === 'undo' ? undo(cur) : redo(cur);
    if (!next) return;
    // 戻した場所のファイルと行へ移る
    const where = whereChanged(next.present, cur.present);
    undoRef.current = next;
    const { files: fs, graph: g } = next.present;
    setFiles(fs);
    setGraph(g);
    setActive((a) => (where.file && fs.some((f) => f.name === where.file) ? where.file : fs.some((f) => f.name === a) ? a : fs[0].name));
    if (where.rowId) setFocusId(where.rowId);
  };

  // 作業記録: 編集・表示範囲・t・表示設定・import/export・描画設定の変化が2秒止まったら1コマとして残す（再生中はスキップ）
  // 現在の状態のタイムラプススナップショットを構築する（行移動・タブ切替・2秒静止・タイムラプス開始で共用）
  const buildCurrentSnapshot = useCallback((): Snapshot => {
    const rowsSnap = rows.map(({ id: _id, ...rest }) => rest);
    const curDim: '2d' | '3d' = activeFile.dim === '3d' ? '3d' : '2d';
    return {
      time: Date.now(),
      file: active,
      rows: rowsSnap,
      view,
      t,
      graph,
      view3d,
      dim: curDim,
      imports: activeFile.imports ?? [],
      renderImports: activeFile.renderImports ?? [],
      liveInputs: activeFile.liveInputs ?? [],
      exports: activeFile.exports ?? [],
      step,
      curveSteps,
      tolExp,
    };
  }, [
    rows,
    active,
    activeFile.dim,
    activeFile.imports,
    activeFile.renderImports,
    activeFile.liveInputs,
    activeFile.exports,
    view,
    view3d,
    t,
    graph,
    step,
    curveSteps,
    tolExp,
  ]);
  const buildSnapRef = useRef(buildCurrentSnapshot);
  buildSnapRef.current = buildCurrentSnapshot;
  const sameSnapshot = (last: Snapshot | undefined, nextSnap: Snapshot) =>
    !!last &&
    last.file === nextSnap.file &&
    last.view?.cx === nextSnap.view?.cx &&
    last.view?.cy === nextSnap.view?.cy &&
    last.view?.scale === nextSnap.view?.scale &&
    last.t === nextSnap.t &&
    last.dim === nextSnap.dim &&
    last.step === nextSnap.step &&
    last.curveSteps === nextSnap.curveSteps &&
    last.tolExp === nextSnap.tolExp &&
    JSON.stringify(last.graph) === JSON.stringify(nextSnap.graph) &&
    JSON.stringify(last.view3d) === JSON.stringify(nextSnap.view3d) &&
    JSON.stringify(last.imports ?? []) === JSON.stringify(nextSnap.imports ?? []) &&
    JSON.stringify(last.renderImports ?? []) === JSON.stringify(nextSnap.renderImports ?? []) &&
    JSON.stringify(last.liveInputs ?? []) === JSON.stringify(nextSnap.liveInputs ?? []) &&
    JSON.stringify(last.exports ?? []) === JSON.stringify(nextSnap.exports ?? []) &&
    JSON.stringify(last.rows) === JSON.stringify(nextSnap.rows);
  const commitSnapshot = useCallback((nextSnap: Snapshot) => {
    setHistory((h) => (sameSnapshot(h[h.length - 1], nextSnap) ? h : [...h, nextSnap]));
  }, []);
  const timelapseRef = useRef(timelapse);
  timelapseRef.current = timelapse;
  const flushHistory = useCallback(() => {
    if (timelapseRef.current !== null || playingRef.current) return false;
    commitSnapshot(buildSnapRef.current());
    return true;
  }, [commitSnapshot]);

  // 別の行へフォーカスが移ったとき（またはフォーカスが外れたとき）は即座に記録する
  const prevFocusForHistoryRef = useRef<string | null>(focusId);
  useEffect(() => {
    const prev = prevFocusForHistoryRef.current;
    prevFocusForHistoryRef.current = focusId;
    if (prev !== null && prev !== focusId) flushHistory();
  }, [focusId, flushHistory]);

  // 同じ行の編集・表示範囲・t・表示設定・import/export・描画設定は2秒静止したら記録する（再生中はスキップ）
  useEffect(() => {
    if (timelapse !== null || playing) return;
    const id = setTimeout(() => commitSnapshot(buildSnapRef.current()), 2000);
    return () => clearTimeout(id);
  }, [buildCurrentSnapshot, commitSnapshot, playing, timelapse]);

  // 再生: 毎フレーム t を進め、音を更新する
  const tRef = useRef(0);
  useEffect(() => {
    if (!playing) return;
    let last: number | null = null;
    let raf = 0;
    const tick = (now: number) => {
      // rAF 同士の差分を使い、タブ復帰などの大きな跳びを抑える（再生中に t を書き換えてもそこから続けて進む）
      const dt = last === null ? 0 : Math.min(Math.max((now - last) / 1000, 0), 0.1);
      last = now;
      let tt = tRef.current + dt * layoutRef.current.speed;
      const max = tMaxRef.current;
      const endMode = tEndRef.current;
      if (tt >= max) {
        if (endMode === 'loop') {
          tt = max > 0 ? tt % max : 0;
        } else if (endMode === 'stop') {
          if (programRef.current.usesLiveInput && liveTapeRef.current!.advanceTo(max)) {
            setLiveVersion(liveTapeRef.current!.version);
          }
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
      if (programRef.current.usesLiveInput && liveTapeRef.current!.advanceTo(tt)) {
        setLiveVersion(liveTapeRef.current!.version);
      }
      tRef.current = tt;
      clock.t = tt;
      setT(tt);
      audio.current!.update(programRef.current.tones, tt, layoutRef.current.speed);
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
      // 「末尾で停止」で末尾にいる状態から再生したら 0 から再開する
      if (tEndRef.current === 'stop' && tRef.current >= tMaxRef.current) {
        tRef.current = 0;
        clock.t = 0;
        setT(0);
      }
      if (programRef.current.usesLiveInput) {
        setInputMode('input');
        if (liveTapeRef.current!.advanceTo(tRef.current)) {
          setLiveVersion(liveTapeRef.current!.version);
        }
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
  const resetLiveTape = useCallback(() => {
    liveTapeRef.current!.reset();
    setLiveVersion(liveTapeRef.current!.version);
    setLiveResetSeq((n) => n + 1);
  }, []);

  const handleLivePointer = useCallback((ev: { kind: 'down' | 'move' | 'up'; x: number; y: number; down: boolean }) => {
    const tape = liveTapeRef.current!;
    const recording = playingRef.current;
    const tt = tRef.current;
    const changed =
      ev.kind === 'down'
        ? tape.recordClick(tt, ev.x, ev.y, recording)
        : tape.recordPointer(tt, ev.x, ev.y, ev.down, recording);
    // 再生中の pointermove は毎フレームの tick（rAF）にまとめて同期し、再描画スパムを防ぐ
    if (changed && (ev.kind === 'down' || ev.kind === 'up' || !recording)) {
      setLiveVersion(tape.version);
    }
  }, []);

  const resetTime = () => {
    setTime(0);
    if (programRef.current.usesLiveInput || liveTapeRef.current!.tRec > -Infinity) {
      resetLiveTape();
    }
  };

  // キーボード: Space で再生 / 停止、← → で t を動かす（Shift で 10 倍）、Home で 0 に戻す。
  // 数式や入力欄を編集中のときは何もしない
  const togglePlayRef = useRef(togglePlay);
  togglePlayRef.current = togglePlay;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName ?? '';
      if (['MATH-FIELD', 'INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || el?.isContentEditable) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const delta = e.shiftKey ? 1 : 0.1;
      switch (e.key) {
        case ' ':
          togglePlayRef.current();
          break;
        case 'ArrowRight':
          setTime(Math.round((tRef.current + delta) * 1000) / 1000);
          break;
        case 'ArrowLeft':
          setTime(Math.round((tRef.current - delta) * 1000) / 1000);
          break;
        case 'Home':
          setTime(0);
          break;
        default:
          return;
      }
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setTime]);

  // Ctrl+Z で元に戻す、Ctrl+Shift+Z（または Ctrl+Y）でやり直す（Mac は ⌘）。
  // 数式の欄で打っていても、欄ごとではなく全体の履歴で戻す（capture で MathLive より先に受け取る）。
  // 普通の入力欄（t や数値）は、ブラウザの元に戻すに任せる
  const undoRedoRef = useRef(undoRedo);
  undoRedoRef.current = undoRedo;
  const blockUndo = useRef(false);
  blockUndo.current = timelapse !== null || exporting !== null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      const dir = k === 'z' ? (e.shiftKey ? 'redo' : 'undo') : k === 'y' && !e.shiftKey ? 'redo' : null;
      if (!dir) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
      // t や数値入力欄はブラウザの元に戻すに任せるが、コメント・フォルダー行は全体の履歴で戻す
      const isRowPlain = target?.classList.contains('note-text') || target?.classList.contains('folder-title');
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) && !isRowPlain) return;
      e.preventDefault();
      e.stopPropagation();
      if (!blockUndo.current) undoRedoRef.current(dir);
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, []);

  const onViewChange = useCallback((update: (v: View) => View) => setView(update), []);
  const ignoreViewChange = useCallback(() => {}, []);
  // この端末で1ミリ秒あたり何演算できるか（描画のたびに測る）
  const throughput = useRef(new Throughput());
  const onStats = useCallback((s: RenderStats, size: { w: number; h: number }) => {
    throughput.current.update(s.cpuOps, s.ms);
    setStats(s);
    setFrameSeq((n) => n + 1);
    setCanvasSize((prev) => (prev.w === size.w && prev.h === size.h ? prev : size));
  }, []);
  const onFrame3d = useCallback(() => setFrameSeq((n) => n + 1), []);

  // ---- 行の編集 ----

  const updateRows = (f: (rows: Row[]) => Row[]) =>
    setFiles((fs) => fs.map((file) => (file.name === activeFile.name ? { ...file, rows: f(file.rows) } : file)));

  const makeRow = (index: number): Row => ({ id: newId(), latex: '', color: PALETTE[index % PALETTE.length] });

  // フォルダーの最後の中身の位置（中身がなければフォルダーの行の位置）
  const folderEnd = (rs: Row[], folderIndex: number) => {
    const owner = folderOf(rs);
    let end = folderIndex;
    while (end + 1 < rs.length && owner[end + 1] === rs[folderIndex]) end++;
    return end;
  };

  // Enter で次の行を作る。フォルダーの中（開いたフォルダーの行も含む）ならフォルダーの中に作る
  const insertAfter = (id: string) => {
    const row = makeRow(rows.length);
    updateRows((rs) => {
      const i = rs.findIndex((r) => r.id === id);
      const cur = rs[i];
      const inside = folderOf(rs)[i] !== null || (cur.kind === 'folder' && !cur.collapsed);
      // 閉じたフォルダーの行で Enter を押したら、フォルダーの後ろに作る
      const at = cur.kind === 'folder' && cur.collapsed ? folderEnd(rs, i) : i;
      return [...rs.slice(0, at + 1), inside ? { ...row, inFolder: true } : row, ...rs.slice(at + 1)];
    });
    setFocusId(row.id);
  };

  // いちばん下に式・コメント・フォルダーを足す
  const addRow = (kind: RowKind = 'expr') => {
    const base = makeRow(rows.length);
    const row: Row = kind === 'expr' ? base : { ...base, kind };
    updateRows((rs) => [...rs, row]);
    setFocusId(row.id);
  };

  const buildCopyPayload = (id: string): { payload: string; endIndex: number; index: number; isFolder: boolean; count: number } | null => {
    const i = rows.findIndex((r) => r.id === id);
    if (i < 0) return null;
    const isFolder = rows[i].kind === 'folder';
    const endIndex = isFolder ? folderEnd(rows, i) : i;
    const picked = isFolder ? rows.slice(i, endIndex + 1) : [{ ...rows[i], inFolder: undefined }];
    return { payload: serializeClipboardRows(picked), endIndex, index: i, isFolder, count: picked.length };
  };

  const copyRow = (id: string): string | null => {
    const res = buildCopyPayload(id);
    if (!res) return null;
    setCopiedPayload(res.payload);
    navigator.clipboard?.writeText(res.payload).catch(() => {});
    flashToast(res.isFolder ? `フォルダーをコピーしました（${res.count} 行）` : 'スタイルごとコピーしました', id);
    return res.payload;
  };

  const cutRow = (id: string): string | null => {
    const res = buildCopyPayload(id);
    if (!res) return null;
    setCopiedPayload(res.payload);
    navigator.clipboard?.writeText(res.payload).catch(() => {});
    const { index, endIndex } = res;
    const rest = [...rows.slice(0, index), ...rows.slice(endIndex + 1)];
    updateRows(() => rest);
    setFocusId(rest[Math.max(0, index - 1)]?.id ?? null);
    flashToast(res.isFolder ? `フォルダーを切り取りました（${res.count} 行）` : '切り取りました');
    return res.payload;
  };

  const pastePayload = (text: string, afterId: string | null): boolean => {
    const incoming = parseClipboardRows(text);
    if (!incoming || incoming.length === 0) return false;
    const isFolderChunk = incoming[0].kind === 'folder';
    updateRows((rs) => {
      const i = afterId ? rs.findIndex((r) => r.id === afterId) : -1;
      const cur = i >= 0 ? rs[i] : null;
      const isEmptyExpr = !!cur && !cur.kind && cur.latex.trim() === '';
      if (isFolderChunk) {
        // フォルダーの塊は入れ子にせず、現在のフォルダーの末尾の直後（または末尾）に貼る
        if (i < 0) return [...rs, ...incoming];
        const owner = folderOf(rs)[i];
        if (isEmptyExpr && !owner) {
          return [...rs.slice(0, i), ...incoming, ...rs.slice(i + 1)];
        }
        const anchor = owner ? rs.indexOf(owner) : i;
        const at = rs[anchor]?.kind === 'folder' ? folderEnd(rs, anchor) : i;
        if (isEmptyExpr) {
          // フォルダー内の空行にフォルダーを貼るときは、その空行を消して親フォルダーの直後に置く
          const withoutEmpty = [...rs.slice(0, i), ...rs.slice(i + 1)];
          const adjAt = at > i ? at - 1 : at;
          return [...withoutEmpty.slice(0, adjAt + 1), ...incoming, ...withoutEmpty.slice(adjAt + 1)];
        }
        return [...rs.slice(0, at + 1), ...incoming, ...rs.slice(at + 1)];
      }
      if (i < 0 || !cur) return [...rs, ...incoming.map((r) => ({ ...r, inFolder: undefined }))];
      if (isEmptyExpr) {
        const inside = folderOf(rs)[i] !== null;
        const prepared = incoming.map((r) => (inside ? { ...r, inFolder: true } : { ...r, inFolder: undefined }));
        return [...rs.slice(0, i), ...prepared, ...rs.slice(i + 1)];
      }
      const inside = folderOf(rs)[i] !== null || (cur.kind === 'folder' && !cur.collapsed);
      const at = cur.kind === 'folder' && cur.collapsed ? folderEnd(rs, i) : i;
      const prepared = incoming.map((r) => (inside ? { ...r, inFolder: true } : { ...r, inFolder: undefined }));
      return [...rs.slice(0, at + 1), ...prepared, ...rs.slice(at + 1)];
    });
    setFocusId(incoming[0].id);
    return true;
  };

  const clipboardOpsRef = useRef({ copyRow, cutRow, pastePayload });
  clipboardOpsRef.current = { copyRow, cutRow, pastePayload };

  // 何も選択していない状態の Ctrl+C / Ctrl+X でフォーカス中の行（またはフォルダー全体）をコピー／切り取り、
  // Ctrl+V でコピーした sinor 行・フォルダーを貼り付け（通常のテキスト選択コピー・貼り付けは邪魔しない）
  useEffect(() => {
    const canCopyFocusedRow = (): boolean => {
      if (!focusIdRef.current) return false;
      const el = document.activeElement as (HTMLElement & { selectionIsCollapsed?: boolean; selectionStart?: number | null; selectionEnd?: number | null }) | null;
      if (el && el !== document.body) {
        // 式リスト外の入力欄（プロジェクト名・t・スタイル等）にいるときは横取りしない
        if (!el.closest('.expr-list')) return false;
        if (el.tagName === 'MATH-FIELD') return el.selectionIsCollapsed !== false;
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          return el.selectionStart === el.selectionEnd;
        }
      }
      const sel = window.getSelection();
      return !sel || sel.isCollapsed;
    };

    const onCopy = (e: ClipboardEvent) => {
      if (timelapse !== null || !canCopyFocusedRow()) return;
      const payload = clipboardOpsRef.current.copyRow(focusIdRef.current!);
      if (!payload) return;
      e.clipboardData?.setData('text/plain', payload);
      e.preventDefault();
      e.stopPropagation();
    };

    const onCut = (e: ClipboardEvent) => {
      if (timelapse !== null || !canCopyFocusedRow()) return;
      const payload = clipboardOpsRef.current.cutRow(focusIdRef.current!);
      if (!payload) return;
      e.clipboardData?.setData('text/plain', payload);
      e.preventDefault();
      e.stopPropagation();
    };

    const onPaste = (e: ClipboardEvent) => {
      if (timelapse !== null) return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!text.trimStart().startsWith('{')) return;
      if (clipboardOpsRef.current.pastePayload(text, focusIdRef.current)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    window.addEventListener('copy', onCopy, true);
    window.addEventListener('cut', onCut, true);
    window.addEventListener('paste', onPaste, true);
    return () => {
      window.removeEventListener('copy', onCopy, true);
      window.removeEventListener('cut', onCut, true);
      window.removeEventListener('paste', onPaste, true);
    };
  }, [timelapse]);

  const pasteFromButton = async () => {
    let text = '';
    try {
      text = (await navigator.clipboard?.readText()) ?? '';
    } catch {
      // 権限がない場合は直前にアプリ内でコピーした内容を使う
    }
    if (text && pastePayload(text, focusId)) return;
    if (copiedPayload) pastePayload(copiedPayload, focusId);
  };

  const deleteRow = (id: string) => {
    const i = rows.findIndex((r) => r.id === id);
    if (i < 0) return;
    // フォルダーを削除するときは中身もまとめて削除する（Ctrl+Z で元に戻せる）
    const end = rows[i].kind === 'folder' ? folderEnd(rows, i) : i;
    const rest = [...rows.slice(0, i), ...rows.slice(end + 1)];
    updateRows(() => rest);
    // 削除したら1つ上の行にフォーカスを移す
    setFocusId(rest[Math.max(0, i - 1)]?.id ?? null);
  };

  const toggleCollapsed = (id: string) =>
    updateRows((rs) => rs.map((r) => (r.id === id ? { ...r, collapsed: !r.collapsed } : r)));
  const foldAllFolders = (collapsed: boolean) =>
    updateRows((rs) => rs.map((r) => (r.kind === 'folder' ? { ...r, collapsed } : r)));

  // 行をすぐ上のフォルダーに入れる。入っていれば、フォルダーの後ろに出す
  const toggleInFolder = (id: string) =>
    updateRows((rs) => {
      const i = rs.findIndex((r) => r.id === id);
      const owner = folderOf(rs)[i];
      if (!owner) return rs.map((r) => (r.id === id ? { ...r, inFolder: true } : r));
      const end = folderEnd(rs, rs.indexOf(owner));
      const moved = { ...rs[i], inFolder: false };
      const without = [...rs.slice(0, i), ...rs.slice(i + 1)];
      // 取り除いたぶん、フォルダーの終わりは1つ前にずれる
      return [...without.slice(0, end), moved, ...without.slice(end)];
    });

  // ---- ファイル ----

  const askName = (message: string, initialName: string): string | null => {
    const raw = prompt(`${message}（英数字のみ。import で使う名前になります）`, initialName);
    if (raw === null) return null;
    const name = sanitizeName(raw);
    if (!name) return null;
    if (files.some((f) => f.name === name)) {
      alert(`"${name}" は既にあります`);
      return null;
    }
    return name;
  };

  const addFile = () => {
    const name = askName('新しいファイルの名前', `file${files.length}`);
    if (!name) return;
    // 標準ライブラリのタブは常に最後に置く
    setFiles((fs) => {
      const i = fs.findIndex((f) => f.name === PRELUDE);
      const file = { name, rows: [makeRow(0)] };
      return i < 0 ? [...fs, file] : [...fs.slice(0, i), file, ...fs.slice(i)];
    });
    setActive(name);
  };

  // sinor で使える式をまとめたサンプルのファイルを足して開く（今のファイルはそのまま）
  const addSamples = () => {
    let name = 'samples';
    for (let k = 2; files.some((f) => f.name === name); k++) name = `samples${k}`;
    const file = sampleFile(name);
    setFiles((fs) => {
      const i = fs.findIndex((f) => f.name === PRELUDE);
      return i < 0 ? [...fs, file] : [...fs.slice(0, i), file, ...fs.slice(i)];
    });
    setActive(name);
    setFocusId(null);
  };

  const addSamples3d = () => {
    let name = 'samples3d';
    for (let k = 2; files.some((f) => f.name === name); k++) name = `samples3d${k}`;
    const file = sample3dFile(name);
    setFiles((fs) => {
      const i = fs.findIndex((f) => f.name === PRELUDE);
      return i < 0 ? [...fs, file] : [...fs.slice(0, i), file, ...fs.slice(i)];
    });
    setActive(name);
    setFocusId(null);
  };

  const renameFile = (old: string) => {
    const name = askName('ファイルの新しい名前', old);
    if (!name) return;
    setFiles((fs) =>
      fs.map((f) => {
        const nextName = f.name === old ? name : f.name;
        const nextImports = f.imports?.map((imp) => (imp === old ? name : imp));
        const nextRenderImports = f.renderImports?.map((imp) => (imp === old ? name : imp));
        return {
          ...f,
          name: nextName,
          ...(nextImports ? { imports: nextImports } : {}),
          ...(nextRenderImports ? { renderImports: nextRenderImports } : {}),
        };
      }),
    );
    if (active === old) setActive(name);
  };

  const openPrelude = () => {
    setFiles((fs) => (fs.some((f) => f.name === PRELUDE) ? fs : [...fs, { name: PRELUDE, rows: PRELUDE_ROWS() }]));
    setShowPrelude(true);
    setActive(PRELUDE);
    setFocusId(null);
  };

  const deleteFile = (name: string) => {
    // 標準ライブラリは削除せずタブを閉じるだけ（定義は引き続き裏で使える）
    if (name === PRELUDE) {
      setShowPrelude(false);
      if (active === PRELUDE) {
        const next = files.find((f) => f.name !== PRELUDE);
        if (next) setActive(next.name);
      }
      return;
    }
    if (!confirm(`ファイル "${name}" を削除しますか？`)) return;
    const rest = files
      .filter((f) => f.name !== name)
      .map((f) => {
        const hasImp = f.imports?.includes(name);
        const hasRenderImp = f.renderImports?.includes(name);
        if (!hasImp && !hasRenderImp) return f;
        const nextImps = f.imports?.filter((imp) => imp !== name);
        const nextRenderImps = f.renderImports?.filter((imp) => imp !== name);
        return {
          ...f,
          imports: nextImps && nextImps.length > 0 ? nextImps : undefined,
          renderImports: nextRenderImps && nextRenderImps.length > 0 ? nextRenderImps : undefined,
        };
      });
    setFiles(rest);
    const next = rest.find((f) => f.name !== PRELUDE) ?? rest[0];
    if (next) setActive(next.name);
  };

  const addImport = (target: string) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name) return f;
        const cur = f.imports ?? [];
        if (cur.includes(target)) return f;
        return { ...f, imports: [...cur, target] };
      }),
    );
  };

  const removeImport = (target: string) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name || !f.imports) return f;
        const next = f.imports.filter((imp) => imp !== target);
        return { ...f, imports: next.length > 0 ? next : undefined };
      }),
    );
  };

  const addRenderImport = (target: string) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name) return f;
        const cur = f.renderImports ?? [];
        if (cur.includes(target)) return f;
        return { ...f, renderImports: [...cur, target] };
      }),
    );
  };

  const removeRenderImport = (target: string) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name || !f.renderImports) return f;
        const next = f.renderImports.filter((imp) => imp !== target);
        return { ...f, renderImports: next.length > 0 ? next : undefined };
      }),
    );
  };

  const addLiveInput = (kind: LiveInputKind) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name) return f;
        const cur = f.liveInputs ?? [];
        if (cur.includes(kind)) return f;
        return { ...f, liveInputs: [...cur, kind] };
      }),
    );
  };

  const removeLiveInput = (kind: LiveInputKind) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name || !f.liveInputs) return f;
        const next = f.liveInputs.filter((k) => k !== kind);
        return { ...f, liveInputs: next.length > 0 ? next : undefined };
      }),
    );
  };

  const upsertExport = (binding: ExportBinding) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name) return f;
        const cur = f.exports ?? [];
        const idx = cur.findIndex((b) => b.target === binding.target);
        const next = idx >= 0 ? cur.map((b, i) => (i === idx ? binding : b)) : [...cur, binding];
        return { ...f, exports: next };
      }),
    );
  };

  const removeExport = (target: ExportTarget) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name || !f.exports) return f;
        const next = f.exports.filter((b) => b.target !== target);
        return { ...f, exports: next.length > 0 ? next : undefined };
      }),
    );
  };

  const toggleExport = (target: ExportTarget) => {
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name || !f.exports) return f;
        const next = f.exports.map((b) =>
          b.target === target ? { ...b, enabled: b.enabled === false ? true : false } : b,
        );
        return { ...f, exports: next };
      }),
    );
  };

  const setAllExportsEnabled = (enabled: boolean) => {
    const dimTargets = new Set<ExportTarget>(
      activeFile.dim === '3d'
        ? ['camPos', 'camTarget', 'camFov', 'viewRange', 'lightDir', 'bgColor']
        : ['viewCenter', 'viewScale'],
    );
    setFiles((fs) =>
      fs.map((f) => {
        if (f.name !== activeFile.name || !f.exports) return f;
        const next = f.exports.map((b) => (dimTargets.has(b.target) ? { ...b, enabled } : b));
        return { ...f, exports: next };
      }),
    );
    if (!enabled) setExportLockHint(false);
  };

  const hasActiveExport = useMemo(() => {
    // 視点操作と競合するターゲットのみロック案内の対象にする（光源方向・背景色は操作を妨げない）
    const lockTargets = new Set<ExportTarget>(
      activeFile.dim === '3d' ? ['camPos', 'camTarget', 'camFov', 'viewRange'] : ['viewCenter', 'viewScale'],
    );
    return (activeFile.exports ?? []).some((b) => lockTargets.has(b.target) && b.enabled !== false);
  }, [activeFile.dim, activeFile.exports]);

  useEffect(() => {
    if (!hasActiveExport) setExportLockHint(false);
  }, [hasActiveExport, activeFile.name]);

  const notifyExportLocked = (e: React.SyntheticEvent) => {
    if (!hasActiveExport || snap !== null) return;
    const target = e.target as Element | null;
    if (!target || (target.tagName !== 'CANVAS' && !target.closest('.view-gizmo'))) return;
    setExportLockHint(true);
    if (exportHintTimer.current !== null) window.clearTimeout(exportHintTimer.current);
    exportHintTimer.current = window.setTimeout(() => {
      setExportLockHint(false);
      exportHintTimer.current = null;
    }, 5000);
  };

  const toggleTabDim = (tabName: string) => {
    setFiles((fs) =>
      fs.map((f) =>
        f.name === tabName ? { ...f, dim: f.dim === '3d' ? undefined : ('3d' as const) } : f,
      ),
    );
  };

  const resetPrelude = () => {
    if (!confirm('標準ライブラリを初期状態に戻しますか？（書き換えた内容は消えます）')) return;
    setFiles((fs) => fs.map((f) => (f.name === PRELUDE ? { ...f, rows: PRELUDE_ROWS() } : f)));
  };

  const addMediaFile = async (file: File) => {
    try {
      const mime = file.type || 'application/octet-stream';
      const kind: MediaKind = mime.startsWith('audio/')
        ? 'audio'
        : mime.startsWith('video/')
          ? 'video'
          : 'image';
      const used = new Set(media.map((m) => m.name));
      const fnName = mediaNameFromFile(file.name, used);
      const id = newId();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const draft: MediaAsset = { id, name: fnName, kind, mime, fileName: file.name, size: bytes.length };
      flashToast(`${file.name} を読み込み中…`);
      const { entries, meta } = await decodeMediaAsset(draft, bytes);
      const asset: MediaAsset = { ...draft, ...meta };
      mediaBlobsRef.current.set(id, bytes);
      await saveMediaBlob(id, bytes);
      setMedia((prev) => [...prev, asset]);
      setMediaEntries((prev) => [...prev, ...entries]);
      const sig = kind === 'audio' ? `${fnName}(t) / ${fnName}Spec(t,f)` : kind === 'video' ? `${fnName}(x,y,t)` : `${fnName}(x,y)`;
      flashToast(`${sig} を追加しました`);
    } catch (e) {
      alert(`メディアを読み込めませんでした: ${e instanceof Error ? e.message : e}`);
    }
  };

  const removeMedia = (id: string) => {
    setMedia((prev) => prev.filter((m) => m.id !== id));
    setMediaEntries((prev) => prev.filter((e) => !e.id.startsWith(`media:${id}`)));
    mediaBlobsRef.current.delete(id);
    deleteMediaBlob(id);
  };

  const renameMedia = (id: string) => {
    const cur = media.find((m) => m.id === id);
    if (!cur) return;
    const raw = prompt('メディアの関数名（英数字・先頭は英字）', cur.name);
    if (raw === null) return;
    const next = sanitizeName(raw);
    if (!next || /^[0-9]/.test(next)) {
      alert('先頭が英字の英数字で入力してください');
      return;
    }
    if (next === cur.name) return;
    if (media.some((m) => m.id !== id && m.name === next)) {
      alert(`"${next}" はすでに使われています`);
      return;
    }
    setMedia((prev) => prev.map((m) => (m.id === id ? { ...m, name: next } : m)));
    setMediaEntries((prev) =>
      prev.map((e) => {
        if (e.id === `media:${id}` || e.id === `media:${id}:wave`) return { ...e, name: next };
        if (e.id === `media:${id}:spec`) return { ...e, name: `${next}Spec` };
        return e;
      }),
    );
    const sig = cur.kind === 'audio' ? `${next}(t) / ${next}Spec(t,f)` : cur.kind === 'video' ? `${next}(x,y,t)` : `${next}(x,y)`;
    flashToast(`関数名を ${sig} に変更しました`);
  };

  const saveFile = () => {
    downloadProject(
      { format: 'sinor', version: 2, name, files, active, view, history, graph, tMax, ...(tMaxExpr ? { tMaxExpr } : {}), tEnd, ...(media.length > 0 ? { media } : {}), ...(hasCustomLimits ? { limits } : {}), ...(curveSteps !== 1500 ? { curveSteps } : {}) },
      mediaBlobsRef.current,
    );
    markSaved(currentSig);
  };

  const importFile = async (file: File) => {
    try {
      const { project: p, blobs } = await readProjectFile(file);
      setName(p.name);
      setFiles(p.files);
      setActive(p.active);
      setView(p.view);
      const activeLoaded = p.files.find((x) => x.name === p.active);
      setView3d(activeLoaded?.view3d ?? DEFAULT_VIEW_3D);
      historyReadyRef.current = true;
      void clearHistoryFromIdb();
      setHistory(p.history);
      setGraph(p.graph);
      setTMax(p.tMax);
      setTMaxExpr(p.tMaxExpr);
      setTEnd(p.tEnd);
      setLimits(p.limits ?? {});
      setCurveSteps(p.curveSteps ?? 1500);
      setMedia(p.media ?? []);
      setLoadingMediaIds(new Set((p.media ?? []).map((m) => m.id)));
      setTime(0);
      resetLiveTape();
      setInputMode('camera');
      setShowPrelude(p.active === PRELUDE);
      setTimelapse(null);
      markSaved(projectSig(p.name, p.files, p.graph));
      // 前のプロジェクトのメディアを IndexedDB から消去してから、新しい ZIP のメディアを保存＆デコード
      mediaBlobsRef.current.clear();
      await clearMediaBlobs();
      const decoded: DecodedMediaEntry[] = [];
      for (const a of p.media ?? []) {
        const bytes = blobs.get(a.id);
        if (!bytes) continue;
        mediaBlobsRef.current.set(a.id, bytes);
        await saveMediaBlob(a.id, bytes);
        try {
          const { entries } = await decodeMediaAsset(a, bytes);
          decoded.push(...entries);
        } catch {
          // 壊れたメディアは無視
        }
      }
      setMediaEntries(decoded);
      setLoadingMediaIds(new Set());
    } catch (e) {
      alert(`読み込めませんでした: ${e instanceof Error ? e.message : e}`);
    }
  };

  const createNewProject = () => {
    const firstRow: Row = { id: newId(), latex: '', color: PALETTE[0] };
    const nextFiles: SourceFile[] = [
      { name: 'main', rows: [firstRow] },
      { name: PRELUDE, rows: PRELUDE_ROWS() },
    ];
    setName('');
    setFiles(nextFiles);
    setActive('main');
    setView(DEFAULT_VIEW);
    historyReadyRef.current = true;
    void clearHistoryFromIdb();
    setHistory([]);
    setGraph(DEFAULT_GRAPH_STYLE);
    setTMax(DEFAULT_T_MAX);
    setTMaxExpr(undefined);
    setTEnd(DEFAULT_T_END);
    setLimits({});
    setCurveSteps(1500);
    setMedia([]);
    setMediaEntries([]);
    mediaBlobsRef.current.clear();
    void clearMediaBlobs();
    setTime(0);
    resetLiveTape();
    setInputMode('camera');
    setShowPrelude(false);
    setTimelapse(null);
    setFocusId(firstRow.id);
    markSaved(projectSig('', nextFiles, DEFAULT_GRAPH_STYLE));
  };

  const requestNewProject = () => {
    if (hasUnsaved) setConfirmAction('new');
    else createNewProject();
  };

  const requestLoadFile = () => {
    if (hasUnsaved) setConfirmAction('load');
    else fileInput.current?.click();
  };

  const stats3d = useMemo<RenderStats | null>(() => {
    if (activeFile.dim !== '3d' || ms3d === null) return null;
    return {
      ms: ms3d,
      samples: 0,
      ops: 0,
      cpuOps: 0,
      calls: 0,
      fieldMode: null,
      fieldNote: null,
      thread: 'main',
      warnings: errors3d,
      perRow: new Map(),
    };
  }, [activeFile.dim, ms3d, errors3d]);

  const activeStats = activeFile.dim === '3d' ? stats3d : stats;

  const styleColors = useMemo(() => {
    const m = new Map<string, StyleColorEntry>();
    if (program.styleColors.size === 0) return m;
    const saved = clock.t;
    clock.t = shownT;
    try {
      for (const [id, info] of program.styleColors) {
        if (info.varies) {
          m.set(id, { dim: info.dim, varies: true });
        } else if (info.fns && info.fns.length > 0) {
          let rgb: [number, number, number] | null = null;
          if (info.fns.length === 1) {
            const v = info.fns[0](NaN, NaN, []);
            if (Number.isFinite(v)) {
              const g = Math.min(1, Math.max(0, v));
              rgb = [g, g, g];
            }
          } else if (info.fns.length >= 3) {
            const c0 = info.fns[0](NaN, NaN, []);
            const c1 = info.fns[1](NaN, NaN, []);
            const c2 = info.fns[2](NaN, NaN, []);
            if (Number.isFinite(c0) && Number.isFinite(c1) && Number.isFinite(c2)) {
              rgb =
                info.colorSpace === 'hsv'
                  ? hsvToRgbTuple(c0, c1, c2)
                  : [Math.min(1, Math.max(0, c0)), Math.min(1, Math.max(0, c1)), Math.min(1, Math.max(0, c2))];
            }
          }
          m.set(id, { dim: info.dim, hex: rgb ? rgbTupleToHex(rgb) : undefined });
        } else {
          m.set(id, { dim: info.dim });
        }
      }
    } finally {
      clock.t = saved;
    }
    return m;
  }, [program, shownT]);

  // 描画中のエラー・スタイル式エラー・音のエラーをまとめて行の下に出す
  const warnings = useMemo(() => {
    const m = new Map(activeFile.dim === '3d' ? errors3d : (stats?.warnings ?? []));
    for (const [k, v] of program.styleErrors) m.set(k, v);
    for (const [k, v] of audio.current!.errors) m.set(k, v);
    return m;
  }, [activeFile.dim, errors3d, stats, program.styleErrors]);

  // ドラッグ＆ドロップで行の順番を入れ替える（フォルダー行なら中の行も一緒に動かす）
  const moveRow = (fromId: string, toId: string, position: 'before' | 'after') => {
    updateRows((rs) => {
      const fromIdx = rs.findIndex((r) => r.id === fromId);
      const toIdx = rs.findIndex((r) => r.id === toId);
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return rs;
      const owners = folderOf(rs);
      // フォルダー行を動かすときは、その配下の行もひと塊で動かす
      let blockEnd = fromIdx + 1;
      if (rs[fromIdx].kind === 'folder') {
        while (blockEnd < rs.length && owners[blockEnd]?.id === fromId) blockEnd++;
      }
      if (toIdx >= fromIdx && toIdx < blockEnd) return rs;
      const moved = rs.slice(fromIdx, blockEnd);
      const rest = [...rs.slice(0, fromIdx), ...rs.slice(blockEnd)];
      const newToIdx = rest.findIndex((r) => r.id === toId);
      if (newToIdx < 0) return rs;
      const insertAt = position === 'before' ? newToIdx : newToIdx + 1;
      // 単体の通常行なら、移動先がフォルダーの中かどうかに合わせて inFolder を整える
      const adjusted =
        moved.length === 1 && moved[0].kind !== 'folder'
          ? (() => {
              const restOwners = folderOf(rest);
              const prev = rest[insertAt - 1];
              const inF = !!prev && (prev.kind === 'folder' || !!restOwners[insertAt - 1]);
              const next = rest[insertAt];
              const nextInF = !!next && !!restOwners[insertAt];
              const inside = position === 'before' ? nextInF : inF;
              return [{ ...moved[0], inFolder: inside || undefined }];
            })()
          : moved;
      return [...rest.slice(0, insertAt), ...adjusted, ...rest.slice(insertAt)];
    });
  };

  const playBarEl = (
    <PlayBar
      playing={playing}
      t={shownT}
      tMax={tMax}
      tMaxExpr={tMaxExpr}
      tEnd={tEnd}
      speed={layout.speed}
      tones={program.tones.length}
      animated={program.animated}
      showSettings={false}
      onTogglePlay={togglePlay}
      onResetTime={resetTime}
      onSetTime={setTime}
      onSetTimeMax={setTimeMax}
      onSetTimeEnd={setTEnd}
      onSpeedChange={(speed) => setLayout((l) => ({ ...l, speed }))}
    />
  );

  const metaPanelEl = (
    <MetaPanel
      stats={activeStats}
      throughput={throughput.current}
      rowIds={shownRows.map((r) => r.id)}
      program={program}
      view={shownView}
      onViewChange={setView}
      view3d={shownView3d}
      onView3dChange={setView3d}
      canvasSize={canvasSize}
      step={shownStep}
      onStepChange={setStep}
      curveSteps={shownCurveSteps}
      onCurveStepsChange={setCurveSteps}
      maxDepth={maxDepth}
      onMaxDepthChange={setMaxDepth}
      tolExp={shownTolExp}
      onTolExpChange={setTolExp}
      limits={limits}
      onLimitsChange={setLimits}
      graph={shownGraph}
      onGraphChange={setGraph}
      onExportImage={() => setExporting('image')}
      onExportVideo={() => setExporting('video')}
      onTimelapse={() => {
        if (timelapse === null) {
          if (!playingRef.current) {
            const nextSnap = buildSnapRef.current();
            const isDup = sameSnapshot(history[history.length - 1], nextSnap);
            const nextLen = isDup ? history.length : history.length + 1;
            if (!isDup) setHistory((h) => [...h, nextSnap]);
            setTimelapse(Math.max(0, nextLen - 1));
          } else {
            setTimelapse(Math.max(0, history.length - 1));
          }
        } else {
          setTimelapse(null);
        }
        if (mobileSheet.isMobile) mobileSheet.selectTab('expr');
      }}
      playback={{
        tEnd,
        onSetTimeEnd: setTEnd,
        speed: layout.speed,
        onSpeedChange: (speed) => setLayout((l) => ({ ...l, speed })),
      }}
    />
  );

  return (
    <div className="shell">
    <div
      ref={appRef}
      className={'app' + (layout.graphOnly ? ' graph-only' : '') + (pseudoFullscreen ? ' pseudo-fullscreen' : '')}
      style={{ '--left': `${layout.left * 100}%` } as React.CSSProperties}
    >
      <section className="left" ref={leftRef}>
        <div
          className="graph-area"
          ref={graphAreaRef}
          onPointerDownCapture={notifyExportLocked}
          onWheel={notifyExportLocked}
        >
        {shownDim === '3d' ? (
          <SpaceCanvas
            program={program}
            source={source}
            t={shownT}
            curveSteps={shownCurveSteps}
            view={shownView3d}
            dark={dark}
            onViewChange={snap?.view3d ? ignoreViewChange : setView3d}
            onErrors={setErrors3d}
            snapshotRef={snapshotRef}
            onSize={setCanvasSize}
            onDrawMs={setMs3d}
            onFrame={onFrame3d}
            inputMode={activeInputMode}
            onLivePointer={handleLivePointer}
            liveVersion={liveVersion}
          />
        ) : (
          <GraphCanvas
            view={effectiveView}
            view3d={shownView3d}
            onViewChange={snap?.view ? ignoreViewChange : onViewChange}
            program={program}
            source={source}
            mediaEntries={mediaEntries}
            liveInputTape={liveTapeRef.current!}
            liveInputVersion={liveVersion}
            liveInputResetSeq={liveResetSeq}
            inputMode={activeInputMode}
            onLivePointer={handleLivePointer}
            step={shownStep}
            curveSteps={shownCurveSteps}
            dark={dark}
            mode="gpu"
            t={shownT}
            graph={shownGraph}
            canvasRef={canvasRef}
            snapshotRef={snapshotRef}
            onStats={onStats}
            onHoverCoord={setHoverCoord}
            lockScale={program.exportFns.has('viewScale')}
          />
        )}
          <div className="graph-tools">
            <div className="graph-tools-left">
              <button onClick={toggleFullscreen} title="グラフを画面いっぱいに表示（Esc で戻る）">
                {isFullscreen ? '✕ 全画面を終了' : '⛶ 全画面'}
              </button>
              <button
                onClick={() => setLayout((l) => ({ ...l, graphOnly: !l.graphOnly }))}
                title={layout.graphOnly ? '元の表示に戻す（Esc）' : '式とメタ情報を隠して、グラフだけにする'}
              >
                {layout.graphOnly ? '⤡ 戻す' : '⤢ 最大化'}
              </button>
              <button onClick={() => (activeFile.dim === '3d' ? setView3d(resetView3DPose) : setView(DEFAULT_VIEW))} title="向き・注視点・表示範囲を初期状態に戻す">
                ⟲ 原点に戻す
              </button>
              {program.usesLiveInput && (
                <div className="input-mode-toggle" role="group" aria-label="操作モード">
                  <button
                    type="button"
                    className={activeInputMode === 'input' ? 'active' : undefined}
                    onClick={() => setInputMode('input')}
                    title="キャンバス上の操作を pointer(t) / pressed(t) へ送る（視点は動かない）"
                  >
                    入力
                  </button>
                  <button
                    type="button"
                    className={activeInputMode === 'camera' ? 'active' : undefined}
                    onClick={() => setInputMode('camera')}
                    title="ドラッグ・ホイールでカメラ・表示範囲を動かす"
                  >
                    カメラ移動
                  </button>
                </div>
              )}
            </div>
            <div className="graph-tools-right">
              {shownDim === '3d' ? (
                <SpaceSettings
                  view={shownView3d}
                  onChange={setView3d}
                  fovLocked={program.exportFns.has('camFov')}
                  overrideFov={evalCameraOverride(program, shownT)?.fov}
                  bgLocked={program.exportFns.has('bgColor')}
                  onOpenExport={(target) => {
                    if (mobileSheet.isMobile) mobileSheet.selectTab('expr');
                    setExportFocus({ target, seq: ++exportFocusSeq.current });
                  }}
                />
              ) : (
                <GraphSettings graph={shownGraph} onChange={setGraph} />
              )}
            </div>
          </div>
          {exportLockHint && hasActiveExport && (
            <div className="graph-export-hint" role="status" aria-live="polite">
              <span>export で視点制御中</span>
              <button type="button" onClick={() => setAllExportsEnabled(false)}>
                すべてオフ
              </button>
            </div>
          )}
        </div>
        {!mobileSheet.isMobile && (
          <>
            {playBarEl}
            <Splitter
              orientation="horizontal"
              title="ドラッグでメタ情報の高さを変える（ダブルクリックで隠す / 出す）"
              onDrag={(y) => {
                const rect = leftRef.current!.getBoundingClientRect();
                const height = Math.min(Math.max(rect.bottom - y, 60), rect.height - 120);
                setLayout((l) => ({ ...l, metaHeight: height, metaCollapsed: false }));
              }}
              onDoubleClick={() => setLayout((l) => ({ ...l, metaCollapsed: !l.metaCollapsed }))}
            />
            <div
              className={'meta-wrap' + (layout.metaCollapsed ? ' collapsed' : '')}
              style={layout.metaHeight ? { height: layout.metaHeight } : undefined}
            >
              {metaPanelEl}
            </div>
          </>
        )}
        <input
          ref={fileInput}
          type="file"
          accept=".json,.zip,application/json,application/zip"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) importFile(f);
            e.target.value = '';
          }}
        />
      </section>
      <Splitter
        orientation="vertical"
        title="ドラッグでグラフと式の幅を変える（ダブルクリックで半分ずつに戻す）"
        onDrag={(x) => {
          const rect = appRef.current!.getBoundingClientRect();
          const left = Math.min(Math.max((x - rect.left) / rect.width, 0.2), 0.85);
          setLayout((l) => ({ ...l, left }));
        }}
        onDoubleClick={() => setLayout((l) => ({ ...l, left: 0.5 }))}
      />
      <section className={'right' + mobileSheet.sheetClass} style={mobileSheet.sheetStyle}>
        {mobileSheet.isMobile && (
          <MobileSheetBar
            tab={mobileSheet.tab}
            detent={mobileSheet.detent}
            playing={playing}
            t={shownT}
            animated={program.animated}
            onSelectTab={mobileSheet.selectTab}
            onTogglePeek={mobileSheet.togglePeek}
            onTogglePlay={togglePlay}
            handleProps={mobileSheet.handleProps}
          />
        )}
        {mobileSheet.isMobile && mobileSheet.tab === 'meta' ? (
          <div className="sheet-meta-scroll">
            {playBarEl}
            {metaPanelEl}
          </div>
        ) : (
        <div className="sheet-expr-scroll">
        <header className="toolbar">
          <ProjectName name={name} onChange={setName} />
          <div className="toolbar-actions">
            <button className="toolbar-btn" onClick={requestNewProject} title="新しいプロジェクトを作成" aria-label="新規">
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <path d="M4 2.5h5.2L12.5 5.8V13.5H4z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                <path d="M8 7v4M6 9h4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
              <span className="toolbar-btn-label">新規</span>
            </button>
            <button className="toolbar-btn" onClick={saveFile} title=".sinor.json として書き出す" aria-label="書き出し">
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <path d="M8 2.5v7.5M5.3 7.3 8 10l2.7-2.7M3 11.5v2h10v-2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span className="toolbar-btn-label">書き出し</span>
            </button>
            <button className="toolbar-btn" onClick={requestLoadFile} title=".sinor.json を読み込む" aria-label="読み込む">
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <path d="M8 10.5V3M5.3 5.7 8 3l2.7 2.7M3 11.5v2h10v-2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span className="toolbar-btn-label">読み込む</span>
            </button>
          </div>
          <FileTabs
            files={showPrelude ? files : files.filter((f) => f.name !== PRELUDE)}
            active={activeFile.name}
            onSelect={selectFile}
            onAdd={addFile}
            onOpenPrelude={openPrelude}
            onSamples={addSamples}
            onSamples3d={addSamples3d}
            onRename={renameFile}
            onDelete={deleteFile}
            onToggleDim={toggleTabDim}
          />
        </header>
        {timelapse !== null && (
          <Timelapse
            history={history}
            index={timelapse}
            frameSeq={frameSeq}
            onExport={() => setExporting('timelapse')}
            onIndexChange={setTimelapse}
            onClose={() => setTimelapse(null)}
          />
        )}
        <ExpressionList
          key={shownActive + (snap ? ':snap' : '')}
          rows={shownRows}
          results={program.results}
          styleColors={styleColors}
          styleVars={program.styleVars}
          warnings={warnings}
          focusId={focusId}
          copiedId={snap ? null : copiedRowId}
          words={program.words}
          readOnly={snap !== null}
          subbar={
            timelapse === null ? (
              activeFile.name === PRELUDE ? (
                <>
                  <span>どのファイルからも使える定義です。自由に書き換えられます。</span>
                  <button onClick={resetPrelude}>初期状態に戻す</button>
                </>
              ) : (
                <span>Enter で次の式 / Shift+Enter で式内改行 / 空の行で Backspace で削除</span>
              )
            ) : undefined
          }
          header={
            activeFile.name !== PRELUDE ? (
              <ImportBar
                imports={activeFile.imports ?? []}
                renderImports={activeFile.renderImports ?? []}
                liveInputs={activeFile.liveInputs ?? []}
                media={media}
                mediaEntries={mediaEntries}
                fileMeta={new Map(files.map((f) => [f.name, { dim: f.dim, view: f.view, view3d: f.view3d }]))}
                candidates={files
                  .map((f) => f.name)
                  .filter((n) => n !== activeFile.name && n !== PRELUDE && !(activeFile.imports ?? []).includes(n))}
                renderCandidates={files
                  .map((f) => f.name)
                  .filter((n) => n !== activeFile.name && n !== PRELUDE && !(activeFile.renderImports ?? []).includes(n))}
                errors={program.importErrors}
                readOnly={snap !== null}
                onAdd={addImport}
                onRemove={removeImport}
                onAddRender={addRenderImport}
                onRemoveRender={removeRenderImport}
                onAddLiveInput={addLiveInput}
                onRemoveLiveInput={removeLiveInput}
                onAddMedia={addMediaFile}
                onRemoveMedia={removeMedia}
                onRenameMedia={renameMedia}
              />
            ) : undefined
          }
          footer={
            activeFile.name !== PRELUDE ? (
              <ExportBar
                dim={activeFile.dim === '3d' ? '3d' : '2d'}
                exports={activeFile.exports ?? []}
                candidates={program.exportCandidates}
                words={program.words}
                errors={program.exportErrors}
                readOnly={snap !== null}
                onUpsert={upsertExport}
                onRemove={removeExport}
                onToggle={toggleExport}
                onToggleAll={setAllExportsEnabled}
                focusRequest={exportFocus}
              />
            ) : undefined
          }
          onChange={(id, latex) => updateRows((rs) => rs.map((r) => (r.id === id ? { ...r, latex } : r)))}
          onReplaceAll={(updates) =>
            updateRows((rs) => rs.map((r) => (updates.has(r.id) ? { ...r, latex: updates.get(r.id)! } : r)))
          }
          onInsertAfter={insertAfter}
          onDelete={deleteRow}
          onCopy={copyRow}
          onPaste={pasteFromButton}
          onToggleHidden={(id) => updateRows((rs) => rs.map((r) => (r.id === id ? { ...r, hidden: !r.hidden } : r)))}
          onStyleChange={(id, color: string, style: RowStyle | undefined) =>
            updateRows((rs) => rs.map((r) => (r.id === id ? { ...r, color, style } : r)))
          }
          onSliderChange={(id, slider) => updateRows((rs) => rs.map((r) => (r.id === id ? { ...r, slider } : r)))}
          onInterpretChange={(id, interpret) =>
            updateRows((rs) => rs.map((r) => (r.id === id ? { ...r, interpret } : r)))
          }
          onMoveRow={moveRow}
          onFocus={setFocusId}
          onAdd={addRow}
          onToggleCollapsed={toggleCollapsed}
          onFoldAll={foldAllFolders}
          onToggleInFolder={toggleInFolder}
        />
        {toast && (
          <div className="expr-toast" role="status" aria-live="polite">
            {toast}
          </div>
        )}
        </div>
        )}
      </section>
      {confirmAction && (
        <div
          className="dialog-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmAction(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setConfirmAction(null);
          }}
        >
          <div className="dialog confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-action-title">
            <div className="confirm-body">
              <h3 id="confirm-action-title" className="confirm-title">書き出していない変更があります</h3>
              <p className="confirm-text">
                現在のプロジェクト（{name || '無題'}）は .sinor.json として書き出されていません。
                {confirmAction === 'new'
                  ? '新規プロジェクトを作成すると現在の内容は上書きされます。'
                  : '別のファイルを読み込むと現在の内容は上書きされます。'}
              </p>
            </div>
            <div className="dialog-footer confirm-footer">
              <button
                type="button"
                className="confirm-primary"
                onClick={() => {
                  const act = confirmAction;
                  saveFile();
                  setConfirmAction(null);
                  if (act === 'new') createNewProject();
                  else fileInput.current?.click();
                }}
              >
                {confirmAction === 'new' ? '書き出してから新規作成' : '書き出してから読み込む'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const act = confirmAction;
                  setConfirmAction(null);
                  if (act === 'new') createNewProject();
                  else fileInput.current?.click();
                }}
              >
                {confirmAction === 'new' ? '書き出さず新規作成' : '書き出さず読み込む'}
              </button>
              <button type="button" onClick={() => setConfirmAction(null)}>
                キャンセル
              </button>
            </div>
          </div>
        </div>
      )}
      {exporting && snapshotRef.current && canvasSize.w > 0 && canvasSize.h > 0 && (
        <ExportDialog
          initialTab={exporting}
          snapshot={snapshotRef.current}
          view={view}
          canvasSize={canvasSize}
          step={step}
          dark={dark}
          mode="gpu"
          graph={graph}
          t={t}
          speed={layout.speed}
          tones={program.tones}
          history={history}
          files={files}
          active={activeFile.name}
          program={program}
          options={source.options}
          fileName={name ? fileBase(name) : 'sinor'}
          onClose={() => setExporting(null)}
        />
      )}
    </div>
    <StatusBar
      stats={activeStats}
      program={program}
      throughput={throughput.current}
      step={shownStep}
      graph={shownGraph}
      cursor={shownDim === '3d' ? null : hoverCoord}
      viewScale={effectiveView.scale}
      onExport={() => setExporting('image')}
    />
    </div>
  );
}

// パネルの大きさ（この端末だけの設定なので、プロジェクトではなくブラウザに保存する）
interface Layout {
  // 左（グラフ側）の幅の割合
  left: number;
  // メタ情報の高さ（px）。null は中身に合わせる
  metaHeight: number | null;
  metaCollapsed: boolean;
  // 式とメタ情報を隠してグラフだけにする
  graphOnly: boolean;
  // 再生の速さ（1 = 1秒で t が 1 進む）
  speed: number;
}

const LAYOUT_KEY = 'sinor:layout';
const SAVED_SIG_KEY = 'sinor:savedSig';

// プロジェクト内容の署名（行 ID は除き、名前・ファイル・グラフ設定から計算）
function projectSig(name: string, files: SourceFile[], graph: GraphStyle): string {
  return JSON.stringify({
    name,
    files: files.map((f) => ({
      name: f.name,
      imports: f.imports ?? [],
      renderImports: f.renderImports ?? [],
      liveInputs: f.liveInputs ?? [],
      exports: f.exports ?? [],
      rows: f.rows.map(({ id: _, ...r }) => r),
    })),
    graph,
  });
}

function loadSavedSig(): string | null {
  try {
    return localStorage.getItem(SAVED_SIG_KEY);
  } catch {
    return null;
  }
}

function saveSavedSig(sig: string) {
  try {
    localStorage.setItem(SAVED_SIG_KEY, sig);
  } catch {
    // 無視
  }
}
const DEFAULT_LAYOUT: Layout = { left: 0.5, metaHeight: null, metaCollapsed: false, graphOnly: false, speed: 1 };

function loadLayout(): Layout {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null');
    if (!raw || typeof raw !== 'object') return DEFAULT_LAYOUT;
    return {
      left: typeof raw.left === 'number' ? Math.min(Math.max(raw.left, 0.2), 0.85) : 0.5,
      metaHeight: typeof raw.metaHeight === 'number' ? raw.metaHeight : null,
      metaCollapsed: raw.metaCollapsed === true,
      graphOnly: raw.graphOnly === true,
      speed: SPEEDS.includes(raw.speed) ? raw.speed : 1,
    };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

function saveLayout(l: Layout) {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(l));
  } catch {
    // 保存できなくても動作は続ける
  }
}
