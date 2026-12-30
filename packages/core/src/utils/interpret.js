// 只读抽象解释器 —— 沿恢复出的状态图单步「执行」,常量能算的算掉,算不掉的如实标未知。
//
// 为什么进 core:面对复杂平坦化脚本,把代码改回可读**不是唯一解法**;
// 把状态图走出来、把碎片拼串和位运算不透明谓词求值掉、然后在真正依赖环境的条件上停住,
// 就足以回答「谁决定走哪条分支」「这个字段是怎么算出来的」。改写是按家族的,解释是通用的。
//
// 与家族无关:本模块不认识任何派发编码。调用方通过 blockOf(state) 提供「该状态要执行的语句」
// 与后继列表,状态变量名由 stateVar 给出;三层 switch、三元链、apply 包裹都在调用方那边处理。
//
// ── 安全立场(比"能算多少"更重要)────────────────────────────────────────
// 本模块**宁可说不知道,也不能说错**。少算(退化成未知)只是少一条线索;
// 算错会直接变成错误结论 —— 这类错误在实战里代价极高(我们踩过)。所以:
//   · 只对**全部操作数已知**的运算求值,任何一侧未知立刻退化为未知;
//   · `typeof` 的结果单独建模为「非空字符串」,只用来吃掉 `!typeof(x)` 这类恒定谓词;
//   · 已知数组一旦作为实参/接收者流进无法建模的调用,立刻**污染**(此后读它一律未知)——
//     否则 `arr.push(x)` 之后再读 `arr.length` 会拿到过期的 0,读出来的"事实"是假的。
//
// 值域:{t:'k',v} 已知常量 | {t:'nestr'} typeof 的结果(必为非空字符串)
//       {t:'sym',d} 未知但知道来历(如 window.SVGTransform) | {t:'unk'} 未知
import * as t from '@babel/types';

export const K = (v) => ({ t: 'k', v });
export const UNK = { t: 'unk' };
export const NESTR = { t: 'nestr' };

/** 值的可读形态,用于展示与记录属性读取来历。 */
export function describe(x) {
  if (!x) return '?';
  if (x.t === 'k') return typeof x.v === 'string' ? JSON.stringify(x.v) : String(x.v);
  if (x.t === 'sym') return x.d;
  if (x.t === 'nestr') return 'typeof结果(非空串)';
  return '?';
}

function binop(op, a, b) {
  switch (op) {
    case '+': return a + b; case '-': return a - b; case '*': return a * b;
    case '/': return a / b; case '%': return a % b;
    case '&': return a & b; case '|': return a | b; case '^': return a ^ b;
    case '<<': return a << b; case '>>': return a >> b; case '>>>': return a >>> b;
    case '===': return a === b; case '!==': return a !== b;
    case '==': return a == b; case '!=': return a != b;
    case '<': return a < b; case '>': return a > b;
    case '<=': return a <= b; case '>=': return a >= b;
    default: return undefined; // instanceof / in 等一律不猜
  }
}

/**
 * 沿状态图单步解释。
 *
 * @param {any} start 起始状态
 * @param {object} opts
 * @param {(state:any) => ({stmts: any[], succ?: any[]} | null)} opts.blockOf 取某状态要执行的语句与后继
 * @param {string} opts.stateVar 状态变量名(执行完读它得到下一状态)
 * @param {Map<any,any>} [opts.assume] 人工假设:状态 → 指定的后继(条件依赖环境求不出值时用)
 * @param {number} [opts.maxSteps] 步数上限,默认 1000
 * @returns {{steps:Array, env:Map, reads:Map, stop:string, at:any}}
 *   steps[i] = {state, stmts, succ, notes:[{name,value}], next, branch:'resolved'|'assumed'|'unknown'|null}
 *   reads: 属性读取来历 → 首次出现的状态
 *   stop: 'return' | 'unknown-branch' | 'no-write' | 'unresolvable' | 'max-steps'
 */
export function interpret(start, opts) {
  const { blockOf, stateVar, assume = new Map(), maxSteps = 1000 } = opts;
  const env = new Map();
  const reads = new Map();
  const steps = [];
  // 流进无法建模的调用之后就不能再信任的对象。用 WeakSet 而不是复制,是为了保住别名关系:
  // `zg = Wl` 之后两者是同一个引用,污染其一即污染全部 —— 这正是我们要的语义。
  const tainted = new WeakSet();
  const isObj = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');
  const isK = (x) => !!x && x.t === 'k' && !(isObj(x.v) && tainted.has(x.v));
  const taint = (x) => { if (x && x.t === 'k' && isObj(x.v)) tainted.add(x.v); };
  // 展示用:被污染的对象要显式说破,不能让它看着像个普通值
  const dsc = (x) => (x && x.t === 'k' && isObj(x.v) && tainted.has(x.v) ? '<调用后已不可信>' : describe(x));

  let cur = start;
  let stop = 'max-steps';

  const noteRead = (d, state) => { if (!reads.has(d)) reads.set(d, state); };

  const ev = (n, state) => {
    if (!n) return UNK;
    if (t.isStringLiteral(n) || t.isNumericLiteral(n) || t.isBooleanLiteral(n)) return K(n.value);
    if (t.isNullLiteral(n)) return K(null);
    if (t.isIdentifier(n)) {
      if (n.name === 'undefined') return K(undefined);
      if (env.has(n.name)) return env.get(n.name);
      return { t: 'sym', d: n.name }; // 自由变量:window / document / 参数
    }
    if (t.isUnaryExpression(n)) {
      const a = ev(n.argument, state);
      if (n.operator === 'void') return K(undefined);
      if (n.operator === 'typeof') return isK(a) ? K(typeof a.v) : NESTR;
      if (n.operator === '!') {
        if (isK(a)) return K(!a.v);
        if (a.t === 'nestr') return K(false); // 非空串取反恒 false —— 不透明谓词的根
        return UNK;
      }
      if (isK(a) && (n.operator === '~' || n.operator === '-' || n.operator === '+')) {
        return K(n.operator === '~' ? ~a.v : n.operator === '-' ? -a.v : +a.v);
      }
      return UNK;
    }
    if (t.isBinaryExpression(n)) {
      const a = ev(n.left, state);
      const b = ev(n.right, state);
      if (n.operator === 'in') return { t: 'sym', d: `${dsc(a)} in ${dsc(b)}` };
      if (isK(a) && isK(b)) {
        const r = binop(n.operator, a.v, b.v);
        return r === undefined ? UNK : K(r);
      }
      return UNK;
    }
    if (t.isLogicalExpression(n)) {
      const a = ev(n.left, state);
      const b = ev(n.right, state); // 右侧一律求值:只读解释,重要的是记下属性读取
      if (!isK(a)) return UNK;
      if (n.operator === '&&') return a.v ? b : a;
      if (n.operator === '||') return a.v ? a : b;
      if (n.operator === '??') return a.v === undefined || a.v === null ? b : a;
      return UNK;
    }
    if (t.isConditionalExpression(n)) {
      const c = ev(n.test, state);
      return isK(c) ? ev(c.v ? n.consequent : n.alternate, state) : UNK;
    }
    if (t.isArrayExpression(n)) {
      const els = n.elements.map((e) => ev(e, state));
      return els.every(isK) ? K(els.map((e) => e.v)) : UNK;
    }
    if (t.isMemberExpression(n)) {
      const o = ev(n.object, state);
      const pv = n.computed ? ev(n.property, state) : K(n.property.name);
      // 已知数组只解「数字下标」与 length。别的键(push/concat…)一律当未知,
      // 免得把宿主函数漏进值域,也免得给出"看着像真的"的假事实。
      if (isK(o) && Array.isArray(o.v) && isK(pv)) {
        if (typeof pv.v === 'number') return K(o.v[pv.v]);
        if (pv.v === 'length') return K(o.v.length);
      }
      const d = `${dsc(o)}[${isK(pv) ? JSON.stringify(pv.v) : '?'}]`;
      noteRead(d, state);
      return { t: 'sym', d };
    }
    if (t.isAssignmentExpression(n)) {
      const val = n.operator === '=' ? ev(n.right, state) : (ev(n.right, state), UNK);
      if (t.isIdentifier(n.left)) env.set(n.left.name, val);
      else if (t.isMemberExpression(n.left)) {
        const o = ev(n.left.object, state);
        const pv = n.left.computed ? ev(n.left.property, state) : K(n.left.property.name);
        if (isK(o) && Array.isArray(o.v) && isK(pv) && isK(val) && typeof pv.v === 'number') {
          o.v[pv.v] = val.v;
        } else {
          taint(o); // 写不进模型的对象就别再假装知道它的内容
        }
      }
      return val;
    }
    if (t.isSequenceExpression(n)) {
      let last = UNK;
      for (const e of n.expressions) last = ev(e, state);
      return last;
    }
    if (t.isCallExpression(n) || t.isNewExpression(n)) {
      const args = n.arguments.map((a) => ev(a, state)); // 先求值,记下参数里的属性读取
      const callee = ev(n.callee, state);
      // 调用无法建模:凡是流进去的已知对象(含 `f.call(obj,…)` 的接收者)之后都不可信。
      args.forEach(taint);
      if (t.isMemberExpression(n.callee)) taint(ev(n.callee.object, state));
      return { t: 'sym', d: `${dsc(callee)}(…)` };
    }
    return UNK;
  };

  const exec = (node, state) => {
    if (t.isExpressionStatement(node)) { ev(node.expression, state); return null; }
    if (t.isVariableDeclaration(node)) {
      for (const d of node.declarations) {
        if (t.isIdentifier(d.id)) env.set(d.id.name, d.init ? ev(d.init, state) : K(undefined));
        else if (d.init) ev(d.init, state);
      }
      return null;
    }
    if (t.isReturnStatement(node)) { if (node.argument) ev(node.argument, state); return 'return'; }
    if (t.isNode(node)) { ev(node, state); return null; }
    return null;
  };

  for (let step = 0; step < maxSteps; step++) {
    const block = blockOf(cur);
    if (!block) { steps.push({ state: cur, stmts: null, succ: [], notes: [], next: null, branch: null }); stop = 'unresolvable'; break; }
    const { stmts, succ = [] } = block;
    const before = env.get(stateVar);
    env.delete(stateVar); // 用「本状态有没有写过 stateVar」判断是否还能往下走
    let ret = null;
    for (const s of stmts) if (exec(s, cur) === 'return') ret = 'return';

    // 本状态里被赋值过、且能求出值的变量,附在这一步上供展示
    const notes = [];
    for (const s of stmts) {
      collectAssignedNames(s).forEach((name) => {
        if (name === stateVar || !env.has(name)) return;
        if (notes.some((x) => x.name === name)) return;
        notes.push({ name, value: env.get(name) });
      });
    }

    const rec = { state: cur, stmts, succ, notes, next: null, branch: null };
    steps.push(rec);
    if (ret) { stop = 'return'; break; }

    const nx = env.get(stateVar);
    if (nx === undefined) { env.set(stateVar, before); stop = 'no-write'; break; }
    if (!isK(nx)) {
      const forced = assume.get(cur);
      if (forced === undefined) { rec.branch = 'unknown'; stop = 'unknown-branch'; break; }
      rec.branch = 'assumed';
      rec.next = forced;
      cur = forced;
      continue;
    }
    rec.branch = succ.length > 1 ? 'resolved' : null;
    rec.next = nx.v;
    cur = nx.v;
  }

  return { steps, env, reads, stop, at: cur };
}

/** 语句里所有被 `x = …` 直接赋值的标识符名(只看顶层形态,用于展示)。 */
function collectAssignedNames(node) {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (t.isAssignmentExpression(n) && t.isIdentifier(n.left)) out.push(n.left.name);
    if (t.isVariableDeclarator(n) && t.isIdentifier(n.id)) out.push(n.id.name);
    for (const key of ['expression', 'expressions', 'left', 'right', 'declarations', 'init', 'argument', 'body']) {
      const c = n[key];
      if (Array.isArray(c)) c.forEach(walk);
      else if (c && typeof c.type === 'string') walk(c);
    }
  };
  walk(node);
  return out;
}
