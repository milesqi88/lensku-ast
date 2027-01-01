#!/usr/bin/env node
// Lensku AST CLI
//   lensku-ast list [--json]                         List built-in transforms and DispatcherShape strategies
//   lensku-ast profile <file|recipe-dir> [--json]    Inspect obfuscation patterns and transform applicability
//   lensku-ast deobfuscate <file> [options]          Zero-config deobfuscation using auto-planned recipe
//   lensku-ast init <file> [-o <recipe-dir>]         Generate a starter recipe directory (input + pipeline.json)
//   lensku-ast run <recipe-dir> [--json]             Deterministically replay pipeline.json and write snapshots
//   lensku-ast diff <recipe-dir|fileA> [step|fileB]  Inspect unified diff between snapshots or files
//   lensku-ast verify <orig> <rec> | <recipe-dir>    Verify executable equivalence in isolated node:vm

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Pipeline,
  createContext,
  createRegistry,
  parseCode,
  normalizeCode,
  runProbes,
  planRecipe,
  profileCode,
  verifyEquivalence,
  unifiedDiff,
  CATEGORY_LABELS,
  TRANSFORM_CATALOG,
  DISPATCHER_STRATEGIES,
} from '../core/index.js';

/**
 * Parse simple CLI flags and positional arguments without external dependencies.
 * @param {string[]} argv
 * @param {Set<string>} [valueFlags]
 * @param {Set<string>} [multiFlags]
 */
function parseArgs(argv, valueFlags = new Set(), multiFlags = new Set()) {
  /** @type {string[]} */
  const positionals = [];
  /** @type {Record<string, string | boolean | string[]>} */
  const flags = {};

  const setFlag = (key, val) => {
    if (multiFlags.has(key)) {
      const cur = /** @type {string[]} */ (Array.isArray(flags[key]) ? flags[key] : []);
      cur.push(String(val));
      flags[key] = cur;
    } else {
      flags[key] = val;
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        setFlag(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        if (valueFlags.has(key) || multiFlags.has(key)) {
          const val = argv[++i];
          if (val == null) throw new Error(`Option --${key} requires a value`);
          setFlag(key, val);
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const short = arg.slice(1);
      if (valueFlags.has(short) || multiFlags.has(short)) {
        const val = argv[++i];
        if (val == null) throw new Error(`Option -${short} requires a value`);
        setFlag(short, val);
      } else {
        flags[short] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

/** Collect repeatable short/long string flag values in order. */
function collectMulti(flags, ...keys) {
  /** @type {string[]} */
  const out = [];
  for (const k of keys) {
    const v = flags[k];
    if (Array.isArray(v)) out.push(...v);
    else if (typeof v === 'string') out.push(v);
  }
  return out;
}

/** Sanitize snapshot labels so namespaced transforms (e.g. custom:pass) produce portable filenames. */
function safeSnapshotLabel(label) {
  return String(label).replace(/[<>:"/\\|?*]+/g, '-');
}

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

/** Read numbered snapshot files from `<recipeDir>/snapshots/` sorted by index. */
function readRecipeSnapshots(recipeDir) {
  const dir = path.join(recipeDir, 'snapshots');
  if (!fs.existsSync(dir)) {
    throw new Error(`No snapshots directory found in ${recipeDir} (run "lensku-ast run ${recipeDir}" first)`);
  }
  const entries = fs
    .readdirSync(dir)
    .filter((f) => /^\d+-.*\.js$/.test(f))
    .map((file) => {
      const m = /^(\d+)-(.*)\.js$/.exec(file);
      return {
        index: Number(m[1]),
        label: m[2],
        file,
        fullPath: path.join(dir, file),
      };
    })
    .sort((a, b) => a.index - b.index);
  if (entries.length < 2) {
    throw new Error(`Need at least 2 snapshots in ${dir} (found ${entries.length})`);
  }
  return entries;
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
    const file = `${n}-${safeSnapshotLabel(s.label)}.js`;
    fs.writeFileSync(path.join(dir, file), s.code, 'utf8');
  }
  return dir;
}

/** Summarize probe counts before and after running a pipeline. */
function summarizeProbes(code) {
  return runProbes(parseCode(code)).map(({ probe, result }) => ({
    name: probe.name,
    found: result.found,
    count: result.count,
    ...(result.detail ? { detail: result.detail } : {}),
  }));
}

/** Format probe count deltas for human-readable output. */
function formatProbeDelta(before, after) {
  const afterMap = new Map(after.map((p) => [p.name, p]));
  const items = [];
  for (const b of before) {
    const a = afterMap.get(b.name);
    const ac = a ? a.count : 0;
    if (b.count > 0 || ac > 0) items.push(`${b.name} ${b.count} -> ${ac}`);
  }
  return items.length ? items.join(', ') : '(none detected)';
}

/** Extract planner options shared by `init` and `deobfuscate`. */
function readPlannerFlags(flags) {
  /** @type {Record<string, unknown>} */
  const opts = {};
  if (flags.flat) opts.structure = 'flat';
  if (flags.rename) opts.rename = true;
  if (flags['no-propagate']) opts.propagate = false;
  if (typeof flags['opcode-table'] === 'string') opts.opcodeTable = flags['opcode-table'];
  return opts;
}

/** Load call expressions from a JSON array file or newline-delimited text file. */
function loadCallsFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  if (filePath.endsWith('.json') || raw.startsWith('[')) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
      throw new Error(`Calls file ${filePath} must be a JSON array of expression strings`);
    }
    return parsed;
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('//'));
}

/** List built-in transforms and DispatcherShape strategies. */
function cmdList(argv) {
  const { flags } = parseArgs(argv);
  const registry = createRegistry();
  const transforms = TRANSFORM_CATALOG.map((meta) => {
    const tf = registry.has(meta.name) ? registry.get(meta.name) : null;
    return {
      ...meta,
      idempotent: Boolean(tf?.idempotent),
      hasDetect: Boolean(tf?.detect),
    };
  });

  if (flags.json) {
    console.log(JSON.stringify({ transforms, strategies: DISPATCHER_STRATEGIES }, null, 2));
    return;
  }

  console.log('\nBuilt-in Transforms:\n');
  for (const [catKey, catLabel] of Object.entries(CATEGORY_LABELS)) {
    const group = transforms.filter((t) => t.category === catKey);
    if (!group.length) continue;
    console.log(`  [${catLabel}]`);
    for (const t of group) {
      const tags = [t.idempotent ? 'idempotent' : 'stateful', t.hasDetect ? 'detect' : null]
        .filter(Boolean)
        .join(', ');
      console.log(`    ${t.name.padEnd(26)} ${t.summary} (${tags})`);
      for (const opt of t.options) {
        const def = opt.defaultValue ? ` [default: ${opt.defaultValue}]` : '';
        console.log(`      -- option ${opt.name}: ${opt.type}${def} — ${opt.description}`);
      }
    }
    console.log();
  }

  console.log('Built-in DispatcherShape Strategies (for recover-control-flow):\n');
  for (const s of DISPATCHER_STRATEGIES) {
    console.log(`  ${s.name.padEnd(16)} carrier: ${s.stateCarrier}`);
    console.log(`                   dispatch: ${s.dispatchStructure}`);
    console.log(`                   edges:    ${s.transitions}`);
    for (const note of s.notes) console.log(`                   note:     ${note}`);
    console.log();
  }
}

/** Deterministic recipe replay command. */
async function cmdRun(argv) {
  const { positionals, flags } = parseArgs(argv);
  const recipeDir = positionals[0];
  if (!recipeDir) throw new Error('run requires a recipe directory path');

  const ws = loadWorkspace(recipeDir);
  if (!ws.recipe) throw new Error(`No pipeline.json found in ${recipeDir}`);
  const registry = createRegistry();
  await preloadCustomTransforms(registry, recipeDir, ws.recipe);

  /** @type {string[]} */
  const logs = [];
  const logger = flags.verbose && !flags.json ? (msg) => console.error(msg) : (msg) => logs.push(msg);
  const context = createContext({ config: { dir: recipeDir, ...(ws.recipe.config ?? {}) }, logger });
  const pipe = new Pipeline({ registry, context });
  pipe.load(ws.code);
  pipe.run(ws.recipe);

  const snapDir = writeSnapshots(pipe, recipeDir);
  const probesBefore = summarizeProbes(ws.code);
  const probesAfter = summarizeProbes(pipe.code);

  /** @type {boolean | null} */
  let expectedMatch = null;
  if (ws.recipe.expected) {
    const expPath = path.resolve(recipeDir, ws.recipe.expected);
    if (fs.existsSync(expPath)) {
      const got = normalizeCode(parseCode(pipe.code));
      const want = normalizeCode(parseCode(fs.readFileSync(expPath, 'utf8')));
      expectedMatch = got === want;
    }
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          name: ws.recipe.name ?? path.basename(recipeDir),
          recipeDir: path.resolve(recipeDir),
          snapshotsDir: snapDir,
          bytesBefore: ws.code.length,
          bytesAfter: pipe.code.length,
          steps: pipe.list(),
          probesBefore,
          probesAfter,
          expectedMatch,
          logs,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`Replayed ${ws.recipe.steps.length} step(s) for ${ws.recipe.name ?? path.basename(recipeDir)}.`);
  for (const s of pipe.list()) {
    console.log(`  ${String(s.index).padStart(3, '0')} ${s.label}  (+${s.changed})`);
  }
  console.log(`Size:      ${ws.code.length} B -> ${pipe.code.length} B`);
  console.log(`Probes:    ${formatProbeDelta(probesBefore, probesAfter)}`);
  console.log(`Snapshots: ${snapDir}`);

  if (expectedMatch !== null) {
    console.log(expectedMatch ? 'OK: matches expected output' : 'DIFF: does not match expected output');
  }
}

/**
 * Profile command: report detected obfuscation patterns and built-in transform applicability.
 */
async function cmdProfile(argv) {
  const { positionals, flags } = parseArgs(argv);
  const target = positionals[0];
  if (!target) throw new Error('profile requires a file or recipe directory path');

  const isDir = fs.existsSync(target) && fs.statSync(target).isDirectory();
  const ws = isDir ? loadWorkspace(target) : null;
  const code = ws ? ws.code : fs.readFileSync(target, 'utf8');
  const label = ws ? ws.inputRel : target;

  const registry = createRegistry();
  const report = profileCode(code, registry, {
    name: path.basename(label, path.extname(label)),
    input: isDir ? label : `input/${path.basename(target)}`,
  });

  if (flags.json) {
    console.log(JSON.stringify({ target: label, ...report }, null, 2));
    return;
  }

  console.log(`\nTarget: ${label} (${(code.length / 1024).toFixed(1)} KB)\n`);
  console.log('Obfuscation probes:');
  for (const p of report.probes) {
    const mark = p.found ? '+' : '-';
    const cnt = p.found ? String(p.count).padStart(5) : '    -';
    const detail = p.detail ? `  ${p.detail}` : '';
    console.log(`  ${mark} ${p.name.padEnd(26)}${cnt}${detail}`);
    if (p.found) console.log(`      ${p.description}`);
  }

  if (report.strategies.length) {
    console.log('\nDetected control-flow strategies:');
    for (const s of report.strategies) {
      console.log(`  + ${s.strategy.padEnd(26)} ${s.dispatchers} dispatcher(s)`);
    }
  }

  console.log('\nTargeted transform detection:');
  for (const t of report.targetedTransforms) {
    if (t.error) {
      console.log(`  ! ${t.name.padEnd(26)} detect error: ${t.error}`);
    } else if (!t.applicable) {
      console.log(`  - ${t.name.padEnd(26)} not applicable`);
    } else {
      const opts = t.options && Object.keys(t.options).length ? JSON.stringify(t.options) : '(applicable)';
      console.log(`  + ${t.name.padEnd(26)} ${opts}`);
    }
  }

  console.log(`\nGeneral cleanup/normalization passes available (${report.generalTransforms.length}):`);
  console.log(`  ${report.generalTransforms.map((t) => t.name).join(', ')}`);

  if (!isDir) {
    const stem = path.basename(target).replace(/\.obf\.js$|\.js$/i, '') || 'sample';
    console.log('\nNext steps:');
    console.log(`  npx lensku-ast deobfuscate ${target} -o ${stem}.clean.js`);
    console.log(`  npx lensku-ast init ${target} -o ./${stem}-recipe`);
  }
  console.log();
}

/** Generate a starter recipe directory (`input/<file>` + `pipeline.json`) from a JS file. */
function cmdInit(argv) {
  const { positionals, flags } = parseArgs(argv, new Set(['o', 'out', 'opcode-table']));
  const filePath = positionals[0];
  if (!filePath) throw new Error('init requires an input JS file path');
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    throw new Error(`Input file not found: ${filePath}`);
  }

  const baseName = path.basename(filePath);
  const stem = baseName.replace(/\.obf\.js$|\.js$/i, '') || 'sample';
  const outDir = path.resolve(String(flags.out ?? flags.o ?? `${stem}-recipe`));
  const recipePath = path.join(outDir, 'pipeline.json');

  if (fs.existsSync(recipePath) && !flags.force) {
    throw new Error(`Recipe already exists at ${recipePath} (pass --force to overwrite)`);
  }

  const code = fs.readFileSync(filePath, 'utf8');
  const plannerOpts = readPlannerFlags(flags);
  const plan = planRecipe(code, {
    name: stem,
    input: `input/${baseName}`,
    ...plannerOpts,
  });

  const inputDir = path.join(outDir, 'input');
  fs.mkdirSync(inputDir, { recursive: true });
  const copiedInput = path.join(inputDir, baseName);
  fs.copyFileSync(filePath, copiedInput);
  fs.writeFileSync(recipePath, `${JSON.stringify(plan.recipe, null, 2)}\n`, 'utf8');

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          recipeDir: outDir,
          recipePath,
          inputPath: copiedInput,
          probes: plan.probes,
          strategies: plan.strategies,
          recipe: plan.recipe,
        },
        null,
        2,
      ),
    );
    return;
  }

  const hitProbes = plan.probes.filter((p) => p.found).map((p) => `${p.name}(${p.count})`);
  console.log(`Initialized recipe directory: ${outDir}`);
  console.log(`  Input:      ${copiedInput}`);
  console.log(`  Recipe:     ${recipePath} (${plan.recipe.steps.length} step(s))`);
  console.log(`  Probes:     ${hitProbes.join(', ') || '(none)'}`);
  if (plan.strategies.length) {
    console.log(
      `  Strategies: ${plan.strategies.map((s) => `${s.strategy}(${s.dispatchers})`).join(', ')}`,
    );
  }
  console.log(`\nRun it with:\n  npx lensku-ast run ${path.relative(process.cwd(), outDir) || outDir}`);
}

/** Zero-config single-file deobfuscation using the auto-planned recipe. */
function cmdDeobfuscate(argv) {
  const { positionals, flags } = parseArgs(argv, new Set(['o', 'out', 'save-recipe', 'opcode-table']));
  const filePath = positionals[0];
  if (!filePath) throw new Error('deobfuscate requires an input JS file path or "-" for stdin');
  const isStdin = filePath === '-';
  if (!isStdin && (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory())) {
    throw new Error(`Input file not found: ${filePath}`);
  }

  const code = isStdin ? fs.readFileSync(0, 'utf8') : fs.readFileSync(filePath, 'utf8');
  const baseName = isStdin ? 'stdin.js' : path.basename(filePath);
  const stem = baseName.replace(/\.obf\.js$|\.js$/i, '') || 'sample';
  const plannerOpts = readPlannerFlags(flags);
  const plan = planRecipe(code, {
    name: stem,
    input: `input/${baseName}`,
    ...plannerOpts,
  });

  /** @type {string[]} */
  const logs = [];
  const logger = flags.verbose && !flags.json ? (msg) => console.error(msg) : (msg) => logs.push(msg);
  const contextDir = isStdin ? process.cwd() : path.dirname(path.resolve(filePath));
  const context = createContext({ config: { dir: contextDir }, logger });
  const pipe = new Pipeline({ registry: createRegistry(), context });
  pipe.load(code);
  pipe.run(plan.recipe);

  const recovered = pipe.code;
  const probesAfter = summarizeProbes(recovered);

  const outFile = flags.out ?? flags.o;
  /** @type {string | null} */
  let writtenOut = null;
  if (typeof outFile === 'string') {
    writtenOut = path.resolve(outFile);
    fs.mkdirSync(path.dirname(writtenOut), { recursive: true });
    fs.writeFileSync(writtenOut, recovered, 'utf8');
  }

  /** @type {string | null} */
  let savedRecipeDir = null;
  if (typeof flags['save-recipe'] === 'string') {
    savedRecipeDir = path.resolve(flags['save-recipe']);
    const inputDir = path.join(savedRecipeDir, 'input');
    fs.mkdirSync(inputDir, { recursive: true });
    if (isStdin) {
      fs.writeFileSync(path.join(inputDir, baseName), code, 'utf8');
    } else {
      fs.copyFileSync(filePath, path.join(inputDir, baseName));
    }
    fs.writeFileSync(
      path.join(savedRecipeDir, 'pipeline.json'),
      `${JSON.stringify(plan.recipe, null, 2)}\n`,
      'utf8',
    );
    writeSnapshots(pipe, savedRecipeDir);
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          input: filePath,
          output: writtenOut,
          savedRecipeDir,
          bytesBefore: code.length,
          bytesAfter: recovered.length,
          steps: pipe.list(),
          probesBefore: plan.probes,
          probesAfter,
          strategies: plan.strategies,
          recipe: plan.recipe,
          ...(writtenOut ? {} : { code: recovered }),
          logs,
        },
        null,
        2,
      ),
    );
    return;
  }

  const summaryOut = writtenOut ? console.log : console.error;
  if (!writtenOut) {
    process.stdout.write(recovered.endsWith('\n') ? recovered : `${recovered}\n`);
  }

  if (!flags.quiet && !flags.q) {
    summaryOut(`Deobfuscated ${filePath} (${plan.recipe.steps.length} planned step(s)):`);
    for (const s of pipe.list()) {
      summaryOut(`  ${String(s.index).padStart(3, '0')} ${s.label}  (+${s.changed})`);
    }
    summaryOut(`Size:   ${code.length} B -> ${recovered.length} B`);
    summaryOut(`Probes: ${formatProbeDelta(plan.probes, probesAfter)}`);
    if (writtenOut) summaryOut(`Output: ${writtenOut}`);
    if (savedRecipeDir) summaryOut(`Recipe: ${savedRecipeDir} (pipeline.json + snapshots)`);
  }
}

/** Inspect unified diff across recipe snapshots or between two files. */
function cmdDiff(argv) {
  const { positionals, flags } = parseArgs(argv, new Set(['U', 'context']));
  const targetA = positionals[0];
  if (!targetA) throw new Error('diff requires a recipe directory or two file paths');

  const contextRaw = flags.context ?? flags.U;
  const context = contextRaw != null ? Number(contextRaw) : 3;
  if (!Number.isInteger(context) || context < 0) {
    throw new Error(`Invalid context line count: ${contextRaw}`);
  }

  const isDir = fs.existsSync(targetA) && fs.statSync(targetA).isDirectory();
  if (isDir) {
    const snaps = readRecipeSnapshots(targetA);
    const byIndex = new Map(snaps.map((s) => [s.index, s]));
    const spec = positionals[1];

    // `--stat` without an explicit step shows per-step deltas across the entire recipe.
    if (flags.stat && !spec) {
      const steps = [];
      for (let i = 1; i < snaps.length; i++) {
        const prev = snaps[i - 1];
        const curr = snaps[i];
        const d = unifiedDiff(
          fs.readFileSync(prev.fullPath, 'utf8'),
          fs.readFileSync(curr.fullPath, 'utf8'),
          { beforeLabel: prev.file, afterLabel: curr.file, context: 0 },
        );
        steps.push({
          from: prev.file,
          to: curr.file,
          index: curr.index,
          label: curr.label,
          hasDiff: d.hasDiff,
          additions: d.additions,
          deletions: d.deletions,
        });
      }
      if (flags.json) {
        console.log(JSON.stringify({ recipeDir: path.resolve(targetA), steps }, null, 2));
        return;
      }
      console.log(`Snapshot diff stats for ${targetA}:`);
      for (const s of steps) {
        console.log(`  ${String(s.index).padStart(3, '0')} ${s.label.padEnd(26)} +${s.additions} / -${s.deletions}`);
      }
      return;
    }

    let fromSnap = snaps[0];
    let toSnap = snaps[snaps.length - 1];
    if (spec) {
      const rangeMatch = /^(\d+)\.\.(\d+)$/.exec(spec);
      if (rangeMatch) {
        fromSnap = byIndex.get(Number(rangeMatch[1]));
        toSnap = byIndex.get(Number(rangeMatch[2]));
        if (!fromSnap || !toSnap) {
          throw new Error(`Snapshot range ${spec} out of bounds (available: 0..${snaps[snaps.length - 1].index})`);
        }
      } else if (/^\d+$/.test(spec)) {
        const idx = Number(spec);
        if (idx < 1) throw new Error('Step index must be >= 1 (or use range like 0..3)');
        fromSnap = byIndex.get(idx - 1);
        toSnap = byIndex.get(idx);
        if (!fromSnap || !toSnap) {
          throw new Error(`Snapshot step ${spec} not found (available: 1..${snaps[snaps.length - 1].index})`);
        }
      } else {
        throw new Error(`Invalid snapshot selector: ${spec} (expected step number like "2" or range "0..4")`);
      }
    }

    const beforeText = fs.readFileSync(fromSnap.fullPath, 'utf8');
    const afterText = fs.readFileSync(toSnap.fullPath, 'utf8');
    const d = unifiedDiff(beforeText, afterText, {
      beforeLabel: fromSnap.file,
      afterLabel: toSnap.file,
      context,
    });

    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            recipeDir: path.resolve(targetA),
            before: fromSnap.file,
            after: toSnap.file,
            ...d,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (flags.stat) {
      console.log(`${fromSnap.file} -> ${toSnap.file}: +${d.additions} / -${d.deletions} (${d.hunks} hunk(s))`);
      return;
    }
    if (!d.hasDiff) {
      console.log(`No differences between ${fromSnap.file} and ${toSnap.file}.`);
      return;
    }
    process.stdout.write(d.text);
    return;
  }

  // Two-file diff mode
  const targetB = positionals[1];
  if (!targetB) throw new Error('diff requires a second file path when first argument is a file');
  const beforeText = fs.readFileSync(targetA, 'utf8');
  const afterText = fs.readFileSync(targetB, 'utf8');
  const d = unifiedDiff(beforeText, afterText, {
    beforeLabel: targetA,
    afterLabel: targetB,
    context,
  });

  if (flags.json) {
    console.log(JSON.stringify({ before: targetA, after: targetB, ...d }, null, 2));
    return;
  }
  if (flags.stat) {
    console.log(`${targetA} -> ${targetB}: +${d.additions} / -${d.deletions} (${d.hunks} hunk(s))`);
    return;
  }
  if (!d.hasDiff) {
    console.log(`No differences between ${targetA} and ${targetB}.`);
    return;
  }
  process.stdout.write(d.text);
}

/** Verify differential executable equivalence in isolated node:vm contexts. */
function cmdVerify(argv) {
  const { positionals, flags } = parseArgs(
    argv,
    new Set(['env', 'calls-file', 'timeout']),
    new Set(['c', 'call', 'g', 'global']),
  );
  const first = positionals[0];
  if (!first) throw new Error('verify requires <original.js> <recovered.js> or <recipe-dir>');

  let origLabel;
  let recLabel;
  let origCode;
  let recCode;

  const isDir = fs.existsSync(first) && fs.statSync(first).isDirectory();
  if (isDir) {
    const snaps = readRecipeSnapshots(first);
    const rawSnap = snaps[0];
    const lastSnap = snaps[snaps.length - 1];
    origLabel = path.join(first, 'snapshots', rawSnap.file);
    recLabel = path.join(first, 'snapshots', lastSnap.file);
    origCode = fs.readFileSync(rawSnap.fullPath, 'utf8');
    recCode = fs.readFileSync(lastSnap.fullPath, 'utf8');
  } else {
    const second = positionals[1];
    if (!second) throw new Error('verify requires <recovered.js> as the second argument');
    origLabel = first;
    recLabel = second;
    origCode = fs.readFileSync(first, 'utf8');
    recCode = fs.readFileSync(second, 'utf8');
  }

  const calls = collectMulti(flags, 'c', 'call');
  if (typeof flags['calls-file'] === 'string') {
    calls.push(...loadCallsFile(flags['calls-file']));
  }
  const captureGlobals = collectMulti(flags, 'g', 'global');

  let envCode = '';
  let envPath = null;
  if (typeof flags.env === 'string') {
    envPath = flags.env;
    envCode = fs.readFileSync(envPath, 'utf8');
  }

  let timeout;
  if (flags.timeout != null) {
    timeout = Number(flags.timeout);
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new Error(`Invalid timeout value: ${flags.timeout}`);
    }
  }

  const result = verifyEquivalence(origCode, recCode, {
    calls,
    captureGlobals,
    envCode,
    timeout,
    freshContextPerCall: Boolean(flags.fresh),
  });

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          original: origLabel,
          recovered: recLabel,
          env: envPath,
          ...result,
        },
        null,
        2,
      ),
    );
    if (!result.ok) process.exitCode = 1;
    return;
  }

  const formatOutcome = (o) => (o.ok ? o.value : `THREW ${o.error.name}: ${o.error.message}`);

  console.log(`Verify: ${origLabel}  <=>  ${recLabel}`);
  if (envPath) console.log(`Env:    ${envPath}`);
  console.log(
    `Load:   ${result.load.ok ? 'MATCH' : 'MISMATCH'}` +
      (!result.load.original.ok ? ` (${formatOutcome(result.load.original)})` : ''),
  );

  if (!result.load.ok) {
    console.log(`  original:  ${formatOutcome(result.load.original)}`);
    console.log(`  recovered: ${formatOutcome(result.load.recovered)}`);
  } else if (!result.load.original.ok && (calls.length > 0 || captureGlobals.length > 0)) {
    console.log('  Note: script threw during load; call/global checks were skipped (pass --env if browser globals are needed).');
  }

  for (const c of result.cases) {
    console.log(`  [${c.match ? 'PASS' : 'FAIL'}] call ${c.expr}`);
    if (!c.match) {
      console.log(`         original:  ${formatOutcome(c.original)}`);
      console.log(`         recovered: ${formatOutcome(c.recovered)}`);
    }
  }

  for (const g of result.globals) {
    console.log(`  [${g.match ? 'PASS' : 'FAIL'}] global ${g.name}`);
    if (!g.match) {
      console.log(`         original:  ${formatOutcome(g.original)}`);
      console.log(`         recovered: ${formatOutcome(g.recovered)}`);
    }
  }

  console.log(
    result.ok
      ? `OK: equivalent (${result.summary.passed}/${result.summary.total} checks passed)`
      : `FAIL: equivalence check failed (${result.summary.passed}/${result.summary.total} checks passed)`,
  );

  if (!result.ok) process.exitCode = 1;
}

function printUsage() {
  console.log(
    'Lensku AST — Generic JavaScript AST deobfuscation and control-flow recovery CLI\n\n' +
      'Usage:\n' +
      '  lensku-ast list [--json]                         List built-in transforms and strategies\n' +
      '  lensku-ast profile <file|recipe-dir> [--json]    Inspect obfuscation patterns and applicability\n' +
      '  lensku-ast deobfuscate <file|-> [options]        Zero-config auto-planned deobfuscation (supports stdin "-")\n' +
      '    Aliases: deobf, auto\n' +
      '    Options: -o, --out <file>                      Write recovered JS to file (default: stdout)\n' +
      '             --save-recipe <dir>                   Save planned pipeline.json + snapshots\n' +
      '             --flat                                Emit flat switch instead of Relooper\n' +
      '             --rename                              Split reused variable live ranges\n' +
      '             --no-propagate                        Disable CFG constant propagation\n' +
      '             --opcode-table <path>                 External JSON table for opcode-array\n' +
      '             -v, --verbose / -q, --quiet / --json\n' +
      '  lensku-ast init <file> [-o <recipe-dir>]         Generate a starter recipe directory\n' +
      '    Options: -o, --out <dir>, --force, --flat, --rename, --no-propagate, --opcode-table <path>, --json\n' +
      '  lensku-ast run <recipe-dir> [--json] [--verbose] Replay pipeline.json and write snapshots\n' +
      '  lensku-ast diff <recipe-dir> [step|a..b]         Show unified diff across snapshots\n' +
      '  lensku-ast diff <fileA> <fileB>                  Show unified diff between two files\n' +
      '    Options: -U, --context <n>, --stat, --json\n' +
      '  lensku-ast verify <orig> <rec> | <recipe-dir>    Verify executable equivalence in node:vm\n' +
      '    Options: -c, --call <expr> (repeatable)        Expression to invoke and compare\n' +
      '             --calls-file <file>                   JSON array or newline list of expressions\n' +
      '             -g, --global <name> (repeatable)      Global variable to snapshot and compare\n' +
      '             --env <file>                          Optional JS environment shim run before script\n' +
      '             --fresh                               Fresh vm context for every --call\n' +
      '             --timeout <ms> / --json\n' +
      '  lensku-ast --help                                Show this help message',
  );
}

// ---- entry ----
const [, , cmd, ...rest] = process.argv;
async function main() {
  if (!cmd || cmd === 'help' || cmd === '-h' || cmd === '--help') {
    printUsage();
    return;
  }
  if (cmd === 'list') {
    cmdList(rest);
    return;
  }
  if (cmd === 'profile') {
    await cmdProfile(rest);
    return;
  }
  if (cmd === 'init') {
    cmdInit(rest);
    return;
  }
  if (cmd === 'deobfuscate' || cmd === 'deobf' || cmd === 'auto') {
    cmdDeobfuscate(rest);
    return;
  }
  if (cmd === 'run') {
    await cmdRun(rest);
    return;
  }
  if (cmd === 'diff') {
    cmdDiff(rest);
    return;
  }
  if (cmd === 'verify') {
    cmdVerify(rest);
    return;
  }
  throw new Error(`Unknown command: ${cmd} (run "lensku-ast --help" for usage)`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
