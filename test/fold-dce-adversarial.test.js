// 对抗验证回归组:fold-string-concat(48 个确认反例)与 drop-dead-store(9 个)的根因。
// 判定标准统一为:**要么不动(changed=0),要么改写后 f() 完全等价** —— 绝不允许改了却改变语义。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry, parseCode } from '../packages/core/index.js';

function apply(name, source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply(name);
  return { code: pipe.code, changed: snap.changed };
}

/** 跑 f(),把抛错也当成一种可观测结果(删掉一个必然抛的语句同样是改语义)。 */
function runF(code) {
  try {
    const ctx = vm.createContext(Object.create(null));
    vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 2000 });
    return JSON.stringify({ v: ctx.__r });
  } catch (e) {
    return JSON.stringify({ err: String(e.message).slice(0, 60) });
  }
}

function assertSafe(transform, name, src) {
  const before = runF(src);
  const { code, changed } = apply(transform, src);
  parseCode(code); // 产物必须可解析
  if (changed === 0) return; // 保守不动,安全
  assert.equal(runF(code), before, `${name}: 改写了(changed=${changed})却改变了语义`);
}

const FOLD = {
  '多声明符里同伴读到锚点': 'function f(){ var a = "ob", b = a; a += "ject"; return a + "|" + b; }',
  'for + break 中途跳出': 'function f(){ var x = ""; for (var i=0;i<2;i++){ x = "ob"; if (i===0) break; x += "ject"; } return x; }',
  'for + continue 中途跳出': 'function f(){ var x = ""; for (var i=0;i<2;i++){ x = "ob"; if (i<2) continue; x += "ject"; } return x; }',
  '带标签 break 跳出嵌套循环': 'function f(){ var x=""; L: for(var i=0;i<2;i++){ for(var j=0;j<2;j++){ x="ob"; if(j===0) break L; x+="ject"; } } return x; }',
  '带标签块 break': 'function f(){ var x, c=1; L: { x="ob"; if(c) break L; x+="ject"; } return x; }',
  'switch case 里 break': 'function f(){ var x="", k=1; switch(k){ case 1: x="ob"; if(k===1) break; x+="ject"; } return x; }',
  'do/while + break': 'function f(){ var x="", n=0; do { x="ob"; if(n===0) break; x+="ject"; } while(++n<2); return x; }',
  '中途 return': 'function f(){ var x="ob"; if (1) return x; x+="ject"; return x; }',
  'const 锚点(+= 必抛 TypeError)': 'function f(){ const x = "ob"; x += "ject"; return x; }',
  'const 锚点在 try 里被吞': 'function f(){ var log=[]; try { const k="ke"; log.push("t1"); k+="y"; log.push(k); } catch(e){ log.push("E"); } return log.join("|"); }',
  'eval 读到中间值': 'function f(){ var x = "ob"; var seen = eval("x"); x += "ject"; return seen + "|" + x; }',
  'with 作用域读到中间值': 'function f(){ var o={}; var x="ob"; with(o){ var seen = x; } x+="ject"; return seen+"|"+x; }',
  'arguments 间接读到': 'function f(){ return g("x"); } function g(a){ a = "x"; var r = arguments[0]; a += "y"; return r + "|" + a; }',
  '代理对反转(须按码元)': 'function f(){ var x = "a\\uD83D\\uDE00b"; x = x.split("").reverse().join(""); return x; }',
  '中间一元运算触发抛异常的 valueOf': 'function f(){ var o={valueOf:function(){throw new Error("v");}}; var out="none"; try { var x="a"; var y = -o; x+="b"; out=x; } catch(e){ out=x; } return out; }',
  'catch 里 break 跳过 try 后的覆写': 'function f(){ var x; for(var i=0;i<1;i++){ try { x="a"; boom(); x+="b"; } catch(e){ break; } x="Z"; } return x; }',
};

const DCE = {
  '覆写的右值可能抛异常': 'function f(){ var x = 0, obj; try { x = 1; x = obj.p; } catch (e) {} return x; }',
  'const 上的赋值(删掉等于抹掉 TypeError)': 'function f(){ var log = ""; try { const x = 0; x = 1; log += "a"; x = 2; } catch (e) {} return log; }',
  'with 里的赋值会触发 setter': 'function f(){ var log = "", x; var o = { set x(v){ log += v; }, get x(){ return 0; } }; with (o) { x = 5; x = 7; } return log; }',
  '中途调用重入本函数读到旧值': 'var gx = 0, glog = ""; function g(d){ glog += gx; gx = 1; if (d) { g(0); } gx = 2; } function f(){ g(1); return glog; }',
};

for (const [name, src] of Object.entries(FOLD)) {
  test(`fold-string-concat 对抗回归 —— ${name}`, () => assertSafe('fold-string-concat', name, src));
}
for (const [name, src] of Object.entries(DCE)) {
  test(`drop-dead-store 对抗回归 —— ${name}`, () => assertSafe('drop-dead-store', name, src));
}

// 两个 transform 串起来跑,确保组合使用也不会互相踩坏语义
test('组合:fold-string-concat → drop-dead-store 仍等价', () => {
  const src = `function f(){
    var q = 0, out = "";
    var x = "mou"; q = 1; x += "se"; q = 2; x += "move";
    var y; y = "dead"; y = "live";
    out = x + "|" + y + "|" + q;
    return out;
  }`;
  const before = runF(src);
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(src);
  pipe.apply('fold-string-concat');
  pipe.apply('drop-dead-store');
  assert.equal(runF(pipe.code), before);
  assert.match(pipe.code, /"mousemove"/);
  assert.doesNotMatch(pipe.code, /"dead"/);
});

// catch 里 return 的精确化:局部 var 的中间值随调用结束消失(可折),
// 但非局部变量、以及外层 finally 会读到的情形仍必须放弃。
const CATCH_RETURN = {
  'catch return + 局部 var(应可折且等价)': 'function f(){ var x; var o=0; try { x="a"; o.p.q; x+="b"; } catch(e){ return "R"; } return x; }',
  'catch return + 外层 finally 读它': 'function f(){ var r="-"; try { try { var x="a"; o.p.q; x+="b"; } catch(e){ return "R"+r; } } finally { r = x; } }',
  'catch return + 非局部变量': 'var gx; function h(){ try { gx="a"; o.p.q; gx+="b"; } catch(e){ return 1; } return 2; } function f(){ var k = h(); return k + "|" + gx; }',
  'catch break(仍须放弃)': 'function f(){ var x; for(var i=0;i<1;i++){ try { x="a"; o.p.q; x+="b"; } catch(e){ break; } x="Z"; } return x; }',
};
for (const [name, src] of Object.entries(CATCH_RETURN)) {
  test(`fold-string-concat 对抗回归 —— ${name}`, () => assertSafe('fold-string-concat', name, src));
  test(`drop-dead-store 对抗回归 —— ${name}`, () => assertSafe('drop-dead-store', name, src));
}
