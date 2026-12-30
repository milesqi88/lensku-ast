import { createContext } from './context.js';
import { parseCode, generateCode } from './utils/ast.js';

/**
 * @typedef {import('../../../types').Transform} Transform
 * @typedef {import('../../../types').Context} Context
 * @typedef {import('../../../types').Recipe} Recipe
 * @typedef {import('../../../types').RecipeStep} RecipeStep
 * @typedef {import('./registry.js').Registry} Registry
 */

/**
 * 一个快照:某一步执行后的**源码字符串** + 元信息。
 * 存代码而非 AST:Babel transform 原地修改 AST,存 AST 会让所有快照指向同一份被改烂的树,
 * undo/diff 失真。反混淆本就是 code -> code,存代码可得到真正的 undo 与 diff。
 * @typedef {object} Snapshot
 * @property {number} index    序号(0 = raw)
 * @property {string} label    描述(raw / transform 名)
 * @property {string} code     该步执行后的源码
 * @property {number} changed  该步改动计数
 */

/**
 * 流水线运行器 —— 配方模型的核心。
 *
 *   构建是交互的:load -> apply -> apply -> ... -> save
 *   重放是确定的:run(recipe) 从 raw 一键复现
 *
 * 每次 apply 产生一个编号快照,已 apply 的序列可直接固化为声明式配方。
 */
export class Pipeline {
  /**
   * @param {object} opts
   * @param {Registry} opts.registry
   * @param {Context} [opts.context]
   * @param {(name: string) => Transform} [opts.resolve]  自定义解析(用于站点私有 `site:name`)
   */
  constructor(opts) {
    this.registry = opts.registry;
    this.context = opts.context ?? createContext();
    this.resolve = opts.resolve ?? ((name) => this.registry.get(name));
    /** @type {Snapshot[]} */
    this.snapshots = [];
    /** 已 apply 的步骤(用于 save 成配方)。 @type {RecipeStep[]} */
    this.history = [];
  }

  /**
   * 载入源码,建立初始快照 000-raw。
   * @param {string} code
   * @returns {this}
   */
  load(code) {
    this.snapshots = [{ index: 0, label: 'raw', code, changed: 0 }];
    this.history = [];
    return this;
  }

  /** 当前源码(最后一个快照)。 */
  get code() {
    const last = this.snapshots[this.snapshots.length - 1];
    if (!last) throw new Error('尚未 load 源码');
    return last.code;
  }

  /**
   * 应用一个 transform,产生新快照。
   * @param {string} name
   * @param {object} [opts]
   * @param {Record<string, unknown>} [opts.options]
   * @param {'fixpoint'|number} [opts.repeat]
   * @returns {Snapshot}
   */
  apply(name, opts = {}) {
    const transform = this.resolve(name);
    const ast = parseCode(this.code);

    // detect 推断 options,显式 options 覆盖之。
    let detected = null;
    if (transform.detect) {
      detected = transform.detect(ast, this.context);
      if (detected === null && !opts.options) {
        // 探测判定不适用且未强制 —— 记零改动快照(代码不变),便于观察。
        return this._commit(name, this.code, 0, stepOf(name, opts));
      }
    }
    const options = { ...(detected ?? {}), ...(opts.options ?? {}) };
    const total = runStepOnAst(ast, transform, this.context, options, opts.repeat);
    return this._commit(name, generateCode(ast), total, stepOf(name, opts));
  }

  /**
   * 应用一组 transform,可整组反复到不动点。
   *
   * 归一化类 transform 互相生成工作(restore-sequence 拆出的语句里又有新的短路/三元),
   * 单步 fixpoint 收敛不了这种交叉产出,整组 fixpoint 才行。
   * 组内共用一棵 AST —— 步与步之间不重复 parse/generate,故比等量单步更快。
   *
   * @param {RecipeUseStep[]} steps
   * @param {object} [opts]
   * @param {'fixpoint'|number} [opts.repeat]
   * @param {string} [opts.label]
   * @returns {Snapshot}
   */
  applyGroup(steps, opts = {}) {
    const ast = parseCode(this.code);
    const maxRounds = opts.repeat === 'fixpoint' ? 50 : typeof opts.repeat === 'number' ? opts.repeat : 1;

    let total = 0;
    let rounds = 0;
    for (let r = 0; r < maxRounds; r++) {
      let roundChanged = 0;
      for (const step of steps) {
        if (step.disabled) continue;
        const transform = this.resolve(step.use);
        let detected = null;
        if (transform.detect) {
          detected = transform.detect(ast, this.context);
          if (detected === null && !step.options) continue;
        }
        const options = { ...(detected ?? {}), ...(step.options ?? {}) };
        roundChanged += runStepOnAst(ast, transform, this.context, options, step.repeat);
      }
      rounds++;
      total += roundChanged;
      if (opts.repeat === 'fixpoint' && roundChanged === 0) break;
      if (opts.repeat == null) break;
    }

    const label = opts.label ?? `group(${steps.map((s) => s.use).join('+')})`;
    /** @type {RecipeGroupStep} */
    const historyStep = { group: steps.map((s) => ({ ...s })) };
    if (opts.repeat != null) historyStep.repeat = opts.repeat;
    if (opts.label) historyStep.label = opts.label;
    const snap = this._commit(label, generateCode(ast), total, historyStep);
    snap.rounds = rounds;
    return snap;
  }

  /**
   * 只探测不改动 —— 看某 transform 是否适用及其推断 options。
   * @param {string} name
   * @returns {Record<string, unknown> | null}
   */
  detect(name) {
    const transform = this.resolve(name);
    if (!transform.detect) return {};
    return transform.detect(parseCode(this.code), this.context);
  }

  /** 回退一步。 */
  undo() {
    if (this.snapshots.length <= 1) throw new Error('已在 raw,无法再回退');
    this.snapshots.pop();
    this.history.pop();
    return this.snapshots[this.snapshots.length - 1];
  }

  /** 列出所有快照的简报。 */
  list() {
    return this.snapshots.map((s) => ({ index: s.index, label: s.label, changed: s.changed }));
  }

  /**
   * 上一快照 vs 当前快照的源码(供 CLI 做 diff)。
   * @returns {{ before: string, after: string }}
   */
  diffPair() {
    const n = this.snapshots.length;
    const after = this.snapshots[n - 1].code;
    const before = n >= 2 ? this.snapshots[n - 2].code : after;
    return { before, after };
  }

  /**
   * 把已 apply 的历史固化为配方对象。
   * @param {object} [meta]
   * @param {string} [meta.name]
   * @param {string} [meta.input]
   * @param {string} [meta.expected]
   * @param {Record<string, unknown>} [meta.config]
   * @returns {Recipe}
   */
  toRecipe(meta = {}) {
    return {
      name: meta.name ?? 'unnamed',
      input: meta.input ?? '',
      ...(meta.expected ? { expected: meta.expected } : {}),
      ...(meta.config ? { config: meta.config } : {}),
      steps: this.history.map((s) => ({ ...s })),
    };
  }

  /**
   * 确定性重放一份配方(需先 load 好 raw)。
   * @param {Recipe} recipe
   * @returns {this}
   */
  run(recipe) {
    for (const step of recipe.steps) {
      if (step.disabled) continue;
      if ('group' in step) this.applyGroup(step.group, { repeat: step.repeat, label: step.label });
      else this.apply(step.use, { options: step.options, repeat: step.repeat });
    }
    return this;
  }

  /**
   * @param {string} label
   * @param {string} code
   * @param {number} changed
   * @param {RecipeStep} historyStep  写入配方历史的条目
   * @returns {Snapshot}
   */
  _commit(label, code, changed, historyStep) {
    /** @type {Snapshot} */
    const snap = { index: this.snapshots.length, label, code, changed };
    this.snapshots.push(snap);
    this.history.push(historyStep);
    return snap;
  }
}

/**
 * 在给定 AST 上执行一个 transform,支持自身 repeat。返回累计改动数。
 * @param {import('@babel/types').File} ast
 * @param {Transform} transform
 * @param {Context} ctx
 * @param {Record<string, unknown>} options
 * @param {'fixpoint'|number} [repeat]
 * @returns {number}
 */
function runStepOnAst(ast, transform, ctx, options, repeat) {
  const rounds = repeat === 'fixpoint' ? 100 : typeof repeat === 'number' ? repeat : 1;
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    const res = transform.run(ast, ctx, options);
    const changed = res?.changed ?? 0;
    total += changed;
    if (repeat === 'fixpoint' && changed === 0) break;
    if (repeat == null) break;
  }
  return total;
}

/**
 * @param {string} name
 * @param {{ options?: Record<string, unknown>, repeat?: 'fixpoint'|number }} opts
 * @returns {RecipeStep}
 */
function stepOf(name, opts) {
  /** @type {RecipeStep} */
  const step = { use: name };
  if (opts.options && Object.keys(opts.options).length) step.options = opts.options;
  if (opts.repeat != null) step.repeat = opts.repeat;
  return step;
}
