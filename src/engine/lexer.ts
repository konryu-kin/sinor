// LaTeX 文字列（MathLive が出力するもの）をトークン列に分解する。
// LaTeX の表記ゆれ（\cdot と \times、\le と \leq など）はここで吸収して、
// パーサーが見るトークンの種類をなるべく少なくする。

export type Token =
  | { t: 'num'; v: string }
  | { t: 'id'; v: string } // 1文字の変数名（x, y, a ...）
  | { t: 'cmd'; v: string } // \sin, \frac などのコマンド（\ を除いた名前）
  | { t: 'sym'; v: string } // + - * / ^ _ = < > <= >= != ( ) [ ] { } , : ! | ... labs rabs lbrace rbrace
  | { t: 'kw'; v: 'where' | 'for' } // パーサーが文字の並びから作るキーワード
  | { t: 'eof' };

export class LatexError extends Error {}

// 意味が同じコマンドを記号トークンにそろえる
const CMD_TO_SYM: Record<string, string> = {
  cdot: '*',
  times: '*',
  ast: '*',
  div: '/',
  le: '<=',
  leq: '<=',
  ge: '>=',
  geq: '>=',
  lt: '<',
  gt: '>',
  lparen: '(',
  rparen: ')',
  lbrack: '[',
  rbrack: ']',
  vert: '|',
  lvert: '|',
  rvert: '|',
  Vert: '||',
  lVert: '||',
  rVert: '||',
  mid: '|',
  ne: '!=',
  neq: '!=',
  lbrace: 'lbrace',
  rbrace: 'rbrace',
  colon: ':',
  ldots: '...',
  dots: '...',
  cdots: '...',
  prime: "'",
  lfloor: 'lfloor',
  rfloor: 'rfloor',
  lceil: 'lceil',
  rceil: 'rceil',
  mapsto: 'mapsto',
  longmapsto: 'mapsto',
  circ: 'circ',
  top: 'top',
};

// 読み飛ばすだけのコマンド（空白や大きさ指定）
const IGNORED_CMDS = new Set(['displaystyle', 'textstyle', 'quad', 'qquad', 'big', 'Big', 'bigg', 'Bigg', 'limits', 'nolimits']);

// MathLive が出力する TeX の省略記法（\frac12, \frac{y}2, \frac\pi2, \sqrt2 など）を
// 中括弧つきの形（\frac{1}{2}, \frac{y}{2}, \frac{\pi}{2}, \sqrt{2}）にそろえる
function expandTexArgs(src: string): string {
  if (!/\\(?:[dt]?frac|sqrt|overline|bar)(?![a-zA-Z])/.test(src)) return src;
  let out = '';
  let i = 0;

  const skipWs = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };

  // 対応する括弧 open..close までを読み、中身も再帰的に展開する
  const readBalanced = (open: string, close: string): string => {
    const start = i;
    let depth = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        i++;
        if (depth === 0) return open + expandTexArgs(src.slice(start + 1, i - 1)) + close;
        continue;
      }
      i++;
    }
    return src.slice(start);
  };

  // TeX の必須引数 1 つ（{...} または 1 コマンドまたは 1 文字）を必ず {...} の形で読む
  const readArg = (): string => {
    skipWs();
    if (i >= src.length) return '';
    if (src[i] === '{') return readBalanced('{', '}');
    if (src[i] === '\\') {
      const m = /^\\(?:[a-zA-Z]+|.)/.exec(src.slice(i));
      if (m) {
        i += m[0].length;
        return `{${m[0]}}`;
      }
    }
    const ch = src[i++];
    return `{${ch}}`;
  };

  while (i < src.length) {
    if (src[i] === '\\') {
      const m = /^\\([a-zA-Z]+)/.exec(src.slice(i));
      if (m) {
        const name = m[1];
        if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
          i += m[0].length;
          out += `\\${name}` + readArg() + readArg();
          continue;
        }
        if (name === 'sqrt') {
          i += m[0].length;
          let opt = '';
          const save = i;
          skipWs();
          if (src[i] === '[') opt = readBalanced('[', ']');
          else i = save;
          out += `\\sqrt${opt}` + readArg();
          continue;
        }
        if (name === 'overline' || name === 'bar') {
          i += m[0].length;
          out += `\\${name}` + readArg();
          continue;
        }
        out += m[0];
        i += m[0].length;
        continue;
      }
      // エスケープ記号（\{ など）はそのまま2文字進める
      out += src.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += src[i++];
  }
  return out;
}

// MathLive が誤って生成する二重 \operatorname{\operatorname{…}} や \mathrm{=}（記号のローマン体ラップ）を剥がす
function unwrapBrokenRoman(src: string): string {
  if (!/\\(?:operatorname|mathrm|text|textrm)\{/.test(src)) return src;
  let out = '';
  let i = 0;
  while (i < src.length) {
    const m = /^\\(operatorname|mathrm|text|textrm)\{/.exec(src.slice(i));
    if (m) {
      const startInner = i + m[0].length;
      let j = startInner;
      let depth = 1;
      while (j < src.length && depth > 0) {
        if (src[j] === '\\' && j + 1 < src.length) {
          j += 2;
          continue;
        }
        if (src[j] === '{') depth++;
        else if (src[j] === '}') depth--;
        j++;
      }
      if (depth === 0) {
        const inner = src.slice(startInner, j - 1);
        const unwrapped = unwrapBrokenRoman(inner);
        // 純粋な英数字（と空白）だけなら名前として保持し、括弧・演算子・入れ子コマンドを含むなら外側を剥がす
        if (/^[a-zA-Z0-9\s]+$/.test(unwrapped) && unwrapped.trim().length > 0) {
          out += `\\${m[1]}{${unwrapped}}`;
        } else {
          out += unwrapped;
        }
        i = j;
        continue;
      }
    }
    if (src[i] === '\\' && i + 1 < src.length) {
      out += src.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += src[i++];
  }
  return out;
}

export function tokenize(raw: string): Token[] {
  const src = expandTexArgs(unwrapBrokenRoman(raw));
  const out: Token[] = [];
  let i = 0;
  // \left / \right の直後の区切り文字を特別扱いするためのフラグ
  let pendingSide: 'left' | 'right' | null = null;

  const push = (tok: Token) => {
    if (pendingSide && tok.t === 'sym' && tok.v === '|') {
      // \left| と \right| は絶対値の開き・閉じとして区別できる
      out.push({ t: 'sym', v: pendingSide === 'left' ? 'labs' : 'rabs' });
    } else if (pendingSide && tok.t === 'sym' && tok.v === '||') {
      // \left\| と \right\| はノルムの開き・閉じとして区別できる
      out.push({ t: 'sym', v: pendingSide === 'left' ? 'lnorm' : 'rnorm' });
    } else {
      out.push(tok);
    }
    pendingSide = null;
  };

  while (i < src.length) {
    const c = src[i];

    if (/\s/.test(c)) {
      i++;
      continue;
    }

    if (c === '\\') {
      const m = /^\\([a-zA-Z]+)/.exec(src.slice(i));
      if (m) {
        const name = m[1];
        i += m[0].length;
        if (name === 'left' || name === 'mleft' || name === 'bigl' || name === 'Bigl') {
          pendingSide = 'left';
          continue;
        }
        if (name === 'right' || name === 'mright' || name === 'bigr' || name === 'Bigr') {
          pendingSide = 'right';
          continue;
        }
        if (IGNORED_CMDS.has(name)) continue;
        if (name === 'exponentialE') {
          push({ t: 'id', v: 'e' });
          continue;
        }
        if (name === 'placeholder') {
          // \placeholder{} の中括弧まで読み飛ばし、トークンとして残す（cases の空の条件欄では「それ以外」として使える）
          if (src[i] === '{') {
            let depth = 1;
            i++;
            while (i < src.length && depth > 0) {
              if (src[i] === '{') depth++;
              else if (src[i] === '}') depth--;
              i++;
            }
          }
          push({ t: 'sym', v: 'placeholder' });
          continue;
        }
        const sym = CMD_TO_SYM[name];
        push(sym ? { t: 'sym', v: sym } : { t: 'cmd', v: name });
        continue;
      }
      // \, \; \! \  などの空白コマンド、\{ \} \| \\ などの記号
      const next = src[i + 1];
      i += 2;
      if (next === '{') push({ t: 'sym', v: 'lbrace' });
      else if (next === '}') push({ t: 'sym', v: 'rbrace' });
      else if (next === '|') push({ t: 'sym', v: '||' });
      else if (next === '\\') push({ t: 'sym', v: '\\\\' });
      else if (pendingSide && next === '.') pendingSide = null;
      continue;
    }

    if (pendingSide && c === '.') {
      // \left. / \right. は「区切りなし」
      pendingSide = null;
      i++;
      continue;
    }

    if (src.startsWith('...', i)) {
      push({ t: 'sym', v: '...' });
      i += 3;
      continue;
    }

    if (/[0-9.]/.test(c)) {
      const m = /^(\d+(?:\.\d+)?|\.\d+)/.exec(src.slice(i));
      if (!m) throw new LatexError(`数値を読めません: ${src.slice(i, i + 5)}`);
      push({ t: 'num', v: m[1] });
      i += m[1].length;
      continue;
    }

    if (/[a-zA-Z]/.test(c)) {
      push({ t: 'id', v: c });
      i++;
      continue;
    }

    if (c === '≥') {
      push({ t: 'sym', v: '>=' });
      i++;
      continue;
    }
    if (c === '≤') {
      push({ t: 'sym', v: '<=' });
      i++;
      continue;
    }
    if (c === '≠') {
      push({ t: 'sym', v: '!=' });
      i++;
      continue;
    }
    if (c === '−') {
      push({ t: 'sym', v: '-' });
      i++;
      continue;
    }
    if (c === '×' || c === '·') {
      push({ t: 'sym', v: '*' });
      i++;
      continue;
    }
    if (c === '÷') {
      push({ t: 'sym', v: '/' });
      i++;
      continue;
    }
    if (c === '↦') {
      push({ t: 'sym', v: 'mapsto' });
      i++;
      continue;
    }
    if (c === '∘') {
      push({ t: 'sym', v: 'circ' });
      i++;
      continue;
    }
    if (c === '⊤') {
      push({ t: 'sym', v: 'top' });
      i++;
      continue;
    }

    if ((c === '<' || c === '>' || c === '!') && src[i + 1] === '=') {
      push({ t: 'sym', v: c + '=' });
      i += 2;
      continue;
    }

    if ("+-*/^_=<>()[]{},:;!|'&".includes(c)) {
      push({ t: 'sym', v: c });
      i++;
      continue;
    }

    throw new LatexError(`使えない文字です: "${c}"`);
  }

  // >\; = や < = のように空白コマンドを挟んで入った >= / <= を 1 トークンにまとめる（5! = 120 のため ! はまとめない）
  const merged: Token[] = [];
  for (let k = 0; k < out.length; k++) {
    const cur = out[k];
    const nxt = out[k + 1];
    if (cur.t === 'sym' && (cur.v === '<' || cur.v === '>') && nxt?.t === 'sym' && nxt.v === '=') {
      merged.push({ t: 'sym', v: cur.v + '=' });
      k++;
    } else {
      merged.push(cur);
    }
  }
  merged.push({ t: 'eof' });
  return merged;
}
