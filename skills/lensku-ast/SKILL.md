---
name: lensku-ast
description: Deobfuscate JavaScript files or piped snippets using Lensku AST (Apache-2.0 Babel AST pipeline with string-array decoding, control-flow unflattening, declarative recipes, and node:vm equivalence verification).
---

# Lensku AST Skill

Use this skill whenever the user wants to inspect, deobfuscate, simplify control flow, or verify semantic equivalence of obfuscated JavaScript using **Lensku AST** (`milesqi88/lensku-ast`).

## 0. Deep Technical Reference

Read `docs/ai-reference.md` (or fetch `https://lensku.com/llms/ast.txt`) whenever you need exact transform options, safety bailout rules, `DispatcherShape` details, or `--json` output schemas.

## 1. Standard 3-Step Agent Loop (Always Use `--json`)

```bash
# Step 1: Profile obfuscation patterns
npx lensku-ast profile <input.js> --json

# Step 2: Zero-config deobfuscate (file or piped stdin "-")
npx lensku-ast deobfuscate <input.js> -o <output.clean.js> --save-recipe <recipe-dir> --json
echo "<js-snippet>" | npx lensku-ast deobfuscate - --json

# Step 3: Verify behavioral equivalence in node:vm
npx lensku-ast verify <input.js> <output.clean.js> -c "<testCall1>" -c "<testCall2>" --json
```

## 2. Iterative Recipe Tuning

If auto-planned passes need tuning:
1. Edit `<recipe-dir>/pipeline.json` (use `npx lensku-ast list --json` to discover available transforms and flags like `--flat`, `--rename`, `--no-propagate`, `--opcode-table`).
2. Replay deterministically: `npx lensku-ast run <recipe-dir> --json`.
3. Inspect snapshot deltas: `npx lensku-ast diff <recipe-dir> --stat --json`.

## 3. Verification

```bash
npm run typecheck && npm test && npm run verify:local
```
