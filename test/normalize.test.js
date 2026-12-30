import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pipeline, createContext, createRegistry } from '../packages/core/index.js';

function run(code, name, opts) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext() });
  pipe.load(code);
  const snap = pipe.apply(name, opts);
  return { out: pipe.code, changed: snap.changed };
}

test('normalize-logical: a&&b / a||b 语句还原为 if', () => {
  const { out } = run('a && b();\nc || d();', 'normalize-logical');
  assert.match(out, /if\s*\(a\)\s*{\s*b\(\);?\s*}/);
  assert.match(out, /if\s*\(!c\)\s*{\s*d\(\);?\s*}/);
});

test('restore-ternary: 语句三元与赋值三元', () => {
  const a = run('test ? foo() : bar();', 'restore-ternary').out;
  assert.match(a, /if\s*\(test\)/);
  assert.match(a, /else/);
  const b = run('x = test ? 1 : 2;', 'restore-ternary').out;
  assert.match(b, /x = 1/);
  assert.match(b, /x = 2/);
});

test('restore-sequence: 逗号表达式与多声明 var 拆分', () => {
  const a = run('a(), b(), c();', 'restore-sequence').out;
  assert.match(a, /a\(\);\s*b\(\);\s*c\(\);/);
  const b = run('var x = 1, y = 2;', 'restore-sequence').out;
  assert.match(b, /var x = 1;\s*var y = 2;/);
  // for 内的多声明不拆
  const c = run('for (var i = 0, n = 10; i < n; i++) {}', 'restore-sequence').out;
  assert.match(c, /for \(var i = 0, n = 10;/);
});

test('normalize-block: 单语句体补块 + for-init 提升', () => {
  assert.match(run('if (x) y();', 'normalize-block').out, /if\s*\(x\)\s*{\s*y\(\);?\s*}/);
  assert.match(run('while (x) y();', 'normalize-block').out, /while\s*\(x\)\s*{/);
  const hoist = run('for (var a = 1, b = 2; b > 0; b--) c();', 'normalize-block').out;
  assert.match(hoist, /var a = 1;/);
  assert.match(hoist, /for \(var b = 2;/);
});

test('normalize-block: else-if 链不被误包块', () => {
  const out = run('if (a) {b();} else if (c) {d();}', 'normalize-block').out;
  assert.match(out, /else if\s*\(c\)/);
});

test('restore-return: 逗号/三元/二元-三元展开', () => {
  const seq = run('function f(){ return a(), b(), c(); }', 'restore-return').out;
  assert.match(seq, /a\(\);\s*b\(\);\s*return c\(\);/);
  const cond = run('function f(){ return t ? 1 : 2; }', 'restore-return').out;
  assert.match(cond, /if\s*\(t\)\s*{\s*return 1;?\s*}/);
  const bin = run('function f(){ return x + (t ? 1 : 2); }', 'restore-return').out;
  assert.match(bin, /return x \+ 1/);
  assert.match(bin, /return x \+ 2/);
});

test('constant-fold: 纯字面量与常见 !![]/+[] 惯用式', () => {
  assert.match(run('var a = "foo" + "bar";', 'constant-fold').out, /"foobar"/);
  assert.match(run('var a = 0x1 + 0x2 * 0x3;', 'constant-fold').out, /var a = 7/);
  assert.match(run('var a = !![];', 'constant-fold').out, /var a = true/);
  assert.match(run('var a = +[];', 'constant-fold').out, /var a = 0/);
});

test('constant-fold: 不碰含标识符的表达式(安全边界)', () => {
  const { out, changed } = run('var a = x + 1;', 'constant-fold');
  assert.equal(changed, 0);
  assert.match(out, /x \+ 1/);
});

test('applyGroup: 整组 fixpoint 收敛(单步 fixpoint 收敛不了交叉产出)', () => {
  // 归一化 pass 互相生成工作:restore-sequence 拆出的语句里又有新的短路/三元,
  // 而 normalize-logical/restore-ternary 早已跑过。实测 JD 上"跑完"后再跑一轮
  // 仍有 +100/+37/+22 改动 —— 故整组必须能反复到不动点。
  const steps = [
    { use: 'normalize-logical' },
    { use: 'restore-ternary' },
    { use: 'restore-sequence' },
  ];
  // 逗号里裹着短路,短路右侧又是三元 —— 逐步跑一轮无法全部展开。
  const src = 'a(), b && (c ? d() : e()), f();';

  const single = new Pipeline({ registry: createRegistry(), context: createContext() });
  single.load(src);
  for (const s of steps) single.apply(s.use, { repeat: 'fixpoint' });

  const grouped = new Pipeline({ registry: createRegistry(), context: createContext() });
  grouped.load(src);
  const snap = grouped.applyGroup(steps, { repeat: 'fixpoint' });

  assert.ok(snap.rounds > 1, `整组应需多轮收敛,实得 ${snap.rounds} 轮`);
  // 整组收敛后,语句位不应再有未展开的短路/三元。
  assert.doesNotMatch(grouped.code, /&&/, '整组结果仍有未展开的短路');
  assert.notEqual(grouped.code, single.code, '整组结果应比逐步一轮更彻底');
});

test('applyGroup: 记录为 group 步骤,可确定性重放', () => {
  const src = 'a(), b && c(), d();';
  const p1 = new Pipeline({ registry: createRegistry(), context: createContext() });
  p1.load(src);
  p1.applyGroup([{ use: 'normalize-logical' }, { use: 'restore-sequence' }], { repeat: 'fixpoint', label: 'norm' });
  const recipe = p1.toRecipe({ site: 'x', input: 'y.js' });
  assert.ok('group' in recipe.steps[0], '历史应记录为 group 步骤');
  assert.equal(recipe.steps[0].repeat, 'fixpoint');

  const p2 = new Pipeline({ registry: createRegistry(), context: createContext() });
  p2.load(src);
  p2.run(recipe);
  assert.equal(p2.code, p1.code, 'group 配方重放应与交互结果一致');
});

test('constant-fold: 负数字面量不自折叠(fixpoint 收敛)', () => {
  // 回归:valueToNode(-5) 会生成 UnaryExpression,曾导致每轮都"折叠"成自身、永不收敛。
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext() });
  pipe.load('var a = -0x5; var b = 0x1 - 0x3;');
  const snap = pipe.apply('constant-fold', { repeat: 'fixpoint' });
  assert.ok(snap.changed < 10, `应快速收敛,实得 ${snap.changed}`);
});

test('fixpoint: 归一化反复跑到不动点', () => {
  // 嵌套三元语句需多轮才能完全展开。
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext() });
  pipe.load('a ? (b ? c() : d()) : e();');
  const snap = pipe.apply('restore-ternary', { repeat: 'fixpoint' });
  assert.ok(snap.changed >= 2, `嵌套三元应多轮展开,实得 ${snap.changed}`);
  // 展开后不应再有条件表达式残留在语句位置
  assert.doesNotMatch(pipe.code, /\?[^:]*:/);
});
