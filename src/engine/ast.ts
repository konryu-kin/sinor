// 構文木（AST）の型。パーサーが作り、解析・コンパイルが読む。

export type Node =
  | { k: 'num'; v: number }
  | { k: 'var'; name: string }
  | { k: 'bin'; op: '+' | '-' | '*' | '/' | '^'; a: Node; b: Node }
  | { k: 'neg'; a: Node }
  // 組み込み関数の呼び出し（sin, sqrt ...）
  | { k: 'call'; name: string; args: Node[] }
  // f(x) の形。f がユーザー定義関数なら呼び出し、そうでなければ f*(x) の掛け算になる。
  // どちらになるかは定義を全部集めてからでないと決まらないので、パース時点では保留しておく。
  | { k: 'apply'; name: string; args: Node[] };

export type RelOp = '=' | '<' | '>' | '<=' | '>=';

export interface Statement {
  lhs: Node;
  op?: RelOp;
  rhs?: Node;
}

export const num = (v: number): Node => ({ k: 'num', v });
export const bin = (op: '+' | '-' | '*' | '/' | '^', a: Node, b: Node): Node => ({ k: 'bin', op, a, b });
