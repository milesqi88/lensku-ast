// Packed-switch dispatcher variants:
// nested switch -> IIFE wrapper (.apply(this, arguments)) -> switch / ternary dispatch chain,
// array-wrapped return protocol (`return [expr]` + `if (v) return v[0]`),
// `state = void 0` exit, and multi-entry recovery.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Pipeline, createContext, createRegistry, parseCode, generateCode } from '../packages/core/index.js';
import { matchDispatcher, recoverEntryStates, buildCFG, emitFlatMachine } from '../packages/core/src/utils/control-flow.js';
import { reloop } from '../packages/core/src/utils/reloop.js';
import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/**
 * Build a synthetic 3-level packed-switch state machine:
 * U = 31 & p, J = 31 & (p >> 5), X = 31 & (p >> 10).
 *
 * @param {Record<number, string>} blocks state id -> body expression (assigning next p)
 * @param {number[]} entries entry states (generates call sites for recoverEntryStates)
 * @param {object} [opt]
 * @param {boolean} [opt.ternary] use ternary chain (default) or switch(Xbl) at level 3
 * @param {string} [opt.tail1] level-1 return forwarding tail
 * @param {string} [opt.tail2] level-2 return forwarding tail
 */
function packedWrapperMachine(blocks, entries, opt = {}) {
  const ternary = opt.ternary ?? true;
  const tail1 = opt.tail1 ?? 'if (v1) return v1[0];';
  const tail2 = opt.tail2 ?? 'if (v2) return v2;';
  /** @type {Map<number, Map<number, Array<[number, string]>>>} */
  const byU = new Map();
  for (const [s, code] of Object.entries(blocks)) {
    const st = Number(s);
    const U = 31 & st;
    const J = 31 & (st >> 5);
    const X = 31 & (st >> 10);
    if (!byU.has(U)) byU.set(U, new Map());
    const byJ = byU.get(U);
    if (!byJ.has(J)) byJ.set(J, []);
    byJ.get(J).push([X, code]);
  }
  let src = '';
  for (const [U, byJ] of byU) {
    let l2 = '';
    for (const [J, xs] of byJ) {
      let l3;
      if (ternary) {
        l3 = xs.map(([X, code]) => `${X} === Xbl ? (${code})`).join(' : ') + ' : void 0;';
      } else {
        l3 = `switch (Xbl) {\n${xs.map(([X, code]) => `case ${X}: ${code}; break;`).join('\n')}\n}`;
      }
      l2 += `case ${J}: var v2 = function () { ${l3} }.apply(this, arguments); ${tail2} break;\n`;
    }
    src += `case ${U}: var v1 = function () { switch (Jbl) {\n${l2}\n} }.apply(this, arguments); ${tail1} break;\n`;
  }
  return `
var OUT = [];
function m() {
  for (var p = arguments[0], q1, q2, q3; void 0 !== p;) {
    var Ubl = 31 & p, Jbl = 31 & p >> 5, Xbl = 31 & p >> 10;
    switch (Ubl) {\n${src}\n}
  }
  return 'fell-through';
}
${entries.map((e) => `OUT.push(m(${e}));`).join('\n')}
OUT;`;
}

function run(code) {
  return JSON.stringify(vm.runInNewContext(code, Object.create(null), { timeout: 10000 }));
}

function apply(source, options) {
  const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
  pipe.load(source);
  const snap = pipe.apply('recover-control-flow', options ? { options } : undefined);
  return { code: pipe.code, changed: snap.changed };
}

test('packed-switch wrapper: IIFE wrapper + ternary dispatch chain flattens equivalently', () => {
  const src = packedWrapperMachine({
    0: 'OUT.push("a"), p = 1024',
    1024: 'OUT.push("b"), p = 32',
    32: 'OUT.push("c"), p = void 0',
  }, [0]);
  const { code, changed } = apply(src);
  assert.equal(changed, 1);
  assert.doesNotMatch(code, /Xbl|Jbl/);
  assert.equal(run(code), run(src));
});

test('packed-switch wrapper: level-3 switch(Xbl) drills down equivalently', () => {
  const src = packedWrapperMachine({
    0: 'OUT.push(1), p = 1024',
    1024: 'OUT.push(2), p = void 0',
  }, [0], { ternary: false });
  const { code, changed } = apply(src);
  assert.equal(changed, 1);
  assert.equal(run(code), run(src));
});

test('packed-switch wrapper: array-wrapped return protocol restores plain return', () => {
  const src = packedWrapperMachine({
    0: 'OUT.push("x"), p = 1024',
    1024: 'return [42]',
  }, [0], { ternary: false });
  const { code, changed } = apply(src);
  assert.equal(changed, 1);
  assert.doesNotMatch(code, /return \[42\]/);
  assert.match(code, /return 42/);
  assert.equal(run(code), run(src));
  assert.equal(run(code), '["x",42]');
});

test('packed-switch wrapper: state = void 0 is loop exit, not function termination', () => {
  const src = packedWrapperMachine({ 0: 'OUT.push("only"), p = void 0' }, [0]);
  for (const structure of ['flat', 'reloop']) {
    const { code, changed } = apply(src, { structure });
    assert.equal(changed, 1, structure);
    assert.equal(run(code), run(src), structure);
    assert.equal(run(code), '["only","fell-through"]', structure);
  }
});

test('multi-entry reloop: routes each caller entry accurately', () => {
  const src = packedWrapperMachine({
    0: 'OUT.push("A"), p = void 0',
    1: 'OUT.push("B"), p = void 0',
    2: 'OUT.push("C"), p = void 0',
  }, [0, 1, 2]);
  const { code, changed } = apply(src, { structure: 'reloop' });
  assert.equal(changed, 1);
  assert.equal(run(src), '["A","fell-through","B","fell-through","C","fell-through"]');
  assert.equal(run(code), run(src));
});

test('for-init sibling declarators are preserved after recovery', () => {
  const src = packedWrapperMachine({ 0: 'q1 = 7, OUT.push(q1), p = void 0' }, [0]);
  for (const structure of ['flat', 'reloop']) {
    const { code } = apply(src, { structure });
    assert.match(code, /\bq1\b/, structure);
    assert.equal(run(`"use strict";${code}`), run(`"use strict";${src}`), structure);
  }
});

test('safety: non-.apply(this, arguments) wrapper is rejected', () => {
  const src = packedWrapperMachine({ 0: 'OUT.push(1), p = void 0' }, [0])
    .replace(/\.apply\(this, arguments\)/, '.call(null)');
  const { changed } = apply(src);
  assert.equal(changed, 0);
});

test('safety: wrapper function with formal parameters is rejected', () => {
  const src = packedWrapperMachine({ 0: 'OUT.push(1), p = void 0' }, [0])
    .replace(/function \(\) \{ switch \(Jbl\)/, 'function (z) { switch (Jbl)');
  const { changed } = apply(src);
  assert.equal(changed, 0);
});

test('safety: multi-element array return is rejected', () => {
  const src = packedWrapperMachine({ 0: 'OUT.push(1), p = 1024', 1024: 'return [1, 2]' }, [0], { ternary: false });
  const { changed } = apply(src);
  assert.equal(changed, 0);
});

test('zero [0] projections preserve original array return', () => {
  const src = packedWrapperMachine({ 0: 'OUT.push(1), p = 1024', 1024: 'return [9]' }, [0], {
    ternary: false,
    tail1: 'if (v1) return v1;',
  });
  const { code, changed } = apply(src);
  assert.equal(changed, 1);
  assert.match(code, /return \[9\]/);
  assert.equal(run(code), run(src));
  assert.equal(run(code), '[1,[9]]');
});

test('safety: double [0] projection outside protocol is rejected', () => {
  const src = packedWrapperMachine({ 0: 'OUT.push(1), p = 1024', 1024: 'return [[9]]' }, [0], {
    ternary: false,
    tail2: 'if (v2) return v2[0];',
  });
  const { changed } = apply(src);
  assert.equal(changed, 0);
});

test('differential execution: multi-entry irreducible synthetic topology matches step-by-step between flat and reloop', () => {
  // Synthetic 6-entry packed-switch machine with branches, shared merges, and an irreducible 2-entry cycle
  // (states 64 <-> 96 entered from both entry 1 and entry 2).
  const src = packedWrapperMachine({
    0: 'q1 = 0, p = 32',
    32: 'q1 += 1, p = q1 < 3 ? 32 : 1024',
    1024: 'OUT.push("loop:" + q1), p = void 0',
    1: 'q2 = 1, p = 64',
    2: 'q2 = 2, p = 96',
    64: 'OUT.push("C1:" + q2), q2++, p = q2 < 4 ? 96 : 1056',
    96: 'OUT.push("C2:" + q2), q2++, p = q2 < 4 ? 64 : 1056',
    1056: 'OUT.push("done:" + q2), p = void 0',
    3: 'OUT.push("single"), p = void 0',
    4: 'OUT.push("dead-branch-check"), p = 3',
    5: 'q3 = 10, p = q3 > 5 ? 1056 : 3',
    2048: 'OUT.push("unreachable-dead"), p = void 0',
  }, [0, 1, 2, 3, 4, 5]);

  const flat = apply(src, { structure: 'flat' });
  const re = apply(src, { structure: 'reloop' });
  assert.equal(flat.changed, 1);
  assert.equal(re.changed, 1);
  assert.doesNotMatch(re.code, /\bswitch\b/);
  assert.doesNotMatch(re.code, /unreachable-dead/);
  assert.equal(run(flat.code), run(src));
  assert.equal(run(re.code), run(src));

  // Topology-level differential trace check across all entries and seeds
  const ast = parseCode(src);
  let cfg = null;
  traverse(ast, {
    ForStatement(p) {
      const d = matchDispatcher(p.node);
      if (!d) return;
      if (!d.entryStates) d.entryStates = recoverEntryStates(p);
      cfg = buildCFG(d);
    },
  });
  assert.ok(cfg);

  const blocks = new Map();
  for (const [s, b] of cfg.blocks) {
    const code = [
      t.expressionStatement(t.callExpression(
        t.memberExpression(t.identifier('T'), t.identifier('push')), [t.numericLiteral(s)])),
      t.ifStatement(
        t.binaryExpression('>=', t.memberExpression(t.identifier('T'), t.identifier('length')), t.numericLiteral(200)),
        t.expressionStatement(t.callExpression(t.identifier('STOP'), []))),
    ];
    const sv = t.identifier(cfg.stateVar);
    let tail;
    if (b.successors.length === 0) {
      tail = t.expressionStatement(t.assignmentExpression('=', sv, t.unaryExpression('void', t.numericLiteral(0))));
    } else if (b.successors.length === 1) {
      tail = t.expressionStatement(t.assignmentExpression('=', sv, t.numericLiteral(b.successors[0])));
    } else {
      let expr = t.numericLiteral(b.successors[b.successors.length - 1]);
      for (let i = b.successors.length - 2; i >= 0; i--) {
        expr = t.conditionalExpression(
          t.callExpression(t.identifier('d'), [t.numericLiteral(i)]),
          t.numericLiteral(b.successors[i]), expr);
      }
      tail = t.expressionStatement(t.assignmentExpression('=', sv, expr));
    }
    blocks.set(s, { stmts: [...code, tail], successors: b.successors });
  }
  const sc = { ...cfg, blocks, initDecl: null, initNode: t.memberExpression(t.identifier('arguments'), t.numericLiteral(0), true) };
  const wrap = (stmts) => `(function run(entry, seed){ var T=[];
    function STOP(){ throw '__budget__'; }
    function d(i){ var x = (seed*2654435761 ^ T.length*40503 ^ i*2246822519) >>> 0;
      x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0; return (x >>> 8) % 2 === 0; }
    var ${sc.stateVar};
    try { (function(){ ${generateCode(t.program(stmts))} }).call(this, entry); } catch (e) { if (e !== '__budget__') throw e; }
    return T; })`;

  const ctx = vm.createContext(Object.create(null));
  const runFlat = vm.runInContext(wrap(emitFlatMachine(sc)), ctx, { timeout: 10000 });
  const runRe = vm.runInContext(wrap(reloop(sc)), ctx, { timeout: 10000 });
  for (const entry of cfg.entryStates) {
    for (let seed = 1; seed <= 5; seed++) {
      assert.equal(runRe(entry, seed).join(','), runFlat(entry, seed).join(','), `entry=${entry} seed=${seed}`);
    }
  }
});
