# Third-Party Notices

Lensku AST itself is open-source software licensed under the **Apache License 2.0** (see `LICENSE` and `NOTICE`).

This repository uses the following third-party open-source packages, each governed by its own respective license. None of these third-party packages are modified or relicensed by Lensku AST.

## Direct Runtime Dependencies

| Package | License | Project |
|---|---|---|
| `@babel/generator` | MIT | https://babeljs.io/ |
| `@babel/parser` | MIT | https://babeljs.io/ |
| `@babel/traverse` | MIT | https://babeljs.io/ |
| `@babel/types` | MIT | https://babeljs.io/ |

## Direct Development Dependencies

| Package | License | Project |
|---|---|---|
| `@types/babel__traverse` | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |
| `typescript` | Apache-2.0 | https://www.typescriptlang.org/ |

## Transitive Dependencies

All transitive dependencies resolved in `package-lock.json` are permissively licensed:

| Package | License |
|---|---|
| `@babel/code-frame` | MIT |
| `@babel/helper-globals` | MIT |
| `@babel/helper-string-parser` | MIT |
| `@babel/helper-validator-identifier` | MIT |
| `@babel/template` | MIT |
| `@jridgewell/gen-mapping` | MIT |
| `@jridgewell/resolve-uri` | MIT |
| `@jridgewell/sourcemap-codec` | MIT |
| `@jridgewell/trace-mapping` | MIT |
| `debug` | MIT |
| `js-tokens` | MIT |
| `jsesc` | MIT |
| `ms` | MIT |
| `picocolors` | ISC |

## Algorithmic Attribution

The structured control-flow recovery pass (`packages/core/src/utils/reloop.js`) is an independent, clean-room static JavaScript implementation inspired by the published Relooper algorithm (Alon Zakai, *Emscripten: An LLVM-to-JavaScript Compiler*, OOPSLA 2011). No third-party source code was copied.
