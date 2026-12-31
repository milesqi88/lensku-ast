# Getting Started with Lensku AST

Lensku AST is built around a progressive workflow:

1. **Profile** an obfuscated file to see what obfuscation patterns it uses.
2. **Deobfuscate** with zero configuration using an automatically planned recipe.
3. **Initialize & replay** a deterministic `pipeline.json` recipe directory when you want stage-by-stage snapshots, fine-tuned options, or custom passes.

---

## 1. Prerequisites & Install

Requires **Node.js >= 20**.

```bash
npm install
npm run verify:local
```

`npm run verify:local` runs 4 self-contained synthetic samples with zero network access and verifies exact output equivalence in `node:vm`.

---

## 2. Inspect Any Obfuscated File (`profile`)

Start by running read-only reconnaissance on a file:

```bash
npx lensku-ast profile examples/local-verify/01-string-array-junk.obf.js
```

This reports:
- **Obfuscation probes**: structural indicators such as `string-array-cluster`, `junk-dict`, `switch-flattening`, `binary-search-dispatch`, and `charcode-decoder-fn`.
- **Detected control-flow strategies**: which `DispatcherShape` family matched (`packed-switch`, `opcode-array`, `simple-switch`).
- **Targeted transform detection**: explicit `detect()` results with inferred options.

Add `--json` to emit machine-readable output (ideal for scripts and AI agent workflows):

```bash
npx lensku-ast profile examples/local-verify/01-string-array-junk.obf.js --json
```

---

## 3. Zero-Config Deobfuscation (`deobfuscate`)

Try automatic deobfuscation directly on a single file (`deobf` and `auto` are aliases):

```bash
# Write recovered output to a file
npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js -o checksum.clean.js

# Or print recovered JS to stdout (summary prints to stderr)
npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js > checksum.clean.js
```

Want to inspect every intermediate step or customize the passes afterwards? Add `--save-recipe`:

```bash
npx lensku-ast deobfuscate examples/local-verify/02-packed-switch-cfg.obf.js \
  -o ledger.clean.js \
  --save-recipe ./ledger-recipe
```

This writes `input/`, `pipeline.json`, and numbered stage snapshots under `./ledger-recipe/snapshots/`.

### Common Flags for `deobfuscate` & `init`

| Flag | Description |
|---|---|
| `-o, --out <path>` | Output file (`deobfuscate`) or recipe directory (`init`) |
| `--save-recipe <dir>` | Also materialize `input/`, `pipeline.json`, and `snapshots/` (`deobfuscate`) |
| `--flat` | Emit a single-level flat switch instead of Relooper structured `if`/`while` |
| `--rename` | Split reused short variable names by reaching-definition live ranges |
| `--no-propagate` | Disable CFG constant propagation on `packed-switch` |
| `--opcode-table <path>` | Supply an external JSON 2D bytecode table for `opcode-array` |
| `--json` | Emit structured JSON output |
| `-v, --verbose` | Print per-transform internal log messages to stderr |
| `-q, --quiet` | Suppress summary output (`deobfuscate`) |

---

## 4. Recipe Workflow (`init` & `run`)

For repeatable analysis and version-controlled transformations, generate a starter recipe directory:

```bash
npx lensku-ast init examples/local-verify/04-simple-switch-charcode.obf.js -o ./tag-recipe
npx lensku-ast run ./tag-recipe
```

You can also try the built-in runnable recipe examples right away:

```bash
npx lensku-ast run examples/recipes/string-array-junk
npx lensku-ast run examples/recipes/packed-switch-cfg
npx lensku-ast run examples/recipes/custom-transform
```

Each run writes numbered snapshots to `<recipe-dir>/snapshots/` (`000-raw.js`, `001-...js`, ...), prints size and probe deltas, and checks `expected` if configured in `pipeline.json`.

---

## 5. Inspect Snapshot Diffs (`diff`)

Compare raw vs. final output, inspect a single step's exact rewrite, or view per-step line stats:

```bash
# Per-step +add / -del stats across every snapshot in a recipe
npx lensku-ast diff examples/recipes/string-array-junk --stat

# Unified diff of step 3 (002 -> 003) or an explicit range (000 -> 006)
npx lensku-ast diff examples/recipes/string-array-junk 3
npx lensku-ast diff examples/recipes/string-array-junk 0..6

# Unified diff between any two JS files
npx lensku-ast diff sample.obf.js sample.clean.js
```

---

## 6. Verify Executable Equivalence (`verify`)

Confirm that your deobfuscated output behaves identically to the original script in isolated `node:vm` contexts:

```bash
# Verify a replayed recipe directory (000-raw.js vs. final snapshot)
npx lensku-ast verify examples/recipes/string-array-junk \
  --call "formatChecksum([])" \
  --call "formatChecksum([1, 2, 3])" \
  --call "formatChecksum([10, -5, 20])"

# Verify two arbitrary files with a custom Node.js browser-env shim and a calls file
npx lensku-ast verify original.obf.js recovered.clean.js \
  --env ./env-shim.js \
  --calls-file ./calls.json \
  --global __token \
  --json
```

`verify` exits with code `0` when all checks match and code `1` on any behavioral divergence, making it suitable for CI gates and automated AI reverse-engineering loops.

---

## 7. Discover Built-In Capabilities (`list`)

To inspect all 18 built-in transforms, their options, and the 3 `DispatcherShape` strategies:

```bash
npx lensku-ast list
npx lensku-ast list --json
```

---

## Next Steps

- [Recipes & Built-in Transforms](recipes-and-transforms.md) — `pipeline.json` schema, pass ordering, and options reference.
- [Writing Custom Transforms](custom-transforms.md) — extend Lensku AST with `ns:name` passes.
- [Programmatic API](programmatic-api.md) — embed `Pipeline`, `planRecipe`, `profileCode`, and `interpret` in Node.js scripts.
