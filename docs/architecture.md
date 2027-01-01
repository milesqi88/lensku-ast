# Architecture & Design Principles

[English](architecture.md) | [简体中文](architecture.zh-CN.md)

Lensku AST is built for **verifiable, human-and-AI collaborative JavaScript deobfuscation**. Rather than shipping a monolithic "magic one-click" script whose internal heuristics silently break on unfamiliar inputs, Lensku AST separates **reconnaissance**, **declarative transformation**, **conservative program analysis**, and **executable equivalence verification** into inspectable, deterministic layers.

---

## 1. Why a Declarative Pipeline Instead of a Black-Box Script?

Deobfuscation is inherently iterative: decoding one layer (such as a string array) often reveals a second layer (such as object-dictionary helpers, statement folding, or a control-flow state machine) that was invisible in the raw file.

Traditional monolithic deobfuscators fail both humans and AI coding agents in three ways:

1. **Unobservable failure modes**: When a black-box pass silently miscompiles a branch or drops a side effect, neither a human nor an agent can tell *which* rewrite introduced the bug.
2. **Non-deterministic ad-hoc edits**: Asking an LLM or engineer to hand-edit minified code with regexes or one-off scripts does not scale and cannot be replayed when a target file updates.
3. **Cross-pass coupling without shared facts**: One pass discovers decoder aliases or object dictionaries that downstream passes need; without an explicit shared context, passes either duplicate fragile pattern matching or break when reordered.

Lensku AST solves this with four design invariants:

| Invariant | Implementation | Benefit for Humans & AI Agents |
|---|---|---|
| **Declarative recipes** | `pipeline.json` (`steps` + `fixpoint` groups) | Replaying raw input + recipe is 100% deterministic (`lensku-ast run`) |
| **Source-level numbered snapshots** | `snapshots/000-raw.js`, `001-<step>.js`, ... | Every step is auditable via `lensku-ast diff <dir> <step>` and reversible via `pipe.undo()` |
| **Machine-readable telemetry** | `--json` on all 7 CLI subcommands + stdin `-` | AI agents can inspect probe deltas, step change counts, and diffs without scraping prose |
| **Closed-loop verification** | `lensku-ast verify` in isolated `node:vm` realms | Every recipe iteration is gated by executable equivalence, not visual guesswork |

```text
  Raw JS ──► profile --json ──► deobfuscate --save-recipe --json ──► verify --json
                  ▲                                                        │
                  └──────── inspect diff / tune pipeline.json / run ◄──────┘ (on mismatch or remaining probes)
```

---

## 2. Six-Layer System Architecture

Every module in `packages/` has a narrow, single-responsibility boundary:

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Layer 1: CLI & Agent Interface  (packages/cli/lensku-ast.js)                 │
│   list · profile · deobfuscate (stdin "-") · init · run · diff · verify      │
│   Structured --json output · dynamic ns:local custom transform loader        │
├──────────────────────────────────────────────────────────────────────────────┤
│ Layer 2: Reconnaissance & Auto-Planner                                       │
│   probes/index.js (7 read-only AST probes)                                   │
│   src/planner.js  (detectControlFlowStrategies + 6-phase planRecipe)         │
│   src/metadata.js (structured catalog of 18 transforms & 3 strategies)       │
├──────────────────────────────────────────────────────────────────────────────┤
│ Layer 3: Declarative Pipeline Runtime                                        │
│   src/pipeline.js (Pipeline: load, apply, applyGroup fixpoint, undo, run)    │
│   src/context.js  (Context: decoderNames, stringArray, junkDicts, config)    │
│   src/registry.js (Registry: built-ins + custom ns:name validation)          │
│   src/sandbox.js  (evalDecoder: null-prototype node:vm + bounded timeout)    │
├──────────────────────────────────────────────────────────────────────────────┤
│ Layer 4: 18 Built-In Generic Transforms  (packages/core/transforms/*.js)     │
│   String Array (4) · Normalize (6) · Junk Dict (2) · Control Flow (3)        │
│   Charcode & Straight-Line Dataflow (3)                                      │
├──────────────────────────────────────────────────────────────────────────────┤
│ Layer 5: Core Program Analysis & Control-Flow Engine  (src/utils/*.js)       │
│   DispatcherShape interface (dispatch-shape.js) + 3 implementations:         │
│     control-flow.js (packed-switch) · opcode-array.js · simple-switch.js     │
│   Structuring: reloop.js (Relooper + irreducible __label__ + BailError)      │
│   Analysis:    const-prop.js · live-range.js · dataflow.js · interpret.js    │
│   Helpers:     decoder.js · junk-dict.js · ast.js                            │
├──────────────────────────────────────────────────────────────────────────────┤
│ Layer 6: Verification & Diffing  (src/verify.js · src/diff.js)               │
│   verify.js (dual node:vm realms + --env shim + cross-realm canonicalizer)   │
│   diff.js   (zero-dependency Myers O(ND) unified diff with safety cap)       │
└──────────────────────────────────────────────────────────────────────────────┘
```

### Key Runtime Mechanics

- **Source-string snapshots (`src/pipeline.js`)**: Babel transforms mutate AST nodes in place. Storing serialized JS source strings per snapshot—rather than AST object references—guarantees true `undo()` and faithful `diffPair()` comparisons.
- **Shared-AST `fixpoint` groups (`applyGroup`)**: Normalization passes generate work for each other (for example, `restore-sequence` splits a comma expression and exposes a new statement-level ternary or logical expression for `restore-ternary` and `normalize-logical`). Running them as a single `group` with `"repeat": "fixpoint"` shares one parsed AST across rounds (up to 50 rounds) without re-parsing between inner steps.
- **Context propagation (`src/context.js`)**: Passes communicate discoveries through `ctx` (`decoderNames`, `stringArray`, `junkDicts`, `config`, `scratch`) instead of global variables, keeping pipelines re-entrant and side-effect free across runs.
- **6-phase auto-planning (`src/planner.js`)**: `planRecipe()` inspects probe hits and runs `detectControlFlowStrategies()` across *all* built-in shapes, emitting an ordered recipe:
  1. String-array decoding first (`normalize-string-literal` → `resolve-decoder-aliases` → `decode-string-array` → `drop-decoder-cluster`);
  2. Object-dictionary collection (`collect-junk-dict`);
  3. Control-flow recovery (`packed-switch`/`simple-switch` **before** `normalize-block` so `for`-init declarators stay intact; `opcode-array` preceded by a `pre-normalize` group to expand ternary jumps into `if` statements);
  4. Main `normalize` fixpoint group (including `inline-junk-dict` if detected);
  5. `decode-charcode-loop` (if `charcode-decoder-fn` matched), `fold-string-concat`, `drop-dead-store`;
  6. Control-flow polish (`simplify-control-flow` + `recover-if-else`).

---

## 3. Pluggable `DispatcherShape` Boundary & Generic Relooper

Control-flow flattening schemes look wildly different on the surface—bit-sliced packed integers, bytecode arrays with binary-search `if` trees, or string-labeled `switch` loops—but they diverge along exactly one seam:

| Stage | Family-Specific or Generic? | Module |
|---|---|---|
| Dispatcher recognition | **Family-specific** (`shape.match`) | `control-flow.js` / `opcode-array.js` / `simple-switch.js` |
| Entry-state recovery | **Family-specific** (`shape.recoverEntries`) | Same |
| Selector decoding & leaf extraction | **Family-specific** (`shape.prepare` + `shape.leafAt`) | Same |
| Transition decoding & normalization | **Family-specific** (`shape.successors`) | Same |
| Reachability CFG BFS | **Generic** (`buildCFG(shape, desc)`) | `dispatch-shape.js` |
| CFG constant propagation | **Generic** (`inlineConstantKeys`) | `const-prop.js` |
| Live-range variable splitting | **Generic** (`splitLiveRanges`) | `live-range.js` |
| Control-flow structuring | **Generic** (`reloop`) / fallback (`emitFlatMachine`) | `reloop.js` / `control-flow.js` |
| Differential equivalence testing | **Generic** | `verify.js` / `test/*-fuzz.test.js` |

### Normalizing Family Differences at the Shape Boundary

Each `DispatcherShape` translates its own transition encoding into canonical integer state IDs before handing the CFG to downstream passes:

- `packed-switch`: resolves bit-sliced selectors in a bounded `node:vm` sandbox, drills through transparent `.apply(this, arguments)` IIFE wrappers and single-selector ternary chains, unwraps single-element array `return [E]` protocols, and treats `state = void 0` as a loop exit (`break _$exit`).
- `opcode-array`: normalizes relative jumps (`pc += k`) into absolute integer targets (`pc = nextAbs`) and maps out-of-range jumps to block termination.
- `simple-switch`: bijectively maps string state labels (`"INIT"`, `"STEP"`) to internal integers inside `leafAt` and `successors`.

As a result, `buildCFG`, `reloop`, `const-prop`, and `live-range` never branch on family names.

### Relooper Structuring & Why We Avoid Blind Node Splitting

`packages/core/src/utils/reloop.js` implements a clean-room static Relooper (Simple / Loop / Multiple shapes with `if`/`else` fusion, labeled `break`/`continue`, and `__label__` entry dispatch):

1. **Irreducible CFGs without exponential code bloat**: Obfuscators frequently introduce irreducible multi-entry cycles (strongly connected components entered at two or more states). Aggressively eliminating every irreducible cycle via node splitting (cloning subgraphs per entry) causes severe code blowup on large multi-entry state machines and can paradoxically *increase* dispatch arms if cloned pre-loop blocks are pulled into the loop body.
2. **Pre-loop entry peeling before Loop formation**: Before classifying a region as a `Loop`, `reloop.js` checks whether all entries actually participate in a cycle. Non-cycle entries (blocks that can reach the loop header, but the loop header cannot reach them) are peeled out into a `Multiple` branch first—where `if`/`else` fusion absorbs them—leaving only true cyclic entries inside the loop.
3. **Explicit `__label__` dispatch for true multi-entry cycles**: Genuine irreducible multi-entry loops are emitted using a dedicated `__label__` state variable rather than duplicating basic blocks. This keeps output size bounded while preserving exact step-by-step execution equivalence.
4. **Verified fallback via `BailError`**: Whenever a CFG contains an unresolvable hidden transition (for example, a state reassignment buried inside a nested function expression or unsupported conditional exit), `reloop()` throws `BailError` and `recover-control-flow` automatically falls back to `emitFlatMachine(cfg)`—a clean single-level `switch` with dead blocks pruned—ensuring zero silent miscompiles.

---

## 4. Two Analysis Modes: Rewriting vs. Read-Only Abstract Interpretation (`interpret.js`)

Not every heavily flattened script needs to be rewritten back into pristine source code before you can understand it. Lensku AST therefore offers **two complementary analysis engines** with distinct soundness requirements:

| Dimension | CFG Rewriting (`const-prop.js` + `recover-control-flow`) | Read-Only Abstract Interpreter (`interpret.js`) |
|---|---|---|
| **Goal** | Permanently rewrite AST (e.g., `o[k]` → `o["push"]`, flatten → `if`/`while`) | Inspect what constants, branches, and host properties a specific entry path touches—with zero AST mutation |
| **Soundness model** | **All-paths fixed-point lattice** (`⊥ < constant < ⊤`); a property key is rewritten only if *every* reaching path proves the exact same string | **Single-path abstract execution** with optional caller-supplied branch assumptions (`assume: Map<state, nextState>`) |
| **Mutation safety** | Never guesses; merges to `⊤` on conflicting paths, closure writes, or loops/try blocks | Evaluates only when *all* operands are known (`K`); immediately taints any tracked object passed to an unmodeled call |
| **When to use** | Default workflow when you want readable, runnable recovered JS | Escape hatch when a huge state machine cannot or need not be fully restructured, and you want to trace exact property reads (`trace.reads`) or stop conditions (`trace.stop`) |

### Taint Invalidation Guard in `interpret.js`

A classic bug in naive abstract interpreters is returning stale values from modeled objects after an unmodeled mutation:

```js
var v = [];
var f = v.push;
f.call(v, 30);      // unmodeled dynamic call mutates `v`
var n = v.length;   // MUST NOT return stale 0!
```

`interpret.js` enforces a strict rule: **whenever a known object/array flows into an unmodeled call as either receiver or argument, it is immediately invalidated to `UNK`**, preventing plausible-looking false facts.

---

## 5. Conservative Semantics Guards Across Passes

Every rewriting pass in Lensku AST operates on the principle: **if soundness cannot be proven statically, skip or bail cleanly**. Key guards verified by adversarial and fuzz test suites include:

- **Shared straight-line dataflow guards (`src/utils/dataflow.js`)**: Used by `fold-string-concat` and `drop-dead-store`. Restricts rewrites to function-local `var` bindings (never `const`/`let` where dropping an assignment could suppress a `TypeError`, and never outer/global vars observable across re-entrant calls), rejects variables referenced by any nested closure, stops at escaping jumps (`break`/`continue`/`return`/`throw`), rejects opaque scopes (`with`, direct `eval`, and formal parameters when `arguments` is referenced), and checks whether intermediate statements may throw while partial values remain observable in `catch`/`finally`.
- **Hoisting-safe DCE & `NaN`-safe condition negation (`simplify-control-flow.js`)**: Unreachable statements after `return`/`throw`/`break`/`continue` are deeply scanned so hoisted `var` and `function` declarations are never silently removed; `while (true) { if (cond) break; ... }` refuses to hoist `cond` if the loop body declares block-scoped shadowing bindings; negating `<`/`<=`/`>`/`>=` wraps in `!(...)` instead of flipping operators (which breaks on `NaN`).
- **Scope-bound dictionary inlining (`inline-junk-dict.js`)**: Uses Babel scope bindings rather than global name tables; refuses to inline dictionaries whose binding is reassigned, passed as a function argument, or accessed via dynamic keys.
- **Charcode loop guards (`decode-charcode-loop.js`)**: Only matches `while (i < s.length)` with pure integer `charCodeAt` arithmetic, clean literal initialization in the same block, unshadowed global `String`, and either zero closure writes or zero intervening function calls between initialization and the loop; preserves observable post-loop `acc`/`idx`/`tmp` values.
- **Shape-driven invariance (`test/no-name-dependence.test.js`)**: No transform relies on identifier names or identifier lengths; renaming every binding in a program yields identical transform counts.

---

## 6. Executable Equivalence Verification & Security Boundary

### Differential Verification (`src/verify.js`)

`lensku-ast verify` and `verifyEquivalence()` close the verification loop:

1. Creates two fresh null-prototype `node:vm` contexts (optionally preloaded with a user-provided `--env` shim).
2. Loads `original` and `recovered`, recording either return value or thrown error (`name` + `message`).
3. Evaluates every `--call` expression (optionally in a `--fresh` context per call to isolate state) and reads every `--global` variable.
4. Serializes results across realms via `canonicalizeValue()`, which deterministically encodes `undefined`, `NaN`, `±Infinity`, `-0`, `BigInt`, `Symbol`, `Function`, `Date`, `RegExp`, `Error`, `Map`, `Set`, `TypedArray`, sorted object keys, and circular references (`$type: 'ref'`).
5. Exits with status `0` if and only if load outcomes, all call outcomes, and all global snapshots match identically; otherwise exits with status `1` and reports exact divergences.

### Security Boundary (`SECURITY.md`)

`decode-string-array`, `decode-charcode-loop`, `packed-switch` selector evaluation, and `verify` execute extracted or target JavaScript snippets inside Node.js's built-in `node:vm` with a null-prototype context and a bounded timeout (`LENSKU_AST_SANDBOX_TIMEOUT`, default `5000` ms; `8000` ms in `decode-string-array`).

**`node:vm` is NOT a security sandbox against untrusted or malicious JavaScript.** When analyzing untrusted third-party scripts, always run `lensku-ast` inside a disposable container, microVM, or restricted OS sandbox with no network access, no credentials in the environment, and no access to sensitive host files. See [`SECURITY.md`](../SECURITY.md).
