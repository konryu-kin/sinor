// sinor 用の MathLive 仮想キーボード定義と、Enter / Shift+Enter / Backspace / Space / " / Tab の操作同期。
// PC キーボードのない環境向けに「JIS 109 配列」と、
// PC にない「数学記号」「ギリシャ文字」の 3 タブ構成にする。
// すべての有効キーは builtins.ts / parser.ts で実際に使えるものだけに絞り、
// 使わない物理キーはグレーアウト表示で JIS の位置関係を保つ。

import { MathfieldElement, type VirtualKeyboardKeycap, type VirtualKeyboardLayout } from 'mathlive';
import { fixStuckFenceDelete } from './MathInput';

type Key = string | Partial<VirtualKeyboardKeycap>;

// スタイル本体は src/styles.css（body > .ML__keyboard）で sinor の UI トークンにそろえる。
// 複数タグを含む数式ラベルは .sinor-vk-inline の単一 span で包み、flex 縦積みを防ぐ。
const inline = (html: string) => `<span class="sinor-vk-inline">${html}</span>`;

// 次の式（左へ戻る ↵）と式内改行（字下げして次段へ続く ↳）をアイコンの向きと色味で区別する
const NEXT_EXPR_ICON =
  '<svg class="sinor-vk-enter-icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">' +
  '<path d="M15 4v6a1.5 1.5 0 0 1-1.5 1.5H5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M8.5 8 5 11.5 8.5 15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

const NEWLINE_ICON =
  '<svg class="sinor-vk-enter-icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">' +
  '<path d="M5 4v6a1.5 1.5 0 0 0 1.5 1.5H15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M11.5 8 15 11.5 11.5 15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

const NEWLINE_HINT_ICON =
  '<svg class="sinor-vk-shift-icon" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">' +
  '<path d="M3.5 3v5a1.5 1.5 0 0 0 1.5 1.5h7.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M9.5 6.5 12.5 9.5 9.5 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

const enterKey = (width: 1.0 | 1.5 | 2.0 = 1.0, newline = false, shiftHint = false): Key =>
  newline
    ? {
        label: NEWLINE_ICON,
        tooltip: '式の中で改行 / cases の枝を追加（Shift+Enter）',
        class: 'action sinor-vk-enter sinor-vk-shift-on',
        width,
        command: ['performWithFeedback', 'sinor-newline'],
      }
    : {
        label: NEXT_EXPR_ICON,
        ...(shiftHint ? { shift: { label: NEWLINE_HINT_ICON } } : {}),
        tooltip: '次の式を追加（Enter / Shift+Enter で式内改行）',
        class: 'action sinor-vk-enter',
        width,
        command: ['performWithFeedback', 'sinor-enter'],
      };

const tabKey = (width: 1.0 | 1.5 | 2.0 = 2.0): Key => ({
  label: '⇥',
  tooltip: '次の欄へ移動 / 補完を確定（Tab）',
  class: 'action',
  width,
  command: ['performWithFeedback', 'sinor-tab'],
});

const backspaceKey: Key = {
  label: '⌫',
  tooltip: '削除（Backspace）',
  class: 'action',
  command: ['performWithFeedback', 'deleteBackward'],
};

const leftKey: Key = {
  label: '‹',
  tooltip: '左へ移動（←）',
  class: 'action',
  command: ['performWithFeedback', 'moveToPreviousChar'],
};

const rightKey: Key = {
  label: '›',
  tooltip: '右へ移動（→）',
  class: 'action',
  command: ['performWithFeedback', 'moveToNextChar'],
};

const spaceKey = (width: 1.0 | 2.0 | 5.0 = 2.0): Key => ({
  label: '␣',
  tooltip: '空白（Space）',
  class: 'action',
  width,
  command: ['performWithFeedback', 'sinor-space'],
});

// 通常の記号キーと同じ明るさにする（action は付けない）
const quoteKey: Key = {
  label: '"',
  tooltip: 'ローマン体の名前（"）',
  command: ['performWithFeedback', 'sinor-quote'],
};

const primeKey: Key = {
  label: "'",
  tooltip: 'ダッシュ（変数名用）',
  command: ['performWithFeedback', 'sinor-prime'],
};

const sep: Key = { class: 'separator w5' };

const matrix2x2Key: Key = {
  label: inline('(<sub>2×2</sub>)'),
  insert: '\\begin{pmatrix}#?&#?\\\\#?&#?\\end{pmatrix}',
  tooltip: '2×2 行列（長押しで他サイズ・角括弧）',
  class: 'small sinor-vk-nowrap',
  variants: [
    { label: inline('(<sub>3×3</sub>)'), insert: '\\begin{pmatrix}#?&#?&#?\\\\#?&#?&#?\\\\#?&#?&#?\\end{pmatrix}' },
    { label: inline('[<sub>2×2</sub>]'), insert: '\\begin{bmatrix}#?&#?\\\\#?&#?\\end{bmatrix}' },
    { label: inline('[<sub>3×3</sub>]'), insert: '\\begin{bmatrix}#?&#?&#?\\\\#?&#?&#?\\\\#?&#?&#?\\end{bmatrix}' },
    { label: inline('(<sub>2×1</sub>)'), insert: '\\begin{pmatrix}#?\\\\#?\\end{pmatrix}' },
    { label: inline('(<sub>3×1</sub>)'), insert: '\\begin{pmatrix}#?\\\\#?\\\\#?\\end{pmatrix}' },
  ],
};

const matrix3x3Key: Key = {
  label: inline('(<sub>3×3</sub>)'),
  insert: '\\begin{pmatrix}#?&#?&#?\\\\#?&#?&#?\\\\#?&#?&#?\\end{pmatrix}',
  tooltip: '3×3 行列',
  class: 'small sinor-vk-nowrap',
};

const transposeKey: Key = {
  label: inline('<i>A</i><sup>⊤</sup>'),
  insert: '^{\\top}',
  tooltip: '転置（A^⊤）',
  class: 'small sinor-vk-nowrap',
};

const kwKey = (word: string, insert: string, width: 1.0 | 1.5 | 2.0 = 1.0, tooltip?: string): Key => ({
  label: inline(word),
  insert,
  width,
  tooltip: tooltip ?? word,
  class: 'small sinor-vk-nowrap sinor-vk-kw',
});

// sinor で使わない物理キー（JIS 配列の位置関係を保つためグレーアウトで残す）
const disabledKey = (label: string, shiftHint?: string): Key => ({
  label,
  ...(shiftHint ? { shift: { label: shiftHint } } : {}),
  class: 'MLK__keycap sinor-vk-disabled',
});

const charRow = (chars: string): Key[] =>
  chars.split('').map((ch) => ({ key: ch, label: ch }));

const makePcLayer = (id: string, upper: boolean) => {
  const shiftKey: Key = {
    label: '⇧',
    tooltip: upper ? '小文字に戻す（Shift）' : '大文字・記号にする（Shift）',
    // MathLive は class に単独の "shift" が含まれると自前シフト扱いして command を無視するため付けない
    class: upper ? 'action sinor-vk-shift-on' : 'action',
    width: 1.5,
    command: ['switchKeyboardLayer', upper ? 'sinor-pc-lower' : 'sinor-pc-upper'],
  };
  const ch = (s: string) => (upper ? s.toUpperCase() : s);

  // 各行の幅合計を 14.0 にそろえる（JIS 109 準拠）
  const row1: Key[] = upper
    ? [
        { key: '!', label: '!' },
        quoteKey,
        disabledKey('#'),
        disabledKey('$'),
        disabledKey('%'),
        disabledKey('&'),
        primeKey,
        { latex: '(' },
        { latex: ')' },
        disabledKey('0'),
        { key: '=', label: '=' },
        disabledKey('~'),
        { label: '|', insert: '\\left|#0\\right|', tooltip: '絶対値・要素数' },
        backspaceKey,
      ]
    : [
        { key: '1', label: '1', shift: { label: '!' } },
        { key: '2', label: '2', shift: { label: '"' } },
        { key: '3', label: '3' },
        { key: '4', label: '4' },
        { key: '5', label: '5' },
        { key: '6', label: '6' },
        { key: '7', label: '7', shift: { label: "'" } },
        { key: '8', label: '8', shift: { label: '(' } },
        { key: '9', label: '9', shift: { label: ')' } },
        { key: '0', label: '0' },
        { key: '-', label: '-', shift: { label: '=' } },
        { label: '^', insert: '^{#?}', tooltip: '累乗' },
        disabledKey('¥', '|'),
        backspaceKey,
      ];

  const row2: Key[] = [
    ...charRow(ch('qwertyuiop')),
    disabledKey('@'),
    upper ? disabledKey('{') : { latex: '[' },
    tabKey(2.0),
  ];

  const row3: Key[] = [
    ...charRow(ch('asdfghjkl')),
    upper ? { key: '+', label: '+' } : disabledKey(';', '+'),
    upper ? { label: '*', latex: '\\cdot', tooltip: '掛け算（·）' } : disabledKey(':', '*'),
    upper ? disabledKey('}') : { latex: ']' },
    enterKey(2.0, upper, !upper),
  ];

  const row4: Key[] = upper
    ? [
        shiftKey,
        ...charRow(ch('zxcvbnm')),
        { key: '<', label: '<' },
        { key: '>', label: '>' },
        disabledKey('?'),
        { label: '_', insert: '_{#?}', tooltip: '添字' },
        shiftKey,
      ]
    : [
        shiftKey,
        ...charRow(ch('zxcvbnm')),
        { latex: ',', shift: { label: '<' } },
        { latex: '.', shift: { label: '>' } },
        { label: '/', command: ['performWithFeedback', 'sinor-frac'], tooltip: '分数' },
        disabledKey('\\', '_'),
        shiftKey,
      ];

  const row5: Key[] = [spaceKey(5.0), leftKey, rightKey];

  return { id, rows: [row1, row2, row3, row4, row5] };
};

export const SINOR_KEYBOARD_LAYOUTS: VirtualKeyboardLayout[] = [
  {
    id: 'sinor-pc',
    label: 'PC',
    tooltip: 'PC キーボード（JIS 配列）',
    displayEditToolbar: false,
    layers: [makePcLayer('sinor-pc-lower', false), makePcLayer('sinor-pc-upper', true)],
  },
  {
    id: 'sinor-math',
    label: '数学記号',
    tooltip: 'PC キーボードにない数学記号・構文',
    displayEditToolbar: false,
    layers: [
      {
        id: 'sinor-math-layer',
        // 各行の幅合計を 11.0 にそろえ、複数タグのラベルは inline(...) で横一列に保つ
        rows: [
          [
            { latex: 'x^{2}', label: inline('<i>x</i>²'), insert: '^{2}', tooltip: '2 乗', class: 'sinor-vk-nowrap' },
            { latex: 'x^{n}', label: inline('<i>x</i><sup><i>n</i></sup>'), insert: '^{#?}', tooltip: '累乗', class: 'sinor-vk-nowrap' },
            { latex: 'x_{n}', label: inline('<i>x</i><sub><i>n</i></sub>'), insert: '_{#?}', tooltip: '添字', class: 'sinor-vk-nowrap' },
            { label: '⁄', command: ['performWithFeedback', 'sinor-frac'], tooltip: '分数' },
            { label: '√', insert: '\\sqrt{#0}', tooltip: '平方根' },
            { label: inline('<sup><i>n</i></sup>√'), insert: '\\sqrt[#?]{#0}', tooltip: 'n 乗根', class: 'small sinor-vk-nowrap' },
            { label: inline('|<i>x</i>|'), insert: '\\left|#0\\right|', tooltip: '絶対値・要素数', class: 'small sinor-vk-nowrap' },
            { label: inline('‖<i>x</i>‖'), insert: '\\left\\|#0\\right\\|', tooltip: 'ノルム（長さ）', class: 'small sinor-vk-nowrap' },
            { label: inline('⌊<i>x</i>⌋'), insert: '\\lfloor #0\\rfloor', tooltip: '床関数', class: 'small sinor-vk-nowrap' },
            { label: inline('⌈<i>x</i>⌉'), insert: '\\lceil #0\\rceil', tooltip: '天井関数', class: 'small sinor-vk-nowrap' },
            backspaceKey,
          ],
          [
            { latex: '\\le', tooltip: '以下（≤）' },
            { latex: '\\ge', tooltip: '以上（≥）' },
            { latex: '\\ne', tooltip: '等しくない（≠）' },
            { latex: '\\cdot', label: '·', tooltip: '掛け算（·）' },
            { latex: '\\pi' },
            { latex: '\\tau' },
            { latex: '\\infty', tooltip: '無限大（∞）' },
            { latex: '\\ldots', label: '…', tooltip: '数列の省略（...）' },
            { label: inline('<i>n</i>!'), insert: '!', tooltip: '階乗（非負整数）', class: 'small sinor-vk-nowrap' },
            { label: 'Γ', insert: '\\Gamma\\left(#0\\right)', tooltip: 'ガンマ関数', class: 'small tex' },
            tabKey(1.0),
          ],
          [
            { label: '∑', insert: '\\sum_{#?}^{#?}', tooltip: '総和（sum）' },
            { label: '∏', insert: '\\prod_{#?}^{#?}', tooltip: '総乗（prod）' },
            { label: '∫', insert: '\\int_{#?}^{#?}#?\\differentialD #?', tooltip: '定積分（int）' },
            { label: inline('d/d<i>x</i>'), insert: '\\frac{\\differentialD}{\\differentialD #?}', width: 1.5, tooltip: '1 階微分', class: 'small sinor-vk-nowrap' },
            { label: inline('d<sup><i>n</i></sup>/d<i>x</i><sup><i>n</i></sup>'), insert: '\\frac{\\differentialD^{#?}}{\\differentialD #?^{#?}}', width: 1.5, tooltip: 'n 階微分', class: 'small sinor-vk-nowrap' },
            { label: inline('bmod'), insert: '\\bmod', width: 1.0, tooltip: '剰余（a bmod b）', class: 'small sinor-vk-nowrap sinor-vk-kw' },
            transposeKey,
            matrix2x2Key,
            matrix3x3Key,
            enterKey(1.0, false, false),
          ],
          [
            kwKey('cases', '\\begin{cases}#?&#?\\\\#?&#?\\end{cases}', 1.5, '場合分け'),
            kwKey('where', '\\operatorname{where}', 1.5, '局所定義'),
            kwKey('for', '\\operatorname{for}', 1.0, '範囲・条件指定'),
            kwKey('otherwise', '\\operatorname{otherwise}', 2.0, 'それ以外（cases 内）'),
            quoteKey,
            spaceKey(2.0),
            leftKey,
            rightKey,
          ],
        ],
      },
    ],
  },
  {
    id: 'sinor-greek',
    label: 'ギリシャ',
    tooltip: 'ギリシャ文字（sinor で使える文字のみ）',
    displayEditToolbar: false,
    layers: [
      {
        id: 'sinor-greek-layer',
        rows: [
          [
            { latex: '\\alpha' },
            { latex: '\\beta' },
            { latex: '\\gamma' },
            { latex: '\\delta' },
            { latex: '\\epsilon' },
            { latex: '\\varepsilon' },
            { latex: '\\zeta' },
            { latex: '\\eta' },
            { latex: '\\theta' },
            { latex: '\\vartheta' },
            backspaceKey,
          ],
          [
            { latex: '\\iota' },
            { latex: '\\kappa' },
            { latex: '\\lambda' },
            { latex: '\\mu' },
            { latex: '\\nu' },
            { latex: '\\xi' },
            { latex: '\\pi' },
            { latex: '\\rho' },
            { latex: '\\sigma' },
            { latex: '\\tau' },
            tabKey(1.0),
          ],
          [
            { latex: '\\upsilon' },
            { latex: '\\phi' },
            { latex: '\\varphi' },
            { latex: '\\chi' },
            { latex: '\\psi' },
            { latex: '\\omega' },
            sep,
            { latex: '\\Gamma' },
            { latex: '\\Delta' },
            { latex: '\\Theta' },
            { latex: '\\Lambda' },
          ],
          [
            { latex: '\\Xi' },
            { latex: '\\Pi' },
            { latex: '\\Sigma' },
            { latex: '\\Phi' },
            { latex: '\\Psi' },
            { latex: '\\Omega' },
            sep,
            leftKey,
            rightKey,
            enterKey(2.0, false, false),
          ],
        ],
      },
    ],
  },
];

const switchLayerKey = (label: string, layerId: string, width: 1.0 | 1.5 = 1.0, tooltip?: string): Key => ({
  label: inline(label),
  width,
  tooltip: tooltip ?? `${label} に切り替え`,
  class: 'action small sinor-vk-nowrap sinor-vk-switch',
  command: ['switchKeyboardLayer', layerId],
});

const makeMobileAbcLayer = (id: string, upper: boolean) => {
  const shiftKey: Key = {
    label: '⇧',
    tooltip: upper ? '小文字に戻す（Shift）' : '大文字にする（Shift）',
    class: upper ? 'action sinor-vk-shift-on' : 'action',
    command: ['switchKeyboardLayer', upper ? 'mob-abc' : 'mob-abc-upper'],
  };
  const ch = (s: string) => (upper ? s.toUpperCase() : s);
  return {
    id,
    // 4 段 × 幅 10.0
    rows: [
      charRow(ch('qwertyuiop')),
      [...charRow(ch('asdfghjkl')), backspaceKey],
      [
        shiftKey,
        ...charRow(ch('zxcvbnm')),
        upper ? { key: '!', label: '!' } : primeKey,
        upper ? { label: '_', insert: '_{#?}', tooltip: '添字' } : quoteKey,
      ],
      [
        switchLayerKey('123', 'mob-num', 1.0, '数字・基本演算'),
        switchLayerKey('記号', 'mob-sym', 1.0, '数学記号・構文'),
        tabKey(1.0),
        upper ? { latex: '(' } : { latex: '[' },
        upper ? { latex: ')' } : { latex: ']' },
        spaceKey(2.0),
        leftKey,
        rightKey,
        enterKey(1.0, upper, false),
      ],
    ],
  };
};

// モバイル用の 4 段レイアウト（Desmos / GeoGebra 風・ツールバーなし・切替はスペース右）
export const SINOR_MOBILE_KEYBOARD_LAYOUTS: VirtualKeyboardLayout[] = [
  {
    id: 'sinor-mobile',
    displayEditToolbar: false,
    layers: [
      {
        id: 'mob-num',
        // 左: よく使う変数・記号、右: テンキー（4 段 × 幅 10.0）
        rows: [
          [
            { key: 'x', label: 'x' },
            { key: 'y', label: 'y' },
            { key: 'z', label: 'z' },
            { key: 't', label: 't' },
            { latex: 'x^{2}', label: inline('<i>x</i>²'), insert: '^{2}', tooltip: '2 乗', class: 'sinor-vk-nowrap' },
            { key: '7', label: '7' },
            { key: '8', label: '8' },
            { key: '9', label: '9' },
            { label: '÷', command: ['performWithFeedback', 'sinor-frac'], tooltip: '分数（÷）' },
            backspaceKey,
          ],
          [
            { latex: '(' },
            { latex: ')' },
            { label: inline('|<i>x</i>|'), insert: '\\left|#0\\right|', tooltip: '絶対値・要素数', class: 'small sinor-vk-nowrap' },
            { label: '√', insert: '\\sqrt{#0}', tooltip: '平方根' },
            { latex: 'x^{n}', label: inline('<i>x</i><sup><i>n</i></sup>'), insert: '^{#?}', tooltip: '累乗', class: 'sinor-vk-nowrap' },
            { key: '4', label: '4' },
            { key: '5', label: '5' },
            { key: '6', label: '6' },
            { latex: '\\cdot', label: '×', tooltip: '掛け算（×）' },
            spaceKey(1.0),
          ],
          [
            { latex: '\\le', tooltip: '以下（≤）' },
            { latex: '\\ge', tooltip: '以上（≥）' },
            { key: '<', label: '<' },
            { key: '>', label: '>' },
            { latex: '\\pi' },
            { key: '1', label: '1' },
            { key: '2', label: '2' },
            { key: '3', label: '3' },
            { key: '-', label: '-' },
            { latex: 'x_{n}', label: inline('<i>x</i><sub><i>n</i></sub>'), insert: '_{#?}', tooltip: '添字', class: 'sinor-vk-nowrap' },
          ],
          [
            switchLayerKey('abc', 'mob-abc', 1.0, 'アルファベット'),
            switchLayerKey('記号', 'mob-sym', 1.0, '数学記号・構文'),
            { latex: ',' },
            leftKey,
            rightKey,
            { key: '0', label: '0' },
            { latex: '.' },
            { key: '=', label: '=' },
            { key: '+', label: '+' },
            enterKey(1.0, false, false),
          ],
        ],
      },
      makeMobileAbcLayer('mob-abc', false),
      makeMobileAbcLayer('mob-abc-upper', true),
      {
        id: 'mob-sym',
        // 拡張数学記号・微積分・構文（4 段 × 幅 10.0）
        rows: [
          [
            { latex: 'x_{n}', label: inline('<i>x</i><sub><i>n</i></sub>'), insert: '_{#?}', tooltip: '添字', class: 'sinor-vk-nowrap' },
            { label: inline('<sup><i>n</i></sup>√'), insert: '\\sqrt[#?]{#0}', tooltip: 'n 乗根', class: 'small sinor-vk-nowrap' },
            { label: inline('‖<i>x</i>‖'), insert: '\\left\\|#0\\right\\|', tooltip: 'ノルム（長さ）', class: 'small sinor-vk-nowrap' },
            { label: inline('⌊<i>x</i>⌋'), insert: '\\lfloor #0\\rfloor', tooltip: '床関数', class: 'small sinor-vk-nowrap' },
            { label: inline('⌈<i>x</i>⌉'), insert: '\\lceil #0\\rceil', tooltip: '天井関数', class: 'small sinor-vk-nowrap' },
            { latex: '\\ne', tooltip: '等しくない（≠）' },
            { latex: '\\tau' },
            { latex: '\\infty', tooltip: '無限大（∞）' },
            { latex: '\\ldots', label: '…', tooltip: '数列の省略（...）' },
            backspaceKey,
          ],
          [
            { label: '∑', insert: '\\sum_{#?}^{#?}', tooltip: '総和（sum）' },
            { label: '∏', insert: '\\prod_{#?}^{#?}', tooltip: '総乗（prod）' },
            { label: '∫', insert: '\\int_{#?}^{#?}#?\\differentialD #?', tooltip: '定積分（int）' },
            { label: inline('d/d<i>x</i>'), insert: '\\frac{\\differentialD}{\\differentialD #?}', width: 1.5, tooltip: '1 階微分', class: 'small sinor-vk-nowrap' },
            { label: inline('d<sup><i>n</i></sup>/d<i>x</i><sup><i>n</i></sup>'), insert: '\\frac{\\differentialD^{#?}}{\\differentialD #?^{#?}}', width: 1.5, tooltip: 'n 階微分', class: 'small sinor-vk-nowrap' },
            { label: inline('<i>n</i>!'), insert: '!', tooltip: '階乗（非負整数）', class: 'small sinor-vk-nowrap' },
            { label: 'Γ', insert: '\\Gamma\\left(#0\\right)', tooltip: 'ガンマ関数', class: 'small tex' },
            { label: inline('bmod'), insert: '\\bmod', width: 1.0, tooltip: '剰余（a bmod b）', class: 'small sinor-vk-nowrap sinor-vk-kw' },
            transposeKey,
          ],
          [
            kwKey('cases', '\\begin{cases}#?&#?\\\\#?&#?\\end{cases}', 1.5, '場合分け'),
            kwKey('where', '\\operatorname{where}', 1.5, '局所定義'),
            kwKey('for', '\\operatorname{for}', 1.0, '範囲・条件指定'),
            kwKey('otherwise', '\\operatorname{otherwise}', 2.0, 'それ以外（cases 内）'),
            { key: '!', label: '!' },
            matrix2x2Key,
            matrix3x3Key,
            quoteKey,
          ],
          [
            switchLayerKey('123', 'mob-num', 1.0, '数字・基本演算'),
            switchLayerKey('abc', 'mob-abc', 1.0, 'アルファベット'),
            switchLayerKey('αβ', 'mob-greek', 1.0, 'ギリシャ文字'),
            tabKey(1.0),
            enterKey(1.0, true, false),
            spaceKey(2.0),
            leftKey,
            rightKey,
            enterKey(1.0, false, false),
          ],
        ],
      },
      {
        id: 'mob-greek',
        // 使えるギリシャ文字 36 文字（4 段 × 幅 10.0）
        rows: [
          [
            { latex: '\\alpha' },
            { latex: '\\beta' },
            { latex: '\\gamma' },
            { latex: '\\delta' },
            { latex: '\\epsilon' },
            { latex: '\\varepsilon' },
            { latex: '\\zeta' },
            { latex: '\\eta' },
            { latex: '\\theta' },
            { latex: '\\vartheta' },
          ],
          [
            { latex: '\\iota' },
            { latex: '\\kappa' },
            { latex: '\\lambda' },
            { latex: '\\mu' },
            { latex: '\\nu' },
            { latex: '\\xi' },
            { latex: '\\pi' },
            { latex: '\\rho' },
            { latex: '\\sigma' },
            { latex: '\\tau' },
          ],
          [
            { latex: '\\upsilon' },
            { latex: '\\phi' },
            { latex: '\\varphi' },
            { latex: '\\chi' },
            { latex: '\\psi' },
            { latex: '\\omega' },
            { latex: '\\Gamma' },
            { latex: '\\Delta' },
            { latex: '\\Theta' },
            { latex: '\\Lambda' },
          ],
          [
            switchLayerKey('123', 'mob-num', 1.0, '数字・基本演算'),
            switchLayerKey('記号', 'mob-sym', 1.0, '数学記号・構文'),
            { latex: '\\Xi' },
            { latex: '\\Pi' },
            { latex: '\\Sigma' },
            { latex: '\\Phi' },
            { latex: '\\Psi' },
            { latex: '\\Omega' },
            backspaceKey,
            enterKey(1.0, false, false),
          ],
        ],
      },
    ],
  },
];

// 現在フォーカスされている MathfieldElement を返す（shadow DOM 内もたどる）
function getActiveMathfield(): MathfieldElement | null {
  let el: Element | null = document.activeElement;
  while (el) {
    if (el instanceof MathfieldElement) return el;
    if (el.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    break;
  }
  return null;
}

function dispatchKey(mf: MathfieldElement, key: string, shiftKey = false): boolean {
  const evt = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
  mf.dispatchEvent(evt);
  return evt.defaultPrevented;
}

// 仮想キーボードと重ならないよう、対象の式行をスクロールしてちょうどいい位置へ出す
export function ensureVisibleAboveKeyboard(el: HTMLElement | null): void {
  if (!el || typeof window === 'undefined') return;
  const vk = window.mathVirtualKeyboard;
  if (!vk?.visible) return;
  const vkRect = vk.boundingRect;
  if (!vkRect || vkRect.height <= 0) return;

  const target = (el.closest('.expr-row') as HTMLElement | null) ?? el;
  let scroller: HTMLElement | null = target.parentElement;
  while (scroller) {
    const oy = window.getComputedStyle(scroller).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && scroller.scrollHeight > scroller.clientHeight) break;
    scroller = scroller.parentElement;
  }
  if (!scroller) return;

  const scRect = scroller.getBoundingClientRect();
  const tRect = target.getBoundingClientRect();
  const vkTop = vkRect.top > 0 ? vkRect.top : window.innerHeight - vkRect.height;
  const safeBottom = Math.min(scRect.bottom, vkTop) - 24;
  const safeTop = scRect.top + 36;

  if (tRect.bottom > safeBottom) {
    scroller.scrollBy({ top: tRect.bottom - safeBottom, behavior: 'smooth' });
  } else if (tRect.top < safeTop) {
    scroller.scrollBy({ top: tRect.top - safeTop, behavior: 'smooth' });
  }
}

function createCloseButton(vk: NonNullable<typeof window.mathVirtualKeyboard>, className: string): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.title = 'キーボードを閉じる';
  btn.setAttribute('aria-label', 'キーボードを閉じる');
  btn.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
    '<path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
    '</svg>';
  btn.addEventListener('pointerdown', (ev) => ev.preventDefault());
  btn.addEventListener('mousedown', (ev) => ev.preventDefault());
  btn.addEventListener('click', () => vk.hide());
  return btn;
}

// PC はツールバー右端、モバイル（ツールバーなし 4 段）はキーボード右上の浮きボタンとして閉じるボタンを配置する
function ensureToolbarCloseButton(vk: NonNullable<typeof window.mathVirtualKeyboard>): void {
  const toolbars = document.querySelectorAll('body > .ML__keyboard .MLK__toolbar');
  for (const bar of toolbars) {
    if (bar.querySelector('.sinor-vk-close')) continue;
    let right = bar.querySelector<HTMLElement>(':scope > .right');
    if (!right) {
      right = document.createElement('div');
      right.className = 'right';
      bar.appendChild(right);
    }
    right.appendChild(createCloseButton(vk, 'sinor-vk-close'));
  }
  const isMobile = document.documentElement.dataset.vkMobile === 'true';
  const backdrop = document.querySelector('body > .ML__keyboard > .MLK__backdrop');
  if (backdrop) {
    const existing = backdrop.querySelector(':scope > .sinor-vk-mob-close');
    if (isMobile && !existing) {
      backdrop.appendChild(createCloseButton(vk, 'sinor-vk-mob-close'));
    } else if (!isMobile && existing) {
      existing.remove();
    }
  }
}

let installed = false;

// sinor 用の仮想キーボードレイアウトとコマンド変換・表示高さ同期を 1 度だけ登録する
export function installSinorVirtualKeyboard(): void {
  if (typeof window === 'undefined') return;
  const vk = window.mathVirtualKeyboard;
  if (!vk) return;
  if (installed) return;
  installed = true;

  const mql = window.matchMedia('(max-width: 800px), (pointer: coarse)');
  const applyMode = (mobile: boolean) => {
    document.documentElement.dataset.vkMobile = mobile ? 'true' : 'false';
    vk.layouts = mobile ? SINOR_MOBILE_KEYBOARD_LAYOUTS : SINOR_KEYBOARD_LAYOUTS;
    window.requestAnimationFrame(() => ensureToolbarCloseButton(vk));
  };
  applyMode(mql.matches);
  mql.addEventListener('change', (e) => applyMode(e.matches));

  const syncKeyboardHeight = () => {
    ensureToolbarCloseButton(vk);
    const h = vk.visible ? Math.max(0, Math.round(vk.boundingRect?.height ?? 0)) : 0;
    document.documentElement.style.setProperty('--vk-height', `${h}px`);
    document.documentElement.dataset.vkOpen = h > 0 ? 'true' : 'false';
    if (h > 0) {
      window.requestAnimationFrame(() => {
        ensureToolbarCloseButton(vk);
        ensureVisibleAboveKeyboard(getActiveMathfield());
      });
    }
  };
  ensureToolbarCloseButton(vk);
  vk.addEventListener('virtual-keyboard-toggle', syncKeyboardHeight);
  vk.addEventListener('geometrychange', syncKeyboardHeight);

  const origExecute = vk.executeCommand.bind(vk);
  vk.executeCommand = (command: string | [string, ...any[]]): boolean => {
    const raw = Array.isArray(command) ? command : [command];
    const head = raw[0] === 'performWithFeedback' && raw.length > 1 ? raw[1] : raw[0];
    const arg = raw[0] === 'performWithFeedback' && raw.length > 2 ? raw[2] : raw[1];
    const mf = getActiveMathfield();

    if (
      head === 'sinor-enter' ||
      head === 'sinor-newline' ||
      head === 'sinor-space' ||
      head === 'sinor-quote' ||
      head === 'sinor-prime' ||
      head === 'sinor-tab' ||
      head === 'sinor-frac'
    ) {
      if (!mf) return false;
      if (head === 'sinor-enter') dispatchKey(mf, 'Enter', false);
      else if (head === 'sinor-newline') dispatchKey(mf, 'Enter', true);
      else if (head === 'sinor-space') dispatchKey(mf, ' ', false);
      else if (head === 'sinor-quote') dispatchKey(mf, '"', false);
      else if (head === 'sinor-prime') dispatchKey(mf, "'", false);
      else if (head === 'sinor-frac') {
        if (!dispatchKey(mf, '/', false)) mf.executeCommand(['insert', '\\frac{#@}{#?}']);
      } else if (head === 'sinor-tab') {
        if (!dispatchKey(mf, 'Tab', false)) mf.executeCommand('moveToNextPlaceholder');
      }
      return true;
    }
    if (mf) {
      if (head === 'commit') {
        dispatchKey(mf, 'Enter', false);
        return true;
      }
      if (head === 'deleteBackward' && mf.selectionIsCollapsed) {
        if (mf.position === 0 && dispatchKey(mf, 'Backspace', false)) return true;
        if (fixStuckFenceDelete(mf)) return true;
      }
      if (head === 'moveToNextChar' && mf.selectionIsCollapsed) {
        if (dispatchKey(mf, 'ArrowRight', false)) return true;
      }
      if (head === 'moveToPreviousChar' && mf.selectionIsCollapsed) {
        if (dispatchKey(mf, 'ArrowLeft', false)) return true;
      }
      if ((head === 'insert' || head === 'typedText') && typeof arg === 'string' && /^[0-9]$/.test(arg) && mf.selectionIsCollapsed) {
        if (dispatchKey(mf, arg, false)) return true;
      }
    }
    return origExecute(command);
  };
}
