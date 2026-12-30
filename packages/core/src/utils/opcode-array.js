// opcode-array 家族的 DispatcherShape 实现(字节码数组 + pc 相对/绝对跳)。
//
// 形态:
//   var pc = <入口>, arr = _$e7[k];        // arr 是字面量小整数数组(字节码)
//   while (1) {
//     op = arr[pc++];                       // 读 opcode,pc 随即 +1
//     if (op < 4) { if (op < 1) {…} else if (op < 2) {…} … }   // 对 op 值二分查找
//     else if (op < 8) { … _$1C += -6; … }  // 转移:pc += 相对字面量
//     else { … if (!flag) pc += 1; … }      // 条件转移:pc 分叉
//   }
//
// 与 packed-switch 的区别主要有三件事:
//   状态载体   打包整数 → **pc(数组下标)**
//   派发       嵌套 switch → **二分查找 if 树**
//   转移       `state = 绝对字面量` → **`pc += 相对字面量`**(基础后继恒为 pc+1)
// 其余(可达性 BFS、reloop、常量传播、验证)全部复用,一行不改。
//
// 安全:opcode 表非字面量、pc 增量非字面量、导航落空 —— 一律返回 null,放弃该派发器,绝不猜。

import * as t from '@babel/types';
import { literalValue } from './ast.js';

/** while(1) / while(true) / for(;;)。 */
function isInfiniteLoop(node) {
  if (t.isWhileStatement(node)) {
    return t.isBooleanLiteral(node.test, { value: true }) ||
      (t.isNumericLiteral(node.test) && node.test.value !== 0);
  }
  if (t.isForStatement(node)) return node.test == null;
  return false;
}

/**
 * 把 opcode 数组解成 number[]:
 *   - `arr = [字面量…]`                     源码字面量
 *   - `arr = TABLE[k]`,TABLE 是字面量二维数组  源码里的表
 *   - `arr = V[k]`,V 追到不可解析的外部运行时对象,且提供了 externalTable
 *     → 用 externalTable[k]。字节码表在运行时填充、不在源码里时,由调用方以纯 JSON 二维表传入。
 * 失败返回 null。
 */
function resolveOpcodeArray(initNode, scope, externalTable) {
  const direct = arrayOfLiterals(initNode);
  if (direct) return direct;
  // arr = TABLE[k]
  if (t.isMemberExpression(initNode) && initNode.computed &&
      t.isIdentifier(initNode.object) && t.isNumericLiteral(initNode.property)) {
    const k = initNode.property.value;
    const b = scope?.getBinding(initNode.object.name);
    const tableInit = b?.path?.isVariableDeclarator() ? b.path.node.init : null;
    if (t.isArrayExpression(tableInit)) {
      return arrayOfLiterals(tableInit.elements[k]); // 源码里的字面量表
    }
    // 表作为函数形参传入(`function zero(_,_$gx){ arr=_$gx[k] } … zero([],orderArray)`)——
    // 追到调用点的字面量表实参。与 recoverOpcodeEntries 追入口同一策略。
    const fromParam = resolveTableFromParam(b, k);
    if (fromParam) return fromParam;
    // 表来源不可解析(运行时填充的外部表)→ 用调用方提供的外部表
    if (externalTable && Array.isArray(externalTable[k]) && externalTable[k].every((x) => typeof x === 'number')) {
      return externalTable[k];
    }
  }
  return null;
}

/**
 * 表作为函数形参:形参 binding → 所在函数 → 父作用域里该函数的调用点 → 取对应位置的实参,
 * 实参是字面量二维表(或指向它的标识符)→ 返回第 k 行。任一调用点解不出就返回 null(不猜)。
 */
function resolveTableFromParam(binding, k) {
  if (!binding || binding.kind !== 'param' || !binding.path) return null;
  const fnPath = binding.path.getFunctionParent?.();
  if (!fnPath || !fnPath.node.id) return null;
  const paramIdx = fnPath.node.params.findIndex((p) => t.isIdentifier(p, { name: binding.identifier?.name }));
  if (paramIdx < 0) return null;
  const fnBinding = fnPath.scope.parent?.getBinding(fnPath.node.id.name);
  if (!fnBinding || fnBinding.referencePaths.length === 0) return null;

  let resolved = null;
  for (const ref of fnBinding.referencePaths) {
    const call = ref.parentPath;
    if (!call?.isCallExpression?.() || call.node.callee !== ref.node) return null; // 非直接调用 → 放弃
    let arg = call.node.arguments[paramIdx];
    if (t.isIdentifier(arg)) {
      const ab = ref.scope.getBinding(arg.name);
      arg = ab?.path?.isVariableDeclarator() ? ab.path.node.init : null;
    }
    if (!t.isArrayExpression(arg)) return null;
    const row = arrayOfLiterals(arg.elements[k]);
    if (!row) return null;
    if (resolved && resolved.join(',') !== row.join(',')) return null; // 多调用点表不一致 → 放弃
    resolved = row;
  }
  return resolved;
}

/** ArrayExpression 全是数字字面量 → number[];否则 null。 */
function arrayOfLiterals(node) {
  if (!t.isArrayExpression(node)) return null;
  const out = [];
  for (const e of node.elements) {
    if (!t.isNumericLiteral(e)) return null;
    out.push(e.value);
  }
  return out;
}

/**
 * 按 opcode 值在派发 if 树里导航到叶子语句序列。
 *
 * 不做模式匹配,而是**把 op 绑成具体值、直接对 if 的条件求值** —— 这样同时吃下:
 *   干净二分   `if (op < N) { … }`
 *   区间/算术混淆 `if (6 < 3 + op && op - 27 < -19) { … }`(等价于 `op>3 && op<8`)
 *   等值链     `if (18 === op + 13) { … } else if (124 + op === 132) { … }`(= `op===5 / op===8`)
 * 只要条件是「op 的纯函数」就当派发继续下钻;条件涉及运行时变量(求不出布尔)则视为叶子。
 * 也兼容 `switch (op)`(用户整理后的中间产物)。
 * @returns {any[] | null}
 */
function navigateIfTree(nodes, opName, opValue) {
  let cur = nodes;
  for (let guard = 0; guard < 4096; guard++) { // 混淆的等值链可能很长,给足上限;仅防病态自环
    // 单个 switch(op):按值取 case
    if (cur.length === 1 && t.isSwitchStatement(cur[0]) && t.isIdentifier(cur[0].discriminant, { name: opName })) {
      return switchCaseBody(cur[0], opValue);
    }
    // 单个 if(<op 的纯函数>):求值条件,选一支继续下钻
    const ifs = cur.filter((s) => !t.isEmptyStatement(s));
    if (ifs.length === 1 && t.isIfStatement(ifs[0])) {
      const cond = evalOverOp(ifs[0].test, opName, opValue);
      if (typeof cond === 'boolean') {
        const branch = cond ? ifs[0].consequent : ifs[0].alternate;
        if (!branch) return []; // 落空:无 else,视为空块(默认递增)
        cur = t.isBlockStatement(branch) ? branch.body : [branch];
        continue;
      }
      // 条件不是 op 的纯函数(涉及运行时变量)→ 这是叶子里的控制流 if,不是派发
    }
    return cur;
  }
  return null;
}

/**
 * 把表达式当作「opcode 值的纯函数」求值:op 绑成 opValue,其余只认字面量与纯算术/逻辑。
 * 返回 number / boolean,或 undefined(涉及别的变量、无法定值 → 交给调用方当叶子处理)。
 */
function evalOverOp(node, opName, v) {
  if (!node) return undefined;
  if (t.isNumericLiteral(node) || t.isBooleanLiteral(node)) return node.value;
  if (t.isIdentifier(node)) return node.name === opName ? v : undefined;
  if (t.isUnaryExpression(node)) {
    const a = evalOverOp(node.argument, opName, v);
    if (a === undefined) return undefined;
    switch (node.operator) {
      case '!': return !a;
      case '-': return -a;
      case '+': return +a;
      case '~': return ~a;
      default: return undefined;
    }
  }
  if (t.isBinaryExpression(node)) {
    const a = evalOverOp(node.left, opName, v);
    if (a === undefined) return undefined;
    const b = evalOverOp(node.right, opName, v);
    if (b === undefined) return undefined;
    switch (node.operator) {
      case '+': return a + b; case '-': return a - b; case '*': return a * b;
      case '/': return a / b; case '%': return a % b;
      case '&': return a & b; case '|': return a | b; case '^': return a ^ b;
      case '<<': return a << b; case '>>': return a >> b; case '>>>': return a >>> b;
      case '<': return a < b; case '>': return a > b; case '<=': return a <= b; case '>=': return a >= b;
      case '===': return a === b; case '!==': return a !== b;
      case '==': return a == b; case '!=': return a != b; // eslint-disable-line eqeqeq
      default: return undefined;
    }
  }
  if (t.isLogicalExpression(node)) {
    const a = evalOverOp(node.left, opName, v);
    if (a === undefined) return undefined;
    if (node.operator === '&&') return a ? evalOverOp(node.right, opName, v) : a;
    if (node.operator === '||') return a ? a : evalOverOp(node.right, opName, v);
  }
  return undefined;
}

function switchCaseBody(sw, value) {
  let idx = -1;
  let def = -1;
  sw.cases.forEach((c, i) => {
    if (c.test === null) def = i;
    else if (t.isNumericLiteral(c.test) && c.test.value === value) idx = i;
  });
  const k = idx >= 0 ? idx : def;
  if (k < 0) return null;
  const out = [];
  for (let j = k; j < sw.cases.length; j++) {
    for (const s of sw.cases[j].consequent) {
      if (t.isBreakStatement(s)) return out;
      out.push(s);
    }
  }
  return out;
}

/**
 * 一条语句里对 pc 的顶层写:
 *   `pc = N`   → { abs: N }   绝对跳(用于直接跳回起点/循环头)
 *   `pc += k`  → { rel: k }   相对跳
 *   `pc -= k`  → { rel: -k }
 *   `pc++/--`  → { rel: ±1 }
 * 其余(非字面量、复合)返回 null。
 */
function topLevelPcWrite(stmt, pcName) {
  if (!t.isExpressionStatement(stmt)) return null;
  const e = stmt.expression;
  if (t.isAssignmentExpression(e) && t.isIdentifier(e.left, { name: pcName })) {
    const lv = literalValue(e.right);
    if (!lv.ok || typeof lv.value !== 'number') return null;
    if (e.operator === '=') return { abs: lv.value };
    if (e.operator === '+=') return { rel: lv.value };
    if (e.operator === '-=') return { rel: -lv.value };
    return null;
  }
  if (t.isUpdateExpression(e) && t.isIdentifier(e.argument, { name: pcName })) {
    return { rel: e.operator === '++' ? 1 : -1 };
  }
  return null;
}

/**
 * 分支体(块或单句)从入口目标 base 出发,依次作用其中的 pc 写,算出该支的结果目标。
 * 不碰 pc → 落回 base(fallthrough);碰了但有一句解不出 → null。
 */
function branchTarget(branch, pcName, base) {
  const body = t.isBlockStatement(branch) ? branch.body : [branch];
  let target = base;
  let touched = false;
  for (const s of body) {
    if (!mentionsPc(s, pcName)) continue;
    const w = topLevelPcWrite(s, pcName);
    if (!w) return null; // 碰了 pc 却解不出 → 放弃
    target = applyPcWrite(target, w);
    touched = true;
  }
  return touched ? target : base;
}

function mentionsPc(node, pcName) {
  let hit = false;
  const walk = (n) => {
    if (hit || !n || typeof n !== 'object' || typeof n.type !== 'string') return;
    if (t.isIdentifier(n, { name: pcName })) { hit = true; return; }
    // 只算「变量引用」,跳过同名的属性键与对象字面量键 —— `obj.pc` / `{pc:1}` 里的 pc 不是那个变量。
    // (混淆器把状态变量名复用成某个对象的属性名时会误伤,例如 `_$QA._$4Q = "…"`。)
    if (t.isMemberExpression(n)) {
      walk(n.object);
      if (n.computed) walk(n.property);
      return;
    }
    if (t.isObjectProperty(n) && !n.computed) { walk(n.value); return; }
    for (const k of t.VISITOR_KEYS[n.type] ?? []) {
      const c = n[k];
      if (Array.isArray(c)) c.forEach(walk);
      else walk(c);
    }
  };
  walk(node);
  return hit;
}

/**
 * 判定一个循环是不是 opcode-array 派发器,是则返回描述符。
 * @param {any} loopNode
 * @param {any} scope  该循环所在作用域(解析 arr = TABLE[k] 的绑定用)
 * @param {number[][]} [externalTable]  外部字节码表(表在运行时填充、不在源码里时由配方提供)
 */
export function matchOpcodeDispatcher(loopNode, scope, externalTable) {
  if (!isInfiniteLoop(loopNode)) return null;
  const body = t.isBlockStatement(loopNode.body) ? loopNode.body.body : [loopNode.body];
  if (body.length < 2) return null;

  // 第一句:op = arr[pc++]
  const first = body[0];
  const read = t.isExpressionStatement(first) && t.isAssignmentExpression(first.expression) ? first.expression : null;
  if (!read || read.operator !== '=' || !t.isIdentifier(read.left)) return null;
  const rhs = read.right;
  if (!t.isMemberExpression(rhs) || !rhs.computed) return null;
  if (!t.isIdentifier(rhs.object) || !t.isUpdateExpression(rhs.property) || rhs.property.operator !== '++') return null;
  if (!t.isIdentifier(rhs.property.argument)) return null;
  const opName = read.left.name;
  const arrName = rhs.object.name;
  const pcName = rhs.property.argument.name;

  // arr 必须绑定到字面量数组(直接或 TABLE[k])
  const arrBinding = scope?.getBinding(arrName);
  const arrInit = arrBinding?.path?.isVariableDeclarator() ? arrBinding.path.node.init : null;
  const opcodes = arrInit ? resolveOpcodeArray(arrInit, scope, externalTable) : null;
  if (!opcodes) return null;

  // 派发体:除第一句外的语句(if 树或 switch)
  const dispatch = body.slice(1);
  if (!dispatch.some((s) => t.isIfStatement(s) || t.isSwitchStatement(s))) return null;

  // 入口 pc:初值可能是字面量、常量标识符(`_$1C = _$Kq; var _$Kq = 0`)、或函数形参
  // (子控制流 `_$xa(_$7G){ var pc = _$7G }`,入口在调用点)。前两种此处即可定;
  // 形参那种留给 recoverEntries 从调用点回收。
  const pcBinding = scope?.getBinding(pcName);
  const pcInit = pcBinding?.path?.isVariableDeclarator() ? pcBinding.path.node.init : null;
  let entryStates = null;
  let entryFromParam = null;
  if (pcInit) {
    const lv = resolveNumber(pcInit, scope);
    if (lv !== null) entryStates = [lv];
    else if (t.isIdentifier(pcInit)) entryFromParam = pcInit.name; // 可能是形参
  }

  return {
    stateVar: pcName,
    opName,
    opcodes,
    dispatch,
    entryStates,
    entryFromParam,
    // reloop 需要 initNode/initDecl/test;pc 循环没有 test(靠 return 终止),给 `true`。
    initNode: pcInit ?? t.numericLiteral(0),
    initDecl: pcBinding?.path?.parentPath?.isVariableDeclaration() ? pcBinding.path.parent : null,
    test: t.booleanLiteral(true),
  };
}

/** 数字字面量,或绑定到数字字面量的 const 标识符(跟一层)。 */
function resolveNumber(node, scope) {
  const lv = literalValue(node);
  if (lv.ok && typeof lv.value === 'number') return lv.value;
  if (t.isIdentifier(node)) {
    const b = scope?.getBinding(node.name);
    const init = b?.path?.isVariableDeclarator() ? b.path.node.init : null;
    if (init && init !== node) {
      const lv2 = literalValue(init);
      if (lv2.ok && typeof lv2.value === 'number') return lv2.value;
    }
  }
  return null;
}

/**
 * pc 初值是函数形参时,从**该函数的调用点**回收入口 pc。
 * 形态:子控制流 `function F(pc,…){ … while(1){op=arr[pc++];…} }`,调用点 `F(0)` / `F(71,x)`。
 * 与 packed-switch 的 recoverEntryStates 同一策略:任一调用点首参不是数字字面量就返回 null(不猜)。
 *
 * @param {any} desc
 * @param {any} loopPath  派发器循环的 path
 * @returns {number[] | null}
 */
export function recoverOpcodeEntries(desc, loopPath) {
  if (desc.entryStates) return desc.entryStates;
  if (!desc.entryFromParam) return null;
  const fnPath = loopPath.getFunctionParent();
  if (!fnPath) return null;
  // pc 初值那个标识符必须是本函数的形参
  const params = fnPath.node.params.map((p) => (t.isIdentifier(p) ? p.name : null));
  const paramIdx = params.indexOf(desc.entryFromParam);
  if (paramIdx < 0) return null;
  const name = fnPath.node.id?.name;
  if (!name) return null;
  const binding = fnPath.scope.parent?.getBinding(name);
  if (!binding || binding.referencePaths.length === 0) return null;

  const entries = new Set();
  for (const ref of binding.referencePaths) {
    const arg = entryArgOf(ref, paramIdx);
    if (!t.isNumericLiteral(arg)) return null; // 任一调用点入口非字面量 → 整体放弃,不猜
    entries.add(arg.value);
  }
  return entries.size ? [...entries] : null;
}

/**
 * 从函数 F 的一个引用点取出「第 paramIdx 个入参」的字面量。认三种进入形态:
 *   F(N, …)                             直接调用
 *   F.call(this, N, …)                  call
 *   F.apply(this, [N, …])               apply + 数组字面量
 *   F.apply(this, V)  其中 var V = [N]  蹦床(push 只追加,V[0] 恒为 N)
 * 取不出返回 undefined(调用方据此放弃)。
 */
function entryArgOf(ref, paramIdx) {
  const p = ref.parentPath;
  if (p?.isCallExpression() && p.node.callee === ref.node) {
    return p.node.arguments[paramIdx]; // F(N, …)
  }
  if (p?.isMemberExpression() && !p.node.computed && p.node.object === ref.node && t.isIdentifier(p.node.property)) {
    const kind = p.node.property.name;
    const call = p.parentPath;
    if (!call?.isCallExpression()) return undefined;
    if (kind === 'call') return call.node.arguments[paramIdx + 1]; // 首个是 thisArg
    if (kind === 'apply' && paramIdx === 0) {
      // apply 把实参打包成数组;pc 恒为 param0 → 取该数组的第 0 个元素
      return firstArrayElemLiteral(call.node.arguments[1], ref.scope);
    }
  }
  return undefined; // 当值传递 / 其它 → 无法枚举
}

/**
 * 取「数组的第 0 个元素字面量」。直接数组字面量取 elements[0];
 * 变量则回到其 `var V = [N, …]` 声明取 [0] —— 但**必须确认 V 只被追加(push),
 * 没有任何写 V[0] / unshift / splice / 重新赋值**,否则 [0] 可能已被改,放弃。
 */
function firstArrayElemLiteral(node, scope) {
  if (t.isArrayExpression(node)) return node.elements[0];
  if (!t.isIdentifier(node)) return undefined;
  const b = scope?.getBinding(node.name);
  const init = b?.path?.isVariableDeclarator() ? b.path.node.init : null;
  if (!t.isArrayExpression(init)) return undefined;
  // 追加安全性:除声明与「作为实参被读」外,不允许任何会改动 [0] 的引用
  for (const r of b.referencePaths) {
    const pp = r.parentPath;
    // V[...] = …  或  ++V[...] 之类:直接改元素
    if (pp?.isMemberExpression() && pp.node.object === r.node) {
      const asn = pp.parentPath;
      if (asn?.isAssignmentExpression() && asn.node.left === pp.node) return undefined;
      // V.unshift / V.splice —— 会移动 [0]
      if (!pp.node.computed && t.isIdentifier(pp.node.property) &&
          (pp.node.property.name === 'unshift' || pp.node.property.name === 'splice')) return undefined;
    }
    // 整体重新赋值 V = …
    if (pp?.isAssignmentExpression() && pp.node.left === r.node) return undefined;
  }
  return init.elements[0];
}

/**
 * opcode-array 家族的 DispatcherShape。
 * @type {import('./dispatch-shape.js').DispatcherShape}
 */
export const opcodeArrayShape = {
  name: 'opcode-array',
  nodeTypes: ['WhileStatement', 'ForStatement'],
  // opts.opcodeTable:外部字节码表(表在运行时填充、不在源码里时由配方提供)
  match: (node, scope, opts) => matchOpcodeDispatcher(node, scope, opts?.opcodeTable),
  recoverEntries: recoverOpcodeEntries,
  // 归一化后 op = arr[pc++] 留在循环首句(不在任何块里),块内不引用 op/pc 之外的解码变量,
  // 因此不需要 packed-switch 那样的「引用选择子」守卫。
  guard: () => null,
  leafAt(_ctx, desc, state) {
    if (state < 0 || state >= desc.opcodes.length) return null; // 越界:pc 跑飞了
    const opValue = desc.opcodes[state];
    const raw = navigateIfTree(desc.dispatch, desc.opName, opValue);
    if (!raw) return null;
    // **归一化**:把本家族的 `pc += k` 相对转移改写成 reloop 认识的绝对形式
    // `pc = <绝对后继>`(条件跳 → `pc = test ? A : B`)。这样 reloop 一行不用动 ——
    // 家族差异被 shape 消化在这里,而不是渗进通用结构化器。解不出 → null。
    const norm = normalizeTransition(raw, desc.stateVar, state);
    if (!norm) return null;
    // pc 落到 opcode 流之外([0,length) 之外)= 指令耗尽 → 该路径 halt。表尾之外没有 opcode、
    // 没有块可恢复,所以是终止,不是"算错"。纯 halt → 去掉末尾 pc 赋值成终止块;
    // 混合(部分跳转、部分 halt)超出模型 → 保守放弃该派发器(不猜)。
    const L = desc.opcodes.length;
    const succ = absoluteSuccessors(norm, desc.stateVar);
    if (succ && succ.length) {
      const oob = succ.filter((s) => s < 0 || s >= L);
      if (oob.length === succ.length) return dropTrailingPcAssign(norm, desc.stateVar);
      if (oob.length > 0) return null;
    }
    return norm;
  },
  successors(desc, stmts, state) {
    // 归一化后,尾部就是 packed-switch 的形态:取最后一次对 pc 的顶层绝对赋值。
    return absoluteSuccessors(stmts, desc.stateVar);
  },
};

/** 去掉块末尾那句 `pc = …`(转移),使块成为终止块(执行完自然 halt)。 */
function dropTrailingPcAssign(stmts, pcName) {
  for (let k = stmts.length - 1; k >= 0; k--) {
    const s = stmts[k];
    if (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression) &&
        s.expression.operator === '=' && t.isIdentifier(s.expression.left, { name: pcName })) {
      return [...stmts.slice(0, k), ...stmts.slice(k + 1)];
    }
  }
  return stmts;
}

/**
 * 把 opcode 叶子块里的 `pc += k` / 条件 pc 跳,归一成末尾一句 `pc = <绝对字面量或三元>`。
 * 非 pc 语句原样保留在前;`return` 块保持终止(不追加转移)。解不出返回 null。
 * @returns {any[] | null}
 */
function normalizeTransition(stmts, pcName, state) {
  const keep = [];
  // 「目标」统一用绝对值算。基础目标 = state+1(arr[pc++] 推进一格);
  // 相对跳 `pc += k` 就是 base+=k,绝对跳 `pc = N` 就是 base=N —— 相对是绝对的特例。
  let base = state + 1;
  let fork = null; // { test, thenTarget, elseTarget }
  for (const s of stmts) {
    if (t.isReturnStatement(s)) { keep.push(t.cloneNode(s, true)); return keep; } // 终止
    if (!mentionsPc(s, pcName)) { keep.push(t.cloneNode(s, true)); continue; }
    // 无条件 pc 写:`pc = N` / `pc += k` / `pc -= k` / `pc++`
    const w = topLevelPcWrite(s, pcName);
    if (w) { base = applyPcWrite(base, w); continue; }
    // 条件 pc 跳:`if (test) <pc 写> [else <pc 写>]`,两支都能算出目标即接受。
    // 两支目标相同 → 条件与转移无关,collapse;不同 → fork。
    if (t.isIfStatement(s)) {
      const thenT = branchTarget(s.consequent, pcName, base);
      const elseT = s.alternate ? branchTarget(s.alternate, pcName, base) : base;
      if (thenT !== null && elseT !== null) {
        if (thenT === elseT) { base = thenT; continue; }
        if (fork) return null; // 一个块两处条件跳,超模型
        fork = { test: s.test, thenTarget: thenT, elseTarget: elseT };
        continue;
      }
    }
    return null; // 碰了 pc 但既非可解的写、也非可解的条件跳 → 放弃
  }
  const assign = (rhs) => t.expressionStatement(t.assignmentExpression('=', t.identifier(pcName), rhs));
  if (fork) {
    keep.push(assign(t.conditionalExpression(
      t.cloneNode(fork.test, true),
      t.numericLiteral(fork.thenTarget),
      t.numericLiteral(fork.elseTarget),
    )));
  } else {
    keep.push(assign(t.numericLiteral(base)));
  }
  return keep;
}

/** 把一次 pc 写作用到当前目标 base 上:绝对覆盖,相对累加。 */
function applyPcWrite(base, w) {
  return w.abs !== undefined ? w.abs : base + w.rel;
}

/** 归一化后取后继:最后一次 `pc = 字面量` 或 `pc = c ? A : B`。无转移 = 终止。 */
function absoluteSuccessors(stmts, pcName) {
  for (let k = stmts.length - 1; k >= 0; k--) {
    const s = stmts[k];
    if (!t.isExpressionStatement(s)) continue;
    const e = s.expression;
    if (!t.isAssignmentExpression(e) || e.operator !== '=' || !t.isIdentifier(e.left, { name: pcName })) continue;
    if (t.isNumericLiteral(e.right)) return [e.right.value];
    if (t.isConditionalExpression(e.right)) {
      const out = [];
      for (const b of [e.right.consequent, e.right.alternate]) {
        if (!t.isNumericLiteral(b)) return null;
        out.push(b.value);
      }
      return [...new Set(out)];
    }
    return null;
  }
  return []; // 无转移 → 终止(return 块)
}
