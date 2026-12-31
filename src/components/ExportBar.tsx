// 式リストの末尾に置く export バー。
// 数式で定義した変数を、カメラ位置・注視点・画角・表示範囲などの外部パラメータへ対応付ける。

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { parseExportVarName, type ExportBinding, type ExportTarget } from '../engine/program';
import { CompactMathField } from './MathInput';

interface TargetMeta {
  target: ExportTarget;
  label: string;
  sig: string;
  desc: string;
}

const TARGETS_3D: TargetMeta[] = [
  { target: 'camPos', label: 'カメラ位置', sig: '(x, y, z)', desc: '3D カメラの位置ベクトル' },
  { target: 'camTarget', label: '注視点', sig: '(x, y, z)', desc: '3D カメラが向く先の点' },
  { target: 'camFov', label: '画角', sig: 'rad', desc: '透視投影の縦画角（ラジアン、既定 ≈ 0.56）' },
  { target: 'viewRange', label: '表示範囲', sig: 'r > 0', desc: '箱・目盛りの半径 r（[-r, r]）' },
  { target: 'lightDir', label: '光源方向', sig: '(x, y, z)', desc: '3D 光源へ向かう方向ベクトル' },
  { target: 'bgColor', label: '背景色', sig: '(r, g, b[, a])', desc: '3D 空間の背景色（各成分 0〜1、4 成分目は不透明度）' },
];

const TARGETS_2D: TargetMeta[] = [
  { target: 'viewCenter', label: '中心', sig: '(x, y)', desc: '2D グラフの中心座標' },
  { target: 'viewScale', label: '拡大率', sig: 'px / 1', desc: '1 単位あたりのピクセル数（既定 50）' },
];

const META_BY_TARGET = new Map<ExportTarget, TargetMeta>(
  [...TARGETS_3D, ...TARGETS_2D].map((m) => [m.target, m]),
);

// チップ上に表示する読みやすい変数名
function displayVarName(raw: string): string {
  const parsed = parseExportVarName(raw);
  if (!parsed) return raw;
  return parsed.replace(/\{([^{}]+)\}/g, '$1');
}

interface Props {
  dim: '2d' | '3d';
  exports: ExportBinding[];
  candidates: string[];
  words: string[];
  errors: Map<ExportTarget, string>;
  readOnly?: boolean;
  onUpsert: (binding: ExportBinding) => void;
  onRemove: (target: ExportTarget) => void;
  onToggle: (target: ExportTarget) => void;
  onToggleAll?: (enabled: boolean) => void;
  focusRequest?: { target: ExportTarget; seq: number } | null;
}

export function ExportBar(p: Props) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ bottom: number; left: number } | null>(null);
  const targets = p.dim === '3d' ? TARGETS_3D : TARGETS_2D;
  const [selectedTarget, setSelectedTarget] = useState<ExportTarget>(targets[0].target);
  const [varInput, setVarInput] = useState('');
  const [bgSpace, setBgSpace] = useState<'rgb' | 'hsv'>('rgb');
  const [focusTick, setFocusTick] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!targets.some((t) => t.target === selectedTarget)) {
      setSelectedTarget(targets[0].target);
    }
  }, [p.dim, selectedTarget, targets]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('.ML__keyboard')) return;
      if (wrapRef.current && !wrapRef.current.contains(target as Node)) setOpen(false);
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

  const validSet = new Set(targets.map((t) => t.target));
  const visibleExports = p.exports.filter((b) => validSet.has(b.target));
  const anyEnabled = visibleExports.some((b) => b.enabled !== false);

  const openMenuFor = (target: ExportTarget, anchor: HTMLElement | null) => {
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      const menuW = 260;
      setMenuPos({
        bottom: window.innerHeight - r.top + 6,
        left: Math.max(8, Math.min(r.left, window.innerWidth - menuW - 12)),
      });
    }
    setSelectedTarget(target);
    const existing = visibleExports.find((b) => b.target === target);
    setVarInput(existing?.varName ?? '');
    const existingBg = visibleExports.find((b) => b.target === 'bgColor');
    setBgSpace(existingBg?.space === 'hsv' ? 'hsv' : 'rgb');
    setFocusTick((n) => n + 1);
    setOpen(true);
  };

  const openMenu = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const used = new Set(visibleExports.map((b) => b.target));
    const firstFree = targets.find((t) => !used.has(t.target)) ?? targets[0];
    openMenuFor(firstFree.target, wrapRef.current);
  };

  const lastFocusSeq = useRef(0);
  useEffect(() => {
    const req = p.focusRequest;
    if (!req || req.seq === lastFocusSeq.current || p.readOnly) return;
    lastFocusSeq.current = req.seq;
    if (!targets.some((t) => t.target === req.target)) return;
    wrapRef.current?.scrollIntoView({ block: 'nearest' });
    openMenuFor(req.target, wrapRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.focusRequest, p.readOnly]);

  const parsedInput = parseExportVarName(varInput);
  const inputInvalid = varInput.trim().length > 0 && parsedInput === null;

  const commit = (latex: string) => {
    const valid = parseExportVarName(latex);
    if (!valid) return;
    p.onUpsert({
      target: selectedTarget,
      varName: latex.trim(),
      enabled: true,
      ...(selectedTarget === 'bgColor' && bgSpace === 'hsv' ? { space: 'hsv' } : {}),
    });
    setVarInput('');
    setOpen(false);
  };

  return (
    <div className="export-bar-wrap">
      <div className="export-bar" aria-label="export">
        <span className="import-label">export:</span>
        <div className="import-chips">
          {visibleExports.map((b) => {
            const meta = META_BY_TARGET.get(b.target);
            const enabled = b.enabled !== false;
            const err = enabled ? p.errors.get(b.target) : undefined;
            const shownVar = displayVarName(b.varName);
            return (
              <span
                key={b.target}
                className={'import-chip export-chip' + (err ? ' error' : '') + (!enabled ? ' disabled' : '')}
                title={
                  err ??
                  `${meta?.label ?? b.target} ← ${shownVar}（${enabled ? '有効・クリックで一時停止' : '停止中・クリックで有効化'}${!p.readOnly ? ' / 右クリックで変数を編集' : ''}）`
                }
                onContextMenu={(e) => {
                  if (p.readOnly) return;
                  e.preventDefault();
                  openMenuFor(b.target, e.currentTarget);
                }}
              >
                <button
                  type="button"
                  className="import-chip-name export-chip-toggle"
                  disabled={p.readOnly}
                  aria-pressed={enabled}
                  onClick={() => p.onToggle(b.target)}
                >
                  <span className="export-chip-key">
                    {meta?.label ?? b.target}
                    {b.target === 'bgColor' && b.space === 'hsv' ? ' (HSV)' : ''}
                  </span>
                  <span className="export-chip-arrow">←</span>
                  <code>{shownVar}</code>
                </button>
                {!p.readOnly && (
                  <button
                    type="button"
                    className="import-chip-del"
                    aria-label={`${meta?.label ?? b.target} の export を外す`}
                    onClick={() => p.onRemove(b.target)}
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
                type="button"
                className="import-add"
                title="数式の変数をカメラや表示範囲へ対応付ける"
                aria-label="export を追加"
                aria-expanded={open}
                onClick={openMenu}
              >
                +
              </button>
              {open && (
                <div
                  className="import-menu export-menu"
                  role="dialog"
                  aria-label="export を追加"
                  style={
                    menuPos
                      ? ({
                          position: 'fixed',
                          top: 'auto',
                          '--export-menu-bottom': `${menuPos.bottom}px`,
                          left: menuPos.left,
                          width: 'min(260px, calc(100vw - 16px))',
                        } as CSSProperties)
                      : undefined
                  }
                >
                  <div className="export-menu-head">出力先</div>
                  <div className="export-target-list">
                    {targets.map((t) => {
                      const isActive = selectedTarget === t.target;
                      const isBg = t.target === 'bgColor';
                      return (
                        <div key={t.target} className={'export-target-item' + (isActive ? ' active' : '')}>
                          <div
                            role="button"
                            tabIndex={0}
                            className={'export-target-btn' + (isActive ? ' active' : '')}
                            onClick={() => {
                              setSelectedTarget(t.target);
                              const ex = visibleExports.find((b) => b.target === t.target);
                              setVarInput(ex?.varName ?? '');
                              if (isBg) setBgSpace(ex?.space === 'hsv' ? 'hsv' : 'rgb');
                              setFocusTick((n) => n + 1);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setSelectedTarget(t.target);
                                const ex = visibleExports.find((b) => b.target === t.target);
                                setVarInput(ex?.varName ?? '');
                                if (isBg) setBgSpace(ex?.space === 'hsv' ? 'hsv' : 'rgb');
                                setFocusTick((n) => n + 1);
                              }
                            }}
                          >
                            <span className="export-target-label">{t.label}</span>
                            {isBg ? (
                              <select
                                className="export-sig-select"
                                aria-label="背景色の色空間"
                                value={bgSpace}
                                onClick={(e) => e.stopPropagation()}
                                onPointerDown={(e) => e.stopPropagation()}
                                onChange={(e) => {
                                  const nextSpace = e.target.value === 'hsv' ? 'hsv' : 'rgb';
                                  setBgSpace(nextSpace);
                                  const ex = visibleExports.find((b) => b.target === 'bgColor');
                                  if (selectedTarget !== 'bgColor') {
                                    setSelectedTarget('bgColor');
                                    setVarInput(ex?.varName ?? '');
                                  }
                                  if (ex) {
                                    p.onUpsert({
                                      target: 'bgColor',
                                      varName: ex.varName,
                                      enabled: ex.enabled,
                                      ...(nextSpace === 'hsv' ? { space: 'hsv' } : {}),
                                    });
                                  }
                                }}
                              >
                                <option value="rgb">(r, g, b[, a])</option>
                                <option value="hsv">(h, s, v[, a])</option>
                              </select>
                            ) : (
                              <span className="export-target-sig">{t.sig}</span>
                            )}
                          </div>
                          {isActive && (
                            <div className="export-target-desc">
                              {isBg && bgSpace === 'hsv'
                                ? '3D 空間の背景色（色相・彩度・明度 0〜1、4 成分目は不透明度）'
                                : t.desc}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <div className="export-menu-sep" />
                  <div className="export-menu-head">対応付ける変数</div>
                  <div className="export-var-form">
                    <CompactMathField
                      value={varInput}
                      placeholder="変数名（例: C, p_1）"
                      ariaLabel="export に対応付ける変数名"
                      words={p.words}
                      focusTick={focusTick}
                      onChange={setVarInput}
                      onEnter={(_shift, value) => commit(value)}
                      onEscape={() => setOpen(false)}
                    />
                    <button
                      type="button"
                      className="export-var-submit"
                      disabled={!parsedInput}
                      onClick={() => commit(varInput)}
                    >
                      設定
                    </button>
                  </div>
                  {inputInvalid && (
                    <div className="export-var-err">変数名のみ入力できます（数式や数値は不可）</div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
        {!p.readOnly && p.onToggleAll && visibleExports.length > 0 && (
          <button
            type="button"
            className="import-preview-toggle export-all-btn"
            title={anyEnabled ? 'すべての export を一時停止して手動操作に戻す' : 'すべての export を有効にする'}
            onClick={() => p.onToggleAll!(!anyEnabled)}
          >
            {anyEnabled ? 'すべてオフ' : 'すべてオン'}
          </button>
        )}
        {p.errors.size > 0 && <span className="import-err-msg">{[...p.errors.values()][0]}</span>}
      </div>
    </div>
  );
}
