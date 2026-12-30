import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry, parseCode } from '../packages/core/index.js';

function simplify(source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  pipe.apply('simplify-control-flow', { repeat: 'fixpoint' });
  return pipe.code;
}

/** 在隔离上下文里跑 f() 得结果(用于等价断言)。 */
function runF(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 2000 });
  return ctx.__r;
}

test('simplify: DCE 删除终止语句后的死代码', () => {
  const code = simplify('function f(){ L: while(true){ continue L; break L; } }');
  assert.doesNotMatch(code, /break L/, 'continue 后的 break 应删除');
});

test('simplify: DCE 遇声明保守停手(hoist 安全)', () => {
  // return 后有 var 声明 —— 不能删(var 被提升,可能在别处引用)。
  const code = simplify('function f(){ return 1; var x = 2; return x; }');
  assert.match(code, /var x/, 'var 声明应保留(hoist)');
});

test('simplify: 空臂 if 化简三形态', () => {
  // if(c){}else{S} → if(!c){S}
  assert.match(simplify('function f(){ if (a) {} else { g(); } }'), /if \(!a\)\s*\{\s*g\(\);/);
  // if(c){S}else{} → if(c){S}
  const s2 = simplify('function f(){ if (a) { g(); } else {} }');
  assert.match(s2, /if \(a\)\s*\{\s*g\(\);/);
  assert.doesNotMatch(s2, /else/, 'else 应删除');
  // if(c){}else{} → c;(留副作用)
  assert.match(simplify('function f(){ if (h()) {} else {} }'), /^\s*h\(\);/m);
});

test('simplify: negate 等值运算符安全翻转,关系运算符用 !(NaN 安全)', () => {
  // === → !==(安全)
  assert.match(simplify('function f(){ if (a === b) {} else { g(); } }'), /if \(a !== b\)/);
  // < 不翻转(NaN 下 !(a<b) !== a>=b),用 !(...)
  assert.match(simplify('function f(){ if (a < b) {} else { g(); } }'), /if \(!\(a < b\)\)/);
  // !x → x
  assert.match(simplify('function f(){ if (!x) {} else { g(); } }'), /if \(x\)/);
});

test('simplify: while(true){ if(x)break; REST } → while(!x){ REST }', () => {
  const code = simplify('function f(){ L: while(true){ if (i >= 5) break L; body(); } }');
  assert.match(code, /while \(!\(i >= 5\)\)/, '应外提循环条件');
  assert.doesNotMatch(code, /break L/, 'break 应被消化');
});

test('simplify: 无用标签消除', () => {
  const code = simplify('function f(){ L: while(true){ body(); if (done()) break; } }');
  // 内层 break 是 plain(标签省略后),L 无人引用 → 删除
  assert.doesNotMatch(code, /L:/, '无用标签应删除');
});

test('simplify: 标签省略(break L → break 当 L 是最近循环)', () => {
  const code = simplify('function f(){ L: while(true){ if (x()) { break L; } y(); } }');
  // break L 的最近循环就是 L,可去标签;之后 L 无引用 → 删标签
  assert.doesNotMatch(code, /break L/, 'break L 应省略为 break');
});

test('simplify: 可执行等价(while + if + DCE 综合)', () => {
  // 手写一个带冗余脚手架的循环,化简前后结果一致。
  const src = `function f(){
    var r = 0, i = 0;
    L: while (true) {
      if (i < 5) {} else { break L; }
      r = r + i;
      i = i + 1;
      continue L;
      break L;
    }
    return r;
  }`;
  const before = runF(src);
  const after = simplify(src);
  assert.equal(runF(after), before, '化简保持语义');
  assert.match(after, /while \(i < 5\)/, '应外提成 while(i<5)');
  assert.doesNotMatch(after, /break L|continue L|L:/, '脚手架应清除');
});

// —— simplify 对抗验证 workflow 发现并修复的 3 类 bug 的回归 ——
function runFsafe(code) {
  try {
    const ctx = vm.createContext(Object.create(null));
    vm.runInContext(`${code}\n; this.__r = f();`, ctx, { timeout: 2000 });
    return { v: ctx.__r };
  } catch (e) { return { err: e.message }; }
}

test('simplify 回归: DCE 不丢死代码里嵌套的 var/function 声明(hoist)', () => {
  const cases = [
    'function f(){ var out = x; return out; { var x = 5; } }',              // 嵌套 block
    'function f(){ return p + 1; if(0){ var p = 41; } }',                   // 嵌套 if
    'function f(){ var r; try{ r = x + 1; }catch(e){ r = -9; } return r; for(;;){ var x = 10; break; } }', // 嵌套 for
    'function f(){ var r; try{r=y;}catch(e){r="no-y";} switch(1){case 1:return r;{var y=42;}} return "end"; }', // switch case
    "function f(){ function c(){try{return (h,'ok');}catch(e){return 'ref';}} var p=c(); return p; if(0){var h=1;} }", // 嵌套 function/Annex-B
  ];
  for (const src of cases) {
    assert.equal(JSON.stringify(runFsafe(simplify(src))), JSON.stringify(runFsafe(src)), `DCE hoist 应保全:${src}`);
  }
});

test('simplify 回归: while 条件外提遇块级遮蔽绑定时不外提(保守)', () => {
  const src = 'function f(){var out=[],i=0;function g(){return 1;}while(true){if(g()===1)break;out.push(i);i++;function g(){return i>=3?1:0;}}return out;}';
  assert.equal(JSON.stringify(runFsafe(simplify(src))), JSON.stringify(runFsafe(src)), '块级 function 遮蔽 → 不外提,语义不变');
  assert.equal(JSON.stringify(runFsafe(src).v), '[0,1,2]', 'fixture 自身应为 [0,1,2]');
});

test('simplify 回归: 自引用标签 L: break L 不被误删(否则 SyntaxError)', () => {
  const src = 'function f(){ var r = 7; L: break L; return r; }';
  const out = simplify(src);
  assert.doesNotThrow(() => parseCode(out), '产物应可解析(标签未被误删)');
  assert.equal(JSON.stringify(runFsafe(out)), JSON.stringify(runFsafe(src)));
});
