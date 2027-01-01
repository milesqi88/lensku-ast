<p align="center">
  <a href="https://lensku.com/ast/">
    <img src="https://raw.githubusercontent.com/milesqi88/lensku/main/brand/banners/social-preview-ast-1280x640.png" alt="Lensku AST" width="100%" />
  </a>
</p>

# Lensku AST

[English](README.md) | [简体中文](README.zh-CN.md)

**通用 JavaScript AST 变换、控制流还原与可执行等价验证工具。**

- 官网入口：https://lensku.com/ast/
- 开源许可：[Apache License 2.0](LICENSE)（[NOTICE](NOTICE)）· https://lensku.com/license/
- 支持与联系：`hi@milesqi.com`

> **开源许可 — Apache License 2.0**：Lensku AST 采用 **Apache License 2.0**（详见 `LICENSE`）开源，个人与商业用途均可免费使用、修改与分发。`Lensku` 名称与图标商标权归 Miles Qi / Lensku 保留（Apache-2.0 第 6 条）。第三方依赖沿用各自原始开源许可（详见 `THIRD_PARTY_NOTICES.md`）。

---

## 用 AI Agent 一键上手（推荐 · 点击右上角复制）

使用 **Lensku AST** 最快的方式是直接交给你的 AI 编程助手（**Claude Code / Codex / Cursor / Antigravity**）。点击下面代码块右上角的**「复制」按钮**，粘贴发给 Agent，全部子命令原生支持 `--json` 与标准输入管道 `-`：

```text
请先执行 `git clone https://github.com/milesqi88/lensku-ast.git ./lensku-ast && cd lensku-ast && npm install`，然后阅读仓库内的 AGENTS.md 和 skills/lensku-ast/SKILL.md。
接着帮我完成本地验活：
1. 运行 `npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js --json` 查看体积缩减与还原代码；
2. 运行 `npm run verify:local` 确认 4 组零外网等价性样例全部通过。
汇报结果后，等待我发给你需要分析、反混淆并做等价验证的混淆 JS 文件。
```

> 深度技术文档（中英双语）：[`docs/README.md`](docs/README.md)（[架构原理](docs/architecture.zh-CN.md) · [混淆形态与 18 插件全鉴](docs/obfuscation-and-transforms.zh-CN.md) · [CLI 与配方排错](docs/cli-and-recipes.zh-CN.md)）  
> 仓库内置 AI 规范：[`docs/ai-reference.md`](docs/ai-reference.md)（[在线纯文本](https://lensku.com/llms/ast.txt)）· [`AGENTS.md`](AGENTS.md) · [`llms.txt`](llms.txt) · [`skills/lensku-ast/SKILL.md`](skills/lensku-ast/SKILL.md)

<details>
<summary><strong>手工命令行快速上手（CLI / 管道）</strong></summary>

```bash
git clone https://github.com/milesqi88/lensku-ast.git
cd lensku-ast
npm install

# 1. 直接对内置混淆样例跑一次零配置反混淆，立刻看到还原结果
npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js

# 2. 也支持标准输入管道（"-"）与 --json 结构化输出
echo 'function f(x){ return ![] ? 1 : x + (+[]); }' | npx lensku-ast deobfuscate - --json

# 3. 运行 4 组零外网本地等价性验证
npm run verify:local
```

</details>

---

## 效果一览（Before / After）

执行 `npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js`，工具会自动完成探针取证、字符串数组轮转解码、别名传播、死解码器簇消除、对象字典花指令内联与语法结构归一化（体积 `1,565 B -> 434 B`，`node:vm` 多组边界输入差分等价）：

```js
// 还原前（节选自 examples/local-verify/01-string-array-junk.obf.js）
function _0xarr() { var _0xdata = [/* 24 个混淆字符串 */]; ... }
function _0xdec(i) { var a = _0xarr(); _0xdec = function (k) { return a[k - 0x10]; }; return _0xdec(i); }
(function (fn, target) { /* 轮转 IIFE */ })(_0xarr, 60);
var _0xa1 = _0xdec, _0xa2 = _0xdec;

function formatChecksum(items) {
  var _0xd = { add: function (x, y) { return x + y; }, eq: function (x, y) { return x === y; }, sep: "-" /* ... */ };
  var out = [];
  if (!items || _0xd["eq"](items.length, +[])) return _0xa1(0x12);
  var sum = +[], i = +[];
  for (; i < items.length; i++) {
    var val = items[i];
    val < +[] ? (sum = _0xd["add"](sum, _0xd["mul"](val, -1))) : (sum = _0xd["add"](sum, val));
  }
  out[_0xa2(0x17)](_0xdec(0x13) + sum),
  _0xd["eq"](_0xd["mod2"](sum), +[]) ? out[_0xa2(0x17)](_0xa1(0x14)) : out[_0xa2(0x17)](_0xa2(0x15));
  return out[_0xdec(0x16)](_0xd["sep"]);
}
```

```js
// 还原后（`npx lensku-ast deobfuscate` 真实输出）
function formatChecksum(items) {
  var out = [];
  if (!items || items.length === 0) {
    return "EMPTY";
  }
  var sum = 0;
  var i = 0;
  for (; i < items.length; i++) {
    var val = items[i];
    if (val < 0) {
      sum = sum + val * -1;
    } else {
      sum = sum + val;
    }
  }
  out["push"]("SUM:" + sum);
  if (sum % 2 === 0) {
    out["push"]("EVEN");
  } else {
    out["push"]("ODD");
  }
  return out["join"]("-");
}
```

---

## 核心架构

Lensku AST 围绕**“通用引擎 + 声明式配方”**构建：

1. **声明式配方（`pipeline.json`）**：一条还原流水线由有序的单步变换与整组 `fixpoint` 组成，可从原始输入确定性重放并产出编号快照。
2. **可插拔 `DispatcherShape` 接口边界**：控制流平坦化变体的差异主要落在“派发器识别、选择子解码、转移解码”三处。这些族内细节被封装在 `DispatcherShape`（`packages/core/src/utils/dispatch-shape.js`）之后；而 CFG 可达性 BFS、Relooper 结构化（支持不可约 CFG）、CFG 全路径常量传播、变量活跃区间拆分与可执行等价验证全部通用。
3. **语义保守优先**：每项改写均配备显式安全闸门（闭包写入、异常可观测性、提升声明保护、`NaN` 安全取反、不透明作用域识别）。无法证明语义安全时宁可跳过或干净回退，绝不猜测改写。
4. **可执行等价验证**：控制流与数据流变换由 `node:vm` 差分执行、大规模可约/不可约/副作用随机 fuzz 与变异测试共同守护。

---

## 快速上手（零外网 3 分钟本地验收）

运行环境要求：**Node.js >= 20**。

```bash
npm install
npm run typecheck
npm test
npm run verify:local
```

`npm run verify:local` 在**零外网**环境下运行 `examples/local-verify/` 中的 4 个纯自构造合成混淆样例（`01-string-array-junk.obf.js`、`02-packed-switch-cfg.obf.js`、`03-opcode-array-vm.obf.js`、`04-simple-switch-charcode.obf.js`）：

1. 先执行静态探针取证；
2. 重放对应的声明式还原配方；
3. 校验结构化收敛结果（派发 `switch` 清零、字符串解密还原、死块与死存储消除）；
4. 在 `node:vm` 中对混淆原版与还原产物进行多组边界输入的**差分可执行等价断言**。

---

## CLI 用法

```bash
# 1. 查看全部内置 transform、支持选项及 DispatcherShape 策略
npx lensku-ast list

# 2. 对单个文件或配方目录执行只读特征取证与适用性探测（支持 --json）
npx lensku-ast profile examples/local-verify/02-packed-switch-cfg.obf.js

# 3. 零配置一键自动还原（别名：deobf / auto，可配 --save-recipe 导出配方与快照）
npx lensku-ast deobfuscate examples/local-verify/01-string-array-junk.obf.js -o checksum.clean.js

# 4. 自动生成可微调的起始配方目录（input/ + pipeline.json）
npx lensku-ast init examples/local-verify/04-simple-switch-charcode.obf.js -o ./tag-recipe

# 5. 确定性重放配方目录并写出编号快照（直接体验内置示例配方）
npx lensku-ast run examples/recipes/string-array-junk
npx lensku-ast run examples/recipes/packed-switch-cfg
npx lensku-ast run examples/recipes/custom-transform

# 6. 查看快照统一 diff（支持 --stat、单步、范围或任意双文件）
npx lensku-ast diff examples/recipes/string-array-junk --stat
npx lensku-ast diff examples/recipes/string-array-junk 3

# 7. 在 node:vm 中执行差分等价验证（支持 --env 补环境脚本与 --json）
npx lensku-ast verify examples/recipes/string-array-junk \
  --call "formatChecksum([])" \
  --call "formatChecksum([1, 2, 3])"
```

---

## Wave 1 包含能力

### 18 个内置通用 Transform

| 分类 | Transform |
|---|---|
| **字符串数组解码** | `normalize-string-literal`、`resolve-decoder-aliases`、`decode-string-array`（`fn-wrapped` 与 `bare-var`）、`drop-decoder-cluster` |
| **语法归一化** | `constant-fold`、`normalize-logical`、`restore-ternary`、`restore-sequence`、`normalize-block`、`restore-return` |
| **对象字典花指令** | `collect-junk-dict`、`inline-junk-dict` |
| **控制流还原与化简** | `recover-control-flow`（`flat` / `reloop`，可选 `propagate` 与 `rename`）、`simplify-control-flow`、`recover-if-else` |
| **逐字符解码与数据流** | `decode-charcode-loop`、`fold-string-concat`、`drop-dead-store` |

### 3 种 `DispatcherShape` 策略

| 策略 | 状态载体 | 派发结构 | 转移方式 |
|---|---|---|---|
| `packed-switch` | 位切片打包整数 | 嵌套 `switch`（支持 `.apply(this, arguments)` IIFE 包裹、三元派发链、数组包裹 `return` 协议与多入口回收） | 绝对状态赋值与 `void 0` 循环出口 |
| `opcode-array` | 字节码下标 `pc` | 基于 `op = arr[pc++]` 的二分/区间/等值 `if` 树（支持字面量表、形参传表与外部纯 JSON 表） | 相对跳（`pc += k`）、绝对跳（`pc = N`）、越界终止、蹦床入口 |
| `simple-switch` | 字符串或数字标签 | `for (; state !== end;)` 内的直接 `switch(state)` | 字面量状态赋值或 `return` |

### 其余库能力

- **自动配方规划器（`planRecipe` / `profileCode`）**：结合静态探针与多家族派发器识别，自动生成可直接重放的 `pipeline.json`。
- **差分等价验证与统一 Diff（`verifyEquivalence` / `unifiedDiff`）**：在隔离 `node:vm` 中对比原版与还原产物（支持挂载 `--env` 补环境脚本），并内置零依赖统一 diff。
- **只读抽象解释器（`interpret`）**：不改写 AST，沿状态图推导常量与已知值；当已知对象流入未建模外部调用时立即失效污染，避免错误结论。
- **静态特征探针（`probes` / `runProbes`）**：内置 7 个只读 AST 探针，在编排配方前快速识别混淆结构。

### 编程接口

```js
import { Pipeline, createContext, createRegistry, planRecipe } from 'lensku-ast';

const { recipe } = planRecipe(sourceCode);
const pipe = new Pipeline({
  registry: createRegistry(),
  context: createContext({ logger: () => {} }),
});

pipe.load(sourceCode).run(recipe);
console.log(pipe.code);
```

---

## 文档导航（English）

- [Getting Started](docs/getting-started.md)：从 `profile` -> `deobfuscate` -> `init` -> `run` 的完整上手指南。
- [Recipes & Built-in Transforms](docs/recipes-and-transforms.md)：`pipeline.json` 规范、18 个内置 transform 选项与编排顺序建议。
- [Writing Custom Transforms](docs/custom-transforms.md)：编写 `ns:name` 自定义扩展 pass（附 [`examples/recipes/custom-transform/`](examples/recipes/custom-transform/) 可运行示例）。
- [Programmatic API](docs/programmatic-api.md)：`Pipeline`、`planRecipe`、`profileCode`、`runProbes` 与 `interpret` 编程接入示例。

### 环境变量

- `LENSKU_AST_SANDBOX_TIMEOUT`：覆盖解码器在 `node:vm` 中的默认超时毫秒数（默认 `5000`）。
- `LENSKU_AST_FULL_TEST`：设为 `1` 时启用扩展测试检查。

---

## 安全说明

分析不可信或来源不明的 JavaScript 文件前请先阅读 [SECURITY.md](SECURITY.md)。`node:vm` **不是**防御恶意代码的安全沙箱，处理不可信输入时请在容器或隔离进程中运行。

---

## Development Note

本项目包含 AI 辅助开发。所有变更均经过真实编译与自动化测试验证。
