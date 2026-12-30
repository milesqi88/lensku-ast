// 定位"字符串数组解码器簇",供 decode-string-array 与 resolve-decoder-aliases 共享。
//
// 支持两种家族形态,都归一到同一契约(三段源码 → 沙箱按序执行 → 拿回可调用的解码器):
//
// A) fn-wrapped:数组包在 getter 函数里
//   1) 数组函数:  function A() { var arr = ["..",".."]; A = function(){return arr}; return A(); }
//   2) 解码器:    function D(i, k) { var a = A(); D = function(i,k){ i = i - 0x141; return a[i]; }; return D(i,k); }
//   3) 轮转 IIFE:  (function(f, n){ while(true){ try{...parseInt...}catch{...} } })(A, 0x6fed9);
//
// B) bare-var:数组是裸 var,解码器做 base64+RC4 等带 key 解码
//   1) 数组声明:  var _0xver='v1', _0x550c=[_0xver,'wqT..','ccK..',...];
//   2) 解码器:    function _0x56ae(idx, key){ ...atob + RC4(key)... return _0x550c[idx] 解密后 }
//   3) 轮转 IIFE:  (function(a, b){ ... }(_0x550c, 0x1234));
//
// 两者关键差别:B 的数组不包在函数里(整条 var 声明要一起搬进沙箱,因首元素引用版本变量),
// 解码器带 key 参数做 RC4。但沙箱求值法对两者一视同仁 —— 不重实现 RC4,直接跑真实解码器。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { generateCode } from './ast.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** 判定一个数组是否"大且以字符串为主"(字符串数组特征)。 */
function isStringArrayLiteral(node, minLen = 20) {
  if (!t.isArrayExpression(node)) return false;
  if (node.elements.length < minLen) return false;
  let strings = 0;
  for (const el of node.elements) {
    if (t.isStringLiteral(el)) strings++;
  }
  return strings / node.elements.length > 0.8;
}

/**
 * @typedef {{
 *   arrayFnName: string,
 *   decoderFnName: string,
 *   arrayFnCode: string,
 *   decoderFnCode: string,
 *   rotationCode: string,
 *   family: 'fn-wrapped' | 'bare-var',
 * }} Cluster
 */

/**
 * 在 AST 里定位字符串数组解码器簇。先试 fn-wrapped 形态,再试 bare-var 形态。
 *
 * 部分 bare-var 解码器带反美化自卫:用正则检测自身某方法的 toString 是否为紧凑(minified)形态,
 * 美化过就走 degenerate 分支自爆。应对办法不是"切原文"(原文可能本就已被格式化),
 * 而是**用 compact 生成**把簇重新压成单行 —— 无论原文压没压过,
 * 生成出的紧凑形态都能满足自卫的正则。见 locateBareVarCluster。
 *
 * @param {import('@babel/types').File} ast
 * @returns {Cluster | null}
 */
export function locateStringArrayCluster(ast) {
  return locateFnWrappedCluster(ast) ?? locateBareVarCluster(ast);
}

/** 找一个引用了 arrayName 的顶层轮转 IIFE `(function(...){...})(arrayName, N)`。 */
function findRotation(ast, arrayName) {
  /** @type {import('@babel/types').Node | null} */
  let rotation = null;
  traverse(ast, {
    ExpressionStatement(path) {
      if (rotation) return;
      const expr = path.node.expression;
      if (!t.isCallExpression(expr)) return;
      if (!t.isFunctionExpression(expr.callee)) return;
      if (expr.arguments.some((a) => t.isIdentifier(a, { name: arrayName }))) {
        rotation = path.node;
        path.stop();
      }
    },
  });
  return rotation;
}

/**
 * 精确找"洗牌 IIFE":callee 是函数表达式、体内有 push+shift 洗牌循环、且引用了簇名。
 * 只返回这个 CallExpression 节点本身 —— 不能连带外层语句,因为部分混淆器常把
 * 洗牌 IIFE 用逗号和**整段载荷**串成一个巨大的 SequenceExpression;若把整条语句搬进沙箱,
 * 载荷会引用 window/XHR 等在空沙箱里报错,洗牌的 try/catch 便无限重试 → 超时。
 * @param {import('@babel/types').File} ast
 * @param {string} arrayName
 * @param {string} decoderName
 */
function findShuffleIife(ast, arrayName, decoderName) {
  /** @type {import('@babel/types').Node | null} */
  let found = null;
  traverse(ast, {
    CallExpression(path) {
      if (found) return;
      const callee = path.node.callee;
      if (!t.isFunctionExpression(callee) && !t.isArrowFunctionExpression(callee)) return;

      const argRefsArray = path.node.arguments.some((a) => t.isIdentifier(a, { name: arrayName }));
      let hasPush = false;
      let hasShift = false;
      let refsCluster = false;
      walkNodes(callee.body, (n) => {
        if (t.isStringLiteral(n)) {
          if (n.value === 'push') hasPush = true;
          if (n.value === 'shift') hasShift = true;
        }
        if (t.isMemberExpression(n) && t.isIdentifier(n.property)) {
          if (n.property.name === 'push') hasPush = true;
          if (n.property.name === 'shift') hasShift = true;
        }
        if (t.isIdentifier(n) && (n.name === arrayName || n.name === decoderName)) refsCluster = true;
      });
      if ((argRefsArray || refsCluster) && hasPush && hasShift) {
        found = path.node;
        path.stop();
      }
    },
  });
  return found;
}

/** 形态 A:fn-wrapped —— 数组包在 getter 函数里。 */
function locateFnWrappedCluster(ast) {
  /** @type {import('@babel/types').FunctionDeclaration | null} */
  let arrayFn = null;
  traverse(ast, {
    FunctionDeclaration(path) {
      if (arrayFn || !path.node.id) return;
      for (const stmt of path.node.body.body) {
        if (!t.isVariableDeclaration(stmt)) continue;
        for (const decl of stmt.declarations) {
          if (decl.init && isStringArrayLiteral(decl.init)) {
            arrayFn = path.node;
            path.stop();
            return;
          }
        }
      }
    },
  });
  if (!arrayFn) return null;
  const arrayFnName = arrayFn.id.name;

  // 解码器:另一个函数,体内调用了 arrayFnName()。
  /** @type {import('@babel/types').FunctionDeclaration | null} */
  let decoderFn = null;
  traverse(ast, {
    FunctionDeclaration(path) {
      if (decoderFn || !path.node.id || path.node.id.name === arrayFnName) return;
      let calls = false;
      path.traverse({
        CallExpression(inner) {
          if (t.isIdentifier(inner.node.callee, { name: arrayFnName })) calls = true;
        },
      });
      if (calls) {
        decoderFn = path.node;
        path.stop();
      }
    },
  });
  if (!decoderFn) return null;

  const rotation = findRotation(ast, arrayFnName);
  return {
    family: 'fn-wrapped',
    arrayFnName,
    decoderFnName: decoderFn.id.name,
    arrayFnCode: generateCode(arrayFn),
    decoderFnCode: generateCode(decoderFn),
    rotationCode: rotation ? generateCode(rotation) : '',
  };
}

/**
 * 形态 B:bare-var —— 数组是裸 var,解码器带 key 解码。
 * 在 Program 顶层三件(数组声明 / 中间洗牌语句 / 解码器)一律按原文切片,
 * 三件(数组声明 / 解码器 / 洗牌 IIFE)一律用 **compact 生成**(单行紧凑),
 * 以满足解码器反美化自卫的 toString 正则 —— 无论原文是否已被格式化都成立。
 * @param {import('@babel/types').File} ast
 */
function locateBareVarCluster(ast) {
  const body = ast.program.body;
  const compact = (node) => generateCode(node, { compact: true });

  // 1) 数组声明:顶层某条 var 声明里有一个大字符串数组。
  let arrayIdx = -1;
  let arrayVarName = null;
  for (let i = 0; i < body.length; i++) {
    const stmt = body[i];
    if (!t.isVariableDeclaration(stmt)) continue;
    const decl = stmt.declarations.find((d) => t.isIdentifier(d.id) && d.init && isStringArrayLiteral(d.init));
    if (decl) {
      arrayIdx = i;
      arrayVarName = decl.id.name;
      break;
    }
  }
  if (arrayIdx === -1) return null;

  // 2) 解码器:顶层的一个"带形参、体内以成员方式引用数组变量"的函数。三种绑定形态:
  //    - function D(idx,key){...}              (函数声明)
  //    - var D = function(idx,key){...}         (函数表达式绑定 var,ajax)
  //    - var D = (idx,key)=>{...}               (箭头,少见)
  //   解码器整条语句一起切原文(带反美化自卫,必须原文求值)。
  let decoderName = null;
  let decoderStmt = null;
  const refsArrayMember = (node) => {
    let hit = false;
    walkNodes(node, (n) => {
      if (t.isMemberExpression(n) && t.isIdentifier(n.object, { name: arrayVarName })) hit = true;
    });
    return hit;
  };
  const isFnWithParams = (n) =>
    (t.isFunctionExpression(n) || t.isArrowFunctionExpression(n)) && n.params.length > 0;
  for (let i = 0; i < body.length; i++) {
    const stmt = body[i];
    if (t.isFunctionDeclaration(stmt) && stmt.id && stmt.params.length > 0 && refsArrayMember(stmt)) {
      decoderName = stmt.id.name;
      decoderStmt = stmt;
      break;
    }
    if (t.isVariableDeclaration(stmt)) {
      const d = stmt.declarations.find(
        (d) => t.isIdentifier(d.id) && d.init && isFnWithParams(d.init) && refsArrayMember(d.init),
      );
      if (d) {
        decoderName = d.id.name;
        decoderStmt = stmt; // 整条 var 声明,便于沙箱里可被按名调用
        break;
      }
    }
  }
  if (!decoderName) return null;

  // 3) 洗牌 IIFE:精确抽取那个 push/shift 洗牌自执行函数本身(不连带外层巨型 SequenceExpression)。
  // 裸 CallExpression(callee 为函数表达式)单独 compact 生成时不带分组括号,直接当语句会被解析成
  // "匿名函数声明"报错 —— 显式用 `;(...)` 包成合法表达式语句(前缀 `;` 兼防 ASI 粘连)。
  const shuffle = findShuffleIife(ast, arrayVarName, decoderName);
  const rotationCode = shuffle ? `;(${compact(shuffle)});` : '';

  return {
    family: 'bare-var',
    arrayFnName: arrayVarName,
    decoderFnName: decoderName,
    arrayFnCode: compact(body[arrayIdx]),
    decoderFnCode: compact(decoderStmt),
    rotationCode,
  };
}

/** 非破坏性递归遍历(不改 .parent 指针,不需 Program 根)。 */
function walkNodes(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) walkNodes(c, visit);
    } else {
      walkNodes(child, visit);
    }
  }
}

/**
 * 别名传播:找出 `var x = <已知解码器名>`,把 x 也算作解码器,直到不动点。
 * @param {import('@babel/types').File} ast
 * @param {string[]} seedNames  已知解码器名(会被读取,不修改)
 * @returns {string[]}  新发现的别名(不含 seed)
 */
export function collectDecoderAliases(ast, seedNames) {
  const known = new Set(seedNames);
  const found = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    traverse(ast, {
      VariableDeclarator(path) {
        const { id, init } = path.node;
        if (!t.isIdentifier(id) || !t.isIdentifier(init)) return;
        if (known.has(init.name) && !known.has(id.name)) {
          known.add(id.name);
          found.add(id.name);
          grew = true;
        }
      },
    });
  }
  return [...found];
}
