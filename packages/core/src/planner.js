// Static profiling and automatic declarative recipe planning.
// Gives first-time users and AI agents a zero-config starting point that stays
// 100% compatible with the deterministic pipeline.json workflow.

import _traverse from '@babel/traverse';
import { parseCode } from './utils/ast.js';
import { createContext } from './context.js';
import { runProbes } from '../probes/index.js';
import { packedSwitchShape } from './utils/control-flow.js';
import { opcodeArrayShape } from './utils/opcode-array.js';
import { simpleSwitchShape } from './utils/simple-switch.js';
import { TRANSFORM_META_MAP } from './metadata.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

const SHAPES = {
  'packed-switch': packedSwitchShape,
  'opcode-array': opcodeArrayShape,
  'simple-switch': simpleSwitchShape,
};

const BASE_NORMALIZE_STEPS = [
  { use: 'constant-fold' },
  { use: 'normalize-logical' },
  { use: 'restore-ternary' },
  { use: 'restore-return' },
  { use: 'restore-sequence' },
  { use: 'normalize-block' },
];

/**
 * Detect all matching control-flow dispatcher strategies across the AST.
 * Unlike recover-control-flow.detect() which stops at the first matching family,
 * this scans every built-in DispatcherShape.
 *
 * @param {import('@babel/types').File} ast
 * @param {Record<string, unknown>} [matchOpts]
 * @returns {Array<{ strategy: string, dispatchers: number }>}
 */
export function detectControlFlowStrategies(ast, matchOpts) {
  /** @type {Array<{ strategy: string, dispatchers: number }>} */
  const found = [];
  for (const [strategy, shape] of Object.entries(SHAPES)) {
    let count = 0;
    const visitor = {};
    for (const type of shape.nodeTypes) {
      visitor[type] = (path) => {
        const desc = shape.match(path.node, path.scope, matchOpts);
        if (!desc) return;
        if (desc.entryStates || shape.recoverEntries?.(desc, path)) count++;
      };
    }
    traverse(ast, visitor);
    if (count > 0) found.push({ strategy, dispatchers: count });
  }
  return found;
}

/**
 * Build a recommended declarative Recipe from static probes and dispatcher detection.
 *
 * @param {string | import('@babel/types').File} sourceOrAst
 * @param {object} [opts]
 * @param {string} [opts.name]
 * @param {string} [opts.input]
 * @param {'reloop' | 'flat'} [opts.structure]
 * @param {boolean} [opts.propagate]
 * @param {boolean} [opts.rename]
 * @param {string | number[][]} [opts.opcodeTable]
 * @returns {{
 *   recipe: import('../../../types').Recipe,
 *   probes: Array<{ name: string, description: string, found: boolean, count: number, detail?: string }>,
 *   strategies: Array<{ strategy: string, dispatchers: number }>
 * }}
 */
export function planRecipe(sourceOrAst, opts = {}) {
  const ast = typeof sourceOrAst === 'string' ? parseCode(sourceOrAst) : sourceOrAst;
  const probeItems = runProbes(ast).map(({ probe, result }) => ({
    name: probe.name,
    description: probe.description,
    found: result.found,
    count: result.count,
    ...(result.detail ? { detail: result.detail } : {}),
  }));
  const hitSet = new Set(probeItems.filter((p) => p.found).map((p) => p.name));

  const matchOpts = Array.isArray(opts.opcodeTable) ? { opcodeTable: opts.opcodeTable } : undefined;
  const strategies = detectControlFlowStrategies(ast, matchOpts);

  const structure = opts.structure ?? 'reloop';
  const propagateDefault = opts.propagate ?? true;
  const renameDefault = opts.rename ?? false;

  /** @type {import('../../../types').RecipeStep[]} */
  const steps = [];

  // Phase 1: String-array cluster decoding (must happen before normalization alters formatting/structure).
  if (hitSet.has('string-array-cluster')) {
    steps.push(
      { use: 'normalize-string-literal' },
      { use: 'resolve-decoder-aliases' },
      { use: 'decode-string-array' },
      { use: 'drop-decoder-cluster' },
    );
  } else {
    // Cheap, idempotent literal readability pass.
    steps.push({ use: 'normalize-string-literal' });
  }

  // Phase 2: Object-dictionary junk collection (if detected).
  const hasJunkDict = hitSet.has('junk-dict');
  if (hasJunkDict) {
    steps.push({ use: 'collect-junk-dict' });
  }

  // Phase 3: Control-flow recovery per detected DispatcherShape.
  // Note: packed-switch and simple-switch run BEFORE normalize-block so for-init is preserved;
  // opcode-array benefits from pre-normalizing ternary/sequence jumps inside leaves.
  for (const s of strategies) {
    if (s.strategy === 'opcode-array') {
      steps.push({
        label: 'pre-normalize',
        repeat: 'fixpoint',
        group: [
          { use: 'restore-ternary' },
          { use: 'restore-sequence' },
          { use: 'normalize-block' },
        ],
      });
      /** @type {Record<string, unknown>} */
      const cfOpts = { strategy: 'opcode-array', structure };
      if (opts.opcodeTable) cfOpts.opcodeTable = opts.opcodeTable;
      if (opts.propagate === true) cfOpts.propagate = true;
      if (renameDefault) cfOpts.rename = true;
      steps.push({ use: 'recover-control-flow', options: cfOpts });
    } else if (s.strategy === 'packed-switch') {
      /** @type {Record<string, unknown>} */
      const cfOpts = { strategy: 'packed-switch', structure };
      if (propagateDefault) cfOpts.propagate = true;
      if (renameDefault) cfOpts.rename = true;
      steps.push({ use: 'recover-control-flow', options: cfOpts });
    } else {
      /** @type {Record<string, unknown>} */
      const cfOpts = { strategy: s.strategy, structure };
      if (opts.propagate === true) cfOpts.propagate = true;
      if (renameDefault) cfOpts.rename = true;
      steps.push({ use: 'recover-control-flow', options: cfOpts });
    }
  }

  // Phase 4: Main syntax normalization (plus junk-dict inlining if present).
  steps.push({
    label: 'normalize',
    repeat: 'fixpoint',
    group: [
      ...(hasJunkDict ? [{ use: 'inline-junk-dict' }] : []),
      ...BASE_NORMALIZE_STEPS,
    ],
  });

  // Phase 5: Charcode decode loop + straight-line string concat & dead-store cleanup.
  if (hitSet.has('charcode-decoder-fn')) {
    steps.push({ use: 'decode-charcode-loop' });
  }
  steps.push({ use: 'fold-string-concat' }, { use: 'drop-dead-store' });

  // Phase 6: Structured control-flow polish (folds labeled break blocks & simplifies empty branches).
  if (strategies.length > 0) {
    steps.push({
      label: 'control-flow-cleanup',
      repeat: 'fixpoint',
      group: [
        { use: 'simplify-control-flow' },
        { use: 'recover-if-else' },
      ],
    });
  } else {
    steps.push({ use: 'simplify-control-flow' });
  }

  /** @type {import('../../../types').Recipe} */
  const recipe = {
    name: opts.name ?? 'auto-planned',
    input: opts.input ?? 'input/source.js',
    steps,
  };

  return { recipe, probes: probeItems, strategies };
}

/**
 * Run full static reconnaissance on a JavaScript source string:
 * probes, transform applicability (split into targeted detections vs. general passes),
 * detected control-flow strategies, and a recommended declarative recipe.
 *
 * @param {string} code
 * @param {import('./registry.js').Registry} registry
 * @param {object} [opts]
 * @param {string} [opts.name]
 * @param {string} [opts.input]
 */
export function profileCode(code, registry, opts = {}) {
  const ast = parseCode(code);
  const { recipe, probes, strategies } = planRecipe(ast, opts);
  const ctx = createContext({ logger: () => {} });

  /** @type {Array<{ name: string, category: string, applicable: boolean, options: Record<string, unknown> | null, error?: string }>} */
  const targetedTransforms = [];
  /** @type {Array<{ name: string, category: string, summary: string }>} */
  const generalTransforms = [];

  for (const tf of registry.list()) {
    const meta = TRANSFORM_META_MAP.get(tf.name);
    const category = meta?.category ?? 'general';
    if (tf.detect) {
      try {
        const res = tf.detect(parseCode(code), ctx);
        targetedTransforms.push({
          name: tf.name,
          category,
          applicable: res !== null,
          options: res,
        });
      } catch (err) {
        targetedTransforms.push({
          name: tf.name,
          category,
          applicable: false,
          options: null,
          error: /** @type {Error} */ (err).message,
        });
      }
    } else {
      generalTransforms.push({
        name: tf.name,
        category,
        summary: meta?.summary ?? tf.description,
      });
    }
  }

  return {
    bytes: code.length,
    probes,
    strategies,
    targetedTransforms,
    generalTransforms,
    recommendedRecipe: recipe,
  };
}
