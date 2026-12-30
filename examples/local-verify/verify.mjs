#!/usr/bin/env node
// Zero-network 3-minute local verification suite for Lensku AST.
// Runs: profile -> Pipeline.run(recipe) -> structural checks -> node:vm differential equivalence assertions.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  Pipeline,
  createContext,
  createRegistry,
  parseCode,
  runProbes,
} from '../../packages/core/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const NORMALIZE_GROUP = {
  label: 'normalize',
  repeat: 'fixpoint',
  group: [
    { use: 'constant-fold' },
    { use: 'normalize-logical' },
    { use: 'restore-ternary' },
    { use: 'restore-return' },
    { use: 'restore-sequence' },
    { use: 'normalize-block' },
  ],
};

/** @type {Array<{
 *   id: string,
 *   file: string,
 *   recipe: import('../../types').Recipe,
 *   checkRecovered: (code: string) => void,
 *   invokeExprs: string[]
 * }>} */
const CASES = [
  {
    id: '01-string-array-junk',
    file: '01-string-array-junk.obf.js',
    recipe: {
      name: '01-string-array-junk',
      input: '01-string-array-junk.obf.js',
      steps: [
        { use: 'normalize-string-literal' },
        { use: 'resolve-decoder-aliases' },
        { use: 'decode-string-array' },
        { use: 'drop-decoder-cluster' },
        { use: 'collect-junk-dict' },
        {
          label: 'normalize',
          repeat: 'fixpoint',
          group: [{ use: 'inline-junk-dict' }, ...NORMALIZE_GROUP.group],
        },
      ],
    },
    checkRecovered(code) {
      assert.doesNotMatch(code, /function _0xarr/, 'string array getter should be removed');
      assert.doesNotMatch(code, /function _0xdec/, 'string decoder should be removed');
      assert.doesNotMatch(code, /_0xd\[/, 'junk dict lookups should be inlined');
      assert.match(code, /"SUM:"/, 'decoded string literal should be visible');
    },
    invokeExprs: [
      'formatChecksum([])',
      'formatChecksum([0])',
      'formatChecksum([1, 2, 3])',
      'formatChecksum([10, -5, 20])',
      'formatChecksum([99])',
      'formatChecksum([7, 8, 9, 10])',
    ],
  },
  {
    id: '02-packed-switch-cfg',
    file: '02-packed-switch-cfg.obf.js',
    recipe: {
      name: '02-packed-switch-cfg',
      input: '02-packed-switch-cfg.obf.js',
      steps: [
        {
          use: 'recover-control-flow',
          options: { strategy: 'packed-switch', structure: 'reloop', propagate: true, rename: true },
        },
        NORMALIZE_GROUP,
        { use: 'simplify-control-flow' },
        { use: 'recover-if-else' },
      ],
    },
    checkRecovered(code) {
      assert.equal((code.match(/\bswitch\b/g) ?? []).length, 0, 'all dispatch switches should be eliminated');
      assert.doesNotMatch(code, /never-executed/, 'unreachable dead state should be pruned');
      assert.match(code, /\["push"\]/, 'fragmented property key should be pinned via CFG const-prop');
    },
    invokeExprs: [
      'evaluateLedger(0, 0)',
      'evaluateLedger(0, 1)',
      'evaluateLedger(0, 3)',
      'evaluateLedger(0, 5)',
      'evaluateLedger(1, 0)',
      'evaluateLedger(1, 2)',
      'evaluateLedger(1, 4)',
      'evaluateLedger(1, 7)',
    ],
  },
  {
    id: '03-opcode-array-vm',
    file: '03-opcode-array-vm.obf.js',
    recipe: {
      name: '03-opcode-array-vm',
      input: '03-opcode-array-vm.obf.js',
      steps: [
        {
          label: 'pre-normalize',
          repeat: 'fixpoint',
          group: [
            { use: 'restore-ternary' },
            { use: 'restore-sequence' },
            { use: 'normalize-block' },
          ],
        },
        {
          use: 'recover-control-flow',
          options: { strategy: 'opcode-array', structure: 'reloop' },
        },
        NORMALIZE_GROUP,
        { use: 'simplify-control-flow' },
      ],
    },
    checkRecovered(code) {
      assert.doesNotMatch(code, /while \(1\)/, 'opcode dispatch loop should be eliminated');
    },
    invokeExprs: [
      'runAccumulator("loop", 0)',
      'runAccumulator("loop", 1)',
      'runAccumulator("loop", 3)',
      'runAccumulator("loop", 6)',
      'runAccumulator("double", 0)',
      'runAccumulator("double", 2)',
      'runAccumulator("double", 5)',
    ],
  },
  {
    id: '04-simple-switch-charcode',
    file: '04-simple-switch-charcode.obf.js',
    recipe: {
      name: '04-simple-switch-charcode',
      input: '04-simple-switch-charcode.obf.js',
      steps: [
        {
          use: 'recover-control-flow',
          options: { strategy: 'simple-switch', structure: 'reloop' },
        },
        NORMALIZE_GROUP,
        { use: 'decode-charcode-loop' },
        { use: 'fold-string-concat' },
        { use: 'drop-dead-store' },
        { use: 'recover-if-else' },
        { use: 'simplify-control-flow' },
      ],
    },
    checkRecovered(code) {
      assert.equal((code.match(/\bswitch\b/g) ?? []).length, 0, 'simple-switch dispatcher should be eliminated');
      assert.match(code, /"LENSKU"/, 'charcode XOR loop should decode to literal');
      assert.match(code, /"v1-ok"/, 'fragmented string concat should fold');
      assert.doesNotMatch(code, /discarded-literal/, 'dead literal store should be removed');
    },
    invokeExprs: [
      'buildTag(0, false)',
      'buildTag(1, true)',
      'buildTag(42, false)',
      'buildTag(99, true)',
    ],
  },
];

function evalExpressions(source, exprs) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(source, ctx, { timeout: 5000 });
  return exprs.map((expr) => JSON.stringify(vm.runInContext(expr, ctx, { timeout: 5000 })));
}

const t0 = Date.now();
console.log('=== Lensku AST Local Verification (Zero-Network Synthetic Suite) ===\n');

for (const c of CASES) {
  const srcPath = path.join(here, c.file);
  const original = fs.readFileSync(srcPath, 'utf8');

  // 1. Profile
  const hitProbes = runProbes(parseCode(original))
    .filter((p) => p.result.found)
    .map((p) => `${p.probe.name}(${p.result.count})`);

  // 2. Transform pipeline
  const pipe = new Pipeline({
    registry: createRegistry(),
    context: createContext({ config: { dir: here }, logger: () => {} }),
  });
  pipe.load(original);
  pipe.run(c.recipe);
  const recovered = pipe.code;

  // 3. Parse & structural checks
  assert.doesNotThrow(() => parseCode(recovered), `${c.id}: recovered code must parse`);
  c.checkRecovered(recovered);

  // 4. Differential executable equivalence in node:vm
  const origResults = evalExpressions(original, c.invokeExprs);
  const recResults = evalExpressions(recovered, c.invokeExprs);
  assert.deepEqual(recResults, origResults, `${c.id}: differential execution mismatch`);

  console.log(`[PASS] ${c.id}`);
  console.log(`       probes:    ${hitProbes.join(', ') || '(none)'}`);
  console.log(`       size:      ${original.length} B -> ${recovered.length} B`);
  console.log(`       diff-exec: ${c.invokeExprs.length}/${c.invokeExprs.length} inputs exact match\n`);
}

const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
console.log(`All ${CASES.length}/${CASES.length} synthetic cases verified equivalently in ${elapsed}s.`);
