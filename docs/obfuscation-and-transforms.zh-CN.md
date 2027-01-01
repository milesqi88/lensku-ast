# 支持的混淆形态与 18 个内置插件全鉴

[English](obfuscation-and-transforms.md) | [简体中文](obfuscation-and-transforms.zh-CN.md)

本文档完整盘点 **Lensku AST** 识别的全部混淆形态、**7 个静态探针**、**18 个内置 Transform**（精确 `use` 名称、源码路径、全部配置项与默认值、纯合成 Before/After 示例、安全跳过与 bailout 条件）、**3 种 `DispatcherShape` 策略**，以及 **Wave 1 公开版明确不支持的非目标边界**。

---

## 1. 速查矩阵：混淆形态 → 探针 → 自动规划 / 推荐插件

| 混淆形态 | 对应探针（`probes/index.js`） | 自动规划器策略（`planner.js`） | 推荐插件链路 |
|---|---|---|---|
| 十六进制 / Unicode 转义（`\x61`、`\u0062`、`0x10`） | *（默认安全运行）* | 第 1 阶段必跑 | `normalize-string-literal` |
| 顶层字符串数组 + 解码器 + 轮转 IIFE（`fn-wrapped` / `bare-var`） | `string-array-cluster` | 第 1 阶段全套解码 + 死簇清理 | `normalize-string-literal` → `resolve-decoder-aliases` → `decode-string-array` → `drop-decoder-cluster` |
| 对象字典花指令（`D["k"](a, b)`、`D["s"]`） | `junk-dict` | 第 2 阶段收集 + 第 4 阶段整组内联 | `collect-junk-dict` → `inline-junk-dict` |
| 位切片打包整数 `switch` 平坦化 | `switch-flattening`（+ 策略探测） | 第 3 阶段（在 `normalize-block` 之前），默认 `propagate: true` | `recover-control-flow`（`strategy: "packed-switch"`, `structure: "reloop"`）→ `simplify-control-flow` → `recover-if-else` |
| 字节码 `op = arr[pc++]` + 二分 `if` 树 | `binary-search-dispatch` / `counter-dispatch-loop` | 第 3 阶段先 `pre-normalize` 再 `opcode-array` | `pre-normalize` → `recover-control-flow`（`strategy: "opcode-array"`, `structure: "reloop"`）→ `simplify-control-flow` |
| 字符串/数字标签直跳 `switch(state)` 平坦化 | `switch-flattening` | 第 3 阶段（在 `normalize-block` 之前） | `recover-control-flow`（`strategy: "simple-switch"`, `structure: "reloop"`）→ `simplify-control-flow` |
| 语句位三元 / 逗号 / 短路 / `!![]` 常量惯用式 | `statement-folding` | 第 4 阶段共享 AST `normalize` fixpoint 组 | `constant-fold`、`normalize-logical`、`restore-ternary`、`restore-return`、`restore-sequence`、`normalize-block` |
| 逐字符 `charCodeAt` / `fromCharCode` 解码循环 | `charcode-decoder-fn` | 第 5 阶段 `decode-charcode-loop` | `decode-charcode-loop` |
| 被无关语句打散的 `+=` 字符串拼装与 `.split("").reverse().join("")` | *（数据流 pass）* | 第 5 阶段 | `fold-string-concat` |
| 写入后未读即被覆写的字面量死存储 | *（数据流 pass）* | 第 5 阶段 | `drop-dead-store` |
| 单 `break` 标签块 `L: { if (!c) break L; ... }` | *（reloop 后置）* | 第 6 阶段 fixpoint 清理 | `recover-if-else` + `simplify-control-flow` |

---

## 2. 全部 7 个静态探针（`packages/core/probes/index.js`）

探针严格**只读不改写 AST**，由 `lensku-ast profile` 与 `runProbes(ast)` 调用，用于在动手编排配方前快速摸清文件特征。

| 探针名 | 识别逻辑 | `detail` 输出格式 |
|---|---|---|
| `string-array-cluster` | 调用 `locateStringArrayCluster(ast)` 识别顶层字符串大数组（长度 ≥ 20 且 > 80% 为字符串字面量）+ 解码器（`fn-wrapped` 或 `bare-var`）+ 可选轮转 IIFE。 | `decoder=<名> arrayFn=<名> +rotation \| (no-rotation)` |
| `junk-dict` | 扫描 `VariableDeclarator`，检查对象字面量是否满足 `readDictEntries()`（纯字面量或单 `return` 运算/调用包装函数）。 | 最多展示前 4 个字典变量名 |
| `counter-dispatch-loop` | 匹配循环体恰为 2 条语句 `[X++ 或 X=..., if(...)]` 且 `if` 构成对同一变量 `X` 的深度 `>= 2` 数值比较树。 | `X(tree-depth=<n>)` |
| `switch-flattening` | 统计嵌套在循环（`while`/`for`/`do-while`）内部、且判别式为标识符的 `SwitchStatement`。 | `stateVar(<k> cases)` |
| `binary-search-dispatch` | 查找对同一数值标识符进行深度 `>= 3` 数值比较的嵌套 `IfStatement` 树。 | `op(depth=<n>)` |
| `charcode-decoder-fn` | 统计同时引用 `charCodeAt` 与 `fromCharCode` 属性的函数。 | 最多 4 个函数名或 `(anonymous)` |
| `statement-folding` | 统计处于 `ExpressionStatement` 位置的三元、逗号、短路逻辑及“赋值右侧三元”语句数量。 | `ternary=<n> seq=<n> logical=<n>` |

---

## 3. 全部 18 个内置 Transform 逐项拆解

以下全部参数名、默认值与安全条件均逐行核对自 `packages/core/src/metadata.js` 及 `packages/core/transforms/*.js`。

### A 组：字符串数组解码（4 个）

#### 1. `normalize-string-literal`
- **源码**：`packages/core/transforms/normalize-string-literal.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：清除含 `\x`/`\u` 转义的 `StringLiteral` 与 `0x`/`0o`/`0b` `NumericLiteral` 的 Babel `extra` 元信息，重新生成可读字面量。
- **Before / After**：
  ```js
  // Before
  var k = "\x68\x65\x6c\x6c\x6f", n = 0x10;
  // After
  var k = "hello", n = 16;
  ```
- **安全边界**：仅清除字面量原始表示，不改变任何运行时值。

#### 2. `resolve-decoder-aliases`
- **源码**：`packages/core/transforms/resolve-decoder-aliases.js` · **幂等**：`true` · **`detect()`**：有（返回 `{ seed }` 或 `null`）
- **配置项**：
  - `seed`（`string`，可选）：手动覆盖探测到的主解码器函数名。
- **功能**：运行不动点别名传播（`var a = decoder; var b = a;`）并将全部去重名称写入 `ctx.decoderNames`。不修改 AST，`changed` 为新发现的别名数。
- **Before / After**：
  ```js
  // 输入：function _0xdec(i) { ... } var _0xa1 = _0xdec; var _0xa2 = _0xa1;
  // 效果：ctx.decoderNames = ["_0xdec", "_0xa1", "_0xa2"]
  ```
- **安全边界**：若 AST 中无字符串数组簇且 `ctx.decoderNames` 为空，则 `detect()` 返回 `null` 并跳过。

#### 3. `decode-string-array`
- **源码**：`packages/core/transforms/decode-string-array.js` · **幂等**：`false` · **`detect()`**：有（返回 `{ decoder, arrayFn }` 或 `null`）
- **配置项**：
  - `decoder`（`string`，可选）：覆盖探测到的解码器函数名。
- **功能**：定位 `fn-wrapped`（getter 函数包裹数组 + 解码器 + 轮转 IIFE）或 `bare-var`（顶层裸 `var` 数组 + 带 key 解码函数声明/函数表达式/箭头函数 + 洗牌 IIFE，采用 `{ compact: true }` 单行紧凑生成以满足 `toString()` 紧凑性自检）。在 `node:vm`（超时 `8000` ms）中求值解码器，传播全部别名，并将全字面量参数调用替换为字符串字面量。
- **Before / After**：
  ```js
  // Before
  out[_0xa1(0x17)](_0xdec(0x13) + sum);
  // After
  out["push"]("SUM:" + sum);
  ```
- **安全边界**：实参包含非字面量、沙箱求值抛错/超时、或返回值非字符串时一律跳过该调用；集群求值失败时记日志并返回 `{ changed: 0 }`。

#### 4. `drop-decoder-cluster`
- **源码**：`packages/core/transforms/drop-decoder-cluster.js` · **幂等**：`true` · **`detect()`**：有（返回 `{ arrayFnName, decoderFnName }` 或 `null`）
- **配置项**：无
- **功能**：在字符串调用全部替换后，删除字符串数组、解码器、轮转 IIFE 与无用别名构成的自包含死环。
- **Before / After**：
  ```js
  // Before（decode-string-array 已替换完外部调用）
  function _0xarr() { ... }
  function _0xdec(i) { ... }
  (function (fn, n) { ... })(_0xarr, 60);
  var _0xa1 = _0xdec;
  console.log("Hello");
  // After
  console.log("Hello");
  ```
- **安全边界**：通过作用域绑定核查数组名与解码器名的**全部引用**；只要存在哪怕一处落在该死簇外部的引用，即整簇保守保留（`changed: 0`）。

---

### B 组：语法归一化（6 个）

#### 5. `constant-fold`
- **源码**：`packages/core/transforms/constant-fold.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：基于 Babel `path.evaluate()` 折叠纯字面量二元与一元表达式（包括 `!![]`、`![]`、`+[]`、`~0`、`"a" + "b"`、`1 + 2`）。
- **Before / After**：
  ```js
  // Before
  var ok = !![], zero = +[], s = "foo" + "bar";
  // After
  var ok = true, zero = 0, s = "foobar";
  ```
- **安全边界**：跳过负数字面量（`-1`）避免 `fixpoint` 自折叠死循环；跳过非 `confident`、`NaN`、`±Infinity` 或非原始类型结果。

#### 6. `normalize-logical`
- **源码**：`packages/core/transforms/normalize-logical.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：将语句位的 `a && b;` 展开为 `if (a) { b; }`，将 `a || b;` 展开为 `if (!a) { b; }`。
- **Before / After**：
  ```js
  // Before
  ready && run();
  cached || init();
  // After
  if (ready) { run(); }
  if (!cached) { init(); }
  ```
- **安全边界**：仅处理处于 `ExpressionStatement` 顶层的 `&&` / `||`（不触碰 `??` 与表达式值位）。

#### 7. `restore-ternary`
- **源码**：`packages/core/transforms/restore-ternary.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：将语句位三元 `cond ? a : b;` 与赋值右侧三元 `x = cond ? a : b;` 还原为 `if (cond) { ... } else { ... }`。
- **Before / After**：
  ```js
  // Before
  x = n > 0 ? n : -n;
  // After
  if (n > 0) { x = n; } else { x = -n; }
  ```
- **安全边界**：仅匹配语句位三元与语句位赋值右侧三元，不破坏深层表达式求值顺序。

#### 8. `restore-sequence`
- **源码**：`packages/core/transforms/restore-sequence.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：
  - `splitDeclarations`（`boolean`，默认 `true`）：设为 `false` 时仅拆分逗号表达式语句，保留多声明符 `var a = 1, b = 2;`。
- **功能**：拆分逗号表达式语句与多声明符变量声明。
- **Before / After**：
  ```js
  // Before
  var a = 1, b = 2;
  f(a), g(b);
  // After
  var a = 1;
  var b = 2;
  f(a);
  g(b);
  ```
- **安全边界**：不拆分 `for`/`for-in`/`for-of` 头部中的 `VariableDeclaration`。

#### 9. `normalize-block`
- **源码**：`packages/core/transforms/normalize-block.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：为 `if`/`else`（保留 `else if`）、`while`、`for-in`、`for` 的单语句体补齐 `{}`；并将 `for (var a = 0, i = 0; ...)` 中除最后一个外的声明符提升至循环前。
- **Before / After**：
  ```js
  // Before
  for (var a = 0, i = 0; i < 3; i++) a += i;
  // After
  var a = 0;
  for (var i = 0; i < 3; i++) {
    a += i;
  }
  ```
- **安全边界**：在 `packed-switch` / `simple-switch` 的 `recover-control-flow` **之后**运行，避免提前拆散状态机 `for-init`。

#### 10. `restore-return`
- **源码**：`packages/core/transforms/restore-return.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：展开 `return (a(), b());`、`return c ? x : y;` 与 `return prefix + (c ? x : y);` 为顺序语句与显式 `if`/`else` 返回。
- **Before / After**：
  ```js
  // Before
  return (log(x), x > 0 ? x : 0);
  // After
  log(x);
  if (x > 0) { return x; } else { return 0; }
  ```
- **安全边界**：保持逗号序列求值顺序，避免复制含副作用的前缀表达式。

---

### C 组：对象字典花指令（2 个）

#### 11. `collect-junk-dict`
- **源码**：`packages/core/transforms/collect-junk-dict.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：只读收集对象字面量花指令字典至 `ctx.junkDicts` 供观测与检查（不修改 AST）。
- **安全边界**：要求对象全部属性均为原始字面量或单 `return` 的运算/调用转发包装函数。

#### 12. `inline-junk-dict`
- **源码**：`packages/core/transforms/inline-junk-dict.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：按 Babel 作用域绑定隔离同名对象，内联字面量属性访问与任意元数包装函数调用，全部内联后删除字典声明。
- **Before / After**：
  ```js
  // Before
  var _0xd = { add: function (a, b) { return a + b; }, sep: "-" };
  var s = _0xd["add"](x, 1) + _0xd["sep"];
  // After
  var s = x + 1 + "-";
  ```
- **安全边界**：绑定被重赋值、作为实参/返回值逃逸、或存在动态键访问（`_0xd[k]`）时整对象保守跳过，防止误改业务对象。

---

### D 组：控制流还原与化简（3 个）

#### 13. `recover-control-flow`
- **源码**：`packages/core/transforms/recover-control-flow.js` · **幂等**：`false` · **`detect()`**：有（返回首个命中策略的 `{ strategy, dispatchers }` 或 `null`）
- **配置项**：
  - `strategy`（`'packed-switch' | 'opcode-array' | 'simple-switch'`，默认 `'packed-switch'`）
  - `structure`（`'flat' | 'reloop'`，默认 `'flat'`）
  - `propagate`（`boolean`，默认 `false`）：CFG 全路径常量传播，把碎片动态下标钉回 `o["prop"]`
  - `rename`（`boolean`，默认 `false`）：基于到达定义与并查集 web 拆分跨用途复用的短变量名
  - `opcodeTable`（`string | number[][]`，可选）：`opcode-array` 的外部纯 JSON 二维数组文件路径（相对 `ctx.config.dir`）或内联数组
- **Before / After**：
  ```js
  // Before (simple-switch)
  var s = "A", r = 0;
  for (; s !== "END";) {
    switch (s) {
      case "A": r = 1; s = "B"; break;
      case "B": r += 2; s = "END"; break;
    }
  }
  // After (strategy: "simple-switch", structure: "reloop")
  var s = "A", r = 0;
  r = 1;
  r += 2;
  ```
- **安全边界**：入口无法静态枚举、选择子/叶子解不出、转移非静态或未通过家族 `guard()` 时整体跳过；`reloop` 无法结构化时抛 `BailError` 自动退回 `flat`；保住 `for-init` 中的全部其余声明符。

#### 14. `simplify-control-flow`
- **源码**：`packages/core/transforms/simplify-control-flow.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：执行 5 项保语义化简：（1）终止语句后死代码消除；（2）空臂 `if` 化简；（3）`while (true) { if (c) break; REST }` 条件外提为 `while (!c) { REST }`；（4）尾部冗余 `continue` 消除；（5）无用标签消除与最近循环标签省略。
- **Before / After**：
  ```js
  // Before
  while (true) { if (i >= n) { break; } sum += i; i++; }
  // After
  while (!(i >= n)) { sum += i; i++; }
  ```
- **安全边界**：DCE 深扫保护函数级提升的 `var`/`function` 声明；循环体有块级遮蔽声明时拒绝外提；关系运算符取反统一用 `!(...)` 避免 `NaN` 陷阱；不误删自引用 `L: break L`。

#### 15. `recover-if-else`
- **源码**：`packages/core/transforms/recover-if-else.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：将带标签块加唯一 `break` 的跳出脚手架还原为嵌套 `if`/`else`。
- **Before / After**：
  ```js
  // Before
  _$L0: { x = 1; if (!ok) { break _$L0; } y = 2; }
  // After
  x = 1;
  if (ok) { y = 2; }
  ```
- **安全边界**：仅处理非循环标签块、恰有 1 处 `break L` 且 `if` 与 `L` 之间的外层无尾随语句的浅层形态。

---

### E 组：逐字符解码与直线数据流（3 个）

#### 16. `decode-charcode-loop`
- **源码**：`packages/core/transforms/decode-charcode-loop.js` · **幂等**：`false` · **`detect()`**：无
- **配置项**：无
- **功能**：识别 `while (idx < src.length) { tmp = <纯整数运算>(src.charCodeAt(idx)); acc += String.fromCharCode(tmp); idx++; }`，将原循环搬进 `node:vm` 求值并替换为字面量赋值，同时保全 `idx` 与 `tmp` 的循环末态。
- **Before / After**：
  ```js
  // Before
  src = "nglqiw"; prefix = ""; idx = 0;
  while (idx < src.length) { tmp = 34 ^ src.charCodeAt(idx); prefix += String.fromCharCode(tmp); idx++; }
  // After
  src = "nglqiw"; prefix = "LENSKU"; idx = 6; tmp = 85;
  ```
- **安全边界**：仅 `while`；`tmp` 右值仅允许 `src.charCodeAt(idx)` + 数值字面量 + 纯整数运算符；同块干净字面量初始化；未遮蔽全局 `String`；满足“无闭包写入”或“初始化到循环间无函数调用”之一。

#### 17. `fold-string-concat`
- **源码**：`packages/core/transforms/fold-string-concat.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：折叠直线分片 `+=` 拼接，并化简 `x = x.split("").reverse().join("")`（严格按 UTF-16 码元反转，保持代理对等价）。
- **Before / After**：
  ```js
  // Before
  tag = "v1"; step = 1; tag += "-"; step = 2; tag += "ok";
  // After
  tag = "v1-ok"; step = 1; step = 2;
  ```
- **安全边界**：遵循 `src/utils/dataflow.js` 全部判据：仅函数局部 `var`、无闭包引用、非不透明作用域（无 `with`/`eval`，引用 `arguments` 时禁形参）、遇变量提及或逃逸跳转即结算、校验异常路径可观测性。

#### 18. `drop-dead-store`
- **源码**：`packages/core/transforms/drop-dead-store.js` · **幂等**：`true` · **`detect()`**：无
- **配置项**：无
- **功能**：删除写入后无任何可观测读取、随即被无异常覆写的纯字面量赋值。
- **Before / After**：
  ```js
  // Before
  junk = "discarded-literal";
  junk = "live-" + code;
  // After
  junk = "live-" + code;
  ```
- **安全边界**：只删赋值语句不删 `var` 声明；覆写右值自身可能抛异常时保留旧赋值；复用 `dataflow.js` 全部保守闸门。

---

## 4. 3 种 `DispatcherShape` 策略详解

### 1. `packed-switch`（`packages/core/src/utils/control-flow.js`）
- **形态特征**：`for (var state = <init>, ...; void 0 !== state;)` + 位切片选择子声明（如 `31 & p`、`31 & p >> 5`）+ 嵌套 `switch`。
- **支持变体**：穿透无参 `.apply(this, arguments)` IIFE 包裹层、单选择子三元派发链、单层 `[0]` 数组 `return` 协议、`state = void 0` 循环出口、调用点多入口回收（直接调用 / `.call` / `.apply(this, [N].concat(...))`）。
- **选项配合**：`propagate: true` 在 CFG 上钉回碎片动态属性名，`rename: true` 拆分短变量活跃区间。
- **保守局限**：包裹层带形参或非 `.apply(this, arguments)`、非单元素数组/多层 `[0]` 投影、任一调用点首参非字面量、块体引用选择子变量时整体跳过。

### 2. `opcode-array`（`packages/core/src/utils/opcode-array.js`）
- **形态特征**：`while (1)` / `for (;;)` 内 `op = arr[pc++]` + 二分 / 算术区间（`6 < 3 + op && op - 27 < -19`）/ 等值链 `if` 树。
- **字节码来源**：内联数字字面量数组、源码二维表（`arr = TABLE[k]`）、形参传入二维表（沿调用点追溯），或通过 `options.opcodeTable` / CLI `--opcode-table <path>` 提供外部纯 JSON 二维表。
- **转移与入口**：支持相对跳 `pc += k`、绝对跳 `pc = N`、越界终止，以及直接调用与 `[N] + Array.prototype.push.apply` 蹦床入口（校验 `[0]` 未被 `unshift`/下标改写）。
- **保守局限**：若叶子内条件跳为三元式（`cond ? (pc += -2) : 0`），需先跑 `pre-normalize`（`restore-ternary` + `normalize-block`）；若表在运行时填充且未提供 `opcodeTable` 则跳过。

### 3. `simple-switch`（`packages/core/src/utils/simple-switch.js`）
- **形态特征**：`var s = "INIT"; for (; s !== "END";) { switch (s) { ... } }`（亦支持 `while (s !== end)` 及数字标签）。
- **内部设计**：在 shape 内部将字符串状态双射为整数 ID，无缝复用通用 CFG、Relooper、`const-prop` 与 `live-range`。
- **保守局限**：循环体须恰为单个 `switch` 且 `for-init` 为空；遇到“条件转移一支跳向活跃态、一支直接跳向终止字面量”的条件退出形态时保守跳过。

---

## 5. Wave 1 明确不支持 / 非目标的混淆形态

Lensku AST 坚持诚实边界，不以不可靠的猜测掩盖局限。以下类目明确属于 **Wave 1 非目标**：

1. **作用域局部多层字符串解码器（Scope-Local Decoders）**：在数十个局部作用域内各自重定义多层算术/查表解码函数的形态，需要额外的函数纯度判定与局部切片沙箱，Wave 1 未覆盖。
2. **自定义栈式/寄存器式 JSVMP 字节码虚拟机**：虽然取指形态（`op = code[ip++]`）与 `opcode-array` 相似，但每个 VM 的操作数栈、常量池与自定义指令集各不相同，需独立反汇编与 lifting 工具链，不在通用平坦化管线内。
3. **纯标识符重命名 / 无结构混淆**：仅做变量名压缩或无意义改名、控制流与字面量已明文可读的脚本，静态引擎无法凭空还原原始业务命名（`rename: true` 仅拆分跨用途复用的活跃区间）。
4. **运行期动态生成并 `eval` 的二阶段加载器**：Lensku AST 静态还原加载器本身，不自动拦截或执行运行期动态解密出的下一层源码。
5. **不可信恶意代码安全沙箱**：`node:vm` 仅提供有界求值与空原型隔离，不构成防逃逸安全边界（见 [`SECURITY.md`](../SECURITY.md)）。
