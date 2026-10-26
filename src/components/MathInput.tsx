// MathLive の <math-field> を React から使うためのラッパー。
// math-field は自分で状態を持つ Web Component なので、React からは作成と値の同期だけ行う。

import { MathfieldElement } from 'mathlive';
import { useEffect, useRef } from 'react';

interface Props {
  value: string;
  focused?: boolean;
  onChange: (latex: string) => void;
  onEnter: () => void;
  onDeleteEmpty: () => void;
  onFocus: () => void;
}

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

  // 行の追加・削除でフォーカスが移ってきたらカーソルを置く
  useEffect(() => {
    const mf = field.current;
    if (props.focused && mf && !mf.hasFocus()) mf.focus();
  }, [props.focused]);

  // ファイル読み込みなど外から値が変わったときだけ反映する
  useEffect(() => {
    const mf = field.current;
    if (mf && mf.value !== props.value) mf.value = props.value;
  }, [props.value]);

  return <div className="math-input" ref={host} />;
}
