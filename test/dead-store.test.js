import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry } from '../packages/core/index.js';

function drop(source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply('drop-dead-store');
  return { code: pipe.code, changed: snap.changed };
}

function runF(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 2000 });
  return ctx.__r;
}

function assertEquivalent(src, msg) {
  const before = runF(src);
  const { code } = drop(src);
  assert.deepEqual(runF(code), before, msg ?? '删除后行为应等价');
  return code;
}

test('drop-dead-store: 随后被覆写、期间未读 → 删除', () => {
  const src = `function f(){ var x; x = "dead"; x = "live"; return x; }`;
  const code = assertEquivalent(src);
  assert.doesNotMatch(code, /"dead"/, '死赋值应被删除');
  assert.match(code, /"live"/);
});

test('drop-dead-store: 覆写前被读 → 保留', () => {
  const src = `function f(){ var x, seen; x = "dead"; seen = x; x = "live"; return seen + x; }`;
  const before = runF(src);
  const { code, changed } = drop(src);
  assert.equal(changed, 0, '中间被读则不能删');
  assert.equal(runF(code), before);
});

test('drop-dead-store: 解码后残留的编码源串被清掉,仍在用的保留', () => {
  // En 解码后无人读、随后被覆写 → 删;To 仍被循环读 → 留
  const src = `function f(){
    var En, To, out = "", i = 0, v;
    En = "\\u02C9\\u02C8";
    En = "reused";
    To = "\\u015D\\u0158";
    while (i < To.length) { v = To.charCodeAt(i) - 233; out += String.fromCharCode(v); i++; }
    return En + out;
  }`;
  const code = assertEquivalent(src);
  assert.doesNotMatch(code, /\\u02C9|ˉ/, '死源串应删除');
  assert.match(code, /\\u015D|ŝ/, '仍被循环读取的源串必须保留');
});

test('drop-dead-store: 闭包可能读到 → 保留', () => {
  const src = `function f(){
    var x; var peek = function(){ return x; };
    x = "dead";
    var seen = peek();
    x = "live";
    return seen + "|" + x;
  }`;
  const before = runF(src);
  const { code, changed } = drop(src);
  assert.equal(changed, 0, '被闭包引用则不能删');
  assert.equal(runF(code), before);
});

test('drop-dead-store: 中途 return 跳出序列 → 保留', () => {
  const src = `function f(){
    var x, out;
    try {
      x = "dead";
      if (1) return "early";
      x = "live";
    } finally { out = x; }
  }`;
  const before = runF(src);
  const { code, changed } = drop(src);
  assert.equal(changed, 0, '中途可能跳出序列则不能删(finally 会读到)');
  assert.equal(runF(code), before);
});

test('drop-dead-store: try 内中途抛异常、catch 读到该值 → 保留', () => {
  const src = `function f(){
    var x, seen;
    try { x = "dead"; boom(); x = "live"; } catch (e) { seen = x; }
    return String(seen);
  }`;
  const before = runF(src);
  const { code, changed } = drop(src);
  assert.equal(changed, 0, 'catch 能读到该值则不能删');
  assert.equal(runF(code), before);
});

test('drop-dead-store: 循环体内被覆写(每轮重置)仍等价', () => {
  const src = `function f(){
    var out = "", x;
    for (var i = 0; i < 3; i++) { x = "dead"; x = "live"; out += x; }
    return out;
  }`;
  const code = assertEquivalent(src);
  assert.equal(runF(src), 'livelivelive');
  assert.doesNotMatch(code, /"dead"/);
});

test('drop-dead-store: 只删赋值语句,不动 var 声明', () => {
  const src = `function f(){ var x = "decl"; x = "live"; return x; }`;
  const { code } = drop(src);
  assert.match(code, /var x = "decl"/, 'var 声明不在本 transform 职责内');
});
