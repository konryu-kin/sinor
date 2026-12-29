// photon 用の MathLive 仮想キーボード定義と、Enter / Shift+Enter / Backspace / Space / " / Tab の操作同期。
// PC キーボードのない環境向けに「JIS 109 配列」と、
// PC にない「数学記号」「ギリシャ文字」の 3 タブ構成にする。
// すべての有効キーは builtins.ts / parser.ts で実際に使えるものだけに絞り、
// 使わない物理キーはグレーアウト表示で JIS の位置関係を保つ。

import { MathfieldElement, type VirtualKeyboardKeycap, type VirtualKeyboardLayout } from 'mathlive';

type Key = string | Partial<VirtualKeyboardKeycap>;

// MathLive の仮想キーボード内部は Shadow DOM / flex-direction: column で描画されるため、
// カスタムスタイルは layer.style で直接差し込み、複数タグのラベルは 1 つの span に包む
const PHOTON_VK_STYLE = `
.MLK__row > .action.photon-vk-enter {
  background: var(--accent, #e8833a) !important;
  color: #ffffff !important;
  border-color: var(--accent, #e8833a) !important;
  border-bottom-color: color-mix(in srgb, var(--accent, #e8833a) 75%, #000) !important;
}
.MLK__row > .action.photon-vk-shift-on {
  background: color-mix(in srgb, var(--accent, #e8833a) 26%, transparent) !important;
  color: var(--accent-text, #c96218) !important;
}
.MLK__row > .MLK__keycap.photon-vk-disabled {
  color: rgba(128, 128, 128, 0.42) !important;
  background: rgba(128, 128, 128, 0.08) !important;
  box-shadow: none !important;
  pointer-events: none;
  cursor: default;
}
.MLK__row > .MLK__keycap.photon-vk-disabled .MLK__shift {
  color: var(--text, #444444) !important;
  opacity: 0.82;
}
.MLK__row > .MLK__keycap.photon-vk-nowrap,
.MLK__row > .action.photon-vk-nowrap {
  white-space: nowrap !important;
}
.MLK__row > div .photon-vk-inline {
  display: inline-block;
  white-space: nowrap;
  line-height: 1.05;
}
.MLK__row > div .photon-vk-inline sup,
.MLK__row > div .photon-vk-inline sub {
  font-size: 0.68em;
  line-height: 0;
}
.MLK__row > div .MLK__shift {
  opacity: 0.62;
  font-size: 0.65em;
}
`;

const inline = (html: string) => `<span class="photon-vk-inline">${html}</span>`;

const enterKey = (width: 1.0 | 1.5 | 2.0 = 1.0, newline = false, shiftHint = false): Key =>
  newline
    ? {
        label: '↵',
        tooltip: '式の中で改行 / cases の枝を追加（Shift+Enter）',
        class: 'action photon-vk-enter photon-vk-shift-on',
        width,
        command: ['performWithFeedback', 'photon-newline'],
      }
    : {
        label: '↵',
        ...(shiftHint ? { shift: { label: '改行' } } : {}),
        tooltip: '次の式を追加（Enter / Shift+↵ で式内改行）',
        class: 'action photon-vk-enter',
        width,
        command: ['performWithFeedback', 'photon-enter'],
      };

const tabKey = (width: 1.0 | 1.5 | 2.0 = 2.0): Key => ({
  label: '⇥',
  tooltip: '次の欄へ移動 / 補完を確定（Tab）',
  class: 'action',
  width,
  command: ['performWithFeedback', 'photon-tab'],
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
  command: ['performWithFeedback', 'photon-space'],
});

// 通常の記号キーと同じ明るさにする（action は付けない）
const quoteKey: Key = {
  label: '"',
  tooltip: 'ローマン体の名前（"）',
  command: ['performWithFeedback', 'photon-quote'],
};

const hideKey: Key = {
  label: '⌄',
  tooltip: 'キーボードを閉じる',
  class: 'action',
  command: 'hideVirtualKeyboard',
};

const sep: Key = { class: 'separator w5' };

const kwKey = (word: string, insert: string, width: 1.0 | 1.5 | 2.0 = 1.0, tooltip?: string): Key => ({
  label: inline(word),
  insert,
  width,
  tooltip: tooltip ?? word,
  class: 'small photon-vk-nowrap',
});

// photon で使わない物理キー（JIS 配列の位置関係を保つためグレーアウトで残す）
const disabledKey = (label: string, shiftHint?: string): Key => ({
  label,
  ...(shiftHint ? { shift: { label: shiftHint } } : {}),
  class: 'MLK__keycap photon-vk-disabled',
});

const charRow = (chars: string): Key[] =>
  chars.split('').map((ch) => ({ key: ch, label: ch }));

const makePcLayer = (id: string, upper: boolean) => {
  const shiftKey: Key = {
    label: '⇧',
    tooltip: upper ? '小文字に戻す（Shift）' : '大文字・記号にする（Shift）',
    // MathLive は class に単独の "shift" が含まれると自前シフト扱いして command を無視するため付けない
    class: upper ? 'action photon-vk-shift-on' : 'action',
    width: 1.5,
    command: ['switchKeyboardLayer', upper ? 'photon-pc-lower' : 'photon-pc-upper'],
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
        { latex: "'", tooltip: 'ダッシュ（変数名用）' },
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
        { label: '/', insert: '\\frac{#@}{#?}', tooltip: '分数' },
        disabledKey('\\', '_'),
        shiftKey,
      ];

  const row5: Key[] = [spaceKey(5.0), leftKey, rightKey, hideKey];

  return { id, style: PHOTON_VK_STYLE, rows: [row1, row2, row3, row4, row5] };
};

export const PHOTON_KEYBOARD_LAYOUTS: VirtualKeyboardLayout[] = [
  {
    id: 'photon-pc',
    label: 'PC',
    tooltip: 'PC キーボード（JIS 配列）',
    displayEditToolbar: false,
    layers: [makePcLayer('photon-pc-lower', false), makePcLayer('photon-pc-upper', true)],
  },
  {
    id: 'photon-math',
    label: '数学記号',
    tooltip: 'PC キーボードにない数学記号・構文',
    displayEditToolbar: false,
    layers: [
      {
        id: 'photon-math-layer',
        style: PHOTON_VK_STYLE,
        // 各行の幅合計を 11.0 にそろえ、複数タグのラベルは inline(...) で横一列に保つ
        rows: [
          [
            { latex: 'x^{2}', label: inline('<i>x</i>²'), insert: '^{2}', tooltip: '2 乗', class: 'photon-vk-nowrap' },
            { latex: 'x^{n}', label: inline('<i>x</i><sup><i>n</i></sup>'), insert: '^{#?}', tooltip: '累乗', class: 'photon-vk-nowrap' },
            { latex: 'x_{n}', label: inline('<i>x</i><sub><i>n</i></sub>'), insert: '_{#?}', tooltip: '添字', class: 'photon-vk-nowrap' },
            { label: '⁄', latex: '\\frac{#@}{#?}', tooltip: '分数' },
            { label: '√', insert: '\\sqrt{#0}', tooltip: '平方根' },
            { label: inline('<sup><i>n</i></sup>√'), insert: '\\sqrt[#?]{#0}', tooltip: 'n 乗根', class: 'small photon-vk-nowrap' },
            { label: inline('|<i>x</i>|'), insert: '\\left|#0\\right|', tooltip: '絶対値・要素数', class: 'small photon-vk-nowrap' },
            { label: inline('‖<i>x</i>‖'), insert: '\\left\\|#0\\right\\|', tooltip: 'ノルム（長さ）', class: 'small photon-vk-nowrap' },
            { label: inline('⌊<i>x</i>⌋'), insert: '\\lfloor #0\\rfloor', tooltip: '床関数', class: 'small photon-vk-nowrap' },
            { label: inline('⌈<i>x</i>⌉'), insert: '\\lceil #0\\rceil', tooltip: '天井関数', class: 'small photon-vk-nowrap' },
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
            { label: inline('<i>n</i>!'), insert: '!', tooltip: '階乗（非負整数）', class: 'small photon-vk-nowrap' },
            { label: 'Γ', insert: '\\Gamma\\left(#0\\right)', tooltip: 'ガンマ関数', class: 'small tex' },
            tabKey(1.0),
          ],
          [
            { label: '∑', insert: '\\sum_{#?}^{#?}', tooltip: '総和（sum）' },
            { label: '∏', insert: '\\prod_{#?}^{#?}', tooltip: '総乗（prod）' },
            { label: '∫', insert: '\\int_{#?}^{#?}#?\\differentialD #?', tooltip: '定積分（int）' },
            { label: inline('d/d<i>x</i>'), insert: '\\frac{\\differentialD}{\\differentialD #?}', width: 1.5, tooltip: '1 階微分', class: 'small photon-vk-nowrap' },
            { label: inline('d<sup><i>n</i></sup>/d<i>x</i><sup><i>n</i></sup>'), insert: '\\frac{\\differentialD^{#?}}{\\differentialD #?^{#?}}', width: 1.5, tooltip: 'n 階微分', class: 'small photon-vk-nowrap' },
            { label: inline('bmod'), insert: '\\bmod', width: 1.5, tooltip: '剰余（a bmod b）', class: 'small photon-vk-nowrap' },
            { latex: '(' },
            { latex: ')' },
            enterKey(1.5, false, false),
          ],
          [
            kwKey('cases', '\\begin{cases}#?&#?\\\\#?&#?\\end{cases}', 1.5, '場合分け'),
            kwKey('where', '\\operatorname{where}', 1.5, '局所定義'),
            kwKey('for', '\\operatorname{for}', 1.0, '範囲・条件指定'),
            kwKey('otherwise', '\\operatorname{otherwise}', 2.0, 'それ以外（cases 内）'),
            quoteKey,
            spaceKey(1.0),
            leftKey,
            rightKey,
            hideKey,
          ],
        ],
      },
    ],
  },
  {
    id: 'photon-greek',
    label: 'ギリシャ',
    tooltip: 'ギリシャ文字（photon で使える文字のみ）',
    displayEditToolbar: false,
    layers: [
      {
        id: 'photon-greek-layer',
        style: PHOTON_VK_STYLE,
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
            enterKey(1.0, false, false),
            hideKey,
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

let installed = false;

// photon 用の仮想キーボードレイアウトとコマンド変換・表示高さ同期を 1 度だけ登録する
export function installPhotonVirtualKeyboard(): void {
  if (typeof window === 'undefined') return;
  const vk = window.mathVirtualKeyboard;
  if (!vk) return;
  if (installed) return;
  installed = true;

  vk.layouts = PHOTON_KEYBOARD_LAYOUTS;

  const syncKeyboardHeight = () => {
    const h = vk.visible ? Math.max(0, Math.round(vk.boundingRect?.height ?? 0)) : 0;
    document.documentElement.style.setProperty('--vk-height', `${h}px`);
    if (h > 0) {
      window.requestAnimationFrame(() => ensureVisibleAboveKeyboard(getActiveMathfield()));
    }
  };
  vk.addEventListener('virtual-keyboard-toggle', syncKeyboardHeight);
  vk.addEventListener('geometrychange', syncKeyboardHeight);

  const origExecute = vk.executeCommand.bind(vk);
  vk.executeCommand = (command: string | [string, ...any[]]): boolean => {
    const raw = Array.isArray(command) ? command : [command];
    const head = raw[0] === 'performWithFeedback' && raw.length > 1 ? raw[1] : raw[0];
    const arg = raw[0] === 'performWithFeedback' && raw.length > 2 ? raw[2] : raw[1];
    const mf = getActiveMathfield();

    if (head === 'photon-enter' || head === 'photon-newline' || head === 'photon-space' || head === 'photon-quote' || head === 'photon-tab') {
      if (!mf) return false;
      if (head === 'photon-enter') dispatchKey(mf, 'Enter', false);
      else if (head === 'photon-newline') dispatchKey(mf, 'Enter', true);
      else if (head === 'photon-space') dispatchKey(mf, ' ', false);
      else if (head === 'photon-quote') dispatchKey(mf, '"', false);
      else if (head === 'photon-tab') {
        if (!dispatchKey(mf, 'Tab', false)) mf.executeCommand('moveToNextPlaceholder');
      }
      return true;
    }
    if (mf) {
      if (head === 'commit') {
        dispatchKey(mf, 'Enter', false);
        return true;
      }
      if (head === 'deleteBackward' && mf.selectionIsCollapsed && mf.position === 0) {
        if (dispatchKey(mf, 'Backspace', false)) return true;
      }
      if (head === 'moveToNextChar' && mf.selectionIsCollapsed) {
        if (dispatchKey(mf, 'ArrowRight', false)) return true;
      }
      if ((head === 'insert' || head === 'typedText') && typeof arg === 'string' && /^[0-9]$/.test(arg) && mf.selectionIsCollapsed) {
        if (dispatchKey(mf, arg, false)) return true;
      }
    }
    return origExecute(command);
  };
}
