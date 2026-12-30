// 三元表达式还原:把语句位置的三元还原成 if...else。
// 将语句位三元表达式及赋值右侧三元表达式还原为 if/else 语句。
//   test ? a : b            ->  if (test) { a; } else { b; }
//   x = test ? a : b        ->  if (test) { x = a; } else { x = b; }
// 仅处理独立语句位置,不动作为值嵌入的三元。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** @type {import('../../../types').Transform} */
export default {
  name: 'restore-ternary',
  description: '语句位置的三元表达式(含赋值右侧)还原为 if...else',
  idempotent: true,

  run(ast) {
    let changed = 0;
    traverse(ast, {
      ExpressionStatement(path) {
        const expr = path.node.expression;

        // 形式一:直接三元语句。
        if (t.isConditionalExpression(expr)) {
          const { test, consequent, alternate } = expr;
          path.replaceWith(
            t.ifStatement(
              test,
              t.blockStatement([t.expressionStatement(consequent)]),
              t.blockStatement([t.expressionStatement(alternate)]),
            ),
          );
          changed++;
          return;
        }

        // 形式二:赋值右侧为三元。
        if (t.isAssignmentExpression(expr) && t.isConditionalExpression(expr.right)) {
          const { operator, left } = expr;
          const { test, consequent, alternate } = expr.right;
          path.replaceWith(
            t.ifStatement(
              test,
              t.blockStatement([t.expressionStatement(t.assignmentExpression(operator, left, consequent))]),
              t.blockStatement([t.expressionStatement(t.assignmentExpression(operator, left, alternate))]),
            ),
          );
          changed++;
        }
      },
    });
    return { changed, note: `${changed} 处三元语句` };
  },
};
