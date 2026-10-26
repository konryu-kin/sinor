// 再帰下降パーサー。トークン列を構文木にする。
//
// 優先順位（弱い → 強い）:
//   関係   =  <  >  <=  >=
//   和     a + b,  a - b
//   積     a * b,  a / b,  ab（暗黙の掛け算）
//   単項   -a
//   累乗   a^b（右結合）
//   後置   a!
//   基本   数値, 変数, (式), \frac, \sqrt, |式|, 関数呼び出し

import { bin, num, type Node, type RelOp, type Statement } from './ast';
import { CMD_FUNCTIONS, INVERSE, PLAIN_FUNCTIONS } from './builtins';
import { LatexError, tokenize, type Token } from './lexer';

const GREEK = new Set([
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta', 'theta', 'vartheta', 'iota',
  'kappa', 'lambda', 'mu', 'nu', 'xi', 'pi', 'rho', 'sigma', 'tau', 'upsilon', 'phi', 'varphi', 'chi',
  'psi', 'omega', 'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Phi', 'Psi', 'Omega',
]);

const REL_OPS = new Set(['=', '<', '>', '<=', '>=']);

export class ParseError extends Error {}

export function parseStatement(latex: string): Statement {
  try {
    return new Parser(tokenize(latex)).statement();
  } catch (e) {
    if (e instanceof LatexError) throw new ParseError(e.message);
    throw e;
  }
}

class Parser {
  private pos = 0;
  // 「|」だけで書かれた絶対値の中にいるか（中にいるとき「|」は閉じ記号とみなす）
  private absDepth = 0;

  constructor(private toks: Token[]) {}

  private peek(offset = 0): Token {
    return this.toks[Math.min(this.pos + offset, this.toks.length - 1)];
  }

  private next(): Token {
    return this.toks[this.pos++];
  }

  private isSym(v: string, tok = this.peek()): boolean {
    return tok.t === 'sym' && tok.v === v;
  }

  private expectSym(v: string) {
    const tok = this.next();
    if (!(tok.t === 'sym' && tok.v === v)) {
      throw new ParseError(`"${v}" が必要です（${describe(tok)} がありました）`);
    }
  }

  statement(): Statement {
    if (this.peek().t === 'eof') throw new ParseError('式が空です');
    const lhs = this.expr();
    const tok = this.peek();
    if (tok.t === 'eof') return { lhs };
    if (tok.t === 'sym' && REL_OPS.has(tok.v)) {
      this.next();
      const rhs = this.expr();
      const rest = this.peek();
      if (rest.t !== 'eof') {
        if (rest.t === 'sym' && REL_OPS.has(rest.v)) {
          throw new ParseError('a < x < b のような連続した不等式はまだ使えません');
        }
        throw new ParseError(`余分な ${describe(rest)} があります`);
      }
      return { lhs, op: tok.v as RelOp, rhs };
    }
    throw new ParseError(`余分な ${describe(tok)} があります`);
  }

  private expr(): Node {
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
      if (this.isSym('*') || this.isSym('/')) {
        const op = (this.next() as { v: '*' | '/' }).v;
        left = bin(op, left, this.unary());
      } else if (this.startsFactor()) {
        // 2x, xy, 3\sin x のような暗黙の掛け算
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
    return this.power();
  }

  private power(): Node {
    const base = this.postfix();
    if (this.isSym('^')) {
      this.next();
      return bin('^', base, this.script());
    }
    return base;
  }

  private postfix(): Node {
    let node = this.primary();
    while (this.isSym('!')) {
      this.next();
      node = { k: 'call', name: 'factorial', args: [node] };
    }
    return node;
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
      case 'cmd':
        return true;
      case 'sym':
        if (tok.v === '|') return this.absDepth === 0;
        return ['(', '[', '{', 'labs'].includes(tok.v);
      default:
        return false;
    }
  }

  private primary(): Node {
    const tok = this.next();

    if (tok.t === 'num') return num(parseFloat(tok.v));

    if (tok.t === 'sym') {
      switch (tok.v) {
        case '(':
        case '[': {
          const close = tok.v === '(' ? ')' : ']';
          const e = this.expr();
          if (this.isSym(',')) throw new ParseError('点 (a, b) はまだ使えません');
          this.expectSym(close);
          return e;
        }
        case '{':
          this.pos--;
          return this.group();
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
        case 'lbrace':
          throw new ParseError('{条件: 値} の条件分岐はまだ使えません');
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

    throw new ParseError('式が途中で終わっています');
  }

  // peek(offset) から始まるトークンが word を1文字ずつ綴っているか
  private matchLetters(offset: number, word: string): boolean {
    for (let i = 0; i < word.length; i++) {
      const t = this.peek(offset + i);
      if (t.t !== 'id' || t.v !== word[i]) return false;
    }
    return true;
  }

  // 変数名（添字つきも）と、その直後の (引数) を読む
  private identifier(base: string): Node {
    let name = base;
    if (this.isSym('_')) {
      this.next();
      name += '_' + this.subscriptText();
    }
    if (this.isSym('(')) {
      this.next();
      const args = this.argList(')');
      return { k: 'apply', name, args };
    }
    return { k: 'var', name };
  }

  // 添字を名前の一部として文字列にする（a_{1} → "a_1"）
  private subscriptText(): string {
    const read = (tok: Token): string => {
      if (tok.t === 'num' || tok.t === 'id') return tok.v;
      if (tok.t === 'cmd' && GREEK.has(tok.v)) return tok.v;
      throw new ParseError('添字に使えるのは今のところ文字と数字だけです');
    };
    if (!this.isSym('{')) return read(this.next());
    this.next();
    let s = '';
    while (!this.isSym('}')) {
      if (this.peek().t === 'eof') throw new ParseError('添字の "}" が閉じていません');
      s += read(this.next());
    }
    this.next();
    return s;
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
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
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
    if (name === 'operatorname' || name === 'mathrm' || name === 'text' || name === 'mathit') {
      const word = this.rawWord();
      if (word in INVERSE || CMD_FUNCTIONS.has(word) || PLAIN_FUNCTIONS.includes(word)) {
        return this.functionApp(word);
      }
      return this.identifier(word);
    }
    if (CMD_FUNCTIONS.has(name)) return this.functionApp(name);
    if (name === 'pi' || name === 'tau') return { k: 'var', name };
    if (GREEK.has(name)) return this.identifier(name);
    if (name === 'infty') return num(Infinity);
    throw new ParseError(`\\${name} はまだ使えません`);
  }

  // \operatorname{floor} の中身を文字列として読む
  private rawWord(): string {
    this.expectSym('{');
    let s = '';
    while (!this.isSym('}')) {
      const t = this.next();
      if (t.t !== 'id' && t.t !== 'num') throw new ParseError('関数名を読めません');
      s += t.v;
    }
    this.next();
    return s;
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
    while (this.startsFactor() && !this.startsFunction()) {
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
    case 'sym':
      if (tok.v === 'labs' || tok.v === 'rabs') return '"|"';
      return `"${tok.v}"`;
    default:
      return `"${tok.v}"`;
  }
}
