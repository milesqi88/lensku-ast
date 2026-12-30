// Isolated vm runner for evaluating extracted string decoder clusters.
// Uses Node.js built-in node:vm with a null-prototype context and execution timeout.
//
// Security note: node:vm is NOT a security boundary against untrusted malicious code.
// It is intended solely for evaluating isolated pure-computation decoder snippets
// extracted from analyzed inputs. See SECURITY.md for isolation guidance.

import vm from 'node:vm';

/** Resolve default sandbox timeout from env LENSKU_AST_SANDBOX_TIMEOUT or fallback. */
function defaultTimeout(fallback = 5000) {
  const raw = process.env.LENSKU_AST_SANDBOX_TIMEOUT;
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Evaluate a decoder snippet in an isolated vm context and return the exported function.
 *
 * @param {string} code       Decoder cluster source (string array + decoder + optional rotation IIFE)
 * @param {string} exportName Global binding name of the decoder function to retrieve
 * @param {object} [opts]
 * @param {number} [opts.timeout]  Execution timeout in ms (defaults to LENSKU_AST_SANDBOX_TIMEOUT or 5000)
 * @returns {Function} Retrieved callable decoder function
 */
export function evalDecoder(code, exportName, opts = {}) {
  const timeout = opts.timeout ?? defaultTimeout(5000);
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox);
  const wrapped = `${code}\n;this.__lensku_ast_export__ = typeof ${exportName} === 'function' ? ${exportName} : undefined;`;
  try {
    vm.runInContext(wrapped, context, { timeout });
  } catch (err) {
    throw new Error(`Decoder sandbox evaluation failed (${exportName}): ${/** @type {Error} */ (err).message}`);
  }
  const fn = sandbox.__lensku_ast_export__;
  if (typeof fn !== 'function') {
    throw new Error(`No callable decoder exported from sandbox: ${exportName}`);
  }
  return fn;
}
