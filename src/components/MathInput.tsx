// MathLive の <math-field> を React から使うためのラッパー。
// math-field は自分で状態を持つ Web Component なので、React からは作成と値の同期だけ行う。

import { MathfieldElement } from 'mathlive';
import { useEffect, useRef, useState } from 'react';
import { ensureVisibleAboveKeyboard, installSinorVirtualKeyboard } from './virtualKeyboard';

interface Props {
  value: string;
  focused?: boolean;
  // 上下の行から矢印キーで移ってきたときのカーソル位置
  focusEdge?: 'top' | 'bottom';
  focusTick?: number;
  readOnly?: boolean;
  // ユーザー定義の複数文字の関数名。打つと自動で立体の関数名になる
  words: string[];
  onChange: (latex: string) => void;
  onEnter: () => void;
  onDeleteEmpty: () => void;
  onMovePrevRow?: () => void;
  onMoveNextRow?: () => void;
  onFocus: () => void;
}

// sinor 独自のキーワード・命令の入力補助。
// \text{…} にすると後ろに打つ文字まで文章モードになってしまうので、\operatorname{…} を使う
const BASE_SHORTCUTS: Record<string, string> = {
  where: '\\operatorname{where}',
  for: '\\operatorname{for}',
  cases: '\\begin{cases}#?&#?\\\\#?&#?\\end{cases}',
  otherwise: '\\operatorname{otherwise}',
  floor: '\\operatorname{floor}',
  ceil: '\\operatorname{ceil}',
  round: '\\operatorname{round}',
  sign: '\\operatorname{sign}',
  mod: '\\operatorname{mod}',
  abs: '\\operatorname{abs}',
  // 複素数
  Re: '\\operatorname{Re}',
  Im: '\\operatorname{Im}',
  conj: '\\operatorname{conj}',
  arg: '\\arg',
  // 行列
  det: '\\det',
  tr: '\\operatorname{tr}',
  pmatrix: '\\begin{pmatrix}#?&#?\\\\#?&#?\\end{pmatrix}',
  bmatrix: '\\begin{bmatrix}#?&#?\\\\#?&#?\\end{bmatrix}',
};

// ローマン体の名前。MathLive は \operatorname{\mathrm{speed}} のように入れ子で出す
const ROMAN = /^\\(?:operatorname|mathrm)\{(?:\\mathrm\{([a-zA-Z][a-zA-Z0-9]*)\}|([a-zA-Z][a-zA-Z0-9]*))\}$/;

// 文章モードで打った文字の並び（\text{speeds} や \text{media223}）
const TEXT_WORD = /^\\text\{([a-zA-Z0-9]+)\}$/;

// 微分 \frac{d}{\differentialD x} や \frac{d}{dx}、積分 \int_{a}^{b} ... ds の d を立体（\differentialD）にそろえる
function normalizeDifferentialD(latex: string): string {
  let out = latex.replace(
    /\\([dt]?frac)\{d(\^[0-9]|\^\{[0-9]+\})?\}\{(?:\\differentialD\s*|\\mathrm\{d\}|d)([a-zA-Z]|\\[a-zA-Z]+)(\^[0-9]|\^\{[0-9]+\})?\}/g,
    (m, frac, n1 = '', v, n2 = '') => {
      if (n1 !== n2) return m;
      return `\\${frac}{\\differentialD${n1}}{\\differentialD ${v}${n2}}`;
    },
  );
  if (out.includes('\\int')) {
    out = out.replace(
      /(\\int(?:\s*_(?:\{[^{}]*\}|.)\s*\^(?:\{[^{}]*\}|.)|\s*\^(?:\{[^{}]*\}|.)\s*_(?:\{[^{}]*\}|.))[^]*?)(?<!\\[a-zA-Z]*)(?:\\mathrm\{d\}|d)([a-zA-Z]|\\(?:alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|rho|sigma|tau|upsilon|phi|chi|psi|omega))(?=$|[\s)\]},:=<>\\]|\\(?:right|operatorname|text))/g,
      (m, head, v) => {
        if (/\\(?:operatorname|mathrm|text)\{[a-zA-Z]*$/.test(head)) return m;
        return `${head}\\differentialD ${v}`;
      },
    );
  }
  return out;
}

// カーソル直前の LaTeX から、数字キーを自動で下付き添字にするか判定する
//   'new':    x + 1 → x_{1}（変数1文字・ギリシャ文字・atan の直後）
//   'append': x_{1} + 2 → x_{12}（既存の数字添字の直後）
function inSubscript(before: string): boolean {
  const stack: ('sub' | 'other')[] = [];
  for (let i = 0; i < before.length; i++) {
    const c = before[i];
    if (c === '\\' && i + 1 < before.length) {
      i++;
      continue;
    }
    if (c === '{') stack.push(before[i - 1] === '_' ? 'sub' : 'other');
    else if (c === '}') stack.pop();
  }
  return stack.includes('sub');
}

const GREEK_VAR_RE =
  /^\\(?:alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|rho|sigma|tau|upsilon|phi|chi|psi|omega)$/;

const countCarets = (s: string) => (s.match(/\^/g) ?? []).length;

// カーソルが \mathrm{…} / \operatorname{…} / \text{…} / {\rm …} の中にあるか、直前がその末尾か
function inRomanWord(before: string): boolean {
  const stack: ('roman' | 'other')[] = [];
  for (let i = 0; i < before.length; i++) {
    const c = before[i];
    if (c === '\\') {
      const m = /^\\(mathrm|operatorname|text|textrm)\{/.exec(before.slice(i));
      if (m) {
        stack.push('roman');
        i += m[0].length - 1;
        continue;
      }
      i++;
      continue;
    }
    if (c === '{') {
      if (/^\{\\rm(?![a-zA-Z])/.test(before.slice(i))) stack.push('roman');
      else stack.push('other');
    } else if (c === '}') {
      stack.pop();
    }
  }
  if (stack.includes('roman')) return true;
  // MathLive は \rm で入力中、カーソル直前を \mathrm{foo} のように閉じて返すことがある
  if (/\\(?:mathrm|operatorname|text|textrm)\{[a-zA-Z0-9]*\}$/.test(before) || /\{\\rm\s+[a-zA-Z0-9]*\}$/.test(before)) {
    return true;
  }
  return false;
}

function autoSubscriptMode(mf: MathfieldElement): 'new' | 'append' | null {
  const pos = mf.position;
  if (pos <= 0) return null;
  const before = mf.getValue(0, pos, 'latex');
  if (!before || inSubscript(before)) return null;
  const after = mf.getValue(pos, mf.lastOffset, 'latex');
  // べき乗（x^{|} や x_1^{|}）の直後にいるときは添字にしない
  if (countCarets(before) + countCarets(after) < countCarets(mf.value)) return null;
  // MathLive は下付き添字の中（a_{x|} や a_{1|}）でも閉じた LaTeX "a_{x}" を返す。
  // 次の 1 ステップが「下付きから抜けるだけ」（LaTeX が変わらない）か、前後結合で構造がズレるなら下付きの中にいる
  const insideSub =
    (pos < mf.lastOffset && mf.getValue(0, pos + 1, 'latex') === before) ||
    (/_(?:\{[^{}]*\}|[^\s{])$/.test(before) && after.length > 0 && before + after !== mf.value);
  if (insideSub) return null;
  // 数字添字の外側直後（x_{1}| + 2 → x_{12}）だけは追記する
  if (/(?:_[0-9]|_\{[0-9]+\})$/.test(before)) return 'append';
  // それ以外の添字直後（a_{x}| など）では自動で下付きを作らない
  if (/_(?:\{[^{}]*\}|[^\s{])$/.test(before)) return null;
  // 1 つ前の原子が空なら、空の分数・平方根・括弧の先頭などにいるので添字にしない
  const prevAtom = mf.getValue(pos - 1, pos, 'latex');
  if (!prevAtom) return null;
  if (/\\operatorname\{atan\}$/.test(before)) return 'new';
  // \rm / \mathrm / \operatorname / \text の中や直後で数字を打ったときは、添字にせず名前の一部にする
  if (inRomanWord(before)) return null;
  if (GREEK_VAR_RE.test(prevAtom)) return 'new';
  if (/^[a-zA-Z]$/.test(prevAtom)) return 'new';
  return null;
}

// 「"」を押したとき。
//   1回目: 文章モードにする（打った文字は立体のまま、定義済みの名前への自動変換も起きない）
//   2回目: 数式に戻り、1回目からあいだに打った文字をローマン体の名前 \operatorname{…} にする
//   文字を選んでいるとき: 選んだ文字をローマン体に、ローマン体の名前ならイタリックの文字に戻す
// MathLive が \mathrm / \operatorname 挿入後に保持する書式（\mathrm{=} の原因）をリセットする
function resetStyle(mf: MathfieldElement) {
  const internal = (mf as unknown as { _mathfield?: { defaultStyle?: Record<string, unknown> } })._mathfield;
  if (internal) internal.defaultStyle = {};
}

// カーソルが \operatorname{…} の中にあるか
function inOperatorname(before: string): boolean {
  const stack: ('op' | 'other')[] = [];
  for (let i = 0; i < before.length; i++) {
    const c = before[i];
    if (c === '\\') {
      const m = /^\\operatorname\{/.exec(before.slice(i));
      if (m) {
        stack.push('op');
        i += m[0].length - 1;
        continue;
      }
      i++;
      continue;
    }
    if (c === '{') stack.push('other');
    else if (c === '}') stack.pop();
  }
  return stack.includes('op');
}

// ダッシュ「'」（変数名用）を確実に上付き prime として入れる。
// 直前が既に ^{\prime} / ^\prime のときは同じ上付きに追加し、二重上付きを避ける（x' → x''）。
function insertSinorPrime(mf: MathfieldElement): void {
  const pos = mf.position;
  const before = mf.getValue(0, pos, 'latex');
  if (/(?:\^\\prime|\^\{(?:\\prime|\s)*\})$/.test(before) && pos > 0) {
    mf.executeCommand('moveToPreviousChar');
    mf.insert('\\prime', { selectionMode: 'after' });
    mf.executeCommand('moveToNextChar');
  } else {
    mf.insert('^{\\prime}', { selectionMode: 'after' });
  }
}

function onQuote(mf: MathfieldElement) {
  if (!mf.selectionIsCollapsed) {
    let [start, end] = mf.selection.ranges[0];
    if (start > end) [start, end] = [end, start];
    const latex = mf.getValue(start, end, 'latex');
    const roman = ROMAN.exec(latex) ?? TEXT_WORD.exec(latex);
    const replacement = roman ? (roman[1] ?? roman[2]) : /^[a-zA-Z][a-zA-Z0-9]*$/.test(latex) ? `\\operatorname{${latex}}` : null;
    if (replacement) mf.insert(replacement, { insertionMode: 'replaceSelection', selectionMode: 'after' });
    return;
  }
  if (mf.mode !== 'text') {
    mf.executeCommand(['switchMode', 'text']);
    return;
  }
  mf.executeCommand(['switchMode', 'math']);
  // 文章モードの文字は1文字ずつ位置があるので、文字の数だけ戻る
  // （添字の始まりの位置でも同じ文字列が返るので、文字数と位置の数が合うところまでにする）
  const end = mf.position;
  let start = end;
  while (start > 0 && TEXT_WORD.exec(mf.getValue(start - 1, end, 'latex'))?.[1].length === end - start + 1) start--;
  if (start === end) {
    resetStyle(mf);
    return;
  }
  const word = TEXT_WORD.exec(mf.getValue(start, end, 'latex'))![1];
  mf.selection = { ranges: [[start, end]] };
  mf.insert(`\\operatorname{${word}}`, { insertionMode: 'replaceSelection', selectionMode: 'after' });
  // 後続の (x, y) や = が \mathrm / \operatorname に吸い込まれないよう書式をリセットする
  resetStyle(mf);
}

// 選択範囲の四角（.ML__selection）を、全部を囲む1つの四角にまとめる
function unifySelection(mf: MathfieldElement) {
  const boxes = [...(mf.shadowRoot?.querySelectorAll<HTMLElement>('.ML__selection') ?? [])];
  if (boxes.length === 0) return;
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    const x = parseFloat(b.style.left);
    const y = parseFloat(b.style.top);
    const w = parseFloat(b.style.width) || 0;
    const h = parseFloat(b.style.height) || 0;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + w);
    bottom = Math.max(bottom, y + h);
  }
  if (!(right > left && bottom > top)) return;
  const [first, ...rest] = boxes;
  // 何度呼んでも同じ結果になるように、囲む四角そのものにする（余白は足さない）
  Object.assign(first.style, {
    left: `${left}px`,
    top: `${top}px`,
    width: `${right - left}px`,
    height: `${bottom - top}px`,
    borderRadius: '2px',
  });
  for (const b of rest) b.style.display = 'none';
}

const countCases = (s: string) =>
  Math.min(
    (s.match(/\\begin\{(?:d?cases|[pb]?matrix|smallmatrix)\}/g) ?? []).length,
    (s.match(/\\end\{(?:d?cases|[pb]?matrix|smallmatrix)\}/g) ?? []).length,
  );

// カーソルが \begin{cases} ... \end{cases} の中にあるか
function inCases(mf: MathfieldElement): boolean {
  const total = countCases(mf.value);
  if (total === 0) return false;
  const before = mf.getValue(0, mf.position, 'latex');
  const after = mf.getValue(mf.position, mf.lastOffset, 'latex');
  return countCases(before) + countCases(after) < total;
}

// 複数段の式で、各段のインデント段数を決める。
// 1段目は 0、2段目以降は基本 1 段字下げ。\{ ... \} の中はさらに字下げし、\} で始まる段は戻す
function lineIndents(lines: string[]): number[] {
  const out: number[] = [];
  let brace = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const startsClose = /^(?:\\left\.|\\right|\\big[lr]?|\\Big[lr]?)*\s*(?:\\\}|\\rbrace\b|\})/.test(trimmed);
    const effective = Math.max(0, brace - (startsClose ? 1 : 0));
    // 閉じ括弧だけの段が最外周に戻ったときはインデント 0、それ以外の2段目以降は最低 1 段字下げ
    out.push(i === 0 ? 0 : startsClose && effective === 0 ? 0 : Math.max(1, effective));
    // この段に含まれる \{ と \} の増減を数える
    const opens = (trimmed.match(/\\\{|\\lbrace\b/g) ?? []).length;
    const closes = (trimmed.match(/\\\}|\\rbrace\b/g) ?? []).length;
    brace = Math.max(0, brace + opens - closes);
  }
  return out;
}

// Shift+Enter でカーソル位置で式を前後に分ける。分数や括弧の途中なら分けずに下に空行を足す
function splitAtCursor(mf: MathfieldElement): [string, string] {
  const pos = mf.position;
  const end = mf.lastOffset;
  if (pos <= 0) return ['', mf.value];
  if (pos >= end) return [mf.value, ''];
  const before = mf.getValue(0, pos, 'latex');
  const after = mf.getValue(pos, end, 'latex');
  let depth = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] === '\\') {
      i++;
      continue;
    }
    if (before[i] === '{') depth++;
    else if (before[i] === '}') depth--;
    if (depth < 0) return [mf.value, ''];
  }
  return depth === 0 ? [before, after] : [mf.value, ''];
}

interface FocusReq {
  index: number;
  pos: 'start' | 'end';
  seq: number;
}

export function MathInput(props: Props) {
  const lines = props.value.split('\n');
  const indents = lineIndents(lines);
  const [focusReq, setFocusReq] = useState<FocusReq | null>(null);
  const seq = useRef(0);
  const lastTick = useRef(0);
  const requestFocus = (index: number, pos: 'start' | 'end') => setFocusReq({ index, pos, seq: ++seq.current });

  // 別の行から ↑ / ↓ でフォーカスが移ってきた瞬間だけ、先頭段または最終段へカーソルを置く
  useEffect(() => {
    if (!props.focused || !props.focusEdge || !props.focusTick || props.focusTick === lastTick.current) return;
    lastTick.current = props.focusTick;
    if (props.focusEdge === 'bottom') requestFocus(lines.length - 1, 'end');
    else requestFocus(0, 'start');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focused, props.focusEdge, props.focusTick]);

  const updateLine = (i: number, next: string) => {
    const copy = [...lines];
    copy[i] = next;
    props.onChange(copy.join('\n'));
  };

  const splitLine = (i: number, before: string, after: string) => {
    const copy = [...lines];
    copy.splice(i, 1, before, after);
    props.onChange(copy.join('\n'));
    requestFocus(i + 1, 'start');
  };

  const mergeWithPrev = (i: number, rest: string) => {
    if (i === 0) {
      if (lines.length === 1 && rest === '') props.onDeleteEmpty();
      return;
    }
    const copy = [...lines];
    copy[i - 1] = copy[i - 1] + rest;
    copy.splice(i, 1);
    props.onChange(copy.join('\n'));
    requestFocus(i - 1, 'end');
  };

  return (
    <div className={'math-input' + (lines.length > 1 ? ' multiline' : '')}>
      {lines.map((line, i) => (
        <MathLine
          key={i}
          value={line}
          indent={indents[i]}
          focused={props.focused && (focusReq ? focusReq.index === i : i === 0)}
          focusPos={focusReq && focusReq.index === i ? focusReq.pos : undefined}
          focusSeq={focusReq && focusReq.index === i ? focusReq.seq : 0}
          readOnly={props.readOnly}
          words={props.words}
          canMoveUp={i > 0 || !!props.onMovePrevRow}
          canMoveDown={i < lines.length - 1 || !!props.onMoveNextRow}
          onChange={(v) => updateLine(i, v)}
          onEnter={props.onEnter}
          onNewLine={(before, after) => splitLine(i, before, after)}
          onBackspaceStart={(rest) => mergeWithPrev(i, rest)}
          onMoveUp={() => (i > 0 ? requestFocus(i - 1, 'end') : props.onMovePrevRow?.())}
          onMoveDown={() => (i < lines.length - 1 ? requestFocus(i + 1, 'start') : props.onMoveNextRow?.())}
          onFocus={props.onFocus}
        />
      ))}
    </div>
  );
}

interface LineProps {
  value: string;
  indent: number;
  focused?: boolean;
  focusPos?: 'start' | 'end';
  focusSeq: number;
  readOnly?: boolean;
  words: string[];
  canMoveUp: boolean;
  canMoveDown: boolean;
  onChange: (latex: string) => void;
  onEnter: () => void;
  onNewLine: (before: string, after: string) => void;
  onBackspaceStart: (rest: string) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onFocus: () => void;
}

// 補完候補に出す組み込み関数・キーワード（標準ライブラリやユーザー定義は program.words から自動追加される）
const AC_BUILTINS = [
  'sin', 'cos', 'tan', 'sec', 'csc', 'cot',
  'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'arcsinh', 'arccosh', 'arctanh',
  'sqrt', 'exp', 'ln', 'log', 'abs', 'sign', 'sgn',
  'floor', 'ceil', 'round', 'mod', 'min', 'max', 'gcd', 'lcm', 'binom', 'Gamma',
  'arg', 'conj', 'Re', 'Im',
  'det', 'tr', 'top',
  'where', 'for', 'otherwise', 'cases',
];

const TEX_CMDS = new Set([
  'sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'ln', 'log', 'exp', 'min', 'max', 'gcd', 'arg', 'det', 'top',
  'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh', 'Gamma',
]);

interface AcTarget {
  kind: 'plain' | 'roman' | 'sub' | 'sub-outer';
  prefix: string;
  // 置換対象となるカーソル直前の LaTeX 部分文字列（selection 範囲の特定に使う）
  rawMatch: string;
  deleteCount: number;
  base?: string;
  subPrefix?: string;
}

// カーソル直前の入力から補完対象を抽出する。
// - 下付き添字の途中（a_{m|} / a_{|}）および直後（t_1| / t_{12}|）
// - \mathrm / \operatorname / \text / {\rm …} の中・直後（分割された \mathrm{media}22 も結合して拾う）
// - 通常入力（2文字以上の英数字）
function trailingCompletion(mf: MathfieldElement, allowSingle = false): AcTarget | null {
  if (!mf.selectionIsCollapsed || mf.mode === 'latex' || mf.readOnly) return null;
  const pos = mf.position;
  // 上付き添字の中（例: A^{top|} や (x, y)^{to|}）では、同じ superscript ブランチ内の末尾英数字だけを抽出する
  const model = (mf as unknown as {
    _mathfield?: { model?: { at: (i: number) => MlAtomLike | undefined } };
  })._mathfield?.model;
  const curAtom = model?.at(pos);
  if (model && curAtom && curAtom.parentBranch === 'superscript') {
    let branchStart = pos;
    while (branchStart > 0) {
      const prev = model.at(branchStart - 1);
      if (!prev || prev.parent !== curAtom.parent || prev.parentBranch !== 'superscript') break;
      branchStart--;
    }
    const supBefore = mf.getValue(branchStart, pos, 'latex');
    const sm = supBefore.match(
      allowSingle ? /(^|[^\\a-zA-Z])([a-zA-Z][a-zA-Z0-9]{0,23})$/ : /(^|[^\\a-zA-Z])([a-zA-Z][a-zA-Z0-9]{1,23})$/,
    );
    if (sm) return { kind: 'plain', prefix: sm[2], rawMatch: sm[2], deleteCount: sm[2].length };
    return null;
  }
  const before = mf.getValue(0, pos, 'latex');
  if (!before) return null;

  // 1. 下付き添字の中（例: a_{m|} や \operatorname{hash}_{2|} や a_{|}）
  const atSubInside =
    inSubscript(before) ||
    (pos < mf.lastOffset && mf.getValue(0, pos + 1, 'latex') === before && /_(?:\{[^{}]*\}|[^\s{])$/.test(before));
  if (atSubInside) {
    const sm = before.match(/(?:\\(?:mathrm|operatorname)\{([a-zA-Z][a-zA-Z0-9]*)\}|([a-zA-Z]))_\{?([a-zA-Z0-9,]*)\}?$/);
    if (sm) {
      const base = sm[1] ?? sm[2];
      const subPrefix = sm[3] ?? '';
      return {
        kind: 'sub',
        base,
        subPrefix,
        prefix: `${base}_${subPrefix}`,
        rawMatch: subPrefix,
        deleteCount: subPrefix.length,
      };
    }
  }

  // 1b. 下付き添字の外側直後（例: t_1| や t_{12}| や \operatorname{hash}_2|）
  const subOut = before.match(/((?:\\(?:mathrm|operatorname)\{([a-zA-Z][a-zA-Z0-9]*)\}|([a-zA-Z]))_(?:\{([a-zA-Z0-9,]+)\}|([a-zA-Z0-9])))$/);
  if (subOut) {
    const base = subOut[2] ?? subOut[3];
    const subPrefix = subOut[4] ?? subOut[5] ?? '';
    return {
      kind: 'sub-outer',
      base,
      subPrefix,
      prefix: `${base}_${subPrefix}`,
      rawMatch: subOut[1],
      deleteCount: base.length + 1 + subPrefix.length,
    };
  }

  // 2. \mathrm / \operatorname / \text / {\rm …} の中・直後（数字で分割された \mathrm{media}22\mathrm{AM} にも対応）
  const splitRoman = before.match(/((?:\\(?:mathrm|text|textrm)\{[a-zA-Z0-9]+\}|\{\\rm\s+[a-zA-Z0-9]+\}|[0-9]+)+)$/);
  if (splitRoman && /\\(?:mathrm|text|textrm)\{|\\rm\b/.test(splitRoman[1])) {
    const joined = splitRoman[1]
      .replace(/\\(?:mathrm|text|textrm)\{([a-zA-Z0-9]+)\}/g, '$1')
      .replace(/\{\\rm\s+([a-zA-Z0-9]+)\}/g, '$1');
    if (/^[a-zA-Z][a-zA-Z0-9]{1,23}$/.test(joined)) {
      return { kind: 'roman', prefix: joined, rawMatch: splitRoman[1], deleteCount: joined.length };
    }
  }
  const rm = before.match(/(\\(?:mathrm|operatorname|text|textrm)\{(?:\\mathrm\{)?([a-zA-Z][a-zA-Z0-9]{1,23})\}?\}?)$/);
  if (rm) {
    return { kind: 'roman', prefix: rm[2], rawMatch: rm[1], deleteCount: rm[2].length };
  }
  const rmOld = before.match(/(\{\\rm\s+([a-zA-Z][a-zA-Z0-9]{1,23})\}?|\\rm\s+([a-zA-Z][a-zA-Z0-9]{1,23}))$/);
  if (rmOld) {
    const word = rmOld[2] ?? rmOld[3];
    return { kind: 'roman', prefix: word, rawMatch: rmOld[1], deleteCount: word.length };
  }

  // 3. 通常の英数字入力（LaTeX 命令 \sin などの途中は無視）
  const m = before.match(allowSingle ? /(^|[^\\a-zA-Z])([a-zA-Z][a-zA-Z0-9]{0,23})$/ : /(^|[^\\a-zA-Z])([a-zA-Z][a-zA-Z0-9]{1,23})$/);
  if (m) return { kind: 'plain', prefix: m[2], rawMatch: m[2], deleteCount: m[2].length };
  return null;
}

function filterAcItems(target: AcTarget, words: string[], priorityWords?: string[]): string[] {
  const priority = priorityWords && priorityWords.length > 0 ? priorityWords : [];
  const pool = Array.from(new Set([...priority, ...words, ...AC_BUILTINS]));
  const low = target.prefix.toLowerCase();
  if ((target.kind === 'sub' || target.kind === 'sub-outer') && target.base) {
    const baseLow = target.base.toLowerCase() + '_';
    const subLow = (target.subPrefix ?? '').toLowerCase();
    return pool
      .filter((w) => {
        const wl = w.toLowerCase();
        if (target.kind === 'sub-outer' && wl === low) return false;
        return wl.startsWith(baseLow) && wl.slice(baseLow.length).startsWith(subLow);
      })
      .slice(0, 6);
  }
  const prioritySet = new Set(priority.map((w) => w.toLowerCase()));
  const prioExact: string[] = [];
  const prioStarts: string[] = [];
  const exact: string[] = [];
  const starts: string[] = [];
  const loose: string[] = [];
  for (const w of pool) {
    const wl = w.toLowerCase();
    const isPrio = prioritySet.has(wl);
    if (target.prefix.length === 1) {
      // 1文字変数を打ち終わった直後に [ x Tab ] が残って UI を塞がないように、1文字の完全一致は出さない
      if (!isPrio || wl === low) continue;
    }
    if (wl === low) {
      if (isPrio) prioExact.push(w);
      // 通常入力で既に完全一致している単語も Tab で \operatorname に確定できるよう先頭に出す
      else if (target.kind === 'plain' || (target.kind === 'roman' && w !== target.prefix)) exact.push(w);
    } else if (wl.startsWith(low)) {
      if (isPrio) prioStarts.push(w);
      else starts.push(w);
    } else if (w.includes('_') && wl.replace(/_/g, '').startsWith(low)) {
      loose.push(w);
    }
  }
  return [...prioExact, ...prioStarts, ...exact, ...starts, ...loose].slice(0, 6);
}

// end から左へオフセットをたどり、getValue(start, end, 'latex') が rawMatch に一致する開始位置を返す
function findRangeStart(mf: MathfieldElement, end: number, rawMatch: string): number {
  if (!rawMatch) return end;
  const maxScan = Math.min(end, rawMatch.length + 12);
  for (let d = 1; d <= maxScan; d++) {
    const start = end - d;
    const v = mf.getValue(start, end, 'latex');
    if (v === rawMatch) return start;
  }
  return -1;
}

// \mathrm{…} / {\rm …} / " テキストモードの末尾で → キーを押したとき、\operatorname{…} に確定して外へ抜ける
// MathLive の \frac{#@}{#?} は RIGHT_DELIM のキーが "\\rfloor" なのに atom.value が "⌋" (U+230B) のため、
// \lfloor x \rfloor や \lceil x \rceil の後ろで / を押すと y = ごと分子に吸い込まれてしまう。
// 閉じ括弧の対応表を補い、= / + / - / 空白 / , などで確実に止まる分子範囲を計算する。
const CLOSE_TO_OPEN: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
  '\\}': '\\{',
  '\\rbrace': '\\lbrace',
  '\\rparen': '\\lparen',
  '\\rbrack': '\\lbrack',
  '\\rfloor': '\\lfloor',
  '\u230b': '\u230a',
  '\\rceil': '\\lceil',
  '\u2309': '\u2308',
  '\\rangle': '\\langle',
  '\u27e9': '\u27e8',
  '\u232a': '\u2329',
};

const OPEN_EQUIV: Record<string, string> = {
  '\\lfloor': '\u230a',
  '\u230a': '\\lfloor',
  '\\lceil': '\u2308',
  '\u2308': '\\lceil',
  '\\langle': '\u27e8',
  '\u27e8': '\\langle',
  '\u2329': '\\langle',
};

const KEYWORD_OPS = new Set(['where', 'for', 'otherwise']);

interface MlFracAtom {
  type?: string;
  value?: string;
  command?: string;
  isFirstSibling?: boolean;
  leftSibling?: MlFracAtom | null;
  body?: MlFracAtom[];
}

function getCloseMatch(atom: MlFracAtom): string | undefined {
  if (atom.value && atom.value in CLOSE_TO_OPEN) return CLOSE_TO_OPEN[atom.value];
  if (atom.command && atom.command in CLOSE_TO_OPEN) return CLOSE_TO_OPEN[atom.command];
  return undefined;
}

function matchesOpen(atom: MlFracAtom, expected: string): boolean {
  const equiv = OPEN_EQUIV[expected];
  return (
    atom.value === expected ||
    atom.command === expected ||
    (equiv !== undefined && (atom.value === equiv || atom.command === equiv))
  );
}

function isKeywordOp(atom: MlFracAtom): boolean {
  if (atom.command !== '\\operatorname' && atom.command !== '\\operatorname*') return false;
  const text = (atom.body ?? [])
    .filter((b) => b.type !== 'first' && typeof b.value === 'string')
    .map((b) => b.value)
    .join('');
  return KEYWORD_OPS.has(text);
}

function isNumeratorAtom(atom: MlFracAtom): boolean {
  if (!atom.type) return false;
  if (atom.type === 'extensible-symbol') return false;
  if (isKeywordOp(atom)) return false;
  return /^(mord|surd|subsup|leftright|mop|mclose)$/.test(atom.type);
}

function insertSinorFraction(mf: MathfieldElement): boolean {
  if (mf.readOnly || mf.mode !== 'math' || !mf.selectionIsCollapsed) return false;
  const model = (mf as unknown as {
    _mathfield?: {
      model?: {
        at: (i: number) => MlFracAtom | undefined;
        offsetOf: (a: MlFracAtom) => number;
      };
    };
  })._mathfield?.model;
  if (!model) return false;

  const endPos = mf.position;
  const atomAtCursor = model.at(endPos);
  if (!atomAtCursor || atomAtCursor.isFirstSibling) {
    mf.insert('\\frac{#?}{#?}', { selectionMode: 'placeholder' });
    return true;
  }

  let atom: MlFracAtom = atomAtCursor;
  const stack: string[] = [];
  let unmatched = false;

  while (!atom.isFirstSibling) {
    const closeOpen = getCloseMatch(atom);
    if (atom.type === 'mclose' && closeOpen) {
      stack.unshift(closeOpen);
    } else if (stack.length > 0) {
      if (atom.type === 'mopen' && matchesOpen(atom, stack[0])) {
        stack.shift();
      } else if (atom.type === 'mrel' && atom.value === '=') {
        unmatched = true;
        break;
      }
    } else if (!isNumeratorAtom(atom)) {
      break;
    }
    const left = atom.leftSibling;
    if (!left) break;
    atom = left;
  }

  if (unmatched || stack.length > 0 || atom === atomAtCursor) {
    mf.insert('\\frac{#?}{#?}', { selectionMode: 'placeholder' });
    return true;
  }

  const startPos = model.offsetOf(atom);
  const numLatex = startPos >= 0 && startPos < endPos ? mf.getValue(startPos, endPos, 'latex') : '';
  if (!numLatex) {
    mf.insert('\\frac{#?}{#?}', { selectionMode: 'placeholder' });
    return true;
  }

  mf.selection = { ranges: [[startPos, endPos]] };
  mf.insert(`\\frac{${numLatex}}{#?}`, { insertionMode: 'replaceSelection', selectionMode: 'placeholder' });
  return true;
}

// モバイル・タッチ端末では数式欄のキーボードアイコンを隠して表示幅を広げ、フォーカス / タップで自動表示する
function maybeShowMobileKeyboard(mf: MathfieldElement): void {
  if (mf.readOnly || typeof window === 'undefined') return;
  if (!window.matchMedia('(max-width: 800px), (pointer: coarse)').matches) return;
  window.mathVirtualKeyboard?.show({ animate: true });
}

// タッチ端末で未フォーカスの数式欄の上をスクロールしたとき、誤って選択・フォーカスされないようにする。
// 8px 以内の短いタップのときだけフォーカスしてキーボードを開く。
function installTouchScrollGuard(mf: MathfieldElement): void {
  let start: { id: number; x: number; y: number; moved: boolean } | null = null;
  mf.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType !== 'touch' || mf.hasFocus()) {
        start = null;
        return;
      }
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
      // MathLive の即座のフォーカス・選択を抑止し、スクロール優先にする
      e.stopPropagation();
    },
    { capture: true },
  );
  mf.addEventListener(
    'pointermove',
    (e) => {
      if (!start || e.pointerId !== start.id) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) {
        start.moved = true;
      }
    },
    { capture: true },
  );
  const finish = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const s = start;
    start = null;
    if (e.type === 'pointerup' && !s.moved && !mf.hasFocus()) {
      mf.focus();
      maybeShowMobileKeyboard(mf);
      window.requestAnimationFrame(() => ensureVisibleAboveKeyboard(mf));
    }
  };
  mf.addEventListener('pointerup', finish, { capture: true });
  mf.addEventListener('pointercancel', finish, { capture: true });
}

// MathLive の onDelete は LeftRightAtom（\left|…\right| や \left(…\right)）の片側が "." になったあと、
// もう一度 Backspace を押しても "." を再代入し続けて永久に消せなくなるバグがある。
// 空のペアまたは片側が消えた状態の LeftRightAtom では直接はずして（空なら丸ごと消して）詰まりを防ぐ。
interface MlDeleteAtom {
  type?: string;
  isFirstSibling?: boolean;
  leftDelim?: string;
  rightDelim?: string;
  leftSibling?: MlDeleteAtom | null;
  parent?: MlDeleteAtom | null;
  hasEmptyBranch?: (name: string) => boolean;
  removeBranch?: (name: string) => MlDeleteAtom[];
  addChildrenAfter?: (children: MlDeleteAtom[], after: MlDeleteAtom) => void;
  removeChild?: (child: MlDeleteAtom) => void;
}

export function fixStuckFenceDelete(mf: MathfieldElement): boolean {
  if (mf.readOnly || !mf.selectionIsCollapsed || mf.mode === 'latex') return false;
  const model = (mf as unknown as {
    _mathfield?: {
      model?: {
        position: number;
        at: (i: number) => MlDeleteAtom | undefined;
        offsetOf: (a: MlDeleteAtom | null | undefined) => number;
        deferNotifications: (opts: Record<string, unknown>, fn: () => void) => boolean;
      };
    };
  })._mathfield?.model;
  if (!model) return false;

  const target = model.at(model.position);
  if (!target) return false;

  let fence: MlDeleteAtom | null = null;
  let atStart = false;
  if (target.isFirstSibling && target.parent?.type === 'leftright') {
    const p = target.parent;
    const ghost = p.leftDelim === '.' || p.leftDelim === '?';
    const empty = p.hasEmptyBranch?.('body') === true;
    if (ghost || empty) {
      fence = p;
      atStart = true;
    }
  } else if (target.type === 'leftright') {
    const ghost = target.rightDelim === '.' || target.rightDelim === '?';
    const empty = target.hasEmptyBranch?.('body') === true;
    if (ghost || empty) {
      fence = target;
      atStart = false;
    }
  }

  if (!fence || !fence.parent || !fence.removeBranch || !fence.parent.removeChild || !fence.parent.addChildrenAfter) {
    return false;
  }

  const parent = fence.parent;
  const left = fence.leftSibling;
  const f = fence;
  model.deferNotifications({ content: true, selection: true, type: 'deleteContentBackward' }, () => {
    const children = f.removeBranch!('body');
    if (children.length > 0) parent.addChildrenAfter!(children, f);
    parent.removeChild!(f);
    const nextPos = atStart
      ? model.offsetOf(left)
      : children.length > 0
        ? model.offsetOf(children[children.length - 1])
        : model.offsetOf(left);
    model.position = Math.max(0, nextPos);
  });
  return true;
}

// 式からフォーカスが外れたとき、未確定の閉じ括弧（smartFence の "?"）を確定させる
interface MlSmartFenceAtom {
  type?: string;
  rightDelim?: string;
  isDirty?: boolean;
  matchingRightDelim?: () => string;
}

function commitSmartFences(mf: MathfieldElement): boolean {
  if (mf.readOnly) return false;
  const internal = (mf as unknown as {
    _mathfield?: {
      dirty?: boolean;
      model?: {
        atoms?: MlSmartFenceAtom[];
      };
    };
  })._mathfield;
  const atoms = internal?.model?.atoms;
  if (!atoms) return false;
  let changed = false;
  for (const atom of atoms) {
    if (atom.type === 'leftright' && atom.rightDelim === '?' && atom.matchingRightDelim) {
      atom.rightDelim = atom.matchingRightDelim();
      atom.isDirty = true;
      changed = true;
    }
  }
  return changed;
}

// \operatorname{…} の前後には視覚上動かない境界オフセット（入口の first と出口の Atom 自身）がある。
// ← / → でそこを踏んだときだけ追加で 1 ステップ進めて、1 回の入力で必ず 1 文字分動くようにする
interface MlAtomLike {
  type?: string;
  command?: string;
  parent?: MlAtomLike;
  parentBranch?: string | [number, number];
}

const isOpNameAtom = (atom: MlAtomLike | null | undefined): boolean =>
  atom?.command === '\\operatorname' || atom?.command === '\\operatorname*';

function sameParentBranch(a: MlAtomLike | undefined, b: MlAtomLike | undefined): boolean {
  if (!a || !b || a.parent !== b.parent) return false;
  if (a.parentBranch === b.parentBranch) return true;
  if (Array.isArray(a.parentBranch) && Array.isArray(b.parentBranch)) {
    return a.parentBranch[0] === b.parentBranch[0] && a.parentBranch[1] === b.parentBranch[1];
  }
  return false;
}

function moveAcrossOperatorname(mf: MathfieldElement, dir: 'forward' | 'backward'): boolean {
  if (!mf.selectionIsCollapsed || mf.mode === 'latex') return false;
  const model = (mf as unknown as {
    _mathfield?: { model?: { at: (i: number) => MlAtomLike | undefined } };
  })._mathfield?.model;
  if (!model) return false;

  const cmd = dir === 'forward' ? 'moveToNextChar' : 'moveToPreviousChar';
  const startPos = mf.position;
  const prevAtom = model.at(startPos);
  mf.executeCommand(cmd);
  if (mf.position === startPos) return true;

  for (let guard = 0; guard < 4; guard++) {
    const curPos = mf.position;
    const curAtom = model.at(curPos);
    const prev = guard === 0 ? prevAtom : model.at(dir === 'forward' ? curPos - 1 : curPos + 1);
    const atPhantom =
      dir === 'forward'
        ? (curAtom?.type === 'first' && isOpNameAtom(curAtom.parent) && curAtom.parentBranch === 'body') ||
          (isOpNameAtom(curAtom) && prev?.parent === curAtom && prev?.parentBranch === 'body')
        : (isOpNameAtom(prev) && curAtom?.parent === prev && curAtom?.parentBranch === 'body') ||
          (prev?.type === 'first' && isOpNameAtom(prev.parent) && prev.parentBranch === 'body');
    if (!atPhantom) break;
    if (dir === 'forward' ? curPos >= mf.lastOffset : curPos <= 0) break;
    mf.executeCommand(cmd);
    if (mf.position === curPos) break;
  }
  return true;
}

function exitRomanAtEnd(mf: MathfieldElement): boolean {
  if (!mf.selectionIsCollapsed || mf.mode === 'latex' || mf.readOnly) return false;
  const model = (mf as unknown as {
    _mathfield?: { model?: { at: (i: number) => MlAtomLike | undefined } };
  })._mathfield?.model;
  const pos = mf.position;
  const curAtom = model?.at(pos);
  // \operatorname{…} の本体内の文字は MathLive が部分直列化で \mathrm{…} として返すため、
  // ここでは再変換しない（下付き・上付きとの境界跨ぎ破壊も防ぐ）
  if (curAtom && isOpNameAtom(curAtom.parent) && curAtom.parentBranch === 'body') return false;
  const before = mf.getValue(0, pos, 'latex');
  const after = mf.getValue(pos, mf.lastOffset, 'latex');

  if (mf.mode === 'text') {
    const nextAtom = pos < mf.lastOffset ? mf.getValue(pos, pos + 1, 'latex') : '';
    if (nextAtom && /^\\text\{[a-zA-Z0-9]\}$/.test(nextAtom)) return false;
    onQuote(mf);
    return true;
  }

  if (!before) return false;
  // \mathrm の途中（右に \mathrm の文字が続く）なら通常の右移動に任せる
  const nextAtom = pos < mf.lastOffset ? mf.getValue(pos, pos + 1, 'latex') : '';
  if (nextAtom && /^\\mathrm\{[a-zA-Z0-9]\}$/.test(nextAtom)) return false;
  if (/^(?:\\mathrm\{|\{\\rm\b)/.test(after)) return false;

  // \mathrm{...} または数字で分割された \mathrm{media}22\mathrm{AM}、あるいは {\rm ...} の末尾を検出
  let rawMatch = '';
  let word = '';
  const split = before.match(/((?:\\mathrm\{[a-zA-Z0-9]+\}|\{\\rm\s+[a-zA-Z0-9]+\}|[0-9]+)+)$/);
  if (split && (/\\mathrm\{|\\rm\b/.test(split[1]))) {
    const joined = split[1]
      .replace(/\\mathrm\{([a-zA-Z0-9]+)\}/g, '$1')
      .replace(/\{\\rm\s+([a-zA-Z0-9]+)\}/g, '$1');
    if (/^[a-zA-Z][a-zA-Z0-9]*$/.test(joined)) {
      rawMatch = split[1];
      word = joined;
    }
  }
  if (!rawMatch) {
    const m = before.match(/(\\(?:mathrm)\{([a-zA-Z][a-zA-Z0-9]*)\}?|\{\\rm\s+([a-zA-Z][a-zA-Z0-9]*)\}?)$/);
    if (m) {
      rawMatch = m[1];
      word = m[2] ?? m[3];
    }
  }
  if (!rawMatch || !word) return false;

  // \operatorname{…} の内側に入れ子で包まないようにする
  let end = pos;
  while (end < mf.lastOffset && mf.getValue(0, end + 1, 'latex') === before) end++;
  const start = findRangeStart(mf, end, rawMatch);
  if (start < 0) return false;
  // 置換範囲がブランチ境界（\operatorname{iter} の本体と下付き _{4} など）を跨がないことを保証する
  if (model && !sameParentBranch(model.at(start === 0 ? 0 : start + 1), model.at(end))) return false;
  mf.selection = { ranges: [[start, end]] };
  const replacement = inOperatorname(before) ? word : `\\operatorname{${word}}`;
  mf.insert(replacement, { insertionMode: 'replaceSelection', selectionMode: 'after' });
  resetStyle(mf);
  return true;
}

function applyAcChoice(mf: MathfieldElement, target: AcTarget, choice: string): void {
  const before = mf.getValue(0, mf.position, 'latex');
  if (target.kind === 'sub' && choice.includes('_')) {
    const subPart = choice.slice(choice.indexOf('_') + 1);
    const end = mf.position;
    const start = target.rawMatch ? findRangeStart(mf, end, target.rawMatch) : end;
    if (start >= 0) {
      mf.selection = { ranges: [[start, end]] };
      mf.insert(subPart, { insertionMode: 'replaceSelection', selectionMode: 'after' });
    } else {
      for (let i = 0; i < target.deleteCount; i++) mf.executeCommand('deleteBackward');
      mf.insert(subPart, { selectionMode: 'after' });
    }
    if (mf.position < mf.lastOffset) mf.executeCommand('moveToNextChar');
    return;
  }

  // \mathrm{med|} や \text{med|} の内側にいるときは閉じ境界の 1 ステップ先まで含めて置換する
  let end = mf.position;
  if (target.kind === 'roman') {
    while (end < mf.lastOffset && mf.getValue(0, end + 1, 'latex') === before) end++;
  }
  const start = findRangeStart(mf, end, target.rawMatch);
  if (start >= 0) {
    if (mf.mode === 'text') mf.executeCommand(['switchMode', 'math']);
    mf.selection = { ranges: [[start, end]] };
    mf.insert(formatAcInsert(choice), { insertionMode: 'replaceSelection', selectionMode: 'after' });
    resetStyle(mf);
    return;
  }

  // フォールバック
  for (let i = 0; i < target.deleteCount; i++) mf.executeCommand('deleteBackward');
  if (mf.mode === 'text') mf.executeCommand(['switchMode', 'math']);
  mf.insert(formatAcInsert(choice), { selectionMode: 'after' });
}

function formatAcInsert(name: string): string {
  if (name === 'sqrt') return '\\sqrt{#?}';
  if (name === 'cases') return '\\begin{cases}#?&#?\\\\#?&#?\\end{cases}';
  if (TEX_CMDS.has(name)) return `\\${name}`;
  if (name.includes('_')) {
    const idx = name.indexOf('_');
    const base = name.slice(0, idx);
    const sub = name.slice(idx + 1);
    return base.length === 1 ? `${base}_{${sub}}` : `\\operatorname{${base}}_{${sub}}`;
  }
  if (name.length === 1) return name;
  return `\\operatorname{${name}}`;
}

function MathLine(props: LineProps) {
  const host = useRef<HTMLDivElement>(null);
  const field = useRef<MathfieldElement | null>(null);
  const [ac, setAc] = useState<{ target: AcTarget; items: string[]; idx: number } | null>(null);
  const acRef = useRef(ac);
  acRef.current = ac;
  // イベントリスナーは1回しか登録しないので、最新の props は ref 経由で読む
  const latest = useRef(props);
  latest.current = props;

  const applyAc = (choice: string) => {
    const mf = field.current;
    const cur = acRef.current;
    if (!mf || !cur) return;
    applyAcChoice(mf, cur.target, choice);
    setAc(null);
    latest.current.onChange(mf.value);
    mf.focus();
  };

  useEffect(() => {
    installSinorVirtualKeyboard();
    const mf = new MathfieldElement();
    mf.value = latest.current.value;
    mf.mathVirtualKeyboardPolicy = 'manual';
    installTouchScrollGuard(mf);
    // MathLive 標準の右クリックメニュー（未対応コマンド入り）を無効化する
    mf.addEventListener(
      'contextmenu',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
      },
      { capture: true },
    );
    const refreshAc = () => {
      const target = trailingCompletion(mf);
      if (target) {
        const items = filterAcItems(target, latest.current.words);
        setAc(items.length > 0 ? { target, items, idx: 0 } : null);
      } else {
        setAc(null);
      }
    };
    mf.addEventListener('input', () => {
      const normalized = normalizeDifferentialD(mf.value);
      if (normalized !== mf.value) {
        const prevPos = mf.position;
        const prevLast = mf.lastOffset;
        mf.value = normalized;
        const delta = mf.lastOffset - prevLast;
        mf.position = Math.max(0, Math.min(prevPos + delta, mf.lastOffset));
      }
      refreshAc();
      latest.current.onChange(mf.value);
    });
    mf.addEventListener('focus', () => {
      latest.current.onFocus();
      maybeShowMobileKeyboard(mf);
      window.requestAnimationFrame(() => ensureVisibleAboveKeyboard(mf));
    });
    mf.addEventListener('click', () => {
      maybeShowMobileKeyboard(mf);
      window.requestAnimationFrame(() => ensureVisibleAboveKeyboard(mf));
    });
    mf.addEventListener('blur', () => {
      commitSmartFences(mf);
      setAc(null);
      if (mf.value !== latest.current.value) latest.current.onChange(mf.value);
    });
    // MathLive 内で上下に移動できる場所（分数の分子/分母、指数・添字、積分の区間、cases など）が
    // もうないときだけ move-out が発火するので、そのタイミングで隣の段・行へ移る
    mf.addEventListener('move-out', (e) => {
      const dir = e.detail.direction;
      if (dir === 'upward' && latest.current.canMoveUp) {
        e.preventDefault();
        latest.current.onMoveUp();
      } else if (dir === 'downward' && latest.current.canMoveDown) {
        e.preventDefault();
        latest.current.onMoveDown();
      }
    });
    // capture で MathLive より先に受け取り、Enter / Shift+Enter / 行頭の Backspace を扱う
    mf.addEventListener(
      'keydown',
      (e) => {
        const curAc = acRef.current;
        if (curAc && curAc.items.length > 0) {
          if (e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            applyAc(curAc.items[curAc.idx % curAc.items.length]);
            return;
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            const delta = e.key === 'ArrowDown' ? 1 : -1;
            setAc({ ...curAc, idx: (curAc.idx + delta + curAc.items.length) % curAc.items.length });
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
            return;
          }
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          if (e.shiftKey) {
            if (!mf.readOnly) {
              if (inCases(mf)) {
                mf.executeCommand('addRowAfter');
                latest.current.onChange(mf.value);
              } else {
                const [before, after] = splitAtCursor(mf);
                latest.current.onNewLine(before, after);
              }
            }
          } else {
            latest.current.onEnter();
          }
        } else if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && mf.mode === 'math') {
          if (insertSinorFraction(mf)) {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
            latest.current.onChange(mf.value);
          }
        } else if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey && mf.mode === 'math') {
          // 数式モードでの Space は空白（\;）を入れる（分数・上付きなどから抜けるのは → キー）
          e.preventDefault();
          e.stopPropagation();
          if (!mf.readOnly) mf.insert('\\;', { selectionMode: 'after' });
        } else if (
          /^[0-9]$/.test(e.key) &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          !e.isComposing &&
          mf.mode === 'math' &&
          mf.selectionIsCollapsed &&
          !mf.readOnly
        ) {
          const mode = autoSubscriptMode(mf);
          if (mode === 'new') {
            e.preventDefault();
            e.stopPropagation();
            mf.insert(`_{${e.key}}`, { selectionMode: 'after' });
            refreshAc();
            latest.current.onChange(mf.value);
          } else if (mode === 'append') {
            e.preventDefault();
            e.stopPropagation();
            mf.executeCommand('moveToPreviousChar');
            mf.insert(e.key, { selectionMode: 'after' });
            mf.executeCommand('moveToNextChar');
            refreshAc();
            latest.current.onChange(mf.value);
          }
        } else if (e.key === 'ArrowRight' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          if (exitRomanAtEnd(mf)) {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
            latest.current.onChange(mf.value);
          } else if (moveAcrossOperatorname(mf, 'forward')) {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
          }
        } else if (e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          if (moveAcrossOperatorname(mf, 'backward')) {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
          }
        } else if (e.key === 'Backspace' && mf.selectionIsCollapsed && mf.position === 0 && (mf.value === '' || latest.current.canMoveUp)) {
          e.preventDefault();
          e.stopPropagation();
          latest.current.onBackspaceStart(mf.value);
        } else if (e.key === 'Backspace' && fixStuckFenceDelete(mf)) {
          e.preventDefault();
          e.stopPropagation();
          setAc(null);
          latest.current.onChange(mf.value);
        } else if (e.key === '"' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          // 「"」で囲んだ文字をローマン体の名前にする（MathLive の同じキーの動作は英語配列だけなので自前で扱う）
          e.preventDefault();
          e.stopPropagation();
          quote();
        } else if (e.key === "'" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && mf.mode === 'math' && !mf.readOnly) {
          e.preventDefault();
          e.stopPropagation();
          insertSinorPrime(mf);
          setAc(null);
          latest.current.onChange(mf.value);
        }
      },
      { capture: true },
    );
    // keydown を経ずに文字が入るとき（日本語入力の「”」や「’」など）も横取りする
    mf.addEventListener(
      'beforeinput',
      (e) => {
        if (e.inputType === 'insertText' && (e.data === '"' || e.data === '”')) {
          e.preventDefault();
          e.stopPropagation();
          quote();
        } else if (
          e.inputType === 'insertText' &&
          (e.data === "'" || e.data === '’' || e.data === '′') &&
          mf.mode === 'math' &&
          !mf.readOnly
        ) {
          e.preventDefault();
          e.stopPropagation();
          insertSinorPrime(mf);
          setAc(null);
          latest.current.onChange(mf.value);
        }
      },
      { capture: true },
    );
    // 書き換えると MathLive が input を出すので、onChange はそちらに任せる
    const quote = () => {
      if (!mf.readOnly) onQuote(mf);
    };
    host.current!.appendChild(mf);
    mf.menuItems = [];
    field.current = mf;
    // MathLive は選択範囲を記号ごとの高さの違う四角で塗るので、ぎざぎざに見える。
    // 描き直されるたびに、それらをまとめた1つの四角にする
    // 四角は先に置かれ、位置（style）はあとから入るので、style の変化も見張る。
    // 自分で書き換えるあいだは見張りを止める（書き換えでまた呼ばれないように）
    const watch = { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] };
    const observer = new MutationObserver(() => {
      observer.disconnect();
      unifySelection(mf);
      if (mf.shadowRoot) observer.observe(mf.shadowRoot, watch);
    });
    if (mf.shadowRoot) observer.observe(mf.shadowRoot, watch);
    return () => {
      observer.disconnect();
      mf.remove();
      field.current = null;
    };
  }, []);

  // ファイル読み込みなど外から値が変わったときだけ反映する
  useEffect(() => {
    const mf = field.current;
    if (mf && mf.value !== props.value) mf.value = props.value;
  }, [props.value]);

  // 行の追加・削除・改行でフォーカスが移ってきたらカーソルを置く（マウスクリック時は位置を変えない）
  const lastSeq = useRef(0);
  useEffect(() => {
    const mf = field.current;
    if (!mf || !props.focused) return;
    if (!mf.hasFocus()) mf.focus();
    if (props.focusSeq && props.focusSeq !== lastSeq.current) {
      lastSeq.current = props.focusSeq;
      if (props.focusPos === 'start') mf.position = 0;
      else if (props.focusPos === 'end') mf.position = mf.lastOffset;
    }
  }, [props.focused, props.focusPos, props.focusSeq]);

  useEffect(() => {
    const mf = field.current;
    if (mf) mf.readOnly = !!props.readOnly;
  }, [props.readOnly]);

  useEffect(() => {
    const mf = field.current;
    if (!mf) return;
    const next = { ...mf.inlineShortcuts, ...BASE_SHORTCUTS };
    // デフォルトの "th" → \operatorname{th} があると otherwise の途中で変換されてしまうので外す
    delete next.th;
    // ユーザー定義名は inlineShortcuts に入れると "test123" の途中で "test" が確定してしまうため、補完（Tab）で確定させる
    mf.inlineShortcuts = next;
  }, []);

  return (
    <div
      className={'math-line' + (props.indent > 0 ? ' indented' : '')}
      style={props.indent > 0 ? ({ '--indent': props.indent } as React.CSSProperties) : undefined}
    >
      <div ref={host} />
      {ac && ac.items.length > 0 && (
        <div className="math-ac" role="listbox" aria-label="入力補完">
          {ac.items.map((item, idx) => (
            <button
              key={item}
              type="button"
              role="option"
              aria-selected={idx === ac.idx}
              className={'math-ac-item' + (idx === ac.idx ? ' active' : '')}
              onMouseDown={(e) => {
                e.preventDefault();
                applyAc(item);
              }}
            >
              <span>{item}</span>
              {idx === ac.idx && <span className="math-ac-hint">Tab</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// 検索・置換バー用のコンパクトな1行数式エディタ（補完・"によるローマン体入力にも対応）
export function CompactMathField(props: {
  value: string;
  placeholder?: string;
  ariaLabel: string;
  words: string[];
  priorityWords?: string[];
  focusTick?: number;
  disabled?: boolean;
  onChange: (latex: string) => void;
  onBlur?: (value: string) => void;
  onEnter?: (shiftKey: boolean, value: string) => void;
  onEscape?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const field = useRef<MathfieldElement | null>(null);
  const [ac, setAc] = useState<{ target: AcTarget; items: string[]; idx: number } | null>(null);
  const acRef = useRef(ac);
  acRef.current = ac;
  const latest = useRef(props);
  latest.current = props;

  const applyAc = (choice: string) => {
    const mf = field.current;
    const cur = acRef.current;
    if (!mf || !cur) return;
    applyAcChoice(mf, cur.target, choice);
    setAc(null);
    latest.current.onChange(mf.value);
    mf.focus();
  };

  useEffect(() => {
    installSinorVirtualKeyboard();
    const mf = new MathfieldElement();
    mf.value = latest.current.value;
    mf.mathVirtualKeyboardPolicy = 'manual';
    installTouchScrollGuard(mf);
    mf.addEventListener(
      'contextmenu',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
      },
      { capture: true },
    );
    mf.setAttribute('aria-label', latest.current.ariaLabel);
    mf.addEventListener('focus', () => {
      maybeShowMobileKeyboard(mf);
      window.requestAnimationFrame(() => ensureVisibleAboveKeyboard(mf));
    });
    mf.addEventListener('click', () => {
      maybeShowMobileKeyboard(mf);
      window.requestAnimationFrame(() => ensureVisibleAboveKeyboard(mf));
    });
    const quote = () => {
      if (!mf.readOnly) onQuote(mf);
    };
    const refreshAc = () => {
      const prio = latest.current.priorityWords;
      const target = trailingCompletion(mf, !!(prio && prio.length > 0));
      if (target) {
        const items = filterAcItems(target, latest.current.words, prio);
        setAc(items.length > 0 ? { target, items, idx: 0 } : null);
      } else {
        setAc(null);
      }
    };
    mf.addEventListener('input', () => {
      const normalized = normalizeDifferentialD(mf.value);
      if (normalized !== mf.value) {
        const prevPos = mf.position;
        const prevLast = mf.lastOffset;
        mf.value = normalized;
        const delta = mf.lastOffset - prevLast;
        mf.position = Math.max(0, Math.min(prevPos + delta, mf.lastOffset));
      }
      refreshAc();
      latest.current.onChange(mf.value);
    });
    mf.addEventListener('blur', () => {
      commitSmartFences(mf);
      setAc(null);
      if (mf.value !== latest.current.value) latest.current.onChange(mf.value);
      latest.current.onBlur?.(mf.value);
    });
    mf.addEventListener(
      'keydown',
      (e) => {
        const curAc = acRef.current;
        if (curAc && curAc.items.length > 0) {
          if (e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            applyAc(curAc.items[curAc.idx % curAc.items.length]);
            return;
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            const delta = e.key === 'ArrowDown' ? 1 : -1;
            setAc({ ...curAc, idx: (curAc.idx + delta + curAc.items.length) % curAc.items.length });
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
            return;
          }
        }
        if (e.key === 'Enter' && mf.mode !== 'latex') {
          e.preventDefault();
          e.stopPropagation();
          if (mf.value !== latest.current.value) latest.current.onChange(mf.value);
          latest.current.onEnter?.(e.shiftKey, mf.value);
        } else if (e.key === 'Escape' && mf.mode !== 'latex') {
          e.preventDefault();
          e.stopPropagation();
          latest.current.onEscape?.();
        } else if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && mf.mode === 'math') {
          if (insertSinorFraction(mf)) {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
            latest.current.onChange(mf.value);
          }
        } else if (e.key === 'ArrowRight' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          if (exitRomanAtEnd(mf)) {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
            latest.current.onChange(mf.value);
          } else if (moveAcrossOperatorname(mf, 'forward')) {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
          }
        } else if (e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          if (moveAcrossOperatorname(mf, 'backward')) {
            e.preventDefault();
            e.stopPropagation();
            setAc(null);
          }
        } else if (e.key === 'Backspace' && fixStuckFenceDelete(mf)) {
          e.preventDefault();
          e.stopPropagation();
          setAc(null);
          latest.current.onChange(mf.value);
        } else if (e.key === '"' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          quote();
        } else if (e.key === "'" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && mf.mode === 'math' && !mf.readOnly) {
          e.preventDefault();
          e.stopPropagation();
          insertSinorPrime(mf);
          setAc(null);
          latest.current.onChange(mf.value);
        } else if (
          /^[0-9]$/.test(e.key) &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          !e.isComposing &&
          mf.mode === 'math' &&
          mf.selectionIsCollapsed &&
          !mf.readOnly
        ) {
          const mode = autoSubscriptMode(mf);
          if (mode === 'new') {
            e.preventDefault();
            e.stopPropagation();
            mf.insert(`_{${e.key}}`, { selectionMode: 'after' });
            refreshAc();
            latest.current.onChange(mf.value);
          } else if (mode === 'append') {
            e.preventDefault();
            e.stopPropagation();
            mf.executeCommand('moveToPreviousChar');
            mf.insert(e.key, { selectionMode: 'after' });
            mf.executeCommand('moveToNextChar');
            refreshAc();
            latest.current.onChange(mf.value);
          }
        }
      },
      { capture: true },
    );
    mf.addEventListener(
      'beforeinput',
      (e) => {
        if (e.inputType === 'insertText' && (e.data === '"' || e.data === '”')) {
          e.preventDefault();
          e.stopPropagation();
          quote();
        } else if (
          e.inputType === 'insertText' &&
          (e.data === "'" || e.data === '’' || e.data === '′') &&
          mf.mode === 'math' &&
          !mf.readOnly
        ) {
          e.preventDefault();
          e.stopPropagation();
          insertSinorPrime(mf);
          setAc(null);
          latest.current.onChange(mf.value);
        }
      },
      { capture: true },
    );
    host.current!.appendChild(mf);
    mf.menuItems = [];
    field.current = mf;
    return () => {
      lastTick.current = 0;
      // MathLive の input イベントは setTimeout(0) で遅延発火するため、閉じる直前の入力を取りこぼさない
      if (mf.value !== latest.current.value) latest.current.onChange(mf.value);
      mf.remove();
      field.current = null;
    };
  }, []);

  useEffect(() => {
    const mf = field.current;
    if (mf && mf.value !== props.value) mf.value = props.value;
  }, [props.value]);

  useEffect(() => {
    const mf = field.current;
    if (mf) mf.readOnly = !!props.disabled;
  }, [props.disabled]);

  const lastTick = useRef(0);
  useEffect(() => {
    const mf = field.current;
    if (!mf || !props.focusTick || props.focusTick === lastTick.current) return;
    lastTick.current = props.focusTick;
    // MathLive のマウント直後や右クリック直後は同期 focus() が弾かれることがあるため、次フレームでも確実にフォーカスする
    mf.focus();
    mf.executeCommand('selectAll');
    const id = requestAnimationFrame(() => {
      if (field.current === mf && mf.isConnected) {
        mf.focus();
        mf.executeCommand('selectAll');
      }
    });
    return () => cancelAnimationFrame(id);
  }, [props.focusTick]);

  useEffect(() => {
    const mf = field.current;
    if (!mf) return;
    const next = { ...mf.inlineShortcuts, ...BASE_SHORTCUTS };
    delete next.th;
    mf.inlineShortcuts = next;
  }, []);

  return (
    <div className="compact-math-wrap">
      <div ref={host} />
      {props.placeholder && !props.value && <span className="compact-math-ph">{props.placeholder}</span>}
      {ac && ac.items.length > 0 && (
        <div className="math-ac" role="listbox" aria-label="入力補完">
          {ac.items.map((item, idx) => (
            <button
              key={item}
              type="button"
              role="option"
              aria-selected={idx === ac.idx}
              className={'math-ac-item' + (idx === ac.idx ? ' active' : '')}
              onMouseDown={(e) => {
                e.preventDefault();
                applyAc(item);
              }}
            >
              <span>{item}</span>
              {idx === ac.idx && <span className="math-ac-hint">Tab</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
