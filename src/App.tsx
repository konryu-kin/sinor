import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExpressionList } from './components/ExpressionList';
import { GraphCanvas } from './components/GraphCanvas';
import { MetaPanel } from './components/MetaPanel';
import { buildProgram, type Row } from './engine/program';
import { DEFAULT_VIEW, type RenderStats, type View } from './engine/renderer';
import { downloadProject, loadProject, newId, PALETTE, parseProject, saveProject } from './project';

const initial = loadProject();

export function App() {
  const [rows, setRows] = useState<Row[]>(initial.rows);
  const [view, setView] = useState<View>(initial.view);
  const [step, setStep] = useState(1);
  const [stats, setStats] = useState<RenderStats | null>(null);
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 });
  const [focusId, setFocusId] = useState<string | null>(null);
  const dark = usePrefersDark();
  const fileInput = useRef<HTMLInputElement>(null);

  const program = useMemo(() => buildProgram(rows), [rows]);

  // 少し間をおいて自動保存
  useEffect(() => {
    const t = setTimeout(() => saveProject({ format: 'photon', version: 1, rows, view }), 300);
    return () => clearTimeout(t);
  }, [rows, view]);

  const onViewChange = useCallback((update: (v: View) => View) => setView(update), []);
  const onStats = useCallback((s: RenderStats, size: { w: number; h: number }) => {
    setStats(s);
    setCanvasSize((prev) => (prev.w === size.w && prev.h === size.h ? prev : size));
  }, []);

  const makeRow = (index: number): Row => ({ id: newId(), latex: '', color: PALETTE[index % PALETTE.length] });

  const insertAfter = (id: string) => {
    const row = makeRow(rows.length);
    setRows((rs) => {
      const i = rs.findIndex((r) => r.id === id);
      return [...rs.slice(0, i + 1), row, ...rs.slice(i + 1)];
    });
    setFocusId(row.id);
  };

  const addRow = () => {
    const row = makeRow(rows.length);
    setRows((rs) => [...rs, row]);
    setFocusId(row.id);
  };

  const deleteRow = (id: string) => {
    const i = rows.findIndex((r) => r.id === id);
    const rest = rows.filter((r) => r.id !== id);
    setRows(rest);
    // 削除したら1つ上の行にフォーカスを移す
    setFocusId(rest[Math.max(0, i - 1)]?.id ?? null);
  };

  const importFile = async (file: File) => {
    try {
      const p = parseProject(await file.text());
      setRows(p.rows);
      setView(p.view);
    } catch (e) {
      alert(`読み込めませんでした: ${e instanceof Error ? e.message : e}`);
    }
  };

  return (
    <div className="app">
      <section className="left">
        <GraphCanvas
          view={view}
          onViewChange={onViewChange}
          plots={program.plots}
          step={step}
          dark={dark}
          onStats={onStats}
        />
        <MetaPanel
          stats={stats}
          program={program}
          view={view}
          canvasSize={canvasSize}
          step={step}
          onStepChange={setStep}
          onResetView={() => setView(DEFAULT_VIEW)}
          onExport={() => downloadProject({ format: 'photon', version: 1, rows, view })}
          onImport={() => fileInput.current?.click()}
        />
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) importFile(f);
            e.target.value = '';
          }}
        />
      </section>
      <section className="right">
        <header className="toolbar">
          <span className="logo">photon</span>
          <span className="hint">Enter で次の行 / 空欄で Backspace で行を削除</span>
        </header>
        <ExpressionList
          rows={rows}
          results={program.results}
          focusId={focusId}
          onChange={(id, latex) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, latex } : r)))}
          onInsertAfter={insertAfter}
          onDelete={deleteRow}
          onToggleHidden={(id) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, hidden: !r.hidden } : r)))}
          onFocus={setFocusId}
          onAdd={addRow}
        />
      </section>
    </div>
  );
}

function usePrefersDark(): boolean {
  const query = '(prefers-color-scheme: dark)';
  const [dark, setDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setDark(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return dark;
}
