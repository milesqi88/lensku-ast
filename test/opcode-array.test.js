// opcode-array 家族的 DispatcherShape 验收。
//
// 派发器形态:`while(1){ op = arr[pc++]; if(op<N){…} … pc += k … }`,状态是 pc、转移是相对跳。
// shape 把相对转移**归一成绝对**再交给通用 buildCFG + reloop。验收标准是**可执行等价**:
// 原始 opcode 机器与「恢复出的 CFG 重新发射」逐步同轨迹。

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
import fs from 'node:fs';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** 从源码里找到 opcode 派发器并恢复 CFG。 */
function recover(src) {
  const ast = parseCode(src);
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

/** 把恢复出的 CFG 发射成可执行源码(structure: 'flat' | 'reloop')。 */
function runRecovered(cfg, structure) {
  const decl = t.cloneNode(cfg.initDecl, true);
  const emitted = structure === 'reloop' ? reloop({ ...cfg, initDecl: decl }) : emitFlatMachine({ ...cfg, initDecl: decl });
  // reloop 不发初始化声明,补在前面
  const head = structure === 'reloop' ? generateCode(decl) : '';
  return `(function m(){ var OUT = [], acc = 0; ${head} ${generateCode(t.program(emitted))} return OUT; })`;
}

test('识别:op = arr[pc++] + 二分 if 树 + 字面量数组', () => {
  const src = `
    var pc = 0, arr = [1, 0], op;
    while (1) { op = arr[pc++]; if (op < 1) { pc += -2; } else { return; } }`;
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, { WhileStatement(p) { desc = matchOpcodeDispatcher(p.node, p.scope); } });
  assert.ok(desc, '应识别为 opcode 派发器');
  assert.equal(desc.stateVar, 'pc');
  assert.deepEqual(desc.opcodes, [1, 0]);
  assert.deepEqual(desc.entryStates, [0]);
});

test('识别:arr = TABLE[k] 二维表也能解', () => {
  const src = `
    var _$e7 = [[2, 1, 0], [9]];
    var pc = 0, arr = _$e7[0], op;
    while (1) { op = arr[pc++]; if (op < 1) { return; } else { pc += -3; } }`;
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, { WhileStatement(p) { desc = matchOpcodeDispatcher(p.node, p.scope); } });
  assert.ok(desc);
  assert.deepEqual(desc.opcodes, [2, 1, 0]);
});

test('★安全:opcode 表非字面量 → 不识别', () => {
  const src = `
    var pc = 0, arr = window.stuff, op;
    while (1) { op = arr[pc++]; if (op < 1) { return; } }`;
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, { WhileStatement(p) { desc = matchOpcodeDispatcher(p.node, p.scope); } });
  assert.equal(desc, null);
});

test('绝对跳转 pc = N:in-range 时是合法后继', () => {
  // 混用绝对跳(跳回循环头)与相对跳。pc = 0 是回到状态 0。
  const src = `
    var pc = 0, arr = [1, 0], op;
    while (1) { op = arr[pc++]; if (op < 1) { return; } else { pc = 0; } }`;
  const cfg = recover(`function _m(){ ${src} }`);
  assert.ok(cfg, '绝对跳是本家族的一部分,应能恢复');
  // 状态0 op=arr[0]=1:1<1 false → else pc=0 → 后继 [0];状态1 op=0:0<1 → return
  assert.deepEqual(cfg.blocks.get(0).successors, [0], 'op=1 → 绝对跳回状态0');
});

test('★pc 跑到 opcode 流之外(表尾)= 指令耗尽 → 该块终止,不是解析失败', () => {
  // 状态0 相对跳 +5 落到状态6,但表只有 2 项([0,1))→ 越界 = halt。
  const src = `
    var pc = 0, arr = [0, 1], op;
    while (1) { op = arr[pc++]; if (op < 1) { pc += 5; } else { return; } }`;
  const cfg = recover(`function _m(){ ${src} }`);
  assert.ok(cfg, '越界目标应作终止处理,而非整体放弃');
  assert.deepEqual(cfg.blocks.get(0).successors, [], '状态0 越界跳 → 终止块(无后继)');
});

test('入口回收:蹦床(var z=[N];push.apply(z,arguments);f.apply(this,z))取到 N', () => {
  const src = `
    function _$U6() { var _$z = [0]; Array.prototype.push.apply(_$z, arguments); return F.apply(this, _$z); }
    function F(p0) { var pc = p0, arr = [1, 0], op; while (1) { op = arr[pc++]; if (op < 1) { return; } else { pc += -2; } } }`;
  const ast = parseCode(src);
  let desc = null, path = null;
  traverse(ast, { WhileStatement(p) { desc = matchOpcodeDispatcher(p.node, p.scope); path = p; } });
  assert.ok(desc);
  const entries = recoverOpcodeEntries(desc, path);
  assert.deepEqual(entries, [0], '蹦床里 [0] 就是入口 pc');
});

test('★安全:蹦床数组的 [0] 被改写过(unshift/下标赋值)→ 拒绝', () => {
  const src = `
    function _$U6() { var _$z = [0]; _$z.unshift(9); return F.apply(this, _$z); }
    function F(p0) { var pc = p0, arr = [1, 0], op; while (1) { op = arr[pc++]; if (op < 1) { return; } else { pc += -2; } } }`;
  const ast = parseCode(src);
  let desc = null, path = null;
  traverse(ast, { WhileStatement(p) { desc = matchOpcodeDispatcher(p.node, p.scope); path = p; } });
  const entries = recoverOpcodeEntries(desc, path);
  assert.equal(entries, null, 'unshift 会移动 [0],不能当入口');
});

test('外部字节码表:arr = V[k] 且 V 追到运行时全局(RUNTIME.bytecodeTable)→ 用配方提供的表', () => {
  // 表不在源码里(V = 运行时全局);配方给出 externalTable,arr = V[k] 用 table[k]
  const src = `
    var _$uk = RUNTIME.bytecodeTable;
    function F(p0) { var pc = p0, arr = _$uk[1], op; while (1) { op = arr[pc++]; if (op < 1) { return; } else { pc += -2; } } }
    F(0);`;
  const table = [[], [1, 0], [9, 9]]; // 表[1] = [1,0]
  const ast = parseCode(src);
  let desc = null, path = null;
  traverse(ast, { WhileStatement(p) { desc = matchOpcodeDispatcher(p.node, p.scope, table); path = p; } });
  assert.ok(desc, '给了外部表就应识别');
  assert.deepEqual(desc.opcodes, [1, 0], '应取 table[1]');
  desc.entryStates = recoverOpcodeEntries(desc, path);
  assert.deepEqual(desc.entryStates, [0]);
});

test('★安全:没给外部表时,arr 追到运行时全局 → 不识别(不猜)', () => {
  const src = `
    var _$uk = RUNTIME.bytecodeTable;
    function F(p0) { var pc = p0, arr = _$uk[1], op; while (1) { op = arr[pc++]; if (op < 1) { return; } else { pc += -2; } } }`;
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, { WhileStatement(p) { desc = matchOpcodeDispatcher(p.node, p.scope); } });
  assert.equal(desc, null, '表不在源码里、又没外部表 → 不识别');
});

test('算术混淆派发:if (6 < 3 + op && op - 27 < -19) 当区间判断求值', () => {
  // 6<3+op && op-27<-19 等价 op>3 && op<8。派发条件是 op 的任意纯函数,不是 op<字面量。
  // 求值对了 → 单支叶子 pc+=-1(后继 [0]);若求不出会退化成 fork(后继 [0,1])。用这个区分。
  const src = `
    var pc = 0, arr = [5, 1], op;
    while (1) { op = arr[pc++]; if (6 < 3 + op && op - 27 < -19) { pc += -1; } else { return; } }`;
  const cfg = recover(`function _m(){ ${src} }`);
  assert.ok(cfg, '算术混淆的派发条件也应能导航');
  assert.deepEqual(cfg.blocks.get(0).successors, [0], 'op=5 命中区间 → 走 pc+=-1 单支(非 fork)');
  assert.equal(cfg.blocks.size, 1, 'op=5 恒真 → 只有状态0可达');
});

test('等值链派发:if (18 === op + 13) { … } else { return }(op===5 求值命中)', () => {
  // 18===op+13 即 op===5。求值命中 → 单支;求不出会当叶子 + fork。
  const src = `
    var pc = 0, arr = [5, 1], op;
    while (1) { op = arr[pc++]; if (18 === op + 13) { pc += -1; } else { return; } }`;
  const cfg = recover(`function _m(){ ${src} }`);
  assert.ok(cfg);
  assert.deepEqual(cfg.blocks.get(0).successors, [0], 'op=5 → 18===18 真 → pc+=-1 单支');
  assert.equal(cfg.blocks.size, 1);
});

test('★属性名不误判:叶子里 obj[pcName] 属性访问不算「碰了 pc」', () => {
  // pc 变量叫 _$4Q;叶子 `X._$4Q = "y"` 里的 _$4Q 是属性名,不是那个状态变量。
  // 曾经 mentionsPc 把它当成转移、解不出 → 整块 null。
  const src = `
    var _$4Q = 0, arr = [0, 1], X = {}, op;
    while (1) { op = arr[_$4Q++]; if (op < 1) { X._$4Q = "y"; } else { return; } }`;
  const cfg = recover(`function _m(){ ${src} }`);
  assert.ok(cfg, '属性名同名不应让恢复失败');
  assert.deepEqual(cfg.blocks.get(0).successors, [1], 'obj.pc 赋值不是转移 → 默认落到 pc+1');
});

// ── 差分执行:原始 opcode 机器 vs 恢复出的 CFG,逐步同轨迹 ──────────────────
for (const structure of ['flat', 'reloop']) {
  test(`差分执行(${structure}):循环 + 条件跳,轨迹逐字节一致`, () => {
    // opcode 语义:0=push acc,1=acc++,2=若 acc<3 回跳继续,3=return。字面量入口 pc=0。
    const body = `
      var pc = 0, arr = [1, 0, 2, 3], op, acc = 0;
      while (1) {
        op = arr[pc++];
        if (op < 2) { if (op < 1) { acc++; } else { OUT.push(acc); } }
        else { if (op < 3) { if (acc < 3) pc += -3; } else { return OUT; } }
      }`;
    const before = vm.runInNewContext(`(function m(){ var OUT = []; ${body} return OUT; })`, Object.create(null), { timeout: 3000 })();

    const cfg = recover(`function _m(){ ${body} }`);
    assert.ok(cfg, 'CFG 应恢复成功');
    const after = vm.runInNewContext(runRecovered(cfg, structure), Object.create(null), { timeout: 3000 })();
    // 跨 realm 数组的原型不同,deepEqual 会假失败;用 JSON 比内容
    assert.equal(JSON.stringify(after), JSON.stringify(before), `${structure} 发射后行为必须与原 opcode 机器一致`);
    assert.equal(JSON.stringify(before), '[0,1,2]', '自检:原机器输出应为 push 了 0,1,2');
  });
}

test('param-passed opcode table + ternary transition pre-normalization recovers & reloops equivalently', async () => {
  const { Pipeline, createContext, createRegistry } = await import('../packages/core/index.js');
  const src = `
    var ORDER_TBL = [[1, 0, 2, 3]];
    function runVM(out, tbl) {
      var pc = 0, arr = tbl[0], op, acc = 0;
      while (1) {
        op = arr[pc++];
        if (op < 2) {
          if (op < 1) { acc += 2; } else { out.push(acc); }
        } else {
          if (op < 3) { acc < 6 ? pc += -3 : 0; } else { return out; }
        }
      }
    }
    var OUT = [];
    runVM(OUT, ORDER_TBL);
    OUT;
  `;
  const orig = JSON.stringify(vm.runInNewContext(src, Object.create(null), { timeout: 3000 }));

  // Without pre-normalizing ternary transitions, dispatcher is conservatively skipped
  const pNoNorm = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pNoNorm.load(src);
  assert.equal(pNoNorm.apply('recover-control-flow', { options: { strategy: 'opcode-array', structure: 'reloop' } }).changed, 0);

  // With pre-normalization (restore-ternary + normalize-block), full reloop succeeds and preserves behavior
  const p = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  p.load(src);
  p.applyGroup([{ use: 'restore-ternary' }, { use: 'normalize-block' }], { repeat: 'fixpoint' });
  const snap = p.apply('recover-control-flow', { options: { strategy: 'opcode-array', structure: 'reloop' } });
  assert.equal(snap.changed, 1);
  assert.doesNotMatch(p.code, /while \(1\)/);
  const after = JSON.stringify(vm.runInNewContext(p.code, Object.create(null), { timeout: 3000 }));
  assert.equal(after, orig);
  assert.equal(after, '[0,2,4]');
});

test('multi-dispatcher trampoline + direct entries recover & reloop with differential equivalence', async () => {
  const { Pipeline, createContext, createRegistry } = await import('../packages/core/index.js');
  const src = `
    var TBL = [
      [0, 1, 2, 1, 2],
      [0, 1]
    ];
    function worker(p0, x) {
      var pc = p0, arr = TBL[0], op, r = x;
      while (1) {
        op = arr[pc++];
        if (op < 1) { r += 10; }
        else if (op < 2) { r *= 2; }
        else { return r; }
      }
    }
    function entryA() {
      var z = [0];
      Array.prototype.push.apply(z, arguments);
      return worker.apply(this, z);
    }
    function entryB() {
      var z = [3];
      Array.prototype.push.apply(z, arguments);
      return worker.apply(this, z);
    }
    [entryA(5), entryB(5)];
  `;
  const orig = JSON.stringify(vm.runInNewContext(src, Object.create(null), { timeout: 3000 }));
  const p = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  p.load(src);
  const snap = p.apply('recover-control-flow', { options: { strategy: 'opcode-array', structure: 'reloop' } });
  assert.equal(snap.changed, 1);
  assert.doesNotMatch(p.code, /while \(1\)/);
  const after = JSON.stringify(vm.runInNewContext(p.code, Object.create(null), { timeout: 3000 }));
  assert.equal(after, orig);
  assert.equal(after, '[30,10]');
});
