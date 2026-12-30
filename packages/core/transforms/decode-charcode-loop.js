// 逐字符 charcode 解码循环还原。
//
// 目标形态(自成一体、可静态求值):
//   SRC = "<字面量>";  ACC = "";  IDX = 0;
//   while (IDX < SRC.length) {
//     TMP = <纯整数运算>(SRC.charCodeAt(IDX));   // 常见如 ^ / - / + 等纯整数运算
//     ACC += String.fromCharCode(TMP);
//     IDX++;
//   }
//   // ACC 现在是解码串
//
// 还原思路:把这段真实循环原样搬进沙箱执行(复用 sandbox.js),拿回它解出的 ACC/IDX/TMP,
// 再把循环替换成 `ACC="<解码串>"; IDX=len; TMP=末位码`(保全循环的可观测后置状态)。
//
// **匹配极保守 —— 宁可少解也绝不错解**(经对抗验证收紧,15 个反例逼出来的闸门):
//   - 仅 while(非 for,避开 for-init/update 副作用);
//   - TMP 右值必须是 SRC.charCodeAt(IDX 标识符) + 数值字面量 + 纯整数运算符构成(无其他标识符/
//     调用/赋值/成员访问 —— 排除序列赋值 `T=(S=…,charCodeAt)`、`+""`、引用 undefined 等);
//   - IDX 自增只认 IDX++ / IDX+=1 / IDX=IDX+1;
//   - 源串同块前置字面量、ACC 前置 ""、IDX 前置 0,且它们与循环之间无对这三者的任何写入、
//     无函数调用(防闭包改写前置状态);
//   - 作用域未遮蔽全局 String(否则沙箱用的全局 String 与真实语义不符);
//   任一不满足即跳过(不猜)。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { generateCode } from '../src/utils/ast.js';
import { evalDecoder } from '../src/sandbox.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

const PURE_BIN = new Set(['^', '-', '+', '&', '|', '<<', '>>', '>>>']);
const PURE_UN = new Set(['-', '+', '~']);

/** node 是否恰为 `SRC.charCodeAt(IDX)`(IDX 为标识符,无副作用)。 */
function isCharCodeAt(node, srcName, idxName) {
  return (
    t.isCallExpression(node) &&
    t.isMemberExpression(node.callee) && !node.callee.computed &&
    t.isIdentifier(node.callee.object, { name: srcName }) &&
    t.isIdentifier(node.callee.property, { name: 'charCodeAt' }) &&
    node.arguments.length === 1 &&
    t.isIdentifier(node.arguments[0], { name: idxName })
  );
}

/**
 * TMP 右值是否纯:由 SRC.charCodeAt(IDX) + 数值字面量 + 纯整数运算符构成,且至少含一次 charCodeAt。
 * 返回 { ok, cc }。
 */
function pureTransform(node, srcName, idxName) {
  if (isCharCodeAt(node, srcName, idxName)) return { ok: true, cc: true };
  if (t.isNumericLiteral(node)) return { ok: true, cc: false };
  if (t.isUnaryExpression(node) && node.prefix && PURE_UN.has(node.operator)) {
    const a = pureTransform(node.argument, srcName, idxName);
    return { ok: a.ok, cc: a.cc };
  }
  if (t.isBinaryExpression(node) && PURE_BIN.has(node.operator)) {
    const l = pureTransform(node.left, srcName, idxName);
    const r = pureTransform(node.right, srcName, idxName);
    return { ok: l.ok && r.ok, cc: l.cc || r.cc };
  }
  return { ok: false, cc: false };
}

/** node 是否 `String.fromCharCode(ARG)`,返回 ARG 或 null。 */
function fromCharCodeArg(node) {
  if (
    t.isCallExpression(node) &&
    t.isMemberExpression(node.callee) && !node.callee.computed &&
    t.isIdentifier(node.callee.object, { name: 'String' }) &&
    t.isIdentifier(node.callee.property, { name: 'fromCharCode' }) &&
    node.arguments.length === 1
  ) {
    return node.arguments[0];
  }
  return null;
}

/** 是否 `IDX++` / `IDX += 1` / `IDX = IDX + 1`(仅字面量 1)。 */
function isIndexIncrement(stmt, idxName) {
  if (!t.isExpressionStatement(stmt)) return false;
  const e = stmt.expression;
  if (t.isUpdateExpression(e) && e.operator === '++' && e.prefix === false && t.isIdentifier(e.argument, { name: idxName })) return true;
  if (t.isAssignmentExpression(e) && e.operator === '+=' && t.isIdentifier(e.left, { name: idxName }) && t.isNumericLiteral(e.right, { value: 1 })) return true;
  if (
    t.isAssignmentExpression(e) && e.operator === '=' && t.isIdentifier(e.left, { name: idxName }) &&
    t.isBinaryExpression(e.right, { operator: '+' }) &&
    t.isIdentifier(e.right.left, { name: idxName }) && t.isNumericLiteral(e.right.right, { value: 1 })
  ) return true;
  return false;
}

/** 绑定模式 id 是否绑定/写入名字 name(含解构)。 */
function idBinds(id, name) {
  if (t.isIdentifier(id)) return id.name === name;
  if (t.isArrayPattern(id)) return id.elements.some((e) => e && idBinds(e, name));
  if (t.isObjectPattern(id)) return id.properties.some((p) => (t.isObjectProperty(p) ? idBinds(p.value, name) : idBinds(p.argument, name)));
  if (t.isAssignmentPattern(id)) return idBinds(id.left, name);
  if (t.isRestElement(id)) return idBinds(id.argument, name);
  if (t.isMemberExpression(id)) return false; // obj.x = … 不是对局部 name 的绑定写入
  return false;
}

/** 节点(不进入嵌套函数)是否写入名为 name 的变量(=、复合、解构、自增、声明)。 */
function writesName(node, name) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((x) => writesName(x, name));
  const ty = node.type;
  if (ty === 'FunctionExpression' || ty === 'ArrowFunctionExpression' || ty === 'FunctionDeclaration' ||
      ty === 'ObjectMethod' || ty === 'ClassMethod') return false;
  if (ty === 'AssignmentExpression' && idBinds(node.left, name)) return true;
  if (ty === 'UpdateExpression' && t.isIdentifier(node.argument, { name })) return true;
  if (ty === 'VariableDeclarator' && idBinds(node.id, name)) return true;
  for (const k in node) {
    if (k === 'type' || k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'extra' ||
        k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
    const v = node[k];
    if (v && typeof v === 'object' && writesName(v, name)) return true;
  }
  return false;
}

/** 节点里是否含函数调用 —— 没有调用,闭包就没机会跑起来改写前置状态。 */
function containsCall(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsCall);
  if (node.type === 'CallExpression' || node.type === 'NewExpression' || node.type === 'TaggedTemplateExpression') return true;
  for (const k in node) {
    if (k === 'type' || k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'extra' ||
        k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
    const v = node[k];
    if (v && typeof v === 'object' && containsCall(v)) return true;
  }
  return false;
}

/**
 * name 在 loopPath 所在函数内是否「无闭包写入」—— 即其绑定的所有写入(constantViolations)
 * 都在同一函数作用域内(无嵌套函数写它)。若成立,则 init 与循环间的任何函数调用都无法
 * 经闭包改写它,精确取代过严的「中间不得有调用」闸门。无绑定(全局/未声明)则不安全。
 */
function notClosureMutated(loopPath, name) {
  const binding = loopPath.scope.getBinding(name);
  if (!binding) return false;
  const fn = loopPath.getFunctionParent();
  for (const cv of binding.constantViolations) {
    if (cv.getFunctionParent() !== fn) return false; // 写入发生在别的(嵌套/外层)函数 → 可能被闭包改写
  }
  return true;
}

/**
 * 在块序列里 loop 之前,找 name 的最近一次干净初始化,返回 { value, index } 或 null。
 * 遇最近的任何写入即停:若非干净 `name = <值>` / `var … name = <值>` 则返回 null(bail)。
 */
function precedingInit(blockBody, loopIdx, name) {
  for (let i = loopIdx - 1; i >= 0; i--) {
    const s = blockBody[i];
    if (
      t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression) &&
      s.expression.operator === '=' && t.isIdentifier(s.expression.left, { name })
    ) {
      return { value: s.expression.right, index: i };
    }
    if (t.isVariableDeclaration(s)) {
      const decl = s.declarations.find((d) => t.isIdentifier(d.id, { name }));
      if (decl) return decl.init ? { value: decl.init, index: i } : null;
      // 声明里以别的形式(解构)绑定 name?
      if (s.declarations.some((d) => idBinds(d.id, name))) return null;
    }
    if (writesName(s, name)) return null; // 非干净写入 → bail
  }
  return null;
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'decode-charcode-loop',
  description: '把逐字符 charcode 解码循环(sandbox 执行)还原成解码后的字符串字面量',
  idempotent: false,

  run(ast, ctx) {
    let changed = 0;
    let skipped = 0;

    traverse(ast, {
      WhileStatement(path) {
        const node = path.node;
        const test = node.test;
        // test: IDX < SRC.length
        if (!t.isBinaryExpression(test, { operator: '<' })) return;
        if (!t.isIdentifier(test.left)) return;
        if (
          !t.isMemberExpression(test.right) || test.right.computed ||
          !t.isIdentifier(test.right.object) || !t.isIdentifier(test.right.property, { name: 'length' })
        ) return;
        const idxName = test.left.name;
        const srcName = test.right.object.name;
        if (!t.isBlockStatement(node.body) || node.body.body.length !== 3) return;

        // 解析体:恰为 TMP=<纯运算>、ACC += fromCharCode(TMP)、IDX++(顺序不限)。
        let tmpName = null;
        let accName = null;
        let idxOk = false;
        for (const s of node.body.body) {
          if (isIndexIncrement(s, idxName)) { idxOk = true; continue; }
          // TMP = <pure> 或 var TMP = <pure>
          let lhs = null;
          let rhs = null;
          if (t.isVariableDeclaration(s) && s.declarations.length === 1 && t.isIdentifier(s.declarations[0].id) && s.declarations[0].init) {
            lhs = s.declarations[0].id.name; rhs = s.declarations[0].init;
          } else if (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression) && s.expression.operator === '=' && t.isIdentifier(s.expression.left)) {
            lhs = s.expression.left.name; rhs = s.expression.right;
          } else if (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression) && s.expression.operator === '+=' && t.isIdentifier(s.expression.left)) {
            // ACC += String.fromCharCode(TMP)
            const arg = fromCharCodeArg(s.expression.right);
            if (arg && t.isIdentifier(arg)) { accName = s.expression.left.name; continue; }
            return;
          } else return;
          if (lhs !== null) {
            const pt = pureTransform(rhs, srcName, idxName);
            if (!pt.ok || !pt.cc) return; // 非纯运算 → 放弃
            tmpName = lhs;
            continue;
          }
          return;
        }
        if (!idxOk || !accName || !tmpName) return;
        if (srcName === accName || srcName === idxName || accName === idxName) return; // 三者须互异

        // fromCharCode 的实参须正是 TMP。
        const accStmt = node.body.body.find((s) => t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression) && s.expression.operator === '+=' && t.isIdentifier(s.expression.left, { name: accName }));
        const accArg = accStmt ? fromCharCodeArg(accStmt.expression.right) : null;
        if (!accArg || !t.isIdentifier(accArg, { name: tmpName })) return;

        // 作用域未遮蔽 String(否则沙箱用全局 String 与真实语义不符)。
        if (path.scope.getBinding('String')) { skipped++; return; }

        // 须在语句块序列里,才能找前置 + 替换。
        const parentBody = path.parentPath.node.body;
        if (!Array.isArray(parentBody)) return;
        const loopIdx = parentBody.indexOf(node);
        if (loopIdx < 0) return;

        const srcI = precedingInit(parentBody, loopIdx, srcName);
        const accI = precedingInit(parentBody, loopIdx, accName);
        const idxI = precedingInit(parentBody, loopIdx, idxName);
        if (!srcI || !t.isStringLiteral(srcI.value)) { skipped++; return; }
        if (!accI || !t.isStringLiteral(accI.value) || accI.value.value !== '') { skipped++; return; }
        if (!idxI || !t.isNumericLiteral(idxI.value, { value: 0 })) { skipped++; return; }

        // 前置状态不被中途改写,两条判据满足其一即可(互补,取并集):
        //   (a) 这三者没有任何闭包写入 —— 那么中间的调用改不到它们;
        //   (b) init 与循环之间根本没有调用 —— 那么闭包压根没机会跑。
        // 只用 (a) 会漏掉「变量名在别处被闭包写过、但此处中间无调用」的大量真实场景。
        const noClosureWrite = notClosureMutated(path, srcName) && notClosureMutated(path, accName) && notClosureMutated(path, idxName);
        if (!noClosureWrite) {
          const earliest = Math.min(srcI.index, accI.index, idxI.index);
          let anyCall = false;
          for (let i = earliest; i < loopIdx && !anyCall; i++) anyCall = containsCall(parentBody[i]);
          if (anyCall) { skipped++; return; }
        }

        // 把真实循环搬进沙箱执行,拿回解码结果与后置状态。
        const src = [
          `function __run__() {`,
          `  var ${srcName} = ${JSON.stringify(srcI.value.value)};`,
          `  var ${accName} = "";`,
          `  var ${idxName} = 0;`,
          `  var ${tmpName};`,
          `  ${generateCode(node)}`,
          `  return { acc: ${accName}, idx: ${idxName}, tmp: ${tmpName} };`,
          `}`,
        ].join('\n');

        let result;
        try {
          result = evalDecoder(src, '__run__', { timeout: 3000 })();
        } catch (err) {
          ctx.log(`decode-charcode-loop: 沙箱执行失败(${srcName}): ${/** @type {Error} */ (err).message}`);
          skipped++;
          return;
        }
        // 纯整数运算保证:acc 为串、idx/tmp 为安全整数(否则说明匹配漏了,保守跳过)。
        if (
          typeof result?.acc !== 'string' ||
          !Number.isInteger(result.idx) ||
          !Number.isInteger(result.tmp) || Object.is(result.tmp, -0)
        ) { skipped++; return; }

        path.replaceWithMultiple([
          t.expressionStatement(t.assignmentExpression('=', t.identifier(accName), t.stringLiteral(result.acc))),
          t.expressionStatement(t.assignmentExpression('=', t.identifier(idxName), t.numericLiteral(result.idx))),
          t.expressionStatement(t.assignmentExpression('=', t.identifier(tmpName), t.numericLiteral(result.tmp))),
        ]);
        changed++;
      },
    });

    ctx.log(`decode-charcode-loop: 还原 ${changed} 个解码循环${skipped ? `,跳过 ${skipped}` : ''}`);
    return { changed, note: `${changed} 个 charcode 解码循环还原${skipped ? `,${skipped} 跳过` : ''}` };
  },
};
