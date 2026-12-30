// 混淆特征探针(probes)—— 只观测、不改动,回答"这个文件用了哪些混淆手法"。
//
// 与 transform.detect() 的区别:detect() 只能回答"我这个 transform 适不适用",
// 因此天然只覆盖已实现的特征。探针要覆盖**尚未实现**的特征(如控制流平坦化),
// 这样面对新站点时第一步就能取证:先知道敌人是谁,再决定写什么。
//
// These probes provide read-only structural reconnaissance before choosing transforms,
// avoiding wasted or mismatched passes on arbitrary inputs.

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { locateStringArrayCluster } from '../src/utils/decoder.js';
import { readDictEntries } from '../src/utils/junk-dict.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/**
 * @typedef {object} ProbeResult
 * @property {boolean} found
 * @property {number} count
 * @property {string} [detail]
 *
 * @typedef {object} Probe
 * @property {string} name
 * @property {string} description
 * @property {(ast: import('@babel/types').File) => ProbeResult} probe
 */

/** 一棵"对同一数值变量做比较"的嵌套 if 树有多深(二分分发器特征)。 */
function numericIfDepth(node, name, depth = 0) {
  if (!t.isIfStatement(node)) return depth;
  const test = node.test;
  if (!t.isBinaryExpression(test)) return depth;
  if (!['==', '===', '<', '>', '<=', '>='].includes(test.operator)) return depth;
  const refs =
    (t.isIdentifier(test.left, { name }) && t.isNumericLiteral(test.right)) ||
    (t.isIdentifier(test.right, { name }) && t.isNumericLiteral(test.left));
  if (!refs) return depth;
  let best = depth + 1;
  for (const branch of [node.consequent, node.alternate]) {
    if (!branch) continue;
    const inner = t.isBlockStatement(branch) ? branch.body[0] : branch;
    if (inner) best = Math.max(best, numericIfDepth(inner, name, depth + 1));
  }
  return best;
}

/** @type {Probe[]} */
export const probes = [
  {
    name: 'string-array-cluster',
    description: 'String array + decoder + rotation IIFE cluster',
    probe(ast) {
      const c = locateStringArrayCluster(ast);
      if (!c) return { found: false, count: 0 };
      return {
        found: true,
        count: 1,
        detail: `decoder=${c.decoderFnName} arrayFn=${c.arrayFnName}${c.rotationCode ? ' +rotation' : ' (no-rotation)'}`,
      };
    },
  },

  {
    name: 'junk-dict',
    description: 'Object-dictionary junk code helpers (D["k"](a, b) indirection)',
    probe(ast) {
      let count = 0;
      const names = [];
      traverse(ast, {
        VariableDeclarator(path) {
          const { id, init } = path.node;
          if (!t.isIdentifier(id) || !t.isObjectExpression(init)) return;
          if (!readDictEntries(init)) return;
          count++;
          if (names.length < 4) names.push(id.name);
        },
      });
      return { found: count > 0, count, detail: count ? names.join(', ') : undefined };
    },
  },

  {
    name: 'counter-dispatch-loop',
    description: 'Counter-driven dispatch loop: while/for { X++; if (<numeric tree on X>) }',
    probe(ast) {
      let count = 0;
      const detail = [];
      traverse(ast, {
        'WhileStatement|DoWhileStatement|ForStatement'(path) {
          const body = path.node.body;
          if (!t.isBlockStatement(body) || body.body.length !== 2) return;
          const [first, second] = body.body;
          if (!t.isExpressionStatement(first) || !t.isIfStatement(second)) return;
          const e = first.expression;
          let name = null;
          if (t.isUpdateExpression(e) && e.operator === '++' && t.isIdentifier(e.argument)) name = e.argument.name;
          else if (t.isAssignmentExpression(e) && t.isIdentifier(e.left)) name = e.left.name;
          if (!name) return;
          // Guard: the following if-statement must be a numeric decision tree on the same variable,
          // otherwise ordinary loops like `for(...){ i++; if (x) {...} }` would be false positives.
          const depth = numericIfDepth(second, name);
          if (depth < 2) return;
          count++;
          if (detail.length < 4) detail.push(`${name}(tree-depth=${depth})`);
        },
      });
      return { found: count > 0, count, detail: detail.join(', ') || undefined };
    },
  },

  {
    name: 'switch-flattening',
    description: 'Classic switch-based control-flow flattening: switch(state) inside a loop',
    probe(ast) {
      let count = 0;
      const detail = [];
      traverse(ast, {
        SwitchStatement(path) {
          if (!t.isIdentifier(path.node.discriminant)) return;
          const inLoop = path.findParent(
            (p) => p.isWhileStatement() || p.isForStatement() || p.isDoWhileStatement(),
          );
          if (!inLoop) return;
          count++;
          if (detail.length < 4) detail.push(`${path.node.discriminant.name}(${path.node.cases.length} cases)`);
        },
      });
      return { found: count > 0, count, detail: detail.join(', ') || undefined };
    },
  },

  {
    name: 'binary-search-dispatch',
    description: 'Numeric binary-search dispatcher (deep nested if-comparison tree on state var)',
    probe(ast) {
      let count = 0;
      const detail = [];
      traverse(ast, {
        IfStatement(path) {
          const test = path.node.test;
          if (!t.isBinaryExpression(test)) return;
          let name = null;
          if (t.isIdentifier(test.left) && t.isNumericLiteral(test.right)) name = test.left.name;
          else if (t.isIdentifier(test.right) && t.isNumericLiteral(test.left)) name = test.right.name;
          if (!name) return;
          const d = numericIfDepth(path.node, name);
          if (d < 3) return;
          count++;
          if (detail.length < 4) detail.push(`${name}(depth=${d})`);
        },
      });
      return { found: count > 0, count, detail: detail.join(', ') || undefined };
    },
  },

  {
    name: 'charcode-decoder-fn',
    description: 'Character-code transform decoder function (charCodeAt + fromCharCode)',
    probe(ast) {
      let count = 0;
      const detail = [];
      traverse(ast, {
        'FunctionDeclaration|FunctionExpression'(path) {
          let hasFrom = false;
          let hasCharCode = false;
          path.traverse({
            MemberExpression(inner) {
              const p = inner.node.property;
              const key = t.isIdentifier(p) ? p.name : t.isStringLiteral(p) ? p.value : null;
              if (key === 'fromCharCode') hasFrom = true;
              if (key === 'charCodeAt') hasCharCode = true;
            },
          });
          if (!hasFrom || !hasCharCode) return;
          count++;
          if (detail.length < 4) detail.push(path.node.id?.name ?? '(anonymous)');
        },
      });
      return { found: count > 0, count, detail: detail.join(', ') || undefined };
    },
  },

  {
    name: 'statement-folding',
    description: 'Statement-level expression folding (ternary / sequence / logical statements)',
    probe(ast) {
      let ternary = 0;
      let sequence = 0;
      let logical = 0;
      traverse(ast, {
        ExpressionStatement(path) {
          const e = path.node.expression;
          if (t.isConditionalExpression(e)) ternary++;
          else if (t.isSequenceExpression(e)) sequence++;
          else if (t.isLogicalExpression(e)) logical++;
          else if (t.isAssignmentExpression(e) && t.isConditionalExpression(e.right)) ternary++;
        },
      });
      const count = ternary + sequence + logical;
      return {
        found: count > 0,
        count,
        detail: count ? `ternary=${ternary} seq=${sequence} logical=${logical}` : undefined,
      };
    },
  },
];

/**
 * 对一份 AST 跑全部探针。
 * @param {import('@babel/types').File} ast
 * @returns {{ probe: Probe, result: ProbeResult }[]}
 */
export function runProbes(ast) {
  return probes.map((probe) => ({ probe, result: probe.probe(ast) }));
}
