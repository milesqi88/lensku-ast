// 逗号折叠还原:把逗号表达式语句与多声明符 var 拆成独立语句/声明。
// 将逗号表达式语句与多声明符变量声明拆分为独立语句。
//   a, b, c;                 ->  a; b; c;
//   var a = 1, b = 2;        ->  var a = 1; var b = 2;
// options.splitDeclarations=false 可只做前者。for 语句内的声明不拆(会改变语义)。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** @type {import('../../../types').Transform} */
export default {
  name: 'restore-sequence',
  description: '逗号表达式语句与多声明符 var 拆分为独立语句',
  idempotent: true,

  run(ast, _ctx, options) {
    const splitDeclarations = options.splitDeclarations !== false;
    let changed = 0;
    traverse(ast, {
      ExpressionStatement(path) {
        const expr = path.node.expression;
        if (!t.isSequenceExpression(expr)) return;
        path.replaceWithMultiple(expr.expressions.map((e) => t.expressionStatement(e)));
        changed++;
      },
      VariableDeclaration(path) {
        if (!splitDeclarations) return;
        const { kind, declarations } = path.node;
        if (declarations.length < 2) return;
        if (path.parentPath && t.isForStatement(path.parentPath.node)) return; // for(;;) 内不拆
        path.replaceWithMultiple(declarations.map((d) => t.variableDeclaration(kind, [d])));
        changed++;
      },
    });
    return { changed, note: `${changed} 处逗号折叠` };
  },
};
