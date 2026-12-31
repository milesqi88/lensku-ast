// Zero-dependency unified diff generator for comparing snapshots and JS files.
// Uses Myers O(ND) shortest edit script with a bounded fallback for very large files.

/** Split text into lines preserving content without trailing CR. */
function splitLines(text) {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Compute edit operations ('=' | '-' | '+') between line arrays a and b
 * using Myers O(ND) algorithm with a safety cap on edit distance D.
 *
 * @param {string[]} a
 * @param {string[]} b
 * @param {number} [maxD]
 * @returns {Array<{ op: '=' | '-' | '+', line: string }>}
 */
function diffLines(a, b, maxD = 2500) {
  // Trim common prefix & suffix first to keep Myers fast on large files with localized edits.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const prefix = a.slice(0, start).map((line) => ({ op: /** @type {'='} */ ('='), line }));
  const suffix = a.slice(endA).map((line) => ({ op: /** @type {'='} */ ('='), line }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  const n = midA.length;
  const m = midB.length;
  if (n === 0 && m === 0) return [...prefix, ...suffix];
  if (n === 0) return [...prefix, ...midB.map((line) => ({ op: /** @type {'+'} */ ('+'), line })), ...suffix];
  if (m === 0) return [...prefix, ...midA.map((line) => ({ op: /** @type {'-'} */ ('-'), line })), ...suffix];

  const max = Math.min(n + m, maxD);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  /** @type {Int32Array[]} */
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && midA[x] === midB[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  // Fallback when edit distance exceeds safety cap: replace whole changed middle block.
  if (foundD === -1) {
    return [
      ...prefix,
      ...midA.map((line) => ({ op: /** @type {'-'} */ ('-'), line })),
      ...midB.map((line) => ({ op: /** @type {'+'} */ ('+'), line })),
      ...suffix,
    ];
  }

  // Backtrack trace to reconstruct exact edit script.
  /** @type {Array<{ op: '=' | '-' | '+', line: string }>} */
  const midOps = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      midOps.push({ op: '=', line: midA[x - 1] });
      x--;
      y--;
    }
    if (x === prevX) {
      midOps.push({ op: '+', line: midB[y - 1] });
      y--;
    } else {
      midOps.push({ op: '-', line: midA[x - 1] });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    midOps.push({ op: '=', line: midA[x - 1] });
    x--;
    y--;
  }
  midOps.reverse();
  return [...prefix, ...midOps, ...suffix];
}

/**
 * Generate a standard unified diff between two text strings.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {object} [opts]
 * @param {string} [opts.beforeLabel]
 * @param {string} [opts.afterLabel]
 * @param {number} [opts.context]   Number of surrounding context lines (default 3)
 * @returns {{
 *   hasDiff: boolean,
 *   additions: number,
 *   deletions: number,
 *   hunks: number,
 *   text: string
 * }}
 */
export function unifiedDiff(beforeText, afterText, opts = {}) {
  const beforeLabel = opts.beforeLabel ?? 'before';
  const afterLabel = opts.afterLabel ?? 'after';
  const context = Math.max(0, opts.context ?? 3);

  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  const ops = diffLines(a, b);

  let additions = 0;
  let deletions = 0;
  for (const item of ops) {
    if (item.op === '+') additions++;
    else if (item.op === '-') deletions++;
  }
  if (additions === 0 && deletions === 0) {
    return { hasDiff: false, additions: 0, deletions: 0, hunks: 0, text: '' };
  }

  // Group changed indices into hunks separated by > 2 * context unchanged lines.
  /** @type {number[]} */
  const changedIdx = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].op !== '=') changedIdx.push(i);
  }

  /** @type {Array<{ start: number, end: number }>} */
  const ranges = [];
  for (const idx of changedIdx) {
    const lo = Math.max(0, idx - context);
    const hi = Math.min(ops.length - 1, idx + context);
    if (ranges.length && lo <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = hi;
    } else {
      ranges.push({ start: lo, end: hi });
    }
  }

  // Precompute 1-based line positions at each op index.
  const lineA = new Int32Array(ops.length + 1);
  const lineB = new Int32Array(ops.length + 1);
  let ca = 1;
  let cb = 1;
  for (let i = 0; i < ops.length; i++) {
    lineA[i] = ca;
    lineB[i] = cb;
    if (ops[i].op !== '+') ca++;
    if (ops[i].op !== '-') cb++;
  }
  lineA[ops.length] = ca;
  lineB[ops.length] = cb;

  const out = [`--- ${beforeLabel}`, `+++ ${afterLabel}`];
  for (const r of ranges) {
    let oldCount = 0;
    let newCount = 0;
    const body = [];
    for (let i = r.start; i <= r.end; i++) {
      const item = ops[i];
      if (item.op === '=') {
        oldCount++;
        newCount++;
        body.push(` ${item.line}`);
      } else if (item.op === '-') {
        oldCount++;
        body.push(`-${item.line}`);
      } else {
        newCount++;
        body.push(`+${item.line}`);
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, lineA[r.start] - 1) : lineA[r.start];
    const newStart = newCount === 0 ? Math.max(0, lineB[r.start] - 1) : lineB[r.start];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return {
    hasDiff: true,
    additions,
    deletions,
    hunks: ranges.length,
    text: `${out.join('\n')}\n`,
  };
}
