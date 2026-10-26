// 色モード。データ（式の色）はいつも RGB で、CMYK モードのときは
// 「CMYK の4色インクで刷るとこう見える」という色に置き換えて表示する（ソフトプルーフ）。
//
// 1. RGB → CMYK（分版）: 黒（K）で灰色の成分を置き換える単純な方式
// 2. CMYK → 見た目の RGB: 紙の白にインクを重ねると、それぞれのインクの色の分だけ光が吸収される（減法混色）。
//    インクの色は一般的なプロセスインクの近似値を使う。RGB の鮮やかな青や緑は、インクでは出せないのでくすむ。
//
// ICC プロファイルを使う本格的な色管理ではないので、印刷所に出すときの最終確認には使えない。

export type ColorMode = 'rgb' | 'cmyk';

// RGB（0〜1）→ CMYK（0〜1）
export function rgbToCmyk(r: number, g: number, b: number): [number, number, number, number] {
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 1];
  return [(1 - r - k) / (1 - k), (1 - g - k) / (1 - k), (1 - b - k) / (1 - k), k];
}

// sRGB の値（0〜1）と、光の強さ（線形）の変換
const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const toSrgb = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

// インクをべた（100%）で刷ったときの色（sRGB、0〜255）。一般的なプロセスインクの近似
const INKS: [number, number, number][] = [
  [0, 158, 224], // シアン
  [236, 0, 140], // マゼンタ
  [255, 242, 0], // イエロー
  [35, 31, 32], // ブラック
];
const INK_LINEAR = INKS.map((c) => c.map((v) => toLinear(v / 255)));

// CMYK（0〜1）→ 紙に刷ったときの見た目の sRGB（0〜1）
export function cmykToProofRgb(c: number, m: number, y: number, k: number): [number, number, number] {
  const cover = [c, m, y, k];
  const out: [number, number, number] = [1, 1, 1];
  for (let ch = 0; ch < 3; ch++) {
    // 紙の反射（1）に、各インクの「覆った割合 × インクの反射 + 覆わない割合」を掛けていく
    let refl = 1;
    for (let i = 0; i < 4; i++) refl *= 1 - cover[i] + cover[i] * INK_LINEAR[i][ch];
    out[ch] = toSrgb(refl);
  }
  return out;
}

// 計算を毎画素しないように、RGB を 6bit ずつ（64 段階）に区切った表を1回だけ作る
let lut: Uint8Array | null = null;
function proofLut(): Uint8Array {
  if (lut) return lut;
  lut = new Uint8Array(64 * 64 * 64 * 3);
  for (let r = 0; r < 64; r++) {
    for (let g = 0; g < 64; g++) {
      for (let b = 0; b < 64; b++) {
        const [c, m, y, k] = rgbToCmyk(r / 63, g / 63, b / 63);
        const p = cmykToProofRgb(c, m, y, k);
        const o = ((r * 64 + g) * 64 + b) * 3;
        lut[o] = Math.round(p[0] * 255);
        lut[o + 1] = Math.round(p[1] * 255);
        lut[o + 2] = Math.round(p[2] * 255);
      }
    }
  }
  return lut;
}

// RGBA の画素の並びを、その場で「CMYK で刷った見た目」の色に置き換える
export function proofImage(data: Uint8ClampedArray) {
  const t = proofLut();
  for (let i = 0; i < data.length; i += 4) {
    const o = (((data[i] >> 2) * 64 + (data[i + 1] >> 2)) * 64 + (data[i + 2] >> 2)) * 3;
    data[i] = t[o];
    data[i + 1] = t[o + 1];
    data[i + 2] = t[o + 2];
  }
}
