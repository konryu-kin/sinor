import { PRELUDE, type SourceFile } from '../engine/program';

interface Props {
  files: SourceFile[];
  active: string;
  onSelect: (name: string) => void;
  onAdd: () => void;
  onRename: (name: string) => void;
  onDelete: (name: string) => void;
}

export function FileTabs(p: Props) {
  return (
    <div className="tabs" role="tablist">
      {p.files.map((f) => (
        <div
          key={f.name}
          role="tab"
          aria-selected={f.name === p.active}
          className={'tab' + (f.name === p.active ? ' active' : '') + (f.name === PRELUDE ? ' prelude' : '')}
          onClick={() => p.onSelect(f.name)}
          onDoubleClick={() => f.name !== PRELUDE && p.onRename(f.name)}
          title={f.name === PRELUDE ? 'どのファイルからも自動で読み込まれる定義' : 'ダブルクリックで名前を変更'}
        >
          {f.name === PRELUDE ? '標準ライブラリ' : f.name}
          {f.name !== PRELUDE && f.name === p.active && p.files.length > 2 && (
            <button
              className="tab-close"
              title="このファイルを削除"
              onClick={(e) => {
                e.stopPropagation();
                p.onDelete(f.name);
              }}
            >
              ×
            </button>
          )}
        </div>
      ))}
      <button className="tab-add" title="ファイルを追加" onClick={p.onAdd}>
        ＋
      </button>
    </div>
  );
}
