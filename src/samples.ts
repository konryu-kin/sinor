// photon で使える式をまとめたサンプルのファイル。
// 話題ごとにフォルダーに分け、コメントで説明をつける。最初のフォルダー以外は閉じて非表示にしておき、
// 見たいフォルダーを開いて、フォルダーの絵を押すと中の式が描かれる。

import type { Row, RowInterpret, SourceFile } from './engine/program';
import { newId, PALETTE } from './project';

type Item =
  | { note: string }
  | { folder: string; shown?: boolean }
  // 式。hidden なら最初は非表示、interpret で出力の解釈を指定できる
  | { expr: string; hidden?: boolean; interpret?: RowInterpret };

const ITEMS: Item[] = [
  {
    note:
      'photon のサンプルです。話題ごとのフォルダーを開き、フォルダーの絵を押すと中の式が表示されます。' +
      '式の書き方の詳しい説明は docs/grammar.md にあります。',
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

  { folder: '3. 定義と条件分岐' },
  { note: '関数や変数を定義して、ほかの行から使えます。{条件: 値, それ以外} は条件分岐で、選ばれない枝は計算しません。' },
  { expr: 'f\\left(x\\right)=x^{3}-3x' },
  { expr: 'y=f\\left(x\\right)' },
  { expr: 'A=2' },
  { expr: 'y=\\left\\{x<0:-Ax,\\sqrt{x}\\right\\}' },
  { note: '複数文字の名前はローマン体です。"speed" のように " で囲んで打つとローマン体になります。v_"max" と打てば下付き文字に。イタリックの ab は a × b です。' },
  { expr: '\\operatorname{speed}=3' },
  { expr: 'v_{\\mathrm{max}}=2' },
  { expr: 'y=\\operatorname{speed}\\cdot v_{\\mathrm{max}}' },

  { folder: '4. 数列と再帰' },
  { note: '添字は列の番号です。項をカンマで並べると、1 番目からの列になります（... は前の項の差で続ける）。列の名前だけを書くと、項ごとに計算します。' },
  { expr: 'b_{n}=1,2,3,\\ldots,10' },
  { expr: 'b_{3}' },
  { expr: 'b^{2}' },
  { expr: '\\operatorname{len}\\left(b\\right)' },
  { note: '初期値の行と一般項の行を分けて書けば漸化式です。引数だけで決まる再帰は計算した値を覚えるので、F_{80} も一瞬です。' },
  { expr: 'F_{0}=0' },
  { expr: 'F_{1}=1' },
  { expr: 'F_{n}=F_{n-1}+F_{n-2}' },
  { expr: 'F_{30}' },
  { note: '1つ前の項だけで決まる漸化式は、ループで計算します（√2 に近づくニュートン法）。' },
  { expr: 'r_{n}=\\left\\{n=0:1,\\frac{r_{n-1}}{2}+\\frac{1}{r_{n-1}}\\right\\}' },
  { expr: 'r_{6}' },
  { expr: '\\left(n,r_{n}\\right)\\operatorname{for}n=\\left[0...6\\right]' },

  { folder: '5. 点と媒介変数表示' },
  { note: '点は (a, b)。足し算・定数倍・内積・長さ |P|・成分 P_1、P.x が使えます。for 0 ≤ t ≤ 2π と書いたときだけ、t を動かして曲線を描きます。' },
  { expr: 'P=\\left(1,2\\right)' },
  { expr: 'Q=\\left(-3,1\\right)' },
  { expr: 'P+Q' },
  { expr: '\\left|P\\right|' },
  { expr: 'P_{2}' },
  { note: '点を並べた列は点列。定義すると全部の点を描きます。' },
  { expr: 'S_{n}=\\left(-3,-1\\right),\\left(-2,1\\right),\\left(-1,-1\\right),\\left(0,1\\right)' },
  { expr: '\\left(3\\cos t,2\\sin3t\\right)\\operatorname{for}0\\le t\\le2\\pi' },

  { folder: '6. with と for' },
  { note: '行頭の with・for は前の行の続きです。with はその式の中だけの定義、for はくり返し（リストの値ごとに描く）。' },
  { expr: 'y=a\\sin\\left(bx\\right)' },
  { expr: '\\operatorname{with}a=2,b=3' },
  { expr: 'y=\\frac{x}{k}+k' },
  { expr: '\\operatorname{for}k=\\left[1...4\\right]' },

  { folder: '7. ∑・∫・微分' },
  { note: '∑ と ∏ は整数の範囲で足し上げ・掛け合わせ、∫ は数値積分、d/dx は数値微分です。' },
  { expr: 'y=\\sum_{n=1}^{6}\\frac{\\sin\\left(\\left(2n-1\\right)x\\right)}{2n-1}' },
  { expr: 'y=\\int_{0}^{x}e^{-s^{2}}ds' },
  { expr: 'y=\\frac{d}{dx}\\sin x' },

  { folder: '8. 色マッピング' },
  { note: 'x や y を含む値は色になります（x, y のない定数や t の式も、行の下のプルダウンから色を選べます）。RGB / HSV / HSL / グレースケールなどを切り替えられ、GPU で全画素を並列に計算します。' },
  { expr: '0.5+0.5\\sin\\left(x\\right)\\cos\\left(y\\right)' },
  { expr: '\\left(\\frac{x}{10},\\frac{1}{1+0.1\\left(x^{2}+y^{2}\\right)}\\right)', hidden: true },
  { expr: '\\left(\\frac{x+5}{10},\\frac{y+5}{10},0.5\\right)', hidden: true },

  { folder: '9. 複素数' },
  { note: 'i は虚数単位です。x, y を含まない式は値を、含む式は領域彩色（偏角 → 色相、絶対値 → 明るさ）で描きます。零点は黒、極は白に見えます。' },
  { expr: '\\left(1+2i\\right)^{2}' },
  { expr: 'e^{i\\pi}' },
  { expr: '\\left|3+4i\\right|' },
  { expr: 'z=x+iy' },
  { expr: '\\frac{z^{2}-1}{z^{2}+1}' },

  { folder: '10. マンデルブロ集合' },
  { note: 'z_n = z_{n-1}² + c を 50 回くり返して、|z| が 2 以下のままの c を塗ります。ループで計算するので GPU でも描けます。' },
  { expr: 'm_{n}\\left(c\\right)=\\left\\{n=0:0,m_{n-1}\\left(c\\right)^{2}+c\\right\\}' },
  { expr: '\\left|m_{30}\\left(x+iy\\right)\\right|\\le2' },

  { folder: '11. 時間 t と音' },
  { note: '▶ 再生 で t が進みます。行の下の解釈を「音」にすると、数値（周波数）や 2 次元の点（周波数, 音量）を音として鳴らせます（このフォルダーを表示して再生すると鳴ります）。' },
  { expr: 'y=\\sin\\left(x-t\\right)' },
  { expr: '\\left(2\\cos t,2\\sin t\\right)' },
  { expr: '\\left(220+110\\sin t,0.2\\right)', interpret: 'tone' },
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
        ...(inFolder ? { inFolder: true } : {}),
      });
    }
  }
  return { name, rows };
}
