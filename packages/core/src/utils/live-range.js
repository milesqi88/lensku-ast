// 变量活跃区间拆分(web 构造)—— 把「一个名字装二十种东西」拆成二十个名字。
//
// 为什么需要:混淆器常把短名跨用途复用到极致:同一批名字的赋值来源是
// 字符串 724 次、位运算 354 次、`o = document` 322 次、调用结果 168 次……
// 读代码的人看到 `o` 完全无从判断此刻它是字符串、数字还是 DOM 对象。
//
// 做法是寄存器分配里的经典 **web 构造**:先算到达定义,再把「共享同一个使用点」的定义并起来,
// 每个连通块(web)换一个新名字。这是纯改名,**不改变到达定义,因此也不会提高常量传播的精度**
// —— 它买的是「能不能跟读」,不是分析数字。
//
// ── 安全边界(证不出来就整个名字不动)────────────────────────────────────
//   · 被任何嵌套函数**引用**过的名字不碰(闭包看的是同一个绑定,拆开就变了);
//   · 在 CFG 之外还有引用的名字不碰(循环之后的代码可能还读它);
//   · 带初值的声明符、状态变量不碰;
//   · 块内 `if` 臂里的定义按「可能到达」处理(只加不杀)—— 过近似只会让 web 合并得更多,
//     即少拆几个,永远不会拆错。

import * as t from '@babel/types';

/** 遍历时把「求值顺序」还原出来:先读后写。 */
function walkBlock(stmts, on) {
  /**
   * @param {any} node
   * @param {boolean} mayOnly  处于 if 臂里:定义只算「可能到达」,不杀死旧定义
   */
  const expr = (node, mayOnly) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    if (t.isFunction(node)) return; // 嵌套函数体不在本块的求值序里(其中的名字已被拉黑)
    if (t.isAssignmentExpression(node)) {
      expr(node.right, mayOnly);
      if (t.isIdentifier(node.left)) {
        // `x += y` 的 x 既是读又是写,而且**读写共用同一个标识符节点** —— 拆开就没法改名了,
        // 必须让它和到达此处的定义并进同一个 web。
        on({ kind: node.operator === '=' ? 'def' : 'rw', name: node.left.name, node: node.left, mayOnly });
      } else {
        expr(node.left, mayOnly);
      }
      return;
    }
    if (t.isUpdateExpression(node) && t.isIdentifier(node.argument)) {
      on({ kind: 'rw', name: node.argument.name, node: node.argument, mayOnly });
      return;
    }
    if (t.isMemberExpression(node)) {
      expr(node.object, mayOnly);
      if (node.computed) expr(node.property, mayOnly);
      return; // 非计算属性名不是变量引用
    }
    if (t.isIdentifier(node)) { on({ kind: 'use', name: node.name, node }); return; }
    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach((c) => expr(c, mayOnly));
      else expr(child, mayOnly);
    }
  };

  const stmt = (node, mayOnly) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    if (t.isFunction(node)) return;
    if (t.isExpressionStatement(node)) { expr(node.expression, mayOnly); return; }
    if (t.isReturnStatement(node) || t.isThrowStatement(node)) { expr(node.argument, mayOnly); return; }
    if (t.isVariableDeclaration(node)) {
      for (const d of node.declarations) {
        if (d.init) expr(d.init, mayOnly);
        if (t.isIdentifier(d.id)) on({ kind: 'def', name: d.id.name, node: d.id, mayOnly });
      }
      return;
    }
    if (t.isIfStatement(node)) {
      expr(node.test, mayOnly);
      for (const arm of [node.consequent, node.alternate]) {
        if (!arm) continue;
        const body = t.isBlockStatement(arm) ? arm.body : [arm];
        body.forEach((s) => stmt(s, true)); // 臂内:可能到达
      }
      return;
    }
    if (t.isBlockStatement(node)) { node.body.forEach((s) => stmt(s, mayOnly)); return; }
    if (t.isBreakStatement(node) || t.isContinueStatement(node) || t.isEmptyStatement(node)) return;
    // 循环 / switch / try:执行次数与顺序不确定 → 里面的一切都按「可能」处理
    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach((c) => stmt(c, true));
      else stmt(child, true);
    }
  };

  stmts.forEach((s) => stmt(s, false));
}

/** 找出所有「在嵌套函数里被引用」的名字 —— 这些名字一律不拆。 */
function namesUsedInClosures(cfg) {
  const out = new Set();
  const scan = (node, inFn) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    const nowInFn = inFn || t.isFunction(node);
    if (inFn && t.isIdentifier(node)) out.add(node.name);
    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach((c) => scan(c, nowInFn));
      else scan(child, nowInFn);
    }
  };
  for (const b of cfg.blocks.values()) for (const s of b.stmts) scan(s, false);
  return out;
}

class UnionFind {
  constructor() { this.parent = new Map(); }
  find(x) {
    if (!this.parent.has(x)) { this.parent.set(x, x); return x; }
    let r = x;
    while (this.parent.get(r) !== r) r = this.parent.get(r);
    while (this.parent.get(x) !== r) { const n = this.parent.get(x); this.parent.set(x, r); x = n; }
    return r;
  }
  union(a, b) { const ra = this.find(a); const rb = this.find(b); if (ra !== rb) this.parent.set(ra, rb); }
}

/**
 * 按活跃区间把变量拆开重命名。就地改写 cfg.blocks 里的语句。
 *
 * @param {import('./control-flow.js').CFG} cfg
 * @param {object} [opt]
 * @param {Set<string>} [opt.skip]   额外不碰的名字(如在 CFG 之外还有引用的)
 * @param {(base: string, k: number) => string} [opt.name]  新名字生成器
 * @returns {{ renamed: number, webs: number, added: string[] }}
 */
export function splitLiveRanges(cfg, opt = {}) {
  const skip = new Set(opt.skip ?? []);
  skip.add(cfg.stateVar);
  for (const n of namesUsedInClosures(cfg)) skip.add(n);
  // 收集全部已有标识符,生成新名时避开(否则可能撞上混淆器自己的名字)
  const taken = new Set();
  const collectNames = (n) => {
    if (!n || typeof n !== 'object' || typeof n.type !== 'string') return;
    if (t.isIdentifier(n)) taken.add(n.name);
    for (const key of t.VISITOR_KEYS[n.type] ?? []) {
      const c = n[key];
      if (Array.isArray(c)) c.forEach(collectNames);
      else collectNames(c);
    }
  };
  for (const b of cfg.blocks.values()) for (const s2 of b.stmts) collectNames(s2);
  const mkName = opt.name ?? ((base, k) => {
    let name = `${base}_${k}`;
    for (let i = 2; taken.has(name); i++) name = `${base}_${k}_${i}`;
    taken.add(name);
    return name;
  });

  // 同一段 AST 可能被多个状态共用,改名前先各自克隆
  for (const b of cfg.blocks.values()) b.stmts = b.stmts.map((n) => t.cloneNode(n, true));

  // ── 1. 收集每块的事件序列,给每个定义编号 ──────────────────────────
  const defs = []; // {name, node}
  /** @type {Map<number, Array<{kind:string,name:string,node:any,mayOnly?:boolean,id?:number}>>} */
  const events = new Map();
  for (const [s, b] of cfg.blocks) {
    const ev = [];
    walkBlock(b.stmts, (e) => {
      if (skip.has(e.name)) return;
      if (e.kind === 'def' || e.kind === 'rw') { e.id = defs.length; defs.push({ name: e.name, node: e.node }); }
      ev.push(e);
    });
    events.set(s, ev);
  }
  if (defs.length === 0) return { renamed: 0, webs: 0, added: [] };

  // ⊥ 定义:「声明了但还没赋值」,让未初始化读取也有归属
  const bottom = new Map(); // name -> id
  for (const d of defs) {
    if (bottom.has(d.name)) continue;
    bottom.set(d.name, defs.length);
    defs.push({ name: d.name, node: null });
  }

  // ── 2. 到达定义(块级不动点)──────────────────────────────────────
  const gen = new Map();  // state -> Map<name, Set<id>>
  const kill = new Map(); // state -> Set<name>(块内有「必然发生」的定义)
  for (const [s, ev] of events) {
    const g = new Map();
    const k = new Set();
    for (const e of ev) {
      if (e.kind !== 'def' && e.kind !== 'rw') continue;
      if (e.mayOnly) {
        if (!g.has(e.name)) g.set(e.name, new Set());
        g.get(e.name).add(e.id);
      } else {
        g.set(e.name, new Set([e.id])); // 必然定义:覆盖块内之前的
        k.add(e.name);
      }
    }
    gen.set(s, g);
    kill.set(s, k);
  }

  const inSet = new Map(); // state -> Map<name, Set<id>>
  for (const s of cfg.blocks.keys()) inSet.set(s, new Map());
  for (const e of cfg.entryStates) {
    if (!inSet.has(e)) continue;
    const m = new Map();
    for (const [name, id] of bottom) m.set(name, new Set([id]));
    inSet.set(e, m);
  }
  const outOf = (s) => {
    const out = new Map();
    for (const [name, ids] of inSet.get(s)) if (!kill.get(s).has(name)) out.set(name, new Set(ids));
    for (const [name, ids] of gen.get(s)) {
      if (!out.has(name)) out.set(name, new Set());
      for (const id of ids) out.get(name).add(id);
    }
    return out;
  };
  const work = [...cfg.entryStates].filter((e) => cfg.blocks.has(e));
  let guard = 0;
  const limit = cfg.blocks.size * 60 + 100000;
  while (work.length && ++guard < limit) {
    const s = work.shift();
    const out = outOf(s);
    for (const nx of cfg.blocks.get(s).successors) {
      if (!cfg.blocks.has(nx)) continue;
      const cur = inSet.get(nx);
      let changed = false;
      for (const [name, ids] of out) {
        if (!cur.has(name)) { cur.set(name, new Set(ids)); changed = true; continue; }
        const set = cur.get(name);
        for (const id of ids) if (!set.has(id)) { set.add(id); changed = true; }
      }
      if (changed) work.push(nx);
    }
  }

  // ── 3. 并查集:共享同一个使用点的定义并成一个 web ──────────────────
  const uf = new UnionFind();
  /** @type {Array<{node:any, defIds:number[]}>} */
  const useSites = [];
  for (const [s, ev] of events) {
    const cur = new Map();
    for (const [name, ids] of inSet.get(s)) cur.set(name, new Set(ids));
    for (const e of ev) {
      if (e.kind === 'use' || e.kind === 'rw') {
        const ids = [...(cur.get(e.name) ?? [])];
        for (let i = 1; i < ids.length; i++) uf.union(ids[0], ids[i]);
        if (e.kind === 'rw') {
          for (const id of ids) uf.union(e.id, id); // 读写同节点 → 与旧 web 强制同名
          cur.set(e.name, new Set([e.id, ...ids]));
          continue;
        }
        if (ids.length === 0) continue; // 到达不了:该使用点不可达,不参与
        useSites.push({ node: e.node, defIds: ids });
      } else if (e.mayOnly) {
        if (!cur.has(e.name)) cur.set(e.name, new Set());
        cur.get(e.name).add(e.id);
      } else {
        cur.set(e.name, new Set([e.id]));
      }
    }
  }

  // ── 4. 每个 web 一个新名字;只有一个 web 的名字保持原样 ────────────
  // 只统计**真的被引用到**的 web:⊥ 若没有任何使用点到达它,就是个空壳,
  // 算进去会让「只有一个 web 的名字」看起来有两个,于是白改一遍名。
  const liveRoots = new Set();
  for (let id = 0; id < defs.length; id++) if (defs[id].node) liveRoots.add(uf.find(id));
  for (const u of useSites) liveRoots.add(uf.find(u.defIds[0]));

  const websByName = new Map(); // name -> Map<root, webIndex>
  for (let id = 0; id < defs.length; id++) {
    const root = uf.find(id);
    if (!liveRoots.has(root)) continue;
    const name = defs[id].name;
    if (!websByName.has(name)) websByName.set(name, new Map());
    const m = websByName.get(name);
    if (!m.has(root)) m.set(root, m.size);
  }
  const nameOfRoot = new Map(); // root -> 新名字
  const added = [];
  let webs = 0;
  for (const [name, m] of websByName) {
    webs += m.size;
    if (m.size <= 1) continue; // 只有一个 web:不改名
    for (const [root, idx] of m) {
      const fresh = mkName(name, idx + 1);
      nameOfRoot.set(root, fresh);
      added.push(fresh);
    }
  }
  if (nameOfRoot.size === 0) return { renamed: 0, webs, added: [] };

  let renamed = 0;
  for (let id = 0; id < defs.length; id++) {
    const d = defs[id];
    if (!d.node) continue; // ⊥ 无节点
    const fresh = nameOfRoot.get(uf.find(id));
    if (fresh) { d.node.name = fresh; renamed++; }
  }
  for (const u of useSites) {
    const fresh = nameOfRoot.get(uf.find(u.defIds[0]));
    if (fresh) { u.node.name = fresh; renamed++; }
  }
  return { renamed, webs, added };
}
