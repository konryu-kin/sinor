// sinor で使える式をまとめたサンプルのファイル。
// 話題ごとにフォルダーに分け、コメントで説明をつける。最初のフォルダー以外は閉じて非表示にしておき、
// 見たいフォルダーを開いて、フォルダーの絵を押すと中の式が描かれる。

import type { ExportBinding, Row, RowInterpret, SourceFile } from './engine/program';
import type { RowStyle } from './engine/style';
import { newId, PALETTE } from './project';
import { DEFAULT_VIEW_3D } from './space/geometry';

type Item =
  | { note: string }
  | { folder: string; shown?: boolean }
  // 式。hidden なら最初は非表示、interpret で出力の解釈、style で線や合成モードを指定できる
  | { expr: string; hidden?: boolean; interpret?: RowInterpret; style?: RowStyle };

const ITEMS: Item[] = [
  {
    note:
      'sinor のサンプルです。話題ごとのフォルダーを開き、フォルダーのアイコンを押すと中の式が表示されます。' +
      '左のアイコンはクリックで表示切替、右クリックまたは長押しでスタイル（色・太さ・線/塗りの切替・合成モード）を変えられます。',
  },

  { folder: '1. 関数のグラフ', shown: true },
  { note: 'y = … の形は陽関数。左辺を省略して sin x とだけ書いても同じです。x = … なら横向きに描きます。' },
  { expr: 'y=\\sin x' },
  { expr: 'y=\\frac{x^{2}}{4}-2' },
  { expr: 'x=\\frac{y^{2}}{4}-3' },

  { folder: '2. 陰関数と不等式' },
  { note: '等式は線、不等式は領域を描きます。cos x ≥ 1 のように解が線しかない式も、区間演算で見落とさずに描きます。' },
  { expr: 'x^{2}+y^{2}=9' },
  { expr: '\\left|x\\right|+\\left|y\\right|\\le2' },
  { expr: '\\cos x\\ge1' },
  { expr: '0<y<\\sin x' },

  { folder: '3. 定義・条件分岐・添字' },
  { note: '関数や変数を定義して、ほかの行から使えます。cases と打つと大きな波括弧の条件分岐が作れ、Shift+Enter で枝を追加、otherwise で「それ以外」を書けます。行全体の定義域制限には for 条件（例: y = x for x > 0）を使います。' },
  { expr: 'f\\left(x\\right)=x^{3}-3x' },
  { expr: 'y=f\\left(x\\right)' },
  { expr: 'A=2' },
  { expr: 'y=\\begin{cases}-Ax&x<0\\\\\\frac{x^{2}}{2}&\\operatorname{otherwise}\\end{cases}' },
  { note: '複数文字の名前はローマン体です（"speed" のように " で囲む）。変数の直後に数字を打つと自動で下付き添字（x_1）になります。添字はカンマ区切りで複数書け、右辺に現れる変数名だけが引数になり、それ以外はラベルとして扱われます。' },
  { expr: '\\operatorname{speed}=3' },
  { expr: 'v_{\\mathrm{max}}=2' },
  { expr: 'g_{\\mathrm{wave},n}\\left(x\\right)=\\frac{\\sin\\left(nx\\right)}{n}' },
  { expr: 'y=g_{\\mathrm{wave},3}\\left(x\\right)' },

  { folder: '4. 数列と再帰' },
  { note: '添字に変数名を書くと数列・関数列になります。項をカンマで並べると 1 番目からの列になり、列の名前だけを書くと項ごとに計算します。' },
  { expr: 'b_{n}=1,2,3,\\ldots,10' },
  { expr: 'b_{3}' },
  { expr: 'b^{2}' },
  { expr: '\\left|b\\right|' },
  { note: '同じ式の中で Shift+Enter で改行して初期値と一般項を並べれば漸化式です。引数だけで決まる再帰は計算結果を覚えるため、F_{30} も一瞬です。' },
  { expr: 'F_{0}=0\nF_{1}=1\nF_{n}=F_{n-1}+F_{n-2}' },
  { expr: 'F_{30}' },
  { note: 'cases で初期値を書くこともできます（√2 に近づくニュートン法）。' },
  { expr: 'r_{n}=\\begin{cases}1&n=0\\\\\\frac{r_{n-1}}{2}+\\frac{1}{r_{n-1}}&\\operatorname{otherwise}\\end{cases}' },
  { expr: 'r_{6}' },
  { expr: '\\left(n,r_{n}\\right)\\operatorname{for}n=0,1,\\ldots,6' },

  { folder: '5. 点と媒介変数表示' },
  { note: '点は (a, b)。足し算・定数倍・内積（P \\cdot Q または P * Q）・長さ |P|（または ‖P‖）が使えます。成分に名前を付けたいときは P = (P_x, P_y) = (1, 2) のように明示的に定義します。for 0 ≤ t ≤ 2π と書いたときだけ、t を動かして曲線を描きます。' },
  { expr: 'P=\\left(P_{x},P_{y}\\right)=\\left(1,2\\right)' },
  { expr: 'Q=\\left(-3,1\\right)' },
  { expr: 'P+Q' },
  { expr: '\\left|P\\right|' },
  { expr: 'P_{y}' },
  { note: '点を並べた列は点列。定義すると全部の点を描きます。' },
  { expr: 'S_{n}=\\left(-3,-1\\right),\\left(-2,1\\right),\\left(-1,-1\\right),\\left(0,1\\right)' },
  { expr: '\\left(3\\cos t,2\\sin3t\\right)\\operatorname{for}0\\le t\\le2\\pi' },

  { folder: '6. where と for（式内改行）' },
  { note: 'Shift+Enter で式の中を改行して where や for を続けられます。下の段が上の段を補足する向きで書き、同じ行のカンマ区切りは並列に扱われます。' },
  { expr: 'y=a\\sin\\left(bx\\right)\n\\operatorname{where}a=2,b=k+1\n\\operatorname{where}k=2' },
  { expr: 'y=\\frac{x}{k}+k\n\\operatorname{for}k=1,2,\\ldots,4' },
  { expr: '\\left(i,j\\right)\n\\operatorname{for}i=1,2,\\ldots,j\n\\operatorname{for}j=1,2,\\ldots,4' },
  { expr: '\\left(r\\cos a,r\\sin a\\right)\n\\operatorname{where}r=2+0.5\\cos\\left(5a\\right)\n\\operatorname{for}0\\le a\\le2\\pi' },
  { note: '連続した範囲の for を 2 つ書くと、2 変数の媒介変数領域（面）として塗りつぶされます。' },
  { expr: '\\left(v\\cos u,v\\sin u\\right)\n\\operatorname{for}0\\le v\\le2+0.5\\cos\\left(5u\\right)\n\\operatorname{for}0\\le u\\le2\\pi', hidden: true },

  { folder: '7. ∑・∫・微分' },
  { note: '∑ と ∏ は整数の範囲で足し上げ・掛け合わせ、∫ は数値積分、d/dx は数値微分です（d/dx や積分の dx は入力時に立体の d に自動整形されます）。' },
  { expr: 'y=\\sum_{n=1}^{6}\\frac{\\sin\\left(\\left(2n-1\\right)x\\right)}{2n-1}' },
  { expr: 'y=\\int_{0}^{x}e^{-s^{2}}\\differentialD s' },
  { expr: 'y=\\frac{\\differentialD}{\\differentialD x}\\sin x' },

  { folder: '8. 色マッピングと合成モード' },
  { note: '行の下のプルダウンで値の解釈を切り替えられます。1 次元は不透明度・明るさ、2 次元は (色相, 明るさ)、3 次元は RGB / HSV / HSL、4 次元は不透明度つき（RGBA / HSVA / HSLA）として描きます（x, y のない定数や t の式も色にできます）。' },
  { expr: '0.5+0.5\\sin\\left(x\\right)\\cos\\left(y\\right)', interpret: 'color-gray' },
  { expr: '\\left(\\frac{\\operatorname{atan}_{2}\\left(y,x\\right)}{2\\pi},\\frac{1}{1+0.1\\left(x^{2}+y^{2}\\right)}\\right)', hidden: true, interpret: 'color-hv' },
  { expr: '\\left(\\operatorname{fract}\\left(\\frac{x}{4}\\right),\\operatorname{fract}\\left(\\frac{y}{4}\\right),0.5\\right)', hidden: true, interpret: 'color-rgb' },
  { expr: '\\left(0.2,0.7,1,1-\\frac{x^{2}+y^{2}}{9}\\right)\\operatorname{for}x^{2}+y^{2}\\le9', hidden: true, interpret: 'color-rgb' },
  { expr: '\\left(\\operatorname{fract}\\left(\\frac{t}{6}\\right),0.7,0.9\\right)', hidden: true, interpret: 'color-hsv' },
  { note: 'アイコンを右クリック（または長押し）して開くスタイルパネルから、合成モード（通常 / 加算 / 乗算 / スクリーン / 差の絶対値）を選べます。線・点・不等式・色マッピングのすべてに対応しています。' },
  { expr: '\\left(x+1\\right)^{2}+y^{2}\\le4', hidden: true, style: { fillOpacity: 0.7, blend: 'difference' } },
  { expr: '\\left(x-1\\right)^{2}+y^{2}\\le4', hidden: true, style: { fillOpacity: 0.7, blend: 'difference' } },

  { folder: '9. 複素数' },
  { note: 'i は虚数単位です。x, y を含まない式は値を、含む式は領域彩色（偏角 → 色相、絶対値 → 明るさ）で描きます。零点は黒、極は白に見えます。' },
  { expr: '\\left(1+2i\\right)^{2}' },
  { expr: 'e^{i\\pi}' },
  { expr: '\\left|3+4i\\right|' },
  { expr: 'z=x+iy' },
  { expr: '\\frac{z^{2}-1}{z^{2}+1}' },

  { folder: '10. マンデルブロ集合' },
  { note: 'z_n = z_{n-1}² + c をくり返して、|z| が 2 以下のままの c を塗ります。' },
  { expr: 'm_{0}\\left(c\\right)=0\nm_{n}\\left(c\\right)=m_{n-1}\\left(c\\right)^{2}+c' },
  { expr: '\\left|m_{30}\\left(x+iy\\right)\\right|\\le2' },

  { folder: '11. 時間 t と音' },
  { note: '▶ 再生 で t が進みます。媒介変数の範囲に t を使うこともできます。行の下の解釈を「音」にすると、数値（周波数）や 2 次元の点（周波数, 音量）を音として鳴らせます（このフォルダーを表示して再生すると鳴ります）。' },
  { expr: 'y=\\sin\\left(x+t\\right)' },
  { expr: '\\left(2\\cos t,2\\sin t\\right)' },
  { expr: '\\left(\\cos a,\\sin a\\right)\n\\operatorname{for}0\\le a\\le t' },
  { expr: '\\left(220+110\\sin t,0.2\\right)', interpret: 'tone' },

  { folder: '12. 標準ライブラリと import' },
  { note: '標準ライブラリ（＋ メニュー → 標準ライブラリ）の関数は最初からすべてのファイルで使えます。別ファイルに分けた定義は、式リスト先頭の「import: +」から読み込めます。' },
  { expr: 'y=\\operatorname{fract}\\left(x\\right)' },
  { expr: '\\operatorname{hash}_{2}\\left(\\operatorname{floor}\\left(x\\right),\\operatorname{floor}\\left(y\\right)\\right)', hidden: true, interpret: 'color-gray' },
  { expr: 'y=\\operatorname{sech}\\left(x\\right)' },
  { expr: '\\operatorname{atan}_{2}\\left(1,\\sqrt{3}\\right)' },

  { folder: '13. 高階関数' },
  { note: '関数を引数に取る・関数を返す（\\mapsto や多段括弧）・関数合成（\\circ）がそのまま書けます。スタイル数式の中でも使えます。' },
  { expr: '\\operatorname{twice}\\left(f,x\\right)=f\\left(f\\left(x\\right)\\right)' },
  { expr: 'y=\\operatorname{twice}\\left(\\sin,x\\right)' },
  { expr: '\\operatorname{shift}\\left(f,a\\right)\\left(x\\right)=f\\left(x-a\\right)' },
  { expr: 'y=\\operatorname{shift}\\left(\\cos,1\\right)\\left(x\\right)', hidden: true },
  { expr: 'h=\\sin\\circ\\cos' },
  { expr: 'y=h\\left(x\\right)', hidden: true },
  { expr: '\\operatorname{integ}\\left(f,a,b\\right)=\\int_{a}^{b}f\\left(s\\right)\\differentialD s' },
  { expr: '\\operatorname{integ}\\left(x\\mapsto x^{2},0,3\\right)' },
  { note: '添字つき再帰と組み合わせると、関数の反復適用も書けます。' },
  { expr: '\\operatorname{iter}_{0}\\left(f,x\\right)=x\n\\operatorname{iter}_{n}\\left(f,x\\right)=\\operatorname{iter}_{n-1}\\left(f,f\\left(x\\right)\\right)' },
  { expr: 'y=\\operatorname{iter}_{4}\\left(\\cos,x\\right)', hidden: true },

  { folder: '14. 行列（Matrix）' },
  { note: 'pmatrix / bmatrix で固定サイズ行列を書けます。積・転置 A^⊤・逆行列 A^{-1}・行列式 |A| / det(A)・トレース tr(A)・成分 A_{i, j} に対応しています。タプルは行列の右から A(x, y) とも A(x, y)^⊤ とも掛けられます。' },
  { expr: 'M=\\begin{pmatrix}\\cos\\left(t\\right)&-\\sin\\left(t\\right)\\\\\\sin\\left(t\\right)&\\cos\\left(t\\right)\\end{pmatrix}' },
  { expr: '\\det\\left(M\\right)' },
  { expr: '\\operatorname{tr}\\left(M\\right)' },
  { expr: 'M\\left(\\cos s,\\sin s\\right)\\operatorname{for}0\\le s\\le2\\pi' },
  { expr: 'M\\left(2\\cos s,\\sin s\\right)\\operatorname{for}0\\le s\\le2\\pi', hidden: true },
  { expr: '\\left|\\begin{pmatrix}1.4&0.4\\\\0.2&1\\end{pmatrix}\\left(x,y\\right)\\right|=2', hidden: true },

  { folder: '15. 1 階 ODE（常微分方程式）' },
  { note: '同じ式枠に Shift+Enter で変化のルール（dS/dt = …）と初期値（S(0) = …）を並べて書きます。スカラー・タプル・複素数・行列に対応しています。' },
  { expr: '\\frac{\\differentialD u}{\\differentialD t}=v\n\\frac{\\differentialD v}{\\differentialD t}=-u\nu\\left(0\\right)=2\nv\\left(0\\right)=0' },
  { expr: 'y=u\\left(x\\right)' },
  { expr: '\\left(u\\left(s\\right),v\\left(s\\right)\\right)\\operatorname{for}0\\le s\\le2\\pi' },
  { expr: '\\left(u\\left(t\\right),v\\left(t\\right)\\right)' },
  { note: '行列を使った線形系 dW/dt = MW もそのまま書けます。' },
  { expr: '\\frac{\\differentialD W}{\\differentialD t}=\\begin{pmatrix}-0.2&-2\\\\2&-0.2\\end{pmatrix}W\nW\\left(0\\right)=\\left(3,0\\right)^{\\top}' },
  { expr: 'W\\left(s\\right)\\operatorname{for}0\\le s\\le12', hidden: true },

  { folder: '16. 因果的入力信号（FRP・コメントのみ）' },
  { note: '式リスト先頭の「import: +」→「入力信号 → ポインター入力（pointer）」を追加すると、pointer(t)・pressed(t)・clickCount(t)・clickTime(n)・clickPos(n) が使えます（未来時刻 t > t_rec は NaN、再生時は自動で「入力」モードに切り替わり、リセット ↺ で履歴を消去）。' },
  { note: '【ばね追従の例】\ntarget(s) = cases(pointer(s) [clickCount(s) ≥ 1], (0, 0) [otherwise])\ndP/dt = V,  dV/dt = 18(target(t) - P) - 4V,  P(0) = (0, 0),  V(0) = (0, 0)\nP(s) for max(0, t - 2) ≤ s ≤ t' },

  { folder: '17. 画面の UI と書き出し' },
  { note: '【式リスト】左アイコンのクリックで表示切替、右クリックまたは長押しでスタイルパネル（色・太さ・不透明度・線/塗りの個別切替・合成モード）が開きます。スタイル数式欄では元の行の for / where 変数や座標が補完の優先候補に出ます。式やフォルダーは Ctrl+C / Ctrl+X / Ctrl+V でスタイルごとコピー・移動できます。' },
  { note: '【ファイルとプロジェクト】上部のバーから「新規」「書き出し（.sinor.json）」「読み込む」ができます（編集内容はブラウザに自動保存されます）。タブの ＋ から新しいファイルや組み込みファイル（サンプル・標準ライブラリ）を開け、選択中タブの 2D / 3D バッジでモードを切り替えられます。' },
  { note: '【表示・再生・メタ情報】グラフ左上の「表示」でグリッド・軸・目盛・背景色を切り替えられます。再生バー右端の上限欄には 2π や π/2 のような定数数式を入力できます。「メタ情報」では描画方式（GPU / CPU）、色モード（RGB / 印刷用の CMYK）、処理時間、計算上限の変更（非推奨）、編集履歴のタイムラプスを確認できます。' },
  { note: '【書き出し（画像・動画・タイムラプス）】下部のバーの「書き出し」またはメタ情報から、画面録画ではなく 1 コマずつ指定解像度で描いて保存します。画像（PNG / CMYK TIFF）・動画（音つき MP4 / GIF）・タイムラプスに対応し、出力前にファイルサイズの目安も確認できます。' },
];

// サンプルのファイルを作る。最初のフォルダー以外は閉じて非表示にする
export function sampleFile(name: string): SourceFile {
  const rows: Row[] = [];
  let inFolder = false;
  let color = 0;
  for (const item of ITEMS) {
    const id = newId();
    if ('folder' in item) {
      rows.push({ id, latex: item.folder, color: PALETTE[0], kind: 'folder', hidden: !item.shown, collapsed: !item.shown });
      inFolder = true;
    } else if ('note' in item) {
      rows.push({ id, latex: item.note, color: PALETTE[0], kind: 'note', ...(inFolder ? { inFolder: true } : {}) });
    } else {
      rows.push({
        id,
        latex: item.expr,
        color: PALETTE[color++ % PALETTE.length],
        ...(item.hidden ? { hidden: true } : {}),
        ...(item.interpret ? { interpret: item.interpret } : {}),
        ...(item.style ? { style: item.style } : {}),
        ...(inFolder ? { inFolder: true } : {}),
      });
    }
  }
  return { name, rows };
}

const ITEMS_3D: Item[] = [
  {
    note:
      'sinor3D のサンプルです。話題ごとのフォルダーを開き、フォルダーのアイコンを押すと中の式が表示されます。' +
      '左のアイコンはクリックで表示切替、右クリックまたは長押しでスタイル（色数式・太さ・不透明度・質感）を変えられます。',
  },

  { folder: '1. 陽関数曲面と媒介変数曲面', shown: true },
  { note: 'z = f(x, y) / x = f(y, z) / y = f(x, z) は陽関数曲面、連続した範囲の for を 2 つ並べると媒介変数曲面になります。' },
  {
    expr: 'z=0.6\\sin x\\cos y-2',
    style: { colorExpr: '\\left(0.55+0.12z,0.65,0.92\\right)', colorSpace: 'hsv' },
  },
  {
    expr: '\\left(\\left(2.2+0.65\\cos v\\right)\\cos u,\\left(2.2+0.65\\cos v\\right)\\sin u,0.65\\sin v+0.8\\right)\n\\operatorname{for}0\\le u\\le2\\pi,0\\le v\\le2\\pi',
    style: { colorExpr: '\\left(\\frac{u}{2\\pi},0.72,0.95\\right)', colorSpace: 'hsv' },
  },
  { expr: 'x=\\frac{y^{2}+z^{2}}{5}-3.5', hidden: true },
  {
    note: 'メビウスの帯（2 変数媒介変数曲面）。',
  },
  {
    expr: '\\left(\\left(2.5+v\\cos\\frac{u}{2}\\right)\\cos u,\\left(2.5+v\\cos\\frac{u}{2}\\right)\\sin u,v\\sin\\frac{u}{2}\\right)\n\\operatorname{for}0\\le u\\le2\\pi,-0.8\\le v\\le0.8',
    hidden: true,
    style: { colorExpr: '\\left(\\frac{u}{2\\pi},0.65,0.95\\right)', colorSpace: 'hsv' },
  },

  { folder: '2. 陰関数曲面と不等式立体（AO・シャドウ）' },
  { note: '右上の「表示」メニューから AO (Ambient Occlusion、狭くなっている部分を暗くする設定) とシャドウを切り替えて、くぼみや穴の陰影の変化を確認できます。' },
  { expr: '\\sin x+\\sin y+\\sin z=0' },
  { expr: 'x^{2}+y^{2}+z^{2}\\le9' },
  { expr: '1.5\\le x^{2}+y^{2}+z^{2}\\le9\n\\operatorname{for}z\\le0' },
  { expr: '\\left(\\sqrt{x^{2}+y^{2}}-2.5\\right)^{2}+z^{2}=1' },
  { expr: '\\sin\\left(x+t\\right)+\\sin y+\\sin z=0', hidden: true },

  { folder: '3. 空間曲線と大量バッチ' },
  { note: '1 変数の for(範囲指定) で空間曲線になります。' },
  {
    expr: '\\left(\\sin s+2\\sin2s,\\cos s-2\\cos2s,-\\sin3s\\right)\n\\operatorname{for}0\\le s\\le2\\pi',
    style: { colorExpr: '\\left(\\frac{s}{2\\pi},0.85,1\\right)', colorSpace: 'hsv', widthExpr: '3.5' },
  },
  { expr: '\\left(2\\cos s,2\\sin s,\\frac{s}{2}\\right)\n\\operatorname{for}-2\\pi\\le s\\le2\\pi' },
  {
    note: '30 本の空間曲線をまとめて描画（色も u で変化）。',
  },
  {
    expr: '\\left(\\cos s+0.8\\cos3s,\\sin s-0.8\\sin3s,0.45\\sin2s\\right)+\\left(0,0,\\frac{u-15}{4}\\right)\n\\operatorname{for}0\\le s\\le2\\pi\n\\operatorname{for}u=1,2,\\ldots,30',
    hidden: true,
    style: { colorExpr: '\\left(\\frac{u}{30},0.8,0.95\\right)', colorSpace: 'hsv' },
  },

  { folder: '4. 点と大量点群' },
  { note: '3 成分の組は点で、for を使うと点群（最大 100 万点）になります。where で設定した変数もスタイル設定で参照できます。' },
  { expr: 'P=\\left(2,1,3\\right)' },
  {
    expr: '\\left(3\\sin\\phi\\cos\\theta,3\\sin\\phi\\sin\\theta,3\\cos\\phi\\right)\n\\operatorname{where}\\theta=2.39996k,\\phi=\\arccos\\left(1-\\frac{2k-1}{500}\\right)\n\\operatorname{for}k=1,2,\\ldots,500',
    style: { colorExpr: '\\left(\\frac{k}{500},0.8,1\\right)', colorSpace: 'hsv', pointSizeExpr: '3+4\\frac{k}{500}' },
  },
  {
    expr: '\\left(\\frac{k}{50}\\cos\\frac{k}{8},\\frac{k}{50}\\sin\\frac{k}{8},\\frac{k-100}{40}\\right)\n\\operatorname{for}k=1,2,\\ldots,200',
    hidden: true,
    style: { colorExpr: '\\left(\\frac{k}{200},0.75,0.95\\right)', colorSpace: 'hsv', pointSizeExpr: '4' },
  },

  { folder: '5. スタイル数式と質感' },
  { note: '曲面・立体ごとに質感（標準 / マット / 金属 / 発光）や色・不透明度の数式を設定できます。色の式が 4 成分 (r, g, b, a) のときは第 4 成分が不透明度になります。' },
  {
    expr: '\\left(x+2.2\\right)^{2}+y^{2}+z^{2}=2.25',
    style: { colorExpr: '\\left(0.92,0.72,0.38\\right)', material: 'metallic' },
  },
  {
    expr: '\\left(x-2.2\\right)^{2}+y^{2}+z^{2}=2.25',
    style: { colorExpr: '\\left(0.32,0.78,0.95\\right)', material: 'matte' },
  },
  {
    expr: 'x^{2}+\\left(y-2.5\\right)^{2}+z^{2}=0.8',
    style: { colorExpr: '\\left(1,0.55,0.2\\right)', material: 'emissive' },
  },
  {
    expr: 'z=\\sin\\left(0.8x\\right)\\cos\\left(0.8y\\right)-1.5',
    style: { colorExpr: '\\left(0.25,0.65,0.95,0.45+0.45\\sin x\\right)' },
  },

  { folder: '6. 3D ボリューム（色+密度）' },
  { note: 'x, y, z を含む実数式（点の成分数は1 / 3 / 4のもの）は 密度を持ったもや（色+密度）として描画されます。' },
  { expr: '\\exp\\left(-\\frac{x^{2}+y^{2}+z^{2}}{4}\\right)' },
  {
    expr: '\\left(0.5+0.5\\sin x,0.5+0.5\\cos y,0.9,0.25\\exp\\left(-\\frac{x^{2}+y^{2}+z^{2}}{7}\\right)\\right)',
    hidden: true,
  },
  { expr: 'x^{2}+y^{2}+z^{2}\\le1.2', style: { colorExpr: '\\left(0.95,0.55,0.25\\right)' } },

  { folder: '7. 時間 t と export（カメラ・光源・背景）' },
  { note: '下の「export」欄に、あらかじめオフの状態で各変数を割り当ててあります。クリックでオンにするとカメラ・画角・光源・背景色が数式と連動します（右クリックで変数を編集。背景色は (r, g, b[, a]) / (h, s, v[, a]) を選択でき、第 4 成分で透過にも対応）。' },
  { expr: 'L=\\left(\\cos t,\\sin t,1.2\\right)' },
  { expr: 'C=\\left(12\\cos\\left(0.4t\\right),12\\sin\\left(0.4t\\right),5\\right)' },
  { expr: 'T=\\left(0,0,0\\right)' },
  { expr: 'F=0.65+0.15\\sin t' },
  { expr: 'R=5' },
  { expr: 'B=\\left(0.06,0.08,0.14\\right)' },
  { expr: '\\sin\\left(x+t\\right)+\\sin y+\\sin z=0' },

  { folder: '8. 行列と 1 階 ODE（ローレンツ）' },
  { note: '3×3 回転行列 R_3 と、1 階 ODE（ローレンツ・アトラクター）の空間軌道です。' },
  { expr: 'R_{3}=\\begin{pmatrix}\\cos\\left(0.5t\\right)&-\\sin\\left(0.5t\\right)&0\\\\\\sin\\left(0.5t\\right)&\\cos\\left(0.5t\\right)&0\\\\0&0&1\\end{pmatrix}' },
  { expr: 'R_{3}\\left(2\\cos s,0.8\\sin s,\\sin2s\\right)\\operatorname{for}0\\le s\\le2\\pi', hidden: true },
  { expr: '\\frac{\\differentialD u}{\\differentialD t}=10\\left(v-u\\right)\n\\frac{\\differentialD v}{\\differentialD t}=u\\left(28-w\\right)-v\n\\frac{\\differentialD w}{\\differentialD t}=uv-\\frac{8}{3}w\nu\\left(0\\right)=1\nv\\left(0\\right)=0\nw\\left(0\\right)=0' },
  { expr: '\\left(\\frac{u\\left(s\\right)}{8},\\frac{v\\left(s\\right)}{8},\\frac{w\\left(s\\right)-25}{8}\\right)\\operatorname{for}0\\le s\\le35' },
  { expr: '\\left(\\frac{u\\left(t\\right)}{8},\\frac{v\\left(t\\right)}{8},\\frac{w\\left(t\\right)-25}{8}\\right)' },

  { folder: '9. 3D の操作と表示設定（コメントのみ）' },
  { note: '【視点操作】ドラッグで回転、Shift+ドラッグ（または右ドラッグ）でパン（平行移動）、ホイールで表示範囲ズーム、Alt+ホイールで透視投影の画角を調整できます。右上の 3D 軸ギズモはドラッグで回転、軸の丸をクリックでその向きに切り替えます（再クリックで反対側）。' },
  { note: '【表示メニュー】グラフ右上の「表示」で、透視 / 平行投影、画角スライダー（10°〜120°）、背景色（自動 / 白 / 黒、export 導線つき）、範囲の制限、ボックス / 軸・目盛り / 曲面グリッドの表示、陰影（AO / シャドウ）、背面を描画しない、レイマーチング・曲面解像度、操作中は軽量化する（押下中は維持・離すと復帰）を切り替えられます。「⟲ 原点に戻す」では表示設定を保ったまま向き・注視点・表示範囲だけを戻します。' },
  { note: '【スタイル・書き出し】3D でも点形状（● / ○ / ■ / ✕）・線種（実線 / 破線 / 点線）・合成モードに対応しています。export がオンのままグラフを操作しようとすると、右下に「すべてオフ」ボタンが出ます。3D タブでも PNG / 透過 PNG / 連番 PNG / MP4 / GIF の書き出しに対応しています。' },
];

const SAMPLE_3D_EXPORTS: ExportBinding[] = [
  { target: 'camPos', varName: 'C', enabled: false },
  { target: 'camTarget', varName: 'T', enabled: false },
  { target: 'camFov', varName: 'F', enabled: false },
  { target: 'viewRange', varName: 'R', enabled: false },
  { target: 'lightDir', varName: 'L', enabled: false },
  { target: 'bgColor', varName: 'B', enabled: false },
];

// 3D サンプルのファイルを作る。最初のフォルダー以外は閉じて非表示にする
export function sample3dFile(name: string): SourceFile {
  const rows: Row[] = [];
  let inFolder = false;
  let color = 0;
  for (const item of ITEMS_3D) {
    const id = newId();
    if ('folder' in item) {
      rows.push({ id, latex: item.folder, color: PALETTE[0], kind: 'folder', hidden: !item.shown, collapsed: !item.shown });
      inFolder = true;
    } else if ('note' in item) {
      rows.push({ id, latex: item.note, color: PALETTE[0], kind: 'note', ...(inFolder ? { inFolder: true } : {}) });
    } else {
      rows.push({
        id,
        latex: item.expr,
        color: PALETTE[color++ % PALETTE.length],
        ...(item.hidden ? { hidden: true } : {}),
        ...(item.interpret ? { interpret: item.interpret } : {}),
        ...(item.style ? { style: item.style } : {}),
        ...(inFolder ? { inFolder: true } : {}),
      });
    }
  }
  return {
    name,
    dim: '3d',
    rows,
    exports: SAMPLE_3D_EXPORTS.map((e) => ({ ...e })),
    view3d: { ...DEFAULT_VIEW_3D },
  };
}
