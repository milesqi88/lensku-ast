// Relooper fuzz(副作用/退化形态):专测对抗验证 workflow 暴露的盲区 ——
// (1) 有副作用的分支谓词,(2) to===els 退化,(3) 带边代码的 tail-if。
// 之前的 fuzzer 谓词全纯、目标全不同,漏掉了这些。此处每个转移都可能带副作用/退化。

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

/** 生成一个带副作用谓词/退化转移的状态机(结构化前向 + 受限回边,保证终止)。 */
function genMachine(rng, N) {
  const ri = (n) => Math.floor(rng() * n);
  const blocks = new Map();
  blocks.set(N, { code: ['return acc'], trans: { kind: 'terminal' } });
  const counters = [];
  let extra = N + 1;

  // 谓词:一半带副作用前缀 (acc = (acc+K)%MOD, <test>)。
  const pred = () => {
    const test = `acc % ${2 + ri(3)} === ${ri(3)}`;
    return rng() < 0.5 ? `(acc = (acc + ${1 + ri(9)}) % 1000003, ${test})` : test;
  };
  const fwd = (i) => Math.min(i + 1 + ri(3), N);

  for (let i = 0; i < N; i++) {
    const code = [`acc = (acc * 31 + ${i + 1}) % 1000003`];
    const r = rng();
    let trans;
    if (r < 0.35) {
      trans = { kind: 'direct', to: fwd(i) };
    } else if (r < 0.55) {
      // to===els 退化:两臂同目标,谓词可能有副作用(必须求值一次)。
      const A = fwd(i);
      trans = { kind: 'cond', test: pred(), to: A, els: A, tailIf: rng() < 0.5 };
    } else if (r < 0.78) {
      // 普通 cond,可能带边代码(仅 tail-if 形态支持边代码)。
      const tailIf = rng() < 0.5;
      const edgeTo = tailIf && rng() < 0.5 ? [`acc = (acc + ${1 + ri(5)}) % 1000003`] : [];
      const edgeEls = tailIf && rng() < 0.5 ? [`acc = (acc + ${1 + ri(5)}) % 1000003`] : [];
      trans = { kind: 'cond', test: pred(), to: fwd(i), els: fwd(i), tailIf, edgeTo, edgeEls };
    } else if (i >= 2) {
      const cnt = `k${i}`;
      counters.push(cnt);
      const lim = 1 + ri(3);
      const j = ri(i);
      const bs = extra++;
      blocks.set(bs, { code: [`${cnt} = ${cnt} + 1`], trans: { kind: 'direct', to: j } });
      trans = { kind: 'cond', test: `${cnt} < ${lim} && ${pred()}`, to: bs, els: fwd(i), tailIf: rng() < 0.5 };
    } else {
      trans = { kind: 'direct', to: fwd(i) };
    }
    blocks.set(i, { code, trans });
  }
  return { blocks, entry: 0, counters };
}

function emitSource(m, seed) {
  const vars = ['acc', ...m.counters];
  const inits = m.counters.map((c) => `${c} = 0`);
  const cases = [...m.blocks.keys()].sort((a, b) => a - b).map((st) => {
    const b = m.blocks.get(st);
    const lines = [...b.code.map((c) => c + ';')];
    const tr = b.trans;
    if (tr.kind === 'direct') lines.push(`s = ${tr.to};`);
    else if (tr.kind === 'cond') {
      if (tr.tailIf) {
        const eTo = (tr.edgeTo || []).map((c) => c + '; ').join('');
        const eEls = (tr.edgeEls || []).map((c) => c + '; ').join('');
        lines.push(`if (${tr.test}) { ${eTo}s = ${tr.to}; } else { ${eEls}s = ${tr.els}; }`);
      } else {
        lines.push(`s = (${tr.test}) ? ${tr.to} : ${tr.els};`);
      }
    }
    return `      case ${st}: ${lines.join(' ')} break;`;
  });
  return `function f() {\n  var ${vars.join(', ')};\n  acc = ${seed}; ${inits.map((x) => x + ';').join(' ')}\n` +
    `  for (var s = ${m.entry}; void 0 !== s;) {\n    var n = 262143 & s;\n    switch (n) {\n` +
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
  pipe.apply('recover-control-flow', { options: { structure: 'reloop' } });
  pipe.apply('simplify-control-flow', { repeat: 'fixpoint' });
  return pipe.code;
}

test('reloop fuzz(副作用/退化):结构化输出可执行等价,否则安全 bail', () => {
  const CASES = 2500;
  let checked = 0, bails = 0, sideEffectChecked = 0;
  for (let i = 0; i < CASES; i++) {
    const seed = (0xc2b2ae35 ^ (i * 2246822519)) >>> 0;
    const rng = rng32(seed);
    const N = 4 + Math.floor(rng() * 9);
    const m = genMachine(rng, N);
    const src = emitSource(m, 1 + Math.floor(rng() * 999));
    if (/acc = \(acc/.test(src)) sideEffectChecked++;

    let expected;
    try { expected = runF(src); } catch { continue; }
    if (typeof expected !== 'number') continue;

    let out;
    try { out = reloopCode(src); } catch (e) { assert.fail(`seed=${seed} reloop 抛错: ${e.message}\n${src}`); }
    if (/switch \(s\)/.test(out)) { bails++; continue; } // 安全 bail

    let got;
    try { got = runF(out); } catch (e) { assert.fail(`seed=${seed} 还原执行抛错: ${e.message}\n--- 源 ---\n${src}\n--- 还原 ---\n${out}`); }
    assert.equal(got, expected, `seed=${seed} 不一致(flat=${expected} reloop=${got})\n--- 源 ---\n${src}\n--- 还原 ---\n${out}`);
    checked++;
  }
  console.error(`  副作用 fuzz: ${checked} 例结构化等价,${bails} 例安全 bail(共 ${sideEffectChecked} 例含副作用谓词)`);
  assert.ok(checked > 800, `有效结构化验证太少(${checked})`);
});
