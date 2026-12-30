#!/usr/bin/env node
// Lensku AST CLI
//   lensku-ast profile <file|recipe-dir>   Inspect obfuscation patterns and transform applicability
//   lensku-ast run <recipe-dir>            Deterministically replay pipeline.json and write snapshots

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pipeline, createContext, createRegistry, parseCode, runProbes } from '../core/index.js';

/**
 * Load a recipe directory: reads pipeline.json (if present) and the input JS source.
 * @param {string} recipeDir
 */
function loadWorkspace(recipeDir) {
  const recipePath = path.join(recipeDir, 'pipeline.json');
  /** @type {import('../../types').Recipe | null} */
  let recipe = null;
  if (fs.existsSync(recipePath)) {
    recipe = JSON.parse(fs.readFileSync(recipePath, 'utf8'));
  }
  const inputRel = recipe?.input || findDefaultInput(recipeDir);
  if (!inputRel) {
    throw new Error(`Workspace ${recipeDir} has no pipeline.json input and no .js file under input/`);
  }
  const inputPath = path.resolve(recipeDir, inputRel);
  const code = fs.readFileSync(inputPath, 'utf8');
  return { recipeDir, recipe, inputRel, inputPath, code };
}

/** Pick the first .js file inside input/ as default input. */
function findDefaultInput(recipeDir) {
  const dir = path.join(recipeDir, 'input');
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).find((n) => n.endsWith('.js'));
  return f ? path.join('input', f) : null;
}

/** Flatten single and grouped recipe steps into a flat step list. */
function flattenSteps(steps) {
  return steps.flatMap((s) => ('group' in s ? s.group : [s]));
}

/** Preload custom namespaced transforms (`ns:local`) from `<recipeDir>/transforms/<local>.js`. */
async function preloadCustomTransforms(registry, recipeDir, recipe) {
  if (!recipe) return;
  const dir = path.join(recipeDir, 'transforms');
  for (const step of flattenSteps(recipe.steps)) {
    if (!step.use.includes(':')) continue;
    if (registry.has(step.use)) continue;
    const [, local] = step.use.split(':');
    const file = path.resolve(dir, `${local}.js`);
    if (!fs.existsSync(file)) throw new Error(`Custom transform file not found: ${file}`);
    const mod = await import(pathToFileURL(file).href);
    const tf = mod.default;
    if (tf.name !== step.use) tf.name = step.use;
    registry.register(tf);
  }
}

/** Write numbered stage snapshots to `<recipeDir>/snapshots/NNN-label.js`. */
function writeSnapshots(pipe, recipeDir) {
  const dir = path.join(recipeDir, 'snapshots');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  for (const s of pipe.snapshots) {
    const n = String(s.index).padStart(3, '0');
    fs.writeFileSync(path.join(dir, `${n}-${s.label}.js`), s.code, 'utf8');
  }
  return dir;
}

/** Deterministic recipe replay command. */
async function cmdRun(recipeDir) {
  const ws = loadWorkspace(recipeDir);
  if (!ws.recipe) throw new Error(`No pipeline.json found in ${recipeDir}`);
  const registry = createRegistry();
  await preloadCustomTransforms(registry, recipeDir, ws.recipe);
  const context = createContext({ config: { dir: recipeDir, ...(ws.recipe.config ?? {}) } });
  const pipe = new Pipeline({ registry, context });
  pipe.load(ws.code);
  pipe.run(ws.recipe);

  const snapDir = writeSnapshots(pipe, recipeDir);
  console.log(`Replayed ${ws.recipe.steps.length} step(s) for ${ws.recipe.name ?? path.basename(recipeDir)}.`);
  for (const s of pipe.list()) {
    console.log(`  ${String(s.index).padStart(3, '0')} ${s.label}  (+${s.changed})`);
  }
  console.log(`Snapshots written to ${snapDir}`);

  if (ws.recipe.expected) {
    const expPath = path.resolve(recipeDir, ws.recipe.expected);
    if (fs.existsSync(expPath)) {
      const { normalizeCode } = await import('../core/index.js');
      const got = normalizeCode(parseCode(pipe.code));
      const want = normalizeCode(parseCode(fs.readFileSync(expPath, 'utf8')));
      console.log(got === want ? 'OK: matches expected output' : 'DIFF: does not match expected output');
    }
  }
}

/**
 * Profile command: report detected obfuscation patterns and built-in transform applicability.
 * @param {string} target File path or recipe directory
 */
async function cmdProfile(target) {
  const isDir = fs.existsSync(target) && fs.statSync(target).isDirectory();
  const code = isDir ? loadWorkspace(target).code : fs.readFileSync(target, 'utf8');
  const label = isDir ? loadWorkspace(target).inputRel : target;
  const ast = parseCode(code);

  console.log(`\nTarget: ${label} (${(code.length / 1024).toFixed(1)} KB)\n`);
  console.log('Obfuscation probes:');
  for (const { probe, result } of runProbes(ast)) {
    const mark = result.found ? '+' : '-';
    const cnt = result.found ? String(result.count).padStart(5) : '    -';
    const detail = result.detail ? `  ${result.detail}` : '';
    console.log(`  ${mark} ${probe.name.padEnd(26)}${cnt}${detail}`);
    if (result.found) console.log(`      ${probe.description}`);
  }

  console.log('\nBuilt-in transform applicability (detect):');
  const registry = createRegistry();
  const ctx = createContext({ logger: () => {} });
  for (const tf of registry.list()) {
    let res;
    try {
      res = tf.detect ? tf.detect(parseCode(code), ctx) : {};
    } catch (err) {
      console.log(`  ! ${tf.name.padEnd(26)} detect error: ${/** @type {Error} */ (err).message}`);
      continue;
    }
    if (res === null) {
      console.log(`  - ${tf.name.padEnd(26)} not applicable`);
    } else {
      const opts = Object.keys(res).length ? JSON.stringify(res) : '(no options required)';
      console.log(`  + ${tf.name.padEnd(26)} ${opts}`);
    }
  }
  console.log();
}

function printUsage() {
  console.log(
    'Lensku AST — Generic JavaScript AST deobfuscation and control-flow recovery CLI\n\n' +
      'Usage:\n' +
      '  lensku-ast profile <file|recipe-dir>   Inspect obfuscation patterns and transform applicability\n' +
      '  lensku-ast run <recipe-dir>            Deterministically replay pipeline.json and write snapshots\n' +
      '  lensku-ast --help                      Show this help message',
  );
}

// ---- entry ----
const [, , arg1, arg2] = process.argv;
async function main() {
  if (!arg1 || arg1 === 'help' || arg1 === '-h' || arg1 === '--help') {
    printUsage();
    return;
  }
  if (arg1 === 'profile') {
    if (!arg2) throw new Error('profile requires a file or recipe directory path');
    await cmdProfile(arg2);
    return;
  }
  if (arg1 === 'run') {
    if (!arg2) throw new Error('run requires a recipe directory path');
    await cmdRun(arg2);
    return;
  }
  throw new Error(`Unknown command: ${arg1} (run "lensku-ast --help" for usage)`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
