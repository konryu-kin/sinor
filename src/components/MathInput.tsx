// MathLive の <math-field> を React から使うためのラッパー。
// math-field は自分で状態を持つ Web Component なので、React からは作成と値の同期だけ行う。

import { MathfieldElement } from 'mathlive';
import { useEffect, useRef } from 'react';

interface Props {
  value: string;
  focused?: boolean;
  readOnly?: boolean;
  // ユーザー定義の複数文字の関数名。打つと自動で立体の関数名になる
  words: string[];
  onChange: (latex: string) => void;
  onEnter: () => void;
  onDeleteEmpty: () => void;
  onFocus: () => void;
}

// photon 独自のキーワード・命令の入力補助。
// \text{…} にすると後ろに打つ文字まで文章モードになってしまうので、\operatorname{…} を使う
const BASE_SHORTCUTS: Record<string, string> = {
  with: '\\operatorname{with}',
  for: '\\operatorname{for}',
  import: '\\operatorname{import}',
  tone: '\\operatorname{tone}',
  axes: '\\operatorname{axes}',
  floor: '\\operatorname{floor}',
  ceil: '\\operatorname{ceil}',
  round: '\\operatorname{round}',
  sign: '\\operatorname{sign}',
  mod: '\\operatorname{mod}',
  abs: '\\operatorname{abs}',
};

export function MathInput(props: Props) {
  const host = useRef<HTMLDivElement>(null);
  const field = useRef<MathfieldElement | null>(null);
  // イベントリスナーは1回しか登録しないので、最新の props は ref 経由で読む
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const mf = new MathfieldElement();
    mf.value = latest.current.value;
    mf.mathVirtualKeyboardPolicy = 'manual';
    mf.addEventListener('input', () => latest.current.onChange(mf.value));
    mf.addEventListener('focus', () => latest.current.onFocus());
    // capture で MathLive より先に受け取り、Enter と空欄での Backspace を横取りする
    mf.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          latest.current.onEnter();
        } else if (e.key === 'Backspace' && mf.value === '') {
          e.preventDefault();
          e.stopPropagation();
          latest.current.onDeleteEmpty();
        }
      },
      { capture: true },
    );
    host.current!.appendChild(mf);
    field.current = mf;
    return () => {
      mf.remove();
      field.current = null;
    };
  }, []);

  // ファイル読み込みなど外から値が変わったときだけ反映する
  useEffect(() => {
    const mf = field.current;
    if (mf && mf.value !== props.value) mf.value = props.value;
  }, [props.value]);

  // 行の追加・削除でフォーカスが移ってきたらカーソルを置く
  useEffect(() => {
    const mf = field.current;
    if (props.focused && mf && !mf.hasFocus()) mf.focus();
  }, [props.focused]);

  useEffect(() => {
    const mf = field.current;
    if (mf) mf.readOnly = !!props.readOnly;
  }, [props.readOnly]);

  const wordsKey = props.words.join(',');
  useEffect(() => {
    const mf = field.current;
    if (!mf) return;
    const extra: Record<string, string> = { ...BASE_SHORTCUTS };
    for (const w of props.words) extra[w] = `\\operatorname{${w}}`;
    mf.inlineShortcuts = { ...mf.inlineShortcuts, ...extra };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wordsKey]);

  return <div className="math-input" ref={host} />;
}
