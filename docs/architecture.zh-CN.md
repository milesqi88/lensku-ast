# 架构与设计原理

[English](architecture.md) | [简体中文](architecture.zh-CN.md)

Lensku AST 面向**可验证的人机与 AI Agent 协同 JavaScript 反混淆**。它刻意避开“黑盒一键脚本”模式（内部启发式静默出错却无从排查），将**静态取证**、**声明式变换**、**保守程序分析**与**可执行等价验证**解耦为可观测、可重放的清晰分层。

---

## 1. 为什么采用「声明式 `pipeline.json` + 编号快照」而非黑盒一键脚本？

反混淆本质上是一个逐层剥离的探索过程：解开第一层（例如字符串数组）之后，原本被掩盖的对象字典花指令、语句折叠或平坦化状态机才会显形。

传统黑盒一键脚本在人工工程与 AI Agent 协作中都会暴露三个核心痛点：

1. **错误不可观测**：一旦某步启发式改写静默破坏了分支或副作用，既看不出哪一步改坏了，也无法局部回退。
2. **临时改动不可复现**：靠手写正则或一次性脚本修补混淆代码，既难以验证语义等价，也无法在输入脚本更新后确定性重放。
3. **跨 pass 信息割裂**：上游 pass 探测出的解码器别名或字典结构需要传递给下游；缺乏共享上下文机制时，各 pass 只能重复编写脆弱的局部匹配。

Lensku AST 用四条设计不变量解决这一问题：

| 设计不变量 | 工程实现 | 对人类工程师与 AI Agent 的价值 |
|---|---|---|
| **声明式配方** | `pipeline.json`（单步 `use` + 整组 `fixpoint`） | 相同原始输入 + 相同配方 100% 确定性复现（`lensku-ast run`） |
| **源码级编号快照** | `snapshots/000-raw.js`、`001-<step>.js` … | 每一步改写可用 `lensku-ast diff <dir> <step>` 精确审计，支持 `pipe.undo()` |
| **结构化机器接口** | 全部 7 个 CLI 子命令原生支持 `--json` + stdin `-` | AI Agent 直接读取探针前后计数、改动统计与差分结果，无需解析自然语言 |
| **可执行等价闭环** | 独立 `node:vm` 环境的 `lensku-ast verify` | 每次配方调优均以运行时行为等价为硬验收，不靠“肉眼看着像” |

```text
  原始 JS ──► profile --json ──► deobfuscate --save-recipe --json ──► verify --json
                  ▲                                                        │
                  └──────── 查看 diff / 调优 pipeline.json / run ◄─────────┘（存在差异或残留探针时迭代）
```

---

## 2. 全链路六层架构

`packages/` 下每个模块保持单一职责与清晰边界：

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 第 1 层：CLI 与 Agent 入口  (packages/cli/lensku-ast.js)                      │
│   list · profile · deobfuscate (支持 stdin "-") · init · run · diff · verify  │
│   全命令 --json 输出 · 自动按 ns:local 加载配方目录自定义 transform            │
├──────────────────────────────────────────────────────────────────────────────┤
│ 第 2 层：静态取证与自动规划                                                    │
│   probes/index.js (7 个只读 AST 探针)                                         │
│   src/planner.js  (detectControlFlowStrategies + 6 阶段 planRecipe)           │
│   src/metadata.js (18 个插件与 3 种策略的结构化元数据目录)                     │
├──────────────────────────────────────────────────────────────────────────────┤
│ 第 3 层：声明式流水线运行时                                                    │
│   src/pipeline.js (Pipeline: load / apply / applyGroup fixpoint / undo / run) │
│   src/context.js  (Context: decoderNames / stringArray / junkDicts / config)  │
│   src/registry.js (Registry: 内置插件 + 自定义 ns:name 校验与注册)             │
│   src/sandbox.js  (evalDecoder: 空原型 node:vm + 有界超时)                    │
├──────────────────────────────────────────────────────────────────────────────┤
│ 第 4 层：18 个内置通用 Transform  (packages/core/transforms/*.js)             │
│   字符串数组解码 (4) · 语法归一化 (6) · 花指令字典 (2) · 控制流还原 (3)        │
│   逐字符解码与直线数据流 (3)                                                  │
├──────────────────────────────────────────────────────────────────────────────┤
│ 第 5 层：核心程序分析与控制流引擎  (src/utils/*.js)                            │
│   DispatcherShape 接口 (dispatch-shape.js) + 3 种家族实现：                   │
│     control-flow.js (packed-switch) · opcode-array.js · simple-switch.js     │
│   结构化：reloop.js (Relooper + 不可约 __label__ + BailError 安全回退)        │
│   分析：  const-prop.js · live-range.js · dataflow.js · interpret.js         │
│   基础：  decoder.js · junk-dict.js · ast.js                                 │
├──────────────────────────────────────────────────────────────────────────────┤
│ 第 6 层：可执行等价验证与统一差分  (src/verify.js · src/diff.js)               │
│   verify.js (双独立 node:vm realm + --env shim + 跨 realm 确定性序列化)       │
│   diff.js   (零依赖 Myers O(ND) unified diff，带编辑距离安全上限)             │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 关键运行时机制

- **源码级快照（`src/pipeline.js`）**：Babel 变换会原地修改 AST 节点；若快照只保存 AST 引用，`undo` 与 `diff` 会因后续突变而失真。因此流水线按步序列化源码字符串，确保真正可回退、可逐行差分。
- **共享 AST 的整组 `fixpoint`（`applyGroup`）**：归一化类 pass 会互相生成工作（例如 `restore-sequence` 拆开逗号表达式后，会暴露出新的语句位三元或短路逻辑）。把它们放进同一个 `group` 并设为 `"repeat": "fixpoint"`，会在同一棵 AST 上反复收敛（上限 50 轮），组内不重复 parse/generate，既彻底又高效。
- **跨 pass 上下文（`src/context.js`）**：上游探测到的解码器名/别名（`decoderNames`）、花指令字典（`junkDicts`）、配方配置（`config`）统一通过 `Context` 流转，杜绝全局状态污染。
- **自动规划器 6 阶段顺序（`src/planner.js`）**：`planRecipe()` 综合 7 探针与全策略 `detectControlFlowStrategies()` 生成确定性配方：
  1. **字符串数组解码先行**：先完成 `normalize-string-literal` → `resolve-decoder-aliases` → `decode-string-array` → `drop-decoder-cluster`，避免下游结构变换干扰簇识别或自检逻辑；
  2. **花指令字典收集**：若命中 `junk-dict`，先执行 `collect-junk-dict`；
  3. **控制流还原**：`packed-switch` 与 `simple-switch` 安排在 `normalize-block` **之前**（保全 `for (var p = ..., q1, q2; ...)` 声明头）；`opcode-array` 前自动插入 `pre-normalize` 组把三元条件跳展开为 `if`；
  4. **主归一化 `fixpoint` 组**：将 `inline-junk-dict`（若有）与 6 个语法归一化 pass 合并反复收敛；
  5. **逐字符解码与直线数据流**：若命中 `charcode-decoder-fn` 跑 `decode-charcode-loop`，随后执行 `fold-string-concat` 与 `drop-dead-store`；
  6. **控制流收尾**：有策略命中时以 `fixpoint` 组运行 `simplify-control-flow` + `recover-if-else`，否则单跑 `simplify-control-flow`。

---

## 3. 可插拔 `DispatcherShape` 边界与通用 Relooper

不同控制流平坦化方案表面千差万别（位切片打包整数、字节码数组 + 二分 `if` 树、字符串直跳 `switch`），但差异稳定落在同一条接缝上：

| 环节 | 归属 | 对应模块 |
|---|---|---|
| 派发器识别 | **按家族实现**（`shape.match`） | `control-flow.js` / `opcode-array.js` / `simple-switch.js` |
| 多入口状态回收 | **按家族实现**（`shape.recoverEntries`） | 同上 |
| 选择子解码与叶子块提取 | **按家族实现**（`shape.prepare` + `shape.leafAt`） | 同上 |
| 状态转移解码与归一 | **按家族实现**（`shape.successors`） | 同上 |
| 可达性 CFG BFS 构建 | **完全通用**（`buildCFG(shape, desc)`） | `dispatch-shape.js` |
| CFG 全路径常量传播 | **完全通用**（`inlineConstantKeys`） | `const-prop.js` |
| 变量活跃区间拆分 | **完全通用**（`splitLiveRanges`） | `live-range.js` |
| 控制流结构化 / 压平兜底 | **完全通用**（`reloop` / `emitFlatMachine`） | `reloop.js` / `control-flow.js` |
| 差分可执行等价验证 | **完全通用** | `verify.js` / `test/*-fuzz.test.js` |

### 在 Shape 边界内部完成形态归一

每个 `DispatcherShape` 在离开接口前，都会把族内转移归一成整数状态机语义：

- `packed-switch`：在有界 `node:vm` 中求值位切片选择子，穿透无参 `.apply(this, arguments)` 包裹层与单选择子三元链，还原单层 `[0]` 数组包裹 `return` 协议，并将 `state = void 0` 精确建模为循环出口（`break _$exit`）。
- `opcode-array`：在 shape 内把相对跳 `pc += k` 统一换算为绝对目标 `pc = nextAbs`，将越界跳转映射为指令耗尽终止。
- `simple-switch`：在 `leafAt` 与 `successors` 内部把字符串状态标签双射为整数 ID，让下游 CFG、Relooper 与分析器全程只见整数。

### Relooper 结构化与「不盲目节点分裂」的工程取舍

`packages/core/src/utils/reloop.js` 实现了独立的静态 Relooper（Simple / Loop / Multiple 三形态分解 + `if`/`else` fusion + 带标签 `break`/`continue` + `__label__` 派发）：

1. **为什么不用激进节点分裂消除所有 `__label__`？** 混淆器常构造含多个入口的不可约环（Irreducible SCC）。传统反编译教科书常通过“按入口复制子图（节点分裂）”把多入口环改造成可约图，但在大规模多入口状态机上，这不仅会导致显著的代码体积膨胀，而且分裂出的前置副本若仍能到达环头，反而可能被并入循环体、进一步增加派发臂数量。
2. **先剥离非环入口，再形成 Loop**：在把区域判为 `Loop` 之前，`reloop.js` 会检查入口集中是否存在“能到达环、但环无法回到它”的非环前置块。若存在，先通过 `Multiple` 将前置块按独占可达集分出（随后被 `if`/`else` fusion 消化），只把真正处于环上的节点留在循环体内。
3. **对真不可约环保留 `__label__` 派发**：对于确属多入口互跳的不可约区域，通过专用状态变量 `__label__` 做入口路由，不复制基本块代码——以极小体积换取 100% 可执行等价。
4. **`BailError` 安全回退**：一旦遇到无法干净静态解析的隐藏转移（如藏在嵌套函数体内的状态赋值或不支持的条件退出），`reloop()` 主动抛出 `BailError`，`recover-control-flow` 自动退回已验证等价的单层 `emitFlatMachine(cfg)`（仍保留死块剔除与选择子消除），绝不静默产出错误控制流。

---

## 4. 两种分析模式：AST 改写 vs. 只读抽象解释（`interpret.js`）

面对体量庞大、控制流复杂的状态机，“把整份代码改写干净”并不是唯一的分析手段。Lensku AST 因此提供**互补的双引擎模式**：

| 维度 | CFG 改写流水线（`recover-control-flow` + `const-prop.js`） | 只读抽象解释器（`interpret.js`） |
|---|---|---|
| **目标** | 产出可读、可运行的还原后 JS（如 `o[k]` → `o["push"]`、平坦化 → `if`/`while`） | 零 AST 改写，直接沿状态图追查某入口读取了哪些常量、宿主属性或卡在哪个分支条件 |
| **健全性模型** | **全路径格不动点**（`⊥ < 常量 < ⊤`）：仅当所有可达路径都证明变量恒为同一字符串时才改写 | **单路径抽象执行**：支持传入显式分支假设（`assume: Map<state, nextState>`）按需下钻 |
| **安全护栏** | 路径冲突、闭包写、循环/`try` 内赋值一律退化为 `⊤`，绝不猜写 | 仅在所有操作数已知（`K`）时求值；已知对象一旦流入未建模外部调用立即污染为 `UNK` |
| **适用场景** | 需要完整可读源码、重构逻辑或离线复现的主流程 | 仅需快速定位关键读取清单（`trace.reads`）或阻塞分支（`trace.stop`）时的零改写逃生舱 |

### `interpret.js` 的污染失效硬规则

抽象解释器最大的风险不是语法报错，而是**产出看似合理的假常量**：

```js
var v = [];
var f = v.push;
f.call(v, 30);      // 无法建模的动态调用修改了 v
var n = v.length;   // 绝不能继续沿用旧模型返回假的 0！
```

`interpret.js` 严格执行污染传播规则：**任何已知数组/对象只要作为接收者或实参流入未建模调用，立即置为 `UNK`**，后续读取一律诚实报告未知。

---

## 5. 全链路保守语义护栏

Lensku AST 所有改写 pass 遵循同一条底线：**证不出语义安全，就跳过或干净回退**。核心护栏均由对抗回归与随机 fuzz 守护：

- **直线数据流安全判据（`src/utils/dataflow.js`）**：服务于 `fold-string-concat` 与 `drop-dead-store`。仅修改函数局部 `var`（绝不碰 `const`/`let` 以免抹掉赋值 `TypeError`，也不碰外层/全局变量以防重入观测）；凡被嵌套闭包引用即跳过；遇到逃逸跳转（`break`/`continue`/`return`/`throw`）就地结算；遇到 `with`、直接 `eval` 或形参被 `arguments` 别名化即保守放弃；跨语句折叠/删除死存储前校验中间语句是否可能抛异常并在 `catch`/`finally` 中观测到部分值。
- **提升声明安全 DCE 与 `NaN` 安全取反（`simplify-control-flow.js`）**：删除 `return`/`throw`/`break`/`continue` 后的死代码前会深扫子树，保全函数级提升的 `var`/`function` 声明；`while (true) { if (cond) break; ... }` 在循环体存在块级遮蔽声明时拒绝外提；取反 `<`/`<=`/`>`/`>=` 时统一包裹 `!(...)` 而非翻转比较符，避免 `NaN` 语义反转。
- **作用域绑定级字典内联（`inline-junk-dict.js`）**：按 Babel 作用域绑定隔离同名对象，校验绑定未被重赋值、未作为实参逃逸、无动态键访问后才内联，防止误伤普通业务对象。
- **逐字符解码循环闸门（`decode-charcode-loop.js`）**：仅认 `while (i < s.length)` + 纯整数 `charCodeAt` 运算，要求同块干净字面量初始化、未遮蔽全局 `String`，且满足“无闭包写入”或“初始化与循环间无函数调用”之一；替换后保全循环结束时的 `acc`/`idx`/`tmp` 末态。
- **形状驱动不变性（`test/no-name-dependence.test.js`）**：所有内置 transform 绝不依赖变量名或名称长度；把输入文件内全部绑定改名成长标识符后，变换计数严格一致。

---

## 6. 可执行等价验证闭环与安全边界

### 差分验证器（`src/verify.js`）

`lensku-ast verify` 与 `verifyEquivalence()` 将“语义正确”转化为可自动执行的退出码：

1. 创建两个全新的空原型 `node:vm` 上下文（可选先加载用户提供的 `--env` 环境垫片）；
2. 分别加载原始脚本与还原脚本，记录顶层返回值或抛出异常的 `{ name, message }`；
3. 按序求值每条 `--call` 表达式（可加 `--fresh` 为每次调用重建干净上下文）并快照每项 `--global` 变量；
4. 通过 `canonicalizeValue()` 跨 realm 确定性序列化 `undefined`、`NaN`、`±Infinity`、`-0`、`BigInt`、`Symbol`、`Function`、`Date`、`RegExp`、`Error`、`Map`、`Set`、`TypedArray`、排序键对象与循环引用（`$type: 'ref'`）；
5. 仅当加载结果、全部调用结果与全部全局快照完全一致时返回退出码 `0`，否则返回 `1` 并打印精确分歧。

### 安全边界（`SECURITY.md`）

`decode-string-array`、`decode-charcode-loop`、`packed-switch` 选择子求值与 `verify` 使用 Node.js 内置 `node:vm` 与超时限制（`LENSKU_AST_SANDBOX_TIMEOUT`，默认 `5000` ms，`decode-string-array` 默认 `8000` ms）。

**`node:vm` 不是防恶意代码的安全沙箱。** 分析来源不可信的 JavaScript 时，务必在无网络、无宿主机敏感文件、无环境变量凭据的一次性容器、microVM 或受限 OS 沙箱中运行 `lensku-ast`。详见 [`SECURITY.md`](../SECURITY.md)。
