import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry } from '../packages/core/index.js';

function decode(source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply('decode-charcode-loop');
  return { code: pipe.code, changed: snap.changed };
}

function runF(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 2000 });
  return ctx.__r;
}

/** 用 XOR key 编码一个字符串(生成 fixture 的源串)。 */
function encodeXor(str, key) {
  return [...str].map((ch) => String.fromCharCode(key ^ ch.charCodeAt(0))).join('');
}
function encodeSub(str, key) {
  return [...str].map((ch) => String.fromCharCode(ch.charCodeAt(0) + key)).join('');
}

test('decode-charcode-loop: XOR 解码循环 → 字面量', () => {
  const enc = JSON.stringify(encodeXor('srcElement', 698));
  const src = `function f(){
    var s = ${enc}, p = "", i = 0;
    while (i < s.length) { var v = 698 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    return p;
  }`;
  assert.equal(runF(src), 'srcElement', 'fixture 自身');
  const { code, changed } = decode(src);
  assert.equal(changed, 1);
  assert.doesNotMatch(code, /charCodeAt|fromCharCode/, '解码后应无 charcode 运算');
  assert.match(code, /"srcElement"/, '应内联解码串');
  assert.equal(runF(code), 'srcElement', '解码后等价');
});

test('decode-charcode-loop: 减法解码循环 → 字面量', () => {
  const enc = JSON.stringify(encodeSub('touchmove', 233));
  const src = `function f(){
    var s = ${enc}, p = "", i = 0;
    while (i < s.length) { var v = s.charCodeAt(i) - 233; p += String.fromCharCode(v); i++; }
    return p;
  }`;
  assert.equal(runF(src), 'touchmove');
  const { code } = decode(src);
  assert.match(code, /"touchmove"/);
  assert.equal(runF(code), 'touchmove');
});

test('decode-charcode-loop: 保全后置状态(IDX 被解码后读取)', () => {
  const enc = JSON.stringify(encodeXor('abc', 42));
  // 解码后读取 i(应等于 s.length=3)——替换须把 i 设为末值。
  const src = `function f(){
    var s = ${enc}, p = "", i = 0;
    while (i < s.length) { var v = 42 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    return p + ":" + i;
  }`;
  const expected = runF(src);
  const { code } = decode(src);
  assert.equal(runF(code), expected, 'IDX 后置值应保全');
  assert.equal(expected, 'abc:3');
});

test('decode-charcode-loop: 安全闸门 —— 源串非字面量则跳过', () => {
  const src = `function f(){
    var s = window.x, p = "", i = 0;
    while (i < s.length) { var v = 1 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    return p;
  }`;
  const { changed, code } = decode(src);
  assert.equal(changed, 0, '源串非字面量应跳过');
  assert.match(code, /charCodeAt/, '循环保留');
});

test('decode-charcode-loop: 安全闸门 —— ACC 前置非空则跳过', () => {
  const enc = JSON.stringify(encodeXor('xy', 5));
  const src = `function f(){
    var s = ${enc}, p = "PREFIX", i = 0;
    while (i < s.length) { var v = 5 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    return p;
  }`;
  const { changed } = decode(src);
  assert.equal(changed, 0, 'ACC 非空("PREFIX")应跳过,避免丢前缀');
});

test('decode-charcode-loop: 安全闸门 —— IDX 前置非 0 则跳过', () => {
  const enc = JSON.stringify(encodeXor('hello', 7));
  const src = `function f(){
    var s = ${enc}, p = "", i = 2;
    while (i < s.length) { var v = 7 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    return p;
  }`;
  const { changed } = decode(src);
  assert.equal(changed, 0, 'IDX 非 0(=2)应跳过');
});

// ── 对抗验证回归组 ───────────────────────────────────────────────────
// 下面每条都是对抗 workflow 实测逼出来的反例(旧版本在这些上会「解码但改语义」)。
// 判定标准:要么跳过(changed=0),要么解码后 f() 完全等价 —— 绝不允许解码却改语义。

/** 安全 = 跳过,或解码后 f() 返回值不变。 */
function assertSafe(name, src) {
  let before;
  try { before = JSON.stringify({ v: runF(src) }); } catch (e) { before = JSON.stringify({ err: e.message }); }
  const { code, changed } = decode(src);
  if (changed === 0) return; // 保守跳过,安全
  let after;
  try { after = JSON.stringify({ v: runF(code) }); } catch (e) { after = JSON.stringify({ err: e.message }); }
  assert.equal(after, before, `${name}: 解码了(changed=${changed})却改变了语义`);
}

const ADVERSARIAL = {
  '闭包(函数声明)改写 SRC': 'function f(){ var S="abc"; var A=""; var I=0; function mut(){ S="XYZ"; } mut(); while(I<S.length){ var T=S.charCodeAt(I); A+=String.fromCharCode(T); I++; } return A; }',
  '闭包(IIFE)改写 SRC': 'function f(){ var S="abc"; var A=""; var I=0; (function(){S="XYZ";})(); while(I<S.length){ var T=S.charCodeAt(I); A+=String.fromCharCode(T); I++; } return A; }',
  '闭包预填 ACC': 'function f(){ var S="abc"; var A=""; var I=0; function g(){A="Z";} g(); while(I<S.length){ var T=S.charCodeAt(I); A+=String.fromCharCode(T); I++; } return A; }',
  '闭包推进 IDX': 'function f(){ var S="abc"; var A=""; var I=0; function g(){I=2;} g(); while(I<S.length){ var T=S.charCodeAt(I); A+=String.fromCharCode(T); I++; } return A; }',
  '中间 if 里重赋值 SRC': 'function f(){ var S="abc"; var A=""; var I=0; if(true) S="XYZ"; while(I<S.length){ var T=S.charCodeAt(I); A+=String.fromCharCode(T); I++; } return A; }',
  '中间 += 追加 SRC': 'function f(){ var S="AB"; var A=""; var I=0; var T; S+="CD"; while(I<S.length){T=S.charCodeAt(I);A+=String.fromCharCode(T);I++;} return A; }',
  '中间解构重赋值 SRC': 'function f(){ var S="AAAA"; var A=""; var I=0; var T; [S]=["BBBB"]; while(I<S.length){T=S.charCodeAt(I);A+=String.fromCharCode(T);I++;} return A; }',
  '循环体序列赋值 mutate SRC': 'function f(){ var S="AB"; var A=""; var I=0; var T; while(I<S.length){ T=(S="done",S.charCodeAt(I)); A+=String.fromCharCode(T); I++; } return S; }',
  'TMP 后置非数值': 'function f(){ var S="ABC"; var A=""; var I=0; var T; while(I<S.length){ T=S.charCodeAt(I)+""; A+=String.fromCharCode(T); I++; } return T; }',
  'for 的 init/update 副作用': 'function f(){ var out=0; var S="AB"; var A=""; var I=0; var T; for(out=100;I<S.length;out+=5){T=S.charCodeAt(I);A+=String.fromCharCode(T);I++;} return out; }',
  '作用域遮蔽 String': 'function f(){ var String={fromCharCode:function(){return "Z";}}; var S="AB"; var A=""; var I=0; var T; while(I<S.length){T=S.charCodeAt(I);A+=String.fromCharCode(T);I++;} return A; }',
  '非数值索引自增': 'function f(){ var S="AB"; var A=""; var I=0; var T; while(I<S.length){ T=S.charCodeAt(I)-1; A+=String.fromCharCode(T); I=I+"x"; } return A; }',
  '运算里引用被遮蔽的 undefined': 'function f(){ var undefined=5; var S="ABC"; var A=""; var I=0; var T; while(I<S.length){T=S.charCodeAt(I)+undefined;A+=String.fromCharCode(T);I++;} return A; }',
};

for (const [name, src] of Object.entries(ADVERSARIAL)) {
  test(`decode-charcode-loop: 对抗回归 —— ${name}`, () => assertSafe(name, src));
}

test('decode-charcode-loop: 精度 —— init 与循环间的无害调用不该拦住解码', () => {
  const enc = JSON.stringify(encodeXor('addEventListener', 698));
  const src = `function f(){
    var s = ${enc}, p = "", i = 0;
    var z = Math.max(1, 2);
    while (i < s.length) { var v = 698 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    return p + z;
  }`;
  const expected = runF(src);
  const { code, changed } = decode(src);
  assert.equal(changed, 1, '无闭包写这三个变量,中间的 Math.max 调用不构成风险');
  assert.equal(runF(code), expected);
});

// 「闭包无写入」与「中间无调用」是互补的两条判据,取并集(满足其一即可)。
// 只用前者会漏掉大量真实场景:变量名在文件别处被闭包写过,但此处中间根本没有调用。
test('decode-charcode-loop: 别处闭包写过该变量,但中间无调用 → 仍可解码', () => {
  const enc = JSON.stringify(encodeXor('touchend', 698));
  const src = `function f(){
    var s, p, i, v;
    var stash = function () { s = "elsewhere"; p = "x"; i = 9; };  // 闭包写了这三个
    s = ${enc}; p = ""; i = 0;
    while (i < s.length) { v = 698 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    return p;
  }`;
  assert.equal(runF(src), 'touchend', 'fixture 自身');
  const { code, changed } = decode(src);
  assert.equal(changed, 1, '中间无调用 → 闭包跑不起来,可安全解码');
  assert.equal(runF(code), 'touchend');
});

test('decode-charcode-loop: 闭包写过该变量且中间有调用 → 必须跳过', () => {
  const enc = JSON.stringify(encodeXor('touchend', 698));
  const src = `function f(){
    var s, p, i, v;
    var stash = function () { s = "XXXXXXXX"; };
    s = ${enc}; p = ""; i = 0;
    stash();
    while (i < s.length) { v = 698 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    return p;
  }`;
  const before = runF(src);
  const { code, changed } = decode(src);
  assert.equal(changed, 0, '中间有调用 + 闭包会写 → 前置状态不可信,必须跳过');
  assert.equal(runF(code), before);
});
