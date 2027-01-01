# CLI、配方编写与排错实战指南

[English](cli-and-recipes.md) | [简体中文](cli-and-recipes.zh-CN.md)

本文档完整覆盖 **7 个 CLI 子命令**、全部参数与 `--json` 输出结构、声明式 `pipeline.json` 编写与快照差分调优、`verify` 差分验证，以及常见跳过/bailout 排错清单。

全部命令要求 **Node.js >= 20**，可通过 `npx lensku-ast <cmd>`（或仓内 `node packages/cli/lensku-ast.js <cmd>`）调用。

---

## 1. 全量 CLI 子命令参考（`packages/cli/lensku-ast.js`）

### 1.1 `list` — 列出内置插件与策略

```bash
npx lensku-ast list [--json]
```

- **终端输出**：按 5 大分类列出全部 18 个内置 transform（标注 `idempotent`/`stateful`、`detect` 及选项签名）与 3 种 `DispatcherShape` 策略。
- **`--json` 核心字段**：
  ```json
  {
    "transforms": [
      {
        "name": "recover-control-flow",
        "category": "control-flow",
        "role": "targeted",
        "summary": "...",
        "options": [{ "name": "strategy", "type": "...", "defaultValue": "'packed-switch'", "description": "..." }],
        "idempotent": false,
        "hasDetect": true
      }
    ],
    "strategies": [
      { "name": "packed-switch", "stateCarrier": "...", "dispatchStructure": "...", "transitions": "...", "notes": ["..."] }
    ]
  }
  ```

---

### 1.2 `profile` — 静态取证与推荐配方预览

```bash
npx lensku-ast profile <file|recipe-dir> [--json]
```

- **参数**：单个 `.js` 文件或配方目录（读取 `pipeline.json.input` 或 `input/` 下首个 `.js`）。
- **行为**：执行 7 个只读探针、扫描全部 3 种 `DispatcherShape`、对定向插件运行 `detect()` 并生成 `recommendedRecipe`，不写盘。
- **`--json` 核心字段**：
  ```json
  {
    "target": "examples/local-verify/02-packed-switch-cfg.obf.js",
    "bytes": 2629,
    "probes": [{ "name": "switch-flattening", "description": "...", "found": true, "count": 3, "detail": "..." }],
    "strategies": [{ "strategy": "packed-switch", "dispatchers": 1 }],
    "targetedTransforms": [{ "name": "recover-control-flow", "category": "control-flow", "applicable": true, "options": { "strategy": "packed-switch", "dispatchers": 1 } }],
    "generalTransforms": [{ "name": "constant-fold", "category": "normalize", "summary": "..." }],
    "recommendedRecipe": { "name": "...", "input": "...", "steps": [] }
  }
  ```

---

### 1.3 `deobfuscate` — 零配置自动规划反混淆

```bash
npx lensku-ast deobfuscate <file|-> [options]
# 别名：deobf, auto
```

- **标准输入管道（`-`）**：输入路径传 `-` 即可直接从 stdin 读取代码片段：
  ```bash
  echo 'function f(x){ return ![] ? 1 : x + (+[]); }' | npx lensku-ast deobfuscate - --json
  ```
- **参数表**：
  | 参数 | 取值 | 说明 |
  |---|---|---|
  | `-o, --out <file>` | 文件路径 | 将还原结果写入文件（省略时代码输出到 `stdout`，摘要输出到 `stderr`） |
  | `--save-recipe <dir>` | 目录路径 | 同步落盘 `input/`、规划生成的 `pipeline.json` 与编号 `snapshots/` 供后续精调 |
  | `--flat` | 开关 | 压平为单层 `switch` 而不跑 Relooper 结构化 |
  | `--rename` | 开关 | 启用到达定义活跃区间变量拆分（`rename: true`） |
  | `--no-propagate` | 开关 | 关闭 `packed-switch` 默认开启的 CFG 常量传播（`propagate: false`） |
  | `--opcode-table <path>` | 文件路径 | 为 `opcode-array` 提供外部纯 JSON 二维字节码表 |
  | `-v, --verbose` | 开关 | 向 `stderr` 输出各 pass 内部日志（与 `--json` 同用时收入 `logs[]`） |
  | `-q, --quiet` | 开关 | 抑制摘要输出 |
  | `--json` | 开关 | 输出结构化 JSON |
- **`--json` 核心字段**：
  ```json
  {
    "input": "examples/local-verify/01-string-array-junk.obf.js",
    "output": "/abs/path/out.js",
    "savedRecipeDir": "/abs/path/recipe-dir",
    "bytesBefore": 1565,
    "bytesAfter": 434,
    "steps": [{ "index": 0, "label": "raw", "changed": 0 }],
    "probesBefore": [...],
    "probesAfter": [...],
    "strategies": [...],
    "recipe": { "name": "...", "input": "...", "steps": [...] },
    "code": "...仅在未指定 -o/--out 时包含...",
    "logs": ["..."]
  }
  ```

---

### 1.4 `init` — 生成可编辑配方目录

```bash
npx lensku-ast init <file> [-o <recipe-dir>] [options]
```

- **参数**：`-o, --out <dir>`（默认 `./<stem>-recipe`）、`--force`（覆盖已有 `pipeline.json`）、`--flat`、`--rename`、`--no-propagate`、`--opcode-table <path>`、`--json`。
- **行为**：复制 `<file>` 到 `<recipe-dir>/input/` 并生成初始 `<recipe-dir>/pipeline.json`。
- **`--json` 核心字段**：`{ recipeDir, recipePath, inputPath, probes, strategies, recipe }`。

---

### 1.5 `run` — 确定性重放 `pipeline.json`

```bash
npx lensku-ast run <recipe-dir> [--verbose] [--json]
```

- **行为**：读取 `<recipe-dir>/pipeline.json`，自动从 `<recipe-dir>/transforms/<local>.js` 加载自定义 `ns:local` 插件，从原始输入重放所有未禁用步骤，写出编号快照到 `<recipe-dir>/snapshots/`，统计探针前后变化并在配置了 `expected` 时执行 AST 归一化比对。
- **`--json` 核心字段**：`{ name, recipeDir, snapshotsDir, bytesBefore, bytesAfter, steps, probesBefore, probesAfter, expectedMatch, logs }`。

---

### 1.6 `diff` — 查看快照或文件统一差分

```bash
# 查看整个配方每一步的 +增 / -删 行数统计
npx lensku-ast diff <recipe-dir> --stat [--json]

# 查看单步（第 N-1 -> 第 N 步）、指定区间（a..b）或默认首尾（0 -> 末步）
npx lensku-ast diff <recipe-dir> [step|a..b] [-U <n>] [--stat] [--json]

# 对比任意两个 JS 文件
npx lensku-ast diff <fileA> <fileB> [-U <n>] [--stat] [--json]
```

- **参数**：`-U, --context <n>`（上下文行数，默认 `3`）、`--stat`（仅看统计）、`--json`。
- **`--json` 核心字段**：
  - 配方 `--stat`（不传步号）：`{ recipeDir, steps: [{ from, to, index, label, hasDiff, additions, deletions }] }`
  - 单次差分：`{ recipeDir?, before, after, hasDiff, additions, deletions, hunks, text }`

---

### 1.7 `verify` — `node:vm` 差分可执行等价验证

```bash
# 验证已运行配方目录（000-raw.js vs 最后一个快照）
npx lensku-ast verify <recipe-dir> [options]

# 或直接对比任意两个 JS 文件
npx lensku-ast verify <original.js> <recovered.js> [options]
```

- **参数表**：
  | 参数 | 可重复 | 说明 |
  |---|---|---|
  | `-c, --call <expr>` | 是 | 加载后在双环境分别求值并对比的调用表达式（如 `-c "fn(1)" -c "fn(2)"`） |
  | `--calls-file <file>` | 否 | JSON 字符串数组（`["fn(1)", ...]`）或按行分隔的表达式文本（忽略 `//` 注释行） |
  | `-g, --global <name>` | 是 | 所有调用结束后读取 `this[name]` 并做跨 realm 规范化对比 |
  | `--env <file>` | 否 | 在加载目标脚本前先执行的环境垫片脚本（如补齐最小 `window`/`navigator`） |
  | `--fresh` | 否 | 为每条 `--call` 重新初始化干净的 `node:vm` 上下文与垫片，隔离跨调用状态 |
  | `--timeout <ms>` | 否 | 覆盖单次求值超时（默认 `LENSKU_AST_SANDBOX_TIMEOUT` 或 `5000` ms） |
  | `--json` | 否 | 输出结构化验证报告 |
- **退出码**：全部校验一致时返回 `0`，任一加载、调用或全局变量不一致时返回 `1`。
- **`--json` 核心字段**：`{ original, recovered, env, ok, timeout, load, cases, globals, summary: { passed, failed, total } }`。

---

## 2. 自定义 `pipeline.json` 与快照差分调优

标准配方目录布局：

```text
my-recipe/
├── input/
│   └── sample.obf.js
├── transforms/          # 可选：自定义 ns:local 插件
│   └── my-pass.js
├── snapshots/           # 由 `lensku-ast run` 自动生成
│   ├── 000-raw.js
│   ├── 001-decode-string-array.js
│   └── ...
├── expected.js          # 可选回归基准输出
└── pipeline.json
```

### 配方示例

```json
{
  "name": "multi-layer-sample",
  "input": "input/sample.obf.js",
  "config": {},
  "steps": [
    { "use": "normalize-string-literal" },
    { "use": "resolve-decoder-aliases" },
    { "use": "decode-string-array" },
    { "use": "drop-decoder-cluster" },
    {
      "use": "recover-control-flow",
      "options": {
        "strategy": "packed-switch",
        "structure": "reloop",
        "propagate": true,
        "rename": true
      }
    },
    {
      "label": "normalize",
      "repeat": "fixpoint",
      "group": [
        { "use": "inline-junk-dict" },
        { "use": "constant-fold" },
        { "use": "normalize-logical" },
        { "use": "restore-ternary" },
        { "use": "restore-return" },
        { "use": "restore-sequence" },
        { "use": "normalize-block" }
      ]
    },
    { "use": "decode-charcode-loop" },
    { "use": "fold-string-concat" },
    { "use": "drop-dead-store" },
    {
      "label": "cleanup",
      "repeat": "fixpoint",
      "group": [
        { "use": "recover-if-else" },
        { "use": "simplify-control-flow" }
      ]
    }
  ]
}
```

### 快照调优闭环

1. 运行 `npx lensku-ast run ./my-recipe --verbose`，观察每个 pass 的跳过原因或 `reloop` 回退日志；
2. 运行 `npx lensku-ast diff ./my-recipe --stat`，定位哪一步实际产生了改写、哪一步空转（`+0 / -0`）；
3. 用 `npx lensku-ast diff ./my-recipe 4` 精确审看第 4 步（`003` → `004`）的 unified diff；
4. 在 `pipeline.json` 中用 `"disabled": true` 二分定位或调整组顺序，再重跑 `run` + `verify` 验证。

---

## 3. 环境变量

| 变量名 | 默认值 | 用途 |
|---|---|---|
| `LENSKU_AST_SANDBOX_TIMEOUT` | `5000`（毫秒） | 覆盖 `sandbox.js` 与 `verify.js` 的默认 `node:vm` 超时时间 |
| `LENSKU_AST_FULL_TEST` | 未设置 | 设为 `1` 时开启 `npm test` 中的扩展不变性检查 |

---

## 4. 常见 Bailout、跳过与 `verify` 排错清单

| 现象 | 常见原因 | 处理建议 |
|---|---|---|
| `recover-control-flow` 日志提示 `relooper bail(...), 退回 flat` | CFG 存在隐藏转移（例如藏在嵌套函数体内的状态赋值）或暂不支持的条件退出。 | 回退 `flat` 是已验证等价的安全兜底；可用 `diff` 查看该步产物，或显式加 `--flat` 只保留单层 `switch`。 |
| `opcode-array` 派发器被跳过（`changed: 0`） | （1）叶子内条件跳是三元表达式（`cond ? pc += -2 : 0`）；或（2）字节码表在运行时动态填充、源码不可见。 | （1）在 `recover-control-flow` 前加 `pre-normalize` 组（`restore-ternary` + `restore-sequence` + `normalize-block`）；（2）通过 `--opcode-table ./table.json` 提供纯数字二维 JSON 表。 |
| `packed-switch` 在 `normalize-block` 之后无法匹配 | `normalize-block` 提前把 `for (var p = ..., q1, q2; ...)` 中的声明符提升到了循环外。 | 将 `packed-switch` / `simple-switch` 放在 `normalize-block` **之前**执行。 |
| `decode-string-array` 报沙箱超时 | 轮转 IIFE 循环次数较多，或洗牌代码引用了未在空沙箱提供的外部全局。 | 调大 `LENSKU_AST_SANDBOX_TIMEOUT=15000`，或在 `000-raw.js` 中核查解码器簇是否自包含。 |
| 解码后 `drop-decoder-cluster` 改动为 `+0` | 仍有至少一处动态参数调用引用了解码器或数组，删除会导致运行时报错。 | 属正常保守保护，切勿强删；可在快照中检索残留调用点进一步分析。 |
| `verify` 提示 `script threw during load; call/global checks were skipped` | 目标脚本在顶层加载时直接访问了浏览器全局（如 `window`、`document`、`navigator`）。 | 用 `--env ./env-shim.js` 提供最小环境垫片后重新运行 `verify`。 |
| `verify` 多条 `--call` 相互干扰导致误报失败 | 前一条调用修改了模块级共享状态。 | 加上 `--fresh`，让每条 `--call` 在全新的 `node:vm` 上下文中独立运行。 |
