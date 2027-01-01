<p align="center">
  <a href="https://lensku.com/ast/">
    <img src="https://raw.githubusercontent.com/milesqi88/lensku/main/brand/banners/social-preview-ast-1280x640.png" alt="Lensku AST" width="100%" />
  </a>
</p>

# Lensku AST

[English](README.md) | [简体中文](README.zh-CN.md)

**Generic JavaScript AST Deobfuscation, Control-Flow Simplification & Executable Equivalence Verification.**

- Website: https://lensku.com/ast/
- License: [Apache License 2.0](LICENSE) ([NOTICE](NOTICE)) · https://lensku.com/license/
- Support & Inquiries: `hi@milesqi.com`

> **Open Source — Apache License 2.0:** Lensku AST is open-source software licensed under the **Apache License 2.0** (`LICENSE`) — free for personal and commercial use, modification, and distribution. The `Lensku` name and logo remain trademarks of Miles Qi / Lensku (Apache-2.0 Section 6). Third-party dependencies remain under their own open-source licenses (`THIRD_PARTY_NOTICES.md`).

---

## Start with Your AI Agent (Recommended — 1-Click Copy)

The fastest way to use **Lensku AST** is through your AI coding agent (**Claude Code, Codex, Cursor, or Antigravity**). Click the **Copy** icon in the top-right corner of the box below and paste it directly into your agent — every CLI subcommand natively outputs `--json` and supports stdin piping (`-`):

```text
Clone https://github.com/milesqi88/lensku-ast.git into ./lensku-ast, run `npm install`, and read its AGENTS.md and skills/lensku-ast/SKILL.md.
Then verify the CLI locally:
1. Run `npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js --json` and inspect the size reduction and recovered code.
2. Run `npm run verify:local` to confirm all 4 zero-network equivalence samples pass.
Report the summary and wait for the obfuscated JavaScript file I want you to profile, deobfuscate, and verify.
```

> Deep technical docs (EN + ZH): [`docs/README.md`](docs/README.md) ([Architecture](docs/architecture.md) · [18 Transforms & Patterns](docs/obfuscation-and-transforms.md) · [CLI & Recipes](docs/cli-and-recipes.md))  
> Built-in AI references: [`docs/ai-reference.md`](docs/ai-reference.md) ([online plain-text](https://lensku.com/llms/ast.txt)) · [`AGENTS.md`](AGENTS.md) · [`llms.txt`](llms.txt) · [`skills/lensku-ast/SKILL.md`](skills/lensku-ast/SKILL.md)

<details>
<summary><strong>Manual Quick Start (CLI / Stdin)</strong></summary>

```bash
git clone https://github.com/milesqi88/lensku-ast.git
cd lensku-ast
npm install

# 1. Watch zero-config deobfuscation run on a real obfuscated sample
npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js

# 2. Or pipe any JS snippet via stdin ("-") with structured --json output
echo 'function f(x){ return ![] ? 1 : x + (+[]); }' | npx lensku-ast deobfuscate - --json

# 3. Run all 4 zero-network equivalence verification samples
npm run verify:local
```

</details>

---

## See It in Action (Before / After)

Running `npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js` automatically profiles the file, decodes the rotated string-array cluster + aliases, removes the dead decoder cluster, inlines object-dictionary helpers, folds literal idioms, and restores structured control flow (`1,565 B -> 434 B`, verified equivalent across inputs in `node:vm`):

```js
// Before (excerpt from examples/local-verify/01-string-array-junk.obf.js)
function _0xarr() { var _0xdata = [/* 24 strings */]; ... }
function _0xdec(i) { var a = _0xarr(); _0xdec = function (k) { return a[k - 0x10]; }; return _0xdec(i); }
(function (fn, target) { /* rotation IIFE */ })(_0xarr, 60);
var _0xa1 = _0xdec, _0xa2 = _0xdec;

function formatChecksum(items) {
  var _0xd = { add: function (x, y) { return x + y; }, eq: function (x, y) { return x === y; }, sep: "-" /* ... */ };
  var out = [];
  if (!items || _0xd["eq"](items.length, +[])) return _0xa1(0x12);
  var sum = +[], i = +[];
  for (; i < items.length; i++) {
    var val = items[i];
    val < +[] ? (sum = _0xd["add"](sum, _0xd["mul"](val, -1))) : (sum = _0xd["add"](sum, val));
  }
  out[_0xa2(0x17)](_0xdec(0x13) + sum),
  _0xd["eq"](_0xd["mod2"](sum), +[]) ? out[_0xa2(0x17)](_0xa1(0x14)) : out[_0xa2(0x17)](_0xa2(0x15));
  return out[_0xdec(0x16)](_0xd["sep"]);
}
```

```js
// After (actual output of `npx lensku-ast deobfuscate`)
function formatChecksum(items) {
  var out = [];
  if (!items || items.length === 0) {
    return "EMPTY";
  }
  var sum = 0;
  var i = 0;
  for (; i < items.length; i++) {
    var val = items[i];
    if (val < 0) {
      sum = sum + val * -1;
    } else {
      sum = sum + val;
    }
  }
  out["push"]("SUM:" + sum);
  if (sum % 2 === 0) {
    out["push"]("EVEN");
  } else {
    out["push"]("ODD");
  }
  return out["join"]("-");
}
```

---

## Core Architecture

Lensku AST is designed around a **generic engine + declarative recipes** architecture:

1. **Declarative Recipes (`pipeline.json`)**: A deobfuscation pipeline is an ordered list of transforms and `fixpoint` groups that replays deterministically from raw input to numbered snapshots.
2. **Pluggable `DispatcherShape` Boundary**: Control-flow flattening differs mainly in *dispatcher recognition*, *selector decoding*, and *transition decoding*. Those family-specific details sit behind `DispatcherShape` (`packages/core/src/utils/dispatch-shape.js`), while CFG BFS, Relooper structuring (including irreducible CFGs), CFG constant propagation, live-range splitting, and equivalence tests are completely generic.
3. **Conservative Semantics First**: Every rewrite enforces explicit safety guards (closure writes, exception observability, hoisted declarations, `NaN`-safe negation, opaque scopes). When soundness cannot be proven, the pass skips or bails out cleanly to a verified fallback rather than guessing.
4. **Executable Equivalence Verification**: Control-flow and dataflow passes are backed by differential execution in `node:vm`, randomized reducible/irreducible/side-effect fuzzing, and mutation tests.

---

## Quick Start (3-Minute Zero-Network Verification)

Requires **Node.js >= 20**.

```bash
npm install
npm run typecheck
npm test
npm run verify:local
```

`npm run verify:local` runs 4 self-contained synthetic obfuscated samples under `examples/local-verify/` (`01-string-array-junk.obf.js`, `02-packed-switch-cfg.obf.js`, `03-opcode-array-vm.obf.js`, `04-simple-switch-charcode.obf.js`) with **zero network access**:

1. Profiles each input with static probes;
2. Replays its declarative transform pipeline;
3. Verifies structural reduction (eliminated switches, decoded strings, pruned dead blocks/stores);
4. Executes both the obfuscated original and recovered output in `node:vm` across boundary inputs and asserts exact output & trace equivalence.

---

## CLI Usage

```bash
# 1. List all built-in transforms, options, and DispatcherShape strategies
npx lensku-ast list

# 2. Inspect obfuscation patterns and transform applicability (supports --json)
npx lensku-ast profile examples/local-verify/02-packed-switch-cfg.obf.js

# 3. Zero-config auto-planned deobfuscation (aliases: deobf, auto)
npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js -o checksum.clean.js

# 4. Generate a starter recipe directory (input/ + pipeline.json) for fine-tuning
npx lensku-ast init examples/local-verify/04-simple-switch-charcode.obf.js -o ./tag-recipe

# 5. Deterministically replay any recipe directory and write numbered snapshots
npx lensku-ast run examples/recipes/string-array-junk
npx lensku-ast run examples/recipes/packed-switch-cfg
npx lensku-ast run examples/recipes/custom-transform

# 6. Inspect snapshot diffs (--stat, single step, range, or two files)
npx lensku-ast diff examples/recipes/string-array-junk --stat
npx lensku-ast diff examples/recipes/string-array-junk 3

# 7. Verify executable equivalence in node:vm (supports --env shim and --json)
npx lensku-ast verify examples/recipes/string-array-junk \
  --call "formatChecksum([])" \
  --call "formatChecksum([1, 2, 3])"
```

---

## What Is Included (Wave 1)

### 18 Built-in Generic Transforms

| Category | Transforms |
|---|---|
| **String Array Decoding** | `normalize-string-literal`, `resolve-decoder-aliases`, `decode-string-array` (`fn-wrapped` & `bare-var`), `drop-decoder-cluster` |
| **Syntax Normalization** | `constant-fold`, `normalize-logical`, `restore-ternary`, `restore-sequence`, `normalize-block`, `restore-return` |
| **Object-Dictionary Helpers** | `collect-junk-dict`, `inline-junk-dict` |
| **Control-Flow Recovery** | `recover-control-flow` (`flat` / `reloop`, optional `propagate` & `rename`), `simplify-control-flow`, `recover-if-else` |
| **Charcode & Dataflow** | `decode-charcode-loop`, `fold-string-concat`, `drop-dead-store` |

### 3 `DispatcherShape` Strategies

| Strategy | State Carrier | Dispatch Structure | Transitions |
|---|---|---|---|
| `packed-switch` | Bit-sliced packed integer | Nested `switch` (with optional `.apply(this, arguments)` IIFE wrappers, ternary chains, array-wrapped `return` protocol, and multi-entry recovery) | Absolute assignments & `void 0` loop exit |
| `opcode-array` | Bytecode index `pc` | Binary-search / interval / equality `if`-tree on `op = arr[pc++]` (inline literal, param-passed 2D table, or external JSON table) | Relative (`pc += k`), absolute (`pc = N`), out-of-range halt, trampoline entries |
| `simple-switch` | String or numeric label | Direct `switch(state)` inside `for (; state !== end;)` | Direct literal assignments or `return` |

### Additional Library Capabilities

- **Automatic Recipe Planner (`planRecipe` / `profileCode`)**: Builds a ready-to-run `pipeline.json` from static probes and multi-strategy dispatcher detection.
- **Differential Equivalence Verifier & Diff (`verifyEquivalence` / `unifiedDiff`)**: Compares original vs. recovered scripts in isolated `node:vm` contexts (with optional browser-environment shim code) and generates zero-dependency unified diffs.
- **Read-Only Abstract Interpreter (`interpret`)**: Evaluates known constants and expressions along a state graph without mutating the AST, featuring taint invalidation whenever tracked objects flow into unmodeled calls.
- **Static Reconnaissance Probes (`probes` / `runProbes`)**: 7 read-only AST probes to inspect obfuscation characteristics before composing a recipe.

### Programmatic API

```js
import { Pipeline, createContext, createRegistry, planRecipe } from 'lensku-ast';

const { recipe } = planRecipe(sourceCode);
const pipe = new Pipeline({
  registry: createRegistry(),
  context: createContext({ logger: () => {} }),
});

pipe.load(sourceCode).run(recipe);
console.log(pipe.code);
```

---

## Documentation

- [Getting Started](docs/getting-started.md) — `profile` -> `deobfuscate` -> `init` -> `run` walkthrough.
- [Recipes & Built-in Transforms](docs/recipes-and-transforms.md) — `pipeline.json` schema, options, and pass ordering guidelines.
- [Writing Custom Transforms](docs/custom-transforms.md) — add `ns:name` passes (see runnable demo in [`examples/recipes/custom-transform/`](examples/recipes/custom-transform/)).
- [Programmatic API](docs/programmatic-api.md) — `Pipeline`, `planRecipe`, `profileCode`, `runProbes`, and `interpret`.

### Environment Variables

- `LENSKU_AST_SANDBOX_TIMEOUT`: Override default `node:vm` decoder evaluation timeout in milliseconds (default: `5000`).
- `LENSKU_AST_FULL_TEST`: Set to `1` to enable extended test checks.

---

## Security

Please read [SECURITY.md](SECURITY.md) before analyzing untrusted JavaScript files. `node:vm` is **not** a security sandbox against malicious inputs; run untrusted analyses inside a container or isolated OS sandbox.

---

## Development Note

This project involves AI-assisted development. All changes are verified through real builds and automated tests.
