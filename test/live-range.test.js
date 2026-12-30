// 变量活跃区间拆分:把「一个名字装二十种东西」拆成二十个名字。
// 纯改名,验收标准是**可执行等价** —— 拆错了程序就读到别人的值,而且几乎看不出来。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as t from '@babel/types';
import { parseCode, generateCode } from '../packages/core/index.js';
import { emitFlatMachine } from '../packages/core/src/utils/control-flow.js';
import { splitLiveRanges } from '../packages/core/src/utils/live-range.js';

/** 用「状态号 → 源码」搭 CFG(后继从 `p = N` 读)。 */
function cfgOf(map, entries = [0], vars = 'a, b, o, k, OUT') {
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
      for (const key of t.VISITOR_KEYS[n.type] ?? []) {
        const c = n[key];
        if (Array.isArray(c)) c.forEach(scan);
        else scan(c);
      }
    };
    stmts.forEach(scan);
    blocks.set(Number(state), { stmts, successors: [...succ] });
  }
  const initDecl = parseCode(`var p = arguments[0], ${vars};`).program.body[0];
  const test = parseCode('void 0 !== p;').program.body[0].expression;
  return { blocks, entryStates: entries, stateVar: 'p', initDecl, initNode: initDecl.declarations[0].init, test };
}

/** 把 CFG 发射成可执行函数并跑出 OUT。 */
function run(cfg, entry = 0, added = []) {
  const decl = t.cloneNode(cfg.initDecl, true);
  for (const n of added) decl.declarations.push(t.variableDeclarator(t.identifier(n)));
  const emitted = emitFlatMachine({ ...cfg, initDecl: decl });
  const src = `(function m(){ var OUT = []; ${generateCode(t.program(emitted))} return OUT; })`;
  return JSON.stringify(vm.runInNewContext(src, Object.create(null), { timeout: 5000 })(entry));
}

test('两段互不相干的活跃区间 → 拆成两个名字,行为不变', () => {
  const src = {
    0: 'a = "first"; OUT.push(a); p = 1;',
    1: 'a = 42; OUT.push(a); p = void 0;',
  };
  const before = run(cfgOf(src));
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(r.webs, 2, 'a 应有两个 web');
  assert.equal(r.added.length, 2);
  const code = [...cfg.blocks.values()].map((b) => b.stmts.map(generateCode).join('')).join('');
  assert.doesNotMatch(code, /\ba\b/, '两个 web 都该换名');
  assert.equal(run(cfg, 0, r.added), before);
});

test('两条路径汇合到同一个使用点 → 必须并成一个 web,不许拆', () => {
  const src = {
    0: 'p = OUT.length === 0 ? 1 : 2;',
    1: 'a = "A"; p = 3;',
    2: 'a = "B"; p = 3;',
    3: 'OUT.push(a); p = void 0;',
  };
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(r.webs, 1, '共享使用点的两个定义必须同属一个 web');
  assert.equal(r.added.length, 0, '只有一个 web 时不改名');
});

test('部分汇合:能拆的拆,该并的并', () => {
  // a 的第一段被 1/2 共享;第二段(状态 4)独立
  const src = {
    0: 'p = OUT.length === 0 ? 1 : 2;',
    1: 'a = "A"; p = 3;',
    2: 'a = "B"; p = 3;',
    3: 'OUT.push(a); p = 4;',
    4: 'a = 99; OUT.push(a); p = void 0;',
  };
  const before = run(cfgOf(src));
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(r.webs, 2);
  assert.equal(run(cfg, 0, r.added), before);
});

test('★安全:被闭包引用过的名字整个不碰', () => {
  const src = {
    0: 'a = "x"; k = function () { return a; }; p = 1;',
    1: 'a = "y"; OUT.push(k()); p = void 0;',
  };
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(r.added.length, 0, '闭包看的是同一个绑定,拆开就变了');
  const code = [...cfg.blocks.values()].map((b) => b.stmts.map(generateCode).join('')).join('');
  assert.match(code, /return a;/);
});

test('★安全:状态变量与调用方指定的 skip 名单不碰', () => {
  const src = { 0: 'a = 1; p = 1;', 1: 'a = 2; OUT.push(a); p = void 0;' };
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg, { skip: new Set(['a']) });
  assert.equal(r.added.length, 0);
});

test('★安全:未初始化读取(⊥)与后续定义共享使用点时必须并进同一个 web', () => {
  // 状态 1 读 a 时,可能来自「从没赋值」(经 0→1)也可能来自状态 2 的赋值(经 2→1)
  const src = {
    0: 'p = 1;',
    1: 'OUT.push(a === undefined ? "undef" : a); p = OUT.length < 2 ? 2 : 3;',
    2: 'a = "set"; p = 1;',
    3: 'p = void 0;',
  };
  const before = run(cfgOf(src));
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(r.webs, 1, '⊥ 与真实定义共享使用点 → 同一个 web');
  assert.equal(run(cfg, 0, r.added), before);
});

test('★安全:if 臂里的定义按「可能到达」处理,不许当成必然覆盖', () => {
  const src = {
    0: 'a = "outer"; if (OUT.length > 0) { a = "inner"; } p = 1;',
    1: 'OUT.push(a); p = void 0;',
  };
  const before = run(cfgOf(src));
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(r.webs, 1, '两个定义都能到达同一个使用点 → 必须并');
  assert.equal(run(cfg, 0, r.added), before);
});

test('复合赋值 x += y:既是读又是写,读的那次必须并进旧 web', () => {
  const src = {
    0: 'a = "ab"; p = 1;',
    1: 'a += "cd"; OUT.push(a); p = void 0;',
  };
  const before = run(cfgOf(src));
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(r.webs, 1);
  assert.equal(run(cfg, 0, r.added), before);
  assert.equal(before, '["abcd"]');
});

test('★安全:环上的定义与使用不会被拆错', () => {
  const src = {
    0: 'a = 0; p = 1;',
    1: 'a = a + 1; OUT.push(a); p = a < 3 ? 1 : 2;',
    2: 'p = void 0;',
  };
  const before = run(cfgOf(src));
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(run(cfg, 0, r.added), before);
  assert.equal(before, '[1,2,3]');
});

test('多个名字各自独立拆分', () => {
  const src = {
    0: 'a = "a1"; b = "b1"; OUT.push(a + b); p = 1;',
    1: 'a = "a2"; b = "b2"; OUT.push(a + b); p = void 0;',
  };
  const before = run(cfgOf(src));
  const cfg = cfgOf(src);
  const r = splitLiveRanges(cfg);
  assert.equal(r.webs, 4, 'a 与 b 各两个 web');
  assert.equal(run(cfg, 0, r.added), before);
});
