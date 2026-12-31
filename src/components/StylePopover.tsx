// 行のスタイルを変えるメニュー（色・線・塗り・点）

import { useEffect, useRef, useState } from 'react';
import type { RowVisual } from '../engine/program';
import { DEFAULT_STYLE, resolveStyle, type BlendMode, type LineDash, type Material3D, type PointShape, type RowStyle } from '../engine/style';
import { CompactMathField } from './MathInput';

interface Props {
  color: string;
  style: RowStyle | undefined;
  visual?: RowVisual;
  words?: string[];
  priorityWords?: string[];
  colorDim?: number;
  displayColor?: string;
  colorVaries?: boolean;
  styleError?: string;
  onChange: (color: string, style: RowStyle | undefined) => void;
  onClose: () => void;
}

const SWATCHES = [
  '#e65050', // 赤
  '#e8833a', // 橙
  '#ffb224', // 黄
  '#2e9e7c', // 緑
  '#399ee6', // 青
  '#a37acc', // 紫
  '#e93d82', // マゼンタ
  '#000000', // 黒
  '#ffffff', // 白
];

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

const MATERIALS: { value: Material3D; label: string }[] = [
  { value: 'standard', label: '標準' },
  { value: 'matte', label: 'マット' },
  { value: 'metallic', label: '金属' },
  { value: 'emissive', label: '発光' },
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

function round2(v: number): string {
  return String(Math.round(Math.min(1, Math.max(0, v)) * 100) / 100);
}

function hexToRgbExpr(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return '\\left(0.5,0.5,0.5\\right)';
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  return `\\left(${round2(r)},${round2(g)},${round2(b)}\\right)`;
}

function hsvToNormalizedExpr(h: number, s: number, v: number): string {
  const hh = ((h % 360) + 360) % 360;
  return `\\left(${round2(hh / 360)},${round2(s)},${round2(v)}\\right)`;
}

export function StylePopover(props: Props) {
  const { color, style, visual, words = [], priorityWords, colorDim, displayColor, colorVaries, styleError, onClose } = props;
  const ref = useRef<HTMLDivElement>(null);
  const s = resolveStyle(style);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const toggleSection = (key: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const isOpen = (key: string) => !closed.has(key);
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

  // 外側のクリックか Escape で閉じる（仮想キーボード内の操作では閉じない）
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('.ML__keyboard')) return;
      if (ref.current && !ref.current.contains(target as Node)) onClose();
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

  const applyPresetColor = (nextHex: string, nextHsv?: [number, number, number]) => {
    const curSt = latest.current.style;
    const space = colorDim === 1 ? 'rgb' : (curSt?.colorSpace ?? 'rgb');
    const expr =
      space === 'hsv'
        ? (() => {
            const [hh, ss, vv] = nextHsv ?? hexToHsv(nextHex);
            return hsvToNormalizedExpr(hh, ss, vv);
          })()
        : hexToRgbExpr(nextHex);
    onChange(nextHex, { ...curSt, colorExpr: expr, colorSpace: space });
  };

  const updateHsv = (next: [number, number, number]) => {
    setHsv(next);
    const nextHex = hsvToHex(next[0], next[1], next[2]);
    setHex(nextHex);
    applyPresetColor(nextHex, next);
  };

  // 行の描画種別に応じて、実際に効くセクションだけを表示する
  const is3d = visual === 'curve3d' || visual === 'point3d' || visual === 'surface' || visual === 'solid';
  const showColor = !visual || visual === 'line' || visual === 'ineq' || visual === 'point' || visual === 'color-alpha' || is3d;
  const showLine = !visual || visual === 'line' || visual === 'ineq' || visual === 'curve3d';
  const showFill = !visual || visual === 'ineq';
  const showPoint = !visual || visual === 'point' || visual === 'point3d';
  const showStandaloneOpacity =
    visual === 'surface' ||
    visual === 'solid' ||
    visual === 'color-alpha' ||
    visual === 'color-gray' ||
    visual === 'color-multi';
  const opacityLabel = visual === 'surface' ? '面' : visual === 'solid' ? '立体' : '不透明度';
  const colorHasAlpha = colorDim === 4;
  const opacityDisabledNote = colorHasAlpha ? '色の項目で指定されています' : undefined;
  const errorField: 'color' | 'width' | 'pointSize' | 'opacity' | 'fillOpacity' | null =
    !styleError
      ? null
      : styleError.startsWith('色')
        ? 'color'
        : styleError.startsWith('太さ')
          ? 'width'
          : styleError.startsWith('点の大きさ')
            ? 'pointSize'
            : styleError.startsWith('不透明度')
              ? 'opacity'
              : styleError.startsWith('塗りの濃さ')
                ? 'fillOpacity'
                : null;
  const errClass = styleError?.includes('を読み込み中…') ? 'sp-expr-err sp-expr-loading' : 'sp-expr-err';
  const errorShownInline =
    (errorField === 'color' && showColor && isOpen('color')) ||
    (errorField === 'width' && showLine && isOpen('line')) ||
    (errorField === 'fillOpacity' && showFill && isOpen('fill')) ||
    (errorField === 'pointSize' && showPoint && isOpen('point')) ||
    (errorField === 'opacity' &&
      ((showLine && isOpen('line')) ||
        (showPoint && !showLine && isOpen('point')) ||
        (showStandaloneOpacity && isOpen('opacity'))));
  const sectionKeys = [
    ...(showColor ? ['color'] : []),
    ...(showLine ? ['line'] : []),
    ...(showFill ? ['fill'] : []),
    ...(showPoint ? ['point'] : []),
    ...(showStandaloneOpacity ? ['opacity'] : []),
    'blend',
  ];
  const allClosed = sectionKeys.length > 0 && sectionKeys.every((k) => closed.has(k));
  const toggleAll = () => setClosed(allClosed ? new Set() : new Set(sectionKeys));

  // 下方の行で開いたときに下端ではみ出すなら上方向へ開く
  const [openUp, setOpenUp] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const parent = el.offsetParent as HTMLElement | null;
    const scroller = el.closest('.expr-scroll, .sheet-expr-scroll, .expr-list') as HTMLElement | null;
    if (!parent || !scroller) return;
    const pRect = parent.getBoundingClientRect();
    const sRect = scroller.getBoundingClientRect();
    const spaceBelow = sRect.bottom - pRect.top - 42;
    const spaceAbove = pRect.top - sRect.top;
    setOpenUp(spaceBelow < 340 && spaceAbove > spaceBelow);
  }, []);

  const commitHex = (raw: string) => {
    const t = raw.trim();
    const m = /^#?([0-9a-f]{6})$/i.exec(t);
    if (m) applyPresetColor(`#${m[1].toLowerCase()}`);
    else setHex(latest.current.color);
  };

  return (
    <div
      className={'style-popover' + (openUp ? ' open-up' : '')}
      ref={ref}
      role="dialog"
      aria-label="スタイル"
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {sectionKeys.length > 1 && (
        <div className="sp-top-bar">
          <button
            type="button"
            className="sp-toggle-all"
            onClick={toggleAll}
          >
            {allClosed ? 'すべて開く' : 'すべて閉じる'}
          </button>
        </div>
      )}
      {showColor && (
        <div className="sp-section">
          <div className="sp-head sp-head-toggle" onClick={() => toggleSection('color')} role="button" tabIndex={0} aria-expanded={isOpen('color')} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggleSection('color'))}>
            <span className="sp-sec-icon" style={{ '--c': displayColor ?? color } as React.CSSProperties} aria-hidden="true">
              <span className={'sp-color-dot' + (colorVaries ? ' varies' : '')} />
            </span>
            <span className="sp-label">色</span>
            <SectionChevron open={isOpen('color')} />
          </div>
          {isOpen('color') && (
          <div className="sp-section-body">
          <div className="sp-expr-group">
            <div className="sp-expr-row">
              <CompactMathField
                value={s.colorExpr}
                placeholder={hexToRgbExpr(color).replace(/\\left|\\right/g, '')}
                ariaLabel="色の数式"
                words={words}
                priorityWords={priorityWords}
                onChange={(v) => set({ colorExpr: v || undefined })}
              />
              {s.colorExpr && (
                <button
                  type="button"
                  className="sp-expr-clear"
                  title="数式を消して固定色に戻す"
                  onClick={() => set({ colorExpr: undefined })}
                >
                  ×
                </button>
              )}
            </div>
            {errorField === 'color' && styleError && <div className={errClass}>{styleError}</div>}
          </div>
          <div className="sp-interpret-row">
            {colorDim === 1 ? (
              <span className="expr-note">色: グレースケール</span>
            ) : (
              <select
                className="expr-interpret"
                aria-label="色の解釈"
                value={s.colorSpace}
                onChange={(e) => set({ colorSpace: e.target.value as 'rgb' | 'hsv' })}
              >
                <option value="rgb">{colorDim === 4 ? '色: (R, G, B, A)' : '色: (R, G, B)'}</option>
                <option value="hsv">{colorDim === 4 ? '色: (H, S, V, A)' : '色: (H, S, V)'}</option>
              </select>
            )}
          </div>
          <div className="sp-sub-box">
            <div className="sp-swatches">
              {SWATCHES.map((c) => (
                <button
                  key={c}
                  className={'sp-swatch' + (c.toLowerCase() === color.toLowerCase() ? ' active' : '')}
                  style={{ background: c }}
                  title={c}
                  onClick={() => applyPresetColor(c)}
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
                      if (m) applyPresetColor(`#${m[1].toLowerCase()}`);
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
          </div>
          )}
        </div>
      )}

      {showLine && (
        <div className="sp-section">
          <div className="sp-head sp-head-toggle" onClick={() => toggleSection('line')} role="button" tabIndex={0} aria-expanded={isOpen('line')} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggleSection('line'))}>
            <button
              className={'sp-vis-btn' + (s.lineHidden ? ' hidden' : '')}
              style={{ '--c': color } as React.CSSProperties}
              title={s.lineHidden ? '線を表示する' : '線を非表示にする'}
              aria-label={s.lineHidden ? '線を表示する' : '線を非表示にする'}
              onClick={(e) => {
                e.stopPropagation();
                set({ lineHidden: !s.lineHidden });
              }}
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
            <span className="sp-label">{is3d ? '空間曲線' : '線'}</span>
            <SectionChevron open={isOpen('line')} />
          </div>
          {isOpen('line') && (
          <div className={'sp-controls' + (s.lineHidden ? ' is-off' : '')}>
            <div className="sp-row">
              {DASHES.map((d) => (
                <button
                  key={d.value}
                  type="button"
                  className={'sp-toggle' + (s.dash === d.value ? ' active' : '')}
                  aria-pressed={s.dash === d.value}
                  onClick={() => set({ dash: d.value })}
                >
                  {d.label}
                </button>
              ))}
            </div>
            <Slider
              label="太さ"
              min={0.5}
              max={12}
              inputMin={0}
              inputMax={200}
              step={0.5}
              value={s.width}
              unit="px"
              expr={s.widthExpr}
              exprPlaceholder={String(s.width)}
              words={words}
              priorityWords={priorityWords}
              error={errorField === 'width' ? styleError : undefined}
              onExprChange={(v) => set({ widthExpr: v || undefined })}
              onChange={(v) => set({ width: v, widthExpr: String(v) })}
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
              expr={s.opacityExpr}
              exprPlaceholder={String(Math.round(s.opacity * 100) / 100)}
              words={words}
              priorityWords={priorityWords}
              disabledNote={opacityDisabledNote}
              error={errorField === 'opacity' ? styleError : undefined}
              onExprChange={(v) => set({ opacityExpr: v || undefined })}
              onChange={(v) => set({ opacity: v / 100, opacityExpr: String(Math.round(v) / 100) })}
            />
          </div>
          )}
        </div>
      )}

      {showFill && (
        <div className="sp-section">
          <div className="sp-head sp-head-toggle" onClick={() => toggleSection('fill')} role="button" tabIndex={0} aria-expanded={isOpen('fill')} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggleSection('fill'))}>
            <button
              className={'sp-vis-btn' + (s.fillHidden ? ' hidden' : '')}
              style={{ '--c': color } as React.CSSProperties}
              title={s.fillHidden ? '塗りを表示する' : '塗りを非表示にする'}
              aria-label={s.fillHidden ? '塗りを表示する' : '塗りを非表示にする'}
              onClick={(e) => {
                e.stopPropagation();
                set({ fillHidden: !s.fillHidden });
              }}
            >
              <span className="sp-fill-disc" />
            </button>
            <span className="sp-label">塗り（不等式の領域）</span>
            <SectionChevron open={isOpen('fill')} />
          </div>
          {isOpen('fill') && (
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
              expr={s.fillOpacityExpr}
              exprPlaceholder={String(Math.round(s.fillOpacity * 100) / 100)}
              words={words}
              priorityWords={priorityWords}
              error={errorField === 'fillOpacity' ? styleError : undefined}
              onExprChange={(v) => set({ fillOpacityExpr: v || undefined })}
              onChange={(v) => set({ fillOpacity: v / 100, fillOpacityExpr: String(Math.round(v) / 100) })}
            />
          </div>
          )}
        </div>
      )}

      {showPoint && (
        <div className="sp-section">
          <div className="sp-head sp-head-toggle" onClick={() => toggleSection('point')} role="button" tabIndex={0} aria-expanded={isOpen('point')} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggleSection('point'))}>
            <span className="sp-sec-icon" style={{ '--c': color } as React.CSSProperties} aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 20 20">
                <circle cx="10" cy="10" r="4.5" fill="currentColor" />
              </svg>
            </span>
            <span className="sp-label">点</span>
            <SectionChevron open={isOpen('point')} />
          </div>
          {isOpen('point') && (
          <div className="sp-section-body">
          <div className="sp-row">
            {SHAPES.map((p) => (
              <button
                key={p.value}
                type="button"
                className={'sp-toggle' + (s.pointShape === p.value ? ' active' : '')}
                aria-pressed={s.pointShape === p.value}
                title={p.value}
                onClick={() => set({ pointShape: p.value })}
              >
                {p.label}
              </button>
            ))}
          </div>
          <Slider
            label="大きさ"
            min={1}
            max={20}
            inputMin={0}
            inputMax={200}
            step={0.5}
            value={s.pointSize}
            unit="px"
            expr={s.pointSizeExpr}
            exprPlaceholder={String(s.pointSize)}
            words={words}
            priorityWords={priorityWords}
            error={errorField === 'pointSize' ? styleError : undefined}
            onExprChange={(v) => set({ pointSizeExpr: v || undefined })}
            onChange={(v) => set({ pointSize: v, pointSizeExpr: String(v) })}
          />
          {!showLine && (
            <Slider
              label="不透明度"
              min={0}
              max={100}
              inputMin={0}
              inputMax={100}
              step={5}
              value={Math.round(s.opacity * 100)}
              unit="%"
              expr={s.opacityExpr}
              exprPlaceholder={String(Math.round(s.opacity * 100) / 100)}
              words={words}
              priorityWords={priorityWords}
              disabledNote={opacityDisabledNote}
              error={errorField === 'opacity' ? styleError : undefined}
              onExprChange={(v) => set({ opacityExpr: v || undefined })}
              onChange={(v) => set({ opacity: v / 100, opacityExpr: String(Math.round(v) / 100) })}
            />
          )}
          </div>
          )}
        </div>
      )}

      {showStandaloneOpacity && (
        <div className="sp-section">
          <div className="sp-head sp-head-toggle" onClick={() => toggleSection('opacity')} role="button" tabIndex={0} aria-expanded={isOpen('opacity')} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggleSection('opacity'))}>
            <span className="sp-sec-icon" style={{ '--c': color } as React.CSSProperties} aria-hidden="true">
              {visual === 'surface' ? (
                <svg width="16" height="16" viewBox="0 0 20 20">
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
              ) : visual === 'solid' ? (
                <svg width="16" height="16" viewBox="0 0 20 20">
                  <path d="M 10 2.8 L 16.5 6.4 L 10 10 L 3.5 6.4 Z" fill="currentColor" opacity="0.55" />
                  <path d="M 3.5 6.4 L 10 10 L 10 17.2 L 3.5 13.6 Z" fill="currentColor" opacity="0.85" />
                  <path d="M 16.5 6.4 L 10 10 L 10 17.2 L 16.5 13.6 Z" fill="currentColor" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 20 20">
                  <circle cx="10" cy="10" r="5" fill="currentColor" opacity="0.45" />
                  <circle cx="10" cy="10" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
                </svg>
              )}
            </span>
            <span className="sp-label">{opacityLabel}</span>
            <SectionChevron open={isOpen('opacity')} />
          </div>
          {isOpen('opacity') && (
          <div className="sp-section-body">
          {(visual === 'surface' || visual === 'solid') && (
            <div className="sp-row">
              {MATERIALS.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  className={'sp-toggle' + (s.material === m.value ? ' active' : '')}
                  aria-pressed={s.material === m.value}
                  onClick={() => set({ material: m.value })}
                >
                  {m.label}
                </button>
              ))}
            </div>
          )}
          <Slider
            label="不透明度"
            min={0}
            max={100}
            inputMin={0}
            inputMax={100}
            step={5}
            value={Math.round(s.opacity * 100)}
            unit="%"
            expr={s.opacityExpr}
            exprPlaceholder={String(Math.round(s.opacity * 100) / 100)}
            words={words}
            priorityWords={priorityWords}
            disabledNote={opacityDisabledNote}
            error={errorField === 'opacity' ? styleError : undefined}
            onExprChange={(v) => set({ opacityExpr: v || undefined })}
            onChange={(v) => set({ opacity: v / 100, opacityExpr: String(Math.round(v) / 100) })}
          />
          </div>
          )}
        </div>
      )}

      <div className="sp-section">
        <div className="sp-head sp-head-toggle" onClick={() => toggleSection('blend')} role="button" tabIndex={0} aria-expanded={isOpen('blend')} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggleSection('blend'))}>
          <span className="sp-label">合成モード</span>
          <SectionChevron open={isOpen('blend')} />
        </div>
        {isOpen('blend') && (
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
        )}
      </div>

      {styleError && !errorShownInline && <div className={errClass}>{styleError}</div>}

      <div className="sp-footer">
        <button onClick={() => onChange(latest.current.color, undefined)}>デフォルトに戻す</button>
        <button onClick={onClose}>閉じる</button>
      </div>
    </div>
  );
}

function SectionChevron({ open }: { open: boolean }) {
  return (
    <svg
      className="sp-chevron"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
      style={{ transform: open ? undefined : 'rotate(-90deg)' }}
    >
      <path d="M2.5 4.2 L6 7.7 L9.5 4.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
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
  expr?: string;
  exprPlaceholder?: string;
  words?: string[];
  priorityWords?: string[];
  disabledNote?: string;
  error?: string;
  onExprChange?: (v: string) => void;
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
  const hasExpr = !!(p.expr && p.expr.trim());

  const isDisabled = !!p.disabledNote;

  return (
    <div className={(p.onExprChange ? 'sp-slider-wrap has-expr' : 'sp-slider-wrap') + (isDisabled ? ' is-disabled' : '')}>
      {p.onExprChange && <span className="sp-expr-sublabel">{p.label}</span>}
      <div className={p.onExprChange ? 'sp-expr-col' : ''}>
        {p.onExprChange && (
          <div className={hasExpr && !isDisabled ? 'sp-expr-field has-clear' : 'sp-expr-field'}>
            {isDisabled ? (
              <div className="compact-math-wrap sp-disabled-input" aria-disabled="true">
                <span className="compact-math-ph">{p.disabledNote}</span>
              </div>
            ) : (
              <CompactMathField
                value={p.expr ?? ''}
                placeholder={p.exprPlaceholder ?? '数式'}
                ariaLabel={`${p.label}の数式`}
                words={p.words ?? []}
                priorityWords={p.priorityWords}
                onChange={p.onExprChange}
              />
            )}
            {hasExpr && !isDisabled && (
              <button
                type="button"
                className="sp-expr-clear"
                title="数式を消してスライダー値に戻す"
                onClick={() => p.onExprChange!('')}
              >
                ×
              </button>
            )}
          </div>
        )}
        {!isDisabled && p.error && (
          <div className={p.error.includes('を読み込み中…') ? 'sp-expr-err sp-expr-loading' : 'sp-expr-err'}>{p.error}</div>
        )}
        <div className={p.onExprChange ? 'sp-sub-box sp-sub-box-tight' : ''}>
          <div className="sp-slider">
            <span className="sp-slider-label">{p.onExprChange ? '' : p.label}</span>
            <input
              type="range"
              className="sp-range"
              min={p.min}
              max={p.max}
              step={p.step}
              disabled={isDisabled}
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
                disabled={isDisabled}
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
        </div>
      </div>
    </div>
  );
}
