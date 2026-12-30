import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCode } from '../packages/core/index.js';
import { interpret, describe as desc } from '../packages/core/src/utils/interpret.js';

/**
 * 用「状态号 → 源码」的字典搭一个最小状态图。
 * 真实目标的派发编码由各站点工具负责拆解,这里只验解释器本身。
 */
function graph(map, opts = {}) {
  const blocks = new Map();
  for (const [state, src] of Object.entries(map)) {
    const ast = parseCode(src);
    const stmts = ast.program.body;
    blocks.set(Number(state), { stmts, succ: successorsOf(stmts) });
  }
  return (start, extra = {}) => interpret(start, {
    blockOf: (s) => blocks.get(s) ?? null,
    stateVar: 'p',
    maxSteps: 200,
    ...opts,
    ...extra,
  });
}

/** 从语句里抽出所有 `p = <数字>` / `p = c ? <数字> : <数字>` 的后继(与站点工具同法)。 */
function successorsOf(stmts) {
  const out = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'AssignmentExpression' && n.left?.name === 'p') {
      const r = n.right;
      if (r.type === 'NumericLiteral') out.add(r.value);
      else if (r.type === 'ConditionalExpression') {
        for (const b of [r.consequent, r.alternate]) if (b.type === 'NumericLiteral') out.add(b.value);
      }
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v.type === 'string') walk(v);
    }
  };
  stmts.forEach(walk);
  return [...out];
}

/** 取某状态那一步里某个变量的求值结果。 */
function noteAt(res, state, name) {
  const step = res.steps.find((s) => s.state === state);
  return step?.notes.find((n) => n.name === name)?.value;
}

test('碎片拼串:跨状态的 a + b 能求出完整属性名', () => {
  const run = graph({
    1: 'a = "conte", p = 2',
    2: 'b = "ntWi", p = 3',
    3: 'c = "ndow", p = 4',
    4: 'd = a + b + c, p = 5',
    5: 'return [d];',
  });
  const res = run(1);
  assert.equal(res.stop, 'return');
  assert.deepEqual(noteAt(res, 4, 'd'), { t: 'k', v: 'contentWindow' });
});

test('不透明谓词:!typeof(x) 恒为 false,整条位运算链能算成常量', () => {
  // 常见常量不透明谓词形态:E 恒 0,于是 x 恒等于 i
  const run = graph({
    1: 'i = 47, p = 2',
    2: 'f = window["SVGTransform"], p = 3',
    3: 'b = typeof f, p = 4',
    4: 'S = !b, p = 5',
    5: 'E = S + 0, p = 6',
    6: 'C = i & E, p = 7',
    7: 'R = ~E, p = 8',
    8: 'T = i & R, p = 9',
    9: 'M = C + T, p = 10',
    10: 'A = M - i, p = 11',
    11: 'x = A + i, p = 12',
    12: 'p = x ? 13 : 14',
    13: 'return ["真分支"];',
    14: 'return ["假分支"];',
  });
  const res = run(1);
  assert.deepEqual(noteAt(res, 4, 'S'), { t: 'k', v: false });
  assert.deepEqual(noteAt(res, 11, 'x'), { t: 'k', v: 47 });
  assert.equal(res.steps.find((s) => s.state === 12).branch, 'resolved');
  assert.equal(res.steps.at(-1).state, 13, '恒真谓词应走真分支');
});

test('依赖环境的条件会停下,不会瞎猜', () => {
  const run = graph({
    1: 'v = document["all"], p = 2',
    2: 'p = v ? 3 : 4',
    3: 'return [1];',
    4: 'return [0];',
  });
  const res = run(1);
  assert.equal(res.stop, 'unknown-branch');
  assert.equal(res.at, 2);
  assert.equal(res.steps.at(-1).branch, 'unknown');
  assert.deepEqual(res.steps.at(-1).succ, [3, 4]);
});

test('人工假设能让未定分支继续走,并如实标为 assumed', () => {
  const run = graph({
    1: 'v = document["all"], p = 2',
    2: 'p = v ? 3 : 4',
    3: 'return [1];',
    4: 'return [0];',
  });
  const res = run(1, { assume: new Map([[2, 4]]) });
  assert.equal(res.stop, 'return');
  assert.equal(res.steps.find((s) => s.state === 2).branch, 'assumed');
  assert.equal(res.steps.at(-1).state, 4);
});

test('属性读取按来历记录,且只记首次', () => {
  const run = graph({
    1: 'a = window["Foo"], p = 2',
    2: 'b = a["Bar"], p = 3',
    3: 'c = window["Foo"], p = 4',
    4: 'return [c];',
  });
  const res = run(1);
  assert.deepEqual([...res.reads.keys()], ['window["Foo"]', 'window["Foo"]["Bar"]']);
  assert.equal(res.reads.get('window["Foo"]'), 1, '重复读取只记首次出现的状态');
});

test('数组:字面量、下标写、别名共享同一引用', () => {
  const run = graph({
    1: 'v = [0, 0, 0], p = 2',
    2: 'v[0] = 1, W = v, p = 3',
    3: 'W[1] = 1, p = 4',
    4: 'return [v];',
  });
  const res = run(1);
  assert.deepEqual(res.env.get('v'), { t: 'k', v: [1, 1, 0] }, '经别名写入应反映到原数组');
  assert.equal(res.env.get('W').v, res.env.get('v').v, '别名必须是同一个引用');
});

test('★安全:已知数组流进无法建模的调用后即污染,不再报过期内容', () => {
  // 这是实战里差点让我得出错误结论的形态:push 之后再读 length,
  // 若继续沿用模型里的旧数组,会拿到假的 0。
  const run = graph({
    1: 'v = [], p = 2',
    2: 'f = v["push"], p = 3',
    3: 'f.call(v, 30), p = 4',
    4: 'n = v["length"], p = 5',
    5: 'p = n === 0 ? 6 : 7',
    6: 'return ["空"];',
    7: 'return ["非空"];',
  });
  const res = run(1);
  const n = noteAt(res, 4, 'n');
  assert.notEqual(n?.t, 'k', 'push 之后的 length 必须是未知,不能是 0');
  assert.equal(res.stop, 'unknown-branch', '基于被污染的值不得解析分支');
  assert.equal(res.at, 5);
});

test('★安全:对象作为实参传进调用后同样污染', () => {
  const run = graph({
    1: 'v = [1, 2], p = 2',
    2: 'mutate(v), p = 3',
    3: 'n = v["length"], p = 4',
    4: 'return [n];',
  });
  const res = run(1);
  assert.notEqual(noteAt(res, 3, 'n')?.t, 'k');
});

test('★安全:复合赋值与未知运算一律退化为未知', () => {
  const run = graph({
    1: 'a = 1, p = 2',
    2: 'a += unknownThing, p = 3',
    3: 'b = a + 1, p = 4',
    4: 'c = 5 instanceof Array, p = 5',
    5: 'return [b];',
  });
  const res = run(1);
  assert.notEqual(noteAt(res, 2, 'a')?.t, 'k');
  assert.notEqual(noteAt(res, 3, 'b')?.t, 'k');
  assert.notEqual(noteAt(res, 4, 'c')?.t, 'k', 'instanceof 不在可求值算子里,必须退化');
});

test('★安全:一侧未知的比较不得求值', () => {
  const run = graph({
    1: 'a = typeof window["X"], p = 2',
    2: 'b = a === "undefined", p = 3',
    3: 'p = b ? 4 : 5',
    4: 'return [1];',
    5: 'return [0];',
  });
  const res = run(1);
  assert.notEqual(noteAt(res, 2, 'b')?.t, 'k', 'typeof 结果与字面量比较,结果仍未知');
  assert.equal(res.stop, 'unknown-branch');
});

test('in 运算符保留来历、不猜真假', () => {
  const run = graph({
    1: 'r = "all", p = 2',
    2: 'n = r in document, p = 3',
    3: 'p = n ? 4 : 5',
    4: 'return [1];',
    5: 'return [0];',
  });
  const res = run(1);
  assert.equal(desc(noteAt(res, 2, 'n')), '"all" in document');
  assert.equal(res.stop, 'unknown-branch');
});

test('逻辑与三元:左侧未知时整体未知,已知时短路', () => {
  const run = graph({
    1: 'a = 0 && window["X"], p = 2',
    2: 'b = 1 || window["Y"], p = 3',
    3: 'c = document["z"] && 1, p = 4',
    4: 'return [a];',
  });
  const res = run(1);
  assert.deepEqual(noteAt(res, 1, 'a'), { t: 'k', v: 0 });
  assert.deepEqual(noteAt(res, 2, 'b'), { t: 'k', v: 1 });
  assert.notEqual(noteAt(res, 3, 'c')?.t, 'k');
});

test('状态未写 stateVar 或无法解析时如实停下', () => {
  const noWrite = graph({ 1: 'a = 1, p = 2', 2: 'b = 2;' });
  assert.equal(noWrite(1).stop, 'no-write');

  const missing = graph({ 1: 'a = 1, p = 99' });
  const r = missing(1);
  assert.equal(r.stop, 'unresolvable');
  assert.equal(r.steps.at(-1).state, 99);
});

test('步数上限会兜住自环,不会挂死', () => {
  const run = graph({ 1: 'n = 1, p = 1' });
  const res = run(1, { maxSteps: 25 });
  assert.equal(res.stop, 'max-steps');
  assert.equal(res.steps.length, 25);
});

test('varint 写入器形态:能把整段分支算成常量', () => {
  const run = graph({
    1: 'M = 433, p = 2',
    2: 'A = M <= 127, p = 3',
    3: 'I = M <= 16383, p = 4',
    4: 'hi = M >> 8 | 128, p = 5',
    5: 'lo = M & 255, p = 6',
    6: 'p = A ? 7 : 8',
    7: 'return ["单字节"];',
    8: 'p = I ? 9 : 10',
    9: 'return ["双字节"];',
    10: 'return ["更长"];',
  });
  const res = run(1);
  assert.equal(res.steps.at(-1).state, 9);
  assert.deepEqual(noteAt(res, 4, 'hi'), { t: 'k', v: 129 });
  assert.deepEqual(noteAt(res, 5, 'lo'), { t: 'k', v: 177 });
});
