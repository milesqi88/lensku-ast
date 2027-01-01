# Lensku AST — AI Agent Technical Reference

> Canonical single-file reference for LLMs & coding agents (`https://lensku.com/llms/ast.txt`).
> Repository: `https://github.com/milesqi88/lensku-ast` · Website: `https://lensku.com/ast/` · License: Apache-2.0 (`LICENSE` + `NOTICE`) · Runtime: Node.js >= 20 (ESM).

---

## 1. Capability & Security Boundaries

### Supported (Wave 1)
- Declarative AST deobfuscation pipelines (`pipeline.json`) with source-level numbered snapshots, shared-AST `fixpoint` groups, and custom `ns:name` transforms.
- Top-level string-array clusters (`fn-wrapped` getter function + `bare-var` top-level array with keyed decoder), rotation/shuffle IIFEs, automatic alias propagation, and dead-cluster DCE.
- Object-dictionary junk helper inlining (scope-bound literals & arbitrary-arity wrapper functions).
- Syntax normalization (hex/unicode escapes, `!![]`/`+[]` folding, statement logical/ternary/sequence/return/block expansion).
- Control-flow flattening recovery across 3 `DispatcherShape` families (`packed-switch`, `opcode-array`, `simple-switch`) via generic CFG BFS + Relooper (supports irreducible multi-entry cycles via `__label__`, bails cleanly to `flat` on unresolvable transitions), plus CFG constant propagation (`propagate`) and live-range web variable splitting (`rename`).
- Straight-line dataflow recovery: `while` `charCodeAt`/`fromCharCode` decode loops, fragmented `+=` concat + `.split("").reverse().join("")`, dead literal stores, single-break labeled-block `if`/`else` recovery.
- Read-only abstract interpretation (`interpret`) along state graphs without AST mutation (with taint invalidation on unmodeled calls).
- Differential executable equivalence verification (`verify` / `verifyEquivalence`) in dual isolated `node:vm` realms + zero-dependency Myers unified diff (`diff` / `unifiedDiff`).

### Explicit Non-Goals (Do Not Force-Fit)
- **Scope-local multi-layer string decoders** (independent decoders redefined across many nested scopes).
- **Custom stack/register JS bytecode VMs** (handlers manipulating an operand stack/constant pool rather than CFG transitions).
- **Pure identifier renaming / minification** (no structural obfuscation; original names cannot be recovered statically).
- **Runtime-generated second-stage `eval`/`Function` payloads** (statically recovers the loader only; does not intercept runtime-evaluated stages).
- **Untrusted malware sandboxing**: `node:vm` is NOT a security boundary (`SECURITY.md`). Analyze untrusted inputs only inside a network-isolated container/microVM with no secrets in env.

---

## 2. Standard 4-Step Agent Iteration Loop

Always pass `--json`. Never hand-edit obfuscated JS with regexes when a declarative recipe works.

```bash
# Step 1: Static reconnaissance (read-only)
npx lensku-ast profile <input.js> --json

# Step 2: Zero-config auto-planned deobfuscation + materialize editable recipe & snapshots
npx lensku-ast deobfuscate <input.js> -o <out.clean.js> --save-recipe <work-dir> --json
# Or pipe snippet via stdin ("-"):
echo '<js-snippet>' | npx lensku-ast deobfuscate - --json

# Step 3: Differential executable equivalence gate (exit 0 = equivalent, exit 1 = mismatch)
npx lensku-ast verify <work-dir> -c "<call1>" -c "<call2>" --json
# Add --env <shim.js> if script needs browser globals; add --fresh if calls mutate module state.

# Step 4: Tune declaratively (only if probes remain or verify/readability needs adjustment)
npx lensku-ast diff <work-dir> --stat --json          # locate active/no-op steps
npx lensku-ast diff <work-dir> <step> --json          # inspect exact unified diff of step N
# Edit <work-dir>/pipeline.json -> replay -> re-verify:
npx lensku-ast run <work-dir> --json
npx lensku-ast verify <work-dir> -c "<call1>" -c "<call2>" --json
```

---

## 3. Symptom → Probe → Transform / Action Decision Table

| Observed Symptom in Input | Probe Hit (`profile --json`) | Action / Transform(s) | Critical Ordering / Guard |
|---|---|---|---|
| `\xNN`, `\uNNNN`, `0xNN` literals | *(always safe)* | `normalize-string-literal` | Run first |
| Large string array + decoder + shuffle IIFE | `string-array-cluster` | `normalize-string-literal` → `resolve-decoder-aliases` → `decode-string-array` → `drop-decoder-cluster` | Must run BEFORE syntax normalization; `drop-decoder-cluster` keeps cluster if any dynamic call remains |
| `var D = { k: "s", f: (a,b)=>a+b }` | `junk-dict` | `collect-junk-dict` → `inline-junk-dict` (inside `normalize` fixpoint group) | Skips reassigned/escaped/dynamic-key dicts |
| `for (var p=...; void 0!==p;)` + bit-sliced `31 & p` + nested `switch`/IIFE/ternary | `switch-flattening` + strategy `packed-switch` | `recover-control-flow` (`strategy:"packed-switch"`, `structure:"reloop"`, `propagate:true`, optional `rename:true`) | Must run BEFORE `normalize-block` (preserves `for`-init declarators) |
| `while(1){ op=arr[pc++]; if(op<...) ... pc+=k }` | `binary-search-dispatch` / `counter-dispatch-loop` + strategy `opcode-array` | `pre-normalize` (`restore-ternary`, `restore-sequence`, `normalize-block`) → `recover-control-flow` (`strategy:"opcode-array"`, `structure:"reloop"`) | Pass `--opcode-table <json>` / `options.opcodeTable` if table is populated outside source |
| `for (; s!=="END";) switch(s)` | `switch-flattening` + strategy `simple-switch` | `recover-control-flow` (`strategy:"simple-switch"`, `structure:"reloop"`) | Must run BEFORE `normalize-block`; skips conditional exits |
| Statement `a && b`, `c ? a : b`, `a(), b()`, `!![]`, `+[]` | `statement-folding` | Shared-AST `fixpoint` group: `constant-fold`, `normalize-logical`, `restore-ternary`, `restore-return`, `restore-sequence`, `normalize-block` | Group fixpoint resolves cross-pass work |
| `while (i < s.length) { t = op(s.charCodeAt(i)); acc += String.fromCharCode(t); i++; }` | `charcode-decoder-fn` | `decode-charcode-loop` | Run after control-flow + normalize expose straight-line inits |
| `x = "a"; ...; x += "b";` or `x.split("").reverse().join("")` | *(none)* | `fold-string-concat` | Local `var` only; stops on closures/opaque scopes/escaping jumps |
| `x = "unused"; x = "real";` | *(none)* | `drop-dead-store` | Local `var` only; skips if overwriting RHS can throw |
| `L: { pre; if (!c) break L; tail; }` / `while(true){ if(c) break; ... }` | *(post-reloop)* | Fixpoint group: `simplify-control-flow`, `recover-if-else` | Run last |
| Relooper emits `relooper bail(...), fallback to flat` | *(log)* | Keep `flat` output or pass `--flat` | Safe verified fallback; do not force rewrite |
| Huge state machine; only need constants/reads from 1 entry | *(any CFG)* | Use programmatic `interpret(entry, { stateVar, blockOf, assume })` | Zero AST mutation; auto-taints objects entering unmodeled calls |

---

## 4. Compact Reference Dictionary

### 4.1 All 7 Static Probes (`packages/core/probes/index.js`)
| Name | Detects |
|---|---|
| `string-array-cluster` | Top-level array (>=20 items, >80% strings) + `fn-wrapped` or `bare-var` decoder + optional rotation IIFE |
| `junk-dict` | Object-literal variable declarations containing only pure literals / single-`return` wrapper functions |
| `counter-dispatch-loop` | 2-stmt loop body `[X++ \| X=..., if(...)]` with numeric comparison tree depth `>= 2` on `X` |
| `switch-flattening` | `SwitchStatement` with `Identifier` discriminant inside `while`/`for`/`do-while` |
| `binary-search-dispatch` | Nested `IfStatement` numeric comparison tree depth `>= 3` on one identifier |
| `charcode-decoder-fn` | Function referencing both `charCodeAt` and `fromCharCode` |
| `statement-folding` | Statement-position `ConditionalExpression`, `SequenceExpression`, `LogicalExpression`, or `AssignmentExpression` with ternary RHS |

### 4.2 All 18 Built-In Transforms (`packages/core/transforms/*.js`)
| `use` Name | Cat | Idem | `detect` | Options (Type / Default) | Conservative Skip / Guard |
|---|---|---|---|---|---|
| `normalize-string-literal` | string-array | `true` | no | — | Only strips `\x`/`\u`/`0x`/`0o`/`0b` raw `extra` |
| `resolve-decoder-aliases` | string-array | `true` | yes | `seed?: string` | No AST mutation; writes `ctx.decoderNames` |
| `decode-string-array` | string-array | `false` | yes | `decoder?: string` | Literal args only; compact gen for `bare-var`; timeout `8000`ms; skips throws/non-strings |
| `drop-decoder-cluster` | string-array | `true` | yes | — | Preserves entire cluster if any external ref remains |
| `constant-fold` | normalize | `true` | no | — | Skips `-N` self-fold, `NaN`, `±Infinity`, non-primitives |
| `normalize-logical` | normalize | `true` | no | — | Statement-position `&&`/`||` only |
| `restore-ternary` | normalize | `true` | no | — | Statement ternary & assignment-RHS ternary only |
| `restore-sequence` | normalize | `true` | no | `splitDeclarations?: boolean` (`true`) | Never splits `for`/`for-in`/`for-of` loop headers |
| `normalize-block` | normalize | `true` | no | — | Hoists extra `for`-init vars; run AFTER `packed-switch`/`simple-switch` |
| `restore-return` | normalize | `true` | no | — | Unfolds sequence, ternary, and pure-LHS binary-ternary returns |
| `collect-junk-dict` | junk-dict | `true` | no | — | Read-only; populates `ctx.junkDicts` |
| `inline-junk-dict` | junk-dict | `true` | no | — | Scope-bound; skips mutated, escaped, or dynamic-key dicts |
| `recover-control-flow` | control-flow | `false` | yes | `strategy?: 'packed-switch'\|'opcode-array'\|'simple-switch'` (`'packed-switch'`), `structure?: 'flat'\|'reloop'` (`'flat'`), `propagate?: boolean` (`false`), `rename?: boolean` (`false`), `opcodeTable?: string\|number[][]` | Skips non-enumerable entries / non-static edges; `reloop` bails via `BailError` to `flat`; preserves `for`-init sibling vars |
| `simplify-control-flow` | control-flow | `true` | no | — | Hoisting-safe DCE; `NaN`-safe `!(a<b)`; skips `while` hoist on block-scoped shadowing; preserves self-ref `L: break L` |
| `recover-if-else` | control-flow | `true` | no | — | Non-loop labeled blocks with exactly 1 `break L` and no outer trailing stmts |
| `decode-charcode-loop` | dataflow | `false` | no | — | `while` only; pure int `charCodeAt` op; clean same-block literal inits; unshadowed `String`; no closure writes OR no intervening calls; preserves `acc`/`idx`/`tmp` |
| `fold-string-concat` | dataflow | `true` | no | — | `dataflow.js`: local `var`, no closures, non-opaque scope, safe throw/jump boundaries; UTF-16 code-unit reverse |
| `drop-dead-store` | dataflow | `true` | no | — | Assignment stmts only (not `var` decls); skips if overwriting RHS may throw |

### 4.3 All 3 `DispatcherShape` Strategies (`packages/core/src/utils/`)
| Strategy | Node Types | Carrier & Dispatch | Transitions & Entries |
|---|---|---|---|
| `packed-switch` | `ForStatement` | Bit-sliced integer; nested `switch` + optional no-param `.apply(this, arguments)` IIFE wrappers + single-selector ternary chains + single `[0]` array `return` protocol | Absolute assignments + `void 0` exit; direct/`.call`/`.apply(this,[N].concat(...))` multi-entry recovery |
| `opcode-array` | `WhileStatement`, `ForStatement` | `pc` index; `op = arr[pc++]` + binary/interval/equality `if`-tree; inline/2D/param-passed/external JSON `opcodeTable` | Relative `pc += k` (normalized to abs), absolute `pc = N`, out-of-range halt; direct & `[N]+push.apply` trampoline entries |
| `simple-switch` | `ForStatement`, `WhileStatement` | String or numeric label; body is single `switch(state)`, empty `for`-init | Literal state assignments or `return`; string states bijectively mapped to ints internally |

---

## 5. Exact CLI Commands & `--json` Schemas

Entrypoint: `npx lensku-ast <cmd>` (`packages/cli/lensku-ast.js`). Env vars: `LENSKU_AST_SANDBOX_TIMEOUT` (default `5000` ms), `LENSKU_AST_FULL_TEST`.

| Command | Flags | `--json` Top-Level Schema |
|---|---|---|
| `list` | `--json` | `{ transforms: TransformMeta[], strategies: StrategyMeta[] }` |
| `profile <file\|dir>` | `--json` | `{ target, bytes, probes[], strategies[], targetedTransforms[], generalTransforms[], recommendedRecipe }` |
| `deobfuscate <file\|->` (aliases `deobf`, `auto`) | `-o/--out <file>`, `--save-recipe <dir>`, `--flat`, `--rename`, `--no-propagate`, `--opcode-table <path>`, `-v/--verbose`, `-q/--quiet`, `--json` | `{ input, output, savedRecipeDir, bytesBefore, bytesAfter, steps[], probesBefore[], probesAfter[], strategies[], recipe, code? (when no -o), logs[] }` |
| `init <file>` | `-o/--out <dir>`, `--force`, `--flat`, `--rename`, `--no-propagate`, `--opcode-table <path>`, `--json` | `{ recipeDir, recipePath, inputPath, probes[], strategies[], recipe }` |
| `run <recipe-dir>` | `-v/--verbose`, `--json` | `{ name, recipeDir, snapshotsDir, bytesBefore, bytesAfter, steps[], probesBefore[], probesAfter[], expectedMatch, logs[] }` |
| `diff <recipe-dir> [step\|a..b]` | `-U/--context <n>`, `--stat`, `--json` | With `--stat` & no selector: `{ recipeDir, steps: [{ from, to, index, label, hasDiff, additions, deletions }] }`; else `{ recipeDir, before, after, hasDiff, additions, deletions, hunks, text }` |
| `diff <fileA> <fileB>` | `-U/--context <n>`, `--stat`, `--json` | `{ before, after, hasDiff, additions, deletions, hunks, text }` |
| `verify <orig> <rec>` or `verify <recipe-dir>` | `-c/--call <expr>` (repeatable), `--calls-file <file>`, `-g/--global <name>` (repeatable), `--env <file>`, `--fresh`, `--timeout <ms>`, `--json` | `{ original, recovered, env, ok, timeout, load: { ok, original, recovered }, cases: [{ expr, match, original, recovered }], globals: [{ name, match, original, recovered }], summary: { passed, failed, total } }` (exit `0` if `ok`, `1` otherwise) |

---

## 6. `pipeline.json` Schema & Custom Transforms

```json
{
  "name": "recipe-name",
  "input": "input/source.obf.js",
  "expected": "expected.js",
  "config": {},
  "steps": [
    { "use": "decode-string-array", "options": { "decoder": "_0xdec" } },
    {
      "label": "normalize",
      "repeat": "fixpoint",
      "group": [
        { "use": "constant-fold" },
        { "use": "restore-ternary" },
        { "use": "restore-sequence" },
        { "use": "normalize-block" }
      ]
    },
    { "use": "custom:my-pass", "disabled": false }
  ]
}
```

- **Step fields**: `use` (`string`), `options?` (`object`), `repeat?` (`"fixpoint" | number`), `disabled?` (`boolean`).
- **Group fields**: `label?` (`string`), `repeat?` (`"fixpoint" | number`, max 50 rounds), `group` (`RecipeUseStep[]`), `disabled?` (`boolean`).
- **Custom namespaced transforms**: `"use": "ns:local"` auto-loads `<recipe-dir>/transforms/<local>.js` (default export `{ name, description, idempotent?, detect?(ast, ctx), run(ast, ctx, options) -> { changed, note? } }`).

---

## 7. Programmatic API (`import ... from 'lensku-ast'`)

Exports from `packages/core/index.js`:
- `Pipeline`, `Registry`, `validateTransform`, `createContext`, `createRegistry`, `builtinTransforms`
- `parseCode`, `generateCode`, `normalizeCode`
- `probes`, `runProbes`
- `planRecipe`, `profileCode`, `detectControlFlowStrategies`
- `verifyEquivalence`, `canonicalizeValue`, `unifiedDiff`
- `CATEGORY_LABELS`, `TRANSFORM_CATALOG`, `TRANSFORM_META_MAP`, `DISPATCHER_STRATEGIES`
- `interpret`, `describeValue`, `K`, `UNK`, `NESTR`

```js
import { Pipeline, createContext, createRegistry, planRecipe, verifyEquivalence } from 'lensku-ast';

const { recipe } = planRecipe(rawCode);
const pipe = new Pipeline({ registry: createRegistry(), context: createContext({ logger: () => {} }) });
pipe.load(rawCode).run(recipe);
const check = verifyEquivalence(rawCode, pipe.code, { calls: ['fn(1)', 'fn(2)'], freshContextPerCall: true });
```

### Verification Commands (Repository Development)
```bash
npm run typecheck && npm test && npm run verify:local
```
