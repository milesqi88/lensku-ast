import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Pipeline,
  createContext,
  createRegistry,
  parseCode,
  planRecipe,
  profileCode,
  TRANSFORM_CATALOG,
  DISPATCHER_STRATEGIES,
} from '../packages/core/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cliPath = path.join(root, 'packages', 'cli', 'lensku-ast.js');
const localVerifyDir = path.join(root, 'examples', 'local-verify');
const recipesDir = path.join(root, 'examples', 'recipes');

function runCli(args) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  });
}

function evalExpressions(source, exprs) {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(source, ctx, { timeout: 5000 });
  return exprs.map((expr) => JSON.stringify(vm.runInContext(expr, ctx, { timeout: 5000 })));
}

test('metadata: TRANSFORM_CATALOG stays in 1-to-1 sync with built-in registry', () => {
  const regNames = createRegistry().list().map((t) => t.name).sort();
  const metaNames = TRANSFORM_CATALOG.map((m) => m.name).sort();
  assert.deepEqual(metaNames, regNames);
  assert.equal(DISPATCHER_STRATEGIES.length, 3);
});

test('planRecipe: zero-config auto-planned recipes achieve executable equivalence on all 4 local-verify samples', () => {
  const cases = [
    {
      file: '01-string-array-junk.obf.js',
      exprs: ['formatChecksum([])', 'formatChecksum([1, 2, 3])', 'formatChecksum([10, -5, 20])'],
      check(code) {
        assert.doesNotMatch(code, /function _0xarr/);
        assert.doesNotMatch(code, /_0xd\[/);
        assert.match(code, /"SUM:"/);
      },
    },
    {
      file: '02-packed-switch-cfg.obf.js',
      exprs: ['evaluateLedger(0, 0)', 'evaluateLedger(0, 3)', 'evaluateLedger(1, 4)'],
      check(code) {
        assert.equal((code.match(/\bswitch\b/g) ?? []).length, 0);
        assert.doesNotMatch(code, /never-executed/);
        assert.match(code, /\["push"\]/);
      },
    },
    {
      file: '03-opcode-array-vm.obf.js',
      exprs: ['runAccumulator("loop", 3)', 'runAccumulator("double", 5)'],
      check(code) {
        assert.doesNotMatch(code, /while \(1\)/);
      },
    },
    {
      file: '04-simple-switch-charcode.obf.js',
      exprs: ['buildTag(0, false)', 'buildTag(42, true)'],
      check(code) {
        assert.equal((code.match(/\bswitch\b/g) ?? []).length, 0);
        assert.match(code, /"LENSKU"/);
        assert.match(code, /"v1-ok"/);
        assert.doesNotMatch(code, /discarded-literal/);
      },
    },
  ];

  for (const c of cases) {
    const src = fs.readFileSync(path.join(localVerifyDir, c.file), 'utf8');
    const plan = planRecipe(src, { name: c.file });
    const pipe = new Pipeline({
      registry: createRegistry(),
      context: createContext({ config: { dir: localVerifyDir }, logger: () => {} }),
    });
    pipe.load(src);
    pipe.run(plan.recipe);
    const recovered = pipe.code;
    assert.doesNotThrow(() => parseCode(recovered), `${c.file}: recovered output must parse`);
    c.check(recovered);
    assert.deepEqual(
      evalExpressions(recovered, c.exprs),
      evalExpressions(src, c.exprs),
      `${c.file}: auto-planned recipe output must match original behavior`,
    );
  }
});

test('profileCode: separates targeted detections from general cleanup passes', () => {
  const src = fs.readFileSync(path.join(localVerifyDir, '02-packed-switch-cfg.obf.js'), 'utf8');
  const report = profileCode(src, createRegistry());
  assert.equal(report.strategies.length, 1);
  assert.equal(report.strategies[0].strategy, 'packed-switch');
  const cf = report.targetedTransforms.find((t) => t.name === 'recover-control-flow');
  assert.ok(cf && cf.applicable);
  assert.ok(report.generalTransforms.some((t) => t.name === 'constant-fold'));
  assert.ok(report.recommendedRecipe.steps.length >= 3);
});

test('CLI: list --json and profile --json produce structured JSON', () => {
  const listOut = JSON.parse(runCli(['list', '--json']));
  assert.equal(listOut.transforms.length, 18);
  assert.equal(listOut.strategies.length, 3);

  const profOut = JSON.parse(
    runCli(['profile', path.join('examples', 'local-verify', '01-string-array-junk.obf.js'), '--json']),
  );
  assert.ok(profOut.probes.some((p) => p.name === 'string-array-cluster' && p.found));
  assert.ok(profOut.recommendedRecipe.steps.length > 0);
});

test('CLI: init + run and deobfuscate (--save-recipe) work end-to-end', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lensku-ast-cli-'));
  try {
    const sample = path.join('examples', 'local-verify', '01-string-array-junk.obf.js');
    const recipeDir = path.join(tmpRoot, 'my-recipe');

    // init
    const initJson = JSON.parse(runCli(['init', sample, '-o', recipeDir, '--json']));
    assert.ok(fs.existsSync(initJson.recipePath));
    assert.ok(fs.existsSync(initJson.inputPath));

    // init refuses overwrite without --force
    assert.throws(() => runCli(['init', sample, '-o', recipeDir]), /already exists/);
    // init succeeds with --force
    assert.doesNotThrow(() => runCli(['init', sample, '-o', recipeDir, '--force']));

    // run initialized recipe
    const runJson = JSON.parse(runCli(['run', recipeDir, '--json']));
    assert.ok(runJson.bytesAfter < runJson.bytesBefore);
    assert.ok(fs.existsSync(path.join(recipeDir, 'snapshots', '000-raw.js')));

    // deobfuscate + save-recipe (via `auto` alias)
    const outFile = path.join(tmpRoot, 'clean.js');
    const savedDir = path.join(tmpRoot, 'saved-recipe');
    const deobfJson = JSON.parse(
      runCli(['auto', sample, '-o', outFile, '--save-recipe', savedDir, '--json']),
    );
    assert.equal(deobfJson.output, outFile);
    assert.ok(fs.existsSync(outFile));
    assert.ok(fs.existsSync(path.join(savedDir, 'pipeline.json')));
    assert.ok(fs.existsSync(path.join(savedDir, 'snapshots', '000-raw.js')));
    const recovered = fs.readFileSync(outFile, 'utf8');
    assert.match(recovered, /"SUM:"/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('CLI: runnable example recipes under examples/recipes replay cleanly', () => {
  for (const name of ['string-array-junk', 'packed-switch-cfg', 'custom-transform']) {
    const dir = path.join(recipesDir, name);
    const report = JSON.parse(runCli(['run', dir, '--json']));
    assert.ok(report.steps.length >= 2, `${name}: should produce snapshots`);
    if (report.expectedMatch !== null) {
      assert.equal(report.expectedMatch, true, `${name}: should match expected.js`);
    }
    // Verify Windows-safe snapshot filenames (no colons)
    const snapFiles = fs.readdirSync(report.snapshotsDir);
    assert.ok(snapFiles.length >= 2);
    for (const f of snapFiles) assert.ok(!f.includes(':'), `snapshot filename must not contain ':': ${f}`);
  }
});
