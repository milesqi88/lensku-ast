import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry } from '../packages/core/index.js';

/** 用 structure=reloop 跑 recover-control-flow,返回产物代码。 */
function reloop(source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply('recover-control-flow', { options: { structure: 'reloop' } });
  return { code: pipe.code, changed: snap.changed };
}

/** 隔离上下文求值 code(定义 f)后调用 f()。 */
function runF(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 2000 });
  return ctx.__r;
}

/** 单选择子 flat 状态机模板:for(var s=INIT; s!==void0){ var n = 255 & s; switch(n){…} }。 */
function machine(init, body, vars = 'r, i, j, acc', prelude = '') {
  return `function f() {\n  var ${vars};\n  ${prelude}\n  for (var s = ${init}; void 0 !== s;) {\n    var n = 255 & s;\n    switch (n) {\n${body}\n    }\n  }\n}`;
}

test('reloop: if/else + merge', () => {
  const src = machine(0, `
      case 0: r = 0; s = 3 > 2 ? 1 : 2; break;
      case 1: r = 10; s = 4; break;
      case 2: r = 20; s = 4; break;
      case 4: return r;`);
  assert.equal(runF(src), 10, 'fixture 自身');
  const { code } = reloop(src);
  assert.equal(runF(code), 10, 'reloop 后等价');
  assert.doesNotMatch(code, /switch/, '应无 switch 残留');
  assert.doesNotMatch(code, /\bs = /, '应无状态跳转残留');
  assert.match(code, /if \(3 > 2\)/, '应还原成 if');
});

test('reloop: while 循环', () => {
  const src = machine(0, `
      case 0: r = 0; i = 0; s = 1; break;
      case 1: s = i < 5 ? 2 : 3; break;
      case 2: r = r + i; i = i + 1; s = 1; break;
      case 3: return r;`);
  assert.equal(runF(src), 10, 'fixture 自身 0+1+2+3+4');
  const { code } = reloop(src);
  assert.equal(runF(code), 10, 'reloop 后等价');
  assert.doesNotMatch(code, /switch/, '应无 switch');
  assert.match(code, /while \(true\)/, '应有循环');
});

test('reloop: while 内含 if', () => {
  // 累加偶数 i(0..9)=> 0+2+4+6+8 = 20
  const src = machine(0, `
      case 0: r = 0; i = 0; s = 1; break;
      case 1: s = i < 10 ? 2 : 5; break;
      case 2: s = i % 2 === 0 ? 3 : 4; break;
      case 3: r = r + i; s = 4; break;
      case 4: i = i + 1; s = 1; break;
      case 5: return r;`);
  assert.equal(runF(src), 20, 'fixture 自身');
  const { code } = reloop(src);
  assert.equal(runF(code), 20, 'reloop 后等价');
  assert.doesNotMatch(code, /switch/, '应无 switch');
});

test('reloop: 嵌套循环', () => {
  // acc += i*j, i in 0..2, j in 0..2  => sum = 9 * (0+1+2)?  实算:Σi Σj i? 见下
  // 内外都跑:i:0..2, j:0..2, acc += i*j => (0+1+2)*(0+1+2)=9
  const src = machine(0, `
      case 0: acc = 0; i = 0; s = 1; break;
      case 1: s = i < 3 ? 2 : 9; break;
      case 2: j = 0; s = 3; break;
      case 3: s = j < 3 ? 4 : 5; break;
      case 4: acc = acc + i * j; j = j + 1; s = 3; break;
      case 5: i = i + 1; s = 1; break;
      case 9: return acc;`);
  assert.equal(runF(src), 9, 'fixture 自身');
  const { code } = reloop(src);
  assert.equal(runF(code), 9, 'reloop 后等价');
  assert.doesNotMatch(code, /switch/, '应无 switch');
  assert.ok((code.match(/while \(true\)/g) || []).length >= 2, '应有两层循环');
});

test('reloop: 不可约 CFG(两块互跳的多入口环)靠 __label__ 派发还原', () => {
  // {1,2} 互跳,从 0 的 cond 双入口进入 —— T1-T2 不可约。k 计数器保证终止。
  const src = machine(0, `
      case 0: acc = acc + 1; s = acc % 2 === 0 ? 1 : 2; break;
      case 1: acc = acc * 3 % 9973; k = k + 1; s = k < 6 ? 2 : 9; break;
      case 2: acc = (acc + 7) % 9973; k = k + 1; s = k < 6 ? 1 : 9; break;
      case 9: return acc;`, 'acc, k', 'acc = 3; k = 0;');
  const expected = runF(src);
  const { code } = reloop(src);
  assert.doesNotMatch(code, /switch/, 'li 应全结构化(不 bail)');
  assert.match(code, /_\$lbl/, '不可约环应用 __label__ 派发');
  assert.equal(runF(code), expected, 'reloop 后应等价');
});

test('reloop: 早返回(块内 if 提前 return)', () => {
  const src = machine(0, `
      case 0: r = 0; i = 0; s = 1; break;
      case 1: if (i === 3) { return 99; } s = i < 5 ? 2 : 3; break;
      case 2: r = r + i; i = i + 1; s = 1; break;
      case 3: return r;`);
  assert.equal(runF(src), 99, 'fixture:i 到 3 时提前返回');
  const { code } = reloop(src);
  assert.equal(runF(code), 99, 'reloop 后等价');
});

// —— 对抗验证 workflow 发现并修复的 5 个 bug 的回归(均为 side-effecting predicate / 隐藏转移)——
test('reloop 回归: to===els + 副作用谓词不丢副作用', () => {
  for (const tail of [
    's = ((acc = acc + 100), true) ? 2 : 2;',
    'if ((acc = acc + 100, false)) { s = 2; } else { s = 2; }',
  ]) {
    const src = machine(1, `      case 1: ${tail} break;\n      case 2: return acc;`, 'acc, r, i, j', 'acc = 0;');
    const expected = runF(src);
    const { code } = reloop(src);
    assert.doesNotMatch(code, /switch/, '应全结构化');
    assert.equal(runF(code), expected, `to===els 副作用应保留(tail=${tail})`);
  }
});

test('reloop 回归: 带边代码的 tail-if 不丢后继', () => {
  const src = machine(5,
    `      case 5: if (acc % 2 === 1) { acc = acc + 100; s = 6; } else { s = 7; } break;\n` +
    `      case 6: acc = acc + 1000; return acc;\n      case 7: acc = acc + 2000; return acc;`,
    'acc, r, i, j', 'acc = 1;');
  const expected = runF(src);
  const { code } = reloop(src);
  assert.doesNotMatch(code, /switch/, '应全结构化(边代码 tail-if 现已支持)');
  assert.equal(runF(code), expected, '边代码与后继均应保留');
});

test('reloop: 藏在逗号序列里的状态转移能正确结构化(曾经只能 bail)', () => {
  // 语句层的 `(a, b, state = N)` 与 `a; b; state = N;` 恒等价,摊平后按普通尾赋值处理。
  // 三元派发链选出来的叶子常是逗号序列形态,必须支持才能 reloop。
  const src = machine(0,
    `      case 0: acc = acc + 5; (r = 9, s = 1); break;\n      case 1: return acc + r;`,
    'acc, r, i, j', 'acc = 0; r = 0;');
  const expected = runF(src);
  const { code } = reloop(src);
  const bailed = /switch/.test(code);
  assert.ok(bailed || runF(code) === expected, '隐藏转移要么正确结构化要么安全 bail');
  assert.ok(!bailed, '序列尾转移现已支持');
  assert.equal(runF(code), expected, '摊平后语义必须一致');
});

test('reloop 回归: 真正藏起来的转移(函数体内赋值)仍安全 bail 而非误判终止', () => {
  // 状态赋值藏在 IIFE 里 —— 尾部形态认不出,但深扫能发现「块内确实改了 state」,
  // 此时必须 bail 退回已验证的 flat,绝不能当成终止块结构化。
  const src = machine(0,
    `      case 0: acc = acc + 5; (function () { s = 1; })(); break;\n      case 1: return acc;`,
    'acc, r, i, j', 'acc = 0; r = 0;');
  const { code } = reloop(src);
  assert.match(code, /switch/, '认不出的隐藏转移必须 bail');
});
