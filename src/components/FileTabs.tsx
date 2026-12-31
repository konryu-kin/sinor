import { useEffect, useRef, useState } from 'react';
import { PRELUDE, type SourceFile } from '../engine/program';

interface Props {
  files: SourceFile[];
  active: string;
  onSelect: (name: string) => void;
  onAdd: () => void;
  onOpenPrelude: () => void;
  onSamples: () => void;
  onSamples3d?: () => void;
  onRename: (name: string) => void;
  onDelete: (name: string) => void;
  onToggleDim?: (name: string) => void;
}

export function FileTabs(p: Props) {
  const box = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // 左右に、はみ出して見えていないタブがあるか
  const [more, setMore] = useState({ left: false, right: false });
  // ＋ ボタンのメニューを開いているか
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const update = () => {
    const el = box.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
  };

  // スクロールバーは隠しているので、縦のホイールで横に動かす。
  // React の onWheel は passive で preventDefault できないので、自分で登録する
  useEffect(() => {
    const el = box.current!;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('wheel', onWheel);
      ro.disconnect();
    };
  }, []);

  // 選んだタブが隠れていたら見える所までずらす
  useEffect(() => {
    box.current?.querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    update();
  }, [p.active, p.files.length]);

  return (
    <>
    <div
      ref={box}
      className={'tabs' + (more.left ? ' more-left' : '') + (more.right ? ' more-right' : '')}
      role="tablist"
      onScroll={update}
    >
      {p.files.map((f) => (
        <div
          key={f.name}
          role="tab"
          aria-selected={f.name === p.active}
          className={'tab' + (f.name === p.active ? ' active' : '') + (f.name === PRELUDE ? ' prelude' : '')}
          onClick={() => p.onSelect(f.name)}
          onDoubleClick={() => f.name !== PRELUDE && p.onRename(f.name)}
          title={f.name === PRELUDE ? 'どのファイルからも自動で読み込まれる定義' : 'ダブルクリックで名前を変更'}
        >
          {f.name === PRELUDE ? '標準ライブラリ' : f.name}
          {f.name !== PRELUDE && p.onToggleDim && (f.name === p.active ? (
            <button
              type="button"
              className={'tab-dim' + (f.dim === '3d' ? ' is-3d' : '')}
              title={f.dim === '3d' ? '3D タブ（クリックで 2D に切替）' : '2D タブ（クリックで 3D に切替）'}
              onClick={(e) => {
                e.stopPropagation();
                p.onToggleDim!(f.name);
              }}
            >
              {f.dim === '3d' ? '3D' : '2D'}
            </button>
          ) : f.dim === '3d' ? (
            <span className="tab-dim is-3d is-static" aria-label="3D タブ">
              3D
            </span>
          ) : null)}
          {f.name === p.active && (f.name === PRELUDE || p.files.filter((x) => x.name !== PRELUDE).length > 1) && (
            <button
              className="tab-close"
              title={f.name === PRELUDE ? 'このタブを閉じる（定義は引き続き使えます）' : 'このファイルを削除'}
              onClick={(e) => {
                e.stopPropagation();
                p.onDelete(f.name);
              }}
            >
              ×
            </button>
          )}
        </div>
      ))}
    </div>
    {/* 追加のボタンはスクロールの外に置いて、いつでも押せるようにする。左クリックで新規ファイルかサンプルを選べる */}
    <div className="tab-add-wrap" ref={menuRef}>
      <button
        className="tab-add"
        title="ファイルを追加 / サンプルを開く"
        aria-label="ファイルを追加またはサンプルを開く"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((o) => !o)}
      >
        ＋
      </button>
      {menuOpen && (
        <div className="tab-add-menu" role="menu">
          <button
            className="tab-add-primary"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              p.onAdd();
            }}
          >
            ＋ 新しいファイル
          </button>
          <div className="tab-add-group">
            <div className="tab-add-group-label">組み込みのファイルを開く</div>
            <button
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                p.onOpenPrelude();
              }}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3.5 2.5 H9.5 L12.5 5.5 V13.5 H3.5 Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
                <path d="M9.5 2.5 V5.5 H12.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
              </svg>
              <span>標準ライブラリ</span>
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                p.onSamples();
              }}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3.5 2.5 H9.5 L12.5 5.5 V13.5 H3.5 Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
                <path d="M9.5 2.5 V5.5 H12.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
              </svg>
              <span>サンプル</span>
            </button>
            {p.onSamples3d && (
              <button
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  p.onSamples3d!();
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M8 2 L13 4.8 V11.2 L8 14 L3 11.2 V4.8 Z" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
                  <path d="M3 4.8 L8 7.6 L13 4.8 M8 7.6 V14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                </svg>
                <span>3D サンプル</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
    </>
  );
}
