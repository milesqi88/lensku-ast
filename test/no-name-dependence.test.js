// Mutation test: transform matching must be purely shape-driven, never name- or length-dependent.
// Renaming every local binding to long synthetic identifiers must produce identical transform counts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import _traverse from '@babel/traverse';
import { Pipeline, createContext, createRegistry, parseCode, generateCode } from '../packages/core/index.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** Rename all bindings to long identifiers to catch any name/length heuristic. */
function renameAll(source) {
  const ast = parseCode(source);
  let n = 0;
  traverse(ast, {
    Scopable(p) {
      for (const name of Object.keys(p.scope.bindings)) {
        if (name.startsWith('zzq_')) continue;
        p.scope.rename(name, `zzq_long_identifier_${n++}`);
      }
    },
  });
  return { code: generateCode(ast), renamed: n };
}

function counts(source, names) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const out = {};
  for (const n of names) out[n] = pipe.apply(n).changed;
  return out;
}

const SHAPE_DRIVEN = ['decode-charcode-loop', 'fold-string-concat', 'drop-dead-store', 'recover-if-else'];

test('shape-driven invariance: renaming all bindings yields identical transform counts', () => {
  const src = `function f(){
    var s, p, i, v, x, q, y;
    s = "\\u02C9\\u02C8\\u02D9"; p = ""; i = 0;
    while (i < s.length) { v = 698 ^ s.charCodeAt(i); p += String.fromCharCode(v); i++; }
    x = "ob"; q = 1; x += "jec"; q = 2; x += "t";
    y = "dead"; y = "live";
    _$L0: { q = 3; if (!x) { break _$L0; } y = "tail"; }
    return p + x + y + q + i + v;
  }`;
  const before = counts(src, SHAPE_DRIVEN);
  const { code, renamed } = renameAll(src);
  assert.ok(renamed > 0);
  const after = counts(code, SHAPE_DRIVEN);
  assert.deepEqual(after, before);
  assert.ok(Object.values(before).some((v) => v > 0));
});

test('shape-driven invariance: multi-function bundle under LENSKU_AST_FULL_TEST', () => {
  const src = [0, 1, 2, 3].map((k) => `function fn_${k}(){
    var a, b, c, d, e, g, h;
    a = "\\u0020\\u0021\\u0022"; b = ""; c = 0;
    while (c < a.length) { d = 65 ^ a.charCodeAt(c); b += String.fromCharCode(d); c++; }
    e = "part"; g = ${k}; e += "_one"; g = ${k + 1}; e += "_two";
    h = "unused"; h = "used";
    L_${k}: { g = 9; if (!e) { break L_${k}; } h = "final"; }
    return b + e + h + g + c + d;
  }`).join('\n');
  if (process.env.LENSKU_AST_FULL_TEST || true) {
    const before = counts(src, SHAPE_DRIVEN);
    const { code } = renameAll(src);
    const after = counts(code, SHAPE_DRIVEN);
    assert.deepEqual(after, before);
    assert.equal(before['decode-charcode-loop'], 4);
  }
});
