// opcode-array 家族的性质测试:随机 opcode 机器,恢复前后**逐步可执行等价**。
//
// 单测覆盖想得到的形态;恢复错一个 pc 相对跳、导航错一个 if 树分支,都是随机机器最容易撞出的。
// 用确定性 PRNG(可复现)+ 注入步数守卫(两侧计数一致 → 保证终止且公平比对)。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as t from '@babel/types';
import _traverse from '@babel/traverse';
import { parseCode, generateCode } from '../packages/core/index.js';
import { buildCFG } from '../packages/core/src/utils/dispatch-shape.js';
import { matchOpcodeDispatcher, recoverOpcodeEntries, opcodeArrayShape } from '../packages/core/src/utils/opcode-array.js';
import { emitFlatMachine } from '../packages/core/src/utils/control-flow.js';
import { reloop } from '../packages/core/src/utils/reloop.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** 每个 op 的叶子:守卫 + 动作 + 转移。守卫用注入的 STEPS,保证两侧同步终止。 */
function opLeaf(rng, i, K) {
  const ri = (n) => Math.floor(rng() * n);
  const guard = 'if (++STEPS > 300) { return OUT; }';
  const k = 1 + ri(9);
  const act = (() => {
    const r = rng();
    if (r < 0.35) return `acc = (acc + ${k}) % 100003;`;
    if (r < 0.6) return `acc = (acc * 31 + ${k}) % 100003;`;
    return 'OUT.push(acc);';
  })();
  // 转移:回跳(acc 单调变化 → 有界)、前跳、绝对跳(跳回/跳到任意状态)、越界跳(→ halt)、
  // 条件跳、直落。目标夹在 [0,K);偶尔取 K(越界 = 指令耗尽,native 靠 while 边界自然退出,
  // 恢复侧靠「越界目标 = 终止块」—— 两侧都在同一步 halt,acc 轨迹一致)。
  const clamp = (x) => Math.max(0, Math.min(K - 1, x));
  const r = rng();
  let trans;
  if (i === K - 1) {
    trans = 'return OUT;'; // 末 op 必终止,兜底防跑飞
  } else if (r < 0.35) {
    trans = ''; // 直落 → pc+1
  } else if (r < 0.5) {
    const target = clamp(ri(K));
    trans = `pc += ${target - (i + 1)};`; // 相对跳
  } else if (r < 0.65) {
    trans = `pc = ${clamp(ri(K))};`; // 绝对跳(跳回循环头/任意状态)
  } else if (r < 0.72) {
    trans = `pc += ${K - (i + 1)};`; // 越界跳:目标 = K(表尾之外)→ halt
  } else if (r < 0.85) {
    const a = clamp(ri(K));
    const b = clamp(ri(K));
    // 条件跳:一支相对、一支绝对,混着测
    trans = `if (acc % 2 === 0) { pc += ${a - (i + 1)}; } else { pc = ${b}; }`;
  } else {
    trans = 'return OUT;';
  }
  return `${guard} ${act} ${trans}`;
}

/** 生成一台随机 opcode 机器(源码 body)。派发用嵌套二分 if 树。 */
function randomMachine(seed) {
  const rng = mulberry32(seed);
  const K = 4 + Math.floor(rng() * 10);
  const leaves = [];
  for (let i = 0; i < K; i++) leaves.push(opLeaf(rng, i, K));
  // opcode 表 = [0..K-1]:op 值 = pc 位置,于是叶子里按 i 算的相对跳与实际位置一致。
  // (打乱会让「值」与「位置」错位、把测试机器本身写错;shape 不关心表内容,identity 表
  //  同样覆盖 if 树导航 + 相对跳 + 条件分叉。)
  const order = [...Array(K).keys()];

  // 嵌套二分 if 树:对 [lo,hi) 递归 `if (op < mid) {…} else {…}`,叶子是单个 op 值。
  const tree = (lo, hi) => {
    if (hi - lo === 1) return leaves[lo];
    const mid = lo + Math.floor((hi - lo) / 2);
    return `if (op < ${mid}) { ${tree(lo, mid)} } else { ${tree(mid, hi)} }`;
  };
  const dispatch = tree(0, K);
  return {
    K,
    body: `
      var pc = 0, arr = [${order.join(', ')}], op, acc = 1;
      while (1) { op = arr[pc++]; ${dispatch} }`,
  };
}

function recover(bodySrc) {
  const ast = parseCode(`function _m(){ ${bodySrc} }`);
  let desc = null;
  let path = null;
  traverse(ast, {
    'WhileStatement|ForStatement'(p) {
      if (desc) return;
      const d = matchOpcodeDispatcher(p.node, p.scope);
      if (d) { desc = d; path = p; p.stop(); }
    },
  });
  if (!desc) return null;
  desc.entryStates = recoverOpcodeEntries(desc, path);
  return buildCFG(opcodeArrayShape, desc);
}

/** 原始 opcode 机器跑出轨迹(JSON)。 */
function runNative(body) {
  // native 跑时把 `while (1)` 换成带边界的 `while (pc >= 0 && pc < arr.length)`:pc 越界时
  // 自然退出循环 → return OUT。这对应恢复侧「越界目标 = 终止块」的语义,两侧同步 halt。
  // recover() 用的是原始 `while (1)` 形态,不受影响。
  const bounded = body.replace('while (1) {', 'while (pc >= 0 && pc < arr.length) {');
  const src = `(function m(){ var OUT = [], STEPS = 0; ${bounded} return OUT; })`;
  return JSON.stringify(vm.runInNewContext(src, Object.create(null), { timeout: 2000 })());
}

/** 恢复出的 CFG 重发射后跑出轨迹(JSON)。 */
function runRecovered(cfg, structure) {
  const decl = t.cloneNode(cfg.initDecl, true);
  const emitted = structure === 'reloop' ? reloop({ ...cfg, initDecl: decl }) : emitFlatMachine({ ...cfg, initDecl: decl });
  const head = structure === 'reloop' ? generateCode(decl) : '';
  const src = `(function m(){ var OUT = [], STEPS = 0, acc = 1; ${head} ${generateCode(t.program(emitted))} return OUT; })`;
  return JSON.stringify(vm.runInNewContext(src, Object.create(null), { timeout: 2000 })());
}

for (const structure of ['flat', 'reloop']) {
  test(`fuzz(${structure}): 随机 opcode 机器,恢复前后逐步可执行等价`, () => {
    let checked = 0;
    let branched = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const { body } = randomMachine(seed);
      let before;
      try {
        before = runNative(body);
      } catch {
        continue; // 极少数随机机器自身跑不起来 → 跳过
      }
      const cfg = recover(body);
      assert.ok(cfg, `seed=${seed} CFG 应恢复成功`);
      if ([...cfg.blocks.values()].some((b) => b.successors.length > 1)) branched++;
      const after = runRecovered(cfg, structure);
      assert.equal(after, before, `seed=${seed} ${structure} 发射后轨迹不一致\nbody: ${body}`);
      checked++;
    }
    assert.ok(checked > 250, `有效用例应足够多(实际 ${checked}/300)`);
    assert.ok(branched > 50, `应有足够多含条件分叉的用例(实际 ${branched})`);
  });
}

test('fuzz: 恢复是幂等的形状 —— 同一机器两次恢复得到同构 CFG', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const { body } = randomMachine(seed);
    const a = recover(body);
    const b = recover(body);
    if (!a || !b) continue;
    assert.equal(a.blocks.size, b.blocks.size, `seed=${seed} 两次恢复块数应一致`);
  }
});
