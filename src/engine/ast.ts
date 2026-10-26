// 構文木（AST）の型。パーサーが作り、解析・コンパイルが読む。

export type CmpOp = '=' | '<' | '>' | '<=' | '>=' | '!=';

// 比較の連鎖。a < b <= c は items = [a, b, c], ops = ['<', '<=']
export interface Cond {
  items: Node[];
  ops: CmpOp[];
}

export type Node =
  | { k: 'num'; v: number }
  | { k: 'var'; name: string }
  | { k: 'bin'; op: '+' | '-' | '*' | '/' | '^'; a: Node; b: Node }
  | { k: 'neg'; a: Node }
  // 組み込み関数の呼び出し（sin, sqrt ...）
  | { k: 'call'; name: string; args: Node[] }
  // f(x)、a_{n}、f_{n}(x) の形。
  //   sub:  添字の引数（なければ null）
  //   args: 括弧の引数（なければ null）
  // f がユーザー定義関数なら呼び出し、そうでなければ f*(x) の掛け算になる。
  // どちらになるかは定義を全部集めてからでないと決まらないので、パース時点では保留しておく。
  | { k: 'apply'; name: string; sub: Node[] | null; args: Node[] | null }
  // 条件分岐 {c1: v1, c2: v2, それ以外}。条件だけの {c} は「満たせば 1、満たさなければ未定義」
  | { k: 'piecewise'; branches: { cond: Cond; value: Node }[]; otherwise: Node | null }
  // 点・組 (a, b, c)。後ろに {0 <= t <= 1} のような制限がつくことがある
  | { k: 'tuple'; items: Node[]; restrict: Cond | null };

// for k = [1...5] の右辺
export interface ListSpec {
  items: Node[];
  // [a ... b] や [a, b ... c] の形なら、items の最後の手前に「...」がある
  dotsAt: number | null;
}

export type Statement =
  | {
      kind: 'expr';
      // 最上位の比較の連鎖。比較がなければ items は1つで ops は空
      items: Node[];
      ops: CmpOp[];
      withs: { name: string; value: Node }[];
      fors: { name: string; list: ListSpec }[];
    }
  | { kind: 'import'; file: string }
  // 行頭が with / for の行は、前の行の続きとして扱う
  | { kind: 'continuation' };

export const num = (v: number): Node => ({ k: 'num', v });
export const bin = (op: '+' | '-' | '*' | '/' | '^', a: Node, b: Node): Node => ({ k: 'bin', op, a, b });

// 子ノードをたどる（読み取り専用の走査用）
export function children(n: Node): Node[] {
  switch (n.k) {
    case 'num':
    case 'var':
      return [];
    case 'bin':
      return [n.a, n.b];
    case 'neg':
      return [n.a];
    case 'call':
      return n.args;
    case 'apply':
      return [...(n.sub ?? []), ...(n.args ?? [])];
    case 'piecewise':
      return [
        ...n.branches.flatMap((b) => [...b.cond.items, b.value]),
        ...(n.otherwise ? [n.otherwise] : []),
      ];
    case 'tuple':
      return [...n.items, ...(n.restrict ? n.restrict.items : [])];
  }
}

// 変数を置き換えた新しい木を作る（with や for で使う）。
// shadow に含まれる名前（関数の引数など）は置き換えない。
export function substitute(n: Node, map: Map<string, Node>, shadow: string[] = []): Node {
  const s = (c: Node) => substitute(c, map, shadow);
  const sc = (c: Cond): Cond => ({ items: c.items.map(s), ops: c.ops });
  switch (n.k) {
    case 'num':
      return n;
    case 'var':
      return map.has(n.name) && !shadow.includes(n.name) ? map.get(n.name)! : n;
    case 'bin':
      return { ...n, a: s(n.a), b: s(n.b) };
    case 'neg':
      return { ...n, a: s(n.a) };
    case 'call':
      return { ...n, args: n.args.map(s) };
    case 'apply':
      return { ...n, sub: n.sub?.map(s) ?? null, args: n.args?.map(s) ?? null };
    case 'piecewise':
      return {
        ...n,
        branches: n.branches.map((b) => ({ cond: sc(b.cond), value: s(b.value) })),
        otherwise: n.otherwise ? s(n.otherwise) : null,
      };
    case 'tuple':
      return { ...n, items: n.items.map(s), restrict: n.restrict ? sc(n.restrict) : null };
  }
}

// 関数・数列の内部名。a_{n} は "a_{1}"（添字1つの a）、f(x) は "f"
export const fnKey = (name: string, subCount: number) => (subCount > 0 ? `${name}_{${subCount}}` : name);
