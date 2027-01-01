import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'packages', 'cli', 'lensku-ast.js');

describe('lensku-ast CLI stdin support', () => {
  it('deobfuscates piped JS from stdin with "-" and emits structured --json', () => {
    const sample = 'function f(x){ return ![] ? "a" : (x + (+[])); }';
    const res = spawnSync(process.execPath, [CLI, 'deobfuscate', '-', '--json'], {
      input: sample,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.input, '-');
    assert.equal(typeof data.code, 'string');
    assert.match(data.code, /return x \+ 0/);
  });
});
