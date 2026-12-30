// 整簇 DCE:decode-string-array 把全部解码调用替换成字面量后,字符串数组 + 解码器 + 轮转
// 就成了死代码。但它们**互相引用形成自包含环**(解码器引用自身与数组、轮转引用两者),
// 通用的"删无引用绑定"清不掉 —— 解码器因自引用永远"被引用"。
//
// 正确判据:decode 已定位过整个簇,故确切知道是哪些节点。安全条件 ——
//   数组名与解码器名的**全部引用都落在 {数组声明, 解码器, 轮转, 已死别名} 这个可删集内部**;
//   若无任何外部引用,整簇即死,可整体删除。
// 只要还有一处外部使用(如未能静态解出的动态调用),就整簇保留 —— 正确性优先于彻底性。
//
// 家族无关:fn-wrapped 与 bare-var 两种解码器簇形态一视同仁。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { locateStringArrayCluster } from '../src/utils/decoder.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/**
 * 语句(含嵌套)里是否有一个"轮转 IIFE":callee 是函数表达式、且实参含数组/解码器名。
 * 必须精确到这种形态 —— 普通载荷调用 `decoder(dynIdx)` 的 callee 是标识符,不会命中,
 * 于是它对解码器的引用会被正确判为"外部引用"从而阻止删除(正确性优先)。
 * 覆盖两种包裹:`(function(){})(arr,N)` 与 `if(function(){}(arr,..),arr){...}`。
 */
function hasRotationIife(node, names) {
  let hit = false;
  const walk = (n) => {
    if (hit || !n || typeof n.type !== 'string') return;
    if (
      t.isCallExpression(n) &&
      (t.isFunctionExpression(n.callee) || t.isArrowFunctionExpression(n.callee)) &&
      n.arguments.some((a) => t.isIdentifier(a) && names.has(a.name))
    ) {
      hit = true;
      return;
    }
    for (const key of t.VISITOR_KEYS[n.type] ?? []) {
      const c = n[key];
      if (Array.isArray(c)) c.forEach(walk);
      else walk(c);
    }
  };
  walk(node);
  return hit;
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'drop-decoder-cluster',
  description: '解码调用全部替换后,整体删除自包含的字符串数组解码器簇(数组+解码器+轮转+死别名)',
  idempotent: true,

  detect(ast, ctx) {
    return locateStringArrayCluster(ast) ? {} : null;
  },

  run(ast, ctx) {
    const cluster = locateStringArrayCluster(ast);
    if (!cluster) return { changed: 0 };
    const arrayName = cluster.arrayFnName;
    const decoderName = cluster.decoderFnName;

    // 取 Program 作用域(重新 crawl 保证引用信息最新)。
    /** @type {any} */
    let programPath = null;
    traverse(ast, {
      Program(p) {
        programPath = p;
        p.stop();
      },
    });
    if (!programPath) return { changed: 0 };
    programPath.scope.crawl();

    const bArr = programPath.scope.getBinding(arrayName);
    const bDec = programPath.scope.getBinding(decoderName);
    if (!bArr || !bDec) return { changed: 0 };

    const names = new Set([arrayName, decoderName]);

    // 可删集(path):数组绑定、解码器绑定、轮转语句、已死别名声明。
    /** @type {any[]} */
    const removePaths = [bArr.path, bDec.path];
    /** @type {Set<import('@babel/types').Node>} */
    const removeNodes = new Set([bArr.path.node, bDec.path.node]);

    // 轮转:顶层非声明语句(IIFE / if 自校验)引用了这些名字。
    const bodyPaths = programPath.get('body');
    for (const stmtPath of bodyPaths) {
      const node = stmtPath.node;
      if (removeNodes.has(node)) continue;
      if (t.isFunctionDeclaration(node) || t.isVariableDeclaration(node)) continue; // 声明另行处理
      if (hasRotationIife(node, names)) {
        removePaths.push(stmtPath);
        removeNodes.add(node);
      }
    }

    // 已死别名:var x = <arrayName|decoderName>,且 x 自身已无引用。
    traverse(ast, {
      VariableDeclarator(p) {
        const { id, init } = p.node;
        if (!t.isIdentifier(id) || !t.isIdentifier(init) || !names.has(init.name)) return;
        const b = p.scope.getBinding(id.name);
        if (b && b.referencePaths.length === 0) {
          removePaths.push(p);
          removeNodes.add(p.node);
        }
      },
    });

    // 安全检查:数组名与解码器名的每一处引用都必须落在可删集内部。
    const contained = (refPath) => !!refPath.findParent((pp) => removeNodes.has(pp.node)) || removeNodes.has(refPath.node);
    const allRefs = [...bArr.referencePaths, ...bDec.referencePaths];
    for (const ref of allRefs) {
      if (!contained(ref)) {
        ctx.log(`drop-decoder-cluster: ${arrayName}/${decoderName} 仍有外部引用(如未静态解出的动态调用),整簇保留`);
        return { changed: 0 };
      }
    }

    // 全部内部引用 → 整簇死。删除。
    let removed = 0;
    for (const p of removePaths) {
      if (!p.removed) {
        p.remove();
        removed++;
      }
    }
    ctx.log(`drop-decoder-cluster: 删除死簇 ${removed} 个节点(数组 ${arrayName} + 解码器 ${decoderName} + 轮转/别名)`);
    return { changed: removed, note: `removed ${removed} cluster nodes` };
  },
};
