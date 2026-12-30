// 归一化字符串/数值字面量:让 \x41\x42 与 0x1f4 这类以 unicode/hex 转义写出的字面量
// 剥离字符串与数值字面量的原始转义/十六进制 extra 信息,以可读形式重新生成。
//
// 做法:把带 extra.raw 的字符串/数值字面量的 raw 清掉,交给 generator 用规范形式重写。
// 这是纯归一化,幂等且安全,可放在流水线最前面降噪。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** @type {import('../../../types').Transform} */
export default {
  name: 'normalize-string-literal',
  description: '把 \\x/\\u 转义字符串与 0x 十六进制数值字面量归一化为可读形式',
  idempotent: true,

  run(ast) {
    let changed = 0;
    traverse(ast, {
      'StringLiteral|NumericLiteral'(path) {
        const node = path.node;
        const raw = node.extra && /** @type {any} */ (node.extra).raw;
        if (typeof raw !== 'string') return;

        if (t.isStringLiteral(node)) {
          // 含 \x 或 \u 转义则清 raw,让 generator 重写为普通字符串。
          if (/\\x|\\u/i.test(raw)) {
            delete node.extra;
            changed++;
          }
        } else {
          // 十六进制/八进制数值字面量归一化为十进制。
          if (/^0[xXoObB]/.test(raw)) {
            delete node.extra;
            changed++;
          }
        }
      },
    });
    return { changed, note: `normalized ${changed} literals` };
  },
};
