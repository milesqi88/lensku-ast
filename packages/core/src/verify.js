// Differential executable equivalence verifier in isolated node:vm contexts.
// Supports optional environment shim code (for browser-env emulation) and
// deterministic canonical serialization of JS values and thrown errors.
//
// Security note: node:vm is NOT a security sandbox against untrusted malicious code.
// See SECURITY.md for isolation guidance.

import vm from 'node:vm';

/** Resolve default timeout from LENSKU_AST_SANDBOX_TIMEOUT or fallback. */
function defaultTimeout(fallback = 5000) {
  const raw = process.env.LENSKU_AST_SANDBOX_TIMEOUT;
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Convert any runtime JS value into a deterministic, JSON-serializable structure
 * so values from two separate vm realms can be compared reliably.
 *
 * Handles undefined, NaN, +/-Infinity, -0, BigInt, Symbol, Function, Error,
 * RegExp, Date, Map, Set, TypedArrays, sorted plain objects, and circular refs.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalizeValue(value) {
  const seen = new WeakMap();
  let nextRef = 1;

  const encode = (v) => {
    if (v === undefined) return { $type: 'undefined' };
    if (v === null) return null;
    const ty = typeof v;
    if (ty === 'boolean' || ty === 'string') return v;
    if (ty === 'number') {
      if (Number.isNaN(v)) return { $type: 'number', value: 'NaN' };
      if (!Number.isFinite(v)) return { $type: 'number', value: v > 0 ? 'Infinity' : '-Infinity' };
      if (Object.is(v, -0)) return { $type: 'number', value: '-0' };
      return v;
    }
    if (ty === 'bigint') return { $type: 'bigint', value: v.toString() };
    if (ty === 'symbol') return { $type: 'symbol', value: String(v) };
    if (ty === 'function') {
      return { $type: 'function', name: /** @type {Function} */ (v).name || '' };
    }

    // Object-like value (possibly from another vm realm, so avoid instanceof alone).
    const obj = /** @type {Record<string, unknown>} */ (v);
    if (seen.has(obj)) return { $type: 'ref', id: seen.get(obj) };
    const id = nextRef++;
    seen.set(obj, id);

    const tag = Object.prototype.toString.call(obj);
    if (tag === '[object Date]') {
      const t = Date.prototype.getTime.call(obj);
      return { $type: 'date', value: Number.isNaN(t) ? 'Invalid Date' : Date.prototype.toISOString.call(obj) };
    }
    if (tag === '[object RegExp]') {
      return { $type: 'regexp', source: String(obj.source), flags: String(obj.flags) };
    }
    if (tag === '[object Error]') {
      return { $type: 'error', name: String(obj.name ?? 'Error'), message: String(obj.message ?? '') };
    }
    if (tag === '[object Map]') {
      const entries = [];
      for (const [k, mv] of /** @type {Map<unknown, unknown>} */ (v)) {
        entries.push([encode(k), encode(mv)]);
      }
      return { $type: 'map', entries };
    }
    if (tag === '[object Set]') {
      const values = [];
      for (const sv of /** @type {Set<unknown>} */ (v)) values.push(encode(sv));
      return { $type: 'set', values };
    }
    if (ArrayBuffer.isView(obj)) {
      const view = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
      return { $type: tag.slice(8, -1), bytes: Array.from(view) };
    }
    if (Array.isArray(obj)) {
      return obj.map((el) => encode(el));
    }

    /** @type {Record<string, unknown>} */
    const out = {};
    for (const key of Object.keys(obj).sort()) {
      out[key] = encode(obj[key]);
    }
    return out;
  };

  return JSON.stringify(encode(value));
}

/** Extract stable error identity across vm realms. */
function formatError(err) {
  if (err && typeof err === 'object') {
    const e = /** @type {Record<string, unknown>} */ (err);
    return {
      name: typeof e.name === 'string' ? e.name : 'Error',
      message: typeof e.message === 'string' ? e.message : String(err),
    };
  }
  return { name: 'ThrownValue', message: canonicalizeValue(err) };
}

/** Compare two execution outcomes (either value or error). */
function outcomesMatch(a, b) {
  if (a.ok !== b.ok) return false;
  if (a.ok) return a.value === b.value;
  return a.error?.name === b.error?.name && a.error?.message === b.error?.message;
}

/** Create a fresh isolated vm context and optionally run an environment shim + target script. */
function loadInSandbox(source, envCode, timeout, filename) {
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox);
  if (envCode) {
    try {
      vm.runInContext(envCode, context, { timeout, filename: 'env-shim.js' });
    } catch (err) {
      throw new Error(`Environment shim failed to execute: ${formatError(err).name}: ${formatError(err).message}`);
    }
  }
  try {
    const val = vm.runInContext(source, context, { timeout, filename });
    return { context, outcome: { ok: true, value: canonicalizeValue(val) } };
  } catch (err) {
    return { context, outcome: { ok: false, error: formatError(err) } };
  }
}

/** Evaluate a single expression in an existing vm context. */
function evalInSandbox(context, expr, timeout) {
  try {
    const val = vm.runInContext(expr, context, { timeout, filename: 'verify-expr.js' });
    return { ok: true, value: canonicalizeValue(val) };
  } catch (err) {
    return { ok: false, error: formatError(err) };
  }
}

/**
 * Verify differential executable equivalence between original and recovered JavaScript.
 *
 * @param {string} originalCode
 * @param {string} recoveredCode
 * @param {object} [opts]
 * @param {string[]} [opts.calls]                Expressions to invoke and compare (e.g. `["fn(1)", "fn(2)"]`)
 * @param {string[]} [opts.captureGlobals]       Global variable names to read and compare after execution
 * @param {string} [opts.envCode]                Optional environment shim executed before each script
 * @param {number} [opts.timeout]                Per-execution timeout in ms (default LENSKU_AST_SANDBOX_TIMEOUT or 5000)
 * @param {boolean} [opts.freshContextPerCall]   Re-initialize a clean vm context for every call expression
 */
export function verifyEquivalence(originalCode, recoveredCode, opts = {}) {
  const timeout = opts.timeout ?? defaultTimeout(5000);
  const calls = opts.calls ?? [];
  const captureGlobals = opts.captureGlobals ?? [];
  const envCode = opts.envCode ?? '';
  const freshContextPerCall = Boolean(opts.freshContextPerCall);

  const origRun = loadInSandbox(originalCode, envCode, timeout, 'original.js');
  const recRun = loadInSandbox(recoveredCode, envCode, timeout, 'recovered.js');
  const loadOk = outcomesMatch(origRun.outcome, recRun.outcome);

  /** @type {Array<{ expr: string, match: boolean, original: any, recovered: any }>} */
  const cases = [];
  /** @type {Array<{ name: string, match: boolean, original: any, recovered: any }>} */
  const globals = [];

  // Only run call/global checks when both scripts loaded without throwing.
  if (origRun.outcome.ok && recRun.outcome.ok) {
    for (const expr of calls) {
      let oRes;
      let rRes;
      if (freshContextPerCall) {
        const oFresh = loadInSandbox(originalCode, envCode, timeout, 'original.js');
        const rFresh = loadInSandbox(recoveredCode, envCode, timeout, 'recovered.js');
        oRes = oFresh.outcome.ok ? evalInSandbox(oFresh.context, expr, timeout) : oFresh.outcome;
        rRes = rFresh.outcome.ok ? evalInSandbox(rFresh.context, expr, timeout) : rFresh.outcome;
      } else {
        oRes = evalInSandbox(origRun.context, expr, timeout);
        rRes = evalInSandbox(recRun.context, expr, timeout);
      }
      cases.push({
        expr,
        match: outcomesMatch(oRes, rRes),
        original: oRes,
        recovered: rRes,
      });
    }

    for (const name of captureGlobals) {
      const probeExpr = `this[${JSON.stringify(name)}]`;
      const oRes = evalInSandbox(origRun.context, probeExpr, timeout);
      const rRes = evalInSandbox(recRun.context, probeExpr, timeout);
      globals.push({
        name,
        match: outcomesMatch(oRes, rRes),
        original: oRes,
        recovered: rRes,
      });
    }
  }

  const allChecks = [
    ...cases.map((c) => c.match),
    ...globals.map((g) => g.match),
  ];
  const passed = allChecks.filter(Boolean).length;
  const failed = allChecks.length - passed;
  const ok = loadOk && failed === 0 && (origRun.outcome.ok || (calls.length === 0 && captureGlobals.length === 0));

  return {
    ok,
    timeout,
    load: {
      ok: loadOk,
      original: origRun.outcome,
      recovered: recRun.outcome,
    },
    cases,
    globals,
    summary: {
      passed,
      failed,
      total: allChecks.length,
    },
  };
}
