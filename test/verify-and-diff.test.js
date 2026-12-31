import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  verifyEquivalence,
  canonicalizeValue,
  unifiedDiff,
} from '../packages/core/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cliPath = path.join(root, 'packages', 'cli', 'lensku-ast.js');
const recipesDir = path.join(root, 'examples', 'recipes');

function runCli(args) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  });
}

function runCliRaw(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('canonicalizeValue: distinguishes edge primitives, sorts object keys, and handles cycles', () => {
  assert.notEqual(canonicalizeValue(undefined), canonicalizeValue(null));
  assert.notEqual(canonicalizeValue(-0), canonicalizeValue(0));
  assert.notEqual(canonicalizeValue(NaN), canonicalizeValue(Infinity));
  assert.equal(canonicalizeValue({ b: 2, a: 1 }), canonicalizeValue({ a: 1, b: 2 }));
  assert.equal(canonicalizeValue(123n), canonicalizeValue(123n));
  assert.equal(canonicalizeValue(/abc/gi), canonicalizeValue(/abc/gi));
  assert.equal(canonicalizeValue(new Uint8Array([1, 2, 3])), canonicalizeValue(new Uint8Array([1, 2, 3])));
  assert.equal(canonicalizeValue(new Map([['k', 1]])), canonicalizeValue(new Map([['k', 1]])));
  assert.equal(canonicalizeValue(new Set([1, 2])), canonicalizeValue(new Set([1, 2])));

  const cycA = { name: 'node' };
  cycA.self = cycA;
  const cycB = { name: 'node' };
  cycB.self = cycB;
  assert.equal(canonicalizeValue(cycA), canonicalizeValue(cycB));
});

test('verifyEquivalence: passes equivalent code including matching thrown errors and detects mismatches', () => {
  const orig = `
    function calc(x) {
      if (x < 0) throw new RangeError("neg:" + x);
      return { sum: x + 1, negZero: x === 0 ? -0 : 0 };
    }
  `;
  const recOk = `
    function calc(x) {
      if (x < 0) { throw new RangeError("neg:" + x); }
      return { negZero: x === 0 ? -0 : 0, sum: 1 + x };
    }
  `;
  const recBad = `
    function calc(x) {
      if (x < 0) throw new RangeError("neg:" + x);
      return { sum: x + 2, negZero: 0 };
    }
  `;

  const pass = verifyEquivalence(orig, recOk, {
    calls: ['calc(0)', 'calc(5)', 'calc(-3)'],
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.summary.passed, 3);
  assert.equal(pass.summary.failed, 0);
  assert.equal(pass.cases[2].original.ok, false);
  assert.equal(pass.cases[2].match, true);

  const fail = verifyEquivalence(orig, recBad, {
    calls: ['calc(0)', 'calc(5)', 'calc(-3)'],
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.summary.passed, 1);
  assert.equal(fail.summary.failed, 2);
});

test('verifyEquivalence: envCode shim enables browser-dependent scripts and captureGlobals checks state', () => {
  const orig = `
    var __sig = window.navigator.userAgent + ":" + window.__salt;
    function sign(x) { return __sig + ":" + x; }
  `;
  const rec = `
    var __sig = [window.navigator.userAgent, window.__salt].join(":");
    function sign(x) { return __sig + ":" + String(x); }
  `;
  const shim = `
    var window = { navigator: { userAgent: "LenskuBot/1.0" }, __salt: 42 };
  `;

  // Without shim: load throws ReferenceError, so calls cannot run -> ok must be false.
  const withoutEnv = verifyEquivalence(orig, rec, {
    calls: ['sign(7)'],
    captureGlobals: ['__sig'],
  });
  assert.equal(withoutEnv.ok, false);
  assert.equal(withoutEnv.load.original.ok, false);

  // With shim: load succeeds, calls and global snapshot match.
  const withEnv = verifyEquivalence(orig, rec, {
    envCode: shim,
    calls: ['sign(7)', 'sign("ok")'],
    captureGlobals: ['__sig'],
  });
  assert.equal(withEnv.ok, true);
  assert.equal(withEnv.summary.passed, 3);
  assert.equal(withEnv.globals[0].name, '__sig');
  assert.equal(withEnv.globals[0].match, true);
});

test('verifyEquivalence: freshContextPerCall isolates stateful scripts per invocation', () => {
  const a = 'var n = 0; function inc() { n += 1; return n; }';
  const b = 'var n = 0; function inc() { return ++n; }';

  const seq = verifyEquivalence(a, b, { calls: ['inc()', 'inc()'] });
  assert.equal(seq.ok, true);
  assert.equal(seq.cases[0].original.value, '1');
  assert.equal(seq.cases[1].original.value, '2');

  const fresh = verifyEquivalence(a, b, { calls: ['inc()', 'inc()'], freshContextPerCall: true });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.cases[0].original.value, '1');
  assert.equal(fresh.cases[1].original.value, '1');
});

test('unifiedDiff: produces accurate hunks, line stats, and zero-diff detection', () => {
  const same = unifiedDiff('a\nb\nc\n', 'a\nb\nc\n');
  assert.equal(same.hasDiff, false);
  assert.equal(same.text, '');

  const before = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10'].join('\n') + '\n';
  const after = ['l1', 'l2-mod', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11'].join('\n') + '\n';
  const d = unifiedDiff(before, after, { beforeLabel: 'a.js', afterLabel: 'b.js', context: 1 });
  assert.equal(d.hasDiff, true);
  assert.equal(d.additions, 2);
  assert.equal(d.deletions, 1);
  assert.equal(d.hunks, 2);
  assert.match(d.text, /^--- a\.js\n\+\+\+ b\.js\n@@ /);
  assert.match(d.text, /-l2\n\+l2-mod/);
  assert.match(d.text, /\+l11/);
});

test('CLI: diff works on recipe snapshots (full, step, range, --stat) and arbitrary file pairs', () => {
  const recipeDir = path.join(recipesDir, 'string-array-junk');
  runCli(['run', recipeDir, '--json']);

  const statReport = JSON.parse(runCli(['diff', recipeDir, '--stat', '--json']));
  assert.ok(statReport.steps.length >= 6);
  assert.ok(statReport.steps.some((s) => s.additions > 0 || s.deletions > 0));

  const stepDiff = JSON.parse(runCli(['diff', recipeDir, '3', '--json']));
  assert.match(stepDiff.before, /^002-/);
  assert.match(stepDiff.after, /^003-/);
  assert.equal(stepDiff.hasDiff, true);

  const rangeDiff = JSON.parse(runCli(['diff', recipeDir, '0..6', '--json']));
  assert.match(rangeDiff.before, /^000-/);
  assert.match(rangeDiff.after, /^006-/);
  assert.ok(rangeDiff.deletions > rangeDiff.additions);

  // Two-file mode
  const fileDiff = JSON.parse(
    runCli([
      'diff',
      path.join('examples', 'local-verify', '01-string-array-junk.obf.js'),
      path.join('examples', 'recipes', 'string-array-junk', 'expected.js'),
      '--json',
    ]),
  );
  assert.equal(fileDiff.hasDiff, true);
  assert.ok(fileDiff.text.includes('--- '));
});

test('CLI: verify works on recipe dirs, two files with --env/--calls-file/--global, and exits 1 on mismatch', () => {
  const recipeDir = path.join(recipesDir, 'string-array-junk');
  runCli(['run', recipeDir, '--json']);

  // Recipe-directory verify
  const recipeVerify = runCliRaw([
    'verify',
    recipeDir,
    '--call', 'formatChecksum([])',
    '--call', 'formatChecksum([1, 2, 3])',
    '--call', 'formatChecksum([10, -5, 20])',
    '--json',
  ]);
  assert.equal(recipeVerify.status, 0);
  const rvJson = JSON.parse(recipeVerify.stdout);
  assert.equal(rvJson.ok, true);
  assert.equal(rvJson.summary.passed, 3);

  // Two-file verify with --env, --calls-file, --global, and mismatch exit code 1
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lensku-ast-verify-'));
  try {
    const envFile = path.join(tmpDir, 'shim.js');
    const origFile = path.join(tmpDir, 'orig.js');
    const okFile = path.join(tmpDir, 'ok.js');
    const badFile = path.join(tmpDir, 'bad.js');
    const callsFile = path.join(tmpDir, 'calls.json');

    fs.writeFileSync(envFile, 'var window = { tag: "LENSKU" };\n', 'utf8');
    fs.writeFileSync(origFile, 'var G = window.tag; function f(n) { return G + ":" + (n * 2); }\n', 'utf8');
    fs.writeFileSync(okFile, 'var G = window["tag"]; function f(n) { return G + ":" + (n + n); }\n', 'utf8');
    fs.writeFileSync(badFile, 'var G = window.tag; function f(n) { return G + ":" + (n * 3); }\n', 'utf8');
    fs.writeFileSync(callsFile, JSON.stringify(['f(0)', 'f(-4)', 'f(9)']), 'utf8');

    const okRun = runCliRaw([
      'verify', origFile, okFile,
      '--env', envFile,
      '--calls-file', callsFile,
      '--global', 'G',
      '--json',
    ]);
    assert.equal(okRun.status, 0);
    const okJson = JSON.parse(okRun.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.summary.passed, 4);

    const badRun = runCliRaw([
      'verify', origFile, badFile,
      '--env', envFile,
      '--call', 'f(5)',
      '--json',
    ]);
    assert.equal(badRun.status, 1);
    const badJson = JSON.parse(badRun.stdout);
    assert.equal(badJson.ok, false);
    assert.equal(badJson.summary.failed, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
