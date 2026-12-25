// 1行目の前に置く import バー。読み込むファイルをチップで追加・削除できる。

import { useEffect, useRef, useState } from 'react';

interface Props {
  imports: string[];
  // 追加できる他のファイル名の一覧（自分自身・標準ライブラリ・既に読み込み済みを除く）
  candidates: string[];
  errors: Map<string, string>;
  readOnly?: boolean;
  onAdd: (name: string) => void;
  onRemove: (name: string) => void;
}

export function ImportBar(p: Props) {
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

  return (
    <div className="import-bar" aria-label="import">
      <span className="import-label">import:</span>
      <div className="import-chips">
        {p.imports.map((name) => {
          const err = p.errors.get(name);
          return (
            <span key={name} className={'import-chip' + (err ? ' error' : '')} title={err ?? `${name} の定義を読み込み中`}>
              <span>{name}</span>
              {!p.readOnly && (
                <button
                  className="import-chip-del"
                  aria-label={`${name} の import を外す`}
                  onClick={() => p.onRemove(name)}
                >
                  ×
                </button>
              )}
            </span>
          );
        })}
        {!p.readOnly && (
          <div className="import-add-wrap" ref={wrapRef}>
            <button
              className="import-add"
              title="定義を読み込むファイルを追加"
              aria-label="import するファイルを追加"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
            >
              +
            </button>
            {open && (
              <div className="import-menu" role="menu">
                {p.candidates.length === 0 ? (
                  <div className="import-empty">読み込める他のファイルがありません</div>
                ) : (
                  p.candidates.map((name) => (
                    <button
                      key={name}
                      role="menuitem"
                      onClick={() => {
                        setOpen(false);
                        p.onAdd(name);
                      }}
                    >
                      {name}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>
      {p.errors.size > 0 && <span className="import-err-msg">{[...p.errors.values()][0]}</span>}
    </div>
  );
}
