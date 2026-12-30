# Security Policy

## Execution Model & `node:vm` Isolation Boundary

Certain transforms in Lensku AST (such as `decode-string-array`, `decode-charcode-loop`, and bit-sliced selector evaluation in `recover-control-flow`) evaluate extracted JavaScript snippets using Node.js's built-in `node:vm` module with a null-prototype context and an execution timeout (`LENSKU_AST_SANDBOX_TIMEOUT`).

**Important:** Per the official Node.js security documentation, **`node:vm` is NOT a security sandbox** and does not provide process-level isolation against untrusted or malicious JavaScript code.

When analyzing untrusted or third-party JavaScript inputs:

- Run `lensku-ast` inside an isolated environment (such as a disposable container, microVM, or restricted OS sandbox with no network access and no access to sensitive host files or credentials).
- Do not run `lensku-ast` with elevated privileges or with secrets present in the process environment.
- Keep `LENSKU_AST_SANDBOX_TIMEOUT` bounded to mitigate denial-of-service / infinite-loop payloads.

## Reporting a Vulnerability

If you discover a security vulnerability in Lensku AST, please report it privately via email instead of opening a public issue:

- **Security Contact:** `hi@milesqi.com`

Please include a minimal reproduction case, your Node.js version, and the affected file or transform name.
