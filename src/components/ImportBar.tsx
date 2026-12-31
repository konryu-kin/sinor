// 1行目の前に置く import バー。定義・別タブ出力・メディア（画像/音声/動画）をチップで管理できる。

import { useEffect, useRef, useState } from 'react';
import type { LiveInputKind, TabView2D, TabView3D } from '../engine/program';
import type { SamplerBuffer } from '../engine/samplers';
import type { DecodedMediaEntry, MediaAsset } from '../media';

interface Props {
  imports: string[];
  // 出力を関数 tab(x, y) として読み込むファイル名
  renderImports?: string[];
  // 有効な因果的入力信号（例: ['pointer']）
  liveInputs?: LiveInputKind[];
  // プロジェクトに追加されたメディア（画像・音声・動画）
  media?: MediaAsset[];
  // プレビュー描画用のデコード済みバッファ
  mediaEntries?: DecodedMediaEntry[];
  // タブの次元・視点情報（プレビューの座標範囲表示用）
  fileMeta?: Map<string, { dim?: '2d' | '3d'; view?: TabView2D; view3d?: TabView3D }>;
  // 追加できる他のファイル名の一覧（定義用）
  candidates: string[];
  // 出力関数として追加できるファイル名の一覧
  renderCandidates?: string[];
  errors: Map<string, string>;
  readOnly?: boolean;
  onAdd: (name: string) => void;
  onRemove: (name: string) => void;
  onAddRender?: (name: string) => void;
  onRemoveRender?: (name: string) => void;
  onAddLiveInput?: (kind: LiveInputKind) => void;
  onRemoveLiveInput?: (kind: LiveInputKind) => void;
  onAddMedia?: (file: File) => void;
  onRemoveMedia?: (id: string) => void;
  onRenameMedia?: (id: string) => void;
}

function mediaSig(m: MediaAsset): string {
  if (m.kind === 'image') return `${m.name}(x,y)`;
  if (m.kind === 'video') return `${m.name}(x,y,t)`;
  return `${m.name}(t) / ${m.name}Spec(t,f)`;
}

function ChipIcon({ kind }: { kind: 'def' | 'render' | 'image' | 'audio' | 'video' | 'live' }) {
  switch (kind) {
    case 'def':
      return (
        <svg className="import-chip-icon" width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M3 1.8 H8.6 L11.2 4.4 V12.2 H3 Z" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
          <path d="M5 7.2 H9 M5 9.6 H7.8" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );
    case 'render':
      return (
        <svg className="import-chip-icon" width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
          <rect x="1.8" y="2.4" width="10.4" height="9.2" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <path d="M3.4 8.6 Q5.2 4.6 7 7 T10.6 5.6" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );
    case 'image':
      return (
        <svg className="import-chip-icon" width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
          <rect x="1.8" y="2.4" width="10.4" height="9.2" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <circle cx="5" cy="5.4" r="1" fill="currentColor" />
          <path d="M2.6 10.4 L5.8 7.2 L8 9.2 L9.6 7.8 L11.4 10.4" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
        </svg>
      );
    case 'audio':
      return (
        <svg className="import-chip-icon" width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M2.5 5.5 V8.5 M5.5 3 V11 M8.5 4.2 V9.8 M11.5 6 V8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    case 'video':
      return (
        <svg className="import-chip-icon" width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
          <rect x="1.8" y="2.6" width="10.4" height="8.8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <path d="M5.7 5 L9.3 7 L5.7 9 Z" fill="currentColor" />
        </svg>
      );
    case 'live':
      return (
        <svg className="import-chip-icon" width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M3.2 2.2 L10.8 7.1 L7.4 7.8 L9.1 11.4 L7.7 12.1 L6 8.5 L3.6 10.6 Z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
        </svg>
      );
  }
}

function MediaThumb({
  buffer,
  width = 72,
  height = 44,
  className = 'import-thumb',
}: {
  buffer?: SamplerBuffer;
  width?: number;
  height?: number;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !buffer) return;
    const w = c.width;
    const h = c.height;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    if (buffer.kind === 'rgba2d' || buffer.kind === 'video3d') {
      const pixels = buffer.kind === 'rgba2d' ? buffer.data : buffer.frames[0];
      if (!pixels || buffer.width <= 0 || buffer.height <= 0) return;
      const tmp = document.createElement('canvas');
      tmp.width = buffer.width;
      tmp.height = buffer.height;
      tmp.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels), buffer.width, buffer.height), 0, 0);
      const scale = Math.min(w / buffer.width, h / buffer.height);
      const dw = buffer.width * scale;
      const dh = buffer.height * scale;
      ctx.drawImage(tmp, (w - dw) / 2, (h - dh) / 2, dw, dh);
      return;
    }
    if (buffer.kind === 'wave1d') {
      const s = buffer.samples;
      if (s.length === 0) return;
      ctx.strokeStyle = '#399ee6';
      ctx.lineWidth = w > 200 ? 1.6 : 1.2;
      ctx.beginPath();
      for (let x = 0; x < w; x++) {
        const idx = Math.floor((x / Math.max(1, w - 1)) * (s.length - 1));
        const y = (0.5 - s[idx] * 0.45) * h;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      return;
    }
    // spec2d
    if (buffer.frames > 0 && buffer.bins > 0) {
      const img = ctx.createImageData(w, h);
      for (let py = 0; py < h; py++) {
        const b = Math.min(buffer.bins - 1, Math.floor(((h - 1 - py) / Math.max(1, h - 1)) * (buffer.bins - 1)));
        for (let px = 0; px < w; px++) {
          const f = Math.min(buffer.frames - 1, Math.floor((px / Math.max(1, w - 1)) * (buffer.frames - 1)));
          const v = buffer.data[f * buffer.bins + b];
          const o = (py * w + px) * 4;
          img.data[o] = v;
          img.data[o + 1] = Math.round(v * 0.72);
          img.data[o + 2] = Math.min(255, Math.round(v * 0.4 + 40));
          img.data[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    }
  }, [buffer, width, height]);
  return <canvas ref={ref} width={width} height={height} className={className} />;
}

const fmtNum = (n: number) => String(Math.round(n * 100) / 100);

export function ImportBar(p: Props) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [zoomItem, setZoomItem] = useState<{
    title: string;
    sub: string;
    buffer: SamplerBuffer;
    specBuffer?: SamplerBuffer;
  } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const mediaInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!zoomItem) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomItem(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomItem]);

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

  const renderImports = p.renderImports ?? [];
  const renderCandidates = p.renderCandidates ?? [];
  const liveInputs = p.liveInputs ?? [];
  const media = p.media ?? [];
  const hasAny = p.imports.length > 0 || renderImports.length > 0 || liveInputs.length > 0 || media.length > 0;
  const canAddPointer = !!p.onAddLiveInput && !liveInputs.includes('pointer');
  const entryById = new Map((p.mediaEntries ?? []).map((e) => [e.id, e.buffer]));

  return (
    <div className="import-bar-wrap">
    <div className="import-bar" aria-label="import">
      <span className="import-label">import:</span>
      <div className="import-chips">
        {p.imports.map((name) => {
          const err = p.errors.get(name);
          return (
            <span key={`def:${name}`} className={'import-chip' + (err ? ' error' : '')} title={err ?? `${name} の定義を読み込み中`}>
              <ChipIcon kind="def" />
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
        {renderImports.map((name) => {
          const err = p.errors.get(name);
          return (
            <span
              key={`out:${name}`}
              className={'import-chip' + (err ? ' error' : '')}
              title={err ?? `${name} の描画結果を関数 ${name}(x, y) → (r, g, b, a) として読み込み中`}
            >
              <ChipIcon kind="render" />
              <span>{name}(x,y)</span>
              {!p.readOnly && p.onRemoveRender && (
                <button
                  className="import-chip-del"
                  aria-label={`${name} の出力 import を外す`}
                  onClick={() => p.onRemoveRender!(name)}
                >
                  ×
                </button>
              )}
            </span>
          );
        })}
        {liveInputs.map((kind) => (
          <span
            key={`live:${kind}`}
            className="import-chip"
            title="ポインター入力 — pointer(t), pressed(t), clickCount(t), clickTime(n), clickPos(n) が数式で使えます"
          >
            <ChipIcon kind="live" />
            <span>pointer(t)</span>
            {!p.readOnly && p.onRemoveLiveInput && (
              <button
                className="import-chip-del"
                aria-label="ポインター入力を外す"
                onClick={() => p.onRemoveLiveInput!(kind)}
              >
                ×
              </button>
            )}
          </span>
        ))}
        {media.map((m) => (
          <span
            key={`media:${m.id}`}
            className="import-chip"
            title={`${m.fileName} — ${mediaSig(m)} として数式から参照できます${!p.readOnly && p.onRenameMedia ? '（クリックで名前を変更）' : ''}`}
          >
            <ChipIcon kind={m.kind} />
            {!p.readOnly && p.onRenameMedia ? (
              <button
                type="button"
                className="import-chip-name"
                aria-label={`${m.name} の関数名を変更`}
                onClick={() => p.onRenameMedia!(m.id)}
              >
                {mediaSig(m)}
              </button>
            ) : (
              <span>{mediaSig(m)}</span>
            )}
            {!p.readOnly && p.onRemoveMedia && (
              <button
                className="import-chip-del"
                aria-label={`${m.name} を削除`}
                onClick={() => p.onRemoveMedia!(m.id)}
              >
                ×
              </button>
            )}
          </span>
        ))}
        {!p.readOnly && (
          <div className="import-add-wrap" ref={wrapRef}>
            <button
              className="import-add"
              title="定義・タブ出力・メディア（画像/音声/動画）を追加"
              aria-label="import する項目を追加"
              aria-expanded={open}
              onClick={() => {
                if (!open && wrapRef.current) {
                  const r = wrapRef.current.getBoundingClientRect();
                  const menuW = 210;
                  setMenuPos({
                    top: r.bottom + 4,
                    left: Math.max(8, Math.min(r.left, window.innerWidth - menuW - 12)),
                  });
                }
                setOpen((o) => !o);
              }}
            >
              +
            </button>
            {p.onAddMedia && (
              <input
                ref={mediaInputRef}
                type="file"
                accept="image/*,audio/*,video/*"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) p.onAddMedia!(f);
                  e.target.value = '';
                }}
              />
            )}
            {open && (
              <div
                className="import-menu"
                role="menu"
                style={menuPos ? { position: 'fixed', top: menuPos.top, left: menuPos.left, width: 210 } : undefined}
              >
                {p.candidates.length > 0 && (
                  <>
                    <div className="import-menu-head">定義を読み込む</div>
                    {p.candidates.map((name) => (
                      <button
                        key={`add:${name}`}
                        role="menuitem"
                        onClick={() => {
                          setOpen(false);
                          p.onAdd(name);
                        }}
                      >
                        {name}
                      </button>
                    ))}
                  </>
                )}
                {renderCandidates.length > 0 && p.onAddRender && (
                  <>
                    <div className="import-menu-head">出力を関数として読み込む</div>
                    {renderCandidates.map((name) => (
                      <button
                        key={`add-out:${name}`}
                        role="menuitem"
                        onClick={() => {
                          setOpen(false);
                          p.onAddRender!(name);
                        }}
                      >
                        {name}(x, y)
                      </button>
                    ))}
                  </>
                )}
                {canAddPointer && (
                  <>
                    <div className="import-menu-head">入力信号</div>
                    <button
                      role="menuitem"
                      onClick={() => {
                        setOpen(false);
                        p.onAddLiveInput!('pointer');
                      }}
                    >
                      ポインター入力（pointer）
                    </button>
                  </>
                )}
                {p.onAddMedia && (
                  <>
                    <div className="import-menu-head">メディアを関数として追加</div>
                    <button
                      role="menuitem"
                      onClick={() => {
                        setOpen(false);
                        mediaInputRef.current?.click();
                      }}
                    >
                      画像・音声・動画を選択…
                    </button>
                  </>
                )}
                {p.candidates.length === 0 && renderCandidates.length === 0 && !canAddPointer && !p.onAddMedia && (
                  <div className="import-empty">追加できる項目がありません</div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      {hasAny && (
        <button
          type="button"
          className={'import-preview-toggle' + (previewOpen ? ' active' : '')}
          title={previewOpen ? '一覧・プレビューを閉じる' : 'import 一覧とプレビューを表示'}
          aria-expanded={previewOpen}
          onClick={() => setPreviewOpen((v) => !v)}
        >
          {previewOpen ? '▴ 一覧' : '▾ 一覧'}
        </button>
      )}
      {p.errors.size > 0 && <span className="import-err-msg">{[...p.errors.values()][0]}</span>}
    </div>
    {previewOpen && hasAny && (
      <div className="import-preview-panel" aria-label="import 一覧">
        {p.imports.map((name) => {
          const err = p.errors.get(name);
          return (
            <div key={`p-def:${name}`} className="import-preview-row">
              <div className="import-thumb-slot">
                <div className="import-thumb-icon">
                  <ChipIcon kind="def" />
                </div>
              </div>
              <div className="import-preview-info">
                <div className="import-preview-title">
                  <code>{name}</code>
                </div>
                <div className="import-preview-sub">{err ?? `タブ "${name}" の定義（変数・関数）を読み込み`}</div>
              </div>
            </div>
          );
        })}
        {renderImports.map((name) => {
          const err = p.errors.get(name);
          const meta = p.fileMeta?.get(name);
          const is3d = meta?.dim === '3d';
          const rangeText = is3d
            ? `3D 出力・範囲 [-${fmtNum(meta?.view3d?.range ?? 5)}, ${fmtNum(meta?.view3d?.range ?? 5)}]`
            : (() => {
                const v = meta?.view ?? { cx: 0, cy: 0, scale: 50 };
                const hx = 400 / v.scale;
                const hy = 300 / v.scale;
                return `2D 出力・x ∈ [${fmtNum(v.cx - hx)}, ${fmtNum(v.cx + hx)}], y ∈ [${fmtNum(v.cy - hy)}, ${fmtNum(v.cy + hy)}]`;
              })();
          return (
            <div key={`p-out:${name}`} className="import-preview-row">
              <div className="import-thumb-slot">
                <div className="import-thumb-icon">
                  <ChipIcon kind="render" />
                </div>
              </div>
              <div className="import-preview-info">
                <div className="import-preview-title">
                  <code>{name}(x, y)</code> → <code>(r, g, b, a)</code>
                </div>
                <div className="import-preview-sub">{err ?? `タブ "${name}"（${rangeText}）`}</div>
              </div>
            </div>
          );
        })}
        {liveInputs.map((kind) => (
          <div key={`p-live:${kind}`} className="import-preview-row">
            <div className="import-thumb-slot">
              <div className="import-thumb-icon">
                <ChipIcon kind="live" />
              </div>
            </div>
            <div className="import-preview-info">
              <div className="import-preview-title">
                <code>pointer(t)</code>, <code>pressed(t)</code>, <code>clickCount(t)</code>, <code>clickTime(n)</code>, <code>clickPos(n)</code>
              </div>
              <div className="import-preview-sub">
                因果的ポインター入力信号（マウス・タッチ・ペン共通。再生中は入力モードになり、未来時刻は NaN）
              </div>
            </div>
          </div>
        ))}
        {media.map((m) => {
          const buf =
            m.kind === 'audio' ? entryById.get(`media:${m.id}:wave`) : entryById.get(`media:${m.id}`);
          const specBuf = m.kind === 'audio' ? entryById.get(`media:${m.id}:spec`) : undefined;
          const w = m.width || (buf?.kind === 'rgba2d' || buf?.kind === 'video3d' ? buf.width : 0);
          const h = m.height || (buf?.kind === 'rgba2d' || buf?.kind === 'video3d' ? buf.height : 0);
          const detail =
            m.kind === 'image' && buf?.kind === 'rgba2d'
              ? `${m.fileName} (${w}×${h})・x ∈ [-1, 1], y ∈ [${fmtNum(buf.yMin)}, ${fmtNum(buf.yMax)}]`
              : m.kind === 'video' && buf?.kind === 'video3d'
                ? `${m.fileName} (${w}×${h}, ${fmtNum(buf.duration)}s)・x ∈ [-1, 1], y ∈ [${fmtNum(buf.yMin)}, ${fmtNum(buf.yMax)}]`
                : m.kind === 'audio' && buf?.kind === 'wave1d'
                  ? `${m.fileName} (${fmtNum(buf.duration)}s)・波形 [-1, 1] / スペクトル 0〜${Math.round(buf.sampleRate / 2)} Hz`
                  : m.fileName;
          return (
            <div key={`p-media:${m.id}`} className="import-preview-row">
              <button
                type="button"
                className={'import-thumb-slot import-thumb-btn' + (specBuf ? ' split' : '')}
                title="クリックで拡大表示"
                disabled={!buf}
                onClick={() => buf && setZoomItem({ title: mediaSig(m), sub: detail, buffer: buf, specBuffer: specBuf })}
              >
                <MediaThumb buffer={buf} />
                {specBuf && <MediaThumb buffer={specBuf} />}
              </button>
              <div className="import-preview-info">
                <div className="import-preview-title">
                  <code>{mediaSig(m)}</code>
                  {!p.readOnly && p.onRenameMedia && (
                    <button type="button" className="import-preview-act" onClick={() => p.onRenameMedia!(m.id)}>
                      名前変更
                    </button>
                  )}
                </div>
                <div className="import-preview-sub">{detail}</div>
              </div>
            </div>
          );
        })}
      </div>
    )}
    {zoomItem && (() => {
      const b = zoomItem.buffer;
      let cw = 640;
      let ch = zoomItem.specBuffer ? 160 : 400;
      if (b.kind === 'rgba2d' || b.kind === 'video3d') {
        const s = Math.min(640 / Math.max(1, b.width), 520 / Math.max(1, b.height), 1);
        cw = Math.max(1, Math.round(b.width * s));
        ch = Math.max(1, Math.round(b.height * s));
      }
      return (
        <div
          className="dialog-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setZoomItem(null);
          }}
        >
          <div className="dialog import-zoom-dialog" role="dialog" aria-modal="true" aria-label={zoomItem.title}>
            <div className="import-zoom-head">
              <code>{zoomItem.title}</code>
              <button type="button" className="import-zoom-close" onClick={() => setZoomItem(null)} aria-label="閉じる">
                ×
              </button>
            </div>
            <div className="import-zoom-body">
              <MediaThumb buffer={zoomItem.buffer} width={cw} height={ch} className="import-zoom-canvas" />
              {zoomItem.specBuffer && (
                <MediaThumb buffer={zoomItem.specBuffer} width={640} height={160} className="import-zoom-canvas" />
              )}
            </div>
            <div className="import-zoom-sub">{zoomItem.sub}</div>
          </div>
        </div>
      );
    })()}
    </div>
  );
}
