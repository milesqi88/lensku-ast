// 补块:给 if / for / for-in / while 的单语句体补上 BlockStatement,让结构清晰。
// 为 if-else / for-in / for / while 的单语句体补齐 BlockStatement。
// 额外做 for-init 提升:for (var a=1, b=2; …) 里除最后一个声明符外提到循环前。
//   if (x) a;            ->  if (x) { a; }
//   for (…) a;           ->  for (…) { a; }
//   for (var a=1,b=2;…)  ->  var a = 1; for (var b=2; …)

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** 若 node 非块语句,包成块。返回是否发生了变化。 */
function ensureBlock(getter, setter) {
  const node = getter();
  if (node && !t.isBlockStatement(node)) {
    setter(t.blockStatement([node]));
    return true;
  }
  return false;
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'normalize-block',
  description: 'if/for/for-in/while 单语句体补块;for-init 多声明提升',
  idempotent: true,

  run(ast) {
    let changed = 0;
    traverse(ast, {
      IfStatement(path) {
        if (ensureBlock(() => path.node.consequent, (b) => (path.node.consequent = b))) changed++;
        if (path.node.alternate && !t.isIfStatement(path.node.alternate)) {
          // else if 保持链式,不给 else-if 包块。
          if (ensureBlock(() => path.node.alternate, (b) => (path.node.alternate = b))) changed++;
        }
      },
      ForInStatement(path) {
        if (ensureBlock(() => path.node.body, (b) => (path.node.body = b))) changed++;
      },
      WhileStatement(path) {
        if (ensureBlock(() => path.node.body, (b) => (path.node.body = b))) changed++;
      },
      ForStatement(path) {
        const init = path.node.init;
        if (init && t.isVariableDeclaration(init) && init.kind === 'var' && init.declarations.length > 1) {
          const real = init.declarations.pop(); // 留最后一个在 init
          const hoisted = init.declarations.map((d) => t.variableDeclaration('var', [d]));
          path.node.init.declarations = [real];
          path.insertBefore(hoisted);
          changed++;
        }
        if (ensureBlock(() => path.node.body, (b) => (path.node.body = b))) changed++;
      },
    });
    return { changed, note: `${changed} 处补块/提升` };
  },
};
