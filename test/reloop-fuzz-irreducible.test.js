// Relooper 不可约 CFG fuzz:随机生成可能不可约的状态机(带受限回边),验证 __label__ 派发路径。
// 这是 li(不可约,4286 块)全结构化的正确性保障 —— 可约 fuzzer 不覆盖 __label__。
//
// 生成保证终止:前向边严格递增状态号;回边由计数器 k<lim 守卫,故有限次。
// 交叉回边使中间状态出现多入口 → 制造不可约。所有块尾转移保持「纯跳转」(extractBlock 可识别)。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry } from '../packages/core/index.js';

function rng32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 生成一个(可能不可约的)状态机块表。 */
function genMachine(rng, N) {
  const ri = (n) => Math.floor(rng() * n);
  const blocks = new Map(); // state -> { code:[], trans }
  const TERM = N;
  blocks.set(TERM, { code: ['return acc'], trans: { kind: 'terminal' } });
  const counters = [];
  let extra = N + 1; // 回边自增块用的额外状态号

  for (let i = 0; i < N; i++) {
    const code = [`acc = (acc * 31 + ${i + 1}) % 1000003`];
    const fwd = () => Math.min(i + 1 + ri(3), N); // 严格前向 [i+1, N]
    const r = rng();
    let trans;
    if (r < 0.4) {
      trans = { kind: 'direct', to: fwd() };
    } else if (r < 0.72) {
      trans = { kind: 'cond', test: `acc % ${2 + ri(3)} === ${ri(3)}`, to: fwd(), els: fwd(), tailIf: rng() < 0.5 };
    } else if (i >= 2) {
      // 受限回边:if (k<lim && cond) { s = back自增块 } else { s = 前向 }
      const cnt = `k${i}`;
      counters.push(cnt);
      const lim = 1 + ri(3);
      const j = ri(i); // 回边目标 [0, i-1]
      const backState = extra++;
      blocks.set(backState, { code: [`${cnt} = ${cnt} + 1`], trans: { kind: 'direct', to: j } });
      trans = {
        kind: 'cond',
        test: `${cnt} < ${lim} && acc % ${2 + ri(3)} === ${ri(3)}`,
        to: backState, els: fwd(), tailIf: rng() < 0.5,
      };
    } else {
      trans = { kind: 'direct', to: fwd() };
    }
    blocks.set(i, { code, trans });
  }
  return { blocks, entry: 0, counters };
}

/** 块表 → flat 状态机源码。 */
function emitSource(m, seed) {
  const vars = ['acc', ...m.counters];
  const inits = m.counters.map((c) => `${c} = 0`);
  const cases = [...m.blocks.keys()].sort((a, b) => a - b).map((st) => {
    const b = m.blocks.get(st);
    const lines = [...b.code.map((c) => c + ';')];
    const tr = b.trans;
    if (tr.kind === 'direct') lines.push(`s = ${tr.to};`);
    else if (tr.kind === 'cond') {
      if (tr.tailIf) lines.push(`if (${tr.test}) { s = ${tr.to}; } else { s = ${tr.els}; }`);
      else lines.push(`s = (${tr.test}) ? ${tr.to} : ${tr.els};`);
    }
    return `      case ${st}: ${lines.join(' ')} break;`;
  });
  return `function f() {\n  var ${vars.join(', ')};\n  acc = ${seed}; ${inits.map((x) => x + ';').join(' ')}\n` +
    `  for (var s = ${m.entry}; void 0 !== s;) {\n    var n = 262143 & s;\n    switch (n) {\n` +
    cases.join('\n') + `\n    }\n  }\n}`;
}

/** T1-T2 归约判可约性。 */
function isReducible(m) {
  const succ = new Map(), pred = new Map();
  for (const s of m.blocks.keys()) { succ.set(s, new Set()); pred.set(s, new Set()); }
  for (const [s, b] of m.blocks) {
    const tos = b.trans.kind === 'direct' ? [b.trans.to] : b.trans.kind === 'cond' ? [b.trans.to, b.trans.els] : [];
    for (const t of tos) if (m.blocks.has(t)) { succ.get(s).add(t); pred.get(t).add(s); }
  }
  const nodes = new Set(m.blocks.keys());
  let changed = true;
  while (changed && nodes.size > 1) {
    changed = false;
    for (const n of [...nodes]) {
      if (succ.get(n).has(n)) { succ.get(n).delete(n); pred.get(n).delete(n); changed = true; }
      const ps = [...pred.get(n)];
      if (ps.length === 1 && ps[0] !== n) {
        const p = ps[0];
        for (const t of succ.get(n)) { if (t !== p) { succ.get(p).add(t); pred.get(t).delete(n); pred.get(t).add(p); } else pred.get(p).delete(n); }
        succ.get(p).delete(n);
        nodes.delete(n); succ.delete(n); pred.delete(n);
        changed = true;
      }
    }
  }
  return nodes.size === 1;
}

function runF(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 3000 });
  return ctx.__r;
}

function reloopCode(source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  pipe.apply('recover-control-flow', { options: { structure: 'reloop' } });
  pipe.apply('simplify-control-flow', { repeat: 'fixpoint' });
  return pipe.code;
}

test('reloop fuzz(不可约):__label__ 派发路径可执行等价', () => {
  const CASES = 2000;
  let irreducible = 0, bails = 0, checked = 0;
  for (let i = 0; i < CASES; i++) {
    const seed = (0x85ebca6b ^ (i * 2654435761)) >>> 0;
    const rng = rng32(seed);
    const N = 4 + Math.floor(rng() * 10); // 4..13 状态
    const m = genMachine(rng, N);
    if (isReducible(m) === false) irreducible++;
    const dataSeed = 1 + Math.floor(rng() * 999);
    const src = emitSource(m, dataSeed);

    let expected;
    try { expected = runF(src); } catch { continue; } // 偶发不终止(受限,应极少)→ 跳过
    if (typeof expected !== 'number') continue;

    let out;
    try { out = reloopCode(src); } catch (e) { assert.fail(`seed=${seed} reloop 抛错: ${e.message}`); }
    if (/switch \(s\)/.test(out)) { bails++; continue; } // bail 退回 flat

    let got;
    try { got = runF(out); } catch (e) { assert.fail(`seed=${seed} 还原版执行抛错: ${e.message}\n${out}`); }
    assert.equal(got, expected, `seed=${seed} 不一致(flat=${expected} reloop=${got})\n--- 源 ---\n${src}\n--- 还原 ---\n${out}`);
    checked++;
  }
  console.error(`  不可约 fuzz: ${checked} 例已验证等价,其中不可约 ${irreducible}/${CASES},bail ${bails}`);
  assert.ok(irreducible > 100, `不可约样本太少(${irreducible}),fuzzer 未有效覆盖`);
  assert.ok(checked > 1000, `有效验证例太少(${checked})`);
});
