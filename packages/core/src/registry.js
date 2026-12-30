/**
 * @typedef {import('../../../types').Transform} Transform
 */

/**
 * transform 注册表:name -> Transform。
 * 支持自定义命名空间 `ns:name`(如 `custom:my-pass`)。
 */
export class Registry {
  constructor() {
    /** @type {Map<string, Transform>} */
    this._map = new Map();
  }

  /**
   * @param {Transform} transform
   * @returns {this}
   */
  register(transform) {
    validateTransform(transform);
    if (this._map.has(transform.name)) {
      throw new Error(`transform 名字冲突: ${transform.name}`);
    }
    this._map.set(transform.name, transform);
    return this;
  }

  /** @param {Transform[]} transforms */
  registerAll(transforms) {
    for (const t of transforms) this.register(t);
    return this;
  }

  /**
   * @param {string} name
   * @returns {Transform}
   */
  get(name) {
    const t = this._map.get(name);
    if (!t) {
      throw new Error(`未注册的 transform: ${name}(已注册:${[...this._map.keys()].join(', ') || '空'})`);
    }
    return t;
  }

  /** @param {string} name */
  has(name) {
    return this._map.has(name);
  }

  /** @returns {Transform[]} */
  list() {
    return [...this._map.values()];
  }
}

/**
 * 校验 transform 形状,早失败好过运行时怪异行为。
 * @param {Transform} t
 */
export function validateTransform(t) {
  if (!t || typeof t !== 'object') throw new Error('transform 必须是对象');
  if (typeof t.name !== 'string' || !t.name) throw new Error('transform.name 必须是非空字符串');
  if (typeof t.run !== 'function') throw new Error(`transform ${t.name}: run 必须是函数`);
  if (t.detect != null && typeof t.detect !== 'function') {
    throw new Error(`transform ${t.name}: detect 若存在必须是函数`);
  }
}
