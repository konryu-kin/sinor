// 数式（LaTeX）とコメント・フォルダー行に対する安全な検索・置換ヘルパー。
// 英字クエリ（例: "a"）で置換しても \frac や \operatorname などの LaTeX 命令名を壊さないようにする。

// \operatorname{foo}・\mathrm{foo}・\text{foo}・{\rm foo} などを剥がしたプレーンテキスト表現（コメント・フォルダー名照合用）
export function latexToPlain(latex: string): string {
  return latex
    .replace(/\\operatorname\{([^}]*)\}/g, '$1')
    .replace(/\\(?:mathrm|text|textit|textbf|rm)\{([^}]*)\}/g, '$1')
    .replace(/\{\\rm\s+([^}]*)\}/g, '$1')
    .replace(/\\rm\s+/g, '')
    .replace(/\\[,;: ]/g, ' ')
    .trim();
}

const SKIP_BRACE_CMDS = new Set(['operatorname', 'mathrm', 'text', 'textit', 'textbf', 'rm', 'begin', 'end']);
const NAME_BRACE_CMDS = new Set(['operatorname', 'mathrm', 'text', 'textit', 'textbf', 'rm']);

function extractNameQuery(query: string): string | null {
  const q = query.trim();
  const m1 = /^\\(?:operatorname|mathrm|text|textit|textbf|rm)\{([^{}]+)\}$/.exec(q);
  if (m1) return m1[1].trim();
  const m2 = /^\{?\\rm\s+([a-zA-Z][a-zA-Z0-9_]*)\}?$/.exec(q);
  if (m2) return m2[1];
  return null;
}

// 数式 LaTeX 内の「LaTeX 命令名（\sin, \frac 等）」や「\operatorname{...} の中身」を保護しつつ、
// query に一致する開始・終了インデックスを列挙する。
// - query が英字のとき、\operatorname{undefinedFunc} のように名前全体が一致すればトークン丸ごと一致させる
// - query が \operatorname{foo} / \mathrm{foo} / \text{foo} / {\rm foo} / \rm foo のときはどの表記にも一致させる
export function findLatexMatches(source: string, query: string): [number, number][] {
  if (!query) return [];
  const wrapped = extractNameQuery(query);
  const skipCmds = !query.startsWith('\\') && /^[a-zA-Z]/.test(query);
  const ranges: [number, number][] = [];
  let i = 0;
  while (i < source.length) {
    // {\rm foo} 形式の名前ブロック
    if (source[i] === '{' && source.startsWith('{\\rm', i) && /\s/.test(source[i + 4] ?? '')) {
      const close = source.indexOf('}', i + 5);
      if (close !== -1) {
        const inner = source.slice(i + 5, close).trim();
        if ((wrapped !== null && inner === wrapped) || (skipCmds && inner === query)) {
          ranges.push([i, close + 1]);
          i = close + 1;
          continue;
        }
        if (skipCmds) {
          i = close + 1;
          continue;
        }
      }
    }
    if (source[i] === '\\') {
      let j = i + 1;
      while (j < source.length && /[a-zA-Z]/.test(source[j])) j++;
      if (j > i + 1) {
        const cmd = source.slice(i + 1, j);
        if (NAME_BRACE_CMDS.has(cmd) && source[j] === '{') {
          const close = source.indexOf('}', j + 1);
          if (close !== -1) {
            const inner = source.slice(j + 1, close).trim();
            if ((wrapped !== null && inner === wrapped) || (skipCmds && inner === query)) {
              ranges.push([i, close + 1]);
              i = close + 1;
              continue;
            }
            if (skipCmds) {
              i = close + 1;
              continue;
            }
          }
        } else if (skipCmds) {
          if (SKIP_BRACE_CMDS.has(cmd) && source[j] === '{') {
            const close = source.indexOf('}', j + 1);
            if (close !== -1) {
              i = close + 1;
              continue;
            }
          }
          i = j;
          continue;
        }
      }
    }
    if (source.startsWith(query, i)) {
      ranges.push([i, i + query.length]);
      i += query.length;
    } else {
      i++;
    }
  }
  return ranges;
}

export function matchesLatex(source: string, query: string): boolean {
  if (findLatexMatches(source, query).length > 0) return true;
  // 部分的な英字入力（例: "myw" で \operatorname{mywave} を探す）も検索ではヒットさせる
  const plainQ = latexToPlain(query).toLowerCase();
  return plainQ.length >= 2 && latexToPlain(source).toLowerCase().includes(plainQ);
}

export function replaceLatex(source: string, query: string, replacement: string): string {
  const ranges = findLatexMatches(source, query);
  if (ranges.length === 0) return source;
  let out = '';
  let last = 0;
  for (const [start, end] of ranges) {
    out += source.slice(last, start) + replacement;
    last = end;
  }
  out += source.slice(last);
  return out;
}

export function matchesPlain(text: string, query: string): boolean {
  const q = latexToPlain(query).toLowerCase();
  return q.length > 0 && text.toLowerCase().includes(q);
}

export function replacePlain(text: string, query: string, replacement: string): string {
  const q = latexToPlain(query);
  if (!q) return text;
  const rep = latexToPlain(replacement);
  const lowText = text.toLowerCase();
  const lowQ = q.toLowerCase();
  let out = '';
  let i = 0;
  while (i < text.length) {
    const idx = lowText.indexOf(lowQ, i);
    if (idx < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, idx) + rep;
    i = idx + q.length;
  }
  return out;
}
