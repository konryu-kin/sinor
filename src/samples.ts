// photon で使える式をまとめたサンプルのファイル。
// 話題ごとにフォルダーに分け、コメントで説明をつける。最初のフォルダー以外は閉じて非表示にしておき、
// 見たいフォルダーを開いて、フォルダーの絵を押すと中の式が描かれる。

import type { Row, RowInterpret, SourceFile } from './engine/program';
import type { RowStyle } from './engine/style';
import { newId, PALETTE } from './project';

type Item =
  | { note: string }
  | { folder: string; shown?: boolean }
  // 式。hidden なら最初は非表示、interpret で出力の解釈、style で線や合成モードを指定できる
  | { expr: string; hidden?: boolean; interpret?: RowInterpret; style?: RowStyle };

const ITEMS: Item[] = [
  {
    note:
      'photon のサンプルです。話題ごとのフォルダーを開き、フォルダーのアイコンを押すと中の式が表示されます。' +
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
  { note: '点は (a, b)。足し算・定数倍・内積・長さ |P|（または ‖P‖）が使えます。成分に名前を付けたいときは P = (P_x, P_y) = (1, 2) のように明示的に定義します。for 0 ≤ t ≤ 2π と書いたときだけ、t を動かして曲線を描きます。' },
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
  { note: '行の下のプルダウンで値の解釈を切り替えられます。1 次元は不透明度・明るさ、2 次元は (色相, 明るさ)、3 次元は RGB / HSV / HSL、4 次元は不透明度つき（RGBA / HSVA / HSLA）として GPU で描きます（x, y のない定数や t の式も色にできます）。' },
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

  { folder: '13. 画面の UI と書き出し' },
  { note: '【式リスト】左アイコンのクリックで表示切替、右クリックまたは長押しでスタイルパネル（色・太さ・不透明度・線/塗りの個別切替・合成モード）が開きます。式やフォルダーは Ctrl+C / Ctrl+X / Ctrl+V でスタイルごとコピー・移動できます。' },
  { note: '【ファイルとプロジェクト】上部のバーから「新規」「書き出し（.photon.json）」「読み込む」ができます（編集内容はブラウザに自動保存されます）。タブの ＋ から新しいファイルや組み込みファイル（サンプル・標準ライブラリ）を開けます。' },
  { note: '【表示とメタ情報】グラフ左上の「表示」でグリッド・軸・目盛・背景色を切り替えられます。「メタ情報」では描画方式（GPU / CPU）、色モード（RGB / 印刷用の CMYK）、処理時間、編集履歴のタイムラプスを確認できます。' },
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
