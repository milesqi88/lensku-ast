// 活跃区间拆分的性质测试:随机 CFG + 随机变量读写,拆分前后必须**逐步可执行等价**。
//
// 单测能覆盖我想得到的形态;拆错变量这种事恰恰死在想不到的形态上(某条回边把两段活跃区间
// 连起来了、某个 if 臂让定义只是"可能"发生、某个使用点同时被三个定义到达……)。
// 所以用随机图去撞,并且**打印出反例种子**便于复现。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as t from '@babel/types';
import { parseCode, generateCode } from '../packages/core/index.js';
import { emitFlatMachine } from '../packages/core/src/utils/control-flow.js';
import { splitLiveRanges } from '../packages/core/src/utils/live-range.js';

/** 确定性 PRNG(与项目其它 fuzz 测试同款)。 */
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const VARS = ['a', 'b', 'c', 'd'];

/** 随机造一台状态机的源码(块内容 + 转移)。 */
function machine(seed) {
  const rnd = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const n = 4 + Math.floor(rnd() * 8);
  const src = {};
  for (let s = 0; s < n; s++) {
    const lines = [];
    const k = 1 + Math.floor(rnd() * 3);
    for (let i = 0; i < k; i++) {
      const v = pick(VARS);
      const w = pick(VARS);
      const r = rnd();
      if (r < 0.25) lines.push(`${v} = ${Math.floor(rnd() * 10)};`);
      else if (r < 0.45) lines.push(`${v} = ${w} + ${Math.floor(rnd() * 5)};`);
      else if (r < 0.6) lines.push(`${v} += ${Math.floor(rnd() * 3)};`);
      else if (r < 0.7) lines.push(`${v}++;`);
      else if (r < 0.85) lines.push(`if (STEP % 2 === 0) { ${v} = ${w} + 1; }`);
      else lines.push(`OUT.push(${v});`);
    }
    // 转移:直达 / 二选一 / 结束
    const r = rnd();
    if (r < 0.15) lines.push('p = void 0;');
    else if (r < 0.55) lines.push(`p = ${Math.floor(rnd() * n)};`);
    else lines.push(`p = STEP % 3 === 0 ? ${Math.floor(rnd() * n)} : ${Math.floor(rnd() * n)};`);
    src[s] = lines.join(' ');
  }
  return src;
}

function cfgOf(src) {
  const blocks = new Map();
  for (const [state, code] of Object.entries(src)) {
    const stmts = parseCode(code).program.body;
    const succ = new Set();
    const scan = (node) => {
      if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
      if (t.isAssignmentExpression(node) && t.isIdentifier(node.left, { name: 'p' })) {
        if (t.isNumericLiteral(node.right)) succ.add(node.right.value);
        else if (t.isConditionalExpression(node.right)) {
          for (const b of [node.right.consequent, node.right.alternate]) {
            if (t.isNumericLiteral(b)) succ.add(b.value);
          }
        }
      }
      for (const key of t.VISITOR_KEYS[node.type] ?? []) {
        const c = node[key];
        if (Array.isArray(c)) c.forEach(scan);
        else scan(c);
      }
    };
    stmts.forEach(scan);
    blocks.set(Number(state), { stmts, successors: [...succ] });
  }
  const initDecl = parseCode(`var p = arguments[0], ${VARS.join(', ')};`).program.body[0];
  const test2 = parseCode('void 0 !== p;').program.body[0].expression;
  return {
    blocks, entryStates: [0], stateVar: 'p', initDecl,
    initNode: initDecl.declarations[0].init, test: test2,
  };
}

/** 跑出轨迹。STEP 是步数计数器,兼作确定性的分支驱动与预算。 */
function run(cfg, added = []) {
  const decl = t.cloneNode(cfg.initDecl, true);
  for (const nm of added) decl.declarations.push(t.variableDeclarator(t.identifier(nm)));
  const emitted = emitFlatMachine({ ...cfg, initDecl: decl });
  const body = generateCode(t.program(emitted))
    // 每进一个 case 就 +1;超预算即退出,防随机图上的死循环
    .replace(/case (\d+):/g, (m, s) => `${m} STEP++; if (STEP > 300) { p = void 0; break; }`);
  const src = `(function m(){ var OUT = [], STEP = 0; ${body} return OUT; })`;
  return JSON.stringify(vm.runInNewContext(src, Object.create(null), { timeout: 5000 })(0));
}

test('fuzz: 随机状态机上,活跃区间拆分保持可执行等价', () => {
  let split = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const src = machine(seed);
    let before;
    try {
      before = run(cfgOf(src));
    } catch {
      continue; // 随机图本身跑不起来(极少数),跳过
    }
    const cfg = cfgOf(src);
    const r = splitLiveRanges(cfg);
    if (r.added.length) split++;
    const after = run(cfg, r.added);
    assert.equal(after, before, `seed=${seed} 拆分后行为变了\n源码: ${JSON.stringify(src)}`);
  }
  assert.ok(split > 200, `应有足够多的用例真的发生了拆分(实际 ${split}/400)`);
});

test('fuzz: 拆分是幂等的(再拆一次不应再产生新名字)', () => {
  for (let seed = 1; seed <= 120; seed++) {
    const cfg = cfgOf(machine(seed));
    splitLiveRanges(cfg);
    const again = splitLiveRanges(cfg);
    assert.equal(again.added.length, 0, `seed=${seed} 第二次拆分不该再有新名字`);
  }
});
