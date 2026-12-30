// 结构化控制流清理:把 relooper 产物收拾到接近人手写的紧凑度。
// 专为 recover-control-flow(reloop)的产物设计,但对任何结构化代码都安全(每个子变换保持语义)。
//
// 六个子变换(fixpoint 迭代,互相生成工作):
//   1. DCE:  终止语句(return/throw/break/continue)之后的死代码删除。
//   2. 空臂 if 化简:if(c){}else{S}→if(!c){S};if(c){S}else{}→if(c){S};if(c){}else{}→c;(留副作用)。
//   3. while(true){ if(x)break; REST } → while(!x){ REST }(循环条件外提)。
//   4. 循环体末尾冗余 continue 删除。
//   5. 标签省略:break/continue L 若 L 恰是最近的可跳目标 → 去掉标签。
//   6. 无用标签消除:无人引用的 `L: stmt` → 展开为 stmt。
//
// 正确性由 test/reloop-fuzz*.test.js 保命 —— 那些 fuzzer 跑 reloop **+ simplify** 后仍逐例可执行等价。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

const isTerminator = (n) =>
  t.isReturnStatement(n) || t.isThrowStatement(n) || t.isBreakStatement(n) || t.isContinueStatement(n);

const isEmptyBody = (n) => t.isEmptyStatement(n) || (t.isBlockStatement(n) && n.body.length === 0);

/**
 * 节点(任意深度,但不进入嵌套函数作用域)是否含声明(var/function/let/const/class)。
 * 死代码里嵌套的 `var`/函数声明会提升到当前函数作用域,删掉会改变绑定 —— 故 DCE 遇之不动。
 * 嵌套函数体内的声明属该函数作用域、不外提,所以不下钻。
 */
function containsDecl(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsDecl);
  const ty = node.type;
  if (ty === 'VariableDeclaration' || ty === 'FunctionDeclaration' || ty === 'ClassDeclaration') return true;
  // 函数表达式/箭头/方法:其内声明不外提,不下钻。
  if (ty === 'FunctionExpression' || ty === 'ArrowFunctionExpression' || ty === 'ObjectMethod' ||
      ty === 'ClassMethod' || ty === 'ClassPrivateMethod') return false;
  for (const k in node) {
    if (k === 'type' || k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'extra' ||
        k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
    const v = node[k];
    if (v && typeof v === 'object' && containsDecl(v)) return true;
  }
  return false;
}

/** 逻辑取反,尽量得到干净形式(等价运算符可安全翻转;关系运算符因 NaN 不翻转,用 ! 包裹)。 */
function negate(node) {
  if (t.isUnaryExpression(node) && node.operator === '!') return node.argument; // !!x → x
  if (t.isBinaryExpression(node)) {
    // 仅等值运算符可安全翻转(对 NaN 也成立);关系运算符 !(a<b) !== a>=b(NaN),不翻。
    const flip = { '===': '!==', '!==': '===', '==': '!=', '!=': '==' };
    if (flip[node.operator]) return t.binaryExpression(flip[node.operator], node.left, node.right);
  }
  return t.unaryExpression('!', node);
}

/** break/continue 语句的单语句体(用于识别 `if(x) break` 这种)。 */
function soleStatement(node) {
  if (t.isBlockStatement(node)) return node.body.length === 1 ? node.body[0] : null;
  return node;
}

/** 该 break/continue 是否目标为给定 loop path(plain 或 label 匹配 loop 的外层 LabeledStatement)。 */
function targetsLoop(stmtNode, loopPath) {
  const label = stmtNode.label;
  if (!label) return true; // plain:目标为最近的可跳结构;调用点已保证 loopPath 是最近的
  const parent = loopPath.parentPath;
  return parent && parent.isLabeledStatement() && parent.node.label.name === label.name;
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'simplify-control-flow',
  description: 'relooper 产物清理:DCE + 空臂 if 化简 + while 条件外提 + 冗余 continue + 无用标签消除',
  idempotent: true,

  run(ast) {
    let changed = 0;

    // 1. DCE:块内终止语句之后的死代码删除(遇声明则保守停手,保留 hoist 语义)。
    traverse(ast, {
      'BlockStatement|Program'(path) {
        const body = path.node.body;
        for (let i = 0; i < body.length; i++) {
          if (isTerminator(body[i]) && i < body.length - 1) {
            const tail = body.slice(i + 1);
            if (tail.some((s) => containsDecl(s))) break; // 有声明 → 不动(hoist)
            body.length = i + 1;
            changed++;
            break;
          }
        }
      },
      SwitchCase(path) {
        const cons = path.node.consequent;
        for (let i = 0; i < cons.length; i++) {
          if (isTerminator(cons[i]) && i < cons.length - 1) {
            const tail = cons.slice(i + 1);
            if (tail.some((s) => containsDecl(s))) break;
            cons.length = i + 1;
            changed++;
            break;
          }
        }
      },
    });

    // 2. 空臂 if 化简。
    traverse(ast, {
      IfStatement(path) {
        const { test, consequent, alternate } = path.node;
        const consEmpty = isEmptyBody(consequent);
        const altEmpty = !alternate || isEmptyBody(alternate);
        if (consEmpty && altEmpty) {
          path.replaceWith(t.expressionStatement(test)); // 两臂皆空 → 仅保留 test 副作用
          changed++;
        } else if (consEmpty && alternate) {
          path.node.test = negate(test); // if(t){}else{S} → if(!t){S}
          path.node.consequent = alternate;
          path.node.alternate = null;
          changed++;
        } else if (altEmpty && alternate) {
          path.node.alternate = null; // if(t){S}else{} → if(t){S}
          changed++;
        }
      },
    });

    // 3. while(true){ if(x) break<this>; REST } → while(!x){ REST }。
    traverse(ast, {
      WhileStatement(path) {
        const node = path.node;
        if (!t.isBooleanLiteral(node.test, { value: true })) return;
        if (!t.isBlockStatement(node.body) || node.body.body.length === 0) return;
        const first = node.body.body[0];
        if (!t.isIfStatement(first) || first.alternate) return;
        const inner = soleStatement(first.consequent);
        if (!t.isBreakStatement(inner)) return;
        if (!targetsLoop(inner, path)) return;
        // 保守:循环体有块级声明(function/let/const/class)时不外提 —— 条件移到 while 头部会在
        // 外层作用域解析,若条件引用了体内块级绑定(遮蔽外层同名)会改变语义。
        const hasBlockScoped = node.body.body.some(
          (s) => t.isFunctionDeclaration(s) || t.isClassDeclaration(s) ||
            (t.isVariableDeclaration(s) && s.kind !== 'var'),
        );
        if (hasBlockScoped) return;
        node.test = negate(first.test); // 循环继续条件 = break 条件取反
        node.body.body.shift(); // 去掉首个 if(x)break
        changed++;
      },
    });

    // 4. 循环体末尾冗余 continue 删除(continue<this> 落在循环体最后 = 无操作)。
    traverse(ast, {
      'WhileStatement|ForStatement|DoWhileStatement'(path) {
        const body = path.node.body;
        if (!t.isBlockStatement(body) || body.body.length === 0) return;
        const last = body.body[body.body.length - 1];
        if (t.isContinueStatement(last) && targetsLoop(last, path)) {
          body.body.pop();
          changed++;
        }
      },
    });

    // 5. 标签省略:break/continue L 若 L 恰是最近的可跳目标 → 去标签。
    traverse(ast, {
      'BreakStatement|ContinueStatement'(path) {
        const label = path.node.label;
        if (!label) return;
        const isCont = path.isContinueStatement();
        const targetLabeled = path.findParent(
          (p) => p.isLabeledStatement() && p.node.label.name === label.name,
        );
        if (!targetLabeled) return;
        const nearest = path.findParent((p) =>
          isCont ? p.isLoop() : p.isLoop() || p.isSwitchStatement(),
        );
        // 最近的循环/可跳结构恰好被 targetLabeled 包裹 → plain break/continue 等价。
        if (nearest && nearest.parentPath === targetLabeled) {
          path.node.label = null;
          changed++;
        }
      },
    });

    // 6. 无用标签消除:标签体内无 break/continue 引用它 → 展开。
    traverse(ast, {
      LabeledStatement(path) {
        const name = path.node.label.name;
        let used = false;
        const bodyPath = path.get('body');
        // 注意:path.traverse 只访问后代,不含 body 根节点本身 —— 自引用 `L: break L;` 会漏判。
        if (
          (bodyPath.isBreakStatement() || bodyPath.isContinueStatement()) &&
          bodyPath.node.label && bodyPath.node.label.name === name
        ) {
          used = true;
        }
        bodyPath.traverse({
          'BreakStatement|ContinueStatement'(p) {
            if (p.node.label && p.node.label.name === name) used = true;
          },
        });
        if (!used) {
          path.replaceWith(path.node.body);
          changed++;
        }
      },
    });

    return { changed, note: `${changed} 处控制流化简` };
  },
};
