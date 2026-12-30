// 扫描花指令字典,写入 ctx.junkDicts 供观测(CLI 的 inspect / 后续 pass 参考)。
// 收集对象字面量花指令字典至 ctx.junkDicts(只读收集,不删除声明)。
//
// 本 transform 不改 AST,只填 ctx —— 与 resolve-decoder-aliases 同样定位:
// 让"发现"可见、可检查。真正内联由 inline-junk-dict 用作用域绑定安全地做。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { readDictEntries } from '../src/utils/junk-dict.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** @type {import('../../../types').Transform} */
export default {
  name: 'collect-junk-dict',
  description: '扫描对象字典花指令,写入 ctx.junkDicts(观测用,不改 AST)',
  idempotent: true,

  run(ast, ctx) {
    /** @type {Record<string, Record<string, import('@babel/types').Node>>} */
    const dicts = {};
    let count = 0;
    traverse(ast, {
      VariableDeclarator(path) {
        const { id, init } = path.node;
        if (!t.isIdentifier(id) || !t.isObjectExpression(init)) return;
        const entries = readDictEntries(init);
        if (!entries) return;
        dicts[id.name] = Object.fromEntries(entries);
        count++;
      },
    });
    ctx.junkDicts = dicts;
    ctx.log(`collect-junk-dict: 发现 ${count} 个花指令字典`);
    return { changed: count, note: `${count} dicts` };
  },
};
