import { useEffect, useRef, useState } from 'react';
import { PRELUDE, type SourceFile } from '../engine/program';

interface Props {
  files: SourceFile[];
  active: string;
  onSelect: (name: string) => void;
  onAdd: () => void;
  onSamples: () => void;
  onRename: (name: string) => void;
  onDelete: (name: string) => void;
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
          {f.name !== PRELUDE && f.name === p.active && p.files.length > 2 && (
            <button
              className="tab-close"
              title="このファイルを削除"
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
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              p.onAdd();
            }}
          >
            新しいファイル
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              p.onSamples();
            }}
          >
            サンプルを開く
          </button>
        </div>
      )}
    </div>
    </>
  );
}
