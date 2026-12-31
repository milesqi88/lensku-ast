// Lensku AST public TypeScript definitions.
// Used for external consumer IntelliSense and `tsc --noEmit -p jsconfig.json`.

import type { File, Node, Statement } from '@babel/types';

/** Shared pipeline context passed across transforms. */
export interface Context {
  /** Discovered string decoder function names and their aliases. */
  decoderNames: string[];
  /** Extracted string table values (for diagnostics and inspection). */
  stringArray: string[];
  /** Collected object-dictionary junk helpers: dictName -> { key -> AST node }. */
  junkDicts: Record<string, Record<string, Node>>;
  /** Recipe-level configuration (e.g., base directory, custom options). */
  config: Record<string, unknown>;
  /** Ephemeral per-run scratch storage shared between passes. */
  scratch: Record<string, unknown>;
  /** Structured logger callback. */
  log(msg: string): void;
}

/** Return value of a single transform execution. */
export interface TransformResult {
  /** Number of AST nodes/structures modified; 0 indicates a fixpoint. */
  changed: number;
  /** Optional human-readable summary for CLI output. */
  note?: string;
}

/** A generic, single-responsibility AST transform with detect and run phases. */
export interface Transform {
  /** Unique kebab-case transform identifier. Custom transforms may use `ns:name`. */
  name: string;
  /** Short description of the obfuscation pattern handled by this transform. */
  description: string;
  /** Whether repeated execution is safe (true for normalization passes). */
  idempotent?: boolean;
  /**
   * Detect applicability and infer default options.
   * Return null if not applicable; explicit recipe options override inferred values.
   */
  detect?(ast: File, ctx: Context): Record<string, unknown> | null;
  /** Execute the AST transform. May read/write ctx to share discoveries. */
  run(ast: File, ctx: Context, options: Record<string, unknown>): TransformResult;
}

/** Single-transform step in pipeline.json. */
export interface RecipeUseStep {
  /** Transform name; custom workspace transforms may use `ns:name`. */
  use: string;
  /** Explicit options overriding detect() output. */
  options?: Record<string, unknown>;
  /** "fixpoint" repeats until changed === 0; a number runs a fixed round count. */
  repeat?: 'fixpoint' | number;
  /** Skip this step when true. */
  disabled?: boolean;
}

/**
 * Group step in pipeline.json: executes a list of transforms on a shared AST,
 * optionally repeating the entire group until reaching a fixpoint.
 */
export interface RecipeGroupStep {
  /** Ordered transforms in the group. */
  group: RecipeUseStep[];
  /** "fixpoint" repeats rounds until a full round makes 0 changes. */
  repeat?: 'fixpoint' | number;
  /** Optional snapshot label for this group. */
  label?: string;
  /** Skip this group when true. */
  disabled?: boolean;
}

export type RecipeStep = RecipeUseStep | RecipeGroupStep;

/** Declarative transform recipe (pipeline.json). */
export interface Recipe {
  name: string;
  input: string;
  expected?: string;
  config?: Record<string, unknown>;
  steps: RecipeStep[];
}

export interface Snapshot {
  index: number;
  label: string;
  code: string;
  changed: number;
  rounds?: number;
}

export interface ProbeResult {
  found: boolean;
  count: number;
  detail?: string;
}

export interface Probe {
  name: string;
  description: string;
  probe(ast: File): ProbeResult;
}

export interface TransformOptionMeta {
  name: string;
  type: string;
  defaultValue?: string;
  description: string;
}

export interface TransformMeta {
  name: string;
  category: 'string-array' | 'normalize' | 'junk-dict' | 'control-flow' | 'dataflow';
  role: 'targeted' | 'general';
  summary: string;
  options: TransformOptionMeta[];
}

export interface DispatcherStrategyMeta {
  name: string;
  stateCarrier: string;
  dispatchStructure: string;
  transitions: string;
  notes: string[];
}

export interface PlanOptions {
  name?: string;
  input?: string;
  structure?: 'reloop' | 'flat';
  propagate?: boolean;
  rename?: boolean;
  opcodeTable?: string | number[][];
}

export interface PlanResult {
  recipe: Recipe;
  probes: Array<{
    name: string;
    description: string;
    found: boolean;
    count: number;
    detail?: string;
  }>;
  strategies: Array<{ strategy: string; dispatchers: number }>;
}

export interface ProfileReport {
  bytes: number;
  probes: PlanResult['probes'];
  strategies: PlanResult['strategies'];
  targetedTransforms: Array<{
    name: string;
    category: string;
    applicable: boolean;
    options: Record<string, unknown> | null;
    error?: string;
  }>;
  generalTransforms: Array<{
    name: string;
    category: string;
    summary: string;
  }>;
  recommendedRecipe: Recipe;
}

export declare class Registry {
  register(transform: Transform): this;
  registerAll(transforms: Transform[]): this;
  get(name: string): Transform;
  has(name: string): boolean;
  list(): Transform[];
}

export declare function validateTransform(t: Transform): void;

export declare class Pipeline {
  registry: Registry;
  context: Context;
  resolve: (name: string) => Transform;
  snapshots: Snapshot[];
  history: RecipeStep[];
  constructor(opts: {
    registry: Registry;
    context?: Context;
    resolve?: (name: string) => Transform;
  });
  load(code: string): this;
  readonly code: string;
  apply(name: string, opts?: { options?: Record<string, unknown>; repeat?: 'fixpoint' | number }): Snapshot;
  applyGroup(
    steps: RecipeUseStep[],
    opts?: { repeat?: 'fixpoint' | number; label?: string },
  ): Snapshot;
  detect(name: string): Record<string, unknown> | null;
  undo(): Snapshot;
  list(): Array<{ index: number; label: string; changed: number }>;
  diffPair(): { before: string; after: string };
  toRecipe(meta?: {
    name?: string;
    input?: string;
    expected?: string;
    config?: Record<string, unknown>;
  }): Recipe;
  run(recipe: Recipe): this;
}

export declare function createContext(opts?: {
  config?: Record<string, unknown>;
  logger?: (msg: string) => void;
}): Context;

export declare function createRegistry(): Registry;
export declare const builtinTransforms: Transform[];

export declare function parseCode(code: string): File;
export declare function generateCode(ast: Node, opts?: Record<string, unknown>): string;
export declare function normalizeCode(ast: Node): string;

export declare const probes: Probe[];
export declare function runProbes(ast: File): Array<{ probe: Probe; result: ProbeResult }>;

export declare function detectControlFlowStrategies(
  ast: File,
  matchOpts?: Record<string, unknown>,
): Array<{ strategy: string; dispatchers: number }>;
export declare function planRecipe(sourceOrAst: string | File, opts?: PlanOptions): PlanResult;
export declare function profileCode(
  code: string,
  registry: Registry,
  opts?: { name?: string; input?: string },
): ProfileReport;

export interface VerifyOutcome {
  ok: boolean;
  value?: string;
  error?: { name: string; message: string };
}

export interface VerifyOptions {
  calls?: string[];
  captureGlobals?: string[];
  envCode?: string;
  timeout?: number;
  freshContextPerCall?: boolean;
}

export interface VerifyResult {
  ok: boolean;
  timeout: number;
  load: {
    ok: boolean;
    original: VerifyOutcome;
    recovered: VerifyOutcome;
  };
  cases: Array<{
    expr: string;
    match: boolean;
    original: VerifyOutcome;
    recovered: VerifyOutcome;
  }>;
  globals: Array<{
    name: string;
    match: boolean;
    original: VerifyOutcome;
    recovered: VerifyOutcome;
  }>;
  summary: {
    passed: number;
    failed: number;
    total: number;
  };
}

export interface DiffOptions {
  beforeLabel?: string;
  afterLabel?: string;
  context?: number;
}

export interface DiffResult {
  hasDiff: boolean;
  additions: number;
  deletions: number;
  hunks: number;
  text: string;
}

export declare function canonicalizeValue(value: unknown): string;
export declare function verifyEquivalence(
  originalCode: string,
  recoveredCode: string,
  opts?: VerifyOptions,
): VerifyResult;
export declare function unifiedDiff(
  beforeText: string,
  afterText: string,
  opts?: DiffOptions,
): DiffResult;

export declare const CATEGORY_LABELS: Record<string, string>;
export declare const TRANSFORM_CATALOG: TransformMeta[];
export declare const TRANSFORM_META_MAP: Map<string, TransformMeta>;
export declare const DISPATCHER_STRATEGIES: DispatcherStrategyMeta[];

export type AbstractValue =
  | { t: 'k'; v: unknown }
  | { t: 'nestr' }
  | { t: 'sym'; d: string }
  | { t: 'unk' };

export declare function K(v: unknown): { t: 'k'; v: unknown };
export declare const UNK: { t: 'unk' };
export declare const NESTR: { t: 'nestr' };
export declare function describeValue(x: AbstractValue): string;

export declare function interpret(
  start: unknown,
  opts: {
    blockOf: (state: unknown) => { stmts: Statement[]; succ?: unknown[] } | null;
    stateVar: string;
    assume?: Map<unknown, unknown>;
    maxSteps?: number;
  },
): {
  steps: Array<{
    state: unknown;
    stmts: Statement[];
    succ: unknown[];
    notes: Array<{ name: string; value: AbstractValue }>;
    next: unknown;
    branch: 'resolved' | 'assumed' | 'unknown' | null;
  }>;
  env: Map<string, AbstractValue>;
  reads: Map<string, unknown>;
  stop: 'return' | 'unknown-branch' | 'no-write' | 'unresolvable' | 'max-steps';
  at: unknown;
};
