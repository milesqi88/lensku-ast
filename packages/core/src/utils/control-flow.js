// 控制流平坦化(打包状态机 + 位切片嵌套 switch)的静态恢复工具。
//
// 目标形态(打包整数状态机控制流平坦化变体):
//
//   for (var li = 16996; void 0 !== li; ) {
//     var Ci = 31 & li;          // 选择子 = 状态整数的位切片(纯算术)
//     var mi = 31 & (li >> 5);
//     var Ai = 31 & (li >> 10);
//     switch (Ci) { case c: switch (mi) { case m: switch (Ai) {
//       case a: <基本块语句>; li = <下一状态>; break;   // 转移:字面量 或 三元(字面量,字面量)
//     }}}
//   }
//
// 恢复思路(纯静态,不执行用户数据):
//   1) 把选择子解码封成 getparam(state),在沙箱里求值(纯位运算,安全)。
//   2) 从 INIT 状态做可达性 BFS:getparam(state) → 导航嵌套 switch 取叶子块 →
//      从块尾的 `state = ...` 赋值解析后继状态(字面量/三元字面量)。
//   3) 压平成单层 `while (state !== void 0) { switch (state) { case S: <块>; break } }`。
//
// 逐块原样保留(含块自身的 `state = 下一状态` 转移与分支谓词),仅丢弃选择子解码、
// 把嵌套 switch 的选择子导航压成对 state 的单层分发。因 state 与选择子元组在可达集合上
// 一一对应(可达性按 state 建键,天然无碰撞),等价性一目了然;不可达块被自然剔除。
//
// 本工具只做「CFG 恢复 + 干净单层状态机重发射」;把状态机再结构化成 if/while(relooping)
// 是另一个独立 transform 的职责(见 DESIGN §6 L2)。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { generateCode, literalValue } from './ast.js';
import { evalDecoder } from '../sandbox.js';
import { buildCFG as buildCFGFromShape } from './dispatch-shape.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** `void 0` 或 `undefined`。 */
function isVoid0(node) {
  return (
    (t.isUnaryExpression(node) && node.operator === 'void' && t.isNumericLiteral(node.argument)) ||
    t.isIdentifier(node, { name: 'undefined' })
  );
}

/**
 * @typedef {object} DispatcherDesc
 * @property {string} stateVar        状态变量名(for-init 里与 test 同名的那个)
 * @property {import('@babel/types').Expression} initNode  状态变量的初值表达式(**原样保留**到输出)
 * @property {import('@babel/types').VariableDeclaration} initDecl  整条 for-init 声明(混淆器常把
 *   几千个临时变量塞在这里,压平时必须整条搬走,否则它们会变成未声明的全局)
 * @property {number[] | null} entryStates  入口状态集;初值非字面量时由调用点回收,回收不到则为 null
 * @property {import('@babel/types').Expression} test  for 的终止条件(原样保留到 while)
 * @property {import('@babel/types').VariableDeclaration[]} decodeDecls  选择子解码声明
 * @property {string[]} decodeVarNames  选择子变量名(将被丢弃)
 * @property {import('@babel/types').SwitchStatement} switchNode  分发 switch(可嵌套)
 */

/**
 * 判定一个 ForStatement 是否为打包状态机分发器,是则返回描述符。
 * @param {import('@babel/types').Node} forNode
 * @returns {DispatcherDesc | null}
 */
export function matchDispatcher(forNode) {
  if (!t.isForStatement(forNode)) return null;
  if (!t.isVariableDeclaration(forNode.init)) return null;

  // 终止条件:state !== void 0(两侧顺序不限)—— 先由它定出状态变量名。
  const test = forNode.test;
  if (!t.isBinaryExpression(test) || test.operator !== '!==') return null;
  let stateVar = null;
  if (t.isIdentifier(test.left) && isVoid0(test.right)) stateVar = test.left.name;
  else if (t.isIdentifier(test.right) && isVoid0(test.left)) stateVar = test.right.name;
  if (!stateVar) return null;

  // 再到 for-init 的声明符里按名字找它。混淆器常把几千个临时变量塞进同一条 for-init
  // (大型状态机中常有数千个临时变量),所以不能要求「恰好一个声明符」。
  const decl = forNode.init.declarations.find((d) => t.isIdentifier(d.id, { name: stateVar }));
  if (!decl || !decl.init) return null;

  // 初值可以不是字面量(例如 `var p = arguments[0]`,入口由调用方传入)。
  // 此处只记录:能静态求值就是唯一入口,否则留给调用方从调用点回收(recoverEntryStates)。
  const initLv = literalValue(decl.init);
  const entryStates = initLv.ok && typeof initLv.value === 'number' ? [initLv.value] : null;

  // for 更新子应为空(状态转移在 body 内做)。
  if (forNode.update) return null;

  // body = 若干选择子解码声明 + 末尾一个 switch。
  if (!t.isBlockStatement(forNode.body)) return null;
  const body = forNode.body.body;
  /** @type {import('@babel/types').VariableDeclaration[]} */
  const decodeDecls = [];
  let i = 0;
  while (i < body.length && t.isVariableDeclaration(body[i])) {
    decodeDecls.push(/** @type {any} */ (body[i]));
    i++;
  }
  if (decodeDecls.length === 0) return null;
  if (i !== body.length - 1 || !t.isSwitchStatement(body[i])) return null;
  const switchNode = /** @type {import('@babel/types').SwitchStatement} */ (body[i]);

  const decodeVarNames = [];
  for (const d of decodeDecls) {
    for (const dc of d.declarations) if (t.isIdentifier(dc.id)) decodeVarNames.push(dc.id.name);
  }
  // 分发 switch 的判别式必须是某个选择子。
  if (!t.isIdentifier(switchNode.discriminant) || !decodeVarNames.includes(switchNode.discriminant.name)) {
    return null;
  }

  return {
    stateVar, initNode: decl.init, initDecl: forNode.init,
    entryStates, test, decodeDecls, decodeVarNames, switchNode,
  };
}

/**
 * 状态变量初值不是字面量时(如 `var p = arguments[0]`,入口由调用方传入),
 * 从**包裹函数的调用点**把入口状态回收出来。
 *
 * 常见调用形态:`l.apply(this, [4531].concat(Array.prototype.slice.call(arguments)))`
 * —— 169 个调用点回收出 67 个不同入口,零遗漏。
 *
 * 三种调用写法都认:
 *   f(N, …)                     直接调用
 *   f.call(thisArg, N, …)       call
 *   f.apply(thisArg, [N, …])    apply(第二参可再 .concat(…),取其 ArrayExpression 部分)
 *
 * **只要有一个调用点的首参不是数字字面量,就返回 null** —— 少算一个入口会漏块,
 * 宁可整体放弃,也不像老工具那样猜一个默认值(猜错是静默产出错误控制流)。
 *
 * @param {any} forPath  分发器 ForStatement 的 path
 * @returns {number[] | null}
 */
export function recoverEntryStates(forPath) {
  const fnPath = forPath.getFunctionParent();
  if (!fnPath) return null;
  const name = fnPath.node.id?.name;
  if (!name) return null; // 匿名函数无从找调用点
  const binding = fnPath.scope.parent?.getBinding(name);
  if (!binding || binding.referencePaths.length === 0) return null;

  const entries = new Set();
  for (const ref of binding.referencePaths) {
    const p = ref.parentPath;
    let args = null;
    if (p?.isCallExpression() && p.node.callee === ref.node) {
      args = p.node.arguments; // f(N, …)
    } else if (p?.isMemberExpression() && !p.node.computed && t.isIdentifier(p.node.property)) {
      const kind = p.node.property.name;
      const call = p.parentPath;
      if ((kind !== 'call' && kind !== 'apply') || !call?.isCallExpression()) return null;
      if (kind === 'call') {
        args = call.node.arguments.slice(1); // f.call(this, N, …)
      } else {
        let a = call.node.arguments[1]; // f.apply(this, [N, …])
        // [N,…].concat(…) → 取回数组字面量本身
        while (t.isCallExpression(a) && t.isMemberExpression(a.callee) &&
               t.isIdentifier(a.callee.property, { name: 'concat' })) {
          a = a.callee.object;
        }
        if (!t.isArrayExpression(a)) return null;
        args = a.elements;
      }
    } else {
      return null; // 函数被当值传递/取属性等 —— 入口不可枚举
    }
    const first = args?.[0];
    if (!t.isNumericLiteral(first)) return null;
    entries.add(first.value);
  }
  return entries.size ? [...entries] : null;
}

/**
 * 在沙箱里把选择子解码封成 getparam(state) → { 选择子... }。
 * @param {DispatcherDesc} desc
 * @returns {(state: number) => Record<string, number>}
 */
function buildGetParam(desc) {
  const decodeSrc = desc.decodeDecls.map((d) => generateCode(d)).join('\n');
  const ret = `{ ${desc.decodeVarNames.join(', ')} }`;
  const src = `function __getparam__(${desc.stateVar}) {\n${decodeSrc}\nreturn ${ret};\n}`;
  return /** @type {any} */ (evalDecoder(src, '__getparam__', { timeout: 5000 }));
}

/**
 * 收集一个 case 的语句(处理 fall-through:空 consequent 落到后续 case),到 break 为止。
 * @param {import('@babel/types').SwitchStatement} sw
 * @param {number} idx
 */
function caseStatements(sw, idx) {
  const out = [];
  for (let j = idx; j < sw.cases.length; j++) {
    for (const s of sw.cases[j].consequent) {
      if (t.isBreakStatement(s)) return out;
      out.push(s);
    }
  }
  return out;
}

/**
 * 按选择子在一层 switch 上选中 case,取其语句(含 fall-through)。
 * @param {import('@babel/types').SwitchStatement} sw
 * @param {Record<string, number>} selectors
 * @returns {import('@babel/types').Statement[] | null}
 */
function selectCase(sw, selectors) {
  if (!t.isIdentifier(sw.discriminant)) return null;
  const sel = selectors[sw.discriminant.name];
  let matchIdx = -1;
  let defIdx = -1;
  for (let k = 0; k < sw.cases.length; k++) {
    const test = sw.cases[k].test;
    if (test === null) {
      defIdx = k;
      continue;
    }
    const lv = literalValue(test);
    if (lv.ok && lv.value === sel) {
      matchIdx = k;
      break;
    }
  }
  const idx = matchIdx >= 0 ? matchIdx : defIdx;
  return idx < 0 ? null : caseStatements(sw, idx);
}

/**
 * 认「派发包裹层」—— 把一层 switch 藏进立即调用的函数里:
 *
 *   var X = function () { …BODY… }.apply(this, arguments);
 *   if (X) return X;         // 透传:内层想 return 就一路传上去
 *   [break;]
 *
 * 最外层多做一次投影:`if (X) return X[0];`(见 rewriteProtocolReturns)。
 *
 * **必须是 `.apply(this, arguments)` 且函数无形参** —— 这正是这层包裹在语义上透明的原因:
 * `this` 与 `arguments` 都原样透传,把 BODY 内联回外层函数不改变任何绑定。换成别的
 * 调用形态(绑定了别的 this、传了别的实参、函数带形参)就不透明了,一律不认。
 *
 * @param {import('@babel/types').Statement[]} stmts
 * @returns {{ body: import('@babel/types').Statement[], unwrap: 0 | 1 } | null}
 */
function matchDispatchLayer(stmts) {
  if (stmts.length < 2 || stmts.length > 3) return null;
  if (stmts.length === 3 && !t.isBreakStatement(stmts[2])) return null;
  const [decl, ifStmt] = stmts;

  if (!t.isVariableDeclaration(decl) || decl.declarations.length !== 1) return null;
  const d0 = decl.declarations[0];
  if (!t.isIdentifier(d0.id) || !t.isCallExpression(d0.init)) return null;
  const callee = d0.init.callee;
  if (!t.isMemberExpression(callee) || callee.computed) return null;
  if (!t.isIdentifier(callee.property, { name: 'apply' })) return null;
  const fn = callee.object;
  if (!t.isFunctionExpression(fn) || fn.params.length > 0 || fn.async || fn.generator) return null;
  const args = d0.init.arguments;
  if (args.length !== 2) return null;
  if (!t.isThisExpression(args[0]) || !t.isIdentifier(args[1], { name: 'arguments' })) return null;

  const name = d0.id.name;
  if (!t.isIfStatement(ifStmt) || ifStmt.alternate) return null;
  if (!t.isIdentifier(ifStmt.test, { name })) return null;
  const cons = t.isBlockStatement(ifStmt.consequent) ? ifStmt.consequent.body : [ifStmt.consequent];
  if (cons.length !== 1 || !t.isReturnStatement(cons[0])) return null;
  const arg = cons[0].argument;
  let unwrap;
  if (t.isIdentifier(arg, { name })) unwrap = 0;
  else if (
    t.isMemberExpression(arg) && arg.computed &&
    t.isIdentifier(arg.object, { name }) && t.isNumericLiteral(arg.property, { value: 0 })
  ) unwrap = 1;
  else return null;

  // 包裹层里除了那层 switch / 三元链不该有别的东西 —— 有就说明我们没看懂,别硬吞。
  if (fn.body.body.length !== 1) return null;
  return { body: fn.body.body, unwrap: /** @type {0|1} */ (unwrap) };
}

/**
 * 认「三元派发链」—— 把一层 switch 写成条件表达式:
 *   0 === SEL ? (…) : 1 === SEL ? (…) : … : void 0
 * 按选择子取值选中一支,该支表达式即叶子块。
 *
 * @returns {import('@babel/types').Statement[] | null}
 */
function pickTernaryDispatch(stmts, selectors, decodeVarNames) {
  if (stmts.length !== 1 || !t.isExpressionStatement(stmts[0])) return null;
  let cur = stmts[0].expression;
  if (!t.isConditionalExpression(cur)) return null;
  let selName = null;
  for (let guard = 0; guard < 512 && t.isConditionalExpression(cur); guard++) {
    const c = cur.test;
    if (!t.isBinaryExpression(c) || c.operator !== '===') return null;
    const lit = t.isNumericLiteral(c.left) ? c.left : (t.isNumericLiteral(c.right) ? c.right : null);
    const id = t.isIdentifier(c.left) ? c.left : (t.isIdentifier(c.right) ? c.right : null);
    if (!lit || !id || !decodeVarNames.includes(id.name)) return null;
    if (selName === null) selName = id.name;
    else if (selName !== id.name) return null; // 一条链只判一个选择子,混着判就不认
    if (lit.value === selectors[selName]) return [t.expressionStatement(cur.consequent)];
    cur = cur.alternate;
  }
  // 落到兜底(void 0):可达状态却没有对应分支 —— 说明我们的可达性算错了,宁可整体放弃
  return null;
}

/**
 * 给定选择子取值,层层下钻取回叶子基本块。三种下钻形态:
 *   (a) 嵌套 switch(判别式仍是选择子)
 *   (b) 派发包裹层 `var X = function(){…}.apply(this, arguments); if (X) return X;`
 *   (c) 三元派发链
 * 同时累计沿途做了几次 `[0]` 投影(交给 rewriteProtocolReturns 还原 return 协议)。
 *
 * @returns {{ stmts: import('@babel/types').Statement[], unwraps: number } | null}
 */
function findLeafBlock(switchNode, selectors, decodeVarNames) {
  let stmts = selectCase(switchNode, selectors);
  if (!stmts) return null;
  let unwraps = 0;
  // 防御:层数上限给足(选择子数 + 包裹层数),超了说明形状不对。
  for (let guard = 0; guard < 2 * decodeVarNames.length + 4; guard++) {
    if (
      stmts.length === 1 && t.isSwitchStatement(stmts[0]) &&
      t.isIdentifier(stmts[0].discriminant) && decodeVarNames.includes(stmts[0].discriminant.name)
    ) {
      const next = selectCase(/** @type {any} */ (stmts[0]), selectors);
      if (!next) return null;
      stmts = next;
      continue;
    }
    const layer = matchDispatchLayer(stmts);
    if (layer) {
      unwraps += layer.unwrap;
      stmts = layer.body;
      continue;
    }
    const picked = pickTernaryDispatch(stmts, selectors, decodeVarNames);
    if (picked) return { stmts: picked, unwraps };
    return { stmts, unwraps }; // 到底了
  }
  return null;
}

/**
 * 还原「数组包裹的 return 协议」。
 *
 * 原文里叶子想从整个分发函数返回时写的是 `return [E]`(套一层数组,好让 falsy 的
 * 返回值也能通过 `if (X)` 一路传上去),最外层再 `return X[0]` 拆掉。压平之后中间层
 * 全没了,等价形式就是 `return E`。
 *
 * 只认「沿途恰好一次 `[0]` 投影 + 返回单元素数组字面量」这一种;其余一律放弃 ——
 * 猜错会静默改变函数的返回值。
 *
 * @returns {import('@babel/types').Statement[] | null}
 */
function rewriteProtocolReturns(stmts, unwraps) {
  /** 收集状态机自己的 return(内层函数的 return 不算)。 */
  const collectReturns = (nodes) => {
    const found = [];
    const scan = (node) => {
      if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
      if (t.isFunction(node)) return;
      if (t.isReturnStatement(node)) found.push(node);
      for (const key of t.VISITOR_KEYS[node.type] ?? []) {
        const child = node[key];
        if (Array.isArray(child)) child.forEach(scan);
        else scan(child);
      }
    };
    nodes.forEach(scan);
    return found;
  };

  // 没有投影层 → 叶子里的 return 本来就直接从分发函数返回,不用动。
  if (unwraps === 0) return stmts;
  // 有投影层但这条路径不 return → 投影层数无所谓,原样即可。
  if (collectReturns(stmts).length === 0) return stmts;
  if (unwraps !== 1) return null; // 两层以上投影我们没见过,不猜

  // 就地改写会污染输入 AST,先克隆再在克隆体上改。
  const cloned = stmts.map((s) => t.cloneNode(s, true));
  for (const r of collectReturns(cloned)) {
    const a = r.argument;
    if (!t.isArrayExpression(a) || a.elements.length !== 1) return null;
    const el = a.elements[0];
    if (!el || t.isSpreadElement(el)) return null;
    r.argument = /** @type {any} */ (el);
  }
  return cloned;
}

/**
 * 从叶子块解析后继状态值(供可达性 BFS)。返回 null 表示转移非静态,应放弃该分发器。
 *
 * 常见转移形态(三者可并存):
 *   1) `state = <字面量>`            —— 无条件
 *   2) `state = <谓词> ? A : B`      —— 三元
 *   3) `if (<谓词>) { … state=A } else { … state=B }`  —— 尾部 if/else(可嵌套 else-if)
 * 块本身在重发射时原样保留,故此函数只需枚举「可达后继状态」。
 *
 * @param {import('@babel/types').Statement[]} stmts
 * @param {string} stateVar
 * @returns {number[] | null}
 */
function successorsOf(stmts, stateVar) {
  if (stmts.length === 0) return [];

  // 形态 3:尾部 if/else 条件转移 —— 递归两个分支。
  const last = stmts[stmts.length - 1];
  if (t.isIfStatement(last)) {
    const cons = branchSuccessors(last.consequent, stateVar);
    const alt = last.alternate ? branchSuccessors(last.alternate, stateVar) : [];
    if (cons !== null && alt !== null && (cons.length || alt.length)) {
      return [...cons, ...alt];
    }
    // 尾部 if 不是状态转移 —— 落到下面按顶层赋值处理。
  }

  // 形态 1/2:取最后一次对 stateVar 的顶层赋值。
  // 「顶层」含序列表达式的直接成员 —— 三元派发链选出来的叶子就是 `(u = s & h, p = 2290)` 这种。
  for (let k = stmts.length - 1; k >= 0; k--) {
    const assigns = stateAssignments(stmts[k], stateVar);
    if (assigns.length) return literalTargets(assigns[assigns.length - 1].right);
  }
  return []; // 无转移 → 终止块(如 return)
}

/** 一条语句里对 stateVar 的顶层赋值(含序列表达式的直接成员),按出现顺序。 */
function stateAssignments(stmt, stateVar) {
  if (!t.isExpressionStatement(stmt)) return [];
  const exprs = t.isSequenceExpression(stmt.expression) ? stmt.expression.expressions : [stmt.expression];
  return exprs.filter(
    (e) => t.isAssignmentExpression(e) && e.operator === '=' && t.isIdentifier(e.left, { name: stateVar }),
  );
}

/** 递归求一个 if 分支(块或单语句)的后继状态。 */
function branchSuccessors(branch, stateVar) {
  const body = t.isBlockStatement(branch) ? branch.body : [branch];
  return successorsOf(body, stateVar);
}

/** 把转移 RHS(字面量 / 三元字面量,可嵌套)解析为后继状态值列表;非静态返回 null。 */
function literalTargets(node) {
  // `state = void 0` 是循环的正常出口(for 的 test 就是 `void 0 !== state`),不是"解析不了"。
  if (isVoid0(node)) return [];
  const lv = literalValue(node);
  if (lv.ok && typeof lv.value === 'number') return [lv.value];
  if (t.isConditionalExpression(node)) {
    const a = literalTargets(node.consequent);
    const b = literalTargets(node.alternate);
    if (a === null || b === null) return null;
    return [...a, ...b];
  }
  return null;
}

/**
 * @typedef {object} CFG
 * @property {Map<number, { stmts: import('@babel/types').Statement[], successors: number[] }>} blocks
 * @property {number[]} entryStates
 * @property {import('@babel/types').Expression} initNode
 * @property {import('@babel/types').VariableDeclaration} initDecl
 * @property {string} stateVar
 * @property {import('@babel/types').Expression} test
 */

/**
 * 从 INIT 状态做可达性 BFS,恢复出完整 CFG。
 * 任一环节无法静态求解(选择子求值失败 / 导航失败 / 转移非静态)则返回 null,分发器保持原样。
 * @param {DispatcherDesc} desc
 * @returns {CFG | null}
 */
/**
 * packed-switch 家族的 DispatcherShape 实现。
 * 状态是打包整数、选择子是位切片、派发是嵌套 switch(亦支持 `.apply` 包裹 / 三元链 /
 * `return [x]` 协议三个变体)、转移是 `state = 绝对字面量`。
 *
 * 与 opcode-array / simple-switch 等其它 shape 共用下面的 buildCFG。
 * @type {import('./dispatch-shape.js').DispatcherShape}
 */
export const packedSwitchShape = {
  name: 'packed-switch',
  nodeTypes: ['ForStatement'],
  match: (node) => matchDispatcher(node), // scope 用不上,忽略第二参
  recoverEntries: (desc, path) => recoverEntryStates(path), // shape 契约是 (desc, path)
  guard(cfg, desc) {
    // 叶子块引用了选择子 → 丢弃解码会改变语义,放弃。
    return blocksReferenceDecodeVars(cfg, desc.decodeVarNames) ? '块引用了选择子' : null;
  },
  prepare(desc) {
    return buildGetParam(desc); // 把选择子解码沙箱化;抛错则 buildCFG 视为放弃
  },
  leafAt(getparam, desc, state) {
    let selectors;
    try {
      selectors = getparam(state);
    } catch {
      return null;
    }
    const leaf = findLeafBlock(desc.switchNode, selectors, desc.decodeVarNames);
    if (!leaf) return null;
    // 压平后中间包裹层全没了,`return [E]` 的数组协议要还原成 `return E`。
    return rewriteProtocolReturns(leaf.stmts, leaf.unwraps);
  },
  successors(desc, stmts) {
    return successorsOf(stmts, desc.stateVar);
  },
};

/**
 * 从 packed-switch 描述符恢复 CFG。保留旧签名(单参)作为薄封装,现委托给家族无关的
 * buildCFG(shape, desc);所有既有调用点(recover-control-flow / 测试 / trace-states)不变。
 * @param {any} desc
 * @returns {import('./dispatch-shape.js').CFG | null}
 */
export function buildCFG(desc) {
  return buildCFGFromShape(packedSwitchShape, desc);
}

/**
 * 叶子块是否引用了任何选择子变量(若引用,丢弃解码会改变语义,应放弃)。
 * @param {CFG} cfg
 * @param {string[]} decodeVarNames
 * @returns {boolean}
 */
export function blocksReferenceDecodeVars(cfg, decodeVarNames) {
  const names = new Set(decodeVarNames);
  for (const { stmts } of cfg.blocks.values()) {
    for (const stmt of stmts) {
      let hit = false;
      const wrap = t.isStatement(stmt) ? stmt : t.expressionStatement(/** @type {any} */ (stmt));
      traverse(
        t.file(t.program([/** @type {any} */ (wrap)])),
        {
          Identifier(path) {
            if (names.has(path.node.name) && path.isReferencedIdentifier()) {
              hit = true;
              path.stop();
            }
          },
        },
      );
      if (hit) return true;
    }
  }
  return false;
}

/**
 * 把恢复出的 CFG 发射成干净的单层状态机语句序列。
 * @param {CFG} cfg
 * @returns {import('@babel/types').Statement[]}
 */
export function emitFlatMachine(cfg) {
  const states = [...cfg.blocks.keys()].sort((a, b) => a - b);
  // 终止块(无后继)必须退出整个循环。packed-switch 的块自带 `state = void 0`(配 `void 0 !== state`
  // 的 while 条件)或 `return`;但 opcode 家族的循环条件是 `while(true)`,终止块若只 `break` 只退出
  // switch、state 不变 → 死循环。故给循环加标签,让「无后继且不自带终止语句」的块 `break 标签` 退出。
  const usedNames = new Set([cfg.stateVar]);
  for (const b of cfg.blocks.values()) {
    for (const stmt of /** @type {any} */ (b).stmts) {
      traverse(t.file(t.program([t.isStatement(stmt) ? t.cloneNode(stmt, true) : t.expressionStatement(t.cloneNode(stmt, true))])),
        { Identifier(p) { usedNames.add(p.node.name); } });
    }
  }
  let loopLabel = '_$flat';
  for (let k = 0; usedNames.has(loopLabel); k++) loopLabel = `_$flat${k}`;
  let usesLabel = false;

  const cases = states.map((s) => {
    const block = /** @type {any} */ (cfg.blocks.get(s));
    const body = block.stmts.map((n) => t.cloneNode(n, true));
    // 无后继 = 终止。若块尾不是 return/throw(自带退出),补 `break 标签` 跳出循环。
    if (block.successors.length === 0 && !endsWithHardExit(block.stmts)) {
      usesLabel = true;
      body.push(t.breakStatement(t.identifier(loopLabel)));
    } else {
      body.push(t.breakStatement()); // 退出 switch,回到循环顶按新 state 分发
    }
    return t.switchCase(t.numericLiteral(s), body);
  });
  const sw = t.switchStatement(t.identifier(cfg.stateVar), cases);
  // 整条 for-init 原样搬出来:状态变量的初值在里面,其余临时变量也必须跟着,
  // 否则它们会从函数级 var 变成未声明的全局(大型状态机中同一条 init 常含数千声明符)。
  const decl = cfg.initDecl
    ? t.cloneNode(cfg.initDecl, true)
    : t.variableDeclaration('var', [
        t.variableDeclarator(t.identifier(cfg.stateVar), t.cloneNode(cfg.initNode, true)),
      ]);
  let loop = t.whileStatement(t.cloneNode(cfg.test, true), t.blockStatement([sw]));
  if (usesLabel) loop = t.labeledStatement(t.identifier(loopLabel), loop);
  return [decl, loop];
}

/** 语句序列最后一句是否是 return/throw(自带退出,无需补 break 标签)。 */
function endsWithHardExit(stmts) {
  const last = stmts[stmts.length - 1];
  return t.isReturnStatement(last) || t.isThrowStatement(last);
}
