// 再帰下降パーサー。トークン列を構文木にする。
//
// 優先順位（弱い → 強い）:
//   文     式 [比較 式 ...] [where 定義, ...] [for 変数 = リスト, ...]
//   比較   =  <  >  <=  >=  !=（連鎖できる: 0 < y < 1）
//   和     a + b,  a - b
//   積     a * b,  a / b,  ab（暗黙の掛け算）
//   単項   -a
//   累乗   a^b（右結合）
//   後置   a!
//   基本   数値, 変数, (式), (a, b), {条件: 値, …}, \frac, \sqrt, |式|, 関数呼び出し

import type { Clause, CmpOp, Cond, ForClause, ListSpec, Node, Statement } from './ast';
import { bin, num, subBindKey } from './ast';
import { CMD_FUNCTIONS, INVERSE, PLAIN_FUNCTIONS } from './builtins';
import { LatexError, tokenize, type Token } from './lexer';
import { MAX_MAT_DIM } from './matrix';

const GREEK = new Set([
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta', 'theta', 'vartheta', 'iota',
  'kappa', 'lambda', 'mu', 'nu', 'xi', 'pi', 'rho', 'sigma', 'tau', 'upsilon', 'phi', 'varphi', 'chi',
  'psi', 'omega', 'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Phi', 'Psi', 'Omega',
]);

const CMP_OPS = new Set(['=', '<', '>', '<=', '>=', '!=']);
const TEXT_CMDS = new Set(['operatorname', 'mathrm', 'text', 'textrm', 'mathit']);
// \operatorname{Re} などで書く複素数の関数（名前 → 関数）
const COMPLEX_WORDS: Record<string, string> = { Re: 're', Im: 'im', re: 're', im: 'im', arg: 'arg', conj: 'conj' };
// \operatorname{tr} / \det などで書く行列の関数
const MATRIX_WORDS: Record<string, string> = { det: 'det', tr: 'tr' };
const MATRIX_ENVS = new Set(['pmatrix', 'bmatrix', 'matrix', 'smallmatrix']);
const KEYWORDS = ['where', 'for'] as const;

export class ParseError extends Error {}

// 変数・関数の名前は次の形だけ（複数文字の名前はローマン体 \operatorname{…} で書く）:
//   a、a_{\mathrm{max}}、\operatorname{speed}、a_{n}、a_{\mathrm{max},n}、\operatorname{speed}_{n}
// イタリックの文字の並び ab は a と b の積
export function parseStatement(latex: string): Statement {
  try {
    return new Parser(markKeywords(tokenize(latex))).statement();
  } catch (e) {
    if (e instanceof LatexError) throw new ParseError(e.message);
    throw e;
  }
}

// 1つの式枠（改行を含むことがある）をパースする。
// 改行で区切られた複数の等式（数列・関数列のベースケース＋一般項など）が並んでいる場合は
// それぞれの文の配列を返す（where / for で始まる段は前の段につなげる）。
// それ以外（式内改行された1つの式や { ... } ブロックなど）は全体を1つの文としてパースする。
export function parseRowStatements(latex: string): Statement[] {
  if (latex.includes('\n')) {
    const rawLines = latex
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (rawLines.length > 1) {
      const blocks: string[] = [];
      for (const line of rawLines) {
        let isClause = false;
        try {
          const toks = markKeywords(tokenize(line));
          isClause = toks[0]?.t === 'kw' && (toks[0].v === 'where' || toks[0].v === 'for');
        } catch {
          // 単独でトークン化できない行はそのまま別ブロック扱い
        }
        if (isClause && blocks.length > 0) blocks[blocks.length - 1] += '\n' + line;
        else blocks.push(line);
      }
      if (blocks.length > 1) {
        try {
          const stmts = blocks.map(parseStatement);
          if (stmts.every((s) => s.kind === 'expr' && s.ops.length === 1 && s.ops[0] === '=')) {
            return stmts;
          }
        } catch {
          // 複数定義として読めない場合は、下の全体1文パースへフォールバック
        }
      }
    }
  }
  return [parseStatement(latex)];
}

// 行に書かれたローマン体の複数文字の名前（\operatorname{lerp} や \mathrm{file}2 など）を集める。
// 入力欄で、同じ文字を打つと自動でローマン体にするのに使う（添字の中の下付き文字は除く）
export function definedWords(latex: string): string[] {
  let toks: Token[];
  try {
    toks = tokenize(latex);
  } catch {
    return [];
  }
  const out: string[] = [];
  // \operatorname{name} や \mathrm{name} の形
  for (let i = 0; i + 1 < toks.length; i++) {
    const r = readTextWord(toks, i);
    const inSub = isSym(toks[i - 1], '_') || (isSym(toks[i - 1], '{') && isSym(toks[i - 2], '_'));
    if (r && !inSub && r.word.length >= 2 && /^[a-zA-Z][a-zA-Z0-9]*$/.test(r.word) && !['where', 'for', 'otherwise', 'else', 'if'].includes(r.word)) {
      out.push(r.word);
      i = r.next - 1;
    }
  }
  return out;
}

const isSym = (tok: Token | undefined, v: string) => !!tok && tok.t === 'sym' && tok.v === v;

const isReservedWord = (w: string) =>
  w in COMPLEX_WORDS ||
  w in MATRIX_WORDS ||
  w in INVERSE ||
  CMD_FUNCTIONS.has(w) ||
  PLAIN_FUNCTIONS.includes(w) ||
  KEYWORDS.includes(w as 'where') ||
  w === 'otherwise' ||
  w === 'else' ||
  w === 'if' ||
  w === 'd';

// 1 ブロック分の \operatorname{…} / \mathrm{…} / \text{…} / {\rm …} / \rm{…} を読む
function readSingleTextWord(toks: Token[], i: number): { word: string; next: number; roman: boolean } | null {
  const t = toks[i];
  if (!t) return null;
  // {\rm foo123} の形
  const t1 = toks[i + 1];
  if (isSym(t, '{') && t1 && t1.t === 'cmd' && t1.v === 'rm') {
    let j = i + 2;
    let word = '';
    while (!isSym(toks[j], '}')) {
      const tok = toks[j];
      if (!tok || tok.t === 'eof') return null;
      if (tok.t === 'id' || tok.t === 'num') {
        word += tok.v;
        j++;
        continue;
      }
      const inner = readSingleTextWord(toks, j);
      if (!inner) return null;
      word += inner.word;
      j = inner.next;
    }
    return word ? { word, next: j + 1, roman: true } : null;
  }
  // \rm foo123（波括弧なし）または \rm{foo123}
  if (t.t === 'cmd' && t.v === 'rm') {
    if (isSym(toks[i + 1], '{')) {
      let j = i + 2;
      let word = '';
      while (!isSym(toks[j], '}')) {
        const tok = toks[j];
        if (!tok || tok.t === 'eof') return null;
        if (tok.t === 'id' || tok.t === 'num') {
          word += tok.v;
          j++;
          continue;
        }
        const inner = readSingleTextWord(toks, j);
        if (!inner) return null;
        word += inner.word;
        j = inner.next;
      }
      return word ? { word, next: j + 1, roman: true } : null;
    }
    let j = i + 1;
    let word = '';
    while (toks[j] && (toks[j].t === 'id' || (toks[j].t === 'num' && !(toks[j] as { v: string }).v.includes('.')))) {
      word += (toks[j] as { v: string }).v;
      j++;
    }
    return word ? { word, next: j, roman: true } : null;
  }
  if (t.t !== 'cmd' || !TEXT_CMDS.has(t.v) || !isSym(toks[i + 1], '{')) return null;
  let j = i + 2;
  let word = '';
  while (!isSym(toks[j], '}')) {
    const tok = toks[j];
    if (!tok || tok.t === 'eof') return null;
    if (tok.t === 'id' || tok.t === 'num') {
      word += tok.v;
      j++;
      continue;
    }
    const inner = readSingleTextWord(toks, j);
    if (!inner) return null;
    word += inner.word;
    j = inner.next;
  }
  return { word, next: j + 1, roman: t.v === 'mathrm' };
}

// toks[i] から始まる \operatorname{…}・\mathrm{…}・\text{…}・{\rm …} の中身の文字列を読む。
// MathLive は \rm で数字を打つと \mathrm{media}223\mathrm{AMSpec} のように数字の前後で \mathrm を分割して出すため、
// \mathrm / {\rm …} の直後に整数（小数点なし）や後続の \mathrm / {\rm …} が続く場合は 1 つの名前として結合する。
function readTextWord(toks: Token[], i: number): { word: string; next: number } | null {
  const first = readSingleTextWord(toks, i);
  if (!first) return null;
  let word = first.word;
  let next = first.next;
  if (first.roman && word.length > 0 && !isReservedWord(word)) {
    for (;;) {
      const tok = toks[next];
      if (tok && tok.t === 'num' && !tok.v.includes('.')) {
        word += tok.v;
        next++;
        const after = readSingleTextWord(toks, next);
        if (after && after.roman && after.word.length > 0) {
          word += after.word;
          next = after.next;
          continue;
        }
      }
      break;
    }
  }
  return { word, next };
}

// 括弧の外にある w,h,e,r,e や f,o,r の並び、\text{where} などをキーワードに変える
function markKeywords(toks: Token[]): Token[] {
  const out: Token[] = [];
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t === 'sym') {
      if (['(', '[', '{', 'lbrace', 'labs', 'lnorm', 'lfloor', 'lceil'].includes(t.v)) depth++;
      if ([')', ']', '}', 'rbrace', 'rabs', 'rnorm', 'rfloor', 'rceil'].includes(t.v)) depth--;
    }
    if (depth === 0) {
      // \text{ where }、\operatorname{\mathrm{for}}
      const r = readTextWord(toks, i);
      if (r && KEYWORDS.includes(r.word as 'where')) {
        out.push({ t: 'kw', v: r.word as 'where' });
        i = r.next - 1;
        continue;
      }
      const word = (w: string) => [...w].every((c, k) => toks[i + k]?.t === 'id' && (toks[i + k] as { v: string }).v === c);
      const kw = KEYWORDS.find((k) => word(k));
      if (kw) {
        out.push({ t: 'kw', v: kw });
        i += kw.length - 1;
        continue;
      }
    }
    out.push(t);
  }
  return out;
}

class Parser {
  private pos = 0;
  // 「|」だけで書かれた絶対値の中にいるか（中にいるとき「|」は閉じ記号とみなす）
  private absDepth = 0;
  // 「\|」だけで書かれたノルムの中にいるか
  private normDepth = 0;
  // ∫ の中にいるか（中にいるとき「dx」で積分の中身が終わる）
  private intDepth = 0;

  constructor(private toks: Token[]) {}

  private peek(offset = 0): Token {
    return this.toks[Math.max(0, Math.min(this.pos + offset, this.toks.length - 1))];
  }

  private next(): Token {
    return this.toks[this.pos++];
  }

  private isSym(v: string, tok = this.peek()): boolean {
    return tok.t === 'sym' && tok.v === v;
  }

  private isKw(v?: string, tok = this.peek()): boolean {
    return tok.t === 'kw' && (v === undefined || tok.v === v);
  }

  private isCmp(tok = this.peek()): boolean {
    return tok.t === 'sym' && CMP_OPS.has(tok.v);
  }

  private expectSym(v: string) {
    const tok = this.next();
    if (!(tok.t === 'sym' && tok.v === v)) {
      throw new ParseError(`"${v === 'rbrace' ? '}' : v}" が必要です（${describe(tok)} がありました）`);
    }
  }

  statement(): Statement {
    const first = this.peek();
    if (first.t === 'eof') throw new ParseError('式が空です');
    if (first.t === 'kw') throw new ParseError(`"${first.v}" の前に式を書いてください（式の中で改行するには Shift+Enter）`);

    const items = [this.expr()];
    const ops: CmpOp[] = [];
    while (this.isCmp()) {
      ops.push((this.next() as { v: CmpOp }).v);
      items.push(this.expr());
    }
    // 右辺がカンマで区切った列: b_n = 1, 2, 3, ..., 10、P_n = (1, 2), (3, 4)
    let rhsList: ListSpec | undefined;
    if (ops.length === 1 && ops[0] === '=' && (this.isSym(',') || this.isSym('...'))) {
      const list: Node[] = [items[1]];
      let dotsAt: number | null = null;
      while (this.isSym(',') || this.isSym('...')) {
        if (this.isSym('...')) {
          if (dotsAt !== null) throw new ParseError('「...」は1つの列に1回だけ書けます');
          this.next();
          dotsAt = list.length;
          if (this.isSym(',')) this.next();
          list.push(this.expr());
          continue;
        }
        this.next();
        if (this.isSym('...')) continue;
        list.push(this.expr());
      }
      rhsList = { items: list, dotsAt };
    }

    const clauses: Clause[] = [];
    while (this.isKw()) {
      const kw = (this.next() as { v: string }).v;
      if (kw === 'where') {
        const defs: { name: string; value: Node }[] = [];
        do {
          if (this.isSym(',')) this.next();
          defs.push(...this.bindings());
        } while (this.isSym(','));
        clauses.push({ kind: 'where', defs });
      } else {
        const forItems: ForClause[] = [];
        do {
          if (this.isSym(',')) this.next();
          forItems.push(this.forClause());
        } while (this.isSym(','));
        clauses.push({ kind: 'for', items: forItems });
      }
    }

    const rest = this.peek();
    if (rest.t !== 'eof') throw new ParseError(`余分な ${describe(rest)} があります`);
    return rhsList ? { kind: 'expr', items, ops, clauses, rhsList } : { kind: 'expr', items, ops, clauses };
  }

  // where S = nm、where a = b = 1、where p = (p_1, p_2) = (1, 2)、where (p_x, p_y) = P
  private bindings(): { name: string; value: Node }[] {
    const chain = [this.expr()];
    if (!this.isSym('=')) throw new ParseError('where の後ろは「名前 = 式」の形にしてください');
    while (this.isSym('=')) {
      this.next();
      chain.push(this.expr());
    }
    const rhs = chain[chain.length - 1];
    const out: { name: string; value: Node }[] = [];
    const bindPattern = (pat: Node, val: Node) => {
      if (pat.k === 'var') {
        out.push({ name: pat.name, value: val });
        return;
      }
      const sk = subBindKey(pat);
      if (sk) {
        out.push({ name: sk, value: val });
        return;
      }
      if (pat.k === 'tuple') {
        if (val.k === 'tuple') {
          if (pat.items.length !== val.items.length) {
            throw new ParseError(`左辺（${pat.items.length} 成分）と右辺（${val.items.length} 成分）の数が合いません`);
          }
          for (let i = 0; i < pat.items.length; i++) bindPattern(pat.items[i], val.items[i]);
        } else {
          for (let i = 0; i < pat.items.length; i++) bindPattern(pat.items[i], { k: 'member', a: val, index: i });
        }
        return;
      }
      throw new ParseError('where の左辺は変数名または組 (a, b) にしてください');
    };
    for (let i = 0; i < chain.length - 1; i++) bindPattern(chain[i], rhs);
    return out;
  }

  // 現在位置が「変数 =」で始まるか（for k = 1, 2, ... の判定用）
  private isVarAssignAhead(): boolean {
    const saved = this.pos;
    try {
      const t0 = this.peek();
      if (t0.t !== 'id' && t0.t !== 'cmd' && !isSym(t0, '{')) return false;
      const lhs = this.primary();
      return lhs.k === 'var' && this.isSym('=');
    } catch {
      return false;
    } finally {
      this.pos = saved;
    }
  }

  // 現在位置が比較演算子を含む条件・範囲（for x^2 < 1 や for 0 <= t <= 2pi）で始まるか
  private isCondAhead(): boolean {
    const saved = this.pos;
    try {
      this.expr();
      return this.isCmp();
    } catch {
      return false;
    } finally {
      this.pos = saved;
    }
  }

  // for k = 1, 2, ..., 10（順序つきの列）、for k = b（数列参照）、for 0 <= t <= 1（連続範囲）、for x^2 < 1（定義域制限）
  private forClause(): ForClause {
    const usage = 'for の後ろは「変数 = 1, 2, …, 10」「下限 ≤ 変数 ≤ 上限」「条件（x > 0 など）」の形にしてください';
    if (this.isVarAssignAhead()) {
      const lhs = this.primary();
      if (lhs.k !== 'var') throw new ParseError(usage);
      this.expectSym('=');
      return { kind: 'list', name: lhs.name, list: this.listItems() };
    }
    const c = this.cond();
    if (c.ops.length === 0) throw new ParseError(usage);
    if (c.items.length === 3 && c.items[1].k === 'var') {
      const [a, v, b] = c.items;
      const up = c.ops.every((o) => o === '<' || o === '<=');
      const down = c.ops.every((o) => o === '>' || o === '>=');
      // x, y, z は座標変数なので 0 < x < 1 等は媒介変数ではなく定義域制限（cond）として扱う
      if ((up || down) && v.name !== 'x' && v.name !== 'y' && v.name !== 'z') {
        return { kind: 'range', name: v.name, lo: up ? a : b, hi: up ? b : a };
      }
    }
    return { kind: 'cond', cond: c };
  }

  // 角括弧なしの列: 1, 2, 3 や 1, 2, ..., 10 や 0, 0.5, ..., 3 や b（数列参照）
  private listItems(): ListSpec {
    if (this.isSym('[')) {
      throw new ParseError('for の列は角括弧 [ ] なしで「for k = 1, 2, …, 10」のように書いてください');
    }
    const items: Node[] = [];
    let dotsAt: number | null = null;
    for (;;) {
      if (this.isSym('...')) {
        if (dotsAt !== null || items.length === 0) throw new ParseError('「...」の位置が正しくありません');
        this.next();
        dotsAt = items.length;
        if (this.isSym(',')) this.next();
        continue;
      }
      items.push(this.expr());
      if (this.isSym('...')) continue;
      if (this.isSym(',')) {
        // カンマの直後が次の for 項目（別の変数代入や条件・範囲）なら、この列をここで終える
        const saved = this.pos;
        this.next();
        const nextIsClause = !this.isSym('...') && (this.isVarAssignAhead() || this.isCondAhead());
        if (nextIsClause) {
          this.pos = saved;
          break;
        }
        continue;
      }
      break;
    }
    if (dotsAt !== null && dotsAt >= items.length) throw new ParseError('「...」の後ろに終わりの値が必要です');
    return { items, dotsAt };
  }

  private expr(): Node {
    const left = this.addExpr();
    if (this.isSym('mapsto')) {
      const params: string[] = [];
      if (left.k === 'var') params.push(left.name);
      else if (left.k === 'tuple' && left.items.every((it) => it.k === 'var')) {
        for (const it of left.items) params.push((it as { k: 'var'; name: string }).name);
      } else {
        throw new ParseError('\\mapsto の左辺は変数名（例: x や (x, y)）にしてください');
      }
      this.next();
      return { k: 'lambda', params, body: this.expr() };
    }
    return left;
  }

  private addExpr(): Node {
    let left = this.term();
    while (this.isSym('+') || this.isSym('-')) {
      const op = (this.next() as { v: '+' | '-' }).v;
      left = bin(op, left, this.term());
    }
    return left;
  }

  private term(): Node {
    let left = this.unary();
    for (;;) {
      if (this.atDifferential()) return left;
      const tok = this.peek();
      if (tok.t === 'cmd' && (tok.v === 'bmod' || tok.v === 'mod')) {
        // a \bmod b
        this.next();
        left = { k: 'call', name: 'mod', args: [left, this.unary()] };
      } else if (this.isSym('*') || this.isSym('/')) {
        const op = (this.next() as { v: '*' | '/' }).v;
        left = bin(op, left, this.unary());
      } else if (this.startsFactor()) {
        // 2x, xy, 3\sin x, x^2\{x>0\} のような暗黙の掛け算
        left = bin('*', left, this.power());
      } else {
        return left;
      }
    }
  }

  private unary(): Node {
    if (this.isSym('-')) {
      this.next();
      return { k: 'neg', a: this.unary() };
    }
    if (this.isSym('+')) {
      this.next();
      return this.unary();
    }
    return this.composeExpr();
  }

  // f \circ g（右結合。g を先に適用してから f を適用）
  private composeExpr(): Node {
    const left = this.power();
    if (this.isSym('circ')) {
      this.next();
      return { k: 'compose', f: left, g: this.composeExpr() };
    }
    return left;
  }

  private power(): Node {
    const wasParen = this.isSym('(');
    const base = this.postfix();
    if (this.isSym('^')) {
      // 転置 A^\top / A^{\top}
      if (this.isSym('top', this.peek(1))) {
        this.next();
        this.next();
        return wasParen ? { k: 'transpose', a: base, paren: true } : { k: 'transpose', a: base };
      }
      if (this.isSym('{', this.peek(1)) && this.isSym('top', this.peek(2)) && this.isSym('}', this.peek(3))) {
        this.next();
        this.next();
        this.next();
        this.next();
        return wasParen ? { k: 'transpose', a: base, paren: true } : { k: 'transpose', a: base };
      }
      this.next();
      return bin('^', base, this.script());
    }
    return base;
  }

  private postfix(): Node {
    let node = this.primary();
    for (;;) {
      if (this.isSym('!')) {
        this.next();
        node = { k: 'call', name: 'factorial', args: [node] };
      } else if (this.isSym('_')) {
        // (AB)_{1, 2} や (A^{-1})_{i, j} や (p+q)_1 のような括弧式への添字
        this.next();
        const s = this.subscript();
        if (s.args.length === 2) {
          node = { k: 'matIndex', a: node, row: s.args[0], col: s.args[1] };
        } else if (s.args.length === 1) {
          node = { k: 'member', a: node, index: 0, at: s.args[0] };
        } else {
          throw new ParseError('添字は 1 個（ベクトル成分）または 2 個（行列の行・列）にしてください');
        }
      } else if (
        this.isSym('(') &&
        (node.k === 'lambda' ||
          node.k === 'compose' ||
          node.k === 'callExpr' ||
          (node.k === 'apply' && node.args !== null))
      ) {
        // shift(f, 1)(x)・(f \circ g)(x)・(x \mapsto x^2)(3) のような多段呼び出し
        // （数値式だった場合はコンパイル時に暗黙の掛け算へ戻す）
        this.next();
        const args = this.argList(')');
        node = { k: 'callExpr', callee: node, args };
      } else {
        return node;
      }
    }
  }

  // ^ や _ の後ろ。{...} ならその中身、そうでなければトークン1つ分。
  private script(): Node {
    if (this.isSym('{')) return this.group();
    if (this.isSym('-')) {
      this.next();
      return { k: 'neg', a: this.postfix() };
    }
    return this.postfix();
  }

  private group(): Node {
    this.expectSym('{');
    const e = this.expr();
    this.expectSym('}');
    return e;
  }

  // 次のトークンが「掛け算の右側になれるもの」で始まるか
  private startsFactor(): boolean {
    const tok = this.peek();
    switch (tok.t) {
      case 'num':
      case 'id':
        return true;
      case 'cmd':
        return tok.v !== 'end';
      case 'sym':
        if (tok.v === '|') return this.absDepth === 0;
        if (tok.v === '||') return this.normDepth === 0;
        return ['(', '[', '{', 'labs', 'lnorm', 'lfloor', 'lceil'].includes(tok.v);
      default:
        return false;
    }
  }

  private primary(): Node {
    const tok = this.next();

    if (tok.t === 'num') return num(parseFloat(tok.v));

    if (tok.t === 'sym') {
      switch (tok.v) {
        case '(': {
          const first = this.expr();
          if (!this.isSym(',')) {
            this.expectSym(')');
            return first;
          }
          // (a, b, …) は点・組
          const items = [first];
          while (this.isSym(',')) {
            this.next();
            items.push(this.expr());
          }
          this.expectSym(')');
          return { k: 'tuple', items };
        }
        case '[': {
          const e = this.expr();
          if (this.isSym(',') || this.isSym('...')) {
            throw new ParseError('列は角括弧 [ ] なしで「for k = 1, 2, …, 10」のように書いてください');
          }
          this.expectSym(']');
          return e;
        }
        case '{': {
          this.pos--;
          const r = readTextWord(this.toks, this.pos);
          if (r) {
            this.pos = r.next;
            if (r.word in COMPLEX_WORDS) return this.functionApp(COMPLEX_WORDS[r.word]);
            if (r.word in MATRIX_WORDS) return this.functionApp(MATRIX_WORDS[r.word]);
            if (r.word in INVERSE || CMD_FUNCTIONS.has(r.word) || PLAIN_FUNCTIONS.includes(r.word)) {
              return this.functionApp(r.word);
            }
            return this.identifier(r.word);
          }
          return this.group();
        }
        case 'labs': {
          const e = this.expr();
          this.expectSym('rabs');
          return { k: 'call', name: 'abs', args: [e] };
        }
        case '|': {
          this.absDepth++;
          const e = this.expr();
          this.absDepth--;
          this.expectSym('|');
          return { k: 'call', name: 'abs', args: [e] };
        }
        case 'lnorm': {
          const e = this.expr();
          this.expectSym('rnorm');
          return { k: 'call', name: 'abs', args: [e] };
        }
        case '||': {
          this.normDepth++;
          const e = this.expr();
          this.normDepth--;
          this.expectSym('||');
          return { k: 'call', name: 'abs', args: [e] };
        }
        case 'lbrace':
          throw new ParseError('条件分岐は cases（\\begin{cases} … \\end{cases}）、定義域の制限は for 条件 を使ってください');
        case 'lfloor':
        case 'lceil': {
          const e = this.expr();
          this.expectSym(tok.v === 'lfloor' ? 'rfloor' : 'rceil');
          return { k: 'call', name: tok.v === 'lfloor' ? 'floor' : 'ceil', args: [e] };
        }
        case 'placeholder':
          throw new ParseError('空欄があります');
      }
      throw new ParseError(`ここに ${describe(tok)} は置けません`);
    }

    if (tok.t === 'cmd') return this.command(tok.v);

    if (tok.t === 'id') {
      // f l o o r のように1文字ずつ並んだ組み込み関数名を探す
      for (const name of PLAIN_FUNCTIONS) {
        if (this.matchLetters(-1, name)) {
          this.pos += name.length - 1;
          return this.functionApp(name);
        }
      }
      return this.identifier(tok.v);
    }

    if (tok.t === 'kw') throw new ParseError(`"${tok.v}" はここには書けません`);
    throw new ParseError('式が途中で終わっています');
  }

  // {条件: 値, 条件: 値, それ以外}
  private piecewise(): Node {
    const branches: { cond: Cond; value: Node }[] = [];
    let otherwise: Node | null = null;
    for (;;) {
      const cond = this.cond();
      if (this.isSym(':')) {
        this.next();
        branches.push({ cond, value: this.expr() });
      } else if (cond.ops.length === 0) {
        // 比較を含まない項は「それ以外」の値（最後にしか置けない）
        otherwise = cond.items[0];
        if (!this.isSym('rbrace') && this.peek().t !== 'eof') throw new ParseError('「それ以外」の値は最後に書いてください');
      } else {
        // 値のない条件 {x > 0} は「満たせば 1」
        branches.push({ cond, value: num(1) });
      }
      if (this.isSym(',')) {
        this.next();
        continue;
      }
      // MathLive で { だけ打った途中の状態（閉じ括弧なしで式が終わる）も受け付ける
      if (this.peek().t !== 'eof') this.expectSym('rbrace');
      break;
    }
    if (branches.length === 0) throw new ParseError('{ } の中に条件がありません');
    return { k: 'piecewise', branches, otherwise };
  }

  private cond(): Cond {
    const items = [this.expr()];
    const ops: CmpOp[] = [];
    while (this.isCmp()) {
      ops.push((this.next() as { v: CmpOp }).v);
      items.push(this.expr());
    }
    return { items, ops };
  }

  // \begin{cases} 値 & 条件 \\ 値 & \end{cases}
  private cases(env: string): Node {
    const branches: { cond: Cond; value: Node }[] = [];
    let otherwise: Node | null = null;
    const isEnd = () => {
      const t = this.peek();
      return t.t === 'cmd' && t.v === 'end';
    };
    const consumeWord = (words: string[]): boolean => {
      const t = this.peek();
      if (t.t === 'cmd' && TEXT_CMDS.has(t.v)) {
        const r = readTextWord(this.toks, this.pos);
        if (r && words.includes(r.word.toLowerCase())) {
          this.pos = r.next;
          return true;
        }
      }
      for (const w of words) {
        if (this.matchLetters(0, w)) {
          this.pos += w.length;
          return true;
        }
      }
      return false;
    };

    for (;;) {
      while (this.isSym('\\\\')) this.next();
      if (isEnd() || this.peek().t === 'eof') break;
      const value = this.expr();
      if (this.isSym('&')) {
        this.next();
        if (this.isSym('placeholder')) this.next();
        if (this.isSym('\\\\') || isEnd() || this.peek().t === 'eof' || consumeWord(['otherwise', 'else'])) {
          otherwise = value;
        } else {
          consumeWord(['if']);
          // (x > 0) のように括弧で囲まれた条件も受け付ける
          let cond: Cond;
          if (this.isSym('(')) {
            const saved = this.pos;
            this.next();
            try {
              const inner = this.cond();
              if (inner.ops.length > 0 && this.isSym(')')) {
                this.next();
                cond = inner;
              } else {
                this.pos = saved;
                cond = this.cond();
              }
            } catch {
              this.pos = saved;
              cond = this.cond();
            }
          } else {
            cond = this.cond();
          }
          if (cond.ops.length === 0) throw new ParseError('cases の右側は条件（比較）か空欄にしてください');
          branches.push({ cond, value });
        }
      } else {
        otherwise = value;
      }
      if (this.isSym('\\\\')) {
        this.next();
        continue;
      }
      break;
    }

    if (isEnd()) {
      this.next();
      const closed = this.braceWord();
      if (closed !== env) throw new ParseError(`\\begin{${env}} が \\end{${closed}} で閉じられています`);
    }
    if (branches.length === 0 && otherwise === null) throw new ParseError('cases の中に式がありません');
    if (branches.length === 0 && otherwise !== null) return otherwise;
    return { k: 'piecewise', branches, otherwise };
  }

  // \begin{pmatrix} a & b \\ c & d \end{pmatrix} / \begin{bmatrix} ... \end{bmatrix}
  private matrix(env: string): Node {
    const isEnd = () => {
      const t = this.peek();
      return t.t === 'cmd' && t.v === 'end';
    };
    const rows: Node[][] = [];
    for (;;) {
      if (isEnd() || this.peek().t === 'eof') break;
      const row: Node[] = [];
      for (;;) {
        if (this.isSym('&') || this.isSym('\\\\') || isEnd() || this.peek().t === 'eof') {
          throw new ParseError('行列に空欄があります');
        }
        if (this.isSym('placeholder')) throw new ParseError('行列に空欄があります');
        row.push(this.expr());
        if (this.isSym('&')) {
          this.next();
          continue;
        }
        break;
      }
      rows.push(row);
      if (rows.length > MAX_MAT_DIM) throw new ParseError(`行列の行数が大きすぎます（最大 ${MAX_MAT_DIM}×${MAX_MAT_DIM}）`);
      if (this.isSym('\\\\')) {
        this.next();
        continue;
      }
      break;
    }
    if (isEnd()) {
      this.next();
      const closed = this.braceWord();
      if (closed !== env) throw new ParseError(`\\begin{${env}} が \\end{${closed}} で閉じられています`);
    } else {
      throw new ParseError(`\\begin{${env}} が \\end{${env}} で閉じられていません`);
    }
    if (rows.length === 0) throw new ParseError('行列に要素がありません');
    const cols = rows[0].length;
    if (cols > MAX_MAT_DIM) throw new ParseError(`行列の列数が大きすぎます（最大 ${MAX_MAT_DIM}×${MAX_MAT_DIM}）`);
    for (let r = 1; r < rows.length; r++) {
      if (rows[r].length !== cols) {
        throw new ParseError(`行列の列数がそろっていません（1 行目は ${cols} 列、${r + 1} 行目は ${rows[r].length} 列）`);
      }
    }
    return { k: 'matrix', rows };
  }

  // peek(offset) から始まるトークンが word を1文字ずつ綴っているか
  private matchLetters(offset: number, word: string): boolean {
    for (let i = 0; i < word.length; i++) {
      const t = this.peek(offset + i);
      if (t.t !== 'id' || t.v !== word[i]) return false;
    }
    return true;
  }

  // 変数名（ダッシュ '・添字つきも）と、その直後の (引数) を読む
  private identifier(base: string): Node {
    let name = base;
    const prePrimes = this.primes();
    if (prePrimes > 0) name += "'".repeat(prePrimes);
    let sub: Node[] | null = null;
    let subRaw: (string | null)[] | undefined;
    if (this.isSym('_')) {
      this.next();
      const s = this.subscript();
      if (s.args.length > 0) {
        sub = s.args;
        subRaw = s.raws;
      }
    }
    const postPrimes = this.primes();
    if (postPrimes > 0) name += "'".repeat(postPrimes);
    let args: Node[] | null = null;
    if (this.isSym('(')) {
      this.next();
      args = this.argList(')');
    }
    if (!sub && !args) return { k: 'var', name };
    return subRaw ? { k: 'apply', name, sub, subRaw, args } : { k: 'apply', name, sub, args };
  }

  // x' や x'' や x^{\prime} の「′」の数
  private primes(): number {
    let n = 0;
    for (;;) {
      if (this.isSym("'")) {
        this.next();
        n++;
      } else if (this.isSym('^') && this.isSym("'", this.peek(1))) {
        this.next();
        this.next();
        n++;
      } else if (this.isSym('^') && this.isSym('{', this.peek(1)) && this.isSym("'", this.peek(2))) {
        this.next();
        this.next();
        while (this.isSym("'")) {
          this.next();
          n++;
        }
        this.expectSym('}');
      } else {
        return n;
      }
    }
  }

  // ---- 積分・微分の「d」 ----

  // 次が dx（\differentialD x・\mathrm{d}x・\partial x）なら、その変数名と長さ
  private differentialAt(offset: number): { v: string; len: number } | null {
    const varName = (t: Token | undefined) =>
      t && t.t === 'id' ? t.v : t && t.t === 'cmd' && GREEK.has(t.v) ? t.v : null;
    const t = this.peek(offset);
    if ((t.t === 'id' && t.v === 'd') || (t.t === 'cmd' && (t.v === 'partial' || t.v === 'differentialD' || t.v === 'dd'))) {
      const v = varName(this.peek(offset + 1));
      return v ? { v, len: 2 } : null;
    }
    const r = readTextWord(this.toks, this.pos + offset);
    if (r && r.word === 'd') {
      const v = varName(this.toks[r.next]);
      return v ? { v, len: r.next - (this.pos + offset) + 1 } : null;
    }
    return null;
  }

  private atDifferential(): boolean {
    return this.intDepth > 0 && this.differentialAt(0) !== null;
  }

  // ∑_{n=1}^{10} 本体、∏_{n=1}^{10} 本体
  private bigop(op: 'sum' | 'prod'): Node {
    const sym = op === 'sum' ? '∑' : '∏';
    const usage = `${sym} は ${sym}_{n=1}^{10} のように、下に「変数 = 開始」、上に「終わり」を書いてください`;
    if (!this.isSym('_')) throw new ParseError(usage);
    this.next();
    if (!this.isSym('{')) throw new ParseError(usage);
    this.next();
    const vt = this.next();
    const v = vt.t === 'id' ? vt.v : vt.t === 'cmd' && GREEK.has(vt.v) ? vt.v : null;
    if (!v || !this.isSym('=')) throw new ParseError(usage);
    this.next();
    const lo = this.expr();
    this.expectSym('}');
    if (!this.isSym('^')) throw new ParseError(usage);
    this.next();
    const hi = this.script();
    if (this.peek().t === 'eof') throw new ParseError(`${sym} の後ろに足す式を書いてください`);
    return { k: 'bigop', op, v, lo, hi, body: this.term() };
  }

  // ∫_{a}^{b} 本体 dx
  private integral(): Node {
    const usage = '∫ は ∫_{a}^{b} … dx のように、下限・上限と積分変数を書いてください（定積分のみ）';
    if (!this.isSym('_')) throw new ParseError(usage);
    this.next();
    const lo = this.script();
    if (!this.isSym('^')) throw new ParseError(usage);
    this.next();
    const hi = this.script();
    this.intDepth++;
    let body: Node;
    try {
      body = this.expr();
    } finally {
      this.intDepth--;
    }
    const d = this.differentialAt(0);
    if (!d) throw new ParseError('∫ の最後に dx のような積分変数を書いてください');
    this.pos += d.len;
    return { k: 'integral', v: d.v, lo, hi, body };
  }

  // \frac{d}{dx} 本体、\frac{d^2}{dx^2} 本体、\frac{d^n}{dx^n} 本体、\frac{\partial}{\partial x} 本体。違えば null（位置は戻す）
  private derivativeFrac(): Node | null {
    const start = this.pos;
    const fail = () => {
      this.pos = start;
      return null;
    };
    const sameNode = (a: Node, b: Node): boolean => {
      if (a.k !== b.k) return false;
      switch (a.k) {
        case 'num':
          return a.v === (b as typeof a).v;
        case 'var':
          return a.name === (b as typeof a).name;
        case 'neg':
          return sameNode(a.a, (b as typeof a).a);
        case 'bin': {
          const bb = b as typeof a;
          return a.op === bb.op && sameNode(a.a, bb.a) && sameNode(a.b, bb.b);
        }
        case 'call': {
          const bb = b as typeof a;
          return a.name === bb.name && a.args.length === bb.args.length && a.args.every((x, i) => sameNode(x, bb.args[i]));
        }
        case 'apply': {
          const bb = b as typeof a;
          const as = a.sub ?? [];
          const bs = bb.sub ?? [];
          const aa = a.args ?? [];
          const ba = bb.args ?? [];
          return (
            a.name === bb.name &&
            as.length === bs.length &&
            as.every((x, i) => sameNode(x, bs[i])) &&
            aa.length === ba.length &&
            aa.every((x, i) => sameNode(x, ba[i]))
          );
        }
        default:
          return false;
      }
    };
    const order = (): Node | null => {
      if (!this.isSym('^')) return num(1);
      this.next();
      try {
        return this.script();
      } catch {
        return null;
      }
    };
    const isD = () => {
      const t = this.peek();
      if ((t.t === 'id' && t.v === 'd') || (t.t === 'cmd' && (t.v === 'partial' || t.v === 'differentialD' || t.v === 'dd'))) {
        this.next();
        return true;
      }
      const r = readTextWord(this.toks, this.pos);
      if (r && r.word === 'd') {
        this.pos = r.next;
        return true;
      }
      return false;
    };
    if (!this.isSym('{')) return fail();
    this.next();
    if (!isD()) return fail();
    const n1 = order();
    if (n1 === null) return fail();
    let inlineBody: Node | null = null;
    if (!this.isSym('}')) {
      // \frac{dS}{dt} / \frac{\differentialD S}{\differentialD t} / \frac{dS(t)}{dt} の形（1階微分）
      if (!(n1.k === 'num' && n1.v === 1)) return fail();
      try {
        inlineBody = this.postfix();
      } catch {
        return fail();
      }
      if (!this.isSym('}')) return fail();
    }
    this.next();
    if (!this.isSym('{')) return fail();
    this.next();
    const d = this.differentialAt(0);
    if (!d) return fail();
    this.pos += d.len;
    const n2 = order();
    if (n2 === null || !sameNode(n1, n2) || !this.isSym('}')) return fail();
    this.next();
    if (inlineBody) {
      return { k: 'deriv', v: d.v, body: inlineBody, at: null };
    }
    if (this.peek().t === 'eof') throw new ParseError('d/dx の後ろに微分する式を書いてください');
    let node = this.term();
    if (n1.k === 'num' && Number.isInteger(n1.v) && n1.v >= 1 && n1.v <= 4) {
      for (let i = 0; i < n1.v; i++) node = { k: 'deriv', v: d.v, body: node, at: null };
      return node;
    }
    return { k: 'deriv', v: d.v, body: node, at: null, order: n1 };
  }

  // 添字の各要素を「式（args）」と「元の表記（raws、ラベル候補）」の組で読む。
  // 実際にラベルになるか引数になるかは、全定義を集めたあとで決める。
  private subscript(): { args: Node[]; raws: (string | null)[] } {
    const args: Node[] = [];
    const raws: (string | null)[] = [];
    if (!this.isSym('{')) {
      const r = readTextWord(this.toks, this.pos);
      if (r) {
        this.pos = r.next;
        args.push({ k: 'var', name: r.word });
        raws.push(r.word);
      } else {
        const start = this.pos;
        const node = this.script();
        args.push(node);
        raws.push(this.rawSubText(start, this.pos));
      }
      return { args, raws };
    }
    this.next();
    for (;;) {
      const r = readTextWord(this.toks, this.pos);
      if (r && (this.isSym(',', this.toks[r.next]) || this.isSym('}', this.toks[r.next]))) {
        this.pos = r.next;
        args.push({ k: 'var', name: r.word });
        raws.push(r.word);
      } else {
        // この要素の終わり（カンマまたは }）までを先読みして、単純なラベル表記かどうか調べる
        const end = this.findSubItemEnd();
        const raw = this.rawSubText(this.pos, end);
        const saved = this.pos;
        try {
          const node = this.expr();
          if (this.pos === end) {
            args.push(node);
            raws.push(raw);
          } else if (raw !== null) {
            this.pos = end;
            args.push({ k: 'var', name: `#label:${raw}` });
            raws.push(raw);
          } else {
            throw new ParseError('添字の式を読めません');
          }
        } catch (e) {
          // f_{sin} のように組み込み関数名と同じ文字をラベルとして書いた場合も読めるようにする
          if (raw !== null) {
            this.pos = end;
            args.push({ k: 'var', name: `#label:${raw}` });
            raws.push(raw);
          } else {
            this.pos = saved;
            throw e;
          }
        }
      }
      if (this.isSym(',')) {
        this.next();
        continue;
      }
      this.expectSym('}');
      return { args, raws };
    }
  }

  // 添字の { ... } の中で、今の要素の終わり（括弧深さ 0 の , または }）の位置を返す
  private findSubItemEnd(): number {
    let depth = 0;
    let i = this.pos;
    while (i < this.toks.length) {
      const t = this.toks[i];
      if (t.t === 'eof') break;
      if (t.t === 'sym') {
        if (t.v === '(' || t.v === '[' || t.v === '{' || t.v === 'lbrace') depth++;
        else if (t.v === ')' || t.v === ']' || t.v === 'rbrace') depth = Math.max(0, depth - 1);
        else if (t.v === '}') {
          if (depth === 0) break;
          depth--;
        } else if (t.v === ',' && depth === 0) break;
      }
      i++;
    }
    return i;
  }

  // 添字の1要素のトークン列 [start, end) が、ラベルとして使える単純な表記（英字列・数字・ギリシャ文字など）ならその文字列を返す
  private rawSubText(start: number, end: number): string | null {
    if (start >= end) return null;
    if (end - start === 1) {
      const t = this.toks[start];
      if (t.t === 'id' || t.t === 'num') return t.v;
      if (t.t === 'cmd' && (GREEK.has(t.v) || t.v === 'pi' || t.v === 'tau')) return t.v;
      return null;
    }
    // 2トークン以上: 英字と数字だけの並び（unction, base, a1 など）、または負の整数 (-1)
    const t0 = this.toks[start];
    const t1 = this.toks[start + 1];
    if (end - start === 2 && t0.t === 'sym' && t0.v === '-' && t1.t === 'num') {
      return '-' + t1.v;
    }
    let text = '';
    for (let i = start; i < end; i++) {
      const t = this.toks[i];
      if (t.t === 'id' || t.t === 'num') text += t.v;
      else return null;
    }
    return text || null;
  }

  private argList(close: string): Node[] {
    const args = [this.expr()];
    while (this.isSym(',')) {
      this.next();
      args.push(this.expr());
    }
    this.expectSym(close);
    return args;
  }

  private command(name: string): Node {
    if (name === 'begin') {
      const env = this.braceWord();
      if (env === 'cases' || env === 'dcases') return this.cases(env);
      if (MATRIX_ENVS.has(env)) return this.matrix(env);
      throw new ParseError(`\\begin{${env}} はまだ使えません`);
    }
    if (name === 'sum' || name === 'prod') return this.bigop(name);
    if (name === 'int') return this.integral();
    if (name === 'binom' || name === 'dbinom' || name === 'tbinom') {
      const n = this.group();
      return { k: 'call', name: 'binom', args: [n, this.group()] };
    }
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
      const deriv = this.derivativeFrac();
      if (deriv) return deriv;
      const a = this.group();
      const b = this.group();
      return bin('/', a, b);
    }
    if (name === 'sqrt') {
      if (this.isSym('[')) {
        this.next();
        const n = this.expr();
        this.expectSym(']');
        return { k: 'call', name: 'nthroot', args: [n, this.group()] };
      }
      return { k: 'call', name: 'sqrt', args: [this.group()] };
    }
    // 複素数: \Re z、\Im z、\arg z、\overline{z}（共役）
    if (name === 'Re' || name === 'Im') return this.functionApp(name.toLowerCase());
    if (name === 'arg') return this.functionApp('arg');
    if (name === 'det') return this.functionApp('det');
    if (name === 'overline' || name === 'bar') return { k: 'call', name: 'conj', args: [this.group()] };
    if (TEXT_CMDS.has(name) || name === 'rm') {
      const word = this.rawWord();
      if (word in COMPLEX_WORDS) return this.functionApp(COMPLEX_WORDS[word]);
      if (word in MATRIX_WORDS) return this.functionApp(MATRIX_WORDS[word]);
      if (word in INVERSE || CMD_FUNCTIONS.has(word) || PLAIN_FUNCTIONS.includes(word)) {
        return this.functionApp(word);
      }
      return this.identifier(word);
    }
    if (name === 'Gamma') return this.functionApp('gamma');
    if (CMD_FUNCTIONS.has(name)) return this.functionApp(name);
    if (name === 'pi' || name === 'tau') return { k: 'var', name };
    if (GREEK.has(name)) return this.identifier(name);
    if (name === 'infty') return num(Infinity);
    throw new ParseError(`\\${name} はまだ使えません`);
  }

  // \begin{cases} のような {環境名} を読む
  private braceWord(): string {
    this.expectSym('{');
    let word = '';
    while (!this.isSym('}') && this.peek().t !== 'eof') {
      const t = this.next();
      if (t.t !== 'id') throw new ParseError('環境名を読めません');
      word += t.v;
    }
    this.expectSym('}');
    return word;
  }

  // \operatorname{floor} の中身を文字列として読む（直前の \operatorname は読み終わっている前提）
  private rawWord(): string {
    const r = readTextWord(this.toks, this.pos - 1);
    if (!r) throw new ParseError('名前を読めません');
    this.pos = r.next;
    return r.word;
  }

  // 関数名の後ろ: 添字（log の底）、累乗（sin^2）、引数を読む
  private functionApp(name: string): Node {
    let base: Node | null = null;
    let exponent: Node | null = null;

    if (name === 'log' && this.isSym('_')) {
      this.next();
      base = this.script();
    }
    if (this.isSym('^')) {
      this.next();
      exponent = this.script();
      // sin^{-1} x は逆関数
      if (exponent.k === 'neg' && exponent.a.k === 'num' && exponent.a.v === 1 && name in INVERSE) {
        name = INVERSE[name];
        exponent = null;
      }
    }

    let args: Node[];
    if (this.isSym('(')) {
      this.next();
      args = this.argList(')');
    } else if (
      !base &&
      !exponent &&
      (this.isSym(',') ||
        this.isSym(')') ||
        this.isSym('circ') ||
        this.isSym('mapsto') ||
        this.peek().t === 'eof' ||
        this.isKw())
    ) {
      // 高階関数の引数・合成・関数リストとして組み込み関数名をそのまま渡す（例: twice(\sin, x), \sin \circ \cos, for f = \sin, \cos）
      return { k: 'var', name };
    } else {
      // 括弧なし: sin 2x → sin(2x)、sin x cos x → sin(x) cos(x)
      args = [this.bareOperand()];
    }

    let node: Node = base ? { k: 'call', name: 'logb', args: [base, ...args] } : { k: 'call', name, args };
    if (this.isSym('^') && !exponent) {
      this.next();
      exponent = this.script();
    }
    if (exponent) node = bin('^', node, exponent);
    return node;
  }

  private bareOperand(): Node {
    if (this.isSym('-')) {
      this.next();
      return { k: 'neg', a: this.bareOperand() };
    }
    let node = this.power();
    while (this.startsFactor() && !this.startsFunction() && !this.isSym('lbrace') && !this.atDifferential()) {
      node = bin('*', node, this.power());
    }
    return node;
  }

  private startsFunction(): boolean {
    const tok = this.peek();
    if (tok.t === 'cmd') return CMD_FUNCTIONS.has(tok.v) || tok.v === 'operatorname';
    if (tok.t === 'id') return PLAIN_FUNCTIONS.some((w) => this.matchLetters(0, w));
    return false;
  }
}

function describe(tok: Token): string {
  switch (tok.t) {
    case 'eof':
      return '式の終わり';
    case 'cmd':
      return `\\${tok.v}`;
    case 'kw':
      return tok.v;
    case 'sym':
      if (tok.v === 'labs' || tok.v === 'rabs') return '"|"';
      if (tok.v === 'lbrace') return '"{"';
      if (tok.v === 'rbrace') return '"}"';
      return `"${tok.v}"`;
    default:
      return `"${tok.v}"`;
  }
}
