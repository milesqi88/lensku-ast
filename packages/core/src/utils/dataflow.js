// 直线数据流的共用判据 —— fold-string-concat 与 drop-dead-store 都要回答同一个问题:
// 「我把某个中间值改掉/删掉,原程序在那一刻的可观测值会不会因此变了?」
//
// 这些判据一律取保守侧:证不出安全就返回「不安全」,让调用方放弃改写。

import * as t from '@babel/types';

/** 语句(含嵌套)里是否出现名为 name 的标识符 —— 读或写都算,宁可多判一次。 */
export function mentions(node, name) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((x) => mentions(x, name));
  if (node.type === 'Identifier' && node.name === name) return true;
  // 非计算成员的属性名 obj.name 不算引用该变量
  if (t.isMemberExpression(node) && !node.computed) return mentions(node.object, name);
  for (const k in node) {
    if (k === 'type' || k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'extra' ||
        k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
    const v = node[k];
    if (v && typeof v === 'object' && mentions(v, name)) return true;
  }
  return false;
}

/**
 * 语句是否**可证明不抛异常** —— 只认「标识符 = 字面量/已声明标识符」这类赋值与声明。
 * 抛异常要紧,是因为异常会在「中途」把控制权交出去,让别处观测到未完成的中间状态。
 */
/** 表达式是否可证明不抛异常(字面量、已声明标识符、字面量上的一元运算)。 */
export function exprCannotThrow(e, scope) {
  const okExpr = (e) => {
    if (t.isStringLiteral(e) || t.isNumericLiteral(e) || t.isBooleanLiteral(e) || t.isNullLiteral(e)) return true;
    // 未声明的标识符会抛 ReferenceError,故必须有绑定
    if (t.isIdentifier(e)) return e.name === 'undefined' || Boolean(scope.getBinding(e.name));
    // 一元运算会触发 valueOf/toString,可能抛异常 —— 只在字面量上放行
    if (t.isUnaryExpression(e) && (e.operator === '-' || e.operator === '!' || e.operator === 'void')) {
      return t.isNumericLiteral(e.argument) || t.isStringLiteral(e.argument) ||
             t.isBooleanLiteral(e.argument) || t.isNullLiteral(e.argument);
    }
    return false;
  };
  return okExpr(e);
}

export function cannotThrow(stmt, scope) {
  const okExpr = (e) => exprCannotThrow(e, scope);
  if (t.isEmptyStatement(stmt)) return true;
  if (t.isExpressionStatement(stmt) && t.isAssignmentExpression(stmt.expression, { operator: '=' }) &&
      t.isIdentifier(stmt.expression.left) && scope.getBinding(stmt.expression.left.name)) {
    return okExpr(stmt.expression.right);
  }
  if (t.isVariableDeclaration(stmt)) {
    return stmt.declarations.every((d) => t.isIdentifier(d.id) && (!d.init || okExpr(d.init)));
  }
  return false;
}

/**
 * 中途抛异常时,name 的**中间值是否不可能被观测到** —— 是则可放心改写。
 * 判据(全部满足):最内层 try 有 catch 且不重新抛出、catch/finally 里不提 name、
 * 且 try 之后首次提到 name 的语句是对它的绝对覆写(或此后再无提及)。
 * 典型场景是「try 里拼串,catch 吞掉,try 后立刻 `xo = pn;` 覆写」。
 */
export function partialUnobservable(seqPath, name) {
  const fn = seqPath.getFunctionParent();
  let p = seqPath;
  let T = null;
  while (p) {
    if (t.isTryStatement(p.node)) { T = p; break; }
    if (!p.parentPath || p.node === fn?.node) break;
    p = p.parentPath;
  }
  if (!T) return true; // 不在 try 内,无此风险
  const node = T.node;
  if (!node.handler) return false;                         // 只有 finally,异常继续外传
  if (mentions(node.handler, name)) return false;          // catch 里读到中间值
  if (node.finalizer && mentions(node.finalizer, name)) return false;
  // catch 里的跳转会跳过 try 之后的覆写,中间值可能因此仍可见 —— 但要分清两种:
  //   throw/break/continue:活动记录还在,函数里后面的代码仍可能读到它 → 危险;
  //   return:本次调用就此结束,函数局部 var 的中间值随之消失 → 无害,
  //           唯一例外是外层 finally 会在返回前执行,若它读这个变量则仍可观测。
  let hardEscape = false;
  let hasReturn = false;
  T.get('handler').traverse({
    ThrowStatement() { hardEscape = true; },
    BreakStatement() { hardEscape = true; },
    ContinueStatement() { hardEscape = true; },
    ReturnStatement() { hasReturn = true; },
  });
  if (hardEscape) return false;
  if (hasReturn) {
    if (!isLocalVar(seqPath, name)) return false;      // 非本函数局部:调用结束后外层仍可能读
    for (let q = T; q; q = q.parentPath) {             // 外层 finally 在 return 前执行
      if (q.node === fn?.node) break;
      if (t.isTryStatement(q.node) && q.node.finalizer && mentions(q.node.finalizer, name)) return false;
      if (!q.parentPath) break;
    }
  }

  const parentBody = T.parentPath.node.body;
  if (!Array.isArray(parentBody)) return false;
  const idx = parentBody.indexOf(node);
  for (let i = idx + 1; i < parentBody.length; i++) {
    const s = parentBody[i];
    if (!mentions(s, name)) continue;
    // 绝对覆写(右值不含自身)→ 中间值就此作废,不可观测
    if (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression, { operator: '=' }) &&
        t.isIdentifier(s.expression.left, { name }) && !mentions(s.expression.right, name)) return true;
    return false; // 先被读到
  }
  return true; // try 之后再无提及(引用都在本函数内,由 noClosureRefs 保证)
}

/**
 * name 是否可安全做直线分析:有绑定,且没有任何嵌套函数引用/写入它。
 * 闭包一旦持有它,任何调用都可能在中途观测或改写,直线推理即失效。
 */
export function noClosureRefs(seqPath, name) {
  const binding = seqPath.scope.getBinding(name);
  if (!binding) return false;
  const fn = seqPath.getFunctionParent();
  for (const ref of binding.referencePaths) {
    if (ref.getFunctionParent() !== fn) return false;
  }
  for (const cv of binding.constantViolations) {
    if (cv.getFunctionParent() !== fn) return false;
  }
  return true;
}

/** 语句是否可能把控制权跳出当前序列(跳出后别处可能观测到中间值)。 */
export function escapesSequence(stmt) {
  if (t.isReturnStatement(stmt) || t.isThrowStatement(stmt) ||
      t.isBreakStatement(stmt) || t.isContinueStatement(stmt)) return true;
  let found = false;
  const walk = (n) => {
    if (found || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    const ty = n.type;
    // 嵌套函数体里的 return 不算跳出本序列
    if (ty === 'FunctionExpression' || ty === 'ArrowFunctionExpression' || ty === 'FunctionDeclaration' ||
        ty === 'ObjectMethod' || ty === 'ClassMethod') return;
    if (ty === 'ReturnStatement' || ty === 'ThrowStatement' || ty === 'BreakStatement' || ty === 'ContinueStatement') { found = true; return; }
    for (const k in n) {
      if (k === 'type' || k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'extra' ||
          k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
      const v = n[k];
      if (v && typeof v === 'object') walk(v);
    }
  };
  walk(stmt);
  return found;
}

/**
 * 所在函数是否含**让静态引用分析失效**的特性:`with`、`eval`、`arguments`。
 * 这些能在语法上看不见的地方读写变量(mentions/binding 都测不到),遇到就整段放弃。
 */
const opaqueCache = new WeakMap(); // 按函数节点缓存 —— 否则每个语句块都重扫整个函数,大文件上是平方级
const argsCache = new WeakMap();

/**
 * 所在函数是否含**让静态引用分析整体失效**的特性:`with` 或直接 `eval(...)` 调用。
 * 这两者能在语法上看不见的地方读写任意局部变量,遇到就整段放弃。
 * 注意 `arguments` 不在此列 —— 它只别名**函数参数**,不影响局部 var,单独按名字判(见 nameIsOpaque)。
 */
export function scopeIsOpaque(seqPath) {
  const fn = seqPath.getFunctionParent() ?? seqPath.scope.getProgramParent().path;
  if (!fn) return true;
  if (opaqueCache.has(fn.node)) return opaqueCache.get(fn.node);
  if (t.isWithStatement(fn.node)) { opaqueCache.set(fn.node, true); return true; }
  let opaque = false;
  fn.traverse({
    WithStatement() { opaque = true; },
    CallExpression(p) { if (t.isIdentifier(p.node.callee, { name: 'eval' })) opaque = true; },
  });
  opaqueCache.set(fn.node, opaque);
  return opaque;
}

/**
 * 这个**名字**是否不可静态推理:它是某个用到 `arguments` 的函数的参数 ——
 * 非严格模式下 `arguments[i]` 与形参互为别名,改一个另一个跟着变。
 */
export function nameIsOpaque(seqPath, name) {
  const binding = seqPath.scope.getBinding(name);
  if (!binding || binding.kind !== 'param') return false;
  const fn = binding.scope.path.isFunction() ? binding.scope.path : binding.scope.path.getFunctionParent();
  if (!fn) return true;
  if (!argsCache.has(fn.node)) {
    let uses = false;
    fn.traverse({ Identifier(p) { if (p.node.name === 'arguments') uses = true; } });
    argsCache.set(fn.node, uses);
  }
  return argsCache.get(fn.node);
}

/**
 * name 是否为**本函数内声明的 var**(含参数)。两层用处:
 *  - const/let/class 绑定上的赋值会抛 TypeError/TDZ,删掉它等于抹掉一个错误;
 *  - 绑定若在外层/全局,函数被**重入**时另一次执行能读到它,直线推理失效。
 */
export function isLocalVar(seqPath, name) {
  const binding = seqPath.scope.getBinding(name);
  if (!binding) return false;
  if (!['var', 'param', 'hoisted', 'local'].includes(binding.kind)) return false;
  const fn = seqPath.getFunctionParent();
  const bindFn = binding.scope.path.isFunction() ? binding.scope.path : binding.scope.path.getFunctionParent();
  return Boolean(fn) && bindFn?.node === fn.node;
}
