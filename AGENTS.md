# AGENTS.md — Lensku AST

Operational contract for AI coding agents (Claude Code, Codex, Antigravity, Cursor) working in or using `milesqi88/lensku-ast`.

## 0. Complete Single-File AI Reference

- Local: [`docs/ai-reference.md`](docs/ai-reference.md)
- Online (plain text): `https://lensku.com/llms/ast.txt`
- Human deep docs (EN + ZH): [`docs/README.md`](docs/README.md) (`architecture`, `obfuscation-and-transforms`, `cli-and-recipes`)

## 1. Quick Commands (Every Subcommand Supports `--json`)

Requires **Node.js >= 20** (`npm install` once for Babel dependencies).

```bash
# List all built-in transforms and DispatcherShape strategies
npx lensku-ast list --json

# Inspect obfuscation patterns & recommended transforms
npx lensku-ast profile examples/local-verify/02-packed-switch-cfg.obf.js --json

# Zero-config auto-planned deobfuscation (file or stdin "-")
npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js -o /tmp/clean.js --json
echo 'function f(x){ return ![] ? 1 : x + (+[]); }' | npx lensku-ast deobfuscate - --json

# Generate, replay, diff, and verify an editable recipe
npx lensku-ast init target.obf.js -o ./work-recipe --json
npx lensku-ast run ./work-recipe --json
npx lensku-ast diff ./work-recipe --stat --json
npx lensku-ast verify ./work-recipe --call "fn(1)" --json
```

## 2. Recommended AI Agent Workflow

1. **Profile first**: Run `npx lensku-ast profile <file> --json` to see which obfuscation patterns and DispatcherShape strategies matched.
2. **Try zero-config**: Run `npx lensku-ast deobfuscate <file> -o <out.js> --save-recipe <dir> --json` to inspect `bytesBefore`, `bytesAfter`, `probesBefore`, `probesAfter`, and numbered snapshots.
3. **Verify equivalence**: Always verify recovered behavior with `npx lensku-ast verify <orig.js> <out.js> -c "<expr>" --json` before trusting the output.
4. **Fine-tune declaratively**: Edit `<dir>/pipeline.json` and re-run `npx lensku-ast run <dir> --json` instead of ad-hoc regex edits.

## 3. Repository Map

- `packages/cli/lensku-ast.js` — Full CLI (`list`, `profile`, `deobfuscate`/`deobf`/`auto`, `init`, `run`, `diff`, `verify`)
- `packages/core/` — Generic AST Pipeline, Babel transforms, CFG/Relooper structurer, `DispatcherShape` strategies, `node:vm` equivalence verifier
- `examples/local-verify/` — 4 self-contained synthetic obfuscated samples + `verify.mjs`
- `test/` — Comprehensive `node:test` regression & fuzz suites
- `types.d.ts` — TypeScript definitions checked via `npm run typecheck`

## 4. Verification & Boundaries

- Run `npm run typecheck && npm test && npm run verify:local` after any code change.
- Never commit proprietary third-party target bundles or live-site recipes.
- Public license is **Apache License 2.0** (`LICENSE` + `NOTICE`); third-party Babel dependencies keep their own licenses (`THIRD_PARTY_NOTICES.md`).

## 5. Lensku Ecosystem Handoff

- Need to capture dynamic `eval`/loaded scripts from a real browser first? → Use `milesqi88/lensku-lab`
- Ready to run the deobfuscated script offline in an emulated Node.js browser environment? → Use `milesqi88/lensku-runtime`
- Need multi-profile Chromium automation + MCP? → Use `milesqi88/lensku-browser`
