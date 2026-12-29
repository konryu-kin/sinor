import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { folderOf, type Row, type RowInterpret, type RowResult, type RowSlider, type RowVisual, type Value } from '../engine/program';
import { resolveStyle, type RowStyle } from '../engine/style';
import { formatComplex } from '../engine/complex';
import { matchesLatex, matchesPlain, replaceLatex, replacePlain } from '../engine/latexSearch';
import { CompactMathField, MathInput } from './MathInput';
import { StylePopover } from './StylePopover';

export type RowKind = 'expr' | 'note' | 'folder';

export interface StyleColorEntry {
  dim: number;
  hex?: string;
  varies?: boolean;
}

interface Props {
  rows: Row[];
  results: Map<string, RowResult>;
  // 式リストの行 ID とその色の数式の成分数・評価済みプレビュー色（アイコン色同期用）
  styleColors?: Map<string, StyleColorEntry>;
  // 描画中に起きたエラー（深すぎる再帰など）
  warnings: Map<string, string>;
  focusId: string | null;
  copiedId?: string | null;
  words: string[];
  readOnly?: boolean;
  // 式リスト上部に重ねるヒントバー（右端に検索・エラー・開閉アイコンを並べる）
  subbar?: React.ReactNode;
  // 1行目の直前に置く要素（import バーなど。式と一緒にスクロールする）
  header?: React.ReactNode;
  // 式リストの末尾に置く要素（export バーなど）
  footer?: React.ReactNode;
  onChange: (id: string, latex: string) => void;
  // 検索・置換で複数行をまとめて書き換える（Undo 1回で戻せる）
  onReplaceAll?: (updates: Map<string, string>) => void;
  onInsertAfter: (id: string) => void;
  onDelete: (id: string) => void;
  onCopy?: (id: string) => void;
  onPaste?: () => void;
  onToggleHidden: (id: string) => void;
  onStyleChange: (id: string, color: string, style: RowStyle | undefined) => void;
  onSliderChange?: (id: string, slider: RowSlider) => void;
  onInterpretChange?: (id: string, interpret: RowInterpret) => void;
  onMoveRow?: (fromId: string, toId: string, position: 'before' | 'after') => void;
  onFocus: (id: string) => void;
  onAdd: (kind: RowKind) => void;
  // フォルダーを開く / 閉じる
  onToggleCollapsed: (id: string) => void;
  // すべてのフォルダーをまとめて開く / 閉じる
  onFoldAll?: (collapsed: boolean) => void;
  // 行をすぐ上のフォルダーに入れる / フォルダーから出す
  onToggleInFolder: (id: string) => void;
}

export function ExpressionList(props: Props) {
  // スタイルのメニューを開いている行
  const [styling, setStyling] = useState<string | null>(null);
  const copiedId = props.copiedId ?? null;
  // ドラッグ並び替え中の行とドロップ先
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; pos: 'before' | 'after' } | null>(null);
  // ↑ / ↓ で行を移ったときのカーソル位置（対象行の id と向き・通し番号）
  const [nav, setNav] = useState<{ id: string; edge: 'top' | 'bottom'; tick: number } | null>(null);
  // 検索・置換バー・エラー行ジャンプ
  const [searchOpen, setSearchOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [replaceVal, setReplaceVal] = useState('');
  const [searchFocusTick, setSearchFocusTick] = useState(0);
  const [replaceFocusTick, setReplaceFocusTick] = useState(0);
  const [matchIdx, setMatchIdx] = useState(0);
  const [errIdx, setErrIdx] = useState(0);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const folders = folderOf(props.rows);
  // フォルダーごとの中身の数
  const counts = new Map<string, number>();
  for (const f of folders) if (f) counts.set(f.id, (counts.get(f.id) ?? 0) + 1);
  const hasFolders = props.rows.some((r) => r.kind === 'folder');
  const allCollapsed = hasFolders && props.rows.filter((r) => r.kind === 'folder').every((r) => r.collapsed);
  const isLoadingMsg = (msg?: string) => !!msg && msg.includes('を読み込み中…');
  // エラーまたは警告のある行（メディア読み込み中は除く）
  const errorIds = props.rows
    .filter((r) => {
      const w = props.warnings.get(r.id);
      return props.results.get(r.id)?.status === 'error' || (!!w && !isLoadingMsg(w));
    })
    .map((r) => r.id);
  // 検索一致行（定義行を優先）
  const trimmedQuery = query.trim();
  const matchIds = (() => {
    if (!trimmedQuery) return [] as string[];
    const defs: string[] = [];
    const others: string[] = [];
    for (const r of props.rows) {
      const res = props.results.get(r.id);
      const isPlain = r.kind === 'note' || r.kind === 'folder';
      const hit = isPlain
        ? matchesPlain(r.latex, trimmedQuery)
        : matchesLatex(r.latex, trimmedQuery) || (res?.status === 'definition' && matchesPlain(res.message, trimmedQuery));
      if (!hit) continue;
      if (res?.status === 'definition') defs.push(r.id);
      else others.push(r.id);
    }
    return [...defs, ...others];
  })();
  const activeMatchId = searchOpen && matchIds.length > 0 ? matchIds[matchIdx % matchIds.length] : null;
  const replaceRow = (row: Row) =>
    row.kind === 'note' || row.kind === 'folder'
      ? replacePlain(row.latex, trimmedQuery, replaceVal)
      : replaceLatex(row.latex, trimmedQuery, replaceVal);
  const handleReplaceOne = () => {
    if (props.readOnly || !trimmedQuery || !activeMatchId) return;
    const row = props.rows.find((r) => r.id === activeMatchId);
    if (!row) return;
    const next = replaceRow(row);
    if (next !== row.latex) props.onChange(row.id, next);
    if (matchIds.length > 1) {
      const nextIdx = (matchIdx + 1) % matchIds.length;
      setMatchIdx(nextIdx);
      jumpToRow(matchIds[nextIdx], false);
    }
  };
  const handleReplaceAll = () => {
    if (props.readOnly || !trimmedQuery || matchIds.length === 0) return;
    const updates = new Map<string, string>();
    for (const id of matchIds) {
      const row = props.rows.find((r) => r.id === id);
      if (!row) continue;
      const next = replaceRow(row);
      if (next !== row.latex) updates.set(row.id, next);
    }
    if (updates.size === 0) return;
    if (props.onReplaceAll) {
      props.onReplaceAll(updates);
    } else {
      for (const [id, latex] of updates) props.onChange(id, latex);
    }
  };
  const jumpToRow = (id: string, focus = true) => {
    const idx = props.rows.findIndex((r) => r.id === id);
    if (idx < 0) return;
    const owner = folders[idx];
    if (owner?.collapsed) props.onToggleCollapsed(owner.id);
    if (focus) props.onFocus(id);
    requestAnimationFrame(() => {
      rowRefs.current.get(id)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        setSearchFocusTick((n) => n + 1);
      } else if ((e.ctrlKey || e.metaKey) && key === 'h') {
        e.preventDefault();
        setSearchOpen(true);
        setReplaceOpen(true);
        setReplaceFocusTick((n) => n + 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // 画面に見えている行の並び（閉じたフォルダーの中身は除く）
  const visible = props.rows.filter((_, i) => !folders[i]?.collapsed);
  const moveRow = (id: string, delta: -1 | 1) => {
    const idx = visible.findIndex((r) => r.id === id);
    const target = visible[idx + delta];
    if (!target) return;
    setNav((n) => ({ id: target.id, edge: delta < 0 ? 'bottom' : 'top', tick: (n?.tick ?? 0) + 1 }));
    props.onFocus(target.id);
  };
  const focusRow = (id: string) => {
    setNav((n) => (n?.id === id ? n : null));
    props.onFocus(id);
  };

  return (
    <>
      {props.subbar && (
        <div className="subbar">
          <div className="subbar-text">{props.subbar}</div>
          <div className="subbar-tools">
            <button
              type="button"
              className={'subbar-icon-btn' + (searchOpen ? ' active' : '')}
              title="式・定義を検索 (Ctrl+F)"
              aria-label="式・定義を検索"
              onClick={() => {
                setSearchOpen((v) => !v);
                if (!searchOpen) setSearchFocusTick((n) => n + 1);
              }}
            >
              <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                <circle cx="6.2" cy="6.2" r="4.1" fill="none" stroke="currentColor" strokeWidth="1.4" />
                <path d="M9.4 9.4 L12.4 12.4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
            {errorIds.length > 0 && (
              <button
                type="button"
                className="subbar-icon-btn err"
                title={`次のエラー行へ移動 (${errorIds.length} 件)`}
                aria-label={`次のエラー行へ移動 (${errorIds.length} 件)`}
                onClick={() => {
                  const idx = errIdx % errorIds.length;
                  jumpToRow(errorIds[idx]);
                  setErrIdx((idx + 1) % errorIds.length);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                  <circle cx="7" cy="7" r="5.3" fill="none" stroke="currentColor" strokeWidth="1.35" />
                  <path d="M7 4.2 V7.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                  <circle cx="7" cy="9.9" r="0.8" fill="currentColor" />
                </svg>
              </button>
            )}
            {hasFolders && props.onFoldAll && (
              <button
                type="button"
                className="subbar-icon-btn"
                title={allCollapsed ? 'すべてのフォルダーを開く' : 'すべてのフォルダーを閉じる'}
                aria-label={allCollapsed ? 'すべてのフォルダーを開く' : 'すべてのフォルダーを閉じる'}
                onClick={() => props.onFoldAll!(!allCollapsed)}
              >
                <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                  {allCollapsed ? (
                    <path
                      d="M4 5.3 L7 2.5 L10 5.3 M4 8.7 L7 11.5 L10 8.7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ) : (
                    <path
                      d="M4 2.8 L7 5.6 L10 2.8 M4 11.2 L7 8.4 L10 11.2"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                </svg>
              </button>
            )}
          </div>
        </div>
      )}
      <div className="expr-list">
        {searchOpen && (
          <div className="expr-search-box">
            <div className="expr-search">
              {!props.readOnly && (
                <button
                  type="button"
                  className="expr-search-toggle"
                  title={replaceOpen ? '置換を隠す' : '置換を開く (Ctrl+H)'}
                  aria-label={replaceOpen ? '置換を隠す' : '置換を開く'}
                  aria-expanded={replaceOpen}
                  onClick={() => {
                    setReplaceOpen((v) => !v);
                    if (!replaceOpen) setReplaceFocusTick((n) => n + 1);
                  }}
                >
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 12 12"
                    aria-hidden="true"
                    style={{ transform: replaceOpen ? undefined : 'rotate(-90deg)' }}
                  >
                    <path d="M2.5 4 L6 7.5 L9.5 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              )}
              <CompactMathField
                value={query}
                placeholder="検索（数式入力）"
                ariaLabel="数式を検索"
                words={props.words}
                focusTick={searchFocusTick}
                onChange={(v) => {
                  setQuery(v);
                  setMatchIdx(0);
                }}
                onEnter={(shiftKey) => {
                  if (matchIds.length === 0) return;
                  const delta = shiftKey ? -1 : 1;
                  const next = (matchIdx + delta + matchIds.length) % matchIds.length;
                  setMatchIdx(next);
                  jumpToRow(matchIds[next]);
                }}
                onEscape={() => setSearchOpen(false)}
              />
              <span className="expr-search-count">
                {matchIds.length > 0 ? `${(matchIdx % matchIds.length) + 1}/${matchIds.length}` : '0'}
              </span>
              <button
                type="button"
                disabled={matchIds.length === 0}
                title="前の一致 (Shift+Enter)"
                onClick={() => {
                  const next = (matchIdx - 1 + matchIds.length) % matchIds.length;
                  setMatchIdx(next);
                  jumpToRow(matchIds[next]);
                }}
              >
                ↑
              </button>
              <button
                type="button"
                disabled={matchIds.length === 0}
                title="次の一致 (Enter)"
                onClick={() => {
                  const next = (matchIdx + 1) % matchIds.length;
                  setMatchIdx(next);
                  jumpToRow(matchIds[next]);
                }}
              >
                ↓
              </button>
              <button
                type="button"
                title="検索を閉じる (Esc)"
                onClick={() => setSearchOpen(false)}
              >
                ×
              </button>
            </div>
            {replaceOpen && !props.readOnly && (
              <div className="expr-search expr-replace">
                <CompactMathField
                  value={replaceVal}
                  placeholder="置換後（数式入力）"
                  ariaLabel="置換後の数式"
                  words={props.words}
                  focusTick={replaceFocusTick}
                  onChange={setReplaceVal}
                  onEnter={() => handleReplaceOne()}
                  onEscape={() => setSearchOpen(false)}
                />
                <button
                  type="button"
                  className="expr-replace-btn"
                  disabled={matchIds.length === 0 || !trimmedQuery}
                  title="現在の一致行を置換"
                  onClick={handleReplaceOne}
                >
                  置換
                </button>
                <button
                  type="button"
                  className="expr-replace-btn"
                  disabled={matchIds.length === 0 || !trimmedQuery}
                  title="一致するすべての行を一括置換"
                  onClick={handleReplaceAll}
                >
                  すべて置換
                </button>
              </div>
            )}
          </div>
        )}
        {props.header}
      {props.rows.map((row, i) => {
        const folder = folders[i];
        // 閉じたフォルダーの中身は出さない（行番号は飛ぶ）
        if (folder?.collapsed) return null;
        // すぐ上の行がフォルダーかその中身なら、この行をフォルダーに入れられる
        const prev = props.rows[i - 1];
        const canEnter = !folder && row.kind !== 'folder' && !!prev && (prev.kind === 'folder' || !!folders[i - 1]);
        const focused = props.focusId === row.id;
        const result = props.results.get(row.id);
        const warning = props.warnings.get(row.id);
        const visual: RowVisual | undefined =
          result && (result.status === 'plot' || result.status === 'definition') ? result.visual : undefined;
        const canStyle = !props.readOnly && !row.kind && ((!!visual && visual !== 'tone') || !!row.style || !!warning);
        const isDragging = dragId === row.id;
        const dropClass = dropAt?.id === row.id ? (dropAt.pos === 'before' ? 'drop-before' : 'drop-after') : '';
        const cls = [
          'expr-row',
          focused && 'focused',
          activeMatchId === row.id && 'search-hit',
          copiedId === row.id && 'copied-flash',
          folder && 'in-folder',
          row.kind && `${row.kind}-row`,
          isDragging && 'dragging',
          dropClass,
        ]
          .filter(Boolean)
          .join(' ');
        const label = `${i + 1} 行目`;
        const canDrag = !props.readOnly && !!props.onMoveRow;
        return (
          <div
            key={row.id}
            ref={(el) => {
              if (el) rowRefs.current.set(row.id, el);
              else rowRefs.current.delete(row.id);
            }}
            className={cls}
            onDragOver={(e) => {
              if (!dragId || dragId === row.id) return;
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
              setDropAt((prev) => (prev?.id === row.id && prev.pos === pos ? prev : { id: row.id, pos }));
            }}
            onDrop={(e) => {
              if (!dragId || dragId === row.id || !dropAt) return;
              e.preventDefault();
              props.onMoveRow?.(dragId, row.id, dropAt.pos);
              setDragId(null);
              setDropAt(null);
            }}
          >
            <div
              className={'expr-handle' + (canDrag ? ' draggable' : '')}
              draggable={canDrag}
              title={canDrag ? 'ドラッグで行の順番を入れ替え' : undefined}
              onDragStart={(e) => {
                if (!canDrag) return;
                setDragId(row.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', row.id);
                // 行全体をドラッグプレビューにする
                const rowEl = e.currentTarget.closest('.expr-row');
                if (rowEl) {
                  const rect = rowEl.getBoundingClientRect();
                  e.dataTransfer.setDragImage(rowEl, e.clientX - rect.left, e.clientY - rect.top);
                }
              }}
              onDragEnd={() => {
                setDragId(null);
                setDropAt(null);
              }}
            >
              <div className="expr-gutter">
                <div className="expr-gutter-top">
                  {canDrag && (
                    <svg className="expr-grip" width="8" height="12" viewBox="0 0 8 12" aria-hidden="true">
                      <circle cx="2" cy="2" r="1.1" fill="currentColor" />
                      <circle cx="6" cy="2" r="1.1" fill="currentColor" />
                      <circle cx="2" cy="6" r="1.1" fill="currentColor" />
                      <circle cx="6" cy="6" r="1.1" fill="currentColor" />
                      <circle cx="2" cy="10" r="1.1" fill="currentColor" />
                      <circle cx="6" cy="10" r="1.1" fill="currentColor" />
                    </svg>
                  )}
                  <span className="expr-index">{i + 1}</span>
                </div>
                {!props.readOnly && (folder || canEnter) && (
                  <button
                    className="expr-style"
                    title={folder ? 'フォルダーから出す' : 'すぐ上のフォルダーに入れる'}
                    aria-label={folder ? `${label}をフォルダーから出す` : `${label}をフォルダーに入れる`}
                    onClick={() => props.onToggleInFolder(row.id)}
                  >
                    {folder ? '⇤' : '⇥'}
                  </button>
                )}
              </div>
              {row.kind === 'folder' ? (
                <>
                  <button
                    className={'folder-eye' + (row.hidden ? ' hidden' : '')}
                    title={row.hidden ? '中の式を表示する' : '中の式をまとめて非表示にする'}
                    aria-label={row.hidden ? `${label}のフォルダーの中を表示する` : `${label}のフォルダーの中を非表示にする`}
                    disabled={props.readOnly}
                    onClick={() => props.onToggleHidden(row.id)}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M1.5 4 V12.5 H14.5 V5.5 H7.5 L6 4 Z" fill={row.hidden ? 'none' : 'currentColor'} stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                    </svg>
                  </button>
                  <button
                    className="folder-toggle"
                    title={row.collapsed ? '開く' : '閉じる'}
                    aria-label={row.collapsed ? `${label}のフォルダーを開く` : `${label}のフォルダーを閉じる`}
                    aria-expanded={!row.collapsed}
                    onClick={() => props.onToggleCollapsed(row.id)}
                  >
                    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" style={{ transform: row.collapsed ? 'rotate(-90deg)' : undefined }}>
                      <path d="M2.5 4 L6 7.5 L9.5 4" fill="none" stroke="currentColor" strokeWidth="1.6" />
                    </svg>
                  </button>
                </>
              ) : row.kind !== 'note' ? (
                <RowBadge
                  row={row}
                  label={label}
                  result={result}
                  warning={warning}
                  visual={visual}
                  displayColor={props.styleColors?.get(row.id)?.hex}
                  colorVaries={props.styleColors?.get(row.id)?.varies}
                  folderHidden={!!folder?.hidden}
                  readOnly={props.readOnly}
                  onToggleHidden={() => props.onToggleHidden(row.id)}
                  onOpenStyle={canStyle ? () => setStyling(styling === row.id ? null : row.id) : undefined}
                />
              ) : null}
            </div>
            {styling === row.id && (
              <StylePopover
                color={row.color}
                style={row.style}
                visual={visual}
                words={props.words}
                colorDim={props.styleColors?.get(row.id)?.dim}
                displayColor={props.styleColors?.get(row.id)?.hex}
                colorVaries={props.styleColors?.get(row.id)?.varies}
                styleError={warning}
                onChange={(color, style) => props.onStyleChange(row.id, color, style)}
                onClose={() => setStyling(null)}
              />
            )}

            {row.kind === 'folder' ? (
              <div className="expr-body">
                <PlainInput
                  className="folder-title"
                  value={row.latex}
                  placeholder="フォルダー"
                  label={`${label}のフォルダーの名前`}
                  focused={focused}
                  focusEdge={focused && nav?.id === row.id ? nav.edge : undefined}
                  focusTick={focused && nav?.id === row.id ? nav.tick : undefined}
                  readOnly={props.readOnly}
                  onChange={(v) => props.onChange(row.id, v)}
                  onEnter={() => props.onInsertAfter(row.id)}
                  onDeleteEmpty={() => props.onDelete(row.id)}
                  onMovePrevRow={() => moveRow(row.id, -1)}
                  onMoveNextRow={() => moveRow(row.id, 1)}
                  onFocus={() => focusRow(row.id)}
                />
                <div className="expr-note">{counts.get(row.id) ?? 0} 行{row.hidden ? '・非表示' : ''}</div>
              </div>
            ) : row.kind === 'note' ? (
              <div className="expr-body">
                <PlainInput
                  className="note-text"
                  multiline
                  value={row.latex}
                  placeholder="コメント"
                  label={`${label}のコメント`}
                  focused={focused}
                  focusEdge={focused && nav?.id === row.id ? nav.edge : undefined}
                  focusTick={focused && nav?.id === row.id ? nav.tick : undefined}
                  readOnly={props.readOnly}
                  onChange={(v) => props.onChange(row.id, v)}
                  onEnter={() => props.onInsertAfter(row.id)}
                  onDeleteEmpty={() => props.onDelete(row.id)}
                  onMovePrevRow={() => moveRow(row.id, -1)}
                  onMoveNextRow={() => moveRow(row.id, 1)}
                  onFocus={() => focusRow(row.id)}
                />
              </div>
            ) : (
              <div className="expr-body">
                <MathInput
                  value={row.latex}
                  focused={focused}
                  focusEdge={focused && nav?.id === row.id ? nav.edge : undefined}
                  focusTick={focused && nav?.id === row.id ? nav.tick : undefined}
                  readOnly={props.readOnly}
                  words={props.words}
                  onChange={(latex) => props.onChange(row.id, latex)}
                  onEnter={() => props.onInsertAfter(row.id)}
                  onDeleteEmpty={() => props.onDelete(row.id)}
                  onMovePrevRow={() => moveRow(row.id, -1)}
                  onMoveNextRow={() => moveRow(row.id, 1)}
                  onFocus={() => focusRow(row.id)}
                />
                {(result?.status === 'value' || result?.status === 'definition') && (() => {
                  const assign = parseSimpleAssign(row.latex);
                  if (!assign) return null;
                  return (
                    <ConstSlider
                      value={assign.value}
                      slider={row.slider}
                      readOnly={props.readOnly}
                      onValueChange={(v) => props.onChange(row.id, `${assign.lhs}=${formatSliderVal(v)}`)}
                      onSliderChange={(s) => props.onSliderChange?.(row.id, s)}
                    />
                  );
                })()}
                <ResultLine
                  label={label}
                  result={props.results.get(row.id)}
                  warning={props.warnings.get(row.id)}
                  readOnly={props.readOnly}
                  onInterpretChange={props.onInterpretChange ? (v) => props.onInterpretChange!(row.id, v) : undefined}
                />
              </div>
            )}
            {!props.readOnly && (
              <div className="expr-actions">
                {props.onCopy && (
                  <button
                    className={'expr-copy' + (copiedId === row.id ? ' copied' : '')}
                    title={row.kind === 'folder' ? 'フォルダーと中身をコピー（Ctrl+V で貼り付け）' : 'スタイルごとコピー（Ctrl+V で貼り付け）'}
                    aria-label={row.kind === 'folder' ? `${label}のフォルダーをコピー` : `${label}をコピー`}
                    onClick={() => props.onCopy?.(row.id)}
                  >
                    {copiedId === row.id ? (
                      <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                        <path d="M2.5 7.5 L5.5 10.5 L11.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    ) : (
                      <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                        <rect x="4.5" y="4.5" width="7" height="7" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.3" />
                        <path d="M9.5 4.5 V3 A1.2 1.2 0 0 0 8.3 1.8 H3 A1.2 1.2 0 0 0 1.8 3 V8.3 A1.2 1.2 0 0 0 3 9.5 H4.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
                      </svg>
                    )}
                  </button>
                )}
                <button
                  className="expr-delete"
                  title={row.kind === 'folder' ? 'フォルダーと中身を削除' : '削除'}
                  aria-label={`${label}を削除`}
                  onClick={() => props.onDelete(row.id)}
                >
                  ×
                </button>
              </div>
            )}
          </div>
        );
      })}
      {!props.readOnly && (
        <div className="expr-adds">
          <button className="expr-add" onClick={() => props.onAdd('expr')}>
            ＋ 式
          </button>
          <button className="expr-add" onClick={() => props.onAdd('note')} title="計算しないメモの行">
            ＋ コメント
          </button>
          <button className="expr-add" onClick={() => props.onAdd('folder')} title="式をまとめて開閉・表示の切り替えができる">
            ＋ フォルダー
          </button>
          {props.onPaste && (
            <button className="expr-add" onClick={props.onPaste} title="コピーした式やフォルダーを貼り付け（Ctrl+V）">
              貼り付け
            </button>
          )}
        </div>
      )}
      </div>
      {props.footer}
    </>
  );
}

// コメントとフォルダーの名前の入力欄。式の欄と同じく、Enter で次の行、空の欄で Backspace で行を消す。
// コメントは Shift+Enter で改行でき、中身に合わせて高さが変わる
function PlainInput(p: {
  className: string;
  value: string;
  placeholder: string;
  label: string;
  focused: boolean;
  focusEdge?: 'top' | 'bottom';
  focusTick?: number;
  readOnly?: boolean;
  multiline?: boolean;
  onChange: (v: string) => void;
  onEnter: () => void;
  onDeleteEmpty: () => void;
  onMovePrevRow?: () => void;
  onMoveNextRow?: () => void;
  onFocus: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  const lastTick = useRef(0);
  useEffect(() => {
    const el = ref.current;
    if (!p.focused || !el) return;
    if (document.activeElement !== el) el.focus();
    if (p.focusTick && p.focusTick !== lastTick.current) {
      lastTick.current = p.focusTick;
      if (p.focusEdge === 'top') el.setSelectionRange(0, 0);
      else if (p.focusEdge === 'bottom') el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [p.focused, p.focusEdge, p.focusTick]);
  // コメントは中身の行数に合わせて高さを変える
  useEffect(() => {
    const el = ref.current;
    if (!p.multiline || !el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [p.value, p.multiline]);
  const common = {
    ref,
    className: p.className,
    value: p.value,
    placeholder: p.placeholder,
    'aria-label': p.label,
    readOnly: p.readOnly,
    onFocus: p.onFocus,
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => p.onChange(e.target.value),
    onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement & HTMLInputElement>) => {
      if (e.key === 'Enter' && !(p.multiline && e.shiftKey) && !e.nativeEvent.isComposing) {
        e.preventDefault();
        p.onEnter();
      } else if (e.key === 'Backspace' && p.value === '') {
        e.preventDefault();
        p.onDeleteEmpty();
      } else if (e.key === 'ArrowUp' && !e.shiftKey && !e.nativeEvent.isComposing) {
        const el = e.currentTarget;
        const pos = el.selectionStart ?? 0;
        if (pos === (el.selectionEnd ?? 0) && (!p.multiline || !p.value.slice(0, pos).includes('\n'))) {
          e.preventDefault();
          p.onMovePrevRow?.();
        }
      } else if (e.key === 'ArrowDown' && !e.shiftKey && !e.nativeEvent.isComposing) {
        const el = e.currentTarget;
        const pos = el.selectionStart ?? 0;
        if (pos === (el.selectionEnd ?? 0) && (!p.multiline || !p.value.slice(pos).includes('\n'))) {
          e.preventDefault();
          p.onMoveNextRow?.();
        }
      }
    },
  };
  return p.multiline ? <textarea rows={1} {...common} /> : <input type="text" {...common} />;
}

function ResultLine({
  label,
  result,
  warning,
  readOnly,
  onInterpretChange,
}: {
  label: string;
  result?: RowResult;
  warning?: string;
  readOnly?: boolean;
  onInterpretChange?: (interpret: RowInterpret) => void;
}) {
  if (warning) return <div className={'expr-note ' + (warning.includes('を読み込み中…') ? 'warn' : 'error')}>{warning}</div>;
  if (!result || result.status === 'empty') return null;
  switch (result.status) {
    case 'error':
      return (
        <div className="expr-note error expr-note-row">
          <span>{result.message}</span>
          {!readOnly && result.quickFix && onInterpretChange && (
            <button
              type="button"
              className="expr-quickfix"
              onClick={() => onInterpretChange(result.quickFix!.interpret)}
            >
              → {result.quickFix.label}
            </button>
          )}
        </div>
      );
    case 'unsupported':
      return <div className="expr-note warn">{result.message}</div>;
    case 'definition':
      return <div className="expr-note">{result.message}</div>;
    case 'plot': {
      const canSwitch = !readOnly && !!onInterpretChange && !!result.interpret && (result.options?.length ?? 0) > 1;
      if (!canSwitch) return <div className="expr-note">{result.message}</div>;
      const selected = result.options!.find((o) => o.id === result.interpret);
      const suffix = selected && result.message.startsWith(selected.label) ? result.message.slice(selected.label.length) : '';
      return (
        <div className="expr-note expr-note-row">
          <select
            className="expr-interpret"
            aria-label={`${label}の解釈`}
            value={result.interpret}
            onChange={(e) => onInterpretChange!(e.target.value as RowInterpret)}
          >
            {result.options!.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          {suffix && <span>{suffix}</span>}
        </div>
      );
    }
    case 'value': {
      const total = result.totalCount ?? result.values.length;
      const shown = result.values.slice(0, 20).map(formatValue).join(', ');
      const canSwitch = !readOnly && !!onInterpretChange && !!result.interpret && (result.options?.length ?? 0) > 1;
      return (
        <div className="expr-note value expr-note-row">
          <span>
            = {shown}
            {total > 20 && ` …（全 ${total.toLocaleString()} 個）`}
          </span>
          {canSwitch && (
            <select
              className="expr-interpret"
              aria-label={`${label}の解釈`}
              value={result.interpret}
              onChange={(e) => onInterpretChange!(e.target.value as RowInterpret)}
            >
              {result.options!.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
        </div>
      );
    }
  }
}

// 点は (1, 2)、複素数は 3 + 4i の形で表示する
function formatValue(v: Value): string {
  if (Array.isArray(v)) return `(${v.map(formatNumber).join(', ')})`;
  if (typeof v === 'object') return formatComplex(v.re, v.im, formatNumber);
  return formatNumber(v);
}

function formatNumber(v: number): string {
  if (Number.isNaN(v)) return '未定義';
  if (!Number.isFinite(v)) return v > 0 ? '∞' : '-∞';
  return String(parseFloat(v.toPrecision(12)));
}

// 明るい色（白・淡い黄など）は白地で見えにくいため相対輝度で判定する
function isLightColor(hex: string): boolean {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255) > 0.65;
}

// 行の解釈・描画種別に合わせて角丸バッジ（Soft Tinted）を描き分ける
function RowBadge(p: {
  row: Row;
  label: string;
  result?: RowResult;
  warning?: string;
  visual?: RowVisual;
  displayColor?: string;
  colorVaries?: boolean;
  folderHidden?: boolean;
  readOnly?: boolean;
  onToggleHidden: () => void;
  onOpenStyle?: () => void;
}) {
  const { row, label, result, warning, visual, displayColor, colorVaries, folderHidden, readOnly, onToggleHidden, onOpenStyle } = p;
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const clearPress = () => {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
  };
  useEffect(() => clearPress, []);

  const isLoadingWarn = !!warning && warning.includes('を読み込み中…') && result?.status !== 'error';
  const isError = (!!warning && !isLoadingWarn) || result?.status === 'error';
  const hidden = !!row.hidden || !!folderHidden;
  const style = resolveStyle(row.style);

  if (isError || isLoadingWarn) {
    const errMsg = warning ?? (result?.status === 'error' ? result.message : '');
    const cls = isLoadingWarn ? 'warn' : 'error';
    const glyph = isLoadingWarn ? '…' : '!';
    if (onOpenStyle) {
      return (
        <button
          type="button"
          className={`expr-badge ${cls} interactive`}
          style={{ '--c': `var(--${cls})` } as React.CSSProperties}
          title={errMsg ? `${errMsg}（クリック・右クリックでスタイル）` : 'スタイルを開く'}
          aria-label={errMsg ? `${isLoadingWarn ? '読み込み中' : 'エラー'}: ${errMsg}（スタイルを開く）` : 'スタイルを開く'}
          disabled={readOnly}
          onClick={() => {
            if (longPressed.current) {
              longPressed.current = false;
              return;
            }
            onOpenStyle();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            clearPress();
            onOpenStyle();
          }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            longPressed.current = false;
            clearPress();
            pressTimer.current = window.setTimeout(() => {
              pressTimer.current = null;
              longPressed.current = true;
              onOpenStyle();
            }, 400);
          }}
          onPointerUp={clearPress}
          onPointerLeave={clearPress}
          onPointerCancel={clearPress}
        >
          {glyph}
        </button>
      );
    }
    return (
      <span className={`expr-badge ${cls}`} title={errMsg} aria-label={isLoadingWarn ? '読み込み中' : 'エラー'}>
        {glyph}
      </span>
    );
  }
  if (!visual) {
    return (
      <span className="expr-badge none" aria-hidden="true">
        <span className="badge-dash" />
      </span>
    );
  }

  let inner: React.ReactNode = null;
  let extraClass = '';
  switch (visual) {
    case 'color-multi':
      extraClass = 'multi';
      inner = <span className="badge-orb" />;
      break;
    case 'color-alpha':
      extraClass = 'alpha';
      inner = <span className="badge-alpha-fill" />;
      break;
    case 'color-gray':
      extraClass = 'gray';
      break;
    case 'ineq':
      extraClass = 'ineq';
      inner = <span className="badge-ineq-disc" />;
      break;
    case 'line':
      inner = (
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          {style.dash === 'solid' && (
            <path d="M 2.5 13.5 C 5.5 4.5, 8 4.5, 10 10 S 14.5 15.5, 17.5 6.5" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
          )}
          {style.dash === 'dashed' && (
            <path
              d="M 2.5 14.5 L 17.5 5.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray="4.5 3.6"
            />
          )}
          {style.dash === 'dotted' && (
            <path
              d="M 3 14 L 17 6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.7"
              strokeLinecap="round"
              strokeDasharray="0.1 4.6"
            />
          )}
        </svg>
      );
      break;
    case 'point':
      inner = (
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          {style.pointShape === 'circle' && <circle cx="10" cy="10" r="4.5" fill="currentColor" />}
          {style.pointShape === 'ring' && <circle cx="10" cy="10" r="4.5" fill="none" stroke="currentColor" strokeWidth="2.2" />}
          {style.pointShape === 'square' && <rect x="5.5" y="5.5" width="9" height="9" rx="1.5" fill="currentColor" />}
          {style.pointShape === 'cross' && (
            <path d="M 5.8 5.8 L 14.2 14.2 M 14.2 5.8 L 5.8 14.2" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          )}
        </svg>
      );
      break;
    case 'tone':
      inner = (
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <rect x="4" y="8" width="2.4" height="4" rx="1.2" fill="currentColor" />
          <rect x="8.8" y="4" width="2.4" height="12" rx="1.2" fill="currentColor" />
          <rect x="13.6" y="6.5" width="2.4" height="7" rx="1.2" fill="currentColor" />
          {hidden && <path d="M 3.5 16.5 L 16.5 3.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
        </svg>
      );
      break;
    case 'curve3d':
      // 空間曲線（2D と統一した滑らかな曲線）
      inner = (
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <path
            d="M 2.5 13.5 C 5.5 4.5, 8 4.5, 10 10 S 14.5 15.5, 17.5 6.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      );
      break;
    case 'point3d':
      // 3D の点（2D と統一したシンプルな丸点）
      inner = (
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="4.5" fill="currentColor" />
        </svg>
      );
      break;
    case 'surface':
      // 曲面（斜め俯瞰の波打つ曲面シート＋格子線）
      inner = (
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <path
            d="M 6.8 5.2 C 10.5 7.2, 13.5 3.6, 17.2 6.4 C 15.6 9.4, 14.4 13.2, 12.8 16.0 C 9.0 13.6, 5.8 16.4, 2.4 13.8 C 4.4 11.4, 5.2 8.0, 6.8 5.2 Z"
            fill="currentColor"
            opacity="0.34"
          />
          <path
            d="M 6.8 5.2 C 10.5 7.2, 13.5 3.6, 17.2 6.4 C 15.6 9.4, 14.4 13.2, 12.8 16.0 C 9.0 13.6, 5.8 16.4, 2.4 13.8 C 4.4 11.4, 5.2 8.0, 6.8 5.2 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path
            d="M 4.6 9.5 C 8.2 11.8, 11.5 8.4, 15.0 11.2 M 11.8 5.6 C 10.2 8.8, 9.2 12.0, 7.5 14.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.05"
            opacity="0.85"
          />
        </svg>
      );
      break;
    case 'solid':
      // 立体（塗りつぶした立方体）
      inner = (
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M 10 2.8 L 16.5 6.4 L 10 10 L 3.5 6.4 Z" fill="currentColor" opacity="0.55" />
          <path d="M 3.5 6.4 L 10 10 L 10 17.2 L 3.5 13.6 Z" fill="currentColor" opacity="0.85" />
          <path d="M 16.5 6.4 L 10 10 L 10 17.2 L 16.5 13.6 Z" fill="currentColor" />
        </svg>
      );
      break;
  }

  const usesCustomColor = visual !== 'color-multi' && visual !== 'color-alpha' && visual !== 'color-gray';
  const showVaries = usesCustomColor && !!colorVaries;
  const badgeColor = usesCustomColor && displayColor ? displayColor : row.color;
  const isLight = usesCustomColor && !showVaries && isLightColor(badgeColor);

  const baseTitle =
    folderHidden && !row.hidden
      ? 'フォルダーが非表示です（クリックでこの行も非表示にする）'
      : row.hidden
        ? '表示する'
        : '非表示にする';
  const title = onOpenStyle ? `${baseTitle}（右クリック・長押しでスタイル）` : baseTitle;

  return (
    <button
      className={['expr-badge', 'interactive', extraClass, showVaries && 'color-varies', isLight && 'light-color', hidden && 'hidden'].filter(Boolean).join(' ')}
      style={{ '--c': badgeColor } as React.CSSProperties}
      title={title}
      aria-label={row.hidden ? `${label}を表示する` : `${label}を非表示にする`}
      disabled={readOnly}
      onContextMenu={
        onOpenStyle
          ? (e) => {
              e.preventDefault();
              clearPress();
              onOpenStyle();
            }
          : undefined
      }
      onPointerDown={
        onOpenStyle
          ? (e) => {
              if (e.button !== 0) return;
              longPressed.current = false;
              clearPress();
              pressTimer.current = window.setTimeout(() => {
                pressTimer.current = null;
                longPressed.current = true;
                onOpenStyle();
              }, 400);
            }
          : undefined
      }
      onPointerUp={clearPress}
      onPointerLeave={clearPress}
      onPointerCancel={clearPress}
      onClick={() => {
        if (longPressed.current) {
          longPressed.current = false;
          return;
        }
        p.onToggleHidden();
      }}
    >
      {inner}
    </button>
  );
}

// 単純な定数代入（a = 1.5、\omega = 2.5、r_{1} = -2 等）を検出する
function parseSimpleAssign(latex: string): { lhs: string; value: number } | null {
  if (latex.includes('\n')) return null;
  const eq = latex.indexOf('=');
  if (eq <= 0 || latex.indexOf('=', eq + 1) !== -1) return null;
  const lhs = latex.slice(0, eq).replace(/\\[,;: ]/g, '').trim();
  const rhs = latex.slice(eq + 1).replace(/\\[,;: ]/g, '').trim();
  if (!lhs || /[+\-*/()]/.test(lhs) || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(rhs)) return null;
  const value = Number(rhs);
  return Number.isFinite(value) ? { lhs, value } : null;
}

function formatSliderVal(v: number): string {
  if (Math.abs(v) < 1e-12) return '0';
  return String(parseFloat(v.toPrecision(7)));
}

// 定数定義の行に表示するインタラクティブ・スライダー（最小・最大・刻みを編集可能）
function ConstSlider(p: {
  value: number;
  slider?: RowSlider;
  readOnly?: boolean;
  onValueChange: (v: number) => void;
  onSliderChange: (s: RowSlider) => void;
}) {
  // ドラッグ中に min / max が連動して値が飛ぶのを防ぐため、既定範囲は初期値で固定し、
  // 数式の手入力で範囲外になったときだけ広げる
  const [autoBounds, setAutoBounds] = useState(() => ({
    min: Math.min(-10, Math.floor(p.value * 2)),
    max: Math.max(10, Math.ceil(p.value * 2)),
  }));
  useEffect(() => {
    if (p.slider) return;
    if (p.value < autoBounds.min || p.value > autoBounds.max) {
      setAutoBounds((b) => ({
        min: p.value < b.min ? Math.floor(p.value * 2) : b.min,
        max: p.value > b.max ? Math.ceil(p.value * 2) : b.max,
      }));
    }
  }, [p.value, p.slider, autoBounds.min, autoBounds.max]);
  const min = p.slider ? p.slider.min : autoBounds.min;
  const max = p.slider ? p.slider.max : autoBounds.max;
  const step = p.slider?.step;
  const clamped = Math.min(Math.max(p.value, min), max);

  return (
    <div className="const-slider">
      <BoundInput
        value={min}
        disabled={p.readOnly}
        title="スライダーの下限"
        ariaLabel="スライダーの下限"
        onCommit={(v) => {
          if (v !== null && v < max) p.onSliderChange({ min: v, max, ...(step !== undefined ? { step } : {}) });
        }}
      />
      <input
        type="range"
        className="sp-range const-range"
        min={min}
        max={max}
        step={step ?? 'any'}
        disabled={p.readOnly}
        value={clamped}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) p.onValueChange(step ? Math.round(v / step) * step : Math.round(v * 1000) / 1000);
        }}
      />
      <BoundInput
        value={max}
        disabled={p.readOnly}
        title="スライダーの上限"
        ariaLabel="スライダーの上限"
        onCommit={(v) => {
          if (v !== null && v > min) p.onSliderChange({ min, max: v, ...(step !== undefined ? { step } : {}) });
        }}
      />
      <BoundInput
        value={step ?? null}
        placeholder="刻み"
        disabled={p.readOnly}
        title="刻み幅（空なら連続）"
        ariaLabel="スライダーの刻み幅"
        className="const-step"
        onCommit={(v) => {
          if (v === null) p.onSliderChange({ min, max });
          else if (v > 0) p.onSliderChange({ min, max, step: v });
        }}
      />
    </div>
  );
}

function BoundInput(p: {
  value: number | null;
  placeholder?: string;
  disabled?: boolean;
  title: string;
  ariaLabel: string;
  className?: string;
  onCommit: (v: number | null) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) {
      if (draft.trim() === '') {
        p.onCommit(null);
      } else {
        const v = Number(draft);
        if (Number.isFinite(v)) p.onCommit(v);
      }
    }
    setDraft(null);
  };
  return (
    <input
      type="text"
      inputMode="decimal"
      className={'const-bound' + (p.className ? ' ' + p.className : '')}
      value={draft ?? (p.value === null ? '' : String(p.value))}
      placeholder={p.placeholder}
      disabled={p.disabled}
      title={p.title}
      aria-label={p.ariaLabel}
      onFocus={(e) => {
        setDraft(p.value === null ? '' : String(p.value));
        e.target.select();
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commit();
          (e.target as HTMLInputElement).blur();
        } else if (e.key === 'Escape') {
          setDraft(null);
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}
