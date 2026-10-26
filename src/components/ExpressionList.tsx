import { useState } from 'react';
import type { Row, RowResult, Value } from '../engine/program';
import type { RowStyle } from '../engine/style';
import { MathInput } from './MathInput';
import { StylePopover } from './StylePopover';

interface Props {
  rows: Row[];
  results: Map<string, RowResult>;
  // 描画中に起きたエラー（深すぎる再帰など）
  warnings: Map<string, string>;
  focusId: string | null;
  words: string[];
  readOnly?: boolean;
  onChange: (id: string, latex: string) => void;
  onInsertAfter: (id: string) => void;
  onDelete: (id: string) => void;
  onToggleHidden: (id: string) => void;
  onStyleChange: (id: string, color: string, style: RowStyle | undefined) => void;
  onFocus: (id: string) => void;
  onAdd: () => void;
}

export function ExpressionList(props: Props) {
  // スタイルのメニューを開いている行
  const [styling, setStyling] = useState<string | null>(null);
  return (
    <div className="expr-list">
      {props.rows.map((row, i) => (
        <div key={row.id} className={'expr-row' + (props.focusId === row.id ? ' focused' : '')}>
          <div className="expr-gutter">
            <span className="expr-index">{i + 1}</span>
            {!props.readOnly && (
              <button className="expr-style" title="スタイル（色・線・点）" onClick={() => setStyling(styling === row.id ? null : row.id)}>
                ◐
              </button>
            )}
            {styling === row.id && (
              <StylePopover
                color={row.color}
                style={row.style}
                onChange={(color, style) => props.onStyleChange(row.id, color, style)}
                onClose={() => setStyling(null)}
              />
            )}
          </div>
          <button
            className={'expr-color' + (row.hidden ? ' hidden' : '')}
            style={{ '--c': row.color } as React.CSSProperties}
            title={row.hidden ? '表示する' : '非表示にする'}
            aria-label={row.hidden ? `${i + 1} 行目を表示する` : `${i + 1} 行目を非表示にする`}
            disabled={props.readOnly}
            onClick={() => props.onToggleHidden(row.id)}
          />
          <div className="expr-body">
            <MathInput
              value={row.latex}
              focused={props.focusId === row.id}
              readOnly={props.readOnly}
              words={props.words}
              onChange={(latex) => props.onChange(row.id, latex)}
              onEnter={() => props.onInsertAfter(row.id)}
              onDeleteEmpty={() => props.onDelete(row.id)}
              onFocus={() => props.onFocus(row.id)}
            />
            <ResultLine result={props.results.get(row.id)} warning={props.warnings.get(row.id)} />
          </div>
          {!props.readOnly && (
            <button className="expr-delete" title="削除" onClick={() => props.onDelete(row.id)}>
              ×
            </button>
          )}
        </div>
      ))}
      {!props.readOnly && (
        <button className="expr-add" onClick={props.onAdd}>
          ＋ 式を追加
        </button>
      )}
    </div>
  );
}

function ResultLine({ result, warning }: { result?: RowResult; warning?: string }) {
  if (warning) return <div className="expr-note error">{warning}</div>;
  if (!result || result.status === 'empty') return null;
  switch (result.status) {
    case 'error':
      return <div className="expr-note error">{result.message}</div>;
    case 'unsupported':
      return <div className="expr-note warn">{result.message}</div>;
    case 'definition':
    case 'plot':
      return <div className="expr-note">{result.message}</div>;
    case 'value': {
      const shown = result.values.slice(0, 20).map(formatValue).join(', ');
      return (
        <div className="expr-note value">
          = {shown}
          {result.values.length > 20 && ` …（全 ${result.values.length} 個）`}
        </div>
      );
    }
  }
}

// 点は (1, 2) の形で表示する
function formatValue(v: Value): string {
  return Array.isArray(v) ? `(${v.map(formatNumber).join(', ')})` : formatNumber(v);
}

function formatNumber(v: number): string {
  if (Number.isNaN(v)) return '未定義';
  if (!Number.isFinite(v)) return v > 0 ? '∞' : '-∞';
  return String(parseFloat(v.toPrecision(12)));
}
