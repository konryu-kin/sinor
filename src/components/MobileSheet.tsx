// モバイル（画面幅 800px 以下）用のドラッグ可能なボトムシート管理フックとヘッダーバー。
// グラフ本体を全画面に広げて見せつつ、式・詳細（メタ情報 / 書き出し）・再生バーをシートにまとめる。

import { useEffect, useRef, useState } from 'react';

export type SheetDetent = 'peek' | 'half' | 'full';
export type SheetTab = 'expr' | 'meta';

const MOBILE_QUERY = '(max-width: 800px)';
const PEEK_PX = 58;

function dismissKeyboard(): void {
  if (typeof window === 'undefined') return;
  const vk = window.mathVirtualKeyboard;
  if (vk?.visible) vk.hide();
}

export function useMobileSheet() {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(MOBILE_QUERY).matches : false,
  );
  const [detent, setDetent] = useState<SheetDetent>('half');
  const [tab, setTab] = useState<SheetTab>('expr');
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const dragRef = useRef<{
    startY: number;
    startH: number;
    lastY: number;
    lastT: number;
    vy: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mql = window.matchMedia(MOBILE_QUERY);
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  const selectTab = (next: SheetTab) => {
    setTab(next);
    if (next === 'meta') dismissKeyboard();
    if (detent === 'peek') setDetent('half');
  };

  const togglePeek = () => {
    setDetent((d) => {
      const next = d === 'peek' ? 'half' : 'peek';
      if (next === 'peek') dismissKeyboard();
      return next;
    });
  };

  const cycleDetent = () => {
    setDetent((d) => {
      const next = d === 'peek' ? 'half' : d === 'half' ? 'full' : 'peek';
      if (next === 'peek') dismissKeyboard();
      return next;
    });
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const sheet = e.currentTarget.closest('.right') as HTMLElement | null;
    if (!sheet) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = sheet.getBoundingClientRect();
    const now = performance.now();
    dragRef.current = {
      startY: e.clientY,
      startH: rect.height,
      lastY: e.clientY,
      lastT: now,
      vy: 0,
      moved: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dy = d.startY - e.clientY;
    if (Math.abs(dy) > 6) d.moved = true;
    if (!d.moved) return;
    const now = performance.now();
    const dt = Math.max(1, now - d.lastT);
    d.vy = (d.lastY - e.clientY) / dt; // px/ms, 正が上向き
    d.lastY = e.clientY;
    d.lastT = now;

    const maxH = Math.round(window.innerHeight * 0.92);
    const nextH = Math.min(maxH, Math.max(PEEK_PX, d.startH + dy));
    setDragHeight(nextH);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    if (!d.moved) {
      setDragHeight(null);
      cycleDetent();
      return;
    }
    const vh = window.innerHeight;
    const dy = d.startY - e.clientY;
    const cur = Math.min(vh * 0.92, Math.max(PEEK_PX, d.startH + dy));
    const ratio = cur / Math.max(1, vh);

    // 速く弾いたときはその方向へスナップ、ゆっくりなら一番近い高さへ
    let next: SheetDetent;
    if (d.vy > 0.45) {
      next = ratio < 0.42 ? 'half' : 'full';
    } else if (d.vy < -0.45) {
      next = ratio > 0.62 ? 'half' : 'peek';
    } else if (ratio < 0.24) {
      next = 'peek';
    } else if (ratio < 0.68) {
      next = 'half';
    } else {
      next = 'full';
    }
    if (next === 'peek') dismissKeyboard();
    setDetent(next);
    setDragHeight(null);
  };

  const sheetClass = isMobile
    ? ` mobile-sheet sheet-${detent}${dragHeight !== null ? ' dragging' : ''}`
    : '';
  const sheetStyle = isMobile && dragHeight !== null ? { height: `${dragHeight}px` } : undefined;

  return {
    isMobile,
    detent,
    setDetent,
    tab,
    selectTab,
    togglePeek,
    sheetClass,
    sheetStyle,
    handleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
    },
  };
}

interface BarProps {
  tab: SheetTab;
  metaLabel?: string;
  detent: SheetDetent;
  playing: boolean;
  t: number;
  animated: boolean;
  onSelectTab: (tab: SheetTab) => void;
  onTogglePeek: () => void;
  onTogglePlay: () => void;
  handleProps: React.HTMLAttributes<HTMLDivElement>;
}

export function MobileSheetBar({
  tab,
  metaLabel = '詳細',
  detent,
  playing,
  t,
  animated,
  onSelectTab,
  onTogglePeek,
  onTogglePlay,
  handleProps,
}: BarProps) {
  return (
    <div className="mobile-sheet-bar">
      <div className="sheet-handle" {...handleProps} role="slider" aria-label="シートの高さを調整" aria-valuemin={0} aria-valuemax={2} aria-valuenow={detent === 'peek' ? 0 : detent === 'half' ? 1 : 2}>
        <span className="sheet-pill" />
      </div>
      <div className="sheet-bar-row">
        <div className="sheet-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'expr'}
            className={tab === 'expr' ? 'active' : ''}
            onClick={() => onSelectTab('expr')}
          >
            式
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'meta'}
            className={tab === 'meta' ? 'active' : ''}
            onClick={() => onSelectTab('meta')}
          >
            {metaLabel}
          </button>
        </div>
        <div className="sheet-actions">
          <button
            type="button"
            className={'sheet-play' + (playing ? ' playing' : '')}
            onClick={onTogglePlay}
            title={playing ? '一時停止' : '再生'}
            aria-label={playing ? '一時停止' : '再生'}
          >
            {playing ? (
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                <rect x="3.5" y="3" width="3" height="10" rx="0.8" fill="currentColor" />
                <rect x="9.5" y="3" width="3" height="10" rx="0.8" fill="currentColor" />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                <path d="M4.5 2.8v10.4L13 8z" fill="currentColor" />
              </svg>
            )}
            {(animated || playing) && <span className="sheet-t">{t.toFixed(1)}</span>}
          </button>
          <button
            type="button"
            className="sheet-toggle"
            onClick={onTogglePeek}
            title={detent === 'peek' ? 'シートを開く' : 'シートを下げる'}
            aria-label={detent === 'peek' ? 'シートを開く' : 'シートを下げる'}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              {detent === 'peek' ? (
                <path d="M3.5 10.5 8 6l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
              ) : (
                <path d="M3.5 6 8 10.5 12.5 6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
              )}
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
