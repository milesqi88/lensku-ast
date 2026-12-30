// 常量折叠:把纯字面量构成的表达式求值成单个字面量。
// 解字符串数组后大量出现 "a" + "b"、0x1 + 0x2,以及常见的 !![]、+[]、![] 等字面量惯用式。
// 安全边界:只折叠"叶子全是字面量/空数组、且只用纯运算符"的子树 —— 不含标识符/成员/调用,
// 因此不会改变任何引用或作用域语义。用 path.evaluate() 做实际求值。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

// 深度上限:混淆代码常有几千层的表达式链,递归判定/求值会爆栈。
// 超过上限就当"此处不可折叠",让 babel 继续下钻;内层较浅的子树会先折叠,
// 配合 fixpoint 逐轮自底向上收敛。
const MAX_DEPTH = 40;

/** 子树是否"纯字面量可折叠"(不含标识符/成员/调用等有副作用或依赖环境的节点)。 */
function isFoldable(node, depth = 0) {
  if (depth > MAX_DEPTH) return false;
  if (t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node) || t.isNullLiteral(node)) {
    return true;
  }
  if (t.isUnaryExpression(node)) return isFoldable(node.argument, depth + 1);
  if (t.isBinaryExpression(node)) return isFoldable(node.left, depth + 1) && isFoldable(node.right, depth + 1);
  if (t.isLogicalExpression(node)) return isFoldable(node.left, depth + 1) && isFoldable(node.right, depth + 1);
  if (t.isArrayExpression(node)) return node.elements.every((el) => el === null || isFoldable(el, depth + 1));
  return false;
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'constant-fold',
  description: 'Evaluate pure literal expressions into single literals (including !![] / +[] idioms)',
  idempotent: true,

  run(ast) {
    let changed = 0;
    traverse(ast, {
      'BinaryExpression|UnaryExpression|LogicalExpression'(path) {
        if (!isFoldable(path.node)) return;
        let evaluated;
        try {
          evaluated = path.evaluate();
        } catch {
          return; // 深树上 evaluate 自身可能爆栈,跳过让内层先折叠
        }
        if (!evaluated.confident) return;
        const value = evaluated.value;
        const ty = typeof value;
        if (ty !== 'string' && ty !== 'number' && ty !== 'boolean') return;
        if (ty === 'number' && !Number.isFinite(value)) return; // 跳过 NaN/Infinity

        const replacement = t.valueToNode(value);
        // 负数:valueToNode(-5) 生成 UnaryExpression('-',5),与原 -5 结构相同。
        // 若不拦截,该节点每轮都"折叠"成自身、changed 永不为 0,fixpoint 跑满上限。
        if (
          t.isUnaryExpression(replacement) &&
          t.isUnaryExpression(path.node) &&
          replacement.operator === path.node.operator &&
          t.isNumericLiteral(replacement.argument) &&
          t.isNumericLiteral(path.node.argument) &&
          replacement.argument.value === path.node.argument.value
        ) {
          return;
        }
        path.replaceWith(replacement);
        changed++;
      },
    });
    return { changed, note: `${changed} 处常量折叠` };
  },
};
