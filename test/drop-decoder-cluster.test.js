import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pipeline, createContext, createRegistry, parseCode } from '../packages/core/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const obf = fs.readFileSync(path.join(here, 'fixtures', 'string-array.obf.js'), 'utf8');

function pipe() {
  return new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
}

test('全部解码后:整簇删除(fn-wrapped fixture)', () => {
  const p = pipe();
  p.load(obf);
  p.apply('decode-string-array');
  const snap = p.apply('drop-decoder-cluster');
  assert.ok(snap.changed >= 3, `应删除数组+解码器+轮转,实得 ${snap.changed}`);
  assert.doesNotMatch(p.code, /_0xarr/, '字符串数组残留');
  assert.doesNotMatch(p.code, /_0xdec/, '解码器残留');
  assert.doesNotMatch(p.code, /_0xalias\s*=/, '死别名残留');
  // 解码出的真实值仍在。
  assert.match(p.code, /"Hello"/);
  assert.doesNotThrow(() => parseCode(p.code));
});

test('仍有外部引用时:整簇保留(正确性优先)', () => {
  // 人为制造一处"动态参数"调用,decode 无法静态解出 → 解码器仍被引用。
  const withDynamic = obf.replace('console[_0xdec(0x0)]', 'console[_0xdec(dynIdx)]');
  const p = pipe();
  p.load(withDynamic);
  p.apply('decode-string-array');
  const snap = p.apply('drop-decoder-cluster');
  assert.equal(snap.changed, 0, '有残留调用时不应删除');
  assert.match(p.code, /function _0xdec/, '解码器应保留');
});

test('detect:无簇返回 null', () => {
  const p = pipe();
  p.load('const a = 1 + 2; console.log(a);');
  assert.equal(p.detect('drop-decoder-cluster'), null);
});

test('bare-var cluster: drops dead array, decoder, and shuffle IIFE after decode', () => {
  const src = `
    var _0xver = "v1", _0xarr = ["s0","s1","s2","s3","s4","s5","s6","s7","s8","s9","s10","s11","s12","s13","s14","s15","s16","s17","s18","s19","alpha","beta"];
    (function (a, n) { while (n-- > 0) { a["push"](a["shift"]()); } })(_0xarr, 1);
    function _0xdec(i, k) { return _0xarr[i] + (k ? "" : ""); }
    var out = _0xdec(19, "k") + "-" + _0xdec(20, "k");
  `;
  const p = pipe();
  p.load(src);
  p.apply('decode-string-array');
  const before = p.code.length;
  const snap = p.apply('drop-decoder-cluster');
  assert.ok(snap.changed >= 3);
  assert.ok(p.code.length < before * 0.5);
  assert.doesNotMatch(p.code, /_0xarr/);
  assert.doesNotMatch(p.code, /function _0xdec/);
  assert.match(p.code, /"alpha"/);
  assert.match(p.code, /"beta"/);
});
