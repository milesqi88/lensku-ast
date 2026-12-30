// recover-if-else 属性测试(fuzz):随机生成「标签块 + 唯一 break」的程序,
// 用全部条件组合跑一遍原版与还原版,逐个比对返回值。
// 还原是纯结构改写(把 break 会跳过的语句搬进对侧分支),故任何输入下结果都必须逐字一致。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry } from '../packages/core/index.js';

/** 确定性 PRNG(mulberry32),便于用种子复现失败。 */
function rng32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NBITS = 4; // 条件位数 → 枚举 16 种走向

/**
 * 生成一段语句序列;mustBreak 为真时,恰有一处 `break LABEL` 落在某个 if 的 consequent 末尾。
 * 会随机夹入普通语句和不含 break 的 if/else,模拟真实脚手架里 break 前后都有代码的情形。
 */
function gen(rng, depth, mustBreak, ctx) {
  const ri = (n) => Math.floor(rng() * n);
  const stmt = () => `acc += "s${ctx.n++}";`;
  const cond = () => `b${ri(NBITS)}`;
  const out = [];
  const count = 1 + ri(3);
  const breakSlot = mustBreak ? ri(count) : -1;
  for (let i = 0; i < count; i++) {
    if (i === breakSlot) {
      if (depth > 0 && rng() < 0.55) {
        // 再往里嵌一层:break 落在更深的 if 里,外层留下「其后语句」
        out.push(`if (${cond()}) { ${gen(rng, depth - 1, true, ctx).join(' ')} }`);
      } else {
        out.push(`if (${cond()}) { ${stmt()} break ${ctx.label}; }`);
      }
    } else if (depth > 0 && rng() < 0.4) {
      const a = gen(rng, depth - 1, false, ctx).join(' ');
      const b = gen(rng, depth - 1, false, ctx).join(' ');
      out.push(rng() < 0.5 ? `if (${cond()}) { ${a} } else { ${b} }` : `if (${cond()}) { ${a} }`);
    } else {
      out.push(stmt());
    }
  }
  return out;
}

function genProgram(seed) {
  const rng = rng32(seed);
  const ctx = { n: 0, label: '_$L0' };
  const body = gen(rng, 3, true, ctx).join('\n    ');
  const bits = Array.from({ length: NBITS }, (_, i) => `b${i} = (v >> ${i}) & 1`).join(', ');
  return `function f(v){
  var acc = "", ${bits};
  _$L0: {
    ${body}
  }
  acc += "|end";
  return acc;
}`;
}

/** 枚举全部条件组合执行,返回结果向量 —— 两版必须逐项一致。 */
function runAll(code) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(`${code}\n; this.__r = (function(){ var o = []; for (var v = 0; v < ${1 << NBITS}; v++) o.push(f(v)); return o.join("\\u0001"); })();`, ctx, { timeout: 4000 });
  return ctx.__r;
}

function recover(source) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply('recover-if-else');
  return { code: pipe.code, changed: snap.changed };
}

test('recover-if-else fuzz:200 个随机标签块,全部条件组合下逐字等价', () => {
  let recoveredCount = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const src = genProgram(seed);
    const before = runAll(src);
    const { code, changed } = recover(src);
    let after;
    try {
      after = runAll(code);
    } catch (e) {
      assert.fail(`seed=${seed} 还原后无法执行:${e.message}\n--- 原始 ---\n${src}\n--- 还原 ---\n${code}`);
    }
    assert.equal(after, before, `seed=${seed} 结果不一致\n--- 原始 ---\n${src}\n--- 还原 ---\n${code}`);
    if (changed > 0) recoveredCount++;
  }
  // 生成器会造出任意深度的嵌套 break,其中一部分**本就不该**无损还原:
  // `L:{ if(outer){ if(inner){break L;} B1; } B2; }` 里的 B2 在没进 outer 的路径上也要执行,
  // 想还原只能引入标志位或复制 B2 —— 两者都背离「还原成人手写结构」的初衷,故一律放弃。
  // 这里只守住「不能连浅层形态都挡掉」的下限。
  assert.ok(recoveredCount >= 120, `实际还原 ${recoveredCount}/200,过少说明闸门把浅层形态也挡了`);
});

test('recover-if-else fuzz:标签内含循环/try 的一律放弃(不能错改)', () => {
  const cases = [
    // break 穿过循环:还要跳出循环的剩余迭代,不是简单的「跳过其后语句」
    'function f(v){ var acc=""; _$L0: { for (var i=0;i<3;i++){ acc+=i; if (i===v) break _$L0; } acc+="tail"; } return acc; }',
    // break 穿过 try:finally 仍会执行
    'function f(v){ var acc=""; _$L0: { try { acc+="t"; if (v) break _$L0; acc+="u"; } finally { acc+="F"; } acc+="tail"; } return acc; }',
    // break 穿过 switch:switch 自身也消费 break
    'function f(v){ var acc=""; _$L0: { switch(v){ case 0: acc+="a"; break _$L0; default: acc+="b"; } acc+="tail"; } return acc; }',
    // 两处 break 指向同一标签
    'function f(v){ var acc=""; _$L0: { if (v&1) { acc+="x"; break _$L0; } if (v&2) { acc+="y"; break _$L0; } acc+="tail"; } return acc; }',
  ];
  for (const src of cases) {
    const before = runAll(src);
    const { code, changed } = recover(src);
    if (changed === 0) continue; // 放弃即安全
    assert.equal(runAll(code), before, `改写了却不等价:\n${src}\n--- 还原 ---\n${code}`);
  }
});
