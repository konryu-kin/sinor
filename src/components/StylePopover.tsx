// 行のスタイルを変えるメニュー（色・線・塗り・点）

import { useEffect, useRef, useState } from 'react';
import type { RowVisual } from '../engine/program';
import { DEFAULT_STYLE, resolveStyle, type BlendMode, type LineDash, type PointShape, type RowStyle } from '../engine/style';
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

const BLENDS: { value: BlendMode; label: string }[] = [
  { value: 'normal', label: '通常' },
  { value: 'add', label: '加算' },
  { value: 'multiply', label: '乗算' },
  { value: 'screen', label: 'スクリーン' },
  { value: 'difference', label: '差の絶対値' },
];

function hexToHsv(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [210, 0.7, 0.9];
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = (((g - b) / d) % 6) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return [h, s, max];
}

function hsvToHex(h: number, s: number, v: number): string {
  const hh = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (u: number) =>
    Math.round(Math.min(1, Math.max(0, u + m)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function StylePopover(props: Props) {
  const { color, style, visual, onClose } = props;
  const ref = useRef<HTMLDivElement>(null);
  const s = resolveStyle(style);
  const [hex, setHex] = useState(color);
  const [pickerOpen, setPickerOpen] = useState(false);
  // 白・黒の操作中も色相が飛ばないように HSV をローカル保持する
  const [hsv, setHsv] = useState<[number, number, number]>(() => hexToHsv(color));

  useEffect(() => {
    setHex(color);
    if (hsvToHex(hsv[0], hsv[1], hsv[2]).toLowerCase() !== color.toLowerCase()) {
      const next = hexToHsv(color);
      // 彩度 0 の色では直前の色相を保つ
      setHsv([next[1] === 0 ? hsv[0] : next[0], next[1], next[2]]);
    }
  }, [color]);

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

  const updateHsv = (next: [number, number, number]) => {
    setHsv(next);
    const nextHex = hsvToHex(next[0], next[1], next[2]);
    setHex(nextHex);
    onChange(nextHex, latest.current.style);
  };

  // 行の描画種別に応じて、実際に効くセクションだけを表示する
  const is3d = visual === 'curve3d' || visual === 'point3d' || visual === 'surface' || visual === 'solid';
  const showColor = !visual || visual === 'line' || visual === 'ineq' || visual === 'point' || visual === 'color-alpha' || is3d;
  const showLine = !visual || visual === 'line' || visual === 'ineq' || visual === 'curve3d';
  const showFill = !visual || visual === 'ineq';
  const showPoint = !visual || visual === 'point' || visual === 'point3d';
  const showStandaloneOpacity =
    visual === 'point' ||
    visual === 'point3d' ||
    visual === 'surface' ||
    visual === 'solid' ||
    visual === 'color-alpha' ||
    visual === 'color-gray' ||
    visual === 'color-multi';
  const opacityLabel = visual === 'surface' ? '面' : visual === 'solid' ? '立体' : '不透明度';

  const commitHex = (raw: string) => {
    const t = raw.trim();
    const m = /^#?([0-9a-f]{6})$/i.exec(t);
    if (m) onChange(`#${m[1].toLowerCase()}`, latest.current.style);
    else setHex(latest.current.color);
  };

  return (
    <div
      className="style-popover"
      ref={ref}
      role="dialog"
      aria-label="スタイル"
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {showColor && (
        <div className="sp-section">
          <div className="sp-head">
            <span className="sp-label">色</span>
          </div>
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
            <button
              className={'sp-picker-btn' + (pickerOpen ? ' active' : '')}
              title="カラーピッカーを開く"
              aria-label="カラーピッカーを開く"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((o) => !o)}
            >
              <span className="sp-picker-wheel" />
            </button>
          </div>
          {pickerOpen && (
            <div className="sp-picker-box">
              <ColorPicker2D hsv={hsv} onChange={updateHsv} />
              <div className="sp-hex-row">
                <span className="sp-preview" style={{ background: color }} aria-hidden="true" />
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
              </div>
            </div>
          )}
        </div>
      )}

      {showLine && (
        <div className="sp-section">
          <div className="sp-head">
            {!is3d && (
              <button
                className={'sp-vis-btn' + (s.lineHidden ? ' hidden' : '')}
                style={{ '--c': color } as React.CSSProperties}
                title={s.lineHidden ? '線を表示する' : '線を非表示にする'}
                aria-label={s.lineHidden ? '線を表示する' : '線を非表示にする'}
                onClick={() => set({ lineHidden: !s.lineHidden })}
              >
                <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
                  <path
                    d="M 2.5 13.5 C 5.5 4.5, 8 4.5, 10 10 S 14.5 15.5, 17.5 6.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            )}
            <span className="sp-label">{is3d ? '空間曲線' : '線'}</span>
          </div>
          <div className={'sp-controls' + (s.lineHidden && !is3d ? ' is-off' : '')}>
            {!is3d && (
              <div className="sp-row">
                {DASHES.map((d) => (
                  <button key={d.value} className={'sp-toggle' + (s.dash === d.value ? ' active' : '')} onClick={() => set({ dash: d.value })}>
                    {d.label}
                  </button>
                ))}
              </div>
            )}
            <Slider
              label="太さ"
              min={0.5}
              max={12}
              inputMin={0}
              inputMax={200}
              step={0.5}
              value={s.width}
              unit="px"
              onChange={(v) => set({ width: v })}
            />
            <Slider
              label="不透明度"
              min={0}
              max={100}
              inputMin={0}
              inputMax={100}
              step={5}
              value={Math.round(s.opacity * 100)}
              unit="%"
              onChange={(v) => set({ opacity: v / 100 })}
            />
          </div>
        </div>
      )}

      {showFill && (
        <div className="sp-section">
          <div className="sp-head">
            <button
              className={'sp-vis-btn' + (s.fillHidden ? ' hidden' : '')}
              style={{ '--c': color } as React.CSSProperties}
              title={s.fillHidden ? '塗りを表示する' : '塗りを非表示にする'}
              aria-label={s.fillHidden ? '塗りを表示する' : '塗りを非表示にする'}
              onClick={() => set({ fillHidden: !s.fillHidden })}
            >
              <span className="sp-fill-disc" />
            </button>
            <span className="sp-label">塗り（不等式の領域）</span>
          </div>
          <div className={'sp-controls' + (s.fillHidden ? ' is-off' : '')}>
            <Slider
              label="濃さ"
              min={0}
              max={100}
              inputMin={0}
              inputMax={100}
              step={5}
              value={Math.round(s.fillOpacity * 100)}
              unit="%"
              onChange={(v) => set({ fillOpacity: v / 100 })}
            />
          </div>
        </div>
      )}

      {showPoint && (
        <div className="sp-section">
          <div className="sp-head">
            <span className="sp-label">点</span>
          </div>
          {visual !== 'point3d' && (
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
          )}
          <Slider
            label="大きさ"
            min={1}
            max={20}
            inputMin={0}
            inputMax={200}
            step={0.5}
            value={s.pointSize}
            unit="px"
            onChange={(v) => set({ pointSize: v })}
          />
        </div>
      )}

      {showStandaloneOpacity && (
        <div className="sp-section">
          <div className="sp-head">
            <span className="sp-label">{opacityLabel}</span>
          </div>
          <Slider
            label="不透明度"
            min={0}
            max={100}
            inputMin={0}
            inputMax={100}
            step={5}
            value={Math.round(s.opacity * 100)}
            unit="%"
            onChange={(v) => set({ opacity: v / 100 })}
          />
        </div>
      )}

      {!is3d && (
        <div className="sp-section">
          <div className="sp-head">
            <span className="sp-label">合成モード</span>
          </div>
          <div className="sp-blend-grid">
            {BLENDS.map((b) => (
              <button
                key={b.value}
                type="button"
                className={'sp-toggle sp-blend-btn' + (s.blend === b.value ? ' active' : '')}
                aria-pressed={s.blend === b.value}
                onClick={() => set({ blend: b.value })}
              >
                {b.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="sp-footer">
        <button onClick={() => onChange(latest.current.color, undefined)}>デフォルトに戻す</button>
        <button onClick={onClose}>閉じる</button>
      </div>
    </div>
  );
}

// 彩度×明度の 2D パレット＋色相スライダー
function ColorPicker2D(p: { hsv: [number, number, number]; onChange: (hsv: [number, number, number]) => void }) {
  const [h, s, v] = p.hsv;
  const svRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);

  const pickSv = (clientX: number, clientY: number) => {
    const el = svRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const ns = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    const nv = Math.min(1, Math.max(0, 1 - (clientY - r.top) / r.height));
    p.onChange([h, ns, nv]);
  };

  const pickHue = (clientX: number) => {
    const el = hueRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const nh = Math.min(360, Math.max(0, ((clientX - r.left) / r.width) * 360));
    p.onChange([nh >= 360 ? 359.9 : nh, s, v]);
  };

  return (
    <div className="sp-picker">
      <div
        ref={svRef}
        className="sp-sv"
        style={{ backgroundColor: `hsl(${h}, 100%, 50%)` }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          pickSv(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => {
          if (e.buttons & 1) pickSv(e.clientX, e.clientY);
        }}
      >
        <span className="sp-sv-thumb" style={{ left: `${s * 100}%`, top: `${(1 - v) * 100}%` }} />
      </div>
      <div
        ref={hueRef}
        className="sp-hue"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          pickHue(e.clientX);
        }}
        onPointerMove={(e) => {
          if (e.buttons & 1) pickHue(e.clientX);
        }}
      >
        <span className="sp-hue-thumb" style={{ left: `${(h / 360) * 100}%` }} />
      </div>
    </div>
  );
}

function Slider(p: {
  label: string;
  min: number;
  max: number;
  inputMin?: number;
  inputMax?: number;
  step: number;
  value: number;
  unit: string;
  onChange: (v: number) => void;
}) {
  const inMin = p.inputMin ?? 0;
  const inMax = p.inputMax ?? Infinity;
  const [text, setText] = useState(String(p.value));
  useEffect(() => setText(String(p.value)), [p.value]);

  const clampInput = (n: number) => Math.min(inMax, Math.max(inMin, n));
  const commit = (raw: string) => {
    const n = Number(raw);
    if (raw.trim() !== '' && Number.isFinite(n)) {
      const next = clampInput(n);
      p.onChange(next);
      setText(String(next));
    } else {
      setText(String(p.value));
    }
  };

  const sliderVal = Math.min(p.max, Math.max(p.min, p.value));
  const pct = p.max > p.min ? ((sliderVal - p.min) / (p.max - p.min)) * 100 : 0;

  return (
    <div className="sp-slider">
      <span className="sp-slider-label">{p.label}</span>
      <input
        type="range"
        className="sp-range"
        min={p.min}
        max={p.max}
        step={p.step}
        value={sliderVal}
        style={{ '--pct': `${pct}%` } as React.CSSProperties}
        onChange={(e) => p.onChange(Number(e.target.value))}
      />
      <span className="sp-num-wrap">
        <input
          type="number"
          className="sp-num"
          min={inMin}
          max={Number.isFinite(inMax) ? inMax : undefined}
          step={p.step}
          value={text}
          aria-label={p.label}
          onChange={(e) => {
            setText(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value.trim() !== '' && Number.isFinite(n) && n >= inMin && n <= inMax) {
              p.onChange(n);
            }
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
