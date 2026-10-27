# ロードマップ — photon を自分で作るには

photon は「小さなプログラミング言語」と「グラフィックス」と「音」を組み合わせたものです。
一度に全部は大変なので、**動くものを少しずつ大きくする**順番で並べました。

各ステップは「学ぶこと → 作るもの → できたかの確認」の順に書いています。
v1.0 のコードがすでにあるので、**読んで → 少し改造して → 次の機能を自分で足す** のが一番の近道です。

```
Step 0  道具をそろえる               TypeScript / React / Git
Step 1  式を読む                     字句解析・構文解析・AST        ← v0.1
Step 2  式を計算して描く              評価器・Canvas・座標変換        ← v0.1
Step 3  描けない式を描く              陰関数・不等式・区間演算        ← v0.2
Step 4  言語らしくする                条件分岐・遅延評価・再帰・with・数列  ← v1.0
Step 5  GPU で塗る                    WebGL・GLSL・色マッピング      ← v1.0
Step 6  音を鳴らす                    Web Audio API                  ← v1.0
Step 7  道具として仕上げる             ファイル分割・オフライン・タイムラプス・CMYK  ← v1.0
```

---

## Step 0. 道具をそろえる

**学ぶこと**

- **TypeScript**: 型、`interface`、ユニオン型（`type Node = A | B`）、`switch` による分岐。photon の AST はユニオン型そのものです。
- **React の基本**: コンポーネント、`useState`、`useEffect`、`useRef`、`useMemo`。特に「React が管理しない部品（Canvas、MathLive）を `useRef` + `useEffect` で扱う」パターン。
- **Git**: こまめにコミットして、壊したら戻せるようにする。
- **Vite / npm**: `npm run dev` で何が起きているか。

**教材**

- TypeScript 公式ハンドブック（日本語訳あり: サバイバル TypeScript も読みやすい）
- React 公式ドキュメント（react.dev、日本語あり）の「Learn」を一通り

**確認**: photon の [App.tsx](../src/App.tsx) を読んで、「式を1行追加したとき、どの state がどう変わって画面が更新されるか」を説明できる。

---

## Step 1. 式を読む（字句解析・構文解析）

photon の心臓部です。**文字列 → トークン → 構文木（AST）** の流れを理解します。

**学ぶこと**

- **字句解析（lexer）**: `\frac{1}{2}x` を `[cmd:frac, {, 1, }, {, 2, }, id:x]` に分ける。
- **再帰下降構文解析（parser）**: 優先順位ごとに関数を分ける（`expr → term → unary → power → primary`）。
- **AST**: `2x+1` が `+(*(2, x), 1)` という木になる。
- **EBNF**: 文法を形式的に書く方法（[grammar.md](grammar.md) の 1.5 節）。
- **曖昧さの解決**: `a(x+1)` は関数呼び出しか掛け算か？ → photon は「定義を全部集めてから決める」。

**教材**

- 『Crafting Interpreters』（Robert Nystrom、Web で無料公開）の前半。**一番おすすめ**。
- 『低レイヤを知りたい人のための C コンパイラ作成入門』（植山類、Web で無料）の再帰下降構文解析の章。
- Pratt パーサー（演算子の優先順位を表で扱う方法）。式の種類が増えたら検討。

**作るもの（練習問題）**

1. [lexer.ts](../src/engine/lexer.ts) と [parser.ts](../src/engine/parser.ts) を読み、テスト [engine.test.ts](../src/engine/engine.test.ts) に自分でケースを足す。
2. `mod` を `a \bmod b` とも書けるようにする。
3. `\{条件: 値, それ以外\}` をパースできるようにする（Step 4 の準備）。
4. エラーメッセージに「何文字目か」を出す。

**確認**: 新しい演算子を1つ、テスト付きで追加できる。

---

## Step 2. 式を計算して描く

**学ぶこと**

- **木をたどる評価（tree-walking interpreter）** と、**クロージャへのコンパイル**（photon の方式）の違いと速度差。
- **座標変換**: 数学座標 ↔ 画面座標（`px = w/2 + (x − cx)·scale`）。ズームで「カーソル位置を動かさない」ための式。
- **Canvas 2D API**: `beginPath / moveTo / lineTo / stroke`、`devicePixelRatio` での高解像度対応。
- **サンプリング**: 何ピクセルごとに計算するか。漸近線（tan x）で線を切る判定。
- **浮動小数点数（IEEE 754）**: `0.1 + 0.2 ≠ 0.3`、NaN、Infinity、丸め誤差、ulp。**Step 3 の前提知識**。

**教材**

- MDN の Canvas チュートリアル
- 「What Every Computer Scientist Should Know About Floating-Point Arithmetic」（Goldberg、少し難しい。最初は概要だけ）

**作るもの**

1. [renderer.ts](../src/engine/renderer.ts) の格子の描き方を変えてみる。
2. **適応的サンプリング**: 曲線が急に曲がる所だけ細かく計算する（再帰的に区間を2分割）。
3. カーソル位置の座標をメタ情報に出す。
4. **計算量の評価**を賢くする: 今は「評価回数 × 静的なコスト」。実測（`performance.now()`）との差を出してみる。

**確認**: `sin(1/x)` のような原点付近で激しく振動する関数を、なるべく正しく描ける。

---

## Step 3. 描けない式を描く（陰関数・不等式・区間演算）

Desmos との一番大きな差別化ポイント（`cos x ≥ 1` を正しく描く）はここです。

**学ぶこと**

- **陰関数の描画**: `F(x, y) = 0` を、格子の各セルで符号を調べて線を引く（**マーチングスクエア法**）。
- **不等式**: 各ピクセルで条件を調べて塗る。
- **区間演算（interval arithmetic）**: 数ではなく「区間 [a, b]」で計算する。
  例: x ∈ [0, 0.1] のとき cos x ∈ [0.995, 1]。これで「このセルの中に `cos x ≥ 1` を満たす点が**あるかもしれない / 絶対にない / 必ずある**」がわかる。
- **四分木による細分化**: 「あるかもしれない」セルだけ4分割して調べ直す。
- **丸め方向の制御**: 区間の端を外側に丸めて、計算誤差で解を見落とさないようにする。

**教材**

- Jeff Tupper「Reliable Two-Dimensional Graphing Methods for Mathematical Formulae with Two Free Variables」（SIGGRAPH 2001）。**GrafEq の論文で、まさにこの問題の解き方**。
- マーチングスクエア法の解説記事（"marching squares" で検索）
- 区間演算の入門（"interval arithmetic" の Wikipedia から）

**作るもの**

1. マーチングスクエアで `x^2 + y^2 = 1` を描く（まず区間演算なしで）。
2. 不等式 `y > sin x` をピクセル単位で塗る。
3. `Interval` 型を作り、`+ − × ÷ sin cos` を区間版で実装する。
4. 区間演算 + 四分木で `cos x ≥ 1`、`y = x` かつ `x = y`（一致する線）を描く。

**確認**: `cos x ≥ 1` で x = 2kπ の縦線が描ける。`sin(x)^2 + cos(x)^2 = 1` で平面全体が塗られる。

**photon v0.2 での実装（読むときの順番）**

1. [interval.ts](../src/engine/interval.ts) — `Iv` 型（`lo`, `hi` に加えて定義域 `def` と連続性 `cont`）、外向き丸め（`down` / `up`）、`sin` / `cos` の頂点の扱い。
2. [interval.test.ts](../src/engine/interval.test.ts) — 「区間の中の点の値が、必ず計算した区間に入るか」を確かめるテスト。区間演算のテストの基本形です。
3. [program.ts](../src/engine/program.ts) の `compileInterval` — 通常のコンパイラと同じ形で、計算だけを区間版に置き換えている。
4. [renderer.ts](../src/engine/renderer.ts) の `judge` と `drawImplicit` — 四分木で分割し、決まらないマスを「誤差の範囲内で成り立つ」として描く。

改造の練習:

- （実装済み）「決まらないマス」の中だけマーチングスクエアで滑らかな線を引き、符号が変わらないマスは数値から距離を見積もって接する解だけを点で描く（`drawImplicit` の `finest` と `touch`）。最初は区間演算で 1/8 まで細分化していたが、f(8x) のように見積もりが広い式では絞り込めず、重いうえに画面全体が「かもしれない」になったため変えた。
- 区間演算は `x - x` を 0 ではなく `[-w, w]` と計算してしまう（**依存性問題**）。アフィン演算（affine arithmetic）を調べて、精度を上げてみる。
- （実装済み）描画を Web Worker に移して、重い式でも画面が固まらないようにする（`src/render.worker.ts`）。

---

## Step 4. 言語らしくする（条件分岐・遅延評価・再帰・数列）

**学ぶこと**

- **遅延評価**: `{条件: A, B}` で、選ばれなかった方を計算しない。クロージャで自然に書ける（`cond() ? a() : b()`）。
- **再帰と停止**: 呼び出しの深さを数えて、上限を超えたらエラー。
- **メモ化**: 数列 `a_n = a_{n-1} + a_{n-2}` は素直に再帰すると指数時間。計算済みの値を覚える。
- **スコープ**: `with S = nm` の S はその式の中だけで有効。環境（変数名 → 値）を入れ子にする。
- **添字の引数化**: 「立体はラベル、斜体は変数」という規則（[grammar.md](grammar.md) 6章）。
- **静的解析**: 式が x, y のどちらに依存するか（photon の `dependencies()`）。依存しない部分は1回だけ計算して使い回す（**定数畳み込み**）。

**教材**

- 『Crafting Interpreters』の後半（関数、クロージャ、スコープ）
- 『計算機プログラムの構造と解釈（SICP）』の遅延評価の章（余力があれば）

**作るもの**

1. 条件分岐（遅延評価つき）
2. `with`
3. 数列・関数列・複数添字（メモ化つき）
4. `for k = [1...5]`
5. 点の計算と媒介変数表示 `(cos t, sin t) for 0 ≤ t ≤ 2π`
6. ∑・∏（ループ）、∫（数値積分: シンプソンの公式）、d/dx（数値微分: 中心差分）

**確認**: もとの仕様の例（`f_{p(n),(m)}(x, y) = …` with `S = nm`）が動き、無限再帰はエラーになる。

**photon v1.0 での実装（読むときの順番）**

1. [ast.ts](../src/engine/ast.ts) — `piecewise`（条件分岐）、`apply` の `sub`（添字の引数）、`tuple`（点）、`substitute`（with・for の置き換え）。
2. [parser.ts](../src/engine/parser.ts) — `markKeywords`（w・i・t・h の並びをキーワードにする）、`piecewise`、`subscript`（先頭のローマン体は下付き文字、それ以外はインデックス）、`list`（`[1...5]`）。
3. [compiler.ts](../src/engine/compiler.ts) — `fnEntry`（再帰のための「中身が後から入る入れ物」、深さの上限、メモ化）、`piecewise` の遅延評価、区間版の条件分岐（`union`）。
4. [program.ts](../src/engine/program.ts) — `parseRows`（行頭 with/for の行を前の行につなげる）、`applyWith`、`collectDefinition`（一般項と初期値を1つの数列にまとめる）、`expandFor`。

改造の練習:

- 今の `with` は式の中に**そのまま埋め込む**ので、同じ S を2回使うと2回計算する。一度だけ計算して使い回す（共通部分式の削除）。
- 再帰の深さは JS のスタックで制限される。ループに書き換える方法（末尾呼び出しの除去、トランポリン）を調べる。

---

## Step 5. GPU で塗る（シェーダー）

**学ぶこと**

- **GPU の考え方**: 全ピクセルで同じプログラムを並列に動かす。
- **WebGL2 と GLSL**: 頂点シェーダー・フラグメントシェーダー、uniform（表示範囲などを渡す）。
- **AST → GLSL のコード生成**: photon の構文木から `float f(float x, float y) { return sin(x*y); }` という文字列を作る。CPU 用のコンパイラ（クロージャ）と同じ構造で、出力先が違うだけ。
- **GPU の精度**: GPU は 32bit 浮動小数点が基本。ズームすると粗くなる問題と対策。
- **色空間**: R² → R³ を RGB にするか HSV にするか。値の範囲を [0, 1] に押し込む方法。
- （発展）**WebGPU**: より新しい API。計算シェーダーで区間演算も GPU でできる。

**教材**

- 『The Book of Shaders』（Web で無料、日本語訳あり）。**関数アートとの相性が最高**。
- WebGL2 Fundamentals（Web で無料、日本語あり）
- Shadertoy で他の人の作品を読む

**作るもの**

1. 画面いっぱいの四角形に、固定のシェーダーで `sin(x*y)` の濃淡を描く。
2. AST → GLSL のコード生成を作る。
3. `color(x, y) = (r, g, b)` の行を GPU で描く。
4. メタ情報の「モード」で CPU / GPU を切り替える。

**確認**: 色マッピングがドラッグ中も滑らかに（60fps で）動く。

**photon v1.0 での実装**

- [glsl.ts](../src/engine/glsl.ts) — 構文木 → GLSL。CPU のコンパイラと同じ `switch` の形。再帰は `GlslUnsupported` で CPU に切り替える。
- [gpu.ts](../src/engine/gpu.ts) — WebGL2 の最小構成（四角形1枚 + フラグメントシェーダー）。
- [renderer.ts](../src/engine/renderer.ts) の `drawFields` / `drawFieldsCpu` / `fieldColor` — GPU と CPU で同じ色の決め方。

改造の練習:

- 生成された GLSL を画面に表示する（デバッグ用）。
- 拡大すると粗くなる問題を、中心からの差分だけを GPU に渡す方法で改善する（double-float、"emulated double precision" で検索）。
- 陰関数・不等式の区間演算も GPU でやる（WebGPU の計算シェーダー）。

---

## Step 6. 音を鳴らす

**学ぶこと**

- **Web Audio API**: `AudioContext`、`OscillatorNode`（決まった波形）、`GainNode`（音量）。
- **AudioWorklet**: 1サンプルごとに自分で計算した値を鳴らす。`tone(f(t), b)` で周波数を式で変えるにはこれ。
- **音の基礎**: 周波数と音程（A4 = 440Hz、半音 = 2^(1/12) 倍）、サンプリング周波数（44100Hz）、位相の積分（周波数を変えてもプツッと鳴らない方法）。
- **時間変数 t**: グラフ側のアニメーションと音を同じ t で同期させる。

**教材**

- MDN の Web Audio API ガイド
- 「位相の積分」で FM 合成の解説を探す

**作るもの**

1. `tone(440, 0.5)` で鳴らす / 止めるボタン。
2. 周波数を式で変える（AudioWorklet）。
3. 再生ボタンで t を進め、グラフのアニメーションと同期。

**確認**: `tone(440 + 100sin(2πt), 0.3)` でサイレンのような音が途切れずに鳴る。

**photon v1.0 での実装**

- [audio.ts](../src/engine/audio.ts) — tone ごとに `OscillatorNode` を1つ作り、毎フレーム `setTargetAtTime` で周波数と音量を目標値へ近づける（AudioWorklet は使わない簡単な方式）。
- [App.tsx](../src/App.tsx) の再生ループ — `requestAnimationFrame` で t を進め、`clock.t`（コンパイル済みの式が直接読む値）を更新する。

改造の練習:

- 今の方式は1フレーム（約 16ms）ごとにしか値が変わらないので、速い変化（FM 合成など）は表現できない。
  式を JS のソースコードに変換して AudioWorklet で1サンプルごとに計算する方式に挑戦する。
- 波形を選べるようにする（`tone(f, b, \mathrm{square})` など）。

---

## Step 7. 道具として仕上げる

| 機能 | 学ぶこと |
| --- | --- |
| **ファイル分割・import** | File System Access API（フォルダをそのまま開く）、モジュールの依存関係と循環 import の検出 |
| **組み込み関数の定義ファイル** | 組み込み関数を photon 自身の言語で書けるようにする（`builtins.ts` の一部を `.photon` ファイルへ） |
| **オフライン対応** | PWA（Service Worker、`vite-plugin-pwa`）。さらにデスクトップアプリにするなら **Tauri** |
| **作業のタイムラプス** | 編集履歴を「時刻 + 全行の状態」で記録し、コマ送りで再生。Canvas を `MediaRecorder` で動画にする |
| **CMYK 出力** | 色空間と色管理（ICC プロファイル）。ブラウザは RGB しか扱えないので、PDF や TIFF に CMYK で書き出すライブラリを調べる |
| **エクスポート** | PNG / SVG 書き出し。SVG は線をベクターとして出せるので印刷向き |

**photon v1.0 での実装**

| 機能 | ファイル | 方式と、まだ足りないところ |
| --- | --- | --- |
| ファイル分割・import | [program.ts](../src/engine/program.ts) の `buildProgram` | プロジェクト内のタブ。import をたどって定義だけ読み込み、循環を検出。フォルダの `.photon` ファイルを直接開くのは未実装（File System Access API） |
| 標準ライブラリ | [project.ts](../src/project.ts) の `PRELUDE_ROWS` | photon の式で書かれたファイル。どこからでも自動で読み込まれ、編集できる |
| オフライン | [public/sw.js](../public/sw.js) | 一度開いたファイルをキャッシュする最小の Service Worker。デスクトップアプリ化（Tauri）は未実装 |
| タイムラプス | [Timelapse.tsx](../src/components/Timelapse.tsx) | 編集が止まるたびに全行を記録。再生は各コマが描き終わるのを待ってから進み、最後に余韻をとる。動画は1コマずつ描いて MP4 / GIF に |
| 動画 | [video.ts](../src/video.ts) | WebCodecs（`VideoEncoder` / `AudioEncoder`）で圧縮し `mp4-muxer` で MP4 に。GIF は `gifenc`。音は tone を1サンプルずつ計算（位相を積分して周波数の変化をつなぐ） |
| CMYK | [exporters.ts](../src/exporters.ts)・[color.ts](../src/engine/color.ts) | 非圧縮 TIFF を自分で組み立てる。画面は「インクを掛け合わせた色」で近似表示（ソフトプルーフ）。RGB → CMYK は単純な式で、ICC プロファイルによる色管理はしていない |
| PNG | [exporters.ts](../src/exporters.ts) | 範囲と大きさを指定して描き直して保存。SVG は未実装 |

---

## 進め方のコツ

1. **毎回テストを書く**: パーサーは壊れやすいので、[engine.test.ts](../src/engine/engine.test.ts) にケースを足してから直す。
2. **小さく出す**: 1ステップを1〜2週間で。全部の機能を同時に作らない。
3. **Desmos と比べる**: 同じ式を Desmos と photon の両方に打って、違いを観察する。
4. **作品を作る**: 機能を足すたびに、それを使った関数アートを1枚作る。足りない機能が自然にわかる。
5. **わからないことはメモ**: 「なぜこう動くのか」をこのリポジトリの `docs/` に書き足していく。

## 次にやること

もとの仕様の機能は v1.0 ですべて動くようになりました。ここからは質を上げる段階です。

- [x] 陰関数と不等式の塗り（区間演算 + 四分木）— v0.2
- [x] 条件分岐・遅延評価・再帰・with・for・数列・関数列・点・媒介変数表示 — v1.0
- [x] 色マッピング（CPU / GPU）・軸の指定・音・ファイル分割・標準ライブラリ・オフライン・タイムラプス・CMYK — v1.0
- [x] 陰関数の線を滑らかにする（マーチングスクエアとの併用）
- [x] 描画を Web Worker に移す（重い式でも画面が固まらないように）
- [ ] 未定義の変数にスライダーを出す（Desmos と同じ）
- [x] 動画（MP4 / GIF）の書き出しと、音のオフライン合成
- [ ] 再生中の音も AudioWorklet で1サンプルごとに計算する
- [ ] SVG 書き出し、ICC プロファイルを使った CMYK 変換
- [ ] フォルダの `.photon` ファイルを直接開く・保存する、Tauri でデスクトップアプリ化
