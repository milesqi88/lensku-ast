# Writing Custom Transforms

Lensku AST keeps target-specific or domain-specific passes isolated from the generic core via **namespaced transforms** (`ns:name`, e.g. `custom:member-dot-notation` or `site:unwrap-wrapper`).

A complete runnable example lives in [`examples/recipes/custom-transform/`](../examples/recipes/custom-transform/).

---

## 1. Directory Convention for CLI (`lensku-ast run`)

When `pipeline.json` references a step whose `use` name contains a colon (`ns:local`), `lensku-ast run <recipe-dir>` automatically loads:

```text
<recipe-dir>/
├── input/
│   └── sample.obf.js
├── transforms/
│   └── <local>.js          # default export implementing Transform
└── pipeline.json
```

For example, `{ "use": "custom:member-dot-notation" }` loads `<recipe-dir>/transforms/member-dot-notation.js`.

---

## 2. Minimal Transform Implementation

Every transform is a plain object matching the `Transform` interface in [`types.d.ts`](../types.d.ts):

```js
import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = _traverse.default ?? _traverse;

/** @type {import('lensku-ast').Transform} */
export default {
  name: 'custom:member-dot-notation',
  description: 'Convert safe computed string member accesses (obj["prop"]) to dot notation',
  idempotent: true,

  // Optional: return null when not applicable, or an options object with inferred defaults.
  // detect(ast, ctx) { return {}; },

  run(ast, ctx, options) {
    let changed = 0;
    traverse(ast, {
      MemberExpression(path) {
        const { node } = path;
        if (!node.computed || !t.isStringLiteral(node.property)) return;
        const key = node.property.value;
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return;
        node.computed = false;
        node.property = t.identifier(key);
        changed++;
      },
    });
    ctx.log(`custom:member-dot-notation: rewrote ${changed} node(s)`);
    return { changed, note: `${changed} rewrites` };
  },
};
```

Reference it in `pipeline.json`:

```json
{
  "name": "custom-transform-demo",
  "input": "input/sample.obf.js",
  "steps": [
    { "use": "normalize-string-literal" },
    { "use": "restore-sequence" },
    { "use": "custom:member-dot-notation" }
  ]
}
```

Run it:

```bash
npx lensku-ast run examples/recipes/custom-transform
```

---

## 3. Programmatic Registration

When using Lensku AST as a library, register custom transforms directly on `Registry`:

```js
import { Pipeline, createContext, createRegistry } from 'lensku-ast';
import memberDotNotation from './transforms/member-dot-notation.js';

const registry = createRegistry().register(memberDotNotation);
const pipe = new Pipeline({ registry, context: createContext() });

pipe.load(sourceCode);
pipe.apply('custom:member-dot-notation');
console.log(pipe.code);
```

---

## 4. Safety Checklist for Custom Transforms

Lensku AST prioritizes **conservative soundness**:

- **Return accurate `changed` counts**: `fixpoint` loops terminate only when `changed === 0`. Never count a no-op rewrite as a change.
- **Check scope bindings, not just identifier names**: use `path.scope.getBinding(name)` so shadowed variables are never conflated.
- **Guard side effects and exceptions**: do not duplicate expressions with calls/getters, and do not drop statements that may throw unless proven unobservable.
- **Verify equivalence**: validate your transform by executing both original and transformed code in `node:vm` across boundary inputs.
