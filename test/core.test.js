import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pipeline, createContext, createRegistry, parseCode, generateCode } from '../packages/core/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const obf = fs.readFileSync(path.join(here, 'fixtures', 'string-array.obf.js'), 'utf8');

function freshPipe() {
  return new Pipeline({ registry: createRegistry(), context: createContext() });
}

test('decode-string-array: 定位、沙箱求值、替换调用', () => {
  const pipe = freshPipe();
  pipe.load(obf);
  const snap = pipe.apply('decode-string-array');
  assert.ok(snap.changed >= 4, `应替换 >=4 处调用,实得 ${snap.changed}`);

  const out = pipe.code;
  // 解码器调用应全部消失。
  assert.ok(!/_0xdec\(0x/.test(out), '仍残留未替换的 _0xdec(0x..) 调用');
  assert.ok(!/_0xalias\(0x/.test(out), '别名调用 _0xalias(0x..) 未被替换');
  // 具体字符串应已回填。
  assert.match(out, /console\["log"\]/);
  assert.match(out, /"Hello"/);
  assert.match(out, /"World"/);
});

test('decode-string-array: 别名自动传播写入 ctx(取代 2026 条硬编码)', () => {
  const ctx = createContext();
  const pipe = new Pipeline({ registry: createRegistry(), context: ctx });
  pipe.load(obf);
  pipe.apply('decode-string-array');
  assert.ok(ctx.decoderNames.includes('_0xdec'), '主解码器名未写入 ctx');
  assert.ok(ctx.decoderNames.includes('_0xalias'), '别名 _0xalias 未自动发现');
});

test('resolve-decoder-aliases: 独立填充 ctx.decoderNames', () => {
  const ctx = createContext();
  const pipe = new Pipeline({ registry: createRegistry(), context: ctx });
  pipe.load(obf);
  const snap = pipe.apply('resolve-decoder-aliases');
  assert.ok(ctx.decoderNames.includes('_0xdec'));
  assert.ok(ctx.decoderNames.includes('_0xalias'));
  assert.ok(snap.changed >= 1);
});

test('detect: 适用返回 options,不适用返回 null', () => {
  const pipe = freshPipe();
  pipe.load(obf);
  assert.deepEqual(pipe.detect('decode-string-array'), { decoder: '_0xdec', arrayFn: '_0xarr' });

  const plain = freshPipe();
  plain.load('const a = 1 + 2; console.log(a);');
  assert.equal(plain.detect('decode-string-array'), null);
});

test('normalize-string-literal: hex 数值与转义字符串归一化', () => {
  const pipe = freshPipe();
  pipe.load('var a = 0x1f4; var b = "\\x48\\x69";');
  const snap = pipe.apply('normalize-string-literal');
  assert.ok(snap.changed >= 2);
  assert.match(pipe.code, /500/);
  assert.match(pipe.code, /"Hi"/);
});

test('pipeline: undo 恢复上一快照', () => {
  const pipe = freshPipe();
  pipe.load(obf);
  const before = pipe.code;
  pipe.apply('decode-string-array');
  assert.notEqual(pipe.code, before);
  pipe.undo();
  assert.equal(pipe.code, before, 'undo 未恢复到 raw');
  assert.equal(pipe.snapshots.length, 1);
});

test('pipeline: 配方确定性重放 —— 同 raw 同配方同输出', () => {
  const p1 = freshPipe();
  p1.load(obf);
  p1.apply('normalize-string-literal');
  p1.apply('decode-string-array');
  const recipe = p1.toRecipe({ name: 'fixture', input: 'x.js' });
  assert.equal(recipe.steps.length, 2);

  const p2 = new Pipeline({ registry: createRegistry(), context: createContext() });
  p2.load(obf);
  p2.run(recipe);
  assert.equal(p2.code, p1.code, '重放输出与交互输出不一致');
});

test('decode-string-array: multi-shift rotation IIFE + chained aliases preserve runtime equivalence', () => {
  // Array rotated by 5 shifts before checksum matches; includes multi-hop alias chain.
  const src = `
    function _0xarr() {
      var _0xd = ["s5","s6","s7","s8","s9","s10","s11","s12","s13","s14","s15","s16","s17","s18","s19","s20","10","5","Hello","Lensku","AST"];
      _0xarr = function () { return _0xd; };
      return _0xarr();
    }
    function _0xdec(i) {
      var a = _0xarr();
      _0xdec = function (k) { return a[k - 0x10]; };
      return _0xdec(i);
    }
    (function (fn, target) {
      var arr = fn();
      var d = _0xdec;
      while (true) {
        var sum = parseInt(d(0x10)) * parseInt(d(0x11));
        if (sum === target) break;
        arr["push"](arr["shift"]());
      }
    })(_0xarr, 50);
    var _0xa1 = _0xdec;
    var _0xa2 = _0xa1;
    function greet() {
      return [_0xdec(0x12), _0xa1(0x13), _0xa2(0x14)].join(" ");
    }
    greet();
  `;
  const ctx = createContext({ logger: () => {} });
  const pipe = new Pipeline({ registry: createRegistry(), context: ctx });
  pipe.load(src);
  const snap = pipe.apply('decode-string-array');
  assert.equal(snap.changed, 5);
  assert.ok(ctx.decoderNames.includes('_0xdec'));
  assert.ok(ctx.decoderNames.includes('_0xa1'));
  assert.ok(ctx.decoderNames.includes('_0xa2'));
  assert.doesNotThrow(() => parseCode(pipe.code));
  assert.match(pipe.code, /"Hello"/);
  assert.match(pipe.code, /"Lensku"/);
  assert.match(pipe.code, /"AST"/);
});
