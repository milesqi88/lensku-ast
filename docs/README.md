# Lensku AST Documentation

Welcome to the technical documentation for **Lensku AST** (`milesqi88/lensku-ast`, Apache License 2.0) — a generic JavaScript AST deobfuscation, control-flow recovery, and executable equivalence verification toolkit built for human engineers and AI coding agents.

---

## Deep Technical Guides (EN & 中文)

| Topic | English (Canonical) | 简体中文 | Scope |
|---|---|---|---|
| **Architecture & Design** | [`architecture.md`](architecture.md) | [`architecture.zh-CN.md`](architecture.zh-CN.md) | Human/AI collaborative workflow, 6-layer architecture, `DispatcherShape` boundary, Relooper & irreducible CFGs, `interpret.js` read-only analysis, conservative safety guards, `node:vm` verification & security boundaries |
| **Obfuscation Patterns & 18 Transforms** | [`obfuscation-and-transforms.md`](obfuscation-and-transforms.md) | [`obfuscation-and-transforms.zh-CN.md`](obfuscation-and-transforms.zh-CN.md) | Pattern → Probe → Transform lookup matrix, all 7 static probes, all 18 built-in transforms with options & Before/After examples, 3 `DispatcherShape` strategies, and explicit Wave 1 non-goals |
| **CLI, Recipes & Troubleshooting** | [`cli-and-recipes.md`](cli-and-recipes.md) | [`cli-and-recipes.zh-CN.md`](cli-and-recipes.zh-CN.md) | Complete CLI reference (all 7 subcommands, stdin `-`, `--json` schemas), declarative `pipeline.json` authoring, snapshot diffing, `verify` differential testing, and bailout troubleshooting |

---

## AI Agent Reference (Single-File)

- [`ai-reference.md`](ai-reference.md) — High-density, zero-fluff English reference designed for LLMs and AI coding agents (capability boundaries, symptom → transform decision table, compact 18-transform / 7-probe / 3-strategy parameter dictionary, exact CLI `--json` schemas, and the 4-step Agent verification loop).

---

## Quickstart & Extensibility Guides

- [`getting-started.md`](getting-started.md) — Progressive walkthrough (`profile` → `deobfuscate` → `init` → `run` → `diff` → `verify`).
- [`recipes-and-transforms.md`](recipes-and-transforms.md) — Concise `pipeline.json` schema and pass-ordering cheat sheet.
- [`programmatic-api.md`](programmatic-api.md) — Embedding `Pipeline`, `planRecipe`, `profileCode`, `runProbes`, `interpret`, `verifyEquivalence`, and `unifiedDiff` in Node.js.
- [`custom-transforms.md`](custom-transforms.md) — Authoring and loading namespaced `ns:name` custom passes.

---

## Repository Policies & Agent Contracts

- [`README.md`](../README.md) · [`README.zh-CN.md`](../README.zh-CN.md) — Project overview and 1-click AI Agent quick start.
- [`AGENTS.md`](../AGENTS.md) · [`llms.txt`](../llms.txt) · [`skills/lensku-ast/SKILL.md`](../skills/lensku-ast/SKILL.md) — Agent entry points and skill manifest.
- [`SECURITY.md`](../SECURITY.md) — `node:vm` isolation boundary and vulnerability disclosure.
- [`LICENSE`](../LICENSE) · [`NOTICE`](../NOTICE) · [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) — Apache-2.0 licensing and third-party dependency notices.
