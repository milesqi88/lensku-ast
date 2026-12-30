// 从「跳出块」脚手架里还原 if/else —— relooper 的产物到人手写结构的最后一步。
//
// 混淆器(以及我们自己的 recover-control-flow)会把 if/else 摊平成带标签的块 + 跳出:
//   _$L0: {
//     …前缀…
//     if (!Qn) { break _$L0; }   ← 跳出 = 跳过标签块里剩下的一切
//     Jo = 1;
//   }
// `break L` 的语义就是「跳过标签块内其后的所有语句」,所以把那些语句搬进对侧分支即可:
//   …前缀…
//   if (!Qn) {} else { Jo = 1; }     (再交给 simplify-control-flow 化成 `if (Qn) { Jo = 1; }`)
//
// 只处理**恰有一处 break 指向它**的标签块,且从 break 到标签
// 之间只能穿过 BlockStatement / IfStatement —— 一旦穿过循环、switch、try,`break L` 的含义
// 就不再是「跳过其后语句」那么简单(还要跳出循环的剩余迭代),一律放弃。

import _traverse from '@babel/traverse';
import * as t from '@babel/types';

const traverse = /** @type {any} */ (_traverse).default ?? _traverse;

/** 收集指向 name 的 break(不进入会重新绑定同名标签的子树)。 */
function breaksTargeting(labelPath, name) {
  const out = [];
  labelPath.traverse({
    BreakStatement(p) {
      if (p.node.label && p.node.label.name === name) out.push(p);
    },
  });
  return out;
}

/**
 * 从 break 往外走到标签体,逐层收集「其后会被跳过的语句」。
 * 返回 { groups, owner } 或 null(路径上有循环/try/switch 等则放弃)。
 * groups 由内到外,每项是 { block, index } —— block.body 中 index 之后的语句会被跳过。
 */
function collectSkipped(breakPath, labelNode) {
  const groups = [];
  let cur = breakPath;
  for (let guard = 0; guard < 64; guard++) {
    const block = cur.parentPath;
    if (!block || !block.isBlockStatement()) return null;
    const idx = block.node.body.indexOf(cur.node);
    if (idx < 0) return null;
    groups.push({ block, index: idx });
    if (block.node === labelNode) return { groups };      // 这一层就是标签体,收集完毕
    const owner = block.parentPath;
    if (!owner) return null;
    if (owner.isIfStatement() || owner.isBlockStatement()) { cur = owner; continue; }
    return null;                                          // 穿过循环/switch/try/函数 → 放弃
  }
  return null;
}

/** @type {import('../../../types').Transform} */
export default {
  name: 'recover-if-else',
  description: '把「标签块 + 唯一 break」的跳出脚手架还原成 if/else 嵌套结构',
  idempotent: true,

  run(ast, ctx) {
    let recovered = 0;
    let skipped = 0;

    // 自内向外处理:先收集,再改写(改写会动 AST,不能边遍历边改)
    const candidates = [];
    traverse(ast, {
      LabeledStatement(path) {
        if (!t.isBlockStatement(path.node.body)) return;
        const name = path.node.label.name;
        const brks = breaksTargeting(path, name);
        if (brks.length !== 1) { skipped++; return; }
        const info = collectSkipped(brks[0], path.node.body);
        if (!info) { skipped++; return; }
        // break 必须是所在块的末句(其后是死代码,不在本 transform 的职责内)
        const innermost = info.groups[0];
        if (innermost.index !== innermost.block.node.body.length - 1) { skipped++; return; }
        // 直接拥有 break 的必须是个 if(才有「对侧分支」可搬)
        const ifPath = innermost.block.parentPath;
        if (!ifPath || !ifPath.isIfStatement()) { skipped++; return; }
        // 只有「直接包含该 if 的那一层」可以搬:那一层里「if 之后」正好等价于「没跳」。
        // 再往外的层不行 —— 那些语句在根本没进外层 if 的路径上也会执行,搬进来就丢了。
        // (fuzz 抓到的反例:`L:{ if(b3){ if(b2){break L;} s1; } s3; }`,s3 在 b3 为假时仍须执行)
        if (info.groups.slice(2).some((g) => g.index !== g.block.node.body.length - 1)) { skipped++; return; }
        candidates.push({ path, brkPath: brks[0], groups: info.groups, ifPath, inConsequent: ifPath.node.consequent === innermost.block.node });
      },
    });

    for (const c of candidates) {
      if (!c.path.node || c.path.removed) continue;
      // 按「执行顺序」拼出会被跳过的语句:由内到外,每层取其后的部分
      const moved = [];
      for (const g of c.groups) moved.push(...g.block.node.body.slice(g.index + 1));

      // 从原位置摘掉(由外到内改,避免影响尚未处理层的下标)
      for (let i = c.groups.length - 1; i >= 0; i--) {
        const g = c.groups[i];
        g.block.node.body.length = g.index + 1;
      }
      // 去掉 break 本身
      const inner = c.groups[0].block.node.body;
      inner.length = c.groups[0].index;

      // 搬进对侧分支:break 在 consequent 就并进 alternate,反之亦然
      const ifNode = c.ifPath.node;
      if (c.inConsequent) {
        const tail = ifNode.alternate ? (t.isBlockStatement(ifNode.alternate) ? ifNode.alternate.body : [ifNode.alternate]) : [];
        ifNode.alternate = t.blockStatement([...tail, ...moved]);
      } else {
        const head = t.isBlockStatement(ifNode.consequent) ? ifNode.consequent.body : [ifNode.consequent];
        ifNode.consequent = t.blockStatement([...head, ...moved]);
      }

      // 标签已无人跳转 —— 拆掉标签与块壳
      c.path.replaceWithMultiple(c.path.node.body.body);
      recovered++;
    }

    ctx.log(`recover-if-else: 还原 ${recovered} 个标签块为 if/else${skipped ? `,跳过 ${skipped}` : ''}`);
    return { changed: recovered, note: `${recovered} 个跳出块还原为 if/else` };
  },
};
