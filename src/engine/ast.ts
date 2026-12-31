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
  | { k: 'bin'; op: '+' | '-' | '*' | '/' | '^'; a: Node; b: Node; implicit?: true }
  | { k: 'neg'; a: Node }
  // 組み込み関数の呼び出し（sin, sqrt ...）
  | { k: 'call'; name: string; args: Node[] }
  // f(x)、a_{n}、f_{n}(x) の形。
  //   sub:    添字の要素（なければ null）
  //   subRaw: 添字の各要素の元の表記（ラベル解決用。式なら null）
  //   args:   括弧の引数（なければ null）
  // f がユーザー定義関数なら呼び出し、そうでなければ f*(x) の掛け算になる。
  // どちらになるかは定義を全部集めてからでないと決まらないので、パース時点では保留しておく。
  | { k: 'apply'; name: string; sub: Node[] | null; subRaw?: (string | null)[]; args: Node[] | null }
  // 条件分岐 {c1: v1, c2: v2, それ以外}。条件だけの {c} は「満たせば 1、満たさなければ未定義」
  | { k: 'piecewise'; branches: { cond: Cond; value: Node }[]; otherwise: Node | null }
  // 点・組 (a, b, c)
  | { k: 'tuple'; items: Node[] }
  // 点の成分 P.x（index = 0）、P.y（1）、P.z（2）、P.w（3）。
  // at があれば添字で取り出す成分（p_k の k、1 から数える。index は使わない）
  | { k: 'member'; a: Node; index: number; at?: Node }
  // ∑_{v=lo}^{hi} body、∏_{v=lo}^{hi} body（v は整数で lo から hi まで）
  | { k: 'bigop'; op: 'sum' | 'prod'; v: string; lo: Node; hi: Node; body: Node }
  // ∫_{lo}^{hi} body dv（数値積分）
  | { k: 'integral'; v: string; lo: Node; hi: Node; body: Node }
  // d/dv body（数値微分）。at があれば「v = at の位置での微分」で、v は body の中だけの変数。order があれば n 階微分
  | { k: 'deriv'; v: string; body: Node; at: Node | null; order?: Node }
  // 無名関数（x \mapsto x^2、(x, y) \mapsto ...）
  | { k: 'lambda'; params: string[]; body: Node }
  // 関数の合成（f \circ g）
  | { k: 'compose'; f: Node; g: Node }
  // 任意の式への関数適用（shift(f, 1)(x)、(f \circ g)(x)、(x \mapsto x^2)(3)）。関数でなければ暗黙の掛け算に戻す
  | { k: 'callExpr'; callee: Node; args: Node[] }
  // 固定サイズ行列（\begin{pmatrix} a & b \\ c & d \end{pmatrix} 等）
  | { k: 'matrix'; rows: Node[][] }
  // 転置（A^\top）。paren が true のときは明示的に括弧で囲まれていた式
  | { k: 'transpose'; a: Node; paren?: true }
  // 行列の成分参照（A_{i, j}、1 始まり）
  | { k: 'matIndex'; a: Node; row: Node; col: Node };

// for k = [1...5] の右辺
export interface ListSpec {
  items: Node[];
  // [a ... b] や [a, b ... c] の形なら、items の最後の手前に「...」がある
  dotsAt: number | null;
}

// for k = 1, 2, ..., 5（順序つきの列）、for 0 <= t <= 1（連続した範囲 = 媒介変数）、for x^2 < 1（定義域制限）
export type ForClause =
  | { kind: 'list'; name: string; list: ListSpec }
  | { kind: 'range'; name: string; lo: Node; hi: Node }
  | { kind: 'cond'; cond: Cond };

// 式に続く補足節（where / for の 1 段）。下の段が上の段を補足し、同じ段のカンマ区切りは並列・独立
export type Clause =
  | { kind: 'where'; defs: { name: string; value: Node }[] }
  | { kind: 'for'; items: ForClause[] };

export type Statement = {
  kind: 'expr';
  // 最上位の比較の連鎖。比較がなければ items は1つで ops は空
  items: Node[];
  ops: CmpOp[];
  clauses: Clause[];
  // 右辺がカンマで区切った列のとき（b_n = 1, 2, 3, ..., 10）。items[1] はその最初の項
  rhsList?: ListSpec;
};

export const num = (v: number): Node => ({ k: 'num', v });
export const bin = (op: '+' | '-' | '*' | '/' | '^', a: Node, b: Node): Node => ({ k: 'bin', op, a, b });

// 添字つき変数パターン（p_1, p_x など）の束縛キーを作る（例: "p_{1}", "p_{x}"）。該当しなければ null
export function subBindKey(n: Node): string | null {
  if (n.k !== 'apply' || !n.sub || n.sub.length === 0 || n.args) return null;
  const parts: string[] = [];
  for (let i = 0; i < n.sub.length; i++) {
    const raw = n.subRaw?.[i];
    if (raw) {
      parts.push(raw);
      continue;
    }
    const s = n.sub[i];
    if (s.k === 'num') parts.push(String(s.v));
    else if (s.k === 'var') parts.push(s.name);
    else return null;
  }
  return `${n.name}_{${parts.join(',')}}`;
}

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
      return n.items;
    case 'member':
      return n.at ? [n.a, n.at] : [n.a];
    case 'bigop':
    case 'integral':
      return [n.lo, n.hi, n.body];
    case 'deriv': {
      const out: Node[] = [];
      if (n.order) out.push(n.order);
      if (n.at) out.push(n.at);
      out.push(n.body);
      return out;
    }
    case 'lambda':
      return [n.body];
    case 'compose':
      return [n.f, n.g];
    case 'callExpr':
      return [n.callee, ...n.args];
    case 'matrix':
      return n.rows.flat();
    case 'transpose':
      return [n.a];
    case 'matIndex':
      return [n.a, n.row, n.col];
  }
}

// その式の中で新しく決まる変数（∑ の添字、∫ の積分変数など）
export function boundVar(n: Node): string | null {
  if (n.k === 'bigop' || n.k === 'integral') return n.v;
  if (n.k === 'deriv' && n.at) return n.v;
  return null;
}

// 変数を置き換えた新しい木を作る（where や for で使う）。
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
    case 'apply': {
      // where や関数引数の分解で定義した添字つき変数（p_1, p_x 等）を置き換える
      const sk = subBindKey(n);
      if (sk && map.has(sk) && !shadow.includes(sk)) return map.get(sk)!;
      // k(1, 2) の k を置き換えるときは、掛け算 値 × (1, 2) になる
      if (!n.sub && n.args && map.has(n.name) && !shadow.includes(n.name)) {
        const args = n.args.map(s);
        return bin('*', map.get(n.name)!, args.length === 1 ? args[0] : { k: 'tuple', items: args });
      }
      // A_{i, j} の A が変数（where の束縛など）に置き換わるときは成分参照にする
      if (n.sub && n.sub.length === 2 && !n.args && map.has(n.name) && !shadow.includes(n.name)) {
        return { k: 'matIndex', a: map.get(n.name)!, row: s(n.sub[0]), col: s(n.sub[1]) };
      }
      // v_i の v がタプル・列ベクトル変数（where の束縛など）に置き換わるときは成分参照にする
      if (n.sub && n.sub.length === 1 && !n.args && map.has(n.name) && !shadow.includes(n.name)) {
        return { k: 'member', a: map.get(n.name)!, index: 0, at: s(n.sub[0]) };
      }
      return { ...n, sub: n.sub?.map(s) ?? null, args: n.args?.map(s) ?? null };
    }
    case 'piecewise':
      return {
        ...n,
        branches: n.branches.map((b) => ({ cond: sc(b.cond), value: s(b.value) })),
        otherwise: n.otherwise ? s(n.otherwise) : null,
      };
    case 'tuple':
      return { ...n, items: n.items.map(s) };
    case 'member':
      return n.at ? { ...n, a: s(n.a), at: s(n.at) } : { ...n, a: s(n.a) };
    case 'bigop':
    case 'integral':
      // 添字・積分変数は、本体の中では置き換えない
      return { ...n, lo: s(n.lo), hi: s(n.hi), body: substitute(n.body, map, [...shadow, n.v]) };
    case 'deriv': {
      // d/dx の x 自体が別の変数に置き換わる場合（axes の入れ替え）は、微分する変数も変える
      const to = !n.at && !shadow.includes(n.v) ? map.get(n.v) : undefined;
      return {
        ...n,
        v: to && to.k === 'var' ? to.name : n.v,
        at: n.at ? s(n.at) : null,
        body: substitute(n.body, map, n.at ? [...shadow, n.v] : shadow),
        ...(n.order ? { order: s(n.order) } : {}),
      };
    }
    case 'lambda':
      return { ...n, body: substitute(n.body, map, [...shadow, ...n.params]) };
    case 'compose':
      return { ...n, f: s(n.f), g: s(n.g) };
    case 'callExpr':
      return { ...n, callee: s(n.callee), args: n.args.map(s) };
    case 'matrix':
      return { k: 'matrix', rows: n.rows.map((row) => row.map(s)) };
    case 'transpose':
      if (!n.paren && n.a.k === 'apply' && !n.a.sub && n.a.args && map.has(n.a.name) && !shadow.includes(n.a.name)) {
        const args = n.a.args.map(s);
        const b: Node = args.length === 1 ? args[0] : { k: 'tuple', items: args };
        return bin('*', map.get(n.a.name)!, { k: 'transpose', a: b, paren: true });
      }
      return { ...n, a: s(n.a) };
    case 'matIndex':
      return { k: 'matIndex', a: s(n.a), row: s(n.row), col: s(n.col) };
  }
}

// 関数・数列の内部名。a_{n} は "a_{1}"（添字1つの a）、f(x) は "f"
export const fnKey = (name: string, subCount: number) => (subCount > 0 ? `${name}_{${subCount}}` : name);
