import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pipeline, createContext, createRegistry, parseCode, generateCode } from '../packages/core/index.js';

function run(code, name, opts) {
  const ctx = createContext({ logger: () => {} });
  const pipe = new Pipeline({ registry: createRegistry(), context: ctx });
  pipe.load(code);
  const snap = pipe.apply(name, opts);
  return { out: pipe.code, changed: snap.changed, ctx };
}

// 对象字面量花指令字典典型合成样例。
const REAL_SHAPE = `
function deepCopy(target) {
  var _0x11ec8f = {
    "SJRYJ": function (a, b) { return a + b; },
    "WzeVZ": function (a, b) { return a === b; },
    "URPio": function (a, b) { return a < b; },
    "aDgUm": "Aqbxh",
    "kGbDn": function (f, x) { return f(x); }
  };
  if (_0x11ec8f["WzeVZ"](typeof target, "object")) {
    return _0x11ec8f["SJRYJ"](prefix, _0x11ec8f["aDgUm"]);
  }
  for (var i = 0; _0x11ec8f["URPio"](i, len); i++) {
    out[i] = _0x11ec8f["kGbDn"](inner, target[i]);
  }
}
`;

test('inline-junk-dict: 二元/比较/调用包装与字符串常量全部还原', () => {
  const { out } = run(REAL_SHAPE, 'inline-junk-dict');
  assert.match(out, /typeof target === "object"/, '比较包装未还原');
  assert.match(out, /prefix \+ "Aqbxh"/, '加法包装+字符串常量未还原');
  assert.match(out, /i < len/, '小于包装未还原');
  assert.match(out, /inner\(target\[i\]\)/, '调用包装未还原');
  assert.doesNotMatch(out, /_0x11ec8f/, '字典残留(应已全部内联并删除声明)');
});

test('inline-junk-dict: 全部内联后删除字典声明', () => {
  const { out, changed } = run('function f(){ var D = {"K":"v"}; return D["K"]; }', 'inline-junk-dict');
  assert.equal(changed, 1);
  assert.match(out, /return "v"/);
  assert.doesNotMatch(out, /var D/, '字典声明应被删除');
});

test('inline-junk-dict: 点号取值 D.k 同样还原', () => {
  const { out } = run('function f(){ var D = {K:"v"}; return D.K; }', 'inline-junk-dict');
  assert.match(out, /return "v"/);
});

test('inline-junk-dict: 任意元数参数包装函数', () => {
  const one = run('function f(){ var D = {"K": function(a){ return !a; }}; return D["K"](x); }', 'inline-junk-dict');
  assert.match(one.out, /return !x/, '一元包装应还原');
  const three = run(
    'function f(){ var D = {"K": function(a,b,c){ return a + b + c; }}; return D["K"](x,y,z); }',
    'inline-junk-dict',
  );
  assert.match(three.out, /return x \+ y \+ z/, '三元包装应还原');
});

test('安全闸门:字典被传参/赋值时整体跳过', () => {
  const passed = run('function f(){ var D = {"K":"v"}; use(D); return D["K"]; }', 'inline-junk-dict');
  assert.equal(passed.changed, 0, '字典被当值传出去,不能内联');
  assert.match(passed.out, /var D/);

  const reassigned = run('function f(){ var D = {"K":"v"}; D = other; return D["K"]; }', 'inline-junk-dict');
  assert.equal(reassigned.changed, 0, '字典被重新赋值,不能内联');
});

test('安全闸门:形参重复使用 + 有副作用实参时跳过', () => {
  // return a + a,实参 g() 若被代入两次会调用两次 —— 必须跳过。
  const risky = run('function f(){ var D = {"K": function(a){ return a + a; }}; return D["K"](g()); }', 'inline-junk-dict');
  assert.equal(risky.changed, 0, '有副作用实参重复代入会改语义,应跳过');

  // 同样形状但实参是简单标识符 —— 可安全代入。
  const safe = run('function f(){ var D = {"K": function(a){ return a + a; }}; return D["K"](n); }', 'inline-junk-dict');
  assert.match(safe.out, /return n \+ n/);
});

test('安全闸门:动态键不内联,且字典保留', () => {
  const { out, changed } = run('function f(){ var D = {"K":"v"}; return D[k]; }', 'inline-junk-dict');
  assert.equal(changed, 0);
  assert.match(out, /var D/, '存在动态键时字典必须保留');
});

test('作用域隔离:同名字典互不污染', () => {
  const code = `
    function f() { var D = {"K": "from-f"}; return D["K"]; }
    function g() { var D = {"K": "from-g"}; return D["K"]; }
  `;
  const { out } = run(code, 'inline-junk-dict');
  assert.match(out, /return "from-f"/);
  assert.match(out, /return "from-g"/);
});

test('collect-junk-dict: 写入 ctx.junkDicts 供观测', () => {
  const { ctx, changed } = run(REAL_SHAPE, 'collect-junk-dict');
  assert.equal(changed, 1);
  assert.ok(ctx.junkDicts._0x11ec8f, '未收集到字典');
  assert.deepEqual(Object.keys(ctx.junkDicts._0x11ec8f).sort(), ['SJRYJ', 'URPio', 'WzeVZ', 'aDgUm', 'kGbDn']);
});

test('collect-junk-dict 不改 AST(只填 ctx)', () => {
  // 注意:任何 apply 都会 parse->generate 重排格式,所以基准要取"解析再生成"的形态,
  // 而不是原始字符串 —— 否则测的是格式化差异,不是 transform 的改动。
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(REAL_SHAPE);
  const baseline = generateCode(parseCode(REAL_SHAPE));
  pipe.apply('collect-junk-dict');
  assert.equal(pipe.code, baseline, 'collect 不应改动代码');
});
