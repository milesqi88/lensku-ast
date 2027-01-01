# CLI, Declarative Recipes & Troubleshooting Guide

[English](cli-and-recipes.md) | [简体中文](cli-and-recipes.zh-CN.md)

This guide covers all **7 CLI subcommands**, their exact flags and `--json` output schemas, declarative `pipeline.json` authoring, snapshot diff tuning, `node:vm` differential verification, and practical bailout troubleshooting.

All commands require **Node.js >= 20** and can be invoked via `npx lensku-ast <cmd>` (or `node packages/cli/lensku-ast.js <cmd>` inside the repository).

---

## 1. Complete CLI Reference (`packages/cli/lensku-ast.js`)

### 1.1 `list` — Inspect Built-In Transforms & Strategies

```bash
npx lensku-ast list [--json]
```

- **Human output**: Lists all 18 transforms grouped by category (with `idempotent`/`stateful`, `detect`, and option signatures) plus the 3 `DispatcherShape` strategies.
- **`--json` schema**:
  ```json
  {
    "transforms": [
      {
        "name": "recover-control-flow",
        "category": "control-flow",
        "role": "targeted",
        "summary": "...",
        "options": [{ "name": "strategy", "type": "...", "defaultValue": "'packed-switch'", "description": "..." }],
        "idempotent": false,
        "hasDetect": true
      }
    ],
    "strategies": [
      { "name": "packed-switch", "stateCarrier": "...", "dispatchStructure": "...", "transitions": "...", "notes": ["..."] }
    ]
  }
  ```

---

### 1.2 `profile` — Static Reconnaissance & Auto-Plan Preview

```bash
npx lensku-ast profile <file|recipe-dir> [--json]
```

- **Arguments**: A single `.js` file path or a recipe directory (loads `pipeline.json`'s `input` or first `.js` under `input/`).
- **Behavior**: Runs all 7 read-only probes, scans all 3 `DispatcherShape` strategies, runs `detect()` on targeted transforms, and synthesizes a `recommendedRecipe` without modifying any files.
- **`--json` schema**:
  ```json
  {
    "target": "examples/local-verify/02-packed-switch-cfg.obf.js",
    "bytes": 2629,
    "probes": [{ "name": "switch-flattening", "description": "...", "found": true, "count": 3, "detail": "..." }],
    "strategies": [{ "strategy": "packed-switch", "dispatchers": 1 }],
    "targetedTransforms": [{ "name": "recover-control-flow", "category": "control-flow", "applicable": true, "options": { "strategy": "packed-switch", "dispatchers": 1 } }],
    "generalTransforms": [{ "name": "constant-fold", "category": "normalize", "summary": "..." }],
    "recommendedRecipe": { "name": "...", "input": "...", "steps": [] }
  }
  ```

---

### 1.3 `deobfuscate` — Zero-Config Auto-Planned Deobfuscation

```bash
npx lensku-ast deobfuscate <file|-> [options]
# Aliases: deobf, auto
```

- **Stdin piping (`-`)**: Pass `-` as the input path to read JavaScript directly from standard input:
  ```bash
  echo 'function f(x){ return ![] ? 1 : x + (+[]); }' | npx lensku-ast deobfuscate - --json
  ```
- **Flags**:
  | Flag | Value | Description |
  |---|---|---|
  | `-o, --out <file>` | file path | Write recovered JS to file (when omitted, recovered JS prints to `stdout` and summary prints to `stderr`) |
  | `--save-recipe <dir>` | directory | Materialize `input/`, planned `pipeline.json`, and numbered `snapshots/` for iterative tuning |
  | `--flat` | boolean | Emit single-level `switch` instead of Relooper structured `if`/`while` |
  | `--rename` | boolean | Enable reaching-definition live-range variable splitting (`rename: true`) |
  | `--no-propagate` | boolean | Disable default CFG constant propagation (`propagate: false`) on `packed-switch` |
  | `--opcode-table <path>` | file path | Supply external pure-JSON 2D bytecode table for `opcode-array` |
  | `-v, --verbose` | boolean | Stream per-transform internal logs to `stderr` (ignored when `--json` is set; logs go into `logs[]`) |
  | `-q, --quiet` | boolean | Suppress human-readable summary output |
  | `--json` | boolean | Emit structured JSON output |
- **`--json` schema**:
  ```json
  {
    "input": "examples/local-verify/01-string-array-junk.obf.js",
    "output": "/abs/path/out.js",
    "savedRecipeDir": "/abs/path/recipe-dir",
    "bytesBefore": 1565,
    "bytesAfter": 434,
    "steps": [{ "index": 0, "label": "raw", "changed": 0 }, { "index": 1, "label": "normalize-string-literal", "changed": 12 }],
    "probesBefore": [...],
    "probesAfter": [...],
    "strategies": [...],
    "recipe": { "name": "...", "input": "...", "steps": [...] },
    "code": "...included only when -o/--out is NOT provided...",
    "logs": ["..."]
  }
  ```

---

### 1.4 `init` — Scaffold a Declarative Recipe Directory

```bash
npx lensku-ast init <file> [-o <recipe-dir>] [options]
```

- **Flags**: `-o, --out <dir>` (default `./<stem>-recipe`), `--force` (overwrite existing `pipeline.json`), `--flat`, `--rename`, `--no-propagate`, `--opcode-table <path>`, `--json`.
- **Effect**: Copies `<file>` into `<recipe-dir>/input/` and writes auto-planned `<recipe-dir>/pipeline.json`.
- **`--json` schema**: `{ recipeDir, recipePath, inputPath, probes, strategies, recipe }`.

---

### 1.5 `run` — Deterministically Replay `pipeline.json`

```bash
npx lensku-ast run <recipe-dir> [--verbose] [--json]
```

- **Behavior**: Loads `<recipe-dir>/pipeline.json`, dynamically registers any custom `ns:local` transform from `<recipe-dir>/transforms/<local>.js`, replays every non-disabled step from raw input, writes numbered snapshots (`000-raw.js`, `001-<label>.js`, ...) to `<recipe-dir>/snapshots/`, computes probe deltas, and checks `expected` (if configured) using AST-normalized comparison.
- **`--json` schema**:
  ```json
  {
    "name": "string-array-junk",
    "recipeDir": "/abs/path/recipe-dir",
    "snapshotsDir": "/abs/path/recipe-dir/snapshots",
    "bytesBefore": 1565,
    "bytesAfter": 434,
    "steps": [{ "index": 0, "label": "raw", "changed": 0 }],
    "probesBefore": [...],
    "probesAfter": [...],
    "expectedMatch": true,
    "logs": ["..."]
  }
  ```

---

### 1.6 `diff` — Inspect Snapshot or File Unified Diffs

```bash
# Per-step line delta table across the entire recipe
npx lensku-ast diff <recipe-dir> --stat [--json]

# Single step (step N-1 -> step N), explicit range (a..b), or full raw -> final (default)
npx lensku-ast diff <recipe-dir> [step|a..b] [-U <n>] [--stat] [--json]

# Direct unified diff between any two JS files
npx lensku-ast diff <fileA> <fileB> [-U <n>] [--stat] [--json]
```

- **Flags**: `-U, --context <n>` (context lines, default `3`), `--stat` (summary counts only), `--json`.
- **`--json` schema**:
  - Recipe `--stat` (no step selector): `{ recipeDir, steps: [{ from, to, index, label, hasDiff, additions, deletions }] }`
  - Single diff (recipe or two files): `{ recipeDir?, before, after, hasDiff, additions, deletions, hunks, text }`

---

### 1.7 `verify` — Executable Equivalence Check in `node:vm`

```bash
# Compare 000-raw.js against the final snapshot of a recipe directory
npx lensku-ast verify <recipe-dir> [options]

# Or compare any two JS files directly
npx lensku-ast verify <original.js> <recovered.js> [options]
```

- **Flags**:
  | Flag | Repeatable | Description |
  |---|---|---|
  | `-c, --call <expr>` | Yes | Expression evaluated in both realms after loading (e.g. `-c "fn(1)" -c "fn(2)"`) |
  | `--calls-file <file>` | No | JSON array of expression strings (`["fn(1)", ...]`) or newline-delimited text file (`//` comments ignored) |
  | `-g, --global <name>` | Yes | Global binding read via `this[name]` after all calls and compared canonically |
  | `--env <file>` | No | JS environment shim executed before each script (e.g., mock `window`/`navigator` globals) |
  | `--fresh` | No | Re-initialize a brand-new `node:vm` context + shim + script for every `--call` expression |
  | `--timeout <ms>` | No | Override per-evaluation timeout (default `LENSKU_AST_SANDBOX_TIMEOUT` or `5000` ms) |
  | `--json` | No | Emit structured JSON verification report |
- **Exit codes**: `0` when `ok === true`; `1` on any load, call, or global mismatch.
- **`--json` schema**:
  ```json
  {
    "original": "examples/recipes/string-array-junk/snapshots/000-raw.js",
    "recovered": "examples/recipes/string-array-junk/snapshots/006-normalize.js",
    "env": null,
    "ok": true,
    "timeout": 5000,
    "load": { "ok": true, "original": { "ok": true, "value": "..." }, "recovered": { "ok": true, "value": "..." } },
    "cases": [{ "expr": "formatChecksum([1, 2, 3])", "match": true, "original": { "ok": true, "value": "\"SUM:6-EVEN\"" }, "recovered": { "ok": true, "value": "\"SUM:6-EVEN\"" } }],
    "globals": [{ "name": "STATE", "match": true, "original": { "ok": true, "value": "1" }, "recovered": { "ok": true, "value": "1" } }],
    "summary": { "passed": 2, "failed": 0, "total": 2 }
  }
  ```

---

## 2. Authoring & Tuning `pipeline.json`

A recipe directory has the following structure:

```text
my-recipe/
├── input/
│   └── sample.obf.js
├── transforms/          # optional: custom ns:local passes
│   └── my-pass.js
├── snapshots/           # auto-generated by `lensku-ast run`
│   ├── 000-raw.js
│   ├── 001-decode-string-array.js
│   └── ...
├── expected.js          # optional golden output for regression checks
└── pipeline.json
```

### Complete Recipe Example

```json
{
  "name": "multi-layer-sample",
  "input": "input/sample.obf.js",
  "config": {},
  "steps": [
    { "use": "normalize-string-literal" },
    { "use": "resolve-decoder-aliases" },
    { "use": "decode-string-array" },
    { "use": "drop-decoder-cluster" },
    {
      "use": "recover-control-flow",
      "options": {
        "strategy": "packed-switch",
        "structure": "reloop",
        "propagate": true,
        "rename": true
      }
    },
    {
      "label": "normalize",
      "repeat": "fixpoint",
      "group": [
        { "use": "inline-junk-dict" },
        { "use": "constant-fold" },
        { "use": "normalize-logical" },
        { "use": "restore-ternary" },
        { "use": "restore-return" },
        { "use": "restore-sequence" },
        { "use": "normalize-block" }
      ]
    },
    { "use": "decode-charcode-loop" },
    { "use": "fold-string-concat" },
    { "use": "drop-dead-store" },
    {
      "label": "cleanup",
      "repeat": "fixpoint",
      "group": [
        { "use": "recover-if-else" },
        { "use": "simplify-control-flow" }
      ]
    }
  ]
}
```

### Iterative Tuning with Snapshot Diffs

1. Run `npx lensku-ast run ./my-recipe --verbose` to inspect internal skip/bailout logs.
2. Run `npx lensku-ast diff ./my-recipe --stat` to identify which steps did work and which produced `+0 / -0`.
3. Inspect a suspicious step with `npx lensku-ast diff ./my-recipe 4` (compares `003` → `004`).
4. Toggle `"disabled": true` on individual steps or reorder groups in `pipeline.json`, then re-run `run` + `verify` to isolate regressions cleanly.

---

## 3. Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `LENSKU_AST_SANDBOX_TIMEOUT` | `5000` (ms) | Overrides default `node:vm` timeout for `sandbox.js` and `verify.js` (`decode-string-array` explicitly passes `8000` ms unless overridden via API) |
| `LENSKU_AST_FULL_TEST` | unset | Enables extended mutation/invariance checks in `npm test` |

---

## 4. Troubleshooting Common Skips, Bailouts & Verify Failures

| Symptom | Likely Cause | Fix |
|---|---|---|
| `recover-control-flow` logs `relooper bail(...), fallback to flat` | CFG contains a hidden transition (e.g., state write inside a nested function) or an unsupported conditional exit. | Fallback to `flat` is already verified and safe. Inspect the `flat` snapshot (`lensku-ast diff <dir> <step>`) or pass `--flat` explicitly if you only want single-level switch output. |
| `recover-control-flow` skips an `opcode-array` dispatcher (`changed: 0`) | (a) Leaf transitions use ternary jumps (`cond ? pc += -2 : 0`), or (b) the bytecode table is populated at runtime outside source. | (a) Insert a `pre-normalize` group (`restore-ternary`, `restore-sequence`, `normalize-block`) before `recover-control-flow`; (b) pass `--opcode-table ./table.json` (pure 2D number array). |
| `recover-control-flow` skips `packed-switch` after `normalize-block` | `normalize-block` hoisted declarators out of `for (var p = ..., q1, q2; ...)` before matching. | Place `recover-control-flow` (`packed-switch` / `simple-switch`) **before** `normalize-block`. |
| `decode-string-array` times out (`Script execution timed out`) | Rotation IIFE or self-check loop ran longer than timeout, or the shuffle IIFE depends on an environment global. | Increase `LENSKU_AST_SANDBOX_TIMEOUT=15000` or inspect the cluster in snapshot `000-raw.js` to confirm it is self-contained. |
| `drop-decoder-cluster` reports `+0` after decoding | At least one dynamic call (non-literal argument) still references the decoder or array, so deleting the cluster would break runtime semantics. | Expected conservative behavior—do not force-delete. Check remaining references in the snapshot. |
| `verify` reports `script threw during load; call/global checks were skipped` | Target script references browser globals (`window`, `document`, `navigator`) during top-level evaluation. | Pass `--env ./env-shim.js` defining minimal mock globals and re-run `verify`. |
| `verify` fails on stateful functions across multiple `--call` flags | Earlier `--call` mutated shared module state differently or depends on clean initialization. | Pass `--fresh` so each `--call` runs in a clean `node:vm` context. |
