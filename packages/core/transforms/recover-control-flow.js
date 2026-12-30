// 控制流平坦化还原(第一层:CFG 恢复 + 压平/结构化)。
//
// 家族无关:识别 + 转移解码由 DispatcherShape 提供(见 utils/dispatch-shape.js),本 transform
// 只驱动流程 —— 遍历该 shape 关心的节点、恢复 CFG、可选常量传播/改名、压平或结构化。
//
// options.strategy 选家族:
//   'packed-switch'(默认)—— 打包整数 + 位切片 + 嵌套 switch(含 .apply 包裹 / 三元链变体)
//   'opcode-array'          —— pc + 字节码数组 + 二分 if 树 + 相对/绝对跳
//   'simple-switch'         —— 状态即 case 标签的基础 switch 平坦化

import fs from 'node:fs';
import path from 'node:path';
import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { buildCFG, emitFlatMachine } from '../src/utils/control-flow.js';
import { buildCFG as buildCFGFromShape } from '../src/utils/dispatch-shape.js';
import { packedSwitchShape } from '../src/utils/control-flow.js';
import { opcodeArrayShape } from '../src/utils/opcode-array.js';
import { simpleSwitchShape } from '../src/utils/simple-switch.js';
import { reloop, BailError } from '../src/utils/reloop.js';
import { inlineConstantKeys } from '../src/utils/const-prop.js';
import { splitLiveRanges } from '../src/utils/live-range.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

const SHAPES = {
  'packed-switch': packedSwitchShape,
  'opcode-array': opcodeArrayShape,
  'simple-switch': simpleSwitchShape,
};

void buildCFG; // 旧的薄封装仍导出给测试用;本文件走 shape 版

/** 遍历 shape 关心的节点,对每个命中回调 (path, desc)。matchOpts 透传给 shape.match(家族私有)。 */
function eachDispatcher(ast, shape, cb, matchOpts) {
  const visitor = {};
  for (const type of shape.nodeTypes) {
    visitor[type] = (path) => {
      const desc = shape.match(path.node, path.scope, matchOpts);
      if (desc) cb(path, desc);
    };
  }
  traverse(ast, visitor);
}

/**
 * 载入外部字节码表(opcode-array 家族:表在运行时填充、不在源码里时,配方用 opcodeTable 指到纯 JSON 文件)。
 * 只解析纯数字二维数组(容忍尾逗号),不执行任何代码。相对路径按 ctx.config.dir 解析。
 * @returns {number[][] | null}
 */
function loadOpcodeTable(spec, ctx) {
  if (!spec) return null;
  if (Array.isArray(spec)) return spec; // 直接内联数组
  const base = typeof ctx?.config?.dir === 'string' ? ctx.config.dir : process.cwd();
  const file = path.isAbsolute(spec) ? spec : path.resolve(base, spec);
  const raw = fs.readFileSync(file, 'utf8');
  const json = raw.replace(/,(\s*[\]}])/g, '$1'); // 去尾逗号 → 合法 JSON(纯数据,不 eval)
  const table = JSON.parse(json);
  if (!Array.isArray(table)) throw new Error('opcodeTable 不是数组');
  return table;
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'recover-control-flow',
  description: '把平坦化状态机(打包 switch / opcode 数组)的控制流恢复成干净的单层机或结构化 if/while',
  idempotent: false,

  detect(ast) {
    for (const [strategy, shape] of Object.entries(SHAPES)) {
      let found = 0;
      eachDispatcher(ast, shape, (path, d) => {
        if (d.entryStates || shape.recoverEntries?.(d, path)) found++;
      });
      if (found > 0) return { strategy, dispatchers: found };
    }
    return null;
  },

  run(ast, ctx, options) {
    const strategy = options.strategy ?? 'packed-switch';
    const shape = SHAPES[strategy];
    if (!shape) {
      ctx.log(`recover-control-flow: 未知 strategy=${strategy},跳过`);
      return { changed: 0 };
    }
    // structure:'flat'(默认)= 压平成单层状态机;'reloop' = 再结构化成 if/while。
    // reloop 遇到无法干净结构化的形态会 bail,自动退回 flat(该 dispatcher 不损失)。
    const structure = options.structure ?? 'flat';
    // propagate:在 CFG 上跑全路径常量传播,把 `o[碎片变量]` 钉成 `o["真名"]`。
    // 默认关 —— 它只对「属性名被切碎跨块拼装」的家族有用,别的站点白跑一遍。
    const propagate = options.propagate ?? false;
    // rename:按活跃区间拆分变量名(`o` 装二十种东西 → `o_1..o_20`)。纯可读性,默认关。
    const rename = options.rename ?? false;
    // opcode-array 家族:字节码表可能在运行时填充、不在源码里,由配方 opcodeTable 指到工件。
    let matchOpts;
    try {
      const table = loadOpcodeTable(options.opcodeTable, ctx);
      if (table) matchOpts = { opcodeTable: table };
    } catch (err) {
      ctx.log(`recover-control-flow: 载入 opcodeTable 失败:${/** @type {Error} */ (err).message}`);
    }

    let changed = 0;
    let skipped = 0;
    let relooped = 0;
    let inlined = 0;
    let sites = 0;
    let webs = 0;
    let newNames = 0;
    eachDispatcher(ast, shape, (path, desc) => {
        // 初值非字面量(如 `var p = arguments[0]`)→ 从调用点回收入口;回收不到就放弃,不猜。
        if (!desc.entryStates) {
          desc.entryStates = shape.recoverEntries?.(desc, path) ?? null;
          if (!desc.entryStates) {
            ctx.log(`recover-control-flow: ${desc.stateVar} 入口无法枚举,跳过`);
            skipped++;
            return;
          }
        }

        let cfg;
        try {
          cfg = buildCFGFromShape(shape, desc);
        } catch (err) {
          ctx.log(`recover-control-flow: ${desc.stateVar} 恢复抛错: ${/** @type {Error} */ (err).message}`);
          skipped++;
          return;
        }
        // 无法静态恢复(选择子求值失败 / 转移非静态)——保持原样,不猜。
        if (!cfg) {
          skipped++;
          return;
        }
        // 家族特定守卫(如 packed-switch 的「块引用选择子」)。
        const reject = shape.guard?.(cfg, desc);
        if (reject) {
          ctx.log(`recover-control-flow: ${desc.stateVar} ${reject},跳过`);
          skipped++;
          return;
        }

        if (propagate) {
          const r = inlineConstantKeys(cfg);
          inlined += r.rewritten;
          sites += r.sites;
        }

        if (rename) {
          // 在 CFG 之外还有引用的名字不能拆 —— 循环之后的代码可能还读它。
          const outside = new Set();
          const fnPath = path.getFunctionParent();
          if (fnPath) {
            fnPath.traverse({
              Identifier(ip) {
                for (let q = ip; q; q = q.parentPath) if (q.node === path.node) return;
                outside.add(ip.node.name);
              },
            });
          }
          const r = splitLiveRanges(cfg, { skip: outside });
          webs += r.webs;
          newNames += r.added.length;
          if (r.added.length && cfg.initDecl) {
            // 新名字必须补进声明,否则会变成隐式全局
            cfg.initDecl = t.cloneNode(cfg.initDecl, true);
            for (const n of r.added) cfg.initDecl.declarations.push(t.variableDeclarator(t.identifier(n)));
            desc.initDecl = cfg.initDecl;
          }
        }

        let emitted = null;
        if (structure === 'reloop') {
          try {
            emitted = reloop(cfg);
            // reloop 不再需要状态变量,但 initDecl 里的**其余**声明符必须保住 —— 混淆器常把
            // 几千个临时变量塞在那条 init 里,丢了会从函数级 var 变成隐式全局。
            // opcode 家族的子函数 pc 是形参、无 initDecl,此处自然跳过。
            const rest = (desc.initDecl?.declarations ?? []).filter(
              (d) => !t.isIdentifier(d.id, { name: desc.stateVar }),
            );
            if (rest.length) {
              emitted = [t.variableDeclaration(desc.initDecl.kind, rest.map((d) => t.cloneNode(d, true))), ...emitted];
            }
            relooped++;
          } catch (err) {
            if (!(err instanceof BailError)) throw err;
            ctx.log(`recover-control-flow: ${desc.stateVar} relooper bail(${err.message}),退回 flat`);
          }
        }
        if (!emitted) emitted = emitFlatMachine(cfg);

        path.replaceWithMultiple(emitted);
        changed++;
        ctx.log(
          `recover-control-flow: ${desc.stateVar} ${
            structure === 'reloop' && emitted !== null && relooped ? 'reloop' : '压平'
          } ${cfg.blocks.size} 块 (入口 ${desc.entryStates.length} 个)`,
        );
    }, matchOpts);

    return {
      changed,
      note: `${changed} 个 dispatcher 处理${relooped ? `(${relooped} 个 reloop)` : ''}${
        propagate ? `,常量属性名钉回 ${inlined}/${sites} 处` : ''
      }${rename ? `,活跃区间拆出 ${newNames} 个新名(共 ${webs} 个 web)` : ''}${
        skipped ? `,${skipped} 个跳过` : ''
      }`,
    };
  },
};
