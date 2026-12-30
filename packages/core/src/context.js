/**
 * @typedef {import('../../../types').Context} Context
 */

/**
 * Create a shared pipeline Context passed across transforms.
 *
 * @param {object} [opts]
 * @param {Record<string, unknown>} [opts.config]  Recipe-level configuration (e.g. base dir)
 * @param {(msg: string) => void} [opts.logger]    Logger callback, defaults to console.error
 * @returns {Context}
 */
export function createContext(opts = {}) {
  const logger = opts.logger ?? ((msg) => console.error(msg));
  return {
    decoderNames: [],
    stringArray: [],
    junkDicts: {},
    config: opts.config ?? {},
    scratch: {},
    log: (msg) => logger(msg),
  };
}
