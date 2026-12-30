// simple-switch 家族(基础 switch 平坦化)验收。
//
// 形态:`var s = "1"; for(; s !== "2";) switch(s) { case "1": …; s = "3"; break; … }`。
// 状态直接是 case 标签(字符串或数字),无位切片。shape 把状态值映射成整数再交给
// 通用 buildCFG + reloop。验收标准:**恢复出的 CFG 重新发射与原机器逐步可执行等价**。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as t from '@babel/types';
import _traverse from '@babel/traverse';
import { parseCode, generateCode } from '../packages/core/index.js';
import { buildCFG } from '../packages/core/src/utils/dispatch-shape.js';
import { matchSimpleSwitch, simpleSwitchShape } from '../packages/core/src/utils/simple-switch.js';
import { emitFlatMachine } from '../packages/core/src/utils/control-flow.js';
import { reloop } from '../packages/core/src/utils/reloop.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** 找 body 里第一个 simple-switch 派发器并恢复 CFG。 */
function recover(src) {
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, {
    'ForStatement|WhileStatement'(p) {
      if (desc) return;
      const d = matchSimpleSwitch(p.node, p.scope);
      if (d) { desc = d; p.stop(); }
    },
  });
  if (!desc) return null;
  return { cfg: buildCFG(simpleSwitchShape, desc), desc };
}

/** 跑「函数体 = 状态机」的机器,返回 OUT。machineBody 里用 OUT 收集轨迹。 */
function runMachine(machineBody) {
  const src = `(function M(){ var OUT = []; ${machineBody} return OUT; })()`;
  return JSON.stringify(vm.runInNewContext(src, Object.create(null), { timeout: 3000 }));
}

function runRecovered(cfg, structure) {
  const decl = t.cloneNode(cfg.initDecl, true);
  const emitted = structure === 'reloop' ? reloop({ ...cfg, initDecl: decl }) : emitFlatMachine({ ...cfg, initDecl: decl });
  const head = structure === 'reloop' ? generateCode(decl) : '';
  const src = `(function M(){ var OUT = []; ${head} ${generateCode(t.program(emitted))} return OUT; })()`;
  return JSON.stringify(vm.runInNewContext(src, Object.create(null), { timeout: 3000 }));
}

test('识别:字符串状态,switch 状态本身,for-init 为空', () => {
  const src = `var s = "1"; for (; s !== "2";) { switch (s) { case "1": s = "3"; break; case "3": s = "2"; break; } }`;
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, { ForStatement(p) { desc = matchSimpleSwitch(p.node, p.scope); } });
  assert.ok(desc, '应识别');
  assert.equal(desc.stateVar, 's');
  assert.deepEqual(desc.entryStates, [desc.map.byKey.get('s:1')], '入口 = init "1" 的整数 id');
});

test('★不误判:for 有 init(packed-switch 那种)→ 不认', () => {
  const src = `for (var s = 5; void 0 !== s;) { var x = 31 & s; switch (x) { case 0: s = void 0; break; } }`;
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, { ForStatement(p) { desc = matchSimpleSwitch(p.node, p.scope); } });
  assert.equal(desc, null, 'for-init 非空 → 交给 packed-switch');
});

test('★不误判:switch 判别式不是状态变量 → 不认', () => {
  const src = `var s = "1"; for (; s !== "2";) { switch (s + "x") { case "1x": s = "2"; break; } }`;
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, { ForStatement(p) { desc = matchSimpleSwitch(p.node, p.scope); } });
  assert.equal(desc, null);
});

for (const structure of ['flat', 'reloop']) {
  test(`差分执行(${structure}):字符串状态 + 条件转移 + 终止,逐步一致`, () => {
    const body = `
      var s = "start";
      for (; s !== "end";) {
        switch (s) {
          case "start": OUT.push(1); s = "mid"; break;
          case "mid": OUT.push(2); s = OUT.length < 4 ? "start" : "fin"; break;
          case "fin": OUT.push(3); s = "end"; break;
        }
      }`;
    const before = runMachine(body);
    const { cfg } = recover(`function M(){ var OUT = []; ${body} }`);
    assert.ok(cfg, 'CFG 应恢复');
    assert.equal(runRecovered(cfg, structure), before, `${structure} 与原机器一致`);
    assert.equal(before, '[1,2,1,2,3]', '自检');
  });

  test(`差分执行(${structure}):数字状态 + return 终止`, () => {
    const body = `
      var s = 0;
      for (; s !== -1;) {
        switch (s) {
          case 0: OUT.push(10); s = 2; break;
          case 2: OUT.push(20); return OUT;
        }
      }`;
    const before = runMachine(body);
    const { cfg } = recover(`function M(){ var OUT = []; ${body} }`);
    assert.ok(cfg);
    assert.equal(runRecovered(cfg, structure), before);
    assert.equal(before, '[10,20]');
  });
}

test('★安全:条件转移里一支是终止值(条件退出)→ 保守放弃该派发器', () => {
  // s = c ? "next" : "end":一支跳转一支退出,flat 无法用一个整数同时表达,应放弃(CFG null)。
  const src = `function M(){ var OUT = []; var s = "a";
    for (; s !== "end";) { switch (s) { case "a": OUT.push(1); s = OUT.length > 9 ? "a" : "end"; break; } } }`;
  const { cfg } = recover(src);
  assert.equal(cfg, null, '条件终止超出模型 → 不还原(不猜)');
});

// ── fuzz:随机字符串状态机,恢复前后逐步可执行等价 ──────────────────────────
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function randomMachine(seed) {
  const rng = mulberry32(seed);
  const K = 3 + Math.floor(rng() * 6);
  const names = Array.from({ length: K }, (_, i) => `st${i}`);
  const cases = [];
  for (let i = 0; i < K; i++) {
    const acts = [];
    const k = 1 + Math.floor(rng() * 3);
    for (let j = 0; j < k; j++) acts.push(`OUT.push(${1 + Math.floor(rng() * 9)});`);
    // 转移:直接跳 / 条件跳(两支都是普通状态)/ return
    const r = rng();
    let trans;
    if (i === K - 1) trans = 'return OUT;';
    else if (r < 0.5) trans = `s = "${names[Math.floor(rng() * K)]}";`;
    else if (r < 0.8) trans = `s = OUT.length < 12 ? "${names[Math.floor(rng() * K)]}" : "${names[Math.floor(rng() * K)]}";`;
    else trans = 'return OUT;';
    // 终止兜底:步数守卫
    cases.push(`case "${names[i]}": if (OUT.length > 200) { return OUT; } ${acts.join(' ')} ${trans} break;`);
  }
  const body = `var s = "${names[0]}"; for (; s !== "__end__";) { switch (s) { ${cases.join(' ')} } }`;
  return `function M(){ var OUT = []; ${body} }`;
}

for (const structure of ['flat', 'reloop']) {
  test(`fuzz(${structure}): 随机字符串状态机,恢复前后逐步可执行等价`, () => {
    let checked = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const src = randomMachine(seed);
      let before;
      try {
        before = runMachine(src.replace(/^function M\(\)\{ var OUT = \[\]; /, '').replace(/\}$/, ''));
      } catch {
        continue;
      }
      const r = recover(src);
      assert.ok(r && r.cfg, `seed=${seed} CFG 应恢复`);
      const after = runRecovered(r.cfg, structure);
      assert.equal(after, before, `seed=${seed} ${structure} 轨迹不一致\n${src}`);
      checked++;
    }
    assert.ok(checked > 250, `有效用例足够多(${checked}/300)`);
  });
}
