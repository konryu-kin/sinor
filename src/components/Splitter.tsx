// パネルの境目。ドラッグして大きさを変える。
//   vertical:   左右の境目（縦の棒）。onDrag には画面上の x 座標が来る
//   horizontal: 上下の境目（横の棒）。onDrag には画面上の y 座標が来る

import { useRef } from 'react';

interface Props {
  orientation: 'vertical' | 'horizontal';
  onDrag: (clientPos: number) => void;
  onDoubleClick?: () => void;
  title?: string;
}

export function Splitter({ orientation, onDrag, onDoubleClick, title }: Props) {
  const dragging = useRef(false);
  const pos = (e: React.PointerEvent) => (orientation === 'vertical' ? e.clientX : e.clientY);

  return (
    <div
      className={`splitter ${orientation}`}
      role="separator"
      aria-orientation={orientation}
      title={title}
      onPointerDown={(e) => {
        (e.target as Element).setPointerCapture(e.pointerId);
        dragging.current = true;
        document.body.classList.add(orientation === 'vertical' ? 'resizing-x' : 'resizing-y');
      }}
      onPointerMove={(e) => {
        if (dragging.current) onDrag(pos(e));
      }}
      onPointerUp={() => {
        dragging.current = false;
        document.body.classList.remove('resizing-x', 'resizing-y');
      }}
      onPointerCancel={() => {
        dragging.current = false;
        document.body.classList.remove('resizing-x', 'resizing-y');
      }}
      onDoubleClick={onDoubleClick}
    />
  );
}
