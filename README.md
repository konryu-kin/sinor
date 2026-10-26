# photon

関数アートのためのレンダリングエンジン。Desmos のように数式をそのまま編集し、左側にグラフを描きます。

現在は **v0.2**: 陽関数・関数と変数の定義に加えて、陰関数と不等式を区間演算で描けます（`cos x ≥ 1` のような解が線しかない式も含む）。
音・シェーダー・条件分岐・数列などは [docs/roadmap.md](docs/roadmap.md) の順に追加していく予定です。

## 起動

```bash
npm install
npm run dev
```

ブラウザで http://localhost:5173 を開きます。インターネット接続は不要です（数式フォントも同梱）。

## ドキュメント

| ファイル | 内容 |
| --- | --- |
| [docs/usage.md](docs/usage.md) | 画面の見方と操作方法 |
| [docs/grammar.md](docs/grammar.md) | 式の書き方（今使える文法と、予定している文法） |
| [docs/roadmap.md](docs/roadmap.md) | これを自分で作るために勉強すること・やることのロードマップ |

## コマンド

| コマンド | 内容 |
| --- | --- |
| `npm run dev` | 開発サーバーを起動 |
| `npm test` | エンジンの単体テスト |
| `npm run build` | 型チェックして `dist/` に書き出し |

## ソースの構成

読む順番に並べています。

```
src/
  engine/              数式エンジン（React に依存しない）
    lexer.ts           LaTeX → トークン
    parser.ts          トークン → 構文木（AST）
    ast.ts             構文木の型
    builtins.ts        組み込み関数の定義表（sin, floor ...）
    program.ts         全行をまとめて分類・コンパイル
    renderer.ts        Canvas 2D での描画
    engine.test.ts     テスト
  components/          画面部品（React）
    MathInput.tsx      MathLive の数式入力欄
    ExpressionList.tsx 右側の式の一覧
    GraphCanvas.tsx    左側のグラフ（ドラッグ・ズーム）
    MetaPanel.tsx      左下のメタ情報
  App.tsx              全体の状態とレイアウト
  project.ts           保存・読み込み
```
