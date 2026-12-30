// 别名传播:把 `var x = <解码器名>` 里的 x 也纳入解码器名单,写入 ctx.decoderNames。
// 自动传播字符串解码器函数别名(var alias = decoder)并写入 ctx.decoderNames。
//
// 本 transform 不改 AST,只填充 ctx —— 供 decode-string-array 等下游消费。
// decode-string-array 内部也会做一次别名传播,所以本步是可选的显式化/可观察化手段。

import { locateStringArrayCluster, collectDecoderAliases } from '../src/utils/decoder.js';

/** @type {import('../../../types').Transform} */
export default {
  name: 'resolve-decoder-aliases',
  description: '自动传播解码器别名(var x = decoder),写入 ctx.decoderNames',
  idempotent: true,

  detect(ast, ctx) {
    // 已有种子就适用;否则尝试从字符串数组簇里定位主解码器作种子。
    if (ctx.decoderNames.length > 0) return {};
    const cluster = locateStringArrayCluster(ast);
    if (!cluster) return null;
    return { seed: cluster.decoderFnName };
  },

  run(ast, ctx, options) {
    const seeds = new Set(ctx.decoderNames);
    if (options.seed) seeds.add(/** @type {string} */ (options.seed));
    if (seeds.size === 0) {
      ctx.log('resolve-decoder-aliases: 无种子解码器名,跳过');
      return { changed: 0 };
    }

    const before = new Set(ctx.decoderNames);
    const aliases = collectDecoderAliases(ast, [...seeds]);
    const merged = new Set([...seeds, ...aliases]);
    ctx.decoderNames = [...merged];

    const added = ctx.decoderNames.filter((n) => !before.has(n)).length;
    ctx.log(`resolve-decoder-aliases: 种子 ${seeds.size} 个,新增别名 ${aliases.length} 个`);
    return { changed: added, note: `${ctx.decoderNames.length} decoders total` };
  },
};
