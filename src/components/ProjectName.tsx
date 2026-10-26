import { useState } from 'react';
import { sanitizeProjectName } from '../project';

interface Props {
  name: string;
  onChange: (name: string) => void;
}

// ロゴの横のプロジェクト名。クリックするとその場で書き換えられる（Enter で決定、Esc で取り消し）
export function ProjectName({ name, onChange }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) onChange(sanitizeProjectName(draft));
    setDraft(null);
  };
  const shown = draft ?? name;
  return (
    <input
      className={'project-name' + (name ? '' : ' untitled')}
      value={shown}
      placeholder="無題"
      aria-label="プロジェクトの名前"
      title="プロジェクトの名前（保存・書き出しのファイル名になります）"
      maxLength={80}
      // 中身に合わせた幅にする（全角は2文字分）
      size={Math.max(4, [...(shown || '無題')].reduce((n, c) => n + (c.charCodeAt(0) > 0xff ? 2 : 1), 0) + 1)}
      onFocus={(e) => {
        setDraft(name);
        e.target.select();
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        else if (e.key === 'Escape') {
          setDraft(null);
          // 取り消してから外す（blur の commit で書き換えないように）
          requestAnimationFrame(() => (e.target as HTMLInputElement).blur());
        }
      }}
    />
  );
}
