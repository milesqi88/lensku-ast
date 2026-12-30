// 死存储消除:删掉「写进去就再没人读、随后即被整体覆写」的字面量赋值。
//
// 两个来源:
//   1) decode-charcode-loop 解完循环后,原来的编码源串 `En = "ˉˈ…";` 就成了死代码
//      —— 循环没了,没人再读它,但它还占着几十 KB 的转义噪音;
//   2) 混淆器本身撒的垃圾赋值 `co = 9; u = 101;` —— 赋完立刻被别的值覆盖,从未被读。
//
// 判据(全部满足才删,证不出就留):
//   - 形如 `X = <字面量>;` 的独立语句(右值是纯字面量,删掉不会少做任何副作用);
//   - 同一语句序列里往后扫,**首个提到 X 的语句是对 X 的绝对覆写**(右值不含 X)
//     —— 即这中间任何路径都读不到它;
//   - X 没有被任何嵌套函数引用(否则中途的调用可能读到它);
//   - 中间的语句不得跳出序列(return/break/continue/throw 会把控制权交到别处,
//     那里可能读到这个值),且要么可证明不抛异常、要么该值可证不可观测。
//
// 注意只删「赋值语句」,不动 `var` 声明 —— 声明关系到提升与绑定,不在本 transform 的职责内。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { mentions, cannotThrow, exprCannotThrow, partialUnobservable, noClosureRefs, escapesSequence, scopeIsOpaque, nameIsOpaque, isLocalVar } from '../src/utils/dataflow.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** 纯字面量右值 —— 删掉它不会少做任何事。 */
function isPureLiteral(node) {
  return t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node) || t.isNullLiteral(node);
}

/** 语句是否 `X = <expr>` 的绝对覆写(右值不含 X 自身)。 */
function isAbsoluteOverwrite(stmt, name) {
  return (
    t.isExpressionStatement(stmt) &&
    t.isAssignmentExpression(stmt.expression, { operator: '=' }) &&
    t.isIdentifier(stmt.expression.left, { name }) &&
    !mentions(stmt.expression.right, name)
  );
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'drop-dead-store',
  description: '删除随后即被整体覆写、期间从未被读的字面量赋值(含解码后残留的编码源串)',
  idempotent: true,

  run(ast, ctx) {
    let dropped = 0;
    let droppedChars = 0;

    const processSeq = (body, seqPath) => {
      if (!Array.isArray(body) || body.length < 2) return;
      if (scopeIsOpaque(seqPath)) return; // with/eval/arguments:赋值可能触发 setter、读取看不见,整段放弃
      const remove = new Set();
      const okCache = new Map();
      const canAnalyze = (n) => {
        if (!okCache.has(n)) okCache.set(n, noClosureRefs(seqPath, n) && !nameIsOpaque(seqPath, n));
        return okCache.get(n);
      };
      const unobsCache = new Map();
      const unobs = (n) => {
        if (!unobsCache.has(n)) unobsCache.set(n, partialUnobservable(seqPath, n));
        return unobsCache.get(n);
      };

      for (let i = 0; i < body.length; i++) {
        const s = body[i];
        if (!t.isExpressionStatement(s) || !t.isAssignmentExpression(s.expression, { operator: '=' })) continue;
        if (!t.isIdentifier(s.expression.left) || !isPureLiteral(s.expression.right)) continue;
        const name = s.expression.left.name;
        if (!canAnalyze(name)) continue;
        // 必须是本函数内的 var:const/let 上的赋值会抛(删掉等于抹掉错误);
        // 外层/全局变量在函数**重入**时会被另一次执行读到,直线推理不成立。
        if (!isLocalVar(seqPath, name)) continue;

        // 往后找首个提到 X 的语句
        for (let j = i + 1; j < body.length; j++) {
          const k = body[j];
          if (remove.has(j)) continue; // 已判定要删的,不参与
          if (!mentions(k, name)) {
            // 中间语句:不得跳出序列;若可能抛异常,则该值须可证不可观测
            if (escapesSequence(k)) break;
            if (!cannotThrow(k, seqPath.scope) && !unobs(name)) break;
            continue;
          }
          // 覆写自身的右值若可能抛异常,覆写就未必发生 —— 那条路径上旧值仍是活的
          if (isAbsoluteOverwrite(k, name) &&
              (exprCannotThrow(k.expression.right, seqPath.scope) || unobs(name))) {
            remove.add(i);
            dropped++;
            if (t.isStringLiteral(s.expression.right)) droppedChars += s.expression.right.value.length;
          }
          break; // 无论是否覆写,首个提到即定音
        }
      }

      if (remove.size) {
        const kept = body.filter((_, i) => !remove.has(i));
        body.length = 0;
        body.push(...kept);
      }
    };

    traverse(ast, {
      Block(path) { processSeq(path.node.body, path); },
      SwitchCase(path) { processSeq(path.node.consequent, path); },
    });

    ctx.log(`drop-dead-store: 删除 ${dropped} 条死赋值(含 ${droppedChars} 字符的死字符串)`);
    return { changed: dropped, note: `${dropped} 条死存储删除` };
  },
};
