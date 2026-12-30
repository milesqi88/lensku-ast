# Lensku AST

[English](README.md) | [简体中文](README.zh-CN.md)

**通用 JavaScript AST 变换、控制流还原与可执行等价验证工具。**

- 官网入口：https://lensku.com/ast/
- 授权说明：https://lensku.com/license/
- 商业与组织授权联系：`hi@milesqi.com`

> **Source Available 声明**：Lensku AST 采用 **Lensku Personal Use License 1.0**（详见 `LICENSE`），属于 **Source Available（源码可见）** 授权而非 OSI 开源许可证。个人非商业学习与研究免费；公司/组织使用、商业用途及独立打包分发须提前联系 `hi@milesqi.com` 取得书面授权。第三方开源依赖沿用各自原始开源许可（详见 `THIRD_PARTY_NOTICES.md`）。

---

## 核心架构

Lensku AST 围绕**“通用引擎 + 声明式配方”**构建：

1. **声明式配方（`pipeline.json`）**：一条还原流水线由有序的单步变换与整组 `fixpoint` 组成，可从原始输入确定性重放并产出编号快照。
2. **可插拔 `DispatcherShape` 接口边界**：控制流平坦化变体的差异主要落在“派发器识别、选择子解码、转移解码”三处。这些族内细节被封装在 `DispatcherShape`（`packages/core/src/utils/dispatch-shape.js`）之后；而 CFG 可达性 BFS、Relooper 结构化（支持不可约 CFG）、CFG 全路径常量传播、变量活跃区间拆分与可执行等价验证全部通用。
3. **语义保守优先**：每项改写均配备显式安全闸门（闭包写入、异常可观测性、提升声明保护、`NaN` 安全取反、不透明作用域识别）。无法证明语义安全时宁可跳过或干净回退，绝不猜测改写。
4. **可执行等价验证**：控制流与数据流变换由 `node:vm` 差分执行、大规模可约/不可约/副作用随机 fuzz 与变异测试共同守护。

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

- **只读抽象解释器（`interpret`）**：不改写 AST，沿状态图推导常量与已知值；当已知对象流入未建模外部调用时立即失效污染，避免错误结论。
- **静态特征探针（`probes` / `runProbes`）**：内置 7 个只读 AST 探针，在编排配方前快速识别混淆结构。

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
# 对单个文件或配方目录执行只读特征取证与 transform 适用性探测
npx lensku-ast profile examples/local-verify/01-string-array-junk.obf.js

# 确定性重放包含 pipeline.json 的配方目录并写出编号快照
npx lensku-ast run <recipe-dir>
```

### 编程接口

```js
import { Pipeline, createContext, createRegistry, interpret } from 'lensku-ast';

const pipe = new Pipeline({
  registry: createRegistry(),
  context: createContext({ logger: () => {} }),
});

pipe.load(sourceCode);
pipe.apply('recover-control-flow', {
  options: { strategy: 'packed-switch', structure: 'reloop', propagate: true, rename: true },
});
console.log(pipe.code);
```

### 环境变量

- `LENSKU_AST_SANDBOX_TIMEOUT`：覆盖解码器在 `node:vm` 中的默认超时毫秒数（默认 `5000`）。
- `LENSKU_AST_FULL_TEST`：设为 `1` 时启用扩展测试检查。

---

## 安全说明

分析不可信或来源不明的 JavaScript 文件前请先阅读 [SECURITY.md](SECURITY.md)。`node:vm` **不是**防御恶意代码的安全沙箱，处理不可信输入时请在容器或隔离进程中运行。

---

## Development Note

本项目包含 AI 辅助开发。所有变更均经过真实编译与自动化测试验证。
