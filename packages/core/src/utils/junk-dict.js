// 对象字典花指令(flower code)的识别与代换工具。
// 供 collect-junk-dict(观测)与 inline-junk-dict(实作)共享。
//
// 典型形态:函数体开头声明一个"字典",后续所有运算都绕道它:
//   var _0x11ec8f = {
//     "SJRYJ": function (a, b) { return a + b; },   // 运算包装
//     "aDgUm": "Aqbxh",                             // 字符串常量
//     "kGbDn": function (f, x) { return f(x); }     // 调用包装
//   };
//   _0x11ec8f["SJRYJ"](x, y)  ->  x + y
//   _0x11ec8f["aDgUm"]        ->  "Aqbxh"
//
// 关键设计:不用"按名字索引的全局字典表"(同名字典会互相污染),
// 改由调用方用 Babel 作用域绑定定位;代换用"形参->实参"通用映射,
// 而非写死 arguments.length==2 的二元/调用两种特例。

import * as t from '@babel/types';

/** 值是否为可直接内联的字面量。 */
function isInlinableLiteral(node) {
  return t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node);
}

/** 值是否为"单 return 的函数包装"。 */
export function isReturnWrapper(node) {
  return (
    t.isFunctionExpression(node) &&
    node.body.body.length === 1 &&
    t.isReturnStatement(node.body.body[0]) &&
    node.body.body[0].argument != null &&
    node.params.every((p) => t.isIdentifier(p))
  );
}

/**
 * 读取一个 ObjectExpression 是否符合"花指令字典"特征,返回 key -> 值节点。
 * 特征:每个属性的键是静态的,值是字面量或单 return 函数包装。
 * @param {import('@babel/types').ObjectExpression} obj
 * @returns {Map<string, import('@babel/types').Node> | null}
 */
export function readDictEntries(obj) {
  if (!t.isObjectExpression(obj) || obj.properties.length === 0) return null;
  /** @type {Map<string, import('@babel/types').Node>} */
  const entries = new Map();
  for (const prop of obj.properties) {
    if (!t.isObjectProperty(prop) || prop.computed) return null;
    const key = t.isStringLiteral(prop.key)
      ? prop.key.value
      : t.isIdentifier(prop.key)
        ? prop.key.name
        : null;
    if (key == null) return null;
    const value = prop.value;
    if (!isInlinableLiteral(value) && !isReturnWrapper(value)) return null;
    entries.set(key, value);
  }
  return entries;
}

/**
 * 取 MemberExpression 的静态键名:X["k"] 或 X.k;动态键返回 null。
 * @param {import('@babel/types').MemberExpression} node
 */
export function staticKeyOf(node) {
  if (node.computed) return t.isStringLiteral(node.property) ? node.property.value : null;
  return t.isIdentifier(node.property) ? node.property.name : null;
}

/**
 * 该引用是否处在 `X[...]` / `X.k` 的 object 位置(即只被当字典读)。
 * 任何其它用法(传参、赋值、返回…)都意味着不能安全内联。
 * @param {any} refPath
 */
export function isDictReadRef(refPath) {
  const parent = refPath.parentPath;
  return !!parent && t.isMemberExpression(parent.node) && parent.node.object === refPath.node;
}

/**
 * 统计子树里各标识符出现次数(用于判断形参是否被重复使用)。
 * 保守起见宁可多算(多算只会导致跳过内联)。
 * @param {import('@babel/types').Node} node
 * @param {Map<string, number>} [counts]
 */
export function identifierCounts(node, counts = new Map()) {
  if (!node || typeof node.type !== 'string') return counts;
  if (t.isIdentifier(node)) counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) if (c && typeof c.type === 'string') identifierCounts(c, counts);
    } else if (child && typeof child.type === 'string') {
      identifierCounts(child, counts);
    }
  }
  return counts;
}

/** 实参是否"简单"(无副作用,可安全重复代入)。 */
export function isSimpleArg(node) {
  return t.isIdentifier(node) || t.isLiteral(node) || t.isThisExpression(node);
}

/**
 * 在克隆节点上就地把形参标识符替换为实参节点。
 * 跳过非 computed 的成员属性名与对象键名,避免把 `a.b` 里的 `b` 误换。
 * @param {import('@babel/types').Node} node
 * @param {Map<string, import('@babel/types').Node>} map
 */
export function substituteParams(node, map) {
  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    // 不碰 a.b 的 b、{b: 1} 的 b —— 它们是属性名而非变量引用。
    if (t.isMemberExpression(node) && key === 'property' && !node.computed) continue;
    if (t.isObjectProperty(node) && key === 'key' && !node.computed) continue;

    const child = node[key];
    if (Array.isArray(child)) {
      for (let i = 0; i < child.length; i++) {
        const c = child[i];
        if (!c || typeof c.type !== 'string') continue;
        if (t.isIdentifier(c) && map.has(c.name)) child[i] = t.cloneNode(map.get(c.name), true);
        else substituteParams(c, map);
      }
    } else if (child && typeof child.type === 'string') {
      if (t.isIdentifier(child) && map.has(child.name)) node[key] = t.cloneNode(map.get(child.name), true);
      else substituteParams(child, map);
    }
  }
}
