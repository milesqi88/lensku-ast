// Example custom namespaced transform (`custom:member-dot-notation`).
// Converts computed string property accesses like `arr["push"]` to `arr.push`
// whenever the key is a valid non-reserved JavaScript identifier.

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with',
  'yield', 'let', 'static', 'await',
]);

/** @type {import('../../../../types').Transform} */
export default {
  name: 'custom:member-dot-notation',
  description: 'Convert safe computed string member accesses (obj["prop"]) to dot notation (obj.prop)',
  idempotent: true,

  run(ast, ctx) {
    let changed = 0;
    traverse(ast, {
      MemberExpression(path) {
        const { node } = path;
        if (!node.computed || !t.isStringLiteral(node.property)) return;
        const key = node.property.value;
        if (!VALID_IDENT.test(key) || RESERVED.has(key)) return;
        node.computed = false;
        node.property = t.identifier(key);
        changed++;
      },
    });
    ctx.log(`custom:member-dot-notation: rewrote ${changed} member access(es)`);
    return { changed, note: `${changed} dot-notation rewrites` };
  },
};
