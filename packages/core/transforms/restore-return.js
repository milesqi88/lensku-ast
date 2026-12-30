// return 语句还原:把 return 里折叠的逗号/三元/二元-三元展开。
// 展开 return 语句中的逗号表达式、三元表达式与二元-三元组合。
//   return a, b, c;              ->  a; b; return c;
//   return test ? a : b;         ->  if (test) { return a; } else { return b; }
//   return x + (test ? a : b);   ->  if (test) { return x + a; } else { return x + b; }

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** @type {import('../../../types').Transform} */
export default {
  name: 'restore-return',
  description: 'return 里的逗号/三元/二元-三元展开为语句与 if',
  idempotent: true,

  run(ast) {
    let changed = 0;
    traverse(ast, {
      ReturnStatement(path) {
        const arg = path.node.argument;
        if (!arg) return;

        // return a, b, c;  ->  a; b; return c;
        if (t.isSequenceExpression(arg)) {
          const exprs = [...arg.expressions];
          const last = exprs.pop();
          const stmts = exprs.map((e) => t.expressionStatement(e));
          stmts.push(t.returnStatement(last));
          path.replaceWithMultiple(stmts);
          changed++;
          return;
        }

        // return test ? a : b;
        if (t.isConditionalExpression(arg)) {
          const { test, consequent, alternate } = arg;
          path.replaceWith(
            t.ifStatement(
              test,
              t.blockStatement([t.returnStatement(consequent)]),
              t.blockStatement([t.returnStatement(alternate)]),
            ),
          );
          changed++;
          return;
        }

        // return left <op> (test ? a : b);
        if (t.isBinaryExpression(arg) && t.isConditionalExpression(arg.right)) {
          const { left, operator } = arg;
          const { test, consequent, alternate } = arg.right;
          path.replaceWith(
            t.ifStatement(
              test,
              t.blockStatement([t.returnStatement(t.binaryExpression(operator, left, consequent))]),
              t.blockStatement([t.returnStatement(t.binaryExpression(operator, left, alternate))]),
            ),
          );
          changed++;
        }
      },
    });
    return { changed, note: `${changed} 处 return 展开` };
  },
};
