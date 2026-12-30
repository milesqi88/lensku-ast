// 字符串分片拼接折叠:把拆成碎片、再用 += 打散到无关语句之间的字符串重组回完整字面量。
//
// 目标形态(片段被无关语句故意隔开,故不能按「相邻链」匹配):
//   Qn = "ob";          ← 锚点(绝对赋值,字面量)
//   So = pn;            ← 无关语句,不影响
//   Qn += "jec";
//   co = 9;
//   Qn += "t";          ← 折叠后:Qn = "object";
//
// 附带处理常见的反转惯用法:
//   xo = "llac"; xo = xo.split("").reverse().join("");   →   xo = "call";
//
// 做法:对每个语句序列做**直线常量字符串传播** —— 顺序扫描,同时跟踪多个变量的已知串值;
// 碰到对某个被跟踪变量的**任何其他读或写**就地「结算」(把累计值写回锚点、删掉已折叠的语句),
// 保证结算点之前的可观测值与原来逐字一致。
//
// 安全闸门:
//   - 锚点必须是绝对赋值 `X = "字面量"`(或 `var X = "字面量"`)—— 不能从 `+=` 起头,
//     否则在循环里重复执行时会把上一轮的残值也算进去;
//   - 被任何嵌套函数引用(读或写)的变量一律不跟踪 —— 闭包可能在中途观测到部分值;
//   - 遇到该变量的任何其他形态读/写(含嵌套语句里的)立即结算,不猜;
//   - 累计长度设上限,防病态膨胀。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { mentions, cannotThrow, partialUnobservable, noClosureRefs, escapesSequence, scopeIsOpaque, nameIsOpaque } from '../src/utils/dataflow.js';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

const MAX_LEN = 1 << 16;

/** 是否 `X.split("").reverse().join("")`,且对象正是 name。 */
function isReverseIdiom(node, name) {
  // join("")
  if (!t.isCallExpression(node) || node.arguments.length !== 1 || !t.isStringLiteral(node.arguments[0], { value: '' })) return false;
  if (!t.isMemberExpression(node.callee) || node.callee.computed || !t.isIdentifier(node.callee.property, { name: 'join' })) return false;
  // reverse()
  const rev = node.callee.object;
  if (!t.isCallExpression(rev) || rev.arguments.length !== 0) return false;
  if (!t.isMemberExpression(rev.callee) || rev.callee.computed || !t.isIdentifier(rev.callee.property, { name: 'reverse' })) return false;
  // split("")
  const sp = rev.callee.object;
  if (!t.isCallExpression(sp) || sp.arguments.length !== 1 || !t.isStringLiteral(sp.arguments[0], { value: '' })) return false;
  if (!t.isMemberExpression(sp.callee) || sp.callee.computed || !t.isIdentifier(sp.callee.property, { name: 'split' })) return false;
  return t.isIdentifier(sp.callee.object, { name });
}





/** @type {import('../../../types').Transform} */
export default {
  name: 'fold-string-concat',
  description: '折叠被无关语句打散的字符串分片拼接(含 split/reverse/join 反转惯用法)',
  idempotent: true,

  run(ast, ctx) {
    let folded = 0;
    let reversedCount = 0;
    let chains = 0;

    /** 处理一段语句序列。 */
    const processSeq = (body, seqPath) => {
      if (!Array.isArray(body) || body.length < 2) return;
      /** name → { value, anchor: node, anchorSet(v), foldIdx: number[] } */
      const tracked = new Map();
      const remove = new Set();
      const trackOk = new Map(); // name → 是否可跟踪(缓存)
      if (scopeIsOpaque(seqPath)) return; // with/eval/arguments 让静态引用分析失效,整段放弃
      const unobsCache = new Map();
      const unobs = (n) => { if(!unobsCache.has(n)) unobsCache.set(n, partialUnobservable(seqPath, n)); return unobsCache.get(n); };

      const canTrack = (name) => {
        if (!trackOk.has(name)) trackOk.set(name, noClosureRefs(seqPath, name) && !nameIsOpaque(seqPath, name));
        return trackOk.get(name);
      };

      /** 结算:把累计值写回锚点,标记已折叠语句待删。 */
      const flush = (name) => {
        const rec = tracked.get(name);
        if (!rec) return;
        tracked.delete(name);
        if (rec.foldIdx.length === 0) return;
        rec.anchorSet(rec.value);
        for (const i of rec.foldIdx) remove.add(i);
        folded += rec.foldIdx.length;
        chains++;
      };
      const flushAll = () => { for (const n of [...tracked.keys()]) flush(n); };

      for (let i = 0; i < body.length; i++) {
        const s = body[i];

        // 1) 锚点:X = "lit" / var X = "lit"(含 `var x = "a", y = "b"` 多声明符)
        /** @type {{name:string, value:string, set:(v:string)=>void}[]} */
        const anchors = [];
        if (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression, { operator: '=' }) &&
            t.isIdentifier(s.expression.left) && t.isStringLiteral(s.expression.right)) {
          const e = s.expression;
          anchors.push({ name: e.left.name, value: e.right.value, set: (v) => { e.right = t.stringLiteral(v); } });
        } else if (t.isVariableDeclaration(s) && s.kind === 'var') {
          // 只认 var:const 的 `+=` 必抛 TypeError、let 有 TDZ,折叠会把这些错误一并抹掉
          for (const d of s.declarations) {
            if (!t.isIdentifier(d.id) || !d.init || !t.isStringLiteral(d.init)) continue;
            const nm = d.id.name;
            // 同一条声明语句里若有别的声明符读它(`var a = "ob", b = a;`),折叠会让 b 读到完整值
            if (s.declarations.some((o) => o !== d && (mentions(o.init, nm) || mentions(o.id, nm)))) continue;
            anchors.push({ name: nm, value: d.init.value, set: (v) => { d.init = t.stringLiteral(v); } });
          }
        }
        if (anchors.length) {
          // 此语句提到的被跟踪变量一律先结算(含被本次覆盖的锚点变量本身、以及其他声明符读到的变量)
          for (const n of [...tracked.keys()]) if (mentions(s, n)) flush(n);
          for (const a of anchors) {
            if (canTrack(a.name)) tracked.set(a.name, { value: a.value, anchorSet: a.set, foldIdx: [] });
          }
          continue;
        }

        // 2) X += "lit"(X 正被跟踪)
        if (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression, { operator: '+=' }) &&
            t.isIdentifier(s.expression.left) && t.isStringLiteral(s.expression.right)) {
          const name = s.expression.left.name;
          const rec = tracked.get(name);
          if (rec) {
            if (rec.value.length + s.expression.right.value.length > MAX_LEN) { flush(name); continue; }
            rec.value += s.expression.right.value;
            rec.foldIdx.push(i);
            continue;
          }
          // 未跟踪:它读了未知的 X,无事可做
          continue;
        }

        // 3) X = X.split("").reverse().join("")(X 正被跟踪)
        if (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression, { operator: '=' }) &&
            t.isIdentifier(s.expression.left)) {
          const name = s.expression.left.name;
          const rec = tracked.get(name);
          if (rec && isReverseIdiom(s.expression.right, name)) {
            rec.value = rec.value.split('').reverse().join(''); // 按码元反转,与 split("") 逐位一致(码点反转会改错代理对)
            rec.foldIdx.push(i);
            reversedCount++;
            continue;
          }
        }

        // 4a) 可能跳出序列的语句(break/continue/return/throw,含嵌套在 if 里的):
        //     运行时可能就停在部分值上,故就地全部结算,其后的片段保持原样。
        if (tracked.size && escapesSequence(s)) { flushAll(); continue; }

        // 4b) 其他语句:凡提到某个被跟踪变量,就地结算(该处之前的可观测值保持逐字一致)
        for (const name of [...tracked.keys()]) {
          if (mentions(s, name)) flush(name);
        }
        // 防「异常在中途抛出、被捕获后读到部分值」:跨不过可能抛异常的语句 ——
        // 除非该变量的部分值可证不可观测(catch/finally 不读、try 后即被覆写)。
        if (tracked.size && !cannotThrow(s, seqPath.scope)) {
          for (const name of [...tracked.keys()]) if (!unobs(name)) flush(name);
        }
      }
      flushAll();

      if (remove.size) {
        const kept = body.filter((_, i) => !remove.has(i));
        body.length = 0;
        body.push(...kept);
      }
    };

    traverse(ast, {
      Block(path) { processSeq(path.node.body, path); },
      SwitchCase(path) { processSeq(path.node.consequent, path); },
    });

    const changed = folded;
    ctx.log(`fold-string-concat: 折叠 ${folded} 条分片(${chains} 条链${reversedCount ? `,含 ${reversedCount} 处反转` : ''})`);
    return { changed, note: `${chains} 条拼接链折叠(${folded} 条分片${reversedCount ? `,${reversedCount} 反转` : ''})` };
  },
};
