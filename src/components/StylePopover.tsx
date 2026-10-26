// 行のスタイルを変えるメニュー（色・線・塗り・点）

import { useEffect, useRef } from 'react';
import { DEFAULT_STYLE, resolveStyle, type LineDash, type PointShape, type RowStyle } from '../engine/style';
import { PALETTE } from '../project';

interface Props {
  color: string;
  style: RowStyle | undefined;
  onChange: (color: string, style: RowStyle | undefined) => void;
  onClose: () => void;
}

const SWATCHES = [...PALETTE, '#000000', '#6b717c', '#e93d82', '#ffb224', '#12a594', '#ffffff'];

const DASHES: { value: LineDash; label: string }[] = [
  { value: 'solid', label: '実線' },
  { value: 'dashed', label: '破線' },
  { value: 'dotted', label: '点線' },
];

const SHAPES: { value: PointShape; label: string }[] = [
  { value: 'circle', label: '●' },
  { value: 'ring', label: '○' },
  { value: 'square', label: '■' },
  { value: 'cross', label: '✕' },
];

export function StylePopover(props: Props) {
  const { color, style, onClose } = props;
  const ref = useRef<HTMLDivElement>(null);
  const s = resolveStyle(style);
  // 続けて操作しても前の変更を消さないように、変更は「直前に送った値」に重ねる
  const latest = useRef({ color, style });
  latest.current = { color, style };
  const onChange = (c: string, st: RowStyle | undefined) => {
    latest.current = { color: c, style: st };
    props.onChange(c, st);
  };

  // 外側のクリックか Escape で閉じる
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  // 標準と同じ値は保存しない（保存データを小さく、標準を変えたときに追従できるように）
  const set = (patch: RowStyle) => {
    const next: RowStyle = { ...latest.current.style, ...patch };
    for (const k of Object.keys(next) as (keyof RowStyle)[]) {
      if (next[k] === DEFAULT_STYLE[k]) delete next[k];
    }
    onChange(latest.current.color, Object.keys(next).length ? next : undefined);
  };

  return (
    <div className="style-popover" ref={ref} role="dialog" aria-label="スタイル">
      <div className="sp-section">
        <div className="sp-label">色</div>
        <div className="sp-swatches">
          {SWATCHES.map((c) => (
            <button
              key={c}
              className={'sp-swatch' + (c.toLowerCase() === color.toLowerCase() ? ' active' : '')}
              style={{ background: c }}
              title={c}
              onClick={() => onChange(c, latest.current.style)}
            />
          ))}
          <label className="sp-custom" title="好きな色">
            <input type="color" value={color} onChange={(e) => onChange(e.target.value, latest.current.style)} />
          </label>
        </div>
      </div>

      <div className="sp-section">
        <div className="sp-label">線</div>
        <div className="sp-row">
          {DASHES.map((d) => (
            <button key={d.value} className={'sp-toggle' + (s.dash === d.value ? ' active' : '')} onClick={() => set({ dash: d.value })}>
              {d.label}
            </button>
          ))}
        </div>
        <Slider label="太さ" min={0.5} max={10} step={0.5} value={s.width} format={(v) => `${v}px`} onChange={(v) => set({ width: v })} />
        <Slider
          label="不透明度"
          min={0}
          max={1}
          step={0.05}
          value={s.opacity}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(v) => set({ opacity: v })}
        />
      </div>

      <div className="sp-section">
        <div className="sp-label">塗り（不等式の領域）</div>
        <Slider
          label="濃さ"
          min={0}
          max={1}
          step={0.05}
          value={s.fillOpacity}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(v) => set({ fillOpacity: v })}
        />
      </div>

      <div className="sp-section">
        <div className="sp-label">点</div>
        <div className="sp-row">
          {SHAPES.map((p) => (
            <button
              key={p.value}
              className={'sp-toggle' + (s.pointShape === p.value ? ' active' : '')}
              title={p.value}
              onClick={() => set({ pointShape: p.value })}
            >
              {p.label}
            </button>
          ))}
        </div>
        <Slider label="大きさ" min={1} max={15} step={0.5} value={s.pointSize} format={(v) => `${v}px`} onChange={(v) => set({ pointSize: v })} />
      </div>

      <div className="sp-footer">
        <button onClick={() => onChange(latest.current.color, undefined)}>標準に戻す</button>
        <button onClick={onClose}>閉じる</button>
      </div>
    </div>
  );
}

function Slider(p: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}) {
  return (
    <label className="sp-slider">
      <span>{p.label}</span>
      <input type="range" min={p.min} max={p.max} step={p.step} value={p.value} onChange={(e) => p.onChange(Number(e.target.value))} />
      <span className="sp-value">{p.format(p.value)}</span>
    </label>
  );
}
