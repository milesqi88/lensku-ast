// 定位字符串数组解码器簇,在沙箱里求值,把 decoder(0xNN[, k]) 调用替换为字面量。
// 自动定位字符串数组与解码器,通过别名传播覆盖全部别名调用,并在沙箱求值后替换回字面量。
// 别名(var x = decoder)自动传播 —— 彻底取代那 2026 条手抄名单。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { locateStringArrayCluster, collectDecoderAliases } from '../src/utils/decoder.js';
import { evalDecoder } from '../src/sandbox.js';
import { literalValue } from '../src/utils/ast.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** @type {import('../../../types').Transform} */
export default {
  name: 'decode-string-array',
  description: '定位并沙箱求值字符串数组解码器,把 decoder(idx) 调用替换为字符串字面量',
  idempotent: false,

  detect(ast) {
    const cluster = locateStringArrayCluster(ast);
    if (!cluster) return null;
    return { decoder: cluster.decoderFnName, arrayFn: cluster.arrayFnName };
  },

  run(ast, ctx, options) {
    const cluster = locateStringArrayCluster(ast);
    if (!cluster) {
      ctx.log('decode-string-array: 未定位到字符串数组解码器簇');
      return { changed: 0 };
    }

    // 允许 options.decoder 覆盖探测结果(L1 差异兜底)。
    const decoderName = /** @type {string} */ (options.decoder) || cluster.decoderFnName;

    // 在沙箱里拼装并求值解码器簇。bare-var 家族的三段代码已由定位器 compact 生成,
    // 满足带 toString 紧凑性自检解码器的要求(无需依赖原始输入的格式)。
    const source = [cluster.arrayFnCode, cluster.decoderFnCode, cluster.rotationCode].join('\n');
    let decode;
    try {
      decode = evalDecoder(source, decoderName, { timeout: 8000 });
    } catch (err) {
      ctx.log(`decode-string-array: ${/** @type {Error} */ (err).message}`);
      return { changed: 0 };
    }

    // 收集所有解码器名字:主名 + 别名传播。
    const names = new Set([decoderName]);
    for (const alias of collectDecoderAliases(ast, [decoderName])) names.add(alias);
    // 写回 ctx,供后续 pass / inspect 使用。
    ctx.decoderNames = [...names];

    let changed = 0;
    traverse(ast, {
      CallExpression(path) {
        const callee = path.node.callee;
        if (!t.isIdentifier(callee) || !names.has(callee.name)) return;

        // 所有实参必须是字面量,否则跳过(无法静态求值)。
        const args = [];
        for (const arg of path.node.arguments) {
          const lv = literalValue(arg);
          if (!lv.ok) return;
          args.push(lv.value);
        }

        let result;
        try {
          result = decode(...args);
        } catch {
          return;
        }
        if (typeof result !== 'string') return;

        path.replaceWith(t.stringLiteral(result));
        changed++;
      },
    });

    ctx.log(`decode-string-array: 解码器 ${decoderName}(别名 ${names.size - 1} 个),替换 ${changed} 处调用`);
    return { changed, note: `decoder=${decoderName}, +${names.size - 1} aliases, ${changed} calls` };
  },
};
