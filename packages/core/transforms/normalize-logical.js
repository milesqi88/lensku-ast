// 逻辑短路语句还原:把语句位置的 `a && b()` / `a || b()` 还原成 if 结构。
// 将语句位的短路逻辑表达式(a && b / a || b)展开为等价的 if 语句。
//   a && b   ->  if (a) { b; }
//   a || b   ->  if (!a) { b; }
// 仅处理"作为独立语句"的逻辑表达式(ExpressionStatement),不动作为值使用的短路表达式。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** @type {import('../../../types').Transform} */
export default {
  name: 'normalize-logical',
  description: '语句位置的 a&&b / a||b 还原为 if 结构',
  idempotent: true,

  run(ast) {
    let changed = 0;
    traverse(ast, {
      ExpressionStatement(path) {
        const expr = path.node.expression;
        if (!t.isLogicalExpression(expr)) return;
        const { operator, left, right } = expr;
        if (operator === '&&') {
          path.replaceWith(t.ifStatement(left, t.blockStatement([t.expressionStatement(right)])));
          changed++;
        } else if (operator === '||') {
          path.replaceWith(
            t.ifStatement(t.unaryExpression('!', left), t.blockStatement([t.expressionStatement(right)])),
          );
          changed++;
        }
      },
    });
    return { changed, note: `${changed} 处逻辑短路语句` };
  },
};
