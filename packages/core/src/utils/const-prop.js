// CFG 上的常量传播(格:⊥ < 常量 < ⊤),用来把碎片拼出来的属性名钉回代码里。
//
// 为什么需要它:混淆器把属性名切成碎片、分散到几百个基本块里拼装,于是产物里全是
// `Ef[hf]` 这种「不知道在取什么」的动态下标表达式。
// 只读解释器(interpret.js)能算出这些值,但它**只走一条路、还带人工假设** —— 那足以
// 回答问题,**不足以改写代码**。改写要求的是「所有到达这里的路径上都是这个值」。
// 这就是本模块与 interpret.js 的分工:那个是单路径解释,这个是全路径分析。
//
// ── 设计取舍 ────────────────────────────────────────────────────────────
// **只跟踪原始值**(string / number / boolean / null / undefined),对象与数组一律 ⊤。
// 属性名就是字符串,够用;而放弃对象就同时放弃了别名与可变性两类不可靠推断 —— 在
// 不动点迭代里跟踪可变对象极易得出「看着像真的假事实」,那正是我们最怕的一类错。
//
// ── 健全性依据 ──────────────────────────────────────────────────────────
// 1. 变量只可能被**块内的直接赋值**改写。JS 里调用无法重新绑定调用者的局部变量,
//    所以块中间的任意调用不影响已知常量 —— 除非有闭包写它,故:
// 2. 凡是在**嵌套函数内**被赋值的名字,全程不跟踪(一次性扫出来拉黑)。
//    这一条堵死了闭包回写这条唯一的漏网路径。
// 3. 入口块的入口环境取 ⊤(不假设调用方留下什么)。
// 4. 汇合处取交:两条路径值不同 → ⊤。
//
// ── 负面结论:按入口分开分析没有收益(已取证,别再试)──────────────────────
// 常量传播是**非分配**框架,理论上「按每个入口跑一遍不动点、再在各块上取交」可以严格强于
// 一次全局不动点(解介于全局不动点与 MOP 之间)。在存在大量路径汇合的大图里,
// 有 281 处发生在「被多个入口覆盖」的块上,看着就是跨入口污染。
// **实测:67 个入口各跑一遍,结果与全局完全相同(345/319,一处没多)。** 说明那些歧义是真的
// —— 同一个变量在各入口内部本来就承载不同碎片。代价是 67 倍分析时间,收益为零,故删除。

import * as t from '@babel/types';

// 格顶:未知。用独立的 Symbol 而不是 undefined —— 否则「已知就是 undefined」与
// 「不知道」会混成一件事,后者被当成前者就是不健全。环境里「键不存在」即 ⊤。
const TOP = Symbol('top');

/** 只认原始值;对象/数组/函数一律不进格。 */
function isPrimitive(v) {
  return v === null || (typeof v !== 'object' && typeof v !== 'function');
}

/**
 * 扫出所有「在嵌套函数里被赋值」的名字 —— 这些名字全程不跟踪。
 * @param {import('@babel/types').Statement[][]} allBlocks
 * @returns {Set<string>}
 */
function namesWrittenInClosures(allBlocks) {
  const out = new Set();
  const collect = (node, inFn) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    const nowInFn = inFn || t.isFunction(node);
    if (inFn) {
      if (t.isAssignmentExpression(node) && t.isIdentifier(node.left)) out.add(node.left.name);
      if (t.isUpdateExpression(node) && t.isIdentifier(node.argument)) out.add(node.argument.name);
      if (t.isVariableDeclarator(node) && t.isIdentifier(node.id)) out.add(node.id.name);
    }
    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach((c) => collect(c, nowInFn));
      else collect(child, nowInFn);
    }
  };
  for (const stmts of allBlocks) for (const s of stmts) collect(s, false);
  return out;
}

/** 在给定环境下求值;求不出返回 TOP。 */
function evalConst(node, env) {
  if (!node) return TOP;
  if (t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node)) return node.value;
  if (t.isNullLiteral(node)) return null;
  if (t.isIdentifier(node)) {
    if (node.name === 'undefined') return undefined;
    return env.has(node.name) ? env.get(node.name) : TOP;
  }
  if (t.isUnaryExpression(node)) {
    if (node.operator === 'void') return evalConst(node.argument, env) === TOP ? TOP : undefined;
    const a = evalConst(node.argument, env);
    if (a === TOP) return TOP;
    switch (node.operator) {
      case '!': return !a;
      case '-': return -(/** @type {any} */ (a));
      case '+': return +(/** @type {any} */ (a));
      case '~': return ~(/** @type {any} */ (a));
      case 'typeof': return typeof a;
      default: return TOP;
    }
  }
  if (t.isBinaryExpression(node)) {
    const a = evalConst(node.left, env);
    if (a === TOP) return TOP;
    const b = evalConst(node.right, env);
    if (b === TOP) return TOP;
    const x = /** @type {any} */ (a);
    const y = /** @type {any} */ (b);
    switch (node.operator) {
      case '+': return x + y;
      case '-': return x - y;
      case '*': return x * y;
      case '/': return x / y;
      case '%': return x % y;
      case '&': return x & y;
      case '|': return x | y;
      case '^': return x ^ y;
      case '<<': return x << y;
      case '>>': return x >> y;
      case '>>>': return x >>> y;
      case '===': return x === y;
      case '!==': return x !== y;
      case '==': return x == y;
      case '!=': return x != y;
      case '<': return x < y;
      case '>': return x > y;
      case '<=': return x <= y;
      case '>=': return x >= y;
      default: return TOP; // instanceof / in 不猜
    }
  }
  if (t.isConditionalExpression(node)) {
    const c = evalConst(node.test, env);
    if (c === TOP) return TOP;
    return evalConst(c ? node.consequent : node.alternate, env);
  }
  if (t.isLogicalExpression(node)) {
    const a = evalConst(node.left, env);
    if (a === TOP) return TOP;
    if (node.operator === '&&') return a ? evalConst(node.right, env) : a;
    if (node.operator === '||') return a ? a : evalConst(node.right, env);
    if (node.operator === '??') return a === null || a === undefined ? evalConst(node.right, env) : a;
  }
  if (t.isSequenceExpression(node)) {
    // 只读求值:序列的值是最后一项(前面各项的赋值副作用由 transfer 单独处理)
    return evalConst(node.expressions[node.expressions.length - 1], env);
  }
  return TOP; // 调用 / 成员访问 / 对象字面量 …… 一律未知
}

/**
 * 块的转移函数:按顺序执行块内语句,更新环境。
 * 可选 rewrite 回调让调用方在「此刻的环境」下改写节点。
 * @param {import('@babel/types').Statement[]} stmts
 * @param {Map<string, any>} env  会被就地更新
 * @param {Set<string>} blocked   不跟踪的名字
 * @param {(node: any, env: Map<string, any>) => void} [visit]  每遇到一个表达式回调一次
 */
function transfer(stmts, env, blocked, visit) {
  const setVar = (name, value) => {
    if (blocked.has(name)) { env.delete(name); return; }
    if (value === TOP || !isPrimitive(value)) env.delete(name);
    else env.set(name, value);
  };

  const walkExpr = (node) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    if (t.isFunction(node)) return; // 嵌套函数体不在本块的执行序里
    if (visit) visit(node, env);
    if (t.isAssignmentExpression(node)) {
      walkExpr(node.right); // 右值里的读取先发生
      if (t.isIdentifier(node.left)) {
        setVar(node.left.name, node.operator === '=' ? evalConst(node.right, env) : TOP);
      } else {
        walkExpr(node.left); // 成员赋值:左边的对象/下标也要看
      }
      return;
    }
    if (t.isUpdateExpression(node)) {
      if (t.isIdentifier(node.argument)) setVar(node.argument.name, TOP);
      return;
    }
    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach(walkExpr);
      else walkExpr(child);
    }
  };

  // 语句层用**白名单**:只有能精确建模执行序的形态才逐句走,其余一律「把里面赋过值的名字
  // 全置 ⊤ 且不进去改写」。循环体可能执行 0..n 次、try 可能中途跳走 —— 硬走会得出假事实。
  const walkStmt = (node) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    if (t.isFunction(node)) return;
    if (t.isVariableDeclaration(node)) {
      for (const d of node.declarations) {
        if (d.init) walkExpr(d.init);
        if (t.isIdentifier(d.id)) setVar(d.id.name, d.init ? evalConst(d.init, env) : TOP);
        else killAssigned(d.id);
      }
      return;
    }
    if (t.isExpressionStatement(node)) { walkExpr(node.expression); return; }
    if (t.isReturnStatement(node) || t.isThrowStatement(node)) { walkExpr(node.argument); return; }
    if (t.isBlockStatement(node)) { node.body.forEach(walkStmt); return; }
    if (t.isEmptyStatement(node) || t.isBreakStatement(node) || t.isContinueStatement(node)) return;
    if (t.isIfStatement(node)) {
      // 条件转移:test 必然求值(可精确);两臂是否执行不确定 → 臂内赋值一律置 ⊤,也不进去改写
      walkExpr(node.test);
      for (const arm of [node.consequent, node.alternate]) if (arm) killAssigned(arm);
      return;
    }
    killAssigned(node); // 循环 / switch / try / 标签 …… 一律保守
  };

  /** 把某段代码里所有被赋值的名字置 ⊤(用于不确定是否执行的分支)。 */
  const killAssigned = (node) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    if (t.isAssignmentExpression(node) && t.isIdentifier(node.left)) env.delete(node.left.name);
    if (t.isUpdateExpression(node) && t.isIdentifier(node.argument)) env.delete(node.argument.name);
    if (t.isVariableDeclarator(node) && t.isIdentifier(node.id)) env.delete(node.id.name);
    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach(killAssigned);
      else killAssigned(child);
    }
  };

  stmts.forEach(walkStmt);
  return env;
}

/** 交:两条路径都到达时,值相同才保留。 */
function meet(a, b) {
  if (a === null) return b === null ? null : new Map(b);
  if (b === null) return new Map(a);
  const out = new Map();
  for (const [k, v] of a) if (b.has(k) && Object.is(b.get(k), v)) out.set(k, v);
  return out;
}

/**
 * 在 CFG 上跑常量传播,返回每个块的**入口环境**。
 * @param {import('./control-flow.js').CFG} cfg
 * @returns {{ entryEnv: Map<number, Map<string, any>>, blocked: Set<string> }}
 */
export function analyze(cfg, blockedIn) {
  const blocked = blockedIn ?? namesWrittenInClosures([...cfg.blocks.values()].map((b) => b.stmts));
  /** @type {Map<number, Map<string, any> | null>} */
  const inEnv = new Map();
  for (const s of cfg.blocks.keys()) inEnv.set(s, null); // ⊥
  for (const e of cfg.entryStates) if (inEnv.has(e)) inEnv.set(e, new Map()); // 入口:全 ⊤

  const work = [...cfg.entryStates].filter((e) => cfg.blocks.has(e));
  let guard = 0;
  const limit = cfg.blocks.size * 40 + 10000; // 防御:格高度有限,正常远不会到
  while (work.length) {
    if (++guard > limit) break;
    const s = work.shift();
    const b = cfg.blocks.get(s);
    if (!b) continue;
    const out = transfer(b.stmts, new Map(inEnv.get(s) ?? []), blocked);
    for (const nx of b.successors) {
      if (!cfg.blocks.has(nx)) continue;
      const before = inEnv.get(nx);
      const merged = meet(before, out);
      const changed = before === null || before.size !== merged.size ||
        [...merged].some(([k, v]) => !before.has(k) || !Object.is(before.get(k), v));
      if (changed) { inEnv.set(nx, merged); work.push(nx); }
    }
  }
  /** @type {Map<number, Map<string, any>>} */
  const entryEnv = new Map();
  for (const [s, e] of inEnv) entryEnv.set(s, e ?? new Map());
  return { entryEnv, blocked };
}

/**
 * 用分析结果把 `obj[标识符]` 改写成 `obj["名字"]`(仅当该标识符在此处**必然**是某个字符串)。
 * 就地改写 cfg.blocks 里的语句。
 * @param {import('./control-flow.js').CFG} cfg
 * @returns {{ rewritten: number, sites: number }}
 */
export function inlineConstantKeys(cfg) {
  const { entryEnv, blocked } = analyze(cfg);
  let rewritten = 0;
  let sites = 0;
  for (const [s, b] of cfg.blocks) {
    // 同一段 AST 可能被多个状态共用(case fall-through / default 兜底)。就地改写会把
    // 「按 A 状态的环境算出的名字」写进 B 状态也在用的节点里 —— 先各自克隆一份再改。
    b.stmts = b.stmts.map((n) => t.cloneNode(n, true));
    const env = new Map(entryEnv.get(s) ?? []);
    transfer(b.stmts, env, blocked, (node, cur) => {
      if (!t.isMemberExpression(node) || !node.computed) return;
      if (!t.isIdentifier(node.property)) return;
      sites++;
      const v = cur.has(node.property.name) ? cur.get(node.property.name) : TOP;
      if (typeof v !== 'string') return;
      node.property = t.stringLiteral(v);
      rewritten++;
    });
  }
  return { rewritten, sites };
}
