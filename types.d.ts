// Lensku AST global type definitions (referenced via JSDoc @type {import('./types').X}).
// Not executed at runtime; used for editor IntelliSense and `tsc --noEmit -p jsconfig.json`.

import type { File, Node } from '@babel/types';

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
