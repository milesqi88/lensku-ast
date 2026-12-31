# Programmatic API

Lensku AST exports its core engine, static probes, automatic recipe planner, and read-only abstract interpreter from the package root (`lensku-ast`).

---

## 1. Interactive & Replayable `Pipeline`

```js
import { Pipeline, createContext, createRegistry } from 'lensku-ast';

const pipe = new Pipeline({
  registry: createRegistry(),
  context: createContext({ logger: () => {} }),
});

pipe.load(rawCode);
pipe.apply('normalize-string-literal');
pipe.apply('recover-control-flow', {
  options: { strategy: 'packed-switch', structure: 'reloop', propagate: true },
});

// Inspect snapshots or roll back the last step
console.log(pipe.list());
// pipe.undo();

// Export the exact applied steps as a reusable declarative recipe
const recipe = pipe.toRecipe({ name: 'session', input: 'input/raw.js' });

// Replay deterministically from raw input
const replay = new Pipeline({
  registry: createRegistry(),
  context: createContext({ logger: () => {} }),
});
replay.load(rawCode).run(recipe);
```

---

## 2. Static Profiling & Auto-Planning (`profileCode` / `planRecipe`)

Use `profileCode` or `planRecipe` to inspect an arbitrary JS file and generate a starter recipe programmatically (useful for batch scripts and AI agent pipelines):

```js
import { Pipeline, createContext, createRegistry, planRecipe, profileCode } from 'lensku-ast';

const registry = createRegistry();
const report = profileCode(sourceCode, registry);
console.log(report.probes.filter((p) => p.found));
console.log(report.strategies);

const { recipe } = planRecipe(sourceCode, {
  name: 'sample',
  structure: 'reloop',
  propagate: true,
  rename: false,
});

const pipe = new Pipeline({ registry, context: createContext({ logger: () => {} }) });
pipe.load(sourceCode).run(recipe);
console.log(pipe.code);
```

---

## 3. Read-Only Probes (`runProbes`)

```js
import { parseCode, runProbes } from 'lensku-ast';

const ast = parseCode(sourceCode);
for (const { probe, result } of runProbes(ast)) {
  if (result.found) {
    console.log(probe.name, result.count, result.detail ?? '');
  }
}
```

---

## 4. Read-Only Abstract Interpreter (`interpret`)

When rewriting a complex state machine is not necessary—or when you want to trace what constants and environment properties a specific entry state reads—use `interpret`. It walks a state graph without mutating the AST, evaluates pure operations on known values, and taints tracked objects whenever they flow into unmodeled calls.

```js
import { interpret, parseCode } from 'lensku-ast';

// Provide a blockOf(state) callback returning { stmts, succ } for any dispatcher family
const blocks = new Map([
  [1, { stmts: parseCode('a = "win"; b = "dow"; x = window.navigator; s = 2;').program.body, succ: [2] }],
  [2, { stmts: parseCode('prop = a + b; return prop;').program.body, succ: [] }],
]);

const trace = interpret(1, {
  stateVar: 's',
  blockOf: (state) => blocks.get(state) ?? null,
  assume: new Map(), // optional manual branch overrides: state -> nextState
  maxSteps: 500,
});

console.log('Stop reason:', trace.stop);         // 'return'
console.log('Known prop:', trace.env.get('prop')); // { t: 'k', v: 'window' }
console.log('Observed reads:', [...trace.reads.keys()]); // ['window.navigator']
```

---

## 5. Differential Equivalence Verification & Unified Diff (`verifyEquivalence` / `unifiedDiff`)

```js
import { verifyEquivalence, unifiedDiff } from 'lensku-ast';

const result = verifyEquivalence(originalCode, recoveredCode, {
  envCode: 'var window = { navigator: { userAgent: "Test/1.0" } };',
  calls: ['computeToken("a")', 'computeToken("b")'],
  captureGlobals: ['__state'],
  timeout: 5000,
});

if (!result.ok) {
  console.error('Mismatch detected:', result.cases.filter((c) => !c.match));
}

const patch = unifiedDiff(originalCode, recoveredCode, {
  beforeLabel: 'original.js',
  afterLabel: 'recovered.js',
  context: 3,
});
console.log(patch.text);
```
