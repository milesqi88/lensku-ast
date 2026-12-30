import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry } from '../packages/core/index.js';

function fold(source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply('fold-string-concat');
  return { code: pipe.code, changed: snap.changed };
}

function runF(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 2000 });
  return ctx.__r;
}

/** 折叠前后 f() 必须完全等价。 */
function assertEquivalent(src, msg) {
  const before = runF(src);
  const { code } = fold(src);
  assert.deepEqual(runF(code), before, msg ?? '折叠后行为应等价');
  return code;
}

test('fold-string-concat: 相邻分片折叠', () => {
  const src = `function f(){ var x = "ob"; x += "jec"; x += "t"; return x; }`;
  const code = assertEquivalent(src);
  assert.match(code, /"object"/);
  assert.doesNotMatch(code, /\+=/, '分片语句应被删除');
});

test('fold-string-concat: 被无关语句打散的分片', () => {
  const src = `function f(){
    var a = 0, b = 0;
    var x = "ob";
    a = 1;
    x += "jec";
    b = 2;
    x += "t";
    return x + a + b;
  }`;
  const code = assertEquivalent(src);
  assert.match(code, /"object"/, '跨无关语句也应折叠');
  assert.doesNotMatch(code, /\+=/);
});

test('fold-string-concat: 交错的多条链各自折叠', () => {
  const src = `function f(){
    var x = "mou", y = "foc";
    x += "se";
    y += "us";
    x += "move";
    y += "in";
    return x + "|" + y;
  }`;
  const code = assertEquivalent(src);
  assert.match(code, /"mousemove"/);
  assert.match(code, /"focusin"/);
});

test('fold-string-concat: split/reverse/join 反转惯用法', () => {
  const src = `function f(){
    var x = "ll";
    x += "ac";
    x = x.split("").reverse().join("");
    return x;
  }`;
  const code = assertEquivalent(src);
  assert.match(code, /"call"/, '"llac" 反转应得 "call"');
  assert.doesNotMatch(code, /reverse/, '反转语句应被折掉');
});

test('fold-string-concat: 语义闸门 —— 中途读取则就地结算(保住部分值)', () => {
  // mid 必须看到 "ob",不能被折叠成 "object"
  const src = `function f(){
    var x = "ob";
    x += "jec";
    var mid = x;
    x += "t";
    return mid + "|" + x;
  }`;
  const code = assertEquivalent(src, '中途读取处的部分值必须保持');
  assert.equal(runF(src), 'objec|object');
  assert.match(code, /"objec"/, '结算点前的累计值写回锚点');
});

test('fold-string-concat: 语义闸门 —— 闭包引用该变量则不跟踪', () => {
  const src = `function f(){
    var x = "ob";
    var peek = function () { return x; };
    x += "jec";
    var seen = peek();
    x += "t";
    return seen + "|" + x;
  }`;
  const before = runF(src);
  const { code, changed } = fold(src);
  assert.equal(changed, 0, '被闭包引用的变量不应被折叠');
  assert.equal(runF(code), before);
});

test('fold-string-concat: 语义闸门 —— 没有字面量锚点则不折叠', () => {
  // x 起头是外部值,+= 不能并进去
  const src = `function f(){ var x = String(1); x += "a"; x += "b"; return x; }`;
  const before = runF(src);
  const { code, changed } = fold(src);
  assert.equal(changed, 0, '无字面量锚点不折叠');
  assert.equal(runF(code), before);
});

test('fold-string-concat: 循环内重复执行仍等价(锚点是绝对赋值)', () => {
  const src = `function f(){
    var out = "";
    for (var i = 0; i < 3; i++) {
      var x = "a";
      x += "b";
      out += x;
    }
    return out;
  }`;
  const code = assertEquivalent(src, '锚点每轮重置,折叠后重复执行仍等价');
  assert.equal(runF(src), 'ababab');
  assert.match(code, /"ab"/);
});

test('fold-string-concat: 语义闸门 —— 中途被其他形态改写则结算', () => {
  const src = `function f(){
    var x = "ab";
    x += "cd";
    x = x.toUpperCase();
    x += "ef";
    return x;
  }`;
  const code = assertEquivalent(src);
  assert.equal(runF(src), 'ABCDef');
  assert.match(code, /"abcd"/, 'toUpperCase 前应结算为 "abcd"');
});
