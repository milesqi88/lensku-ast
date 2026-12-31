# Recipes & Built-In Transforms

A Lensku AST recipe (`pipeline.json`) is a declarative, deterministic specification of how raw JavaScript is transformed step by step.

---

## `pipeline.json` Schema

```json
{
  "name": "my-sample",
  "input": "input/sample.obf.js",
  "expected": "expected.js",
  "config": {},
  "steps": [
    { "use": "normalize-string-literal" },
    { "use": "decode-string-array", "options": { "decoder": "_0xdec" } },
    {
      "label": "normalize",
      "repeat": "fixpoint",
      "group": [
        { "use": "constant-fold" },
        { "use": "normalize-logical" },
        { "use": "restore-ternary" },
        { "use": "restore-return" },
        { "use": "restore-sequence" },
        { "use": "normalize-block" }
      ]
    }
  ]
}
```

### Fields

| Field | Required | Description |
|---|---|---|
| `name` | yes | Human-readable recipe name |
| `input` | yes | Path to raw JS input, relative to the recipe directory |
| `expected` | no | Optional path to expected JS output; `lensku-ast run` compares normalized AST output |
| `config` | no | Extra recipe-level key/value config merged into `ctx.config` |
| `steps` | yes | Ordered list of single-transform steps or grouped steps |

### Step Types

- **Single step**: `{ "use": "<name>", "options": { ... }, "repeat": "fixpoint" | <number>, "disabled": true }`
  - If the transform defines `detect(ast, ctx)`, detected options are merged as defaults and overridden by explicit `options`.
  - If `detect()` returns `null` and no explicit `options` are provided, the step is recorded with `changed: 0`.
- **Group step**: `{ "label": "<snapshot-label>", "repeat": "fixpoint" | <number>, "group": [ ... ], "disabled": true }`
  - Runs all inner steps on a shared AST without re-parsing between steps.
  - Use `"repeat": "fixpoint"` for normalization groups whose passes generate work for each other (e.g., `restore-sequence` exposing new ternaries or logical statements).

---

## Built-In Transforms (18)

### 1. String Array Decoding

| Transform | Options | Purpose |
|---|---|---|
| `normalize-string-literal` | — | Decode `\x`/`\u` string escapes and `0x`/`0o`/`0b` numeric literals |
| `resolve-decoder-aliases` | `seed?: string` | Propagate `var a = decoder` alias chains into `ctx.decoderNames` |
| `decode-string-array` | `decoder?: string` | Locate string-array cluster (`fn-wrapped` or `bare-var`), evaluate in `node:vm`, and inline literal calls |
| `drop-decoder-cluster` | — | Remove dead string array, decoder, rotation IIFE, and unused aliases when zero external references remain |

### 2. Syntax Normalization

| Transform | Options | Purpose |
|---|---|---|
| `constant-fold` | — | Evaluate pure literal expressions (including `!![]` / `+[]` idioms) |
| `normalize-logical` | — | Expand statement-level `a && b` / `a || b` into `if` statements |
| `restore-ternary` | — | Expand statement-level ternaries (and assignment RHS ternaries) into `if`/`else` |
| `restore-sequence` | `splitDeclarations?: boolean` (default `true`) | Split comma expression statements and multi-declarator `var` declarations |
| `normalize-block` | — | Wrap single-statement `if`/`for`/`for-in`/`while` bodies in blocks and hoist extra `for`-init vars |
| `restore-return` | — | Unfold sequence, ternary, and binary-ternary `return` statements |

### 3. Object-Dictionary Helpers

| Transform | Options | Purpose |
|---|---|---|
| `collect-junk-dict` | — | Collect read-only object-dictionary helpers into `ctx.junkDicts` |
| `inline-junk-dict` | — | Inline safe constant-binding dictionary literals and wrapper functions, then delete fully inlined declarations |

### 4. Control-Flow Recovery

| Transform | Options | Purpose |
|---|---|---|
| `recover-control-flow` | `strategy`, `structure`, `propagate`, `rename`, `opcodeTable` | Recover flattened dispatchers into flat switch or Relooper structured `if`/`while` |
| `simplify-control-flow` | — | Fixpoint cleanup: DCE (hoisting-safe), empty-arm `if` reduction, `while(true)` condition hoisting, redundant `continue`/label removal |
| `recover-if-else` | — | Fold single-break labeled block scaffolding back into nested `if`/`else` |

#### `recover-control-flow` Options

| Option | Values | Default | Description |
|---|---|---|---|
| `strategy` | `'packed-switch' \| 'opcode-array' \| 'simple-switch'` | `'packed-switch'` | Dispatcher family |
| `structure` | `'flat' \| 'reloop'` | `'flat'` | Emit single-level flat switch or structured control flow (bails cleanly to `flat` on unsupported transitions) |
| `propagate` | `boolean` | `false` | Full-path CFG constant propagation to pin fragmented dynamic property keys (`o[k]` -> `o["push"]`) |
| `rename` | `boolean` | `false` | Reaching-definition web splitting for heavily reused short variables |
| `opcodeTable` | `string \| number[][]` | — | External pure-JSON 2D array file path (relative to recipe dir) or inline array for `opcode-array` |

### 5. Charcode & Dataflow

| Transform | Options | Purpose |
|---|---|---|
| `decode-charcode-loop` | — | Evaluate conservative `while (i < s.length)` `charCodeAt`/`fromCharCode` decode loops in `node:vm` |
| `fold-string-concat` | — | Fold fragmented `+=` string assembly and `x = x.split("").reverse().join("")` idioms |
| `drop-dead-store` | — | Remove pure literal assignments overwritten before any observable read |

---

## Pass Ordering Guidelines

1. **Decode string arrays first** (`normalize-string-literal` -> `resolve-decoder-aliases` -> `decode-string-array` -> `drop-decoder-cluster`) before structural passes reshape surrounding code.
2. **Preserve `for`-init for `packed-switch`**: run `recover-control-flow` (`packed-switch` or `simple-switch`) **before** `normalize-block`, because `normalize-block` hoists extra `var` declarators out of `for (var p = ..., a, b; ...)`.
3. **Pre-normalize `opcode-array`**: for `opcode-array` dispatchers whose leaves contain ternary conditional jumps (`cond ? (pc += -2) : 0`), run a `pre-normalize` group (`restore-ternary`, `restore-sequence`, `normalize-block`) before `recover-control-flow`.
4. **Follow control-flow recovery with normalization & cleanup**: run the `normalize` fixpoint group, then dataflow passes (`decode-charcode-loop`, `fold-string-concat`, `drop-dead-store`), and finish with a fixpoint group of `simplify-control-flow` + `recover-if-else`.
