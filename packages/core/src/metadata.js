// Structured metadata for built-in transforms and DispatcherShape strategies.
// Used by CLI (`lensku-ast list`, `profile`) and programmatic introspection.

/**
 * @typedef {object} TransformOptionMeta
 * @property {string} name
 * @property {string} type
 * @property {string} [defaultValue]
 * @property {string} description
 *
 * @typedef {object} TransformMeta
 * @property {string} name
 * @property {'string-array' | 'normalize' | 'junk-dict' | 'control-flow' | 'dataflow'} category
 * @property {'targeted' | 'general'} role
 * @property {string} summary
 * @property {TransformOptionMeta[]} options
 *
 * @typedef {object} DispatcherStrategyMeta
 * @property {string} name
 * @property {string} stateCarrier
 * @property {string} dispatchStructure
 * @property {string} transitions
 * @property {string[]} notes
 */

/** @type {Record<string, string>} */
export const CATEGORY_LABELS = {
  'string-array': 'String Array Decoding',
  normalize: 'Syntax Normalization',
  'junk-dict': 'Object-Dictionary Helpers',
  'control-flow': 'Control-Flow Recovery',
  dataflow: 'Charcode & Dataflow',
};

/** @type {TransformMeta[]} */
export const TRANSFORM_CATALOG = [
  // String Array Decoding
  {
    name: 'normalize-string-literal',
    category: 'string-array',
    role: 'general',
    summary: 'Decode \\x/\\u string escapes and 0x/0o/0b numeric literals into readable form',
    options: [],
  },
  {
    name: 'resolve-decoder-aliases',
    category: 'string-array',
    role: 'targeted',
    summary: 'Propagate string decoder aliases (var a = decoder) into ctx.decoderNames',
    options: [
      { name: 'seed', type: 'string', description: 'Override initial decoder function name' },
    ],
  },
  {
    name: 'decode-string-array',
    category: 'string-array',
    role: 'targeted',
    summary: 'Evaluate string-array decoder clusters (fn-wrapped or bare-var) in node:vm and inline calls',
    options: [
      { name: 'decoder', type: 'string', description: 'Override detected decoder function name' },
    ],
  },
  {
    name: 'drop-decoder-cluster',
    category: 'string-array',
    role: 'targeted',
    summary: 'Remove dead string-array + decoder + rotation IIFE + unused aliases once no external refs remain',
    options: [],
  },

  // Syntax Normalization
  {
    name: 'constant-fold',
    category: 'normalize',
    role: 'general',
    summary: 'Evaluate pure literal expressions into single literals (including !![] / +[] idioms)',
    options: [],
  },
  {
    name: 'normalize-logical',
    category: 'normalize',
    role: 'general',
    summary: 'Expand statement-level short-circuit expressions (a && b / a || b) into if statements',
    options: [],
  },
  {
    name: 'restore-ternary',
    category: 'normalize',
    role: 'general',
    summary: 'Expand statement-level ternaries (and assignment RHS ternaries) into if/else statements',
    options: [],
  },
  {
    name: 'restore-sequence',
    category: 'normalize',
    role: 'general',
    summary: 'Split comma-separated expression statements and multi-declarator var statements',
    options: [
      {
        name: 'splitDeclarations',
        type: 'boolean',
        defaultValue: 'true',
        description: 'Set false to only split sequence expression statements',
      },
    ],
  },
  {
    name: 'normalize-block',
    category: 'normalize',
    role: 'general',
    summary: 'Wrap single-statement if/for/for-in/while bodies in blocks and hoist extra for-init vars',
    options: [],
  },
  {
    name: 'restore-return',
    category: 'normalize',
    role: 'general',
    summary: 'Unfold sequence, ternary, and binary-ternary return statements into explicit control flow',
    options: [],
  },

  // Object-Dictionary Helpers
  {
    name: 'collect-junk-dict',
    category: 'junk-dict',
    role: 'general',
    summary: 'Collect read-only object-dictionary junk helpers into ctx.junkDicts for inspection',
    options: [],
  },
  {
    name: 'inline-junk-dict',
    category: 'junk-dict',
    role: 'general',
    summary: 'Inline safe object-dictionary literals and wrapper functions, removing dead dict declarations',
    options: [],
  },

  // Control-Flow Recovery
  {
    name: 'recover-control-flow',
    category: 'control-flow',
    role: 'targeted',
    summary: 'Recover flattened state machines into a flat switch or structured if/while via Relooper',
    options: [
      {
        name: 'strategy',
        type: "'packed-switch' | 'opcode-array' | 'simple-switch'",
        defaultValue: "'packed-switch'",
        description: 'DispatcherShape family used to match and decode transitions',
      },
      {
        name: 'structure',
        type: "'flat' | 'reloop'",
        defaultValue: "'flat'",
        description: 'Emit single-level flat switch or structured if/while (auto-bails to flat if needed)',
      },
      {
        name: 'propagate',
        type: 'boolean',
        defaultValue: 'false',
        description: 'Run full-path CFG constant propagation to pin fragmented dynamic property keys',
      },
      {
        name: 'rename',
        type: 'boolean',
        defaultValue: 'false',
        description: 'Split reused short variable names by reaching-definition live-range webs',
      },
      {
        name: 'opcodeTable',
        type: 'string | number[][]',
        description: 'External JSON file path or inline 2D bytecode table for opcode-array strategy',
      },
    ],
  },
  {
    name: 'simplify-control-flow',
    category: 'control-flow',
    role: 'general',
    summary: 'Clean up structured control flow: DCE, empty-arm if simplification, while-cond hoisting, label cleanup',
    options: [],
  },
  {
    name: 'recover-if-else',
    category: 'control-flow',
    role: 'general',
    summary: 'Fold single-break labeled block scaffolding back into nested if/else statements',
    options: [],
  },

  // Charcode & Dataflow
  {
    name: 'decode-charcode-loop',
    category: 'dataflow',
    role: 'general',
    summary: 'Evaluate conservative charCodeAt/fromCharCode decode loops in node:vm and replace with string literals',
    options: [],
  },
  {
    name: 'fold-string-concat',
    category: 'dataflow',
    role: 'general',
    summary: 'Fold fragmented += string assembly (including split("").reverse().join("") idioms)',
    options: [],
  },
  {
    name: 'drop-dead-store',
    category: 'dataflow',
    role: 'general',
    summary: 'Remove pure literal assignments that are overwritten before any observable read',
    options: [],
  },
];

/** @type {Map<string, TransformMeta>} */
export const TRANSFORM_META_MAP = new Map(TRANSFORM_CATALOG.map((m) => [m.name, m]));

/** @type {DispatcherStrategyMeta[]} */
export const DISPATCHER_STRATEGIES = [
  {
    name: 'packed-switch',
    stateCarrier: 'Bit-sliced packed integer',
    dispatchStructure: 'Nested switch with optional .apply(this, arguments) wrappers and ternary chains',
    transitions: 'Absolute state assignments and void 0 loop exit (with multi-entry call-site recovery)',
    notes: ['Supports propagate: true for fragmented property keys and rename: true for live-range splitting'],
  },
  {
    name: 'opcode-array',
    stateCarrier: 'Bytecode index pc',
    dispatchStructure: 'Binary-search / interval / equality if-tree on op = arr[pc++]',
    transitions: 'Relative (pc += k), absolute (pc = N), out-of-range halt, and trampoline entries',
    notes: ['Supports inline literal tables, parameter-passed 2D tables, and external JSON via options.opcodeTable'],
  },
  {
    name: 'simple-switch',
    stateCarrier: 'String or numeric label',
    dispatchStructure: 'Direct switch(state) inside for (; state !== end;) or while (state !== end)',
    transitions: 'Literal state assignments or return statements',
    notes: ['String states are automatically mapped to internal integer IDs for generic CFG + Relooper passes'],
  },
];
