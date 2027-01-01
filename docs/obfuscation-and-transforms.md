# Obfuscation Patterns & Built-In Transforms Reference

[English](obfuscation-and-transforms.md) | [简体中文](obfuscation-and-transforms.zh-CN.md)

This reference catalogs every obfuscation pattern recognized by **Lensku AST**, all **7 static probes**, all **18 built-in transforms** (with exact `use` names, source paths, options, synthetic Before/After examples, and conservative skip/bailout guards), all **3 `DispatcherShape` strategies**, and the explicit **Wave 1 non-goals**.

---

## 1. Quick-Lookup Matrix: Pattern → Probe → Strategy / Transforms

| Obfuscation Pattern | Probe (`probes/index.js`) | Auto-Planner Behavior (`planner.js`) | Recommended Transform(s) |
|---|---|---|---|
| Hex / Unicode escapes (`\x61`, `\u0062`, `0x10`) | *(always safe)* | Always runs in Phase 1 | `normalize-string-literal` |
| String array + decoder + rotation IIFE (`fn-wrapped` or `bare-var`) | `string-array-cluster` | Phase 1 full decode + DCE cluster | `normalize-string-literal` → `resolve-decoder-aliases` → `decode-string-array` → `drop-decoder-cluster` |
| Object-dictionary helpers (`D["k"](a, b)`, `D["s"]`) | `junk-dict` | Phase 2 collect + Phase 4 fixpoint inline | `collect-junk-dict` → `inline-junk-dict` |
| Bit-sliced packed integer `switch` flattening | `switch-flattening` (+ `detectControlFlowStrategies`) | Phase 3 before `normalize-block`, `propagate: true` | `recover-control-flow` (`strategy: "packed-switch"`, `structure: "reloop"`) → `simplify-control-flow` → `recover-if-else` |
| Bytecode `op = arr[pc++]` + binary-search `if` tree | `binary-search-dispatch` / `counter-dispatch-loop` | Phase 3 `pre-normalize` → `opcode-array` | `pre-normalize` → `recover-control-flow` (`strategy: "opcode-array"`, `structure: "reloop"`) → `simplify-control-flow` |
| String/numeric direct `switch(state)` flattening | `switch-flattening` | Phase 3 before `normalize-block` | `recover-control-flow` (`strategy: "simple-switch"`, `structure: "reloop"`) → `simplify-control-flow` |
| Statement-level ternary / comma / short-circuit / `!![]` | `statement-folding` | Phase 4 shared-AST `normalize` fixpoint group | `constant-fold`, `normalize-logical`, `restore-ternary`, `restore-return`, `restore-sequence`, `normalize-block` |
| Per-character `charCodeAt` / `fromCharCode` decode loops | `charcode-decoder-fn` | Phase 5 `decode-charcode-loop` | `decode-charcode-loop` |
| Fragmented `+=` string assembly & `.split("").reverse().join("")` | *(dataflow pass)* | Phase 5 | `fold-string-concat` |
| Dead literal stores overwritten before read | *(dataflow pass)* | Phase 5 | `drop-dead-store` |
| Single-break labeled block `L: { if (!c) break L; ... }` | *(post-reloop)* | Phase 6 fixpoint cleanup | `recover-if-else` + `simplify-control-flow` |

---

## 2. All 7 Static Probes (`packages/core/probes/index.js`)

Probes are strictly **read-only** AST scanners executed by `lensku-ast profile` and `runProbes(ast)`. They detect structural patterns even before you choose or configure transforms.

| Probe Name | Detection Criterion | `detail` Format |
|---|---|---|
| `string-array-cluster` | Calls `locateStringArrayCluster(ast)` to find a top-level string-dominant array (>= 20 elements, > 80% string literals) paired with a decoder function (`fn-wrapped` or `bare-var`) and optional rotation IIFE. | `decoder=<name> arrayFn=<name> +rotation \| (no-rotation)` |
| `junk-dict` | Scans `VariableDeclarator` whose `ObjectExpression` initializer satisfies `readDictEntries()` (pure literals or single-`return` binary/call/unary wrapper functions). | Up to 4 dictionary identifier names |
| `counter-dispatch-loop` | Matches `while`/`do-while`/`for` with a 2-statement body `[X++ or X=..., if(...)]` where the `if` forms a numeric comparison tree on `X` of depth `>= 2`. | `X(tree-depth=<n>)` |
| `switch-flattening` | Counts `SwitchStatement` with an `Identifier` discriminant nested inside any loop (`while`/`for`/`do-while`). | `stateVar(<k> cases)` |
| `binary-search-dispatch` | Finds `IfStatement` trees comparing the same numeric identifier against numeric literals to depth `>= 3`. | `op(depth=<n>)` |
| `charcode-decoder-fn` | Counts functions referencing both `charCodeAt` and `fromCharCode` member properties. | Up to 4 function names or `(anonymous)` |
| `statement-folding` | Counts `ExpressionStatement` nodes holding `ConditionalExpression`, `SequenceExpression`, `LogicalExpression`, or `AssignmentExpression` with a `ConditionalExpression` RHS. | `ternary=<n> seq=<n> logical=<n>` |

---

## 3. All 18 Built-In Transforms

All metadata below is verified directly against `packages/core/src/metadata.js` and `packages/core/transforms/*.js`.

### Group A: String Array Decoding (4)

#### 1. `normalize-string-literal`
- **Source**: `packages/core/transforms/normalize-string-literal.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Deletes raw Babel `extra` metadata on `StringLiteral` (when `extra.raw` contains `\x`/`\u` escapes) and `NumericLiteral` (when `extra.raw` uses `0x`/`0o`/`0b`), forcing readable code generation.
- **Before / After**:
  ```js
  // Before
  var k = "\x68\x65\x6c\x6c\x6f", n = 0x10;
  // After
  var k = "hello", n = 16;
  ```
- **Skip / Guard**: Touches only literals whose `extra.raw` contains hex/unicode escapes or non-decimal numeric bases; preserves exact runtime values.

#### 2. `resolve-decoder-aliases`
- **Source**: `packages/core/transforms/resolve-decoder-aliases.js` · **Idempotent**: `true` · **`detect()`**: Yes (returns `{ seed }` or `null`)
- **Options**:
  - `seed` (`string`, optional): Override the detected primary decoder function name.
- **What it does**: Runs fixed-point alias propagation (`var a = decoder; var b = a;`) via `collectDecoderAliases()` and writes the full unique set into `ctx.decoderNames`. Does not mutate AST; `changed` equals newly discovered alias count.
- **Before / After**:
  ```js
  // Input: function _0xdec(i) { ... } var _0xa1 = _0xdec; var _0xa2 = _0xa1;
  // Result: ctx.decoderNames = ["_0xdec", "_0xa1", "_0xa2"]
  ```
- **Skip / Guard**: Returns `null` from `detect()` if no string-array cluster is located and `ctx.decoderNames` is empty; no-ops if no seed exists.

#### 3. `decode-string-array`
- **Source**: `packages/core/transforms/decode-string-array.js` · **Idempotent**: `false` · **`detect()`**: Yes (returns `{ decoder, arrayFn }` or `null`)
- **Options**:
  - `decoder` (`string`, optional): Override the detected decoder function name.
- **What it does**: Locates either an `fn-wrapped` cluster (getter function + decoder + rotation IIFE) or a `bare-var` cluster (top-level `var` array + keyed decoder function declaration/expression/arrow + shuffle IIFE generated in `{ compact: true }` single-line form to satisfy `toString()` minification self-checks). Evaluates the cluster in `node:vm` (`evalDecoder`, timeout `8000` ms), propagates all aliases, and replaces calls whose arguments are all literals with `StringLiteral`.
- **Before / After**:
  ```js
  // Before
  out[_0xa1(0x17)](_0xdec(0x13) + sum);
  // After
  out["push"]("SUM:" + sum);
  ```
- **Skip / Guard**: Skips any call with non-literal arguments, any call that throws in the sandbox, or any call returning a non-string value. If sandbox evaluation times out or throws, logs the error and returns `{ changed: 0 }`.

#### 4. `drop-decoder-cluster`
- **Source**: `packages/core/transforms/drop-decoder-cluster.js` · **Idempotent**: `true` · **`detect()`**: Yes (returns `{ arrayFnName, decoderFnName }` or `null`)
- **Options**: None
- **What it does**: Deletes the self-contained dead cycle formed by a string array, decoder function, rotation/shuffle IIFE, and unused alias declarators once decoding is complete.
- **Before / After**:
  ```js
  // Before (after decode-string-array replaced all calls)
  function _0xarr() { ... }
  function _0xdec(i) { ... }
  (function (fn, n) { ... })(_0xarr, 60);
  var _0xa1 = _0xdec;
  console.log("Hello");
  // After
  console.log("Hello");
  ```
- **Skip / Guard**: Collects every reference to `arrayFnName` and `decoderFnName` via Babel scope bindings. If **even a single reference** falls outside `{ array decl, decoder decl, rotation IIFE, dead alias }`, the entire cluster is conservatively preserved (`changed: 0`).

---

### Group B: Syntax Normalization (6)

#### 5. `constant-fold`
- **Source**: `packages/core/transforms/constant-fold.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Folds pure literal `BinaryExpression` and `UnaryExpression` nodes (including `!![]`, `![]`, `+[]`, `~0`, `"a" + "b"`, `1 + 2`) using Babel's `path.evaluate()`.
- **Before / After**:
  ```js
  // Before
  var ok = !![], zero = +[], s = "foo" + "bar";
  // After
  var ok = true, zero = 0, s = "foobar";
  ```
- **Skip / Guard**: Skips negative numeric literals (`-1`) to prevent infinite self-folding in `fixpoint` loops; skips non-confident evaluations, `NaN`, `±Infinity`, and non-primitive results.

#### 6. `normalize-logical`
- **Source**: `packages/core/transforms/normalize-logical.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Expands statement-position `a && b;` into `if (a) { b; }` and `a || b;` into `if (!a) { b; }`.
- **Before / After**:
  ```js
  // Before
  ready && run();
  cached || init();
  // After
  if (ready) { run(); }
  if (!cached) { init(); }
  ```
- **Skip / Guard**: Only rewrites `ExpressionStatement` whose root is `&&` or `||` (never touches `??` or value-position expressions).

#### 7. `restore-ternary`
- **Source**: `packages/core/transforms/restore-ternary.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Converts statement-level `cond ? a : b;` and assignment-RHS `x = cond ? a : b;` into explicit `if (cond) { ... } else { ... }` blocks.
- **Before / After**:
  ```js
  // Before
  x = n > 0 ? n : -n;
  // After
  if (n > 0) { x = n; } else { x = -n; }
  ```
- **Skip / Guard**: Only matches `ExpressionStatement` with a root `ConditionalExpression` or an `AssignmentExpression` whose RHS is a `ConditionalExpression`.

#### 8. `restore-sequence`
- **Source**: `packages/core/transforms/restore-sequence.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**:
  - `splitDeclarations` (`boolean`, default `true`): Set to `false` to split only comma `SequenceExpression` statements and leave multi-declarator `var a = 1, b = 2;` untouched.
- **What it does**: Splits comma-separated expression statements (`a(), b();`) and multi-declarator variable declarations (`var a = 1, b = 2;`) into individual statements.
- **Before / After**:
  ```js
  // Before
  var a = 1, b = 2;
  f(a), g(b);
  // After
  var a = 1;
  var b = 2;
  f(a);
  g(b);
  ```
- **Skip / Guard**: Never splits `VariableDeclaration` inside `ForStatement.init`, `ForInStatement.left`, or `ForOfStatement.left`.

#### 9. `normalize-block`
- **Source**: `packages/core/transforms/normalize-block.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Wraps single-statement bodies of `IfStatement` (both arms, keeping `else if` intact), `WhileStatement`, `ForInStatement`, and `ForStatement` in `BlockStatement`. For `for (var a = 1, b = 2; ...)`, hoists all declarators except the last one before the loop.
- **Before / After**:
  ```js
  // Before
  for (var a = 0, i = 0; i < 3; i++) a += i;
  // After
  var a = 0;
  for (var i = 0; i < 3; i++) {
    a += i;
  }
  ```
- **Skip / Guard**: Run **after** `packed-switch` / `simple-switch` `recover-control-flow` so the dispatcher's `for (var state = ..., tmp1, ...; ...)` init is not split before recognition.

#### 10. `restore-return`
- **Source**: `packages/core/transforms/restore-return.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Unfolds `return (a(), b());`, `return c ? x : y;`, and `return prefix + (c ? x : y);` into sequential statements + explicit `if`/`else` returns.
- **Before / After**:
  ```js
  // Before
  return (log(x), x > 0 ? x : 0);
  // After
  log(x);
  if (x > 0) { return x; } else { return 0; }
  ```
- **Skip / Guard**: For `return lhs <op> (c ? x : y)`, only unfolds when `lhs` is pure (literal or identifier) or does not duplicate side-effectful evaluation; preserves evaluation order for sequences.

---

### Group C: Object-Dictionary Helpers (2)

#### 11. `collect-junk-dict`
- **Source**: `packages/core/transforms/collect-junk-dict.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Read-only scan that records recognized helper dictionaries (`var _0xd = { k: "str", add: function(a, b) { return a + b; } }`) into `ctx.junkDicts`. Does not mutate AST.
- **Before / After**: Populates `ctx.junkDicts["_0xd"]` for downstream inspection (`collect` only; `inline-junk-dict` performs rewriting independently by scope binding).
- **Skip / Guard**: Requires every property in the object literal to be a string/numeric/boolean literal or a single-`return` wrapper function (binary, logical, unary, or call forwarding).

#### 12. `inline-junk-dict`
- **Source**: `packages/core/transforms/inline-junk-dict.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Resolves helper dictionaries **per Babel scope binding** (so identically named dicts in sibling functions never collide). Inlines literal member lookups (`_0xd["sep"]` → `"-"`) and arbitrary-arity wrapper calls (`_0xd["add"](x, y)` → `x + y`, `_0xd["call"](fn, a, b)` → `fn(a, b)`). Deletes the dictionary declaration once every reference has been inlined.
- **Before / After**:
  ```js
  // Before
  var _0xd = { add: function (a, b) { return a + b; }, sep: "-" };
  var s = _0xd["add"](x, 1) + _0xd["sep"];
  // After
  var s = x + 1 + "-";
  ```
- **Skip / Guard**: Refuses to inline if the binding is reassigned (`!binding.constant`), if the dict escapes (passed as argument, returned, assigned to another var/property), or if any access uses a dynamic computed key (`_0xd[k]`).

---

### Group D: Control-Flow Recovery (3)

#### 13. `recover-control-flow`
- **Source**: `packages/core/transforms/recover-control-flow.js` · **Idempotent**: `false` · **`detect()`**: Yes (returns `{ strategy, dispatchers }` for the first matching strategy, or `null`)
- **Options**:
  - `strategy` (`'packed-switch' | 'opcode-array' | 'simple-switch'`, default `'packed-switch'`)
  - `structure` (`'flat' | 'reloop'`, default `'flat'`)
  - `propagate` (`boolean`, default `false`): Full-path CFG constant propagation (`const-prop.js`) to pin dynamic property accesses `o[k]` → `o["prop"]`
  - `rename` (`boolean`, default `false`): Reaching-definition web splitting (`live-range.js`) to split reused short `var` names into `x_1`, `x_2`, ...
  - `opcodeTable` (`string | number[][]`, optional): External pure-JSON 2D array path (resolved relative to `ctx.config.dir`) or inline array for `opcode-array`
- **Before / After**:
  ```js
  // Before (simple-switch)
  var s = "A", r = 0;
  for (; s !== "END";) {
    switch (s) {
      case "A": r = 1; s = "B"; break;
      case "B": r += 2; s = "END"; break;
    }
  }
  // After (strategy: "simple-switch", structure: "reloop")
  var s = "A", r = 0;
  r = 1;
  r += 2;
  ```
- **Skip / Guard**: Skips any dispatcher whose entry states cannot be statically enumerated, whose selector/leaf cannot be decoded, whose transitions are non-static, or whose family `guard()` rejects it. If `reloop()` encounters an unsupported construct it throws `BailError` and cleanly falls back to `emitFlatMachine(cfg)`. Preserves all sibling declarators from `for-init` so local `var`s never leak as implicit globals.

#### 14. `simplify-control-flow`
- **Source**: `packages/core/transforms/simplify-control-flow.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Runs 5 semantics-preserving structural cleanups: (1) dead-code elimination after `return`/`throw`/`break`/`continue`; (2) empty-arm `if` simplification (`if (c) {} else { B }` → `if (!c) { B }`, empty `else` removal, both-empty removal when test is pure); (3) `while (true) { if (c) break; REST }` → `while (!c) { REST }`; (4) redundant trailing `continue`; (5) unreferenced label removal and redundant label omission on innermost loops.
- **Before / After**:
  ```js
  // Before
  while (true) { if (i >= n) { break; } sum += i; i++; }
  // After
  while (!(i >= n)) { sum += i; i++; }
  ```
- **Skip / Guard**: Deeply scans unreachable statements to preserve hoisted `var`/`function` declarations; refuses `while(true)` condition hoisting if the body introduces block-scoped shadowing bindings (`let`/`const`/`class`); wraps `<`/`<=`/`>`/`>=` negations in `!(...)` to stay `NaN`-safe; never deletes self-referencing `L: break L`.

#### 15. `recover-if-else`
- **Source**: `packages/core/transforms/recover-if-else.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Folds labeled-block break scaffolding (`L: { pre; if (!c) { break L; } tail; }`) emitted by Relooper or obfuscators back into nested `if`/`else`.
- **Before / After**:
  ```js
  // Before
  _$L0: { x = 1; if (!ok) { break _$L0; } y = 2; }
  // After
  x = 1;
  if (ok) { y = 2; }
  ```
- **Skip / Guard**: Only transforms non-loop labeled blocks with **exactly one** `break L` where no enclosing ancestor layer between the `if` and `L` has trailing statements (preventing miscompiles when an outer condition is false).

---

### Group E: Charcode & Straight-Line Dataflow (3)

#### 16. `decode-charcode-loop`
- **Source**: `packages/core/transforms/decode-charcode-loop.js` · **Idempotent**: `false` · **`detect()`**: No
- **Options**: None
- **What it does**: Matches `while (idx < src.length) { tmp = <pureIntOp>(src.charCodeAt(idx)); acc += String.fromCharCode(tmp); idx++; }`, executes the exact original loop inside `node:vm`, and replaces the loop with `acc = "<decoded>"; idx = <len>; tmp = <lastCode>;`.
- **Before / After**:
  ```js
  // Before
  src = "nglqiw"; prefix = ""; idx = 0;
  while (idx < src.length) { tmp = 34 ^ src.charCodeAt(idx); prefix += String.fromCharCode(tmp); idx++; }
  // After
  src = "nglqiw"; prefix = "LENSKU"; idx = 6; tmp = 85;
  ```
- **Skip / Guard**: Only `while` (not `for`); `tmp` RHS must consist purely of `src.charCodeAt(idx)`, numeric literals, and integer operators; `idx` step must be `++` / `+= 1` / `= idx + 1`; requires clean literal init (`src = "..."`, `acc = ""`, `idx = 0`) in the same block with no intermediate writes; global `String` must not be shadowed; requires either zero closure writes to `{src, acc, idx}` OR zero intervening function calls between init and loop.

#### 17. `fold-string-concat`
- **Source**: `packages/core/transforms/fold-string-concat.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Folds straight-line fragmented string assignments (`x = "v1"; other = 1; x += "-"; x += "ok";` → `x = "v1-ok"; other = 1;`) and simplifies `x = x.split("").reverse().join("")` (code-unit reversal, preserving surrogate-pair semantics).
- **Before / After**:
  ```js
  // Before
  tag = "v1"; step = 1; tag += "-"; step = 2; tag += "ok";
  // After
  tag = "v1-ok"; step = 1; step = 2;
  ```
- **Skip / Guard**: Governed by `src/utils/dataflow.js`: local `var` only, zero closure references, non-opaque scope (no `with`/`eval`; formal params blocked if `arguments` is used), stops at statements mentioning `x` or escaping jumps (`break`/`continue`/`return`/`throw`), and checks exception observability inside `try`/`catch`/`finally`.

#### 18. `drop-dead-store`
- **Source**: `packages/core/transforms/drop-dead-store.js` · **Idempotent**: `true` · **`detect()`**: No
- **Options**: None
- **What it does**: Removes pure literal assignment statements (`junk = "unused";`) that are unconditionally overwritten (`junk = "live";`) before any observable read.
- **Before / After**:
  ```js
  // Before
  junk = "discarded-literal";
  junk = "live-" + code;
  // After
  junk = "live-" + code;
  ```
- **Skip / Guard**: Only deletes assignment statements (never `var` declarations); requires the overwriting RHS itself cannot throw (otherwise the old value stays live on the exception path) and all `dataflow.js` safety guards hold.

---

## 4. The 3 `DispatcherShape` Strategies

### 1. `packed-switch` (`packages/core/src/utils/control-flow.js`)
- **Shape**: `for (var state = <init>, ...; void 0 !== state;)` (or `state !== <end>`) with bit-sliced selector declarations (`var u = 31 & p, j = 31 & p >> 5, x = 31 & p >> 10;`) and nested `switch` statements.
- **Supported variants**: Transparent `function () { ... }.apply(this, arguments)` IIFE wrappers, single-selector ternary dispatch chains (`0 === x ? (...) : 1 === x ? (...) : void 0`), single-level array return forwarding (`return [E]` + `if (v) return v[0]`), `state = void 0` loop exit, and call-site multi-entry recovery (`f(N)`, `f.call(this, N)`, `f.apply(this, [N].concat(...))`).
- **Key options**: `structure: 'reloop' | 'flat'`, `propagate: true` (pins fragmented property keys on the CFG), `rename: true` (splits reused variable webs).
- **Limitations**: Rejects wrapper IIFEs with formal parameters or non-`.apply(this, arguments)` calls, multi-element or multi-level `[0]` return projections, non-literal entry arguments, or blocks that read selector variables directly.

### 2. `opcode-array` (`packages/core/src/utils/opcode-array.js`)
- **Shape**: `while (1)` / `for (;;)` executing `op = arr[pc++]` followed by a binary-search, arithmetic-interval (`6 < 3 + op && op - 27 < -19`), or equality-chain `if` tree.
- **Bytecode sources**: Inline numeric literal array, 2D literal table (`arr = TABLE[k]`), parameter-passed 2D table (traced back to call sites), or external pure-JSON 2D array via `options.opcodeTable` / CLI `--opcode-table <path>`.
- **Transitions & entries**: Relative (`pc += k`), absolute (`pc = N`), out-of-range halt (`nextPc >= arr.length`), direct calls `F(N)`, and trampoline wrappers (`var z = [N]; Array.prototype.push.apply(z, arguments); return F.apply(this, z)` with safety check that `z[0]` is never mutated).
- **Limitations**: Requires `pre-normalize` (`restore-ternary`, `restore-sequence`, `normalize-block`) if conditional jumps inside leaves are written as ternaries (`cond ? (pc += -2) : 0`); conservatively skips if the table is populated at runtime and no `opcodeTable` is supplied.

### 3. `simple-switch` (`packages/core/src/utils/simple-switch.js`)
- **Shape**: `var s = "INIT"; for (; s !== "END";) { switch (s) { case "INIT": ...; s = "NEXT"; break; } }` (also accepts `while (s !== end)` and numeric state labels).
- **Design**: Maps string states bijectively to integer IDs inside the shape so `buildCFG`, `reloop`, `const-prop`, and `live-range` work unchanged.
- **Limitations**: Loop body must contain only the `switch` statement (no extra statements before `switch`) and `for`-init must be empty (distinguishing it from `packed-switch`); conservatively skips dispatchers with conditional exit transitions (one arm jumping to a live state and the other directly to the stop literal).

---

## 5. Explicit Wave 1 Non-Goals & Unsupported Patterns

Lensku AST prefers honest boundaries over fragile heuristics. The following obfuscation classes are **out of scope for Wave 1**:

1. **Scope-local multi-layer string decoders**: Scripts that redefine independent string/arithmetic decoder helpers inside dozens of nested function scopes (instead of a top-level string-array cluster), where purity checks must prove each local decoder does not depend on mutable closure or environment state.
2. **Custom stack/register JavaScript VMs (bytecode interpreters)**: While the fetch loop (`op = bytecode[ip++]`) looks superficially like `opcode-array`, VM handlers operate on an explicit operand stack, constant pool, and virtual scope rather than CFG transitions. Lifting a custom VM requires per-VM instruction-set decoding and disassembly, which is not part of the generic Wave 1 pipeline.
3. **Pure identifier renaming / minification (no structural obfuscation)**: When control flow and strings are already plain JS and only identifier names are mangled (`_0x1a2b`), there is no structural obfuscation to invert—original business variable names cannot be recovered statically (`rename: true` only separates reused live ranges to improve readability).
4. **Runtime-generated second-stage payloads (`eval` / `new Function`)**: For self-decoding loaders that assemble and `eval()` a second script at runtime, Lensku AST statically recovers the loader itself; it does not intercept or execute runtime-evaluated stages automatically.
5. **Untrusted-code security sandboxing**: Built-in `node:vm` evaluation is strictly for bounded computation on trusted or container-isolated inputs (see [`SECURITY.md`](../SECURITY.md)).
