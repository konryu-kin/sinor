// 高階関数（関数を引数に取る・関数を返す・\mapsto 無名関数・\circ 合成・for 関数リスト）の静的単相化。
// CPU（JS / 区間演算 / jsgen）だけでなく、関数ポインタを持たない GPU（GLSL ES 3.00）でも
// 同じ結果になるよう、コンパイル時に具体的な関数・式へ展開して lambda / compose / callExpr をすべて解消する。

import { bin, boundVar, children, fnKey, substitute, type Clause, type Cond, type Node } from './ast';
import { BUILTINS } from './builtins';
import { CompileError, type FnDef, type VarDef } from './compiler';

const MAX_HOF_SPECS = 256;
const MAX_HOF_DEPTH = 16;

export type FnRef =
  | { kind: 'builtin'; name: string; sig: string }
  | { kind: 'user'; key: string; name: string; sub: Node[] | null; sig: string }
  | { kind: 'lambda'; params: string[]; body: Node; sig: string }
  | { kind: 'compose'; f: FnRef; g: FnRef; sig: string };

interface HofRewrite {
  fromKey: string;
  mask: boolean[];
  fnArgs: (FnRef | null)[];
  toName: string;
}

export interface ExpandedFnRow {
  row: { id: string; latex: string; color: string; hidden?: boolean; interpret?: any; style?: any };
  stmt: { kind: 'expr'; items: Node[]; ops: any[]; clauses: Clause[]; rhsList?: any };
}

export interface HofResult {
  // 高階関数（少なくとも 1 つ関数引数を持つ）の定義キー → 各通常引数が関数引数かのマスク
  hofMasks: Map<string, boolean[]>;
  // 関数値（lambda / compose / 関数参照）を返す関数定義キー
  fnReturnKeys: Set<string>;
  // 関数値（h = f \circ g、h = x \mapsto ...、h = shift(g, 1)）を保持する変数名
  fnVarNames: Set<string>;
  // 高階関数定義の行 ID
  hofRowIds: Set<string>;
  // 単相化で自動生成された関数キー（行結果の二重報告を防ぐ）
  generatedKeys: Set<string>;
  // スタイル数式など後からパースされる式を単相化するヘルパー
  specializeExpr: (node: Node, localNames?: Iterable<string>) => Node;
}

interface SpecContext {
  fns: Map<string, FnDef & { file: string }>;
  vars: Map<string, VarDef & { file: string }>;
  hofMasks: Map<string, boolean[]>;
  fnReturnKeys: Set<string>;
  generatedKeys: Set<string>;
  cache: Map<string, string>; // cacheKey -> specialized base name
  nextId: number;
  depth: number;
}

function collectUsedAsFn(
  node: Node,
  argSet: Set<string>,
  hofMasks: Map<string, boolean[]>,
  shadowed: Set<string>,
  out: Set<string>,
) {
  const bv = boundVar(node);
  const nextShadow = bv ? new Set([...shadowed, bv]) : shadowed;
  if (node.k === 'apply') {
    if (!shadowed.has(node.name) && argSet.has(node.name) && (node.args !== null || node.sub !== null)) {
      out.add(node.name);
    }
    const key = fnKey(node.name, node.sub?.length ?? 0);
    const mask = hofMasks.get(key);
    if (mask && node.args) {
      for (let i = 0; i < mask.length && i < node.args.length; i++) {
        if (!mask[i]) continue;
        const a = node.args[i];
        if (a.k === 'var' && !shadowed.has(a.name) && argSet.has(a.name)) out.add(a.name);
        if (a.k === 'apply' && !a.args && !shadowed.has(a.name) && argSet.has(a.name)) out.add(a.name);
      }
    }
    for (const s of node.sub ?? []) collectUsedAsFn(s, argSet, hofMasks, shadowed, out);
    for (const a of node.args ?? []) collectUsedAsFn(a, argSet, hofMasks, shadowed, out);
    return;
  }
  if (node.k === 'compose') {
    for (const part of [node.f, node.g]) {
      if (part.k === 'var' && !shadowed.has(part.name) && argSet.has(part.name)) out.add(part.name);
      else collectUsedAsFn(part, argSet, hofMasks, shadowed, out);
    }
    return;
  }
  if (node.k === 'lambda') {
    collectUsedAsFn(node.body, argSet, hofMasks, new Set([...shadowed, ...node.params]), out);
    return;
  }
  if (node.k === 'callExpr') {
    if (node.callee.k === 'var' && !shadowed.has(node.callee.name) && argSet.has(node.callee.name)) {
      out.add(node.callee.name);
    } else {
      collectUsedAsFn(node.callee, argSet, hofMasks, shadowed, out);
    }
    for (const a of node.args) collectUsedAsFn(a, argSet, hofMasks, shadowed, out);
    return;
  }
  for (const ch of children(node)) {
    const useShadow = node.k === 'bigop' || node.k === 'integral' || (node.k === 'deriv' && node.at) ? (ch === node.body ? nextShadow : shadowed) : shadowed;
    collectUsedAsFn(ch, argSet, hofMasks, useShadow, out);
  }
}

function isFnValueNode(
  node: Node,
  fns: Map<string, FnDef & { file: string }>,
  vars: Map<string, VarDef & { file: string }>,
  fnReturnKeys: Set<string>,
  seen = new Set<string>(),
): boolean {
  if (node.k === 'lambda' || node.k === 'compose') return true;
  if (node.k === 'var') {
    if (seen.has(node.name)) return false;
    if (fns.has(fnKey(node.name, 0))) return true;
    if (node.name in BUILTINS) return true;
    const vd = vars.get(node.name);
    if (vd) {
      seen.add(node.name);
      return isFnValueNode(vd.body, fns, vars, fnReturnKeys, seen);
    }
    return false;
  }
  if (node.k === 'apply') {
    const key = fnKey(node.name, node.sub?.length ?? 0);
    if (node.args === null && fns.has(key)) return true;
    if (node.args !== null && fnReturnKeys.has(key)) return true;
  }
  if (node.k === 'callExpr') {
    if (node.callee.k === 'lambda' && node.callee.body.k === 'lambda') return true;
  }
  return false;
}

// すべての関数定義から、関数引数・関数戻り値を持つ関数を不動点計算で検出する
function detectHofInfo(
  fns: Map<string, FnDef & { file: string }>,
  vars: Map<string, VarDef & { file: string }>,
): { hofMasks: Map<string, boolean[]>; fnReturnKeys: Set<string> } {
  const hofMasks = new Map<string, boolean[]>();
  const fnReturnKeys = new Set<string>();
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 32) {
    changed = false;
    for (const def of fns.values()) {
      if (def.external) continue;
      const bodies = [...(def.general ? [def.general] : []), ...def.cases];
      if (bodies.length === 0) continue;

      // 関数戻り値判定
      if (!fnReturnKeys.has(def.key)) {
        const returnsFn = bodies.some((b) => {
          const argNames = b.params.slice(def.subCount, def.subCount + def.argCount);
          const argSet = new Set(argNames.filter((n) => !n.startsWith('#')));
          if (b.body.k === 'var' && argSet.has(b.body.name)) {
            const m = hofMasks.get(def.key);
            const idx = argNames.indexOf(b.body.name);
            return !!(m && idx >= 0 && m[idx]);
          }
          return isFnValueNode(b.body, fns, vars, fnReturnKeys);
        });
        if (returnsFn) {
          fnReturnKeys.add(def.key);
          changed = true;
        }
      }

      if (def.argCount === 0) continue;
      const cur = hofMasks.get(def.key) ?? new Array<boolean>(def.argCount).fill(false);
      let updated = false;
      for (const b of bodies) {
        const argNames = b.params.slice(def.subCount, def.subCount + def.argCount);
        const argSet = new Set(argNames.filter((n) => !n.startsWith('#')));
        if (argSet.size === 0) continue;
        const used = new Set<string>();
        collectUsedAsFn(b.body, argSet, hofMasks, new Set<string>(), used);
        for (let i = 0; i < def.argCount; i++) {
          if (!cur[i] && used.has(argNames[i])) {
            cur[i] = true;
            updated = true;
          }
        }
      }
      if (updated) {
        hofMasks.set(def.key, cur);
        changed = true;
      }
    }
  }
  return { hofMasks, fnReturnKeys };
}

function subSig(sub: Node[] | null): string {
  if (!sub || sub.length === 0) return '';
  return `[${sub.map((s) => JSON.stringify(s)).join(',')}]`;
}

function nodeSig(node: Node): string {
  return JSON.stringify(node);
}

function applyFnRef(ref: FnRef, sub: Node[] | null, args: Node[], ctx: SpecContext, shadowed: Set<string>, selfRewrite?: HofRewrite): Node {
  if (ref.kind === 'builtin') {
    return { k: 'call', name: ref.name, args };
  }
  if (ref.kind === 'user') {
    const combinedSub = ref.sub || sub ? [...(ref.sub ?? []), ...(sub ?? [])] : null;
    const node: Node = { k: 'apply', name: ref.name, sub: combinedSub, args };
    return specializeNode(node, ctx, shadowed, selfRewrite);
  }
  if (ref.kind === 'lambda') {
    if (args.length !== ref.params.length) {
      throw new CompileError(`無名関数の引数の数が合いません（${ref.params.length} 個必要、${args.length} 個指定）`);
    }
    const map = new Map<string, Node>();
    for (let i = 0; i < ref.params.length; i++) map.set(ref.params[i], args[i]);
    const reduced = substitute(ref.body, map);
    return specializeNode(reduced, ctx, shadowed, selfRewrite);
  }
  // compose: (f \circ g)(x) = f(g(x))
  const inner = applyFnRef(ref.g, sub, args, ctx, shadowed, selfRewrite);
  return applyFnRef(ref.f, null, [inner], ctx, shadowed, selfRewrite);
}

function resolveCallReturningFn(
  node: Extract<Node, { k: 'apply' }>,
  ctx: SpecContext,
  shadowed: Set<string>,
): FnRef | null {
  const key = fnKey(node.name, node.sub?.length ?? 0);
  if (!ctx.fnReturnKeys.has(key) || !node.args) return null;
  const def = ctx.fns.get(key);
  if (!def || !def.general) return null;
  if (def.subCount > 0) return null; // 添字付き関数返しはまず未対応
  if (node.args.length !== def.argCount) return null;

  if (ctx.depth >= MAX_HOF_DEPTH) {
    throw new CompileError('高階関数の展開が深すぎます');
  }
  const fnMap = new Map<string, FnRef>();
  const valMap = new Map<string, Node>();
  for (let i = 0; i < def.argCount; i++) {
    const pname = def.general.params[i];
    const arg = node.args[i];
    const ref = resolveFnRef(arg, ctx, shadowed);
    if (ref) {
      fnMap.set(pname, ref);
    } else {
      valMap.set(pname, specializeNode(arg, ctx, shadowed));
    }
  }
  ctx.depth++;
  try {
    let body = def.general.body;
    if (fnMap.size > 0) body = substituteFnParams(body, fnMap, new Set<string>());
    if (valMap.size > 0) body = substitute(body, valMap);
    return resolveFnRef(body, ctx, new Set<string>());
  } finally {
    ctx.depth--;
  }
}

function resolveFnRef(
  arg: Node,
  ctx: SpecContext,
  shadowed: Set<string>,
  seenVars = new Set<string>(),
): FnRef | null {
  if (arg.k === 'lambda') {
    const innerShadow = new Set([...shadowed, ...arg.params]);
    const body = specializeNode(arg.body, ctx, innerShadow);
    return { kind: 'lambda', params: arg.params, body, sig: `l:${arg.params.join(',')}=>${nodeSig(body)}` };
  }
  if (arg.k === 'compose') {
    const f = resolveFnRef(arg.f, ctx, shadowed, new Set(seenVars));
    const g = resolveFnRef(arg.g, ctx, shadowed, new Set(seenVars));
    if (!f || !g) return null;
    return { kind: 'compose', f, g, sig: `c:${f.sig}*${g.sig}` };
  }
  if (arg.k === 'var') {
    if (shadowed.has(arg.name)) return null;
    // 変数別名（h = g、h = f \circ g、h = x \mapsto ...、h = shift(g, 1)）をたどる
    const vd = ctx.vars.get(arg.name);
    if (vd && !seenVars.has(arg.name)) {
      const nextSeen = new Set(seenVars);
      nextSeen.add(arg.name);
      const aliased = resolveFnRef(vd.body, ctx, new Set<string>(), nextSeen);
      if (aliased) return aliased;
    }
    const key = fnKey(arg.name, 0);
    if (ctx.fns.has(key)) {
      return { kind: 'user', key, name: arg.name, sub: null, sig: `u:${key}` };
    }
    if (arg.name in BUILTINS) {
      return { kind: 'builtin', name: arg.name, sig: `b:${arg.name}` };
    }
    return null;
  }
  if (arg.k === 'apply') {
    if (arg.args === null && arg.sub && arg.sub.length > 0) {
      if (shadowed.has(arg.name)) return null;
      const key = fnKey(arg.name, arg.sub.length);
      if (ctx.fns.has(key)) {
        return { kind: 'user', key, name: arg.name, sub: arg.sub, sig: `u:${key}${subSig(arg.sub)}` };
      }
      return null;
    }
    if (arg.args !== null) {
      return resolveCallReturningFn(arg, ctx, shadowed);
    }
  }
  if (arg.k === 'callExpr') {
    const calleeRef = resolveFnRef(arg.callee, ctx, shadowed, seenVars);
    if (calleeRef && calleeRef.kind === 'lambda') {
      const map = new Map<string, Node>();
      const fnMap = new Map<string, FnRef>();
      if (arg.args.length === calleeRef.params.length) {
        for (let i = 0; i < calleeRef.params.length; i++) {
          const ref = resolveFnRef(arg.args[i], ctx, shadowed);
          if (ref) fnMap.set(calleeRef.params[i], ref);
          else map.set(calleeRef.params[i], arg.args[i]);
        }
        let body = calleeRef.body;
        if (fnMap.size > 0) body = substituteFnParams(body, fnMap, new Set<string>());
        if (map.size > 0) body = substitute(body, map);
        return resolveFnRef(body, ctx, new Set<string>(), seenVars);
      }
    }
  }
  return null;
}

function substituteFnParams(
  node: Node,
  fnMap: Map<string, FnRef>,
  shadowed: Set<string>,
): Node {
  const s = (c: Node, sh = shadowed) => substituteFnParams(c, fnMap, sh);
  const sc = (c: Cond): Cond => ({ items: c.items.map((it) => s(it)), ops: c.ops });
  switch (node.k) {
    case 'num':
      return node;
    case 'var':
      if (!shadowed.has(node.name) && fnMap.has(node.name)) {
        const ref = fnMap.get(node.name)!;
        if (ref.kind === 'builtin') return { k: 'var', name: ref.name };
        if (ref.kind === 'lambda') return { k: 'lambda', params: ref.params, body: ref.body };
        if (ref.kind === 'compose') return { k: 'compose', f: fnRefToNode(ref.f), g: fnRefToNode(ref.g) };
        return ref.sub ? { k: 'apply', name: ref.name, sub: ref.sub, args: null } : { k: 'var', name: ref.name };
      }
      return node;
    case 'bin':
      return { ...node, a: s(node.a), b: s(node.b) };
    case 'neg':
      return { ...node, a: s(node.a) };
    case 'call':
      return { ...node, args: node.args.map((a) => s(a)) };
    case 'matrix':
      return { k: 'matrix', rows: node.rows.map((r) => r.map((x) => s(x))) };
    case 'transpose':
      return { ...node, a: s(node.a) };
    case 'matIndex':
      return { k: 'matIndex', a: s(node.a), row: s(node.row), col: s(node.col) };
    case 'apply': {
      const sub = node.sub?.map((x) => s(x)) ?? null;
      const args = node.args?.map((a) => s(a)) ?? null;
      if (!shadowed.has(node.name) && fnMap.has(node.name)) {
        const ref = fnMap.get(node.name)!;
        if (args !== null) {
          if (ref.kind === 'builtin') return { k: 'call', name: ref.name, args };
          if (ref.kind === 'user') {
            const combinedSub = ref.sub || sub ? [...(ref.sub ?? []), ...(sub ?? [])] : null;
            return { k: 'apply', name: ref.name, sub: combinedSub, args };
          }
          if (ref.kind === 'lambda') {
            if (args.length !== ref.params.length) {
              throw new CompileError(`無名関数の引数の数が合いません（${ref.params.length} 個必要）`);
            }
            const map = new Map<string, Node>();
            for (let i = 0; i < ref.params.length; i++) map.set(ref.params[i], args[i]);
            return substitute(ref.body, map);
          }
          // compose
          return { k: 'callExpr', callee: fnRefToNode(ref), args };
        }
        return fnRefToNode(ref);
      }
      return { ...node, sub, args };
    }
    case 'lambda':
      return { ...node, body: s(node.body, new Set([...shadowed, ...node.params])) };
    case 'compose':
      return { ...node, f: s(node.f), g: s(node.g) };
    case 'callExpr':
      return { ...node, callee: s(node.callee), args: node.args.map((a) => s(a)) };
    case 'matrix':
      return { k: 'matrix', rows: node.rows.map((r) => r.map((x) => s(x))) };
    case 'transpose':
      return { ...node, a: s(node.a) };
    case 'matIndex':
      return { k: 'matIndex', a: s(node.a), row: s(node.row), col: s(node.col) };
    case 'piecewise':
      return {
        ...node,
        branches: node.branches.map((b) => ({ cond: sc(b.cond), value: s(b.value) })),
        otherwise: node.otherwise ? s(node.otherwise) : null,
      };
    case 'tuple':
      return { ...node, items: node.items.map((it) => s(it)) };
    case 'member':
      return node.at ? { ...node, a: s(node.a), at: s(node.at) } : { ...node, a: s(node.a) };
    case 'bigop':
    case 'integral':
      return { ...node, lo: s(node.lo), hi: s(node.hi), body: s(node.body, new Set([...shadowed, node.v])) };
    case 'deriv':
      return {
        ...node,
        at: node.at ? s(node.at) : null,
        body: s(node.body, node.at ? new Set([...shadowed, node.v]) : shadowed),
        ...(node.order ? { order: s(node.order) } : {}),
      };
  }
}

function fnRefToNode(ref: FnRef): Node {
  if (ref.kind === 'builtin') return { k: 'var', name: ref.name };
  if (ref.kind === 'lambda') return { k: 'lambda', params: ref.params, body: ref.body };
  if (ref.kind === 'compose') return { k: 'compose', f: fnRefToNode(ref.f), g: fnRefToNode(ref.g) };
  return ref.sub ? { k: 'apply', name: ref.name, sub: ref.sub, args: null } : { k: 'var', name: ref.name };
}

function getOrCreateSpec(
  def: FnDef & { file: string },
  mask: boolean[],
  fnArgs: (FnRef | null)[],
  ctx: SpecContext,
): string {
  const sigParts = mask.map((isFn, i) => (isFn ? fnArgs[i]!.sig : '_'));
  const cacheKey = `${def.key}@${sigParts.join(',')}`;
  const existing = ctx.cache.get(cacheKey);
  if (existing) return existing;

  if (ctx.depth >= MAX_HOF_DEPTH) {
    throw new CompileError('高階関数の展開が深すぎます');
  }
  if (ctx.nextId >= MAX_HOF_SPECS) {
    throw new CompileError('高階関数の展開が多すぎます');
  }
  const specName = `${def.name}_hof${ctx.nextId++}`;
  const specKey = fnKey(specName, def.subCount);
  ctx.cache.set(cacheKey, specName);

  const specArgCount = mask.filter((m) => !m).length;
  const specDef: FnDef & { file: string } = {
    key: specKey,
    name: specName,
    subCount: def.subCount,
    argCount: specArgCount,
    general: null,
    cases: [],
    file: def.file,
  };
  ctx.fns.set(specKey, specDef);
  ctx.generatedKeys.add(specKey);

  const rewrite: HofRewrite = { fromKey: def.key, mask, fnArgs, toName: specName };
  const specializeBody = (params: string[], body: Node): { params: string[]; body: Node } => {
    const fnMap = new Map<string, FnRef>();
    const keptParams: string[] = [];
    for (let i = 0; i < def.subCount; i++) keptParams.push(params[i]);
    for (let i = 0; i < def.argCount; i++) {
      const pname = params[def.subCount + i];
      if (mask[i]) fnMap.set(pname, fnArgs[i]!);
      else keptParams.push(pname);
    }
    const localShadow = new Set(keptParams.filter((n) => !n.startsWith('#')));
    const replaced = substituteFnParams(body, fnMap, localShadow);
    ctx.depth++;
    try {
      const specialized = specializeNode(replaced, ctx, localShadow, rewrite);
      return { params: keptParams, body: specialized };
    } finally {
      ctx.depth--;
    }
  };

  if (def.general) {
    const sb = specializeBody(def.general.params, def.general.body);
    specDef.general = { params: sb.params, body: sb.body, rowId: def.general.rowId };
  }
  for (const cs of def.cases) {
    const sb = specializeBody(cs.params, cs.body);
    specDef.cases.push({ key: cs.key, params: sb.params, body: sb.body, rowId: cs.rowId });
  }
  return specName;
}

function specializeNode(
  node: Node,
  ctx: SpecContext,
  shadowed: Set<string>,
  selfRewrite?: HofRewrite,
): Node {
  const s = (c: Node, sh = shadowed) => specializeNode(c, ctx, sh, selfRewrite);
  const sc = (c: Cond): Cond => ({ items: c.items.map((it) => s(it)), ops: c.ops });
  switch (node.k) {
    case 'num':
    case 'var':
      return node;
    case 'bin':
      return { ...node, a: s(node.a), b: s(node.b) };
    case 'neg':
      return { ...node, a: s(node.a) };
    case 'call':
      return { ...node, args: node.args.map((a) => s(a)) };
    case 'matrix':
      return { k: 'matrix', rows: node.rows.map((r) => r.map((x) => s(x))) };
    case 'transpose':
      return { ...node, a: s(node.a) };
    case 'matIndex':
      return { k: 'matIndex', a: s(node.a), row: s(node.row), col: s(node.col) };
    case 'lambda':
      return { ...node, body: s(node.body, new Set([...shadowed, ...node.params])) };
    case 'compose':
      return { ...node, f: s(node.f), g: s(node.g) };
    case 'callExpr': {
      const args = node.args.map((a) => s(a));
      const calleeRef = resolveFnRef(node.callee, ctx, shadowed);
      if (calleeRef) {
        return applyFnRef(calleeRef, null, args, ctx, shadowed, selfRewrite);
      }
      // 関数値でない場合は、従来の暗黙の掛け算 A * (x) に戻す（後方互換）
      const callee = s(node.callee);
      return bin('*', callee, args.length === 1 ? args[0] : { k: 'tuple', items: args });
    }
    case 'apply': {
      const sub = node.sub?.map((x) => s(x)) ?? null;
      const args = node.args;
      const key = fnKey(node.name, sub?.length ?? 0);

      // 関数値を保持する変数（h = f \circ g、h = x \mapsto ...、h = shift(g, 1)）の呼び出し
      if (args !== null && !shadowed.has(node.name) && !ctx.fns.has(key) && ctx.vars.has(node.name)) {
        const ref = resolveFnRef({ k: 'var', name: node.name }, ctx, shadowed);
        if (ref) {
          const specArgs = args.map((a) => s(a));
          return applyFnRef(ref, sub, specArgs, ctx, shadowed, selfRewrite);
        }
      }

      const mask = ctx.hofMasks.get(key);
      if (mask && args !== null) {
        if (args.length !== mask.length) {
          throw new CompileError(`高階関数 "${node.name}" の引数の数が合いません（${mask.length} 個必要）`);
        }
        const fnArgs: (FnRef | null)[] = new Array(mask.length).fill(null);
        const valueArgs: Node[] = [];
        for (let i = 0; i < mask.length; i++) {
          if (mask[i]) {
            const ref = resolveFnRef(args[i], ctx, shadowed);
            if (!ref) {
              const label = args[i].k === 'var' ? `"${(args[i] as { name: string }).name}"` : '式';
              throw new CompileError(`高階関数 "${node.name}" の ${i + 1} 番目の引数 ${label} は関数名または無名関数にしてください`);
            }
            fnArgs[i] = ref;
          } else {
            valueArgs.push(s(args[i]));
          }
        }
        if (
          selfRewrite &&
          selfRewrite.fromKey === key &&
          mask.every((isFn, i) => !isFn || fnArgs[i]?.sig === selfRewrite.fnArgs[i]?.sig)
        ) {
          return { k: 'apply', name: selfRewrite.toName, sub, args: valueArgs };
        }
        const def = ctx.fns.get(key)!;
        const specName = getOrCreateSpec(def, mask, fnArgs, ctx);
        return { k: 'apply', name: specName, sub, args: valueArgs };
      }
      return { ...node, sub, args: args?.map((a) => s(a)) ?? null };
    }
    case 'piecewise':
      return {
        ...node,
        branches: node.branches.map((b) => ({ cond: sc(b.cond), value: s(b.value) })),
        otherwise: node.otherwise ? s(node.otherwise) : null,
      };
    case 'tuple':
      return { ...node, items: node.items.map((it) => s(it)) };
    case 'member':
      return node.at ? { ...node, a: s(node.a), at: s(node.at) } : { ...node, a: s(node.a) };
    case 'bigop':
    case 'integral':
      return { ...node, lo: s(node.lo), hi: s(node.hi), body: s(node.body, new Set([...shadowed, node.v])) };
    case 'deriv':
      return {
        ...node,
        at: node.at ? s(node.at) : null,
        body: s(node.body, node.at ? new Set([...shadowed, node.v]) : shadowed),
        ...(node.order ? { order: s(node.order) } : {}),
      };
  }
}

function specializeClause(cl: Clause, ctx: SpecContext): Clause {
  if (cl.kind === 'where') {
    return { kind: 'where', defs: cl.defs.map((d) => ({ ...d, value: specializeNode(d.value, ctx, new Set<string>()) })) };
  }
  return {
    kind: 'for',
    items: cl.items.map((f) =>
      f.kind === 'list'
        ? { ...f, list: { ...f.list, items: f.list.items.map((it) => specializeNode(it, ctx, new Set<string>())) } }
        : f.kind === 'cond'
          ? { ...f, cond: { ...f.cond, items: f.cond.items.map((it) => specializeNode(it, ctx, new Set<string>())) } }
          : { ...f, lo: specializeNode(f.lo, ctx, new Set<string>()), hi: specializeNode(f.hi, ctx, new Set<string>()) },
    ),
  };
}

// for f = \sin, \cos, \tan のような「関数リストの for」を展開する
function expandFnListFor(
  stmt: { items: Node[]; ops: any[]; clauses: Clause[]; rhsList?: any },
  ctx: SpecContext,
): { items: Node[]; ops: any[]; clauses: Clause[]; rhsList?: any }[] {
  let states = [stmt];
  for (let ci = stmt.clauses.length - 1; ci >= 0; ci--) {
    const cl = stmt.clauses[ci];
    if (cl.kind !== 'for') continue;
    for (let ii = 0; ii < cl.items.length; ii++) {
      const item = cl.items[ii];
      if (item.kind !== 'list' || item.list.dotsAt !== null || item.list.items.length === 0) continue;
      const refs = item.list.items.map((it) => resolveFnRef(it, ctx, new Set<string>()));
      if (!refs.every((r): r is FnRef => r !== null)) continue;

      const nextStates: typeof states = [];
      for (const st of states) {
        const restItems = cl.items.filter((_, idx) => idx !== ii);
        const nextClauses =
          restItems.length > 0
            ? st.clauses.map((c, idx) => (idx === ci ? { kind: 'for' as const, items: restItems } : c))
            : st.clauses.filter((_, idx) => idx !== ci);
        for (const ref of refs) {
          const map = new Map([[item.name, ref]]);
          nextStates.push({
            ...st,
            items: st.items.map((it) => substituteFnParams(it, map, new Set<string>())),
            clauses: nextClauses.map((c) =>
              c.kind === 'where'
                ? { kind: 'where', defs: c.defs.map((d) => ({ ...d, value: substituteFnParams(d.value, map, new Set<string>()) })) }
                : {
                    kind: 'for',
                    items: c.items.map((f) =>
                      f.kind === 'list'
                        ? { ...f, list: { ...f.list, items: f.list.items.map((it) => substituteFnParams(it, map, new Set<string>())) } }
                        : f.kind === 'cond'
                          ? { ...f, cond: { ...f.cond, items: f.cond.items.map((it) => substituteFnParams(it, map, new Set<string>())) } }
                          : { ...f, lo: substituteFnParams(f.lo, map, new Set<string>()), hi: substituteFnParams(f.hi, map, new Set<string>()) },
                    ),
                  },
            ),
          });
        }
      }
      states = nextStates;
    }
  }
  return states;
}

export function specializeHigherOrder(
  fns: Map<string, FnDef & { file: string }>,
  vars: Map<string, VarDef & { file: string }>,
  others: { row: { id: string }; stmt: { items: Node[]; ops: any[]; clauses: Clause[]; rhsList?: any } }[],
  onError?: (rowId: string, err: unknown) => void,
): HofResult {
  const { hofMasks, fnReturnKeys } = detectHofInfo(fns, vars);
  const fnVarNames = new Set<string>();
  const hofRowIds = new Set<string>();
  const generatedKeys = new Set<string>();
  const ctx: SpecContext = {
    fns,
    vars,
    hofMasks,
    fnReturnKeys,
    generatedKeys,
    cache: new Map(),
    nextId: 0,
    depth: 0,
  };

  // 関数値を保持する変数（h = f \circ g、h = x \mapsto ...、h = shift(g, 1) 等）を不動点で集める
  let changedVar = true;
  let guardVar = 0;
  while (changedVar && guardVar++ < 16) {
    changedVar = false;
    for (const v of vars.values()) {
      if (fnVarNames.has(v.name)) continue;
      if (isFnValueNode(v.body, fns, vars, fnReturnKeys)) {
        fnVarNames.add(v.name);
        changedVar = true;
      }
    }
  }

  for (const key of hofMasks.keys()) {
    const def = fns.get(key);
    if (!def) continue;
    if (def.general) hofRowIds.add(def.general.rowId);
    for (const cs of def.cases) hofRowIds.add(cs.rowId);
  }
  for (const key of fnReturnKeys) {
    const def = fns.get(key);
    if (!def) continue;
    if (def.general) hofRowIds.add(def.general.rowId);
    for (const cs of def.cases) hofRowIds.add(cs.rowId);
  }

  // 単相化（高階関数・関数返し定義本体そのものは展開せず、呼び出し側で展開する）
  const baseFns = [...fns.values()].filter((def) => !hofMasks.has(def.key) && !fnReturnKeys.has(def.key));
  for (const def of baseFns) {
    if (def.general) {
      try {
        const sh = new Set(def.general.params.filter((n) => !n.startsWith('#')));
        def.general.body = specializeNode(def.general.body, ctx, sh);
      } catch (e) {
        onError?.(def.general.rowId, e);
      }
    }
    for (const cs of def.cases) {
      try {
        const sh = new Set(cs.params.filter((n) => !n.startsWith('#')));
        cs.body = specializeNode(cs.body, ctx, sh);
      } catch (e) {
        onError?.(cs.rowId, e);
      }
    }
  }
  for (const v of vars.values()) {
    if (fnVarNames.has(v.name)) continue;
    try {
      v.body = specializeNode(v.body, ctx, new Set<string>());
    } catch (e) {
      onError?.(v.rowId, e);
    }
  }

  // 関数リストの for（for f = \sin, \cos, \tan）を先行展開してから単相化する
  const expandedOthers: typeof others = [];
  for (const o of others) {
    try {
      const exps = expandFnListFor(o.stmt, ctx);
      for (const stmt of exps) {
        expandedOthers.push({
          row: o.row,
          stmt: {
            ...stmt,
            items: stmt.items.map((it) => specializeNode(it, ctx, new Set<string>())),
            clauses: stmt.clauses.map((cl) => specializeClause(cl, ctx)),
          },
        });
      }
    } catch (e) {
      onError?.(o.row.id, e);
    }
  }
  others.length = 0;
  others.push(...expandedOthers);

  return {
    hofMasks,
    fnReturnKeys,
    fnVarNames,
    hofRowIds,
    generatedKeys,
    specializeExpr: (node, localNames) => specializeNode(node, ctx, new Set(localNames ?? [])),
  };
}
