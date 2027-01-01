# sinor
sinor, サイナーは**関数アートのための**、自由度の高いレンダリングエンジンを目指して作られています。

今まで純粋に関数アートのために作られたエンジンを見かけなかったので、自分にとっての関数アートに沿うように作ってみました。既存の関数電卓アプリよりも書ける記法を多くして自由度を上げ、数学っぽさのないアプリ独自の記法はできるだけ減らしました。

将来的にもっとコンパクトでプロジェクトの共有が容易な`sinor-mini`を制作予定です。

## ざっくりとした説明
詳しくはsinor内の`タブを追加 > サンプル/サンプル3D`からサンプルを見てください（今AIに作らせたまんまで分かりづらいかもですが）
### 「関数」アート制作のために
式の「数学っぽさ」を保ちたい！

数式入力欄で扱えるのは関数や変数などの定義と、方程式、数と点です。Desmosに慣れている方は色関数になじみがあると思いますが、sinorでは色関数を使わずに直接点をsinorが色に解釈します。解釈を文法に持ち込ませずにUIで設定するようにすると数式入力欄は純粋に数学っぽい表現に保てるのでは？ というのがsinorのコンセプトです。

画像や動画、音声のインポートを関数としてインポートするため、画像も数学っぽさを保ちつつ、さらに自由度高く扱うことができます。

### 関数「アート」制作のために
綺麗なグラフィックを作れてほしい！

描画モードを変更できたり（通常/加算/乗算/スクリーン/差の絶対値の5つ）、3Dでは陰影の表現も調整できたりして表現力がかなり高いです。

書き出し機能を充実させていて、作った作品を高精度で書き出せたりします。実は音も出せるのですが、音も書きだすときに計算しながら書きだすので、計算が重い作品でも途切れたりはしないはずです。

### 他のこだわり
タイムラプスが撮れて（自動で履歴が保存されます）、作業経過を見返したり動画にして書き出せたりします。結構おもろい。

描画上限みたいな部分を自分で設定でき、これまでツール側が勝手に設定していたトレードオフ（描画精度/速度など）を自分で設定できるようにしています。なんか点は10^6個出せるらしいです、おもろ。

### 残念なところ
数学っぽさを保つために、これまで簡単に書けていた一部表現は難易度が上がっています（特に媒介変数の塗りつぶしや、Desmosにおけるアクションなどのプログラミング的な操作）。これはしょうがない気がしていて、むしろこれらの再現はこれまで開拓されていない分野であると思うので今後発展していくのかもしれません、楽しみ。

作者は英語ができないので英語版はありません。

（大体）geminiによる説明
---
関数アートのための 2D / 3D レンダリングエンジン。数式をそのまま編集し、左側にグラフを描きます。

- 陽関数・陰関数・不等式（`cos x ≥ 1` のような解が線しかない式も区間演算で正しく描く）
- 関数・高階関数（`\mapsto`・`\circ`）・数列・点列・関数列・複数の添字（`a_{n,m}`）・条件分岐（`\begin{cases}`）・再帰
- 固定サイズ行列（`\begin{pmatrix}` / `\begin{bmatrix}`、積・転置 `A^\top`・逆行列・行列式・トレース・GPU `mat2`/`mat3`/`mat4` 実行）
- 1 階 ODE（常微分方程式。連立・タプル・複素数・行列対応、同時 RK4 ＋軌道キャッシュ）
- 因果的入力信号（FRP: `pointer(t)`・`pressed(t)`・`clickCount(t)`・`clickTime(n)`・`clickPos(n)`。録画テープ方式で決定的リプレイ・操作モード自動切替）
- `where` / `for`（`Shift+Enter` で式の中を改行して書ける）
- n 次元の点と点の計算（和・定数倍・内積・長さ・明示的な分解 `(p_x, p_y) = P`）、`for 0 ≤ s ≤ 1` による媒介変数表示・多変数領域塗り
- ∑・∏・∫（数値積分）・`\frac{d}{dx}`（記号 / 数値微分）・二項係数・床関数などの数学記号
- 色マッピング（RGB / HSV / HSL / 単色濃淡 / グレースケール。定数・t の式も含め行の下のプルダウンで切り替え、GPU / CPU 対応）
- 複素数（`i`、四則演算・累乗・exp・ln・√・三角関数・|z|・Re・Im・arg・共役）。領域彩色で描ける
- 時間 `t` のアニメーションと音（数式を行の下のプルダウンで「音」として解釈）
- ファイル分割と `import`（定義・別タブ出力・画像/音声/動画・ポインター入力）、`export`（カメラ・背景色等の外部制御）、編集できる標準ライブラリ
- 2D / 3D タブ統合（3D 陰関数・不等式・ボリューム・AO・シャドウ・大量点群 GPU 描画）
- Web Worker での描画、タイムラプス、画像（PNG / SVG / CMYK TIFF）・動画（MP4 音つき / GIF / 連番 PNG）の書き出し、CMYK 表示モード、オフライン対応

> ブラウザ上で重い式や大きな計算上限を設定すると、タブが重くなる場合があります。

## 起動

```bash
npm install
npm run dev
```

ブラウザで http://localhost:5173 を開きます（インターネット接続は不要です。数式フォントも同梱）。タブ右上の `2D` / `3D` バッジで次元を切り替えられます。

## ドキュメント

| ファイル | 内容 |
| --- | --- |
| [docs/usage.md](docs/usage.md) | 画面の見方と操作方法 |
| [docs/grammar.md](docs/grammar.md) | 式の書き方（すべての文法） |
| [docs/techniques.md](docs/techniques.md) | 計算の工夫（区間演算・四分木・漸化式のループ・GPU・Worker など）の一覧 |
| [docs/2d-limits.md](docs/2d-limits.md) / [docs/3d-limits.md](docs/3d-limits.md) | 2D / 3D 描画の上限と仕様メモ |
| [docs/roadmap.md](docs/roadmap.md) | ロードマップ・設計メモ |

↑konryuが技術的なことを理解するために書かせたメモ書きなどが複数存在しています

## コマンド

| コマンド | 内容 |
| --- | --- |
| `npm run dev` | 開発サーバーを起動 |
| `npm test` | 単体テスト |
| `npm run build` | 型チェックして `dist/` に書き出し |
| `npm run preview` | 書き出した版を確認（オフライン対応はこちらで有効） |

## ソースの構成

```
src/
  engine/              数式エンジン（React に依存しない）
    lexer.ts           LaTeX → トークン
    parser.ts          トークン → 構文木（AST）。where / for / 添字 / 条件分岐 / 行列 / ラムダ
    ast.ts             構文木の型と置き換え（substitute）
    builtins.ts        組み込み関数の定義表（sin, floor ...）
    interval.ts        区間演算
    compiler.ts        構文木 → JS 関数（数値版・区間版）。再帰・メモ化・ODE・FRP 伝播
    optimize.ts        定数畳み込み・記号微分・CSE
    jsgen.ts           フラット JS コード生成
    glsl.ts            構文木 → GLSL（GPU 用、mat2/mat3/mat4 対応）
    higherOrder.ts     高階関数の単相化
    matrix.ts          固定サイズ行列演算
    ode.ts             1 階 ODE ソルバー（同時 RK4 ＋軌道キャッシュ）
    liveInput.ts       因果的ポインター入力（録画テープ・O(1) 差分同期）
    samplers.ts        外部サンプラー（画像・音声・動画・タブ出力・ライブ入力）
    program.ts         全行・全ファイルをまとめて分類・コンパイル
    renderer.ts        Canvas 2D 描画（陽関数・陰関数・点・色）
    gpu.ts             WebGL2 シェーダー・バッチ描画
    audio.ts           Web Audio API による音声合成
    style.ts           行のスタイルとグラフの表示設定
    color.ts           RGB → CMYK とソフトプルーフ
    complex.ts         複素数の計算・表示・領域彩色
    *.test.ts          テスト
  components/          画面部品（React）
    MathInput.tsx      MathLive の数式入力欄
    ExpressionList.tsx 右側の式の一覧
    ImportBar.tsx      import 欄（定義・タブ出力・ポインター入力・メディア）
    ExportBar.tsx      export 欄（カメラ・表示範囲・背景色等）
    FileTabs.tsx       ファイルのタブ（2D / 3D 切替）
    GraphCanvas.tsx    2D グラフ（ドラッグ・ズーム・入力モード）
    MetaPanel.tsx      左下のメタ情報（計算量の内訳・設定・書き出し）
    PlayBar.tsx        再生バー
    StatusBar.tsx      ステータスバー
    Timelapse.tsx      作業記録の再生
    StylePopover.tsx   行のスタイルメニュー
    Splitter.tsx       パネル境目のリサイズ
    ExportDialog.tsx   画像・動画・タイムラプスの書き出し画面
  space/               3D 描画（WebGL2）
    SpaceCanvas.tsx    3D グラフ（回転・パン・ズーム・ギズモ・入力モード）
    scene.ts           プログラム → 3D シーン
    geometry.ts        カメラ行列・曲面の網目・曲線の分割
    renderer3d.ts      WebGL2 描画（レイマーチング・AO・シャドウ・ボリューム・点群）
  App.tsx              全体の状態とレイアウト
  render.worker.ts     2D 描画用 Web Worker
  renderProtocol.ts    Worker メッセージ型
  project.ts           保存・読み込み・標準ライブラリの初期内容
  media.ts             メディアのデコード・IndexedDB 保存
  exporters.ts         PNG / SVG / CMYK TIFF 書き出し
  video.ts             MP4（WebCodecs + mp4-muxer）・GIF（gifenc）・連番 PNG 書き出し
  undo.ts              元に戻す / やり直し
  samples.ts           2D / 3D サンプル
  usePrefersDark.ts    OS テーマ検出
public/
  sw.js                オフライン用 Service Worker
```
