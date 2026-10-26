import type { Row, RowResult } from '../engine/program';
import { MathInput } from './MathInput';

interface Props {
  rows: Row[];
  results: Map<string, RowResult>;
  focusId: string | null;
  onChange: (id: string, latex: string) => void;
  onInsertAfter: (id: string) => void;
  onDelete: (id: string) => void;
  onToggleHidden: (id: string) => void;
  onFocus: (id: string) => void;
  onAdd: () => void;
}

export function ExpressionList(props: Props) {
  return (
    <div className="expr-list">
      {props.rows.map((row, i) => (
        <div key={row.id} className={'expr-row' + (props.focusId === row.id ? ' focused' : '')}>
          <div className="expr-gutter">
            <span className="expr-index">{i + 1}</span>
            <button
              className={'expr-color' + (row.hidden ? ' hidden' : '')}
              style={{ '--c': row.color } as React.CSSProperties}
              title={row.hidden ? '表示する' : '非表示にする'}
              onClick={() => props.onToggleHidden(row.id)}
            />
          </div>
          <div className="expr-body">
            <MathInput
              value={row.latex}
              focused={props.focusId === row.id}
              onChange={(latex) => props.onChange(row.id, latex)}
              onEnter={() => props.onInsertAfter(row.id)}
              onDeleteEmpty={() => props.onDelete(row.id)}
              onFocus={() => props.onFocus(row.id)}
            />
            <ResultLine result={props.results.get(row.id)} />
          </div>
          <button className="expr-delete" title="削除" onClick={() => props.onDelete(row.id)}>
            ×
          </button>
        </div>
      ))}
      <button className="expr-add" onClick={props.onAdd}>
        ＋ 式を追加
      </button>
    </div>
  );
}

function ResultLine({ result }: { result?: RowResult }) {
  if (!result || result.status === 'empty' || result.status === 'plot') return null;
  switch (result.status) {
    case 'error':
      return <div className="expr-note error">{result.message}</div>;
    case 'unsupported':
      return <div className="expr-note warn">{result.message}</div>;
    case 'definition':
      return <div className="expr-note">{result.message}</div>;
    case 'value':
      return <div className="expr-note value">= {formatNumber(result.value)}</div>;
  }
}

function formatNumber(v: number): string {
  if (Number.isNaN(v)) return '未定義';
  if (!Number.isFinite(v)) return v > 0 ? '∞' : '-∞';
  return String(parseFloat(v.toPrecision(12)));
}
