import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pipeline, createContext, createRegistry, parseCode, generateCode } from '../packages/core/index.js';
import { matchDispatcher, buildCFG, emitFlatMachine } from '../packages/core/src/utils/control-flow.js';
import _traverse from '@babel/traverse';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;
const here = path.dirname(fileURLToPath(import.meta.url));

/** 跑一个 transform,返回 { code, changed }。 */
function apply(name, source, options) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply(name, options ? { options } : undefined);
  return { code: pipe.code, changed: snap.changed };
}

/** 在隔离上下文里求值 `code`(定义 f)后调用 f()。 */
function runF(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 2000 });
  return ctx.__r;
}

// 打包状态机 fixture:s 为打包状态,a=3&s / b=3&(s>>2) 为位切片选择子,
// 嵌套 switch(a){switch(b)} 分发。语义等于:
//   r=0;i=0; while(i<5){r+=i;i++;} r*=2; return r;  => 20
const FLATTENED = `
function f() {
  var r, i;
  for (var s = 0; void 0 !== s;) {
    var a = 3 & s;
    var b = 3 & (s >> 2);
    switch (a) {
      case 0:
        switch (b) {
          case 0:
            r = 0; i = 0; s = 4; break;   // INIT (s=0)
          case 1:
            s = i < 5 ? 1 : 5; break;     // COND (s=4) 条件转移
        }
        break;
      case 1:
        switch (b) {
          case 0:
            r = r + i; i = i + 1; s = 4; break;  // BODY (s=1)
          case 1:
            r = r * 2; return r;                 // AFTER (s=5) 终止
        }
        break;
      case 2:
        s = 9999; break;                  // 死块:INIT 起不可达
    }
  }
}
`;

test('recover-control-flow: 压平后语义等价(可执行验证)', () => {
  assert.equal(runF(FLATTENED), 20, 'fixture 自身应算出 20');

  const { code, changed } = apply('recover-control-flow', FLATTENED);
  assert.equal(changed, 1, '应压平 1 个 dispatcher');
  assert.equal(runF(code), 20, '压平后结果应仍为 20');
});

test('recover-control-flow: 压平成单层 switch,丢弃选择子解码', () => {
  const { code } = apply('recover-control-flow', FLATTENED);
  const ast = parseCode(code);
  // 不再有 `var a = 3 & s` 之类的选择子解码。
  assert.ok(!/3 & s/.test(generateCode(ast)), '选择子解码应被丢弃');
  // 判别式应是状态变量 s,而非选择子 a。
  assert.match(code, /switch \(s\)/, '应对状态变量单层分发');
  assert.doesNotMatch(code, /switch \(a\)/, '不应再有对选择子的分发');
});

test('recover-control-flow: 死块被可达性剔除', () => {
  const { code } = apply('recover-control-flow', FLATTENED);
  // 死块的转移目标 9999 不可达,不应出现。
  assert.doesNotMatch(code, /9999/, '不可达死块应被剔除');
  // 可达状态:0, 4, 1, 5 —— 四个 case。
  const cases = [...code.matchAll(/case \d+:/g)].map((m) => m[0]);
  assert.equal(cases.length, 4, `应恰有 4 个可达 case,实际:${cases.join(' ')}`);
});

test('recover-control-flow: detect 对非分发器返回 null', () => {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load('for (var i = 0; i < 10; i++) { console.log(i); }');
  assert.equal(pipe.detect('recover-control-flow'), null);
});

test('recover-control-flow: 单层 dispatcher(无嵌套)也能压平', () => {
  // 选择子只有一个,switch 只有一层。语义:return 7。
  const src = `
    function f() {
      var out;
      for (var s = 2; void 0 !== s;) {
        var n = 15 & s;
        switch (n) {
          case 2: out = 7; s = 3; break;
          case 3: return out;
        }
      }
    }
  `;
  assert.equal(runF(src), 7);
  const { code, changed } = apply('recover-control-flow', src);
  assert.equal(changed, 1);
  assert.equal(runF(code), 7);
  assert.match(code, /switch \(s\)/);
});

test('smoke: multi-layer packed-switch machine flattens with verbatim CFG block fidelity', () => {
  const src = `
    function runMachine(x) {
      var acc = 0, out = [];
      for (var s = 0; s !== void 0;) {
        var lo = 3 & s, hi = 3 & (s >> 2);
        switch (lo) {
          case 0:
            switch (hi) {
              case 0: acc = x; out.push("start"); s = 1; break;
              case 1: out.push("loop:" + acc); acc--; s = acc > 0 ? 4 : 5; break;
              case 2: out.push("dead-0"); s = void 0; break;
            }
            break;
          case 1:
            switch (hi) {
              case 0: s = acc > 0 ? 4 : 6; break;
              case 1: out.push("done:" + acc); s = void 0; break;
              case 2: out.push("dead-1"); s = void 0; break;
            }
            break;
          case 2:
            switch (hi) {
              case 1: out.push("nonpos:" + acc); s = void 0; break;
            }
            break;
        }
      }
      return out.join(",");
    }
  `;
  const ast = parseCode(src);
  let desc = null;
  traverse(ast, { ForStatement(p) { if (!desc) { const d = matchDispatcher(p.node); if (d) { desc = d; p.stop(); } } } });
  assert.ok(desc);

  const cfg = buildCFG(desc);
  assert.ok(cfg);
  assert.equal(cfg.blocks.size, 5, '5 reachable states (dead states pruned)');

  const flat = emitFlatMachine(cfg);
  const loopNode = flat[1].type === 'LabeledStatement' ? flat[1].body : flat[1];
  const sw = loopNode.body.body[0];
  assert.equal(sw.cases.length, cfg.blocks.size);
  for (const c of sw.cases) {
    const blk = cfg.blocks.get(c.test.value);
    const a = c.consequent.slice(0, -1).map((x) => generateCode(x)).join('\n');
    const b = blk.stmts.map((x) => generateCode(x)).join('\n');
    assert.equal(a, b);
  }

  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(src);
  const snap = pipe.apply('recover-control-flow');
  assert.equal(snap.changed, 1);
  assert.doesNotMatch(pipe.code, /dead-0|dead-1/);
  for (const v of [-1, 0, 1, 3]) {
    const before = vm.runInNewContext(`${src}; runMachine(${v});`, Object.create(null));
    const after = vm.runInNewContext(`${pipe.code}; runMachine(${v});`, Object.create(null));
    assert.equal(after, before, `input=${v}`);
  }
});
