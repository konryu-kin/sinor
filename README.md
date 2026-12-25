# photon

関数アートのためのレンダリングエンジン。Desmos のように数式をそのまま編集し、左側にグラフを描きます。

現在は **v1.0**。もとの仕様の機能がすべて動きます。

- 陽関数・陰関数・不等式（`cos x ≥ 1` のような解が線しかない式も区間演算で正しく描く）
- 関数・数列・点列・関数列（添字は列の番号。`b_n = 1, 2, …, 10` のように項を並べても書ける）、複数の添字（`a_{n,m}`）、点の成分 `p_1`、条件分岐（選ばれない枝は計算しない）、再帰
- `where` / `for`（`Shift+Enter` で式の中を改行して書ける）
- n 次元の点と点の計算（和・定数倍・内積・長さ・成分）、`for 0 ≤ t ≤ 1` による媒介変数表示
- ∑・∏・∫（数値積分）・d/dx と f′（数値微分）・二項係数・床関数などの数学記号
- 色マッピング（RGB / HSV / HSL / 単色濃淡 / グレースケール。定数・t の式も含め行の下のプルダウンで切り替え、GPU / CPU 対応）
- 複素数（`i`、四則演算・累乗・exp・ln・√・三角関数・|z|・Re・Im・arg・共役）。領域彩色で描ける
- 時間 `t` のアニメーションと音（数式を行の下のプルダウンで「音」として解釈）
- ファイル分割と `import`、編集できる標準ライブラリ
- 計算の重さの表示、Web Worker での描画（重い式でも操作が止まらない）、タイムラプス、画像（PNG / CMYK TIFF）・動画（MP4 音つき / GIF）の書き出し、CMYK の色で表示するモード、オフライン
- 行ごとのスタイル（色・線の太さと種類・塗り・点の形）、コメントの行とフォルダー、グラフの表示設定（格子・軸・背景）、t のキーボード操作、使える式をまとめたサンプル

同じ式で 3 次元の図形（曲面 z = f(x, y)・点・空間曲線）を描く **photon3D**（`3d.html`）もあります（[docs/photon3d.md](docs/photon3d.md)）。

## 起動

```bash
npm install
npm run dev
```

ブラウザで http://localhost:5173 を開きます（photon3D は http://localhost:5173/3d.html）。インターネット接続は不要です（数式フォントも同梱）。

## ドキュメント

| ファイル | 内容 |
| --- | --- |
| [docs/usage.md](docs/usage.md) | 画面の見方と操作方法 |
| [docs/grammar.md](docs/grammar.md) | 式の書き方（すべての文法） |
| [docs/roadmap.md](docs/roadmap.md) | これを自分で作るために勉強すること・やることのロードマップ |
| [docs/techniques.md](docs/techniques.md) | 計算の工夫（区間演算・四分木・漸化式のループ・GPU・Worker など）の一覧 |
| [docs/photon3d.md](docs/photon3d.md) | photon3D（3 次元）で描けるもの・操作・しくみ |

## コマンド

| コマンド | 内容 |
| --- | --- |
| `npm run dev` | 開発サーバーを起動 |
| `npm test` | 単体テスト |
| `npm run build` | 型チェックして `dist/` に書き出し |
| `npm run preview` | 書き出した版を確認（オフライン対応はこちらで有効） |

## ソースの構成

読む順番に並べています。

```
src/
  engine/              数式エンジン（React に依存しない）
    lexer.ts           LaTeX → トークン
    parser.ts          トークン → 構文木（AST）。with / for / 添字 / 条件分岐
    ast.ts             構文木の型と、置き換え（substitute）
    builtins.ts        組み込み関数の定義表（sin, floor ...）
    interval.ts        区間演算
    compiler.ts        構文木 → JS の関数（数値版・区間版）。再帰・メモ化
    glsl.ts            構文木 → GLSL（GPU 用）
    program.ts         全行・全ファイルをまとめて分類・コンパイル
    renderer.ts        Canvas 2D での描画（陽関数・陰関数・点・色）
    gpu.ts             WebGL2 でシェーダーを動かす
    audio.ts           tone を Web Audio API で鳴らす
    style.ts           行のスタイルとグラフの表示設定
    color.ts           RGB → CMYK と、インクで刷った色の再現（ソフトプルーフ）
    complex.ts         複素数の計算・表示・領域彩色
    *.test.ts          テスト
  components/          画面部品（React）
    MathInput.tsx      MathLive の数式入力欄
    ExpressionList.tsx 右側の式の一覧
    FileTabs.tsx       ファイルのタブ
    GraphCanvas.tsx    左側のグラフ（ドラッグ・ズーム）
    MetaPanel.tsx      左下のメタ情報（計算量の内訳・設定・書き出し）
    PlayBar.tsx        グラフの下の再生バー
    StatusBar.tsx      いちばん下のステータスバー
    Timelapse.tsx      作業記録の再生
    StylePopover.tsx   行のスタイルのメニュー
    Splitter.tsx       パネルの境目（ドラッグで大きさを変える）
    ExportDialog.tsx   画像・動画・タイムラプスの書き出し画面
  App.tsx              全体の状態とレイアウト
  render.worker.ts     描画用の Web Worker（Worker の中でプログラムを組み立てて描く）
  renderProtocol.ts    Worker とやりとりするメッセージの型
  project.ts           保存・読み込み・標準ライブラリの初期内容
  exporters.ts         PNG / CMYK TIFF の書き出し
  undo.ts              元に戻す / やり直しの履歴
  samples.ts           使える式をまとめたサンプルのファイル（フォルダーとコメントつき）
  video.ts             MP4（WebCodecs + mp4-muxer）・GIF（gifenc）の書き出しと、音のオフライン合成
  usePrefersDark.ts    OS の明るい / 暗い画面の設定
  space/               photon3D（3d.html から開く 3 次元版）
    SpaceApp.tsx       全体の状態とレイアウト
    SpaceCanvas.tsx    3 次元のグラフ（ドラッグで回転・ホイールで拡大）
    scene.ts           プログラム → 描く図形
    geometry.ts        カメラの行列・曲面の網目・曲線の分割
    renderer3d.ts      WebGL2 での描画
public/
  sw.js                オフライン用の Service Worker
```
