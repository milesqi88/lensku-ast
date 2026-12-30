// 跨 transform 共享的 AST 工具。
import { parse } from '@babel/parser';
import _generate from '@babel/generator';
import * as t from '@babel/types';

// @babel/generator 在 ESM 下是 { default: fn };兼容两种打包形态。
const generate = /** @type {any} */ (_generate).default ?? _generate;

/**
 * 把源码解析为 Babel File AST。
 * @param {string} code
 * @returns {import('@babel/types').File}
 */
export function parseCode(code) {
  return parse(code, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    errorRecovery: true,
    plugins: [],
  });
}

/**
 * 把 AST 或节点生成回源码。
 * @param {import('@babel/types').Node} node
 * @param {import('@babel/generator').GeneratorOptions} [opts]
 * @returns {string}
 */
export function generateCode(node, opts = {}) {
  return generate(node, { comments: false, retainLines: false, ...opts }).code;
}

/**
 * 用于快照/回归比对的"归一化"生成:统一格式,消除空白与注释差异。
 * @param {import('@babel/types').Node} node
 * @returns {string}
 */
export function normalizeCode(node) {
  return generate(node, { comments: false, retainLines: false, compact: false, concise: false }).code;
}

/**
 * 判断一个 CallExpression 的 callee 是否为给定名字集合里的标识符。
 * @param {import('@babel/types').Node} node
 * @param {Set<string>|string[]} names
 * @returns {boolean}
 */
export function isCallToName(node, names) {
  const set = names instanceof Set ? names : new Set(names);
  return t.isCallExpression(node) && t.isIdentifier(node.callee) && set.has(node.callee.name);
}

/**
 * 把字面量数值/字符串参数节点求成 JS 原始值(仅支持字面量,拒绝复杂表达式)。
 * @param {import('@babel/types').Node} node
 * @returns {{ ok: true, value: any } | { ok: false }}
 */
export function literalValue(node) {
  if (t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node)) {
    return { ok: true, value: node.value };
  }
  if (t.isUnaryExpression(node) && node.operator === '-' && t.isNumericLiteral(node.argument)) {
    return { ok: true, value: -node.argument.value };
  }
  return { ok: false };
}

export { t };
