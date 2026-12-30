# Lensku AST

[English](README.md) | [简体中文](README.zh-CN.md)

**Generic JavaScript AST Deobfuscation, Control-Flow Simplification & Executable Equivalence Verification.**

- Website: https://lensku.com/ast/
- Licensing Policy: https://lensku.com/license/
- Commercial / Organizational Licensing: `hi@milesqi.com`

> **Source Available License:** Lensku AST is distributed under the **Lensku Personal Use License 1.0** (`LICENSE`). It is **Source Available** (free for personal non-commercial use) and is **not** an OSI-approved Open Source license. Organizational, commercial, and standalone redistribution uses require a separate written license (`hi@milesqi.com`). Third-party dependencies remain under their own open-source licenses (`THIRD_PARTY_NOTICES.md`).

---

## Core Architecture

Lensku AST is designed around a **generic engine + declarative recipes** architecture:

1. **Declarative Recipes (`pipeline.json`)**: A deobfuscation pipeline is an ordered list of transforms and `fixpoint` groups that replays deterministically from raw input to numbered snapshots.
2. **Pluggable `DispatcherShape` Boundary**: Control-flow flattening differs mainly in *dispatcher recognition*, *selector decoding*, and *transition decoding*. Those family-specific details sit behind `DispatcherShape` (`packages/core/src/utils/dispatch-shape.js`), while CFG BFS, Relooper structuring (including irreducible CFGs), CFG constant propagation, live-range splitting, and equivalence tests are completely generic.
3. **Conservative Semantics First**: Every rewrite enforces explicit safety guards (closure writes, exception observability, hoisted declarations, `NaN`-safe negation, opaque scopes). When soundness cannot be proven, the pass skips or bails out cleanly to a verified fallback rather than guessing.
4. **Executable Equivalence Verification**: Control-flow and dataflow passes are backed by differential execution in `node:vm`, randomized reducible/irreducible/side-effect fuzzing, and mutation tests.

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

- **Read-Only Abstract Interpreter (`interpret`)**: Evaluates known constants and expressions along a state graph without mutating the AST, featuring taint invalidation whenever tracked objects flow into unmodeled calls.
- **Static Reconnaissance Probes (`probes` / `runProbes`)**: 7 read-only AST probes to inspect obfuscation characteristics before composing a recipe.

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
# Inspect obfuscation patterns and built-in transform applicability
npx lensku-ast profile examples/local-verify/01-string-array-junk.obf.js

# Replay a recipe directory containing pipeline.json and write numbered snapshots
npx lensku-ast run <recipe-dir>
```

### Programmatic API

```js
import { Pipeline, createContext, createRegistry, interpret } from 'lensku-ast';

const pipe = new Pipeline({
  registry: createRegistry(),
  context: createContext({ logger: () => {} }),
});

pipe.load(sourceCode);
pipe.apply('recover-control-flow', {
  options: { strategy: 'packed-switch', structure: 'reloop', propagate: true, rename: true },
});
console.log(pipe.code);
```

### Environment Variables

- `LENSKU_AST_SANDBOX_TIMEOUT`: Override default `node:vm` decoder evaluation timeout in milliseconds (default: `5000`).
- `LENSKU_AST_FULL_TEST`: Set to `1` to enable extended test checks.

---

## Security

Please read [SECURITY.md](SECURITY.md) before analyzing untrusted JavaScript files. `node:vm` is **not** a security sandbox against malicious inputs; run untrusted analyses inside a container or isolated OS sandbox.

---

## Development Note

This project involves AI-assisted development. All changes are verified through real builds and automated tests.
