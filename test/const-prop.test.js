// CFG 上的常量传播:把碎片拼出来的属性名钉回代码里。
//
// 这个模块的风险不是"少算",是**算错** —— 把 `o[k]` 改成 `o["x"]` 而实际不是 x,
// 会静默改变语义且几乎无法从产物看出来。所以下面 ★安全 的用例比功能用例更重要:
// 每一条都是「这种情况下必须放弃改写」。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as t from '@babel/types';
import { parseCode, generateCode } from '../packages/core/index.js';
import { analyze, inlineConstantKeys } from '../packages/core/src/utils/const-prop.js';

/** 用「状态号 → 源码」搭一个最小 CFG(后继从 `p = N` 里读)。 */
function cfgOf(map, entries = [0]) {
  const blocks = new Map();
  for (const [state, src] of Object.entries(map)) {
    const stmts = parseCode(src).program.body;
    const succ = new Set();
    const scan = (n) => {
      if (!n || typeof n !== 'object' || typeof n.type !== 'string') return;
      if (t.isAssignmentExpression(n) && t.isIdentifier(n.left, { name: 'p' })) {
        if (t.isNumericLiteral(n.right)) succ.add(n.right.value);
        else if (t.isConditionalExpression(n.right)) {
          for (const b of [n.right.consequent, n.right.alternate]) {
            if (t.isNumericLiteral(b)) succ.add(b.value);
          }
        }
      }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) {
        const c = n[k];
        if (Array.isArray(c)) c.forEach(scan);
        else scan(c);
      }
    };
    stmts.forEach(scan);
    blocks.set(Number(state), { stmts, successors: [...succ] });
  }
  return { blocks, entryStates: entries, stateVar: 'p' };
}

const codeOf = (cfg, state) =>
  cfg.blocks.get(state).stmts.map((s) => generateCode(s)).join('\n').replace(/\s+/g, ' ');

test('跨块碎片拼装:属性名能钉回代码', () => {
  const cfg = cfgOf({
    0: 'a = "conte"; p = 1;',
    1: 'b = "ntWi"; p = 2;',
    2: 'c = "ndow"; p = 3;',
    3: 'k = a + b + c; p = 4;',
    4: 'r = ifr[k]; p = void 0;',
  });
  const { rewritten } = inlineConstantKeys(cfg);
  assert.equal(rewritten, 1);
  assert.match(codeOf(cfg, 4), /ifr\["contentWindow"\]/);
});

test('同一变量在块内改值:改写用的是"此刻"的值', () => {
  const cfg = cfgOf({ 0: 'k = "aa"; x = o[k]; k = "bb"; y = o[k]; p = void 0;' });
  const { rewritten } = inlineConstantKeys(cfg);
  assert.equal(rewritten, 2);
  const c = codeOf(cfg, 0);
  assert.match(c, /x = o\["aa"\]/);
  assert.match(c, /y = o\["bb"\]/);
});

test('两条路径值相同 → 可以改写', () => {
  const cfg = cfgOf({
    0: 'p = cond ? 1 : 2;',
    1: 'k = "same"; p = 3;',
    2: 'k = "same"; p = 3;',
    3: 'r = o[k]; p = void 0;',
  });
  assert.equal(inlineConstantKeys(cfg).rewritten, 1);
  assert.match(codeOf(cfg, 3), /o\["same"\]/);
});

// ── ★安全:下面每一条都必须放弃改写 ──────────────────────────────────
test('★安全:两条路径值不同 → 汇合处退化为 ⊤,不许改写', () => {
  const cfg = cfgOf({
    0: 'p = cond ? 1 : 2;',
    1: 'k = "AAA"; p = 3;',
    2: 'k = "BBB"; p = 3;',
    3: 'r = o[k]; p = void 0;',
  });
  assert.equal(inlineConstantKeys(cfg).rewritten, 0, '值不一致必须放弃');
  assert.match(codeOf(cfg, 3), /o\[k\]/);
});

test('★安全:只有一条路径赋了值(另一条没赋)→ 不许改写', () => {
  const cfg = cfgOf({
    0: 'p = cond ? 1 : 2;',
    1: 'k = "AAA"; p = 3;',
    2: 'p = 3;',
    3: 'r = o[k]; p = void 0;',
  });
  assert.equal(inlineConstantKeys(cfg).rewritten, 0);
});

test('★安全:名字被嵌套函数写过 → 全程不跟踪', () => {
  const cfg = cfgOf({
    0: 'k = "aa"; f = function () { k = "bb"; }; p = 1;',
    1: 'r = o[k]; p = void 0;',
  });
  assert.equal(inlineConstantKeys(cfg).rewritten, 0, '闭包可能回写,该名字一律不跟踪');
});

test('★安全:if 臂里的赋值不确定是否发生 → 置 ⊤', () => {
  const cfg = cfgOf({
    0: 'k = "aa"; if (c) { k = "bb"; } p = 1;',
    1: 'r = o[k]; p = void 0;',
  });
  assert.equal(inlineConstantKeys(cfg).rewritten, 0);
});

test('★安全:循环 / try 里的东西一律不进去改写,里面赋的名字也置 ⊤', () => {
  const loop = cfgOf({
    0: 'k = "aa"; while (c) { k = "bb"; } p = 1;',
    1: 'r = o[k]; p = void 0;',
  });
  assert.equal(inlineConstantKeys(loop).rewritten, 0, '循环体可能跑 0..n 次');

  const inLoop = cfgOf({ 0: 'k = "aa"; while (c) { r = o[k]; } p = void 0;' });
  assert.equal(inlineConstantKeys(inLoop).rewritten, 0, '不进循环体改写');

  const tryBlk = cfgOf({ 0: 'k = "aa"; try { k = "bb"; } catch (e) {} p = 1;', 1: 'r = o[k]; p = void 0;' });
  assert.equal(inlineConstantKeys(tryBlk).rewritten, 0);
});

test('★安全:未知来源的值不许当常量', () => {
  const cfg = cfgOf({ 0: 'k = window.something; r = o[k]; p = void 0;' });
  assert.equal(inlineConstantKeys(cfg).rewritten, 0);
});

test('★安全:「已知是 undefined」不等于「不知道」', () => {
  // k 确实是 undefined —— 但它不是字符串,不该被改写成 o["undefined"]
  const cfg = cfgOf({ 0: 'k = void 0; r = o[k]; p = void 0;' });
  const { entryEnv } = analyze(cfg);
  assert.ok(entryEnv.get(0) instanceof Map);
  assert.equal(inlineConstantKeys(cfg).rewritten, 0, '只有字符串才改写属性名');
});

test('★安全:共享 AST 节点被多个状态复用时,各按各的环境改写、互不串味', () => {
  // 两个状态共用同一个语句数组(混淆器的 case fall-through / default 会造成这种共享)
  const shared = parseCode('r = o[k]; p = void 0;').program.body;
  const cfg = {
    blocks: new Map([
      [0, { stmts: parseCode('k = "AAA"; p = 2;').program.body, successors: [2] }],
      [1, { stmts: parseCode('k = "BBB"; p = 3;').program.body, successors: [3] }],
      [2, { stmts: shared, successors: [] }],
      [3, { stmts: shared, successors: [] }],
    ]),
    entryStates: [0, 1],
    stateVar: 'p',
  };
  inlineConstantKeys(cfg);
  assert.match(codeOf(cfg, 2), /o\["AAA"\]/);
  assert.match(codeOf(cfg, 3), /o\["BBB"\]/);
});

test('不可达块不影响结论(可达性由 CFG 决定)', () => {
  const cfg = cfgOf({
    0: 'k = "good"; p = 1;',
    1: 'r = o[k]; p = void 0;',
    9: 'k = "evil"; p = 1;', // 从入口不可达,但它是 1 的"前驱"
  }, [0]);
  // 9 不在 worklist 的可达集里,所以不该把 1 的入口环境污染成 ⊤
  assert.equal(inlineConstantKeys(cfg).rewritten, 1);
  assert.match(codeOf(cfg, 1), /o\["good"\]/);
});
