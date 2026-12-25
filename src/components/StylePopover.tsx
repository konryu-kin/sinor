// 行のスタイルを変えるメニュー（色・線・塗り・点）

import { useEffect, useRef, useState } from 'react';
import type { RowVisual } from '../engine/program';
import { DEFAULT_STYLE, resolveStyle, type LineDash, type PointShape, type RowStyle } from '../engine/style';
import { PALETTE } from '../project';

interface Props {
  color: string;
  style: RowStyle | undefined;
  visual?: RowVisual;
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
  const { color, style, visual, onClose } = props;
  const ref = useRef<HTMLDivElement>(null);
  const s = resolveStyle(style);
  const [hex, setHex] = useState(color);
  useEffect(() => setHex(color), [color]);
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

  // 行の描画種別に応じて、実際に効くセクションだけを表示する
  const showColor = !visual || visual === 'line' || visual === 'ineq' || visual === 'point' || visual === 'color-alpha';
  const showLine = !visual || visual === 'line' || visual === 'ineq';
  const showFill = !visual || visual === 'ineq';
  const showPoint = !visual || visual === 'point';
  const showStandaloneOpacity = visual === 'point' || visual === 'color-alpha' || visual === 'color-gray' || visual === 'color-multi';

  const commitHex = (raw: string) => {
    const t = raw.trim();
    const m = /^#?([0-9a-f]{6})$/i.exec(t);
    if (m) onChange(`#${m[1].toLowerCase()}`, latest.current.style);
    else setHex(latest.current.color);
  };

  return (
    <div className="style-popover" ref={ref} role="dialog" aria-label="スタイル">
      {showColor && (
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
          <label className="sp-hex-row">
            <span>HEX</span>
            <input
              type="text"
              className="sp-hex"
              value={hex}
              spellCheck={false}
              aria-label="色のHEXコード"
              onChange={(e) => {
                setHex(e.target.value);
                const m = /^#?([0-9a-f]{6})$/i.exec(e.target.value.trim());
                if (m) onChange(`#${m[1].toLowerCase()}`, latest.current.style);
              }}
              onBlur={() => commitHex(hex)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitHex(hex);
              }}
            />
          </label>
        </div>
      )}

      {showLine && (
        <div className="sp-section">
          <div className="sp-label">線</div>
          <div className="sp-row">
            {DASHES.map((d) => (
              <button key={d.value} className={'sp-toggle' + (s.dash === d.value ? ' active' : '')} onClick={() => set({ dash: d.value })}>
                {d.label}
              </button>
            ))}
          </div>
          <Slider label="太さ" min={0.5} max={12} step={0.5} value={s.width} unit="px" onChange={(v) => set({ width: v })} />
          <Slider
            label="不透明度"
            min={0}
            max={100}
            step={5}
            value={Math.round(s.opacity * 100)}
            unit="%"
            onChange={(v) => set({ opacity: v / 100 })}
          />
        </div>
      )}

      {showFill && (
        <div className="sp-section">
          <div className="sp-label">塗り（不等式の領域）</div>
          <Slider
            label="濃さ"
            min={0}
            max={100}
            step={5}
            value={Math.round(s.fillOpacity * 100)}
            unit="%"
            onChange={(v) => set({ fillOpacity: v / 100 })}
          />
        </div>
      )}

      {showPoint && (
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
          <Slider label="大きさ" min={1} max={20} step={0.5} value={s.pointSize} unit="px" onChange={(v) => set({ pointSize: v })} />
        </div>
      )}

      {showStandaloneOpacity && (
        <div className="sp-section">
          <div className="sp-label">不透明度</div>
          <Slider
            label="不透明度"
            min={0}
            max={100}
            step={5}
            value={Math.round(s.opacity * 100)}
            unit="%"
            onChange={(v) => set({ opacity: v / 100 })}
          />
        </div>
      )}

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
  unit: string;
  onChange: (v: number) => void;
}) {
  const [text, setText] = useState(String(p.value));
  useEffect(() => setText(String(p.value)), [p.value]);
  const commit = (raw: string) => {
    const n = Number(raw);
    if (Number.isFinite(n)) {
      const clamped = Math.min(p.max, Math.max(p.min, n));
      p.onChange(clamped);
      setText(String(clamped));
    } else {
      setText(String(p.value));
    }
  };
  return (
    <div className="sp-slider">
      <span>{p.label}</span>
      <input type="range" min={p.min} max={p.max} step={p.step} value={p.value} onChange={(e) => p.onChange(Number(e.target.value))} />
      <span className="sp-num-wrap">
        <input
          type="number"
          className="sp-num"
          min={p.min}
          max={p.max}
          step={p.step}
          value={text}
          aria-label={p.label}
          onChange={(e) => {
            setText(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value !== '' && Number.isFinite(n)) p.onChange(Math.min(p.max, Math.max(p.min, n)));
          }}
          onBlur={() => commit(text)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit(text);
          }}
        />
        <span className="sp-unit">{p.unit}</span>
      </span>
    </div>
  );
}
