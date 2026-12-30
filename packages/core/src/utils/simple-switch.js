// simple-switch 家族的 DispatcherShape 实现(基础 switch 平坦化,最常见的一种)。
//
// 形态(常见基础字符串/数字 switch 平坦化模式):
//   var s = "1";                       // 状态 = 字面量(字符串或数字),直接就是 case 标签
//   for (; s !== "2";) {               // 循环到状态命中终止字面量
//     switch (s) {                     // 直接 switch 状态本身,无位切片、无解码
//       case "1": <块>; s = "3"; break;   // 转移 = s = 字面量
//       case "3": <块>; return …;         // return 或 s = 终止值 → 终止
//     }
//   }
//
// 与 packed-switch 的区别:**选择子解码是恒等**(状态本身即 case 标签),
// switch 判别式就是状态变量,for-init 常为空(状态在循环前声明),终止是 `s !== 字面量`。
//
// ── 字符串状态怎么处理 ──────────────────────────────────────────────────
// 状态可能是字符串("1"/"3"…)。reloop/emit 假设整数状态,所以 **shape 内部把所有状态值
// (字符串或数字)映射成整数**,leafAt 返回的块里 `s = <原值>` 也一并改写成 `s = <整数>`。
// downstream(buildCFG 可达性 BFS、reloop、emitFlatMachine)全程只见整数,一行不用改。
// 终止值不给整数(它没有对应块),终止块把 `s = 终止值` 直接丢掉 → 空后继,
// 交给 emitFlatMachine 的 `break 标签` / reloop 的结构化收尾。

import * as t from '@babel/types';
import { literalValue } from './ast.js';

/** 字面量的规范键(区分 "1" 与 1)。 */
function litKey(node) {
  if (t.isStringLiteral(node)) return `s:${node.value}`;
  if (t.isNumericLiteral(node)) return `n:${node.value}`;
  if (t.isUnaryExpression(node) && node.operator === '-' && t.isNumericLiteral(node.argument)) return `n:${-node.argument.value}`;
  if (t.isBooleanLiteral(node)) return `b:${node.value}`;
  return null;
}

/** 从 case 的 test / 转移 RHS 里,把「状态字面量」收集进 map(值 → 整数 id)。 */
function internState(map, node) {
  const key = litKey(node);
  if (key === null) return null;
  if (!map.byKey.has(key)) {
    const id = map.next++;
    map.byKey.set(key, id);
  }
  return map.byKey.get(key);
}

/**
 * 判定一个 for 循环是不是 simple-switch 派发器,是则返回描述符。
 * @param {any} forNode
 * @param {any} scope  用于找状态变量的声明(常在循环之前)
 */
export function matchSimpleSwitch(forNode, scope) {
  if (!t.isForStatement(forNode) && !t.isWhileStatement(forNode)) return null;
  const isFor = t.isForStatement(forNode);
  if (isFor && forNode.update) return null;
  if (isFor && forNode.init) return null; // 本变体 init 为空(状态在循环前声明);有 init 的交给 packed-switch

  // 终止条件:s !== <字面量>
  const test = forNode.test;
  if (!t.isBinaryExpression(test) || test.operator !== '!==') return null;
  let stateVar = null;
  let termNode = null;
  if (t.isIdentifier(test.left) && litKey(test.right)) { stateVar = test.left.name; termNode = test.right; }
  else if (t.isIdentifier(test.right) && litKey(test.left)) { stateVar = test.right.name; termNode = test.left; }
  if (!stateVar) return null;
  const termKey = litKey(termNode);

  // body = 单个 switch(stateVar)(允许前面有不改状态变量的语句?先严格:body 恰是一个 switch)
  if (!t.isBlockStatement(forNode.body)) return null;
  const stmts = forNode.body.body;
  if (stmts.length !== 1 || !t.isSwitchStatement(stmts[0])) return null;
  const switchNode = stmts[0];
  if (!t.isIdentifier(switchNode.discriminant, { name: stateVar })) return null;

  // case 标签必须都是字面量(且不能有 default —— 有 default 说明不是纯状态派发)
  for (const c of switchNode.cases) {
    if (c.test === null) return null;
    if (litKey(c.test) === null) return null;
  }

  // 状态变量的声明与初值(常在循环之前的 `var s = INIT`)
  const binding = scope?.getBinding?.(stateVar);
  const declr = binding?.path?.isVariableDeclarator?.() ? binding.path.node : null;
  if (!declr || !declr.init || litKey(declr.init) === null) return null; // 初值必须是字面量
  const initDeclNode = binding.path.parentPath?.isVariableDeclaration?.() ? binding.path.parent : null;

  // 建「状态值 → 整数」映射:init、所有 case 标签、所有转移目标都收进来;终止值不收(它没块)。
  const map = { byKey: new Map(), next: 0 };
  const initId = internState(map, declr.init);
  for (const c of switchNode.cases) internState(map, c.test);

  return {
    stateVar,
    switchNode,
    termKey,
    map,
    initId,
    entryStates: [initId],
    // reloop/emit:状态已整数化,循环条件用 `true`,终止靠空后继块(与 opcode 家族一致)。
    initNode: t.numericLiteral(initId),
    initDecl: initDeclNode
      ? t.variableDeclaration(initDeclNode.kind, [t.variableDeclarator(t.identifier(stateVar), t.numericLiteral(initId))])
      : null,
    test: t.booleanLiteral(true),
  };
}

/** 收集一个 case 的语句(含 fall-through 到 break)。 */
function caseBody(sw, idx) {
  const out = [];
  for (let j = idx; j < sw.cases.length; j++) {
    for (const s of sw.cases[j].consequent) {
      if (t.isBreakStatement(s)) return out;
      out.push(s);
    }
  }
  return out;
}

/** 把块里对 stateVar 的转移 RHS 从「原状态字面量」改写成整数;终止值 → 标记丢弃。 */
function rewriteTransition(stmts, stateVar, map, termKey) {
  const out = [];
  for (const s of stmts) {
    // 顶层 `s = <字面量>` 或 `s = c ? A : B`
    if (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression) &&
        s.expression.operator === '=' && t.isIdentifier(s.expression.left, { name: stateVar })) {
      const rhs = s.expression.right;
      const rewritten = remapRhs(rhs, map, termKey);
      if (rewritten === 'DROP') continue; // s = 终止值 → 丢弃,该块成终止
      if (rewritten === null) return null; // 转移非静态 → 放弃
      out.push(t.expressionStatement(t.assignmentExpression('=', t.identifier(stateVar), rewritten)));
      continue;
    }
    out.push(t.cloneNode(s, true));
  }
  return out;
}

/** RHS(字面量 / 三元字面量)→ 整数节点;全是终止值返回 'DROP';非静态返回 null。 */
function remapRhs(node, map, termKey) {
  const key = litKey(node);
  if (key !== null) {
    if (key === termKey) return 'DROP';
    const id = map.byKey.get(key);
    return id === undefined ? null : t.numericLiteral(id);
  }
  if (t.isConditionalExpression(node)) {
    const a = remapRhs(node.consequent, map, termKey);
    const b = remapRhs(node.alternate, map, termKey);
    // 条件转移:两支都必须是普通状态。任一支是终止值(条件终止)超出当前模型,保守放弃 ——
    // flat 机器无法用一个整数同时表达「跳到 X」和「退出循环」,宁可不还原该派发器。
    if (a === null || b === null || a === 'DROP' || b === 'DROP') return null;
    return t.conditionalExpression(t.cloneNode(node.test, true), a, b);
  }
  return null;
}

/** 归一化后取后继:`s = <int>` 或 `s = c ? A : B`;-1(终止哨兵)与越界一并滤掉。 */
function successorsOf(stmts, stateVar) {
  for (let k = stmts.length - 1; k >= 0; k--) {
    const s = stmts[k];
    if (!t.isExpressionStatement(s)) continue;
    const e = s.expression;
    if (!t.isAssignmentExpression(e) || e.operator !== '=' || !t.isIdentifier(e.left, { name: stateVar })) continue;
    if (t.isNumericLiteral(e.right)) return e.right.value >= 0 ? [e.right.value] : [];
    if (t.isConditionalExpression(e.right)) {
      const out = [];
      for (const b of [e.right.consequent, e.right.alternate]) {
        if (!t.isNumericLiteral(b)) return null;
        if (b.value >= 0) out.push(b.value);
      }
      return [...new Set(out)];
    }
    return null;
  }
  return []; // 无转移 → 终止(return 块 / s=终止值 被丢弃后)
}

/**
 * simple-switch 家族的 DispatcherShape。状态已在 match 里整数化,downstream 全是整数。
 * @type {import('./dispatch-shape.js').DispatcherShape}
 */
export const simpleSwitchShape = {
  name: 'simple-switch',
  nodeTypes: ['ForStatement', 'WhileStatement'],
  match: (node, scope) => matchSimpleSwitch(node, scope),
  recoverEntries: (desc) => desc.entryStates, // 入口是 init 字面量,match 时已定,总有
  guard: () => null,
  leafAt(_ctx, desc, state) {
    // state 是整数 id;反查原字面量,导航 switch。
    let origKey = null;
    for (const [k, id] of desc.map.byKey) if (id === state) { origKey = k; break; }
    if (origKey === null) return null;
    const idx = desc.switchNode.cases.findIndex((c) => litKey(c.test) === origKey);
    if (idx < 0) return null;
    const raw = caseBody(desc.switchNode, idx);
    return rewriteTransition(raw, desc.stateVar, desc.map, desc.termKey);
  },
  successors(desc, stmts) {
    return successorsOf(stmts, desc.stateVar);
  },
};
