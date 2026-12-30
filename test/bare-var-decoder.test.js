// Pure synthetic tests for bare-var string-array decoder clusters:
// - Top-level bare `var` string array + keyed decoder function (declaration & var-bound expression)
// - Compact code generation satisfies toString minification self-checks even on formatted input
// - Shuffle IIFE extraction ignores surrounding sequence-expression payload
// - Full end-to-end decode + dead cluster removal with executable equivalence

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry, parseCode } from '../packages/core/index.js';
import { locateStringArrayCluster } from '../packages/core/src/utils/decoder.js';

function xorHexEncode(str, key) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const b = str.charCodeAt(i) ^ key.charCodeAt(i % key.length);
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

/** Build a synthetic bare-var decoder sample with optional rotation, binding style, and anti-beautify check. */
function makeBareVarSample(opts = {}) {
  const bindingStyle = opts.bindingStyle ?? 'decl'; // 'decl' | 'var-fn'
  const antiBeautify = opts.antiBeautify ?? false;
  const sequencePayload = opts.sequencePayload ?? false;
  const formatted = opts.formatted ?? false;

  const plain = [
    'v1', 'hello', 'world', 'join', 'toUpperCase', 'push',
    'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta',
    'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu',
    'nu', 'xi', 'omicron', 'pi',
  ];
  const key = 'K7';
  const encoded = plain.map((s) => xorHexEncode(s, key));
  // Pre-rotate backwards by 2 so 2 shifts restore alignment
  const rotated = [...encoded.slice(-2), ...encoded.slice(0, -2)];

  const arrDecl = `var _0xver = "v1", _0xarr = [${rotated.map((x) => JSON.stringify(x)).join(', ')}];`;
  const shuffleCall = `(function (a, n) { while (n-- > 0) { a["push"](a["shift"]()); } })(_0xarr, 2)`;
  const shuffleStmt = sequencePayload
    ? `${shuffleCall}, (function(){ return typeof window !== "undefined" ? window.location : null; })();`
    : `${shuffleCall};`;

  const selfCheck = antiBeautify
    ? `var _0xchk = function(){return"ok";}; if (!/^function\\(\\)\\{return"ok";\\}$/.test(_0xchk.toString())) { return "TAMPERED"; }`
    : '';

  const decBody = `{
    ${selfCheck}
    var hex = _0xarr[Number(idx)];
    var out = "";
    for (var i = 0; i < hex.length; i += 2) {
      var code = parseInt(hex.slice(i, i + 2), 16) ^ k.charCodeAt((i / 2) % k.length);
      out += String.fromCharCode(code);
    }
    return out;
  }`;
  const decDecl = bindingStyle === 'var-fn'
    ? `var _0xdec = function (idx, k) ${decBody};`
    : `function _0xdec(idx, k) ${decBody}`;

  const body = `
function compute() {
  var buf = [];
  buf[_0xdec("5", "K7")](_0xdec("1", "K7"));
  buf[_0xdec("5", "K7")](_0xdec("2", "K7"));
  return buf[_0xdec("3", "K7")]("-")[_0xdec("4", "K7")]();
}
compute();`;

  const parts = [arrDecl, shuffleStmt, decDecl, body];
  return formatted ? parts.join('\n\n') : parts.join('\n');
}

function runCode(code) {
  return vm.runInNewContext(code, Object.create(null), { timeout: 5000 });
}

test('bare-var: locates top-level var array + keyed function declaration decoder', () => {
  const src = makeBareVarSample();
  const c = locateStringArrayCluster(parseCode(src));
  assert.ok(c);
  assert.equal(c.family, 'bare-var');
  assert.equal(c.arrayFnName, '_0xarr');
  assert.equal(c.decoderFnName, '_0xdec');
  assert.ok(c.rotationCode.length > 0);
});

test('bare-var: compact generation satisfies toString minification self-check on formatted input', () => {
  const src = makeBareVarSample({ antiBeautify: true, formatted: true });
  const p = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  p.load(src);
  const snap = p.apply('decode-string-array');
  assert.equal(snap.changed, 6);
  const computeSlice = p.code.slice(p.code.indexOf('function compute'));
  assert.doesNotMatch(computeSlice, /TAMPERED/);
  assert.match(computeSlice, /"hello"/);
  assert.match(computeSlice, /"toUpperCase"/);
  assert.equal(runCode(p.code), 'HELLO-WORLD');
});

test('bare-var: locates var-bound function expression decoder', () => {
  const src = makeBareVarSample({ bindingStyle: 'var-fn' });
  const p = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  p.load(src);
  const snap = p.apply('decode-string-array');
  assert.equal(snap.changed, 6);
  assert.equal(runCode(p.code), runCode(src));
  assert.equal(runCode(p.code), 'HELLO-WORLD');
});

test('bare-var: extracts only shuffle IIFE from SequenceExpression without running side-effect payload', () => {
  const src = makeBareVarSample({ sequencePayload: true });
  const p = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  p.load(src);
  const snap = p.apply('decode-string-array');
  assert.equal(snap.changed, 6);
  assert.equal(runCode(p.code), 'HELLO-WORLD');
});

test('bare-var: decode succeeds even after upstream normalize passes reformat code', () => {
  const src = makeBareVarSample({ antiBeautify: true });
  const p = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  p.load(src);
  p.apply('normalize-block');
  p.apply('restore-sequence');
  const snap = p.apply('decode-string-array');
  assert.equal(snap.changed, 6);
  assert.equal(runCode(p.code), 'HELLO-WORLD');
});

test('bare-var: drop-decoder-cluster removes dead array, decoder, and rotation after decode', () => {
  const src = makeBareVarSample();
  const p = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  p.load(src);
  p.apply('decode-string-array');
  const beforeLen = p.code.length;
  const dce = p.apply('drop-decoder-cluster');
  assert.ok(dce.changed >= 3);
  assert.ok(p.code.length < beforeLen * 0.5);
  assert.doesNotMatch(p.code, /_0xarr/);
  assert.doesNotMatch(p.code, /function _0xdec/);
  assert.equal(runCode(p.code), 'HELLO-WORLD');
});
