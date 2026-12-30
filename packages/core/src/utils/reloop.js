// Relooper:把 flat 状态机(CFG)再结构化成 if/while —— 控制流还原的第二层。
//
// 输入:recover-control-flow 恢复出的 CFG(Map<state, { stmts, successors }>)。
// 输出:等价的结构化语句序列(真 if/else/while,不再有 switch(state) 与 state=next 跳转)。
//
// 算法是经典 Relooper(Zakai, Emscripten)的 Simple / Loop / Multiple 三形态分解:
//   - Simple:   单入口且组内无回边 → 顺序发射,递归其后继。
//   - Loop:     存在回到入口的回边 → `Lk: while(true){ … }`,回边 continue、出口 break。
//   - Multiple: 入口分叉 → 或由前驱 cond 块的 if(test) 直接路由(fusion,得干净 if/else),
//               或由 `__label__` 变量派发(if(__label__===e){…})。
//
// 分支解析(把 `state=next` 跳转变成结构化控制流)统一由 frames + exit 完成:
//   - fallthrough:目标就是紧接着渲染的东西 → 不发跳转(必要时 `__label__=目标` 供下游 Multiple 派发)。
//   - continue Lk:目标是某外层循环的入口。
//   - break Lk:   目标是某外层 shape 之后的汇合点(每个 shape 都带标签,故可跳到任意外层汇合点)。
// 每个 shape 按需包裹成带标签块(仅当真有 break 跳到它之后时才包裹,避免冗余标签)。
//
// **保守边界**:遇到无法解析的跳转(不可约 / 多入口循环等)抛 BailError,调用方退回已验证的
// flat 状态机 —— 绝不 emit 可能错的代码。正确性由 test/reloop.test.js(可执行等价)+
// test/reloop-fuzz.test.js(随机可约 CFG 大规模可执行等价)保证。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { literalValue } from './ast.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** relooper 无法干净结构化时抛出,调用方捕获后退回 flat 状态机。 */
export class BailError extends Error {}

/**
 * @typedef {{ kind: 'direct', to: number }
 *         | { kind: 'cond', test: import('@babel/types').Expression, to: number, els: number }
 *         | { kind: 'terminal' }
 *         | { kind: 'exit' }} Branch
 *
 * terminal:块自己就结束了执行(以 return/throw 收尾)—— 发射空即可。
 * exit:`state = void 0`,它不结束执行,而是**退出整个状态机**,继续跑循环之后的代码。
 *      结构化之后必须显式跳出所有包裹层(带标签 break),落空会变成继续循环 —— 这是真 miscompile。
 * @typedef {{ code: import('@babel/types').Statement[], branch: Branch }} RBlock
 */

/**
 * 把一个 CFG 块的语句拆成「真实代码 + 出口分支」。
 * 仅识别三种干净尾形态(direct / ternary / if-else 纯跳转);其余抛 BailError。
 * @param {import('@babel/types').Statement[]} stmts
 * @param {string} stateVar
 * @returns {RBlock}
 */
export function extractBlock(stmts, stateVar) {
  // 尾句若是序列表达式,先摊平成独立语句 —— 语句层的 `(a, b, c);` 与 `a; b; c;` 恒等价。
  // 三元派发链选出来的叶子正是这种形态(`(u = s & h, p = 2290)`),不摊平就认不出尾部转移。
  if (stmts.length) {
    const tail = stmts[stmts.length - 1];
    if (t.isExpressionStatement(tail) && t.isSequenceExpression(tail.expression)) {
      stmts = [...stmts.slice(0, -1), ...tail.expression.expressions.map((e) => t.expressionStatement(e))];
    }
  }
  if (stmts.length === 0) return { code: [], branch: { kind: 'terminal' } };
  const last = stmts[stmts.length - 1];
  const code = stmts.slice(0, -1);

  // 尾部 `state = <字面量>` 或 `state = <test> ? A : B`
  if (
    t.isExpressionStatement(last) &&
    t.isAssignmentExpression(last.expression) &&
    last.expression.operator === '=' &&
    t.isIdentifier(last.expression.left, { name: stateVar })
  ) {
    const rhs = last.expression.right;
    // `state = void 0` 是状态机的正常出口(循环条件就是 `void 0 !== state`),是终止不是"解析不了"。
    if (
      (t.isUnaryExpression(rhs) && rhs.operator === 'void' && t.isNumericLiteral(rhs.argument)) ||
      t.isIdentifier(rhs, { name: 'undefined' })
    ) return { code, branch: { kind: 'exit' } };
    const lit = literalValue(rhs);
    if (lit.ok && typeof lit.value === 'number') return { code, branch: { kind: 'direct', to: lit.value } };
    if (t.isConditionalExpression(rhs)) {
      const a = literalValue(rhs.consequent);
      const b = literalValue(rhs.alternate);
      if (a.ok && b.ok && typeof a.value === 'number' && typeof b.value === 'number') {
        return { code, branch: { kind: 'cond', test: rhs.test, to: a.value, els: b.value, codeTo: [], codeEls: [] } };
      }
    }
    throw new BailError('非静态状态赋值');
  }

  // 尾部 `if (test) { …边代码…; state = A } else { …边代码…; state = B }`。
  // 每臂:末句必是 `state = 字面量`,其前的语句是「边代码」(该路径独有、跳转前执行)。
  // 边代码不得再改 state(否则转移更复杂)—— 交给下面的深扫判定 bail。
  if (t.isIfStatement(last) && last.alternate) {
    const arm = (branch) => {
      const body = t.isBlockStatement(branch) ? branch.body : [branch];
      if (body.length === 0) return null;
      const tail = body[body.length - 1];
      if (
        t.isExpressionStatement(tail) &&
        t.isAssignmentExpression(tail.expression) &&
        tail.expression.operator === '=' &&
        t.isIdentifier(tail.expression.left, { name: stateVar })
      ) {
        const lv = literalValue(tail.expression.right);
        if (!lv.ok || typeof lv.value !== 'number') return null;
        const edge = body.slice(0, -1);
        if (edge.some((s) => assignsState(s, stateVar))) return null;
        return { value: lv.value, edge };
      }
      return null;
    };
    const a = arm(last.consequent);
    const b = arm(last.alternate);
    if (a && b) {
      return { code, branch: { kind: 'cond', test: last.test, to: a.value, els: b.value, codeTo: a.edge, codeEls: b.edge } };
    }
  }

  // 无可识别的尾部转移:块内(任意深度)是否给 state 赋值?
  //   否 → 真终止(return/throw 等)。
  //   是但没解析出干净转移(else-if 链 / 分支内三元 / 更怪的尾形态)→ 抛 BailError,
  //   安全退回 flat —— 绝不误判为终止而丢后继(这是老实现的静默 miscompile 根源)。
  for (const s of stmts) if (assignsState(s, stateVar)) throw new BailError('无法识别的状态转移尾形态(含状态赋值)');
  return { code: stmts, branch: { kind: 'terminal' } };
}

/** 节点(任意深度)是否给名为 name 的标识符赋值/自增(= 一次状态转移)。 */
function assignsState(node, name) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    for (const x of node) if (assignsState(x, name)) return true;
    return false;
  }
  if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier' && node.left.name === name) return true;
  if (node.type === 'UpdateExpression' && node.argument && node.argument.type === 'Identifier' && node.argument.name === name) return true;
  for (const k in node) {
    if (k === 'type' || k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'extra' ||
        k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
    const v = node[k];
    if (v && typeof v === 'object' && assignsState(v, name)) return true;
  }
  return false;
}

/** 分支的后继状态列表(供图分析)。 */
function branchTargets(branch) {
  if (branch.kind === 'exit') return [];
  if (branch.kind === 'direct') return [branch.to];
  if (branch.kind === 'cond') return branch.to === branch.els ? [branch.to] : [branch.to, branch.els];
  return [];
}

/**
 * 主入口:把 CFG 结构化。失败(遇到无法解析的形态)抛 BailError。
 * @param {import('./control-flow.js').CFG} cfg
 * @returns {import('@babel/types').Statement[]}
 */
export function reloop(cfg, opt = {}) {
  // onMultiple:可选诊断钩子 —— 每渲染一个**真的要用 __label__ 派发**的 Multiple 回调一次
  // (被 fusion 消化掉的不会回调)。用来度量派发脚手架的来源与代价,不影响产物。
  const onMultiple = opt.onMultiple ?? null;
  const onLoop = opt.onLoop ?? null;
  /** @type {Map<number, RBlock>} */
  const rblocks = new Map();
  for (const [state, b] of cfg.blocks) rblocks.set(state, extractBlock(b.stmts, cfg.stateVar));

  const succ = (id) => branchTargets(rblocks.get(id).branch).filter((x) => rblocks.has(x));
  const succWithin = (id, blocks, cut) => succ(id).filter((x) => blocks.has(x) && !cut.has(x));

  // ---- 唯一命名:标签 _$Lk 与派发变量 _$lbl,避开块内已有标识符 ----
  const usedNames = new Set([cfg.stateVar]);
  for (const b of cfg.blocks.values()) {
    traverse(
      t.file(t.program(b.stmts.map((s) => t.cloneNode(s, true)))),
      { Identifier(p) { usedNames.add(p.node.name); } },
    );
  }
  let labelN = 0;
  const freshLabel = () => {
    let name;
    do name = `_$L${labelN++}`;
    while (usedNames.has(name));
    usedNames.add(name);
    return name;
  };
  let dispatchVar = '_$lbl';
  for (let k = 0; usedNames.has(dispatchVar); k++) dispatchVar = `_$lbl${k}`;
  let usesDispatch = false;
  let exitLabel = '_$exit';
  for (let k = 0; usedNames.has(exitLabel); k++) exitLabel = `_$exit${k}`;
  let usesExit = false;

  // ---- 图分析:生成 Shape 树,标注 fusion ----
  const shape = process(new Set(cfg.entryStates), new Set(rblocks.keys()), new Set());
  annotateFusion(shape);

  // ---- 渲染:Shape → 结构化语句 ----
  // 多入口:结构化之后没有 `switch(state)` 了,入口选择只能靠根部的 __label__ 派发。
  // 必须**证明**根形态确实是覆盖全部入口的 Multiple —— 否则无从把「调用方传进来的入口」
  // 接到结构里,只能 bail 退回 flat。(单入口 CFG 不走这条路,行为不变。)
  // 判据用 relooper 自己的契约:内部 jumpTo 跳进多入口区域前就是「先置 __label__ 再跳」。
  // 从外部进入是同一回事 —— 只要根区域确实按 __label__ 路由、且覆盖全部入口,
  // 用状态变量的初值给 __label__ 开局就精确等价于原来的 `switch(state)` 首次派发。
  const multiEntry = cfg.entryStates.length > 1;
  if (multiEntry) {
    const rootEntries = entryIdsOf(shape);
    const missing = cfg.entryStates.filter((e) => !rootEntries.has(e));
    if (missing.length) throw new BailError(`根区域未覆盖入口 ${missing.slice(0, 5).join(',')}`);
    if (!needsLabelToEnter(shape)) throw new BailError('根区域不按 __label__ 路由,入口无法接入');
  }

  let stmts = render(shape, [], new Set(), false);
  // `state = void 0` 要跳出整个状态机 —— 用一层带标签的块承接,break 到它就等价于原来「for 的
  // 条件不成立、继续执行循环之后的代码」。只在真用到时才加,否则输出白多一层。
  if (usesExit) stmts = [t.labeledStatement(t.identifier(exitLabel), t.blockStatement(stmts))];
  if (usesDispatch) {
    // 多入口时派发变量要拿状态变量的初值开局,根 Multiple 才能路由到正确入口。
    stmts.unshift(t.variableDeclaration('var', [
      t.variableDeclarator(t.identifier(dispatchVar), multiEntry ? t.cloneNode(cfg.initNode, true) : null),
    ]));
  } else if (multiEntry) {
    throw new BailError('多入口但根部未生成 __label__ 派发,入口无法路由');
  }
  return stmts;

  // ================= 图分析 =================

  /** 从 starts 出发在 blocks 内(避开 cut)可达的块集合。 */
  function reachableWithin(starts, blocks, cut) {
    const seen = new Set();
    const q = [...starts].filter((x) => blocks.has(x));
    while (q.length) {
      const n = q.shift();
      if (seen.has(n)) continue;
      seen.add(n);
      for (const t2 of succWithin(n, blocks, cut)) if (!seen.has(t2)) q.push(t2);
    }
    return seen;
  }

  /**
   * blocks 内(避开 cut)能经 ≥1 条边到达 targets 之一的块集合(真前驱闭包)。
   * 从 targets 的前驱播种,故入口只有真在环上(有回边)时才被纳入。
   */
  function canReach(targets, blocks, cut) {
    const pred = new Map();
    for (const b of blocks) for (const s of succWithin(b, blocks, cut)) {
      if (!pred.has(s)) pred.set(s, []);
      pred.get(s).push(b);
    }
    const seen = new Set();
    const q = [];
    for (const target of targets) for (const p of pred.get(target) ?? []) q.push(p);
    while (q.length) {
      const n = q.shift();
      if (seen.has(n)) continue;
      seen.add(n);
      for (const p of pred.get(n) ?? []) if (!seen.has(p)) q.push(p);
    }
    return seen;
  }

  /**
   * 经典 Relooper 分解。cut = 外层循环回边入口(其入边视为 continue,不参与结构判定)。
   * @param {Set<number>} entries
   * @param {Set<number>} blocks
   * @param {Set<number>} cut
   * @returns {any} Shape
   */
  function process(entries, blocks, cut) {
    if (blocks.size === 0) return null;
    const ents = [...entries].filter((e) => blocks.has(e));
    if (ents.length === 0) return null;

    // SIMPLE:单入口且组内无块指向它(无回边,cut 边不算)。
    if (ents.length === 1) {
      const e = ents[0];
      let hasInEdge = false;
      for (const b of blocks) if (succWithin(b, blocks, cut).includes(e)) { hasInEdge = true; break; }
      if (!hasInEdge) {
        const rest = new Set([...blocks].filter((x) => x !== e));
        const nextEntries = new Set(succWithin(e, blocks, cut).filter((x) => rest.has(x)));
        return { type: 'Simple', block: e, allEntries: new Set([e]), next: process(nextEntries, rest, cut) };
      }
    }

    // 多入口时先算好「各入口的独占可达块」—— Loop 与 Multiple 的判断都要用它。
    const exclusiveOf = ents.length > 1 ? computeExclusive(ents, blocks, cut) : null;

    // LOOP:某入口能经 ≥1 条边回到自己(真回边/环)。
    const cyclicEnts = ents.filter((e) => canReach([e], blocks, cut).has(e));
    // 入口里混着**不在环上**的:那种入口只是「通向循环的一条前置路」,本该在循环**之前**
    // 跑一次就完了。把它塞进循环体,循环就凭空多出一个入口,只能靠 __label__ 派发。
    // 所以先交给下面的 Multiple 按独占可达把它们分出去(分完前置块能被 fusion 消化),
    // 剩下的环再单独成 Loop。前提是这么分确实能推进,否则会无限递归。
    const mixedEntries = cyclicEnts.length > 0 && cyclicEnts.length < ents.length;
    const splitFirst = mixedEntries && exclusiveOf !== null &&
      [...exclusiveOf.values()].some((set) => set.size > 0);
    if (cyclicEnts.length > 0 && !splitFirst) {
      const innerBlocks = canReach(entries, blocks, cut);
      for (const e of ents) innerBlocks.add(e);
      if (onLoop) {
        const cyc = ents.filter((e) => canReach([e], blocks, cut).has(e));
        onLoop({ entries: ents.length, cyclicEntries: cyc.length, inner: innerBlocks.size });
      }
      const nextBlocks = new Set([...blocks].filter((x) => !innerBlocks.has(x)));
      const nextEntries = new Set();
      for (const b of innerBlocks) for (const s of succWithin(b, blocks, cut)) if (nextBlocks.has(s)) nextEntries.add(s);
      const innerCut = new Set([...cut, ...ents]);
      // 多入口循环:inner 用全部入口 process → 因回边已剪,自然分解成 Multiple,
      // 由 __label__ 在循环顶部派发首入口(见 renderLoop / renderMultiple)。
      return {
        type: 'Loop',
        allEntries: new Set(ents),
        inner: process(entries, innerBlocks, innerCut),
        next: process(nextEntries, nextBlocks, cut),
      };
    }

    // MULTIPLE:入口分叉。每个入口的「独占可达块」成一组。
    const handled = [];
    const handledBlocks = new Set();
    for (const e of ents) {
      const exclusive = exclusiveOf ? exclusiveOf.get(e) : new Set([e]);
      if (exclusive.size > 0) {
        handled.push({ entry: e, shape: process(new Set([e]), exclusive, cut) });
        for (const b of exclusive) handledBlocks.add(b);
      }
    }
    const rest = new Set([...blocks].filter((x) => !handledBlocks.has(x)));
    const nextEntries = new Set();
    for (const e of ents) if (!handled.some((h) => h.entry === e)) nextEntries.add(e);
    for (const b of handledBlocks) for (const s of succWithin(b, blocks, cut)) if (rest.has(s)) nextEntries.add(s);
    return { type: 'Multiple', handled, fused: false, allEntries: new Set(ents), next: process(nextEntries, rest, cut) };
  }

  // ================= 渲染 =================

  /**
   * 一个 Shape 的完整入口块集合(该 region 可被从外部跳入的所有状态)。
   * 用 allEntries(process 时记录的完整入口集),而非仅顶层 handled —— 这样不可约 CFG 里
   * 跳到某个「流向 next 的入口」也能经 break + __label__ 解析到(该入口在 next.allEntries 里,
   * 层层下探直到被派发)。
   */
  function entryIdsOf(shape) {
    return shape ? shape.allEntries : new Set();
  }

  /** 进入该 shape 的入口是否需要先置 __label__(多入口区域;fused Multiple 由 if(test) 路由,不需要)。 */
  function needsLabelToEnter(shape) {
    if (!shape) return false;
    if (shape.fused) return false;
    return shape.allEntries.size > 1;
  }

  /** 各入口的「独占可达块」:只有它能到、别的入口到不了。 */
  function computeExclusive(ents, blocks, cut) {
    const reachFrom = new Map();
    for (const e of ents) reachFrom.set(e, reachableWithin([e], blocks, cut));
    const out = new Map();
    for (const e of ents) {
      out.set(e, new Set(
        [...reachFrom.get(e)].filter((b) => ents.every((o) => o === e || !reachFrom.get(o).has(b))),
      ));
    }
    return out;
  }

  /** 某 cond 分支能否被 Multiple `m` 消化(每臂要么是 handled 组,要么直达汇合点)。 */
  function canFuse(m, branch) {
    // 带边代码的分支不 fusion —— 走通用 emitBranch 路径(它会把边代码接到臂里)。
    if ((branch.codeTo && branch.codeTo.length) || (branch.codeEls && branch.codeEls.length)) return false;
    const mergeEntries = entryIdsOf(m.next);
    const arm = (target) => m.handled.some((h) => h.entry === target) || mergeEntries.has(target);
    return branch.to !== branch.els && arm(branch.to) && arm(branch.els);
  }

  /** 预标注:cond 块直接喂给的 Multiple 标记为 fused(将用 if(test) 路由而非 __label__)。 */
  function annotateFusion(shape) {
    if (!shape) return;
    if (shape.type === 'Simple') {
      const rb = rblocks.get(shape.block);
      if (rb.branch.kind === 'cond' && shape.next && shape.next.type === 'Multiple' && canFuse(shape.next, rb.branch)) {
        shape.next.fused = true;
      }
      annotateFusion(shape.next);
    } else if (shape.type === 'Loop') {
      annotateFusion(shape.inner);
      annotateFusion(shape.next);
    } else if (shape.type === 'Multiple') {
      for (const h of shape.handled) annotateFusion(h.shape);
      annotateFusion(shape.next);
    }
  }

  /**
   * Shape → 语句。
   * @param {any} shape
   * @param {Array<any>} frames  外层 shape 栈(带标签),用于 continue/break 解析
   * @param {Set<number>} exit   fallthrough 目标集:跳到其中 = 落到本 shape 之后
   * @param {boolean} exitMulti  fallthrough 目标区是否 __label__ 派发(需先置 __label__)
   * @returns {import('@babel/types').Statement[]}
   */
  function render(shape, frames, exit, exitMulti) {
    if (!shape) return [];
    if (shape.type === 'Simple') return renderSimple(shape, frames, exit, exitMulti);
    if (shape.type === 'Loop') return renderLoop(shape, frames, exit, exitMulti);
    if (shape.type === 'Multiple') return renderMultiple(shape, frames, exit, exitMulti);
    throw new BailError(`未知 Shape: ${shape.type}`);
  }

  function renderSimple(shape, frames, exit, exitMulti) {
    const rb = rblocks.get(shape.block);
    const code = rb.code.map((n) => t.cloneNode(n, true));
    const next = shape.next;

    // FUSION:cond 块喂给 fused Multiple → 用块自身 if(test) 路由。
    if (rb.branch.kind === 'cond' && next && next.type === 'Multiple' && next.fused) {
      const merge = next.next;
      const mergeEntries = entryIdsOf(merge);
      const mergeMulti = needsLabelToEnter(merge);
      const label = freshLabel();
      const usedRef = { used: false };
      const frame = { label, kind: 'block', continueEntries: new Set(), multiContinue: false, breakEntries: mergeEntries, multiBreak: mergeMulti, usedRef };
      const fs = [...frames, frame];
      const armExit = mergeEntries.size ? mergeEntries : exit;
      const armMulti = mergeEntries.size ? mergeMulti : exitMulti;
      const arm = (target) => {
        const h = next.handled.find((hh) => hh.entry === target);
        if (h) return render(h.shape, fs, armExit, armMulti);
        return jumpTo(target, fs, armExit, armMulti); // 直达汇合点
      };
      const ifStmt = t.ifStatement(
        t.cloneNode(rb.branch.test, true),
        t.blockStatement(arm(rb.branch.to)),
        t.blockStatement(arm(rb.branch.els)),
      );
      const body = [...code, ifStmt];
      const wrapped = usedRef.used ? [t.labeledStatement(t.identifier(label), t.blockStatement(body))] : body;
      return [...wrapped, ...render(merge, frames, exit, exitMulti)];
    }

    // 一般:块 + 出口跳转,再渲染 next。
    const label = freshLabel();
    const usedRef = { used: false };
    const nextEntries = entryIdsOf(next);
    const nextMulti = needsLabelToEnter(next);
    const frame = { label, kind: 'block', continueEntries: new Set(), multiContinue: false, breakEntries: nextEntries, multiBreak: nextMulti, usedRef };
    const fs = [...frames, frame];
    const innerExit = next ? nextEntries : exit;
    const innerMulti = next ? nextMulti : exitMulti;
    const tail = emitBranch(rb.branch, fs, innerExit, innerMulti);
    const body = [...code, ...tail];
    const wrapped = usedRef.used ? [t.labeledStatement(t.identifier(label), t.blockStatement(body))] : body;
    return [...wrapped, ...render(next, frames, exit, exitMulti)];
  }

  function renderLoop(shape, frames, exit, exitMulti) {
    const label = freshLabel();
    const usedRef = { used: false };
    const innerEntries = entryIdsOf(shape.inner);
    const innerMulti = needsLabelToEnter(shape.inner);
    const nextEntries = entryIdsOf(shape.next);
    const nextMulti = needsLabelToEnter(shape.next);
    const frame = {
      label, kind: 'loop',
      continueEntries: innerEntries, multiContinue: innerMulti,
      breakEntries: nextEntries, multiBreak: nextMulti, usedRef,
    };
    // 循环体内无「落到循环外」的 fallthrough —— 出口一律经 continue/break(frames 解析)。
    const inner = render(shape.inner, [...frames, frame], new Set(), false);
    inner.push(t.breakStatement(t.identifier(label))); // 走完体未 continue → 退出
    const loop = t.labeledStatement(
      t.identifier(label),
      t.whileStatement(t.booleanLiteral(true), t.blockStatement(inner)),
    );
    return [loop, ...render(shape.next, frames, exit, exitMulti)];
  }

  function renderMultiple(shape, frames, exit, exitMulti) {
    // __label__ 派发(fused 的 Multiple 由父 Simple 消化,不会走到这里)。
    usesDispatch = true;
    if (onMultiple) {
      onMultiple({
        entries: shape.handled.map((h) => h.entry),
        armSizes: shape.handled.map((h) => entryIdsOf(h.shape).size),
        armBlocks: shape.handled.map((h) => countBlocks(h.shape)),
        armBlockIds: shape.handled.map((h) => [...blockIdsOf(h.shape)]),
        nextBlocks: countBlocks(shape.next),
      });
    }
    const label = freshLabel();
    const usedRef = { used: false };
    const nextEntries = entryIdsOf(shape.next);
    const nextMulti = needsLabelToEnter(shape.next);
    const frame = { label, kind: 'block', continueEntries: new Set(), multiContinue: false, breakEntries: nextEntries, multiBreak: nextMulti, usedRef };
    const fs = [...frames, frame];
    const armExit = nextEntries.size ? nextEntries : exit;
    const armMulti = nextEntries.size ? nextMulti : exitMulti;
    let chain = null;
    for (let i = shape.handled.length - 1; i >= 0; i--) {
      const h = shape.handled[i];
      const cond = t.binaryExpression('===', t.identifier(dispatchVar), t.numericLiteral(h.entry));
      const armBody = render(h.shape, fs, armExit, armMulti);
      chain = t.ifStatement(cond, t.blockStatement(armBody), chain);
    }
    const body = chain ? [chain] : [];
    const wrapped = usedRef.used ? [t.labeledStatement(t.identifier(label), t.blockStatement(body))] : body;
    return [...wrapped, ...render(shape.next, frames, exit, exitMulti)];
  }

  /** 一个 shape 覆盖了哪些基本块(诊断用)。 */
  function blockIdsOf(shape, out = new Set()) {
    if (!shape) return out;
    if (shape.type === 'Simple') { out.add(shape.block); blockIdsOf(shape.next, out); return out; }
    if (shape.type === 'Loop') { blockIdsOf(shape.inner, out); blockIdsOf(shape.next, out); return out; }
    if (shape.type === 'Multiple') {
      for (const h of shape.handled) blockIdsOf(h.shape, out);
      blockIdsOf(shape.next, out);
      return out;
    }
    return out;
  }

  /** 一个 shape 覆盖多少个基本块(诊断用)。 */
  function countBlocks(shape) {
    if (!shape) return 0;
    if (shape.type === 'Simple') return 1 + countBlocks(shape.next);
    if (shape.type === 'Loop') return countBlocks(shape.inner) + countBlocks(shape.next);
    if (shape.type === 'Multiple') {
      return shape.handled.reduce((a, h) => a + countBlocks(h.shape), 0) + countBlocks(shape.next);
    }
    return 0;
  }

  /** 发射一个分支为跳转语句(direct/cond/terminal)。 */
  function emitBranch(branch, frames, exit, exitMulti) {
    if (branch.kind === 'terminal') return [];
    if (branch.kind === 'exit') { usesExit = true; return [t.breakStatement(t.identifier(exitLabel))]; }
    if (branch.kind === 'direct') return jumpTo(branch.to, frames, exit, exitMulti);
    // cond:每臂 = 边代码(该路径独有)+ 跳转。
    const clone = (arr) => (arr || []).map((n) => t.cloneNode(n, true));
    const thenJ = [...clone(branch.codeTo), ...jumpTo(branch.to, frames, exit, exitMulti)];
    const elseJ = [...clone(branch.codeEls), ...jumpTo(branch.els, frames, exit, exitMulti)];
    if (thenJ.length === 0 && elseJ.length === 0) {
      // 两臂皆空 fallthrough(如 to===els 且同为 fallthrough):仍须求值 test 保其副作用。
      return [t.expressionStatement(t.cloneNode(branch.test, true))];
    }
    return [t.ifStatement(t.cloneNode(branch.test, true), t.blockStatement(thenJ), t.blockStatement(elseJ))];
  }

  /** 把「跳到状态 T」解析成 fallthrough(空)/ continue / break。必要时先置 __label__。无解则 bail。 */
  function jumpTo(target, frames, exit, exitMulti) {
    // fallthrough:目标就是本 shape 之后要渲染的东西。
    if (exit.has(target)) {
      if (exitMulti) { usesDispatch = true; return [setDispatch(target)]; }
      return [];
    }
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i];
      if (f.continueEntries.has(target)) {
        f.usedRef.used = true;
        const pre = f.multiContinue ? [(usesDispatch = true, setDispatch(target))] : [];
        return [...pre, t.continueStatement(t.identifier(f.label))];
      }
      if (f.breakEntries.has(target)) {
        f.usedRef.used = true;
        const pre = f.multiBreak ? [(usesDispatch = true, setDispatch(target))] : [];
        return [...pre, t.breakStatement(t.identifier(f.label))];
      }
    }
    throw new BailError(`无法解析的跳转目标: ${target}`);
  }

  function setDispatch(target) {
    return t.expressionStatement(
      t.assignmentExpression('=', t.identifier(dispatchVar), t.numericLiteral(target)),
    );
  }
}
