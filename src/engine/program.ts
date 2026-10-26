// 入力された全行をまとめて「プログラム」にする。
//   1. ファイルの import をたどり、使う行を集める
//   2. 各行をパースする（行頭が with / for の行は前の行の続き）
//   3. 定義（f(x)=…, a=…, a_{n}=…）を集める
//   4. 残りの行を「何を描くか」に分類する（陽関数、陰関数、点、色、音 …）
//   5. 描画する式をコンパイルする

import { bin, fnKey, num, substitute, type CmpOp, type Node, type Statement } from './ast';
import { CONSTANTS } from './builtins';
import {
  CompileError,
  Compiler,
  RecursionError,
  displayName,
  type Evaluator,
  type FnDef,
  type IvEvaluator,
  type VarDef,
} from './compiler';
import { generateShader, GlslUnsupported } from './glsl';
import { definedWords, parseStatement, ParseError } from './parser';

export type { Evaluator, IvEvaluator } from './compiler';

export interface Row {
  id: string;
  latex: string;
  color: string;
  hidden?: boolean;
}

export interface SourceFile {
  name: string;
  rows: Row[];
}

// 標準ライブラリのファイル名。どのファイルからも自動で読み込まれる
export const PRELUDE = 'prelude';

// 描画中に起きたエラー（深すぎる再帰など）を、描画側から書き込む
export interface Runtime {
  error: string | null;
}

interface PlotBase {
  rowId: string;
  color: string;
  // 1回評価するのにかかる演算数の概算
  cost: number;
  runtime: Runtime;
}

export type ImplicitRel = '=' | '>' | '>=';

export type Plot =
  | (PlotBase & {
      // 'explicit-y' なら y = f(x)（x を動かして y を求める）、'explicit-x' なら x = g(y)
      kind: 'explicit-y' | 'explicit-x';
      fn: Evaluator;
    })
  | (PlotBase & {
      // 陰関数・不等式。すべての条件 g(x, y) rel 0 を満たす場所を描く
      kind: 'implicit';
      conds: { g: IvEvaluator; rel: ImplicitRel }[];
    })
  | (PlotBase & {
      // 媒介変数表示。各成分は t を引数 a[0] として受け取る
      kind: 'parametric';
      fns: Evaluator[];
      tMin: number;
      tMax: number;
      mask: Evaluator | null;
    })
  | (PlotBase & { kind: 'point'; fns: Evaluator[] });

// R² → R¹⁻³ の色マッピング
export interface ColorField {
  rowId: string;
  dims: 1 | 2 | 3;
  fns: Evaluator[];
  color: string;
  cost: number;
  runtime: Runtime;
}

export interface Tone {
  key: string;
  rowId: string;
  freq: Evaluator;
  amp: Evaluator;
}

export type RowResult =
  | { status: 'empty' }
  | { status: 'error'; message: string }
  | { status: 'definition'; message: string }
  | { status: 'value'; values: number[] }
  | { status: 'plot'; message: string }
  | { status: 'unsupported'; message: string };

export interface Program {
  results: Map<string, RowResult>;
  plots: Plot[];
  fields: ColorField[];
  tones: Tone[];
  // 点を画面に写すときに使う成分の番号（0 始まり）
  axes: [number, number];
  // 時間 t に依存する描画があるか（再生中に描き直す必要があるか）
  animated: boolean;
  // 色マッピングのシェーダー。GPU で描けないときは null
  shader: string | null;
  shaderError: string | null;
  // ユーザー定義の複数文字の関数名（エディタの入力補助に使う）
  words: string[];
  // import で読み込んだファイル
  imports: string[];
}

const RESERVED = new Set(['x', 'y', 't', ...Object.keys(CONSTANTS)]);
const MAX_INSTANCES = 2000;

type ExprStatement = Extract<Statement, { kind: 'expr' }>;

interface Parsed {
  row: Row;
  file: string;
  stmt: ExprStatement;
}

export function buildProgram(files: SourceFile[], activeName: string): Program {
  const results = new Map<string, RowResult>();
  const program: Program = {
    results,
    plots: [],
    fields: [],
    tones: [],
    axes: [0, 1],
    animated: false,
    shader: null,
    shaderError: null,
    words: [],
    imports: [],
  };
  const byName = new Map(files.map((f) => [f.name, f]));
  const active = byName.get(activeName);
  if (!active) return program;

  // 1. 複数文字の関数名を全ファイルから集める（パースの前に必要）
  const words = new Set<string>();
  for (const f of files) for (const r of f.rows) definedWords(r.latex).forEach((w) => words.add(w));
  program.words = [...words];

  // 2. パース。import をたどって、読み込むファイルの順番（優先度の低い順）を決める
  const parsedFiles = new Map<string, { parsed: Parsed[]; imports: { file: string; rowId: string }[] }>();
  const parseFile = (f: SourceFile, report: boolean) => {
    if (parsedFiles.has(f.name)) return parsedFiles.get(f.name)!;
    const out = parseRows(f, words, report ? results : null);
    parsedFiles.set(f.name, out);
    return out;
  };

  const order: string[] = [];
  const visiting = new Set<string>();
  const visit = (name: string, fromRow: string | null) => {
    if (order.includes(name)) return;
    const f = byName.get(name);
    if (!f) {
      if (fromRow) results.set(fromRow, { status: 'error', message: `ファイル "${name}" がありません` });
      return;
    }
    if (visiting.has(name)) {
      if (fromRow) results.set(fromRow, { status: 'error', message: `"${name}" の import が循環しています` });
      return;
    }
    visiting.add(name);
    const p = parseFile(f, name === activeName);
    for (const imp of p.imports) {
      visit(imp.file, name === activeName ? imp.rowId : null);
      if (name === activeName && !results.has(imp.rowId)) {
        results.set(imp.rowId, { status: 'definition', message: `${imp.file} の定義を読み込みます` });
      }
    }
    visiting.delete(name);
    order.push(name);
  };
  if (activeName !== PRELUDE && byName.has(PRELUDE)) visit(PRELUDE, null);
  visit(activeName, null);
  program.imports = order.filter((n) => n !== activeName);

  // 3. 定義を集める。後のファイル（優先度が高い）の定義は前のファイルの定義を上書きする
  const fns = new Map<string, FnDef & { file: string }>();
  const vars = new Map<string, VarDef & { file: string }>();
  const others: Parsed[] = [];
  for (const name of order) {
    const isActive = name === activeName;
    const fnsHere = new Set<string>();
    for (const p of parsedFiles.get(name)!.parsed) {
      try {
        const handled = collectDefinition(p, fns, vars, fnsHere);
        if (!handled && isActive) others.push(p);
      } catch (e) {
        if (isActive) results.set(p.row.id, { status: 'error', message: errorMessage(e) });
      }
    }
  }

  const compiler = new Compiler(fns, vars);

  // 定義そのものにエラーがないか確かめる（表示中のファイルの行だけ報告する）
  const isActiveRow = new Set(active.rows.map((r) => r.id));
  for (const def of fns.values()) {
    const rowIds = [...(def.general ? [def.general.rowId] : []), ...def.cases.map((c) => c.rowId)];
    if (!rowIds.some((id) => isActiveRow.has(id))) continue;
    try {
      compiler.fnEntry(def.key);
      for (const id of rowIds) {
        if (!results.has(id)) results.set(id, { status: 'definition', message: describeFn(def) });
      }
    } catch (e) {
      for (const id of rowIds) results.set(id, { status: 'error', message: errorMessage(e) });
    }
  }
  for (const def of vars.values()) {
    if (!isActiveRow.has(def.rowId)) continue;
    try {
      const deps = compiler.dependencies(def.body);
      const { fn } = compiler.compile(def.body, []);
      if (deps.size === 0) results.set(def.rowId, { status: 'value', values: [fn(NaN, NaN, [])] });
      else results.set(def.rowId, { status: 'definition', message: `${[...deps].join(', ')} に依存する式` });
    } catch (e) {
      results.set(def.rowId, { status: 'error', message: errorMessage(e) });
    }
  }

  // 4. 軸の指定を先に探す（他の行の解釈が変わるため）
  let rename: Map<string, Node> | null = null;
  const plotRows: Parsed[] = [];
  for (const p of others) {
    const e = p.stmt.items[0];
    if (p.stmt.ops.length === 0 && e.k === 'call' && e.name === 'axes') {
      try {
        const r = parseAxes(e.args, compiler);
        if (r.indices) program.axes = r.indices;
        if (r.rename) rename = r.rename;
        results.set(p.row.id, { status: 'definition', message: r.message });
      } catch (e) {
        results.set(p.row.id, { status: 'error', message: errorMessage(e) });
      }
      continue;
    }
    plotRows.push(p);
  }

  // 5. 描画する行を分類してコンパイルする
  for (const p of plotRows) {
    try {
      const instances = expandFor(p.stmt, compiler);
      const values: number[] = [];
      let message = '';
      for (const [i, inst] of instances.entries()) {
        const items = rename ? inst.map((n) => substitute(n, rename!)) : inst;
        const r = compileRow(items, p.stmt.ops, p.row, `${p.row.id}#${i}`, compiler, program);
        if (r.kind === 'value') values.push(r.value);
        else message = r.message;
      }
      if (instances.length === 0) results.set(p.row.id, { status: 'definition', message: 'for のリストが空です' });
      else if (values.length > 0) results.set(p.row.id, { status: 'value', values });
      else results.set(p.row.id, { status: 'plot', message: instances.length > 1 ? `${message} × ${instances.length}` : message });
    } catch (e) {
      results.set(p.row.id, {
        status: e instanceof Unsupported ? 'unsupported' : 'error',
        message: errorMessage(e),
      });
    }
  }

  // 6. 色マッピングを GPU 用のシェーダーにする
  if (program.fields.length > 0) {
    try {
      program.shader = generateShader(
        compiler,
        program.fields.map((f) => ({
          dims: f.dims,
          items: (f as ColorField & { nodes: Node[] }).nodes,
          rgb: hexToRgb(f.color),
        })),
      );
    } catch (e) {
      program.shaderError = e instanceof GlslUnsupported ? e.message : String(e);
    }
  }

  return program;
}

class Unsupported extends Error {}

function errorMessage(e: unknown): string {
  if (e instanceof CompileError || e instanceof ParseError || e instanceof RecursionError || e instanceof Unsupported) {
    return e.message;
  }
  if (e instanceof RangeError) return '再帰が深すぎます';
  return String(e);
}

// ファイルの全行をパースする。行頭が with / for の行は、前の行の続きとしてつなげる
function parseRows(
  file: SourceFile,
  words: Set<string>,
  results: Map<string, RowResult> | null,
): { parsed: Parsed[]; imports: { file: string; rowId: string }[] } {
  const parsed: Parsed[] = [];
  const imports: { file: string; rowId: string }[] = [];
  // 続きの行をまとめた「論理行」
  const logical: { row: Row; latex: string; extra: string[] }[] = [];
  const kinds = new Map<string, Statement['kind'] | 'error'>();

  for (const row of file.rows) {
    if (row.latex.trim() === '') {
      results?.set(row.id, { status: 'empty' });
      continue;
    }
    let kind: Statement['kind'] | 'error';
    try {
      const s = parseStatement(row.latex, words);
      kind = s.kind;
      if (s.kind === 'import') imports.push({ file: s.file, rowId: row.id });
    } catch {
      // 単独ではパースできなくても、続きの行と合わせれば正しいことがあるので、ここでは保留
      kind = 'error';
    }
    kinds.set(row.id, kind);
    if (kind === 'continuation') {
      const parent = logical[logical.length - 1];
      if (!parent) {
        results?.set(row.id, { status: 'error', message: 'with / for の前に式がありません' });
        continue;
      }
      parent.latex += ' ' + row.latex;
      parent.extra.push(row.id);
      continue;
    }
    if (kind === 'import') continue;
    logical.push({ row, latex: row.latex, extra: [] });
  }

  for (const l of logical) {
    try {
      const stmt = parseStatement(l.latex, words);
      if (stmt.kind !== 'expr') continue;
      parsed.push({ row: l.row, file: file.name, stmt: applyWith(stmt) });
      for (const id of l.extra) results?.set(id, { status: 'definition', message: '↑ 前の式の続き' });
    } catch (e) {
      results?.set(l.row.id, { status: 'error', message: errorMessage(e) });
      for (const id of l.extra) results?.set(id, { status: 'definition', message: '↑ 前の式の続き' });
    }
  }
  return { parsed, imports };
}

// with の定義を式に埋め込む。関数の引数と同じ名前は置き換えない
function applyWith(stmt: ExprStatement): ExprStatement {
  if (stmt.withs.length === 0) return stmt;
  const map = new Map<string, Node>();
  for (const w of stmt.withs) map.set(w.name, substitute(w.value, map));
  const lhs = stmt.items[0];
  const shadow =
    stmt.ops.length === 1 && stmt.ops[0] === '=' && lhs.k === 'apply'
      ? [...(lhs.sub ?? []), ...(lhs.args ?? [])].flatMap((a) => (a.k === 'var' ? [a.name] : []))
      : [];
  return { ...stmt, items: stmt.items.map((n, i) => (i === 0 && shadow.length ? n : substitute(n, map, shadow))) };
}

// 定義の行なら fns / vars に登録して true を返す
function collectDefinition(
  p: Parsed,
  fns: Map<string, FnDef & { file: string }>,
  vars: Map<string, VarDef & { file: string }>,
  fnsHere: Set<string>,
): boolean {
  const { stmt, row, file } = p;
  if (stmt.ops.length !== 1 || stmt.ops[0] !== '=') return false;
  const [lhs, rhs] = stmt.items;
  if (stmt.fors.length > 0 && (lhs.k === 'var' || lhs.k === 'apply') && !RESERVED.has(lhs.name)) {
    throw new CompileError('定義の行には for を使えません');
  }

  if (lhs.k === 'var' && !RESERVED.has(lhs.name)) {
    const prev = vars.get(lhs.name) ?? fns.get(lhs.name);
    if (prev && prev.file === file) throw new CompileError(`"${lhs.name}" は既に定義されています`);
    fns.delete(lhs.name);
    vars.set(lhs.name, { name: lhs.name, body: rhs, rowId: row.id, file });
    return true;
  }

  if (lhs.k !== 'apply' || RESERVED.has(lhs.name)) return false;
  const sub = lhs.sub ?? [];
  const args = lhs.args ?? [];
  if (!args.every((a) => a.k === 'var')) return false;
  const argParams = args.map((a) => (a as { name: string }).name);
  const key = fnKey(lhs.name, sub.length);

  let def = fns.get(key);
  // 優先度の低いファイルの定義は、このファイルで初めて定義するときに捨てる
  if (def && def.file !== file && !fnsHere.has(key)) def = undefined;
  if (!def) {
    def = { key, name: lhs.name, subCount: sub.length, argCount: args.length, general: null, cases: [], file };
    vars.delete(lhs.name);
    fns.set(key, def);
  }
  fnsHere.add(key);
  if (def.argCount !== args.length) {
    throw new CompileError(`${displayName(def)} の括弧の引数の数が、他の行の定義と違います`);
  }

  if (sub.every((s) => s.k === 'var')) {
    if (def.general) throw new CompileError(`${displayName(def)} は既に定義されています`);
    const params = [...sub.map((s) => (s as { name: string }).name), ...argParams];
    def.general = { params, body: rhs, rowId: row.id };
    return true;
  }
  if (sub.every((s) => s.k === 'num' || (s.k === 'neg' && s.a.k === 'num'))) {
    const keyVals = sub.map((s) => (s.k === 'num' ? s.v : -(s as { a: { v: number } }).a.v));
    if (def.cases.some((c) => c.key.every((k, i) => k === keyVals[i]))) {
      throw new CompileError(`${lhs.name}_{${keyVals.join(',')}} は既に定義されています`);
    }
    // 初期値の行では添字は引数ではないので、引数の位置を空けておく
    const params = [...sub.map((_, i) => `#${i}`), ...argParams];
    def.cases.push({ key: keyVals, params, body: rhs, rowId: row.id });
    return true;
  }
  throw new CompileError('定義の左辺の添字は、すべて変数か、すべて数にしてください');
}

function describeFn(def: FnDef): string {
  const name = displayName(def);
  if (def.subCount > 0) {
    const kind = def.argCount > 0 ? '関数列' : '数列';
    const cases = def.cases.length > 0 ? `（初期値 ${def.cases.length} 個）` : '';
    return `${kind} ${name}${cases}`;
  }
  return `関数 ${def.name}(${def.general?.params.join(', ') ?? ''})`;
}

// for を展開して、変数に値を入れた式の組を作る
function expandFor(stmt: ExprStatement, c: Compiler): Node[][] {
  let instances: Node[][] = [stmt.items];
  for (const f of stmt.fors) {
    const values = listValues(f.list, c);
    const next: Node[][] = [];
    for (const inst of instances) {
      for (const v of values) {
        const map = new Map([[f.name, num(v)]]);
        next.push(inst.map((n) => substitute(n, map)));
        if (next.length > MAX_INSTANCES) throw new CompileError(`for の組み合わせが多すぎます（${MAX_INSTANCES} 個まで）`);
      }
    }
    instances = next;
  }
  return instances;
}

function constant(n: Node, c: Compiler): number {
  if (c.dependencies(n).size > 0) throw new CompileError('リストの値は x, y, t を含まない式にしてください');
  return c.compile(n, []).fn(NaN, NaN, []);
}

function listValues(list: { items: Node[]; dotsAt: number | null }, c: Compiler): number[] {
  const vals = list.items.map((n) => constant(n, c));
  if (list.dotsAt === null) return vals;
  // [a ... b] は 1 刻み、[a, b ... c] は (b - a) 刻み
  const before = vals.slice(0, list.dotsAt);
  const end = vals[list.dotsAt];
  const start = before[before.length - 1];
  const step = before.length >= 2 ? before[before.length - 1] - before[before.length - 2] : start <= end ? 1 : -1;
  if (step === 0 || Math.sign(end - start) * Math.sign(step) < 0) return before;
  const out = before.slice(0, -1);
  for (let i = 0; ; i++) {
    const v = start + step * i;
    if ((step > 0 && v > end + 1e-9 * Math.abs(step)) || (step < 0 && v < end - 1e-9 * Math.abs(step))) break;
    out.push(parseFloat(v.toPrecision(12)));
    if (out.length > MAX_INSTANCES) throw new CompileError(`リストが長すぎます（${MAX_INSTANCES} 個まで）`);
  }
  return [...out, ...vals.slice(list.dotsAt + 1)];
}

// axes(u, v) … 横軸を u、縦軸を v にする。axes(1, 3) … 点の第1・第3成分を表示する
function parseAxes(args: Node[], c: Compiler) {
  if (args.length !== 2) throw new CompileError('axes の引数は2つです: axes(横軸, 縦軸)');
  const [a, b] = args;
  if (a.k === 'var' && b.k === 'var') {
    const rename = new Map<string, Node>();
    // x ↔ u, y ↔ v を入れ替える
    const swap = (from: string, to: string) => {
      if (from === to) return;
      rename.set(from, { k: 'var', name: to });
      rename.set(to, { k: 'var', name: from });
    };
    swap(a.name, 'x');
    swap(b.name, 'y');
    return { rename, indices: null, message: `横軸 ${a.name}、縦軸 ${b.name}` };
  }
  const i = constant(a, c);
  const j = constant(b, c);
  if (![i, j].every((v) => Number.isInteger(v) && v >= 1)) throw new CompileError('点の成分の番号は 1 以上の整数です');
  return { rename: null, indices: [i - 1, j - 1] as [number, number], message: `点の第 ${i}・第 ${j} 成分を表示` };
}

type RowOutcome = { kind: 'value'; value: number } | { kind: 'plot'; message: string };

// 1つの式（for を展開した後）を分類してコンパイルし、program に追加する
function compileRow(items: Node[], ops: CmpOp[], row: Row, key: string, c: Compiler, program: Program): RowOutcome {
  const base = (cost: number): PlotBase => ({ rowId: row.id, color: row.color, cost, runtime: { error: null } });
  const push = (p: Plot, deps: Set<string>) => {
    if (deps.has('t')) program.animated = true;
    if (!row.hidden) program.plots.push(p);
  };

  if (ops.length === 0) {
    const e = items[0];

    if (e.k === 'call' && e.name === 'tone') {
      if (e.args.length < 1 || e.args.length > 2) throw new CompileError('tone の引数は tone(周波数, 音量) です');
      const freq = c.compile(e.args[0], []).fn;
      const amp = e.args[1] ? c.compile(e.args[1], []).fn : () => 0.5;
      if (!row.hidden) program.tones.push({ key, rowId: row.id, freq, amp });
      program.animated = true;
      return { kind: 'plot', message: '音（▶ 再生で鳴ります）' };
    }

    if (e.k === 'tuple') return compileTuple(e, row, c, program, base);

    const deps = c.dependencies(e);
    if (deps.size === 0) return { kind: 'value', value: c.compile(e, []).fn(NaN, NaN, []) };
    if (deps.has('y')) {
      // x と y を含む値 → 濃淡の色マッピング
      const { fn, cost } = c.compile(e, []);
      addField(program, row, 1, [fn], [e], cost, deps);
      return { kind: 'plot', message: '色マッピング（濃淡）' };
    }
    const { fn, cost } = c.compile(e, []);
    push({ ...base(cost), kind: 'explicit-y', fn }, deps);
    return { kind: 'plot', message: 'y = f(x)' };
  }

  if (ops.includes('!=')) throw new Unsupported('≠ は条件分岐の中でだけ使えます');
  const deps = new Set(items.flatMap((n) => [...c.dependencies(n)]));
  if (!deps.has('x') && !deps.has('y')) throw new Unsupported('x か y を含む式にしてください');

  if (ops.length === 1 && ops[0] === '=') {
    const [lhs, rhs] = items;
    // y = f(x) の形なら速い陽関数として描く
    const isVar = (n: Node, name: string) => n.k === 'var' && n.name === name;
    const explicit = (kind: 'explicit-y' | 'explicit-x', body: Node): RowOutcome => {
      const { fn, cost } = c.compile(body, []);
      push({ ...base(cost), kind, fn }, c.dependencies(body));
      return { kind: 'plot', message: kind === 'explicit-y' ? 'y = f(x)' : 'x = g(y)' };
    };
    if (isVar(lhs, 'y') && !c.dependencies(rhs).has('y')) return explicit('explicit-y', rhs);
    if (isVar(rhs, 'y') && !c.dependencies(lhs).has('y')) return explicit('explicit-y', lhs);
    if (isVar(lhs, 'x') && !c.dependencies(rhs).has('x')) return explicit('explicit-x', rhs);
    if (isVar(rhs, 'x') && !c.dependencies(lhs).has('x')) return explicit('explicit-x', lhs);
  }

  // 陰関数・不等式: 隣り合う2項ごとに「g rel 0」の形にそろえる（< は左右を入れ替える）
  let cost = 0;
  const conds = ops.map((op, i) => {
    const [a, b] = [items[i], items[i + 1]];
    const flip = op === '<' || op === '<=';
    const body = flip ? bin('-', b, a) : bin('-', a, b);
    cost += c.compile(body, []).cost;
    const rel: ImplicitRel = op === '=' ? '=' : op === '<' || op === '>' ? '>' : '>=';
    return { g: c.compileInterval(body, []), rel };
  });
  push({ ...base(cost), kind: 'implicit', conds }, deps);
  return { kind: 'plot', message: ops.every((o) => o === '=') ? '陰関数' : '不等式' };
}

function compileTuple(
  e: Extract<Node, { k: 'tuple' }>,
  row: Row,
  c: Compiler,
  program: Program,
  base: (cost: number) => PlotBase,
): RowOutcome {
  // 組の中では t は時間ではなく媒介変数
  const all = [...e.items, ...(e.restrict?.items ?? [])];
  const depsNoT = new Set(all.flatMap((n) => [...c.dependencies(n, ['t'])]));
  const usesT = all.some((n) => c.dependencies(n).has('t'));

  if (depsNoT.has('x') || depsNoT.has('y')) {
    if (e.items.length > 3) throw new CompileError('色マッピングの成分は 3 つまでです');
    if (e.restrict) throw new CompileError('色マッピングには { } の制限をつけられません');
    const compiled = e.items.map((n) => c.compile(n, []));
    const dims = e.items.length as 2 | 3;
    addField(program, row, dims, compiled.map((x) => x.fn), e.items, compiled.reduce((s, x) => s + x.cost, 0), depsNoT);
    return { kind: 'plot', message: dims === 2 ? '色マッピング（色相, 明るさ）' : '色マッピング（R, G, B）' };
  }

  const compiled = e.items.map((n) => c.compile(n, ['t']));
  const cost = compiled.reduce((s, x) => s + x.cost, 0);
  const fns = compiled.map((x) => x.fn);
  if (!usesT) {
    if (!row.hidden) program.plots.push({ ...base(cost), kind: 'point', fns });
    return { kind: 'plot', message: `${e.items.length} 次元の点` };
  }

  // 媒介変数表示。{a <= t <= b} があればその範囲、なければ 0 〜 2π
  let tMin = 0;
  let tMax = 2 * Math.PI;
  let mask: Evaluator | null = null;
  if (e.restrict) {
    const range = tRange(e.restrict, c);
    if (range) [tMin, tMax] = range;
    else {
      const cond: Node = { k: 'piecewise', branches: [{ cond: e.restrict, value: num(1) }], otherwise: null };
      mask = c.compile(cond, ['t']).fn;
    }
  }
  if (!row.hidden) program.plots.push({ ...base(cost), kind: 'parametric', fns, tMin, tMax, mask });
  return { kind: 'plot', message: `媒介変数表示（${fmt(tMin)} ≤ t ≤ ${fmt(tMax)}）` };
}

// {a <= t <= b} の形から t の範囲を取り出す
function tRange(cond: { items: Node[]; ops: CmpOp[] }, c: Compiler): [number, number] | null {
  const { items, ops } = cond;
  if (items.length !== 3 || items[1].k !== 'var' || items[1].name !== 't') return null;
  if (!ops.every((o) => o === '<' || o === '<=')) return null;
  const lo = items[0];
  const hi = items[2];
  if (c.dependencies(lo).size > 0 || c.dependencies(hi).size > 0) return null;
  return [c.compile(lo, []).fn(NaN, NaN, []), c.compile(hi, []).fn(NaN, NaN, [])];
}

function addField(program: Program, row: Row, dims: 1 | 2 | 3, fns: Evaluator[], nodes: Node[], cost: number, deps: Set<string>) {
  if (deps.has('t')) program.animated = true;
  if (row.hidden) return;
  const field: ColorField & { nodes: Node[] } = {
    rowId: row.id,
    dims,
    fns,
    color: row.color,
    cost,
    runtime: { error: null },
    nodes,
  };
  program.fields.push(field);
}

const fmt = (v: number) => {
  const r = v / Math.PI;
  if (Math.abs(r - Math.round(r)) < 1e-9 && v !== 0) return `${Math.round(r) === 1 ? '' : Math.round(r)}π`;
  return String(parseFloat(v.toPrecision(4)));
};

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return [0.5, 0.5, 0.5];
  return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255];
}
