// DispatcherShape:控制流平坦化「派发器」的家族接口。
//
// 家族边界落在**识别 + 转移解码**上,而**结构化 + 分析 + 验证是通用的**。
// 本文件把前者切成一个接口,每个家族填一份;后者(可达性 BFS → reloop → 常量传播 …)
// 只调这个接口的钩子,不认识任何具体家族。
//
// ── 接口契约 ────────────────────────────────────────────────────────────
// 一个 shape 实现下面几个钩子(全部**纯静态、不执行用户数据**;拿不准一律返回 null,绝不猜):
//
//   name: string
//     家族名,诊断用。
//
//   match(node) -> desc | null
//     判定 node 是不是本家族的派发器。是则返回描述符 desc(抽出状态变量、派发结构、
//     字节码表、入口初值等原始零件);否则 null。desc 的形状由各家族自己定,只要下面的
//     钩子认得。约定 desc 至少带:{ stateVar, entryStates|null, initNode, initDecl, test }。
//
//   recoverEntries(desc, path) -> number[] | null   (可选)
//     desc.entryStates 为 null 时(初值非字面量,如 `p = arguments[0]`),从调用点回收入口。
//     回收不到就返回 null —— 少一个入口会漏块,宁可整体放弃也不猜默认值。
//
//   prepare(desc) -> ctx | null                      (可选)
//     每个 desc 建一次的预备工作(如把选择子解码沙箱化)。失败返回 null → 放弃该派发器。
//     没有预备就省略,ctx 记为 undefined。
//
//   leafAt(ctx, desc, state) -> stmts[] | null
//     给定状态,解出「该状态要执行的基本块语句序列」。内部做选择子解码 + 导航到叶子
//     (穿透嵌套 switch / 包裹层 / 三元链 / 二分 if 树,随家族而定)。解不出返回 null。
//
//   successors(desc, stmts, state) -> number[] | null
//     从块语句解析「后继状态列表」。绝对赋值(`p = 12`)、相对增量(`pc += 3`)、
//     条件分叉都在这里处理。空数组 = 终止块;null = 转移非静态,放弃整个派发器。
//
// buildCFG(shape, desc) 用这些钩子做可达性 BFS,产出 reloop 能吃的 CFG。

/**
 * @typedef {object} DispatcherShape
 * @property {string} name
 * @property {(node: any) => any} match
 * @property {(desc: any, path: any) => number[] | null} [recoverEntries]
 * @property {(desc: any) => any} [prepare]
 * @property {(ctx: any, desc: any, state: number) => any[] | null} leafAt
 * @property {(desc: any, stmts: any[], state: number) => number[] | null} successors
 */

/**
 * @typedef {object} CFG
 * @property {Map<number, { stmts: any[], successors: number[] }>} blocks
 * @property {number[]} entryStates
 * @property {import('@babel/types').Expression} initNode
 * @property {import('@babel/types').VariableDeclaration} [initDecl]
 * @property {string} stateVar
 * @property {import('@babel/types').Expression} test
 */

/**
 * 家族无关的 CFG 恢复:从入口做可达性 BFS,逐块解叶子 + 解后继。
 * 任一环节 shape 钩子返回 null(解不出 / 转移非静态)则整体返回 null,派发器保持原样 —— 不猜。
 *
 * @param {DispatcherShape} shape
 * @param {any} desc  shape.match 产出的描述符(entryStates 须已就绪)
 * @returns {CFG | null}
 */
export function buildCFG(shape, desc) {
  if (!desc || !desc.entryStates || desc.entryStates.length === 0) return null; // 入口未知 → 不猜

  let ctx;
  if (shape.prepare) {
    try {
      ctx = shape.prepare(desc);
    } catch {
      return null;
    }
    if (ctx === null) return null;
  }

  /** @type {Map<number, { stmts: any[], successors: number[] }>} */
  const blocks = new Map();
  const seen = new Set();
  const queue = [...desc.entryStates];
  while (queue.length) {
    const state = queue.shift();
    if (seen.has(state)) continue;
    seen.add(state);

    const stmts = shape.leafAt(ctx, desc, state);
    if (!stmts) return null;
    const successors = shape.successors(desc, stmts, state);
    if (successors === null) return null;

    blocks.set(state, { stmts, successors });
    for (const nx of successors) if (!seen.has(nx)) queue.push(nx);
  }

  return {
    blocks,
    entryStates: desc.entryStates,
    initNode: desc.initNode,
    initDecl: desc.initDecl,
    stateVar: desc.stateVar,
    test: desc.test,
  };
}
