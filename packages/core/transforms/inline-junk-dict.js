// 内联对象字典花指令,并在全部引用都内联后删除字典声明。
// 内联对象字面量花指令字典的字符串成员访问与二元/调用包装函数,全内联后删除字典声明。
//
//   var D = { "K1": function (a, b) { return a + b; }, "K2": "str" };
//   D["K1"](x, y)  ->  x + y
//   D["K2"]        ->  "str"
//
// 相比老实现的改进:
// 1. 用 Babel 作用域绑定定位字典,而非"按名字索引的全局 result_dict" ——
//    不同作用域的同名字典不会互相污染。
// 2. 形参->实参通用代换,而非写死 arguments.length==2 的二元/调用两种特例。
// 3. 安全闸门:绑定必须是常量、所有引用只作字典读;形参重复使用时实参必须无副作用。
//
// 实现要点(嵌套引用):D["ADD"](x, D["CONST"]) 这类嵌套很常见。若在 callee
// 的 MemberExpression 上就把整个调用替换掉,会把尚未访问的实参内的引用克隆走、
// 摘出树外,其 path 失效("Container is falsy")—— babel 遍历 CallExpression 时
// callee 先于 arguments,所以光靠 exit 序并不够。
// 因此按值的形态分派到不同节点处理:
//   字面量     -> MemberExpression.exit(替换自身,安全)
//   函数包装   -> CallExpression.exit(此时 callee 与实参都已处理完,拿到的是内联后的值)

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import {
  readDictEntries,
  staticKeyOf,
  isDictReadRef,
  isReturnWrapper,
  identifierCounts,
  isSimpleArg,
  substituteParams,
} from '../src/utils/junk-dict.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/**
 * 用 `D["k"]` 的 object 绑定找回对应的安全字典条目。
 * @param {any} memberPath
 * @param {Map<any, any>} dicts
 */
function resolveDict(memberPath, dicts) {
  const obj = memberPath.node.object;
  if (!t.isIdentifier(obj)) return null;
  const binding = memberPath.scope.getBinding(obj.name);
  if (!binding || !binding.path?.isVariableDeclarator?.()) return null;
  return dicts.get(binding.path.node) ?? null;
}

/**
 * 情形二:函数包装 —— 在 CallExpression 上做形参->实参代换。
 * @param {any} callPath 指向 CallExpression 的 path
 * @param {import('@babel/types').FunctionExpression} value
 * @returns {boolean} 是否成功内联
 */
function inlineWrapper(callPath, value) {
  const params = value.params;
  const args = callPath.node.arguments;
  if (args.length < params.length) return false; // 实参不足,语义会变
  if (args.some((a) => t.isSpreadElement(a))) return false;

  const retExpr = value.body.body[0].argument;

  // 形参被用了多次时,重复代入有副作用的实参会改变语义(如 g() 被调两次)。
  const counts = identifierCounts(retExpr);
  for (let i = 0; i < params.length; i++) {
    if ((counts.get(params[i].name) ?? 0) > 1 && !isSimpleArg(args[i])) return false;
  }

  /** @type {Map<string, import('@babel/types').Node>} */
  const map = new Map();
  params.forEach((p, i) => map.set(p.name, args[i]));

  // 根节点自身就是形参(如 function(a,b){return a})时直接取实参。
  let replacement;
  if (t.isIdentifier(retExpr) && map.has(retExpr.name)) {
    replacement = t.cloneNode(map.get(retExpr.name), true);
  } else {
    replacement = t.cloneNode(retExpr, true);
    substituteParams(replacement, map);
  }
  callPath.replaceWith(replacement);
  return true;
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'inline-junk-dict',
  description: '内联对象字典花指令(D["k"](x,y) -> x+y),全部内联后删除字典声明',
  idempotent: true,

  run(ast, ctx) {
    // 阶段一:筛出"安全字典"。闸门不过的整个跳过,绝不冒险。
    /** @type {Map<import('@babel/types').Node, { entries: Map<string, any>, path: any, total: number, done: number }>} */
    const dicts = new Map();
    traverse(ast, {
      VariableDeclarator(path) {
        const { id, init } = path.node;
        if (!t.isIdentifier(id) || !t.isObjectExpression(init)) return;
        const entries = readDictEntries(init);
        if (!entries) return;

        const binding = path.scope.getBinding(id.name);
        if (!binding || !binding.constant) return; // 被重新赋值过,不安全
        const refs = binding.referencePaths;
        if (refs.length === 0) return;
        // 只要有一个引用不是"当字典读",就整个放弃(可能被传参/返回,内联会改语义)。
        if (!refs.every((r) => isDictReadRef(r))) return;

        dicts.set(path.node, { entries, path, total: refs.length, done: 0 });
      },
    });
    if (dicts.size === 0) return { changed: 0 };

    // 阶段二:按值的形态分派 —— 字面量在 MemberExpression 上换,函数包装在 CallExpression 上换。
    let changed = 0;
    traverse(ast, {
      MemberExpression: {
        exit(path) {
          const entry = resolveDict(path, dicts);
          if (!entry) return;
          const key = staticKeyOf(path.node);
          if (key == null) return; // 动态键,无法静态内联
          const value = entry.entries.get(key);
          if (!value || isReturnWrapper(value)) return; // 函数包装留给 CallExpression 处理
          path.replaceWith(t.cloneNode(value, true));
          entry.done++;
          changed++;
        },
      },
      CallExpression: {
        exit(path) {
          const callee = path.node.callee;
          if (!t.isMemberExpression(callee)) return;
          const calleePath = path.get('callee');
          const entry = resolveDict(calleePath, dicts);
          if (!entry) return;
          const key = staticKeyOf(callee);
          if (key == null) return;
          const value = entry.entries.get(key);
          if (!value || !isReturnWrapper(value)) return;
          if (inlineWrapper(path, value)) {
            entry.done++;
            changed++;
          }
        },
      },
    });

    // 阶段三:引用已全部内联的字典,其声明成为死代码 —— 删除。
    let removed = 0;
    for (const entry of dicts.values()) {
      if (entry.done === entry.total && !entry.path.removed) {
        entry.path.remove();
        removed++;
      }
    }

    ctx.log(`inline-junk-dict: 内联 ${changed} 处,删除 ${removed} 个字典声明`);
    return { changed, note: `${changed} refs inlined, ${removed} dicts removed` };
  },
};
