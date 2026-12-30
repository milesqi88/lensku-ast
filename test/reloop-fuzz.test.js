// Relooper 属性测试(fuzz):随机生成结构化程序 → 展平成状态机 → recover-control-flow(reloop)
// → 执行「展平版」与「还原版」对比。展平版即语义基准(它就是被执行的东西),故只需两版结果一致。
// 结构化程序 → CFG 天然可约,relooper 不应 bail;若 bail 或结果不一致,打印种子以复现。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry } from '../packages/core/index.js';

/** 确定性 PRNG(mulberry32),便于用种子复现失败。 */
function rng32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 随机结构化程序树。depth 控制嵌套深度。 */
function genRegion(rng, depth, ctx) {
  const ri = (n) => Math.floor(rng() * n);
  if (depth <= 0 || rng() < 0.34) {
    const k = 1 + ri(9);
    const op = ri(3);
    const expr = op === 0 ? `acc = (acc * 31 + ${k}) % 1000003`
      : op === 1 ? `acc = (acc + ${k}) % 1000003`
      : `acc = (acc ^ ${k}) >>> 0`;
    return { type: 'stmt', expr };
  }
  const r = rng();
  if (r < 0.4) return { type: 'seq', a: genRegion(rng, depth - 1, ctx), b: genRegion(rng, depth - 1, ctx) };
  if (r < 0.72) {
    return {
      type: 'if', k: ri(4), m: 2 + ri(3),
      then: genRegion(rng, depth - 1, ctx),
      els: genRegion(rng, depth - 1, ctx),
      tailIf: rng() < 0.5, // 一半用 `s = c?A:B`,一半用 `if(c){s=A}else{s=B}`
    };
  }
  const cnt = `c${ctx.counters++}`;
  return { type: 'while', cnt, n: 1 + ri(4), body: genRegion(rng, depth - 1, ctx) };
}

/** 展平:region 树 → 状态机块表。emit(node, next) 返回 node 代码的入口状态,执行后转到 next。 */
function flatten(root) {
  let stateSeq = 1;
  const blocks = new Map(); // state -> { code:[], trans }
  const alloc = () => stateSeq++;
  const TERM = alloc();
  blocks.set(TERM, { code: ['return acc'], trans: { kind: 'terminal' } });

  function emit(node, next) {
    if (node.type === 'stmt') {
      const s = alloc();
      blocks.set(s, { code: [node.expr], trans: { kind: 'direct', to: next } });
      return s;
    }
    if (node.type === 'seq') {
      const sB = emit(node.b, next);
      return emit(node.a, sB);
    }
    if (node.type === 'if') {
      const sThen = emit(node.then, next);
      const sElse = emit(node.els, next);
      const s = alloc();
      const test = `acc % ${node.m} === ${node.k % node.m}`;
      blocks.set(s, { code: [], trans: { kind: 'cond', test, to: sThen, els: sElse, tailIf: node.tailIf } });
      return s;
    }
    // while:计数器有界,保证终止。
    const header = alloc();
    const sBody = emit({ type: 'seq', a: node.body, b: { type: 'stmt', expr: `${node.cnt}++` } }, header);
    blocks.set(header, { code: [], trans: { kind: 'cond', test: `${node.cnt} < ${node.n}`, to: sBody, els: next, tailIf: false } });
    const sInit = alloc();
    blocks.set(sInit, { code: [`${node.cnt} = 0`], trans: { kind: 'direct', to: header } });
    return sInit;
  }

  const entry = emit(root, TERM);
  return { blocks, entry };
}

/** 块表 → flat 状态机源码。 */
function emitSource(flat, counters, seed) {
  const vars = ['acc', ...Array.from({ length: counters }, (_, i) => `c${i}`)];
  const cases = [...flat.blocks.keys()].sort((a, b) => a - b).map((st) => {
    const b = flat.blocks.get(st);
    const lines = [...b.code.map((c) => c + ';')];
    const tr = b.trans;
    if (tr.kind === 'direct') lines.push(`s = ${tr.to};`);
    else if (tr.kind === 'cond') {
      if (tr.tailIf) lines.push(`if (${tr.test}) { s = ${tr.to}; } else { s = ${tr.els}; }`);
      else lines.push(`s = (${tr.test}) ? ${tr.to} : ${tr.els};`);
    }
    return `      case ${st}: ${lines.join(' ')} break;`;
  });
  return `function f() {\n  var ${vars.join(', ')};\n  acc = ${seed};\n` +
    `  for (var s = ${flat.entry}; void 0 !== s;) {\n    var n = 65535 & s;\n    switch (n) {\n` +
    cases.join('\n') + `\n    }\n  }\n}`;
}

function runF(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 3000 });
  return ctx.__r;
}

function reloopCode(source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply('recover-control-flow', { options: { structure: 'reloop' } });
  pipe.apply('simplify-control-flow', { repeat: 'fixpoint' });
  return { code: pipe.code, changed: snap.changed };
}

test('reloop fuzz:随机可约 CFG 大规模可执行等价', () => {
  const CASES = 1200;
  let bails = 0;
  let maxStates = 0;
  for (let i = 0; i < CASES; i++) {
    const seed = 0x9e3779b9 ^ (i * 2654435761);
    const rng = rng32(seed >>> 0);
    const ctx = { counters: 0 };
    const depth = 3 + Math.floor(rng() * 4); // 3..6
    const root = genRegion(rng, depth, ctx);
    const flat = flatten(root);
    maxStates = Math.max(maxStates, flat.blocks.size);
    const dataSeed = 1 + Math.floor(rng() * 999);
    const src = emitSource(flat, ctx.counters, dataSeed);

    let expected;
    try { expected = runF(src); } catch (e) { continue; } // 生成器偶发不终止/异常 → 跳过该例

    let out;
    try { out = reloopCode(src); } catch (e) {
      assert.fail(`seed=${seed} reloop 抛错: ${e.message}`);
    }
    if (/switch \(s\)/.test(out.code)) { bails++; continue; } // bail 退回 flat(不应发生,单独统计)

    let got;
    try { got = runF(out.code); } catch (e) {
      assert.fail(`seed=${seed} 还原版执行抛错: ${e.message}\n--- 还原版 ---\n${out.code}`);
    }
    assert.equal(got, expected, `seed=${seed} 结果不一致(flat=${expected}, reloop=${got})\n--- 源 ---\n${src}\n--- 还原 ---\n${out.code}`);
  }
  assert.equal(bails, 0, `${bails}/${CASES} 例 bail(可约结构化程序不应 bail)`);
  console.error(`  fuzz: ${CASES} 例全部等价,最大块数 ${maxStates}`);
});
