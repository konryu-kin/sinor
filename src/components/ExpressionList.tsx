import { useEffect, useRef, useState } from 'react';
import { folderOf, type Row, type RowInterpret, type RowResult, type RowVisual, type Value } from '../engine/program';
import { resolveStyle, type RowStyle } from '../engine/style';
import { formatComplex } from '../engine/complex';
import { MathInput } from './MathInput';
import { StylePopover } from './StylePopover';

export type RowKind = 'expr' | 'note' | 'folder';

interface Props {
  rows: Row[];
  results: Map<string, RowResult>;
  // 描画中に起きたエラー（深すぎる再帰など）
  warnings: Map<string, string>;
  focusId: string | null;
  copiedId?: string | null;
  words: string[];
  readOnly?: boolean;
  // 1行目の直前に置く要素（import バーなど。式と一緒にスクロールする）
  header?: React.ReactNode;
  onChange: (id: string, latex: string) => void;
  onInsertAfter: (id: string) => void;
  onDelete: (id: string) => void;
  onCopy?: (id: string) => void;
  onPaste?: () => void;
  onToggleHidden: (id: string) => void;
  onStyleChange: (id: string, color: string, style: RowStyle | undefined) => void;
  onInterpretChange?: (id: string, interpret: RowInterpret) => void;
  onMoveRow?: (fromId: string, toId: string, position: 'before' | 'after') => void;
  onFocus: (id: string) => void;
  onAdd: (kind: RowKind) => void;
  // フォルダーを開く / 閉じる
  onToggleCollapsed: (id: string) => void;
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
  const folders = folderOf(props.rows);
  // フォルダーごとの中身の数
  const counts = new Map<string, number>();
  for (const f of folders) if (f) counts.set(f.id, (counts.get(f.id) ?? 0) + 1);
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
    <div className="expr-list">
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
        const canStyle = !props.readOnly && !row.kind && !!visual && visual !== 'tone';
        const isDragging = dragId === row.id;
        const dropClass = dropAt?.id === row.id ? (dropAt.pos === 'before' ? 'drop-before' : 'drop-after') : '';
        const cls = [
          'expr-row',
          focused && 'focused',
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
  if (warning) return <div className="expr-note error">{warning}</div>;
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
  folderHidden?: boolean;
  readOnly?: boolean;
  onToggleHidden: () => void;
  onOpenStyle?: () => void;
}) {
  const { row, label, result, warning, visual, folderHidden, readOnly, onOpenStyle } = p;
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const clearPress = () => {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
  };
  useEffect(() => clearPress, []);

  const isError = !!warning || result?.status === 'error';
  const hidden = !!row.hidden || !!folderHidden;
  const style = resolveStyle(row.style);

  if (isError) {
    return (
      <span className="expr-badge error" title={warning ?? (result?.status === 'error' ? result.message : '')} aria-label="エラー">
        !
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
  }

  const isLight =
    visual !== 'color-multi' && visual !== 'color-alpha' && visual !== 'color-gray' && isLightColor(row.color);

  const baseTitle =
    folderHidden && !row.hidden
      ? 'フォルダーが非表示です（クリックでこの行も非表示にする）'
      : row.hidden
        ? '表示する'
        : '非表示にする';
  const title = onOpenStyle ? `${baseTitle}（右クリック・長押しでスタイル）` : baseTitle;

  return (
    <button
      className={['expr-badge', 'interactive', extraClass, isLight && 'light-color', hidden && 'hidden'].filter(Boolean).join(' ')}
      style={{ '--c': row.color } as React.CSSProperties}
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
