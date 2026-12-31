// 核心引擎 barrel:导出引擎类型 + 一个装好内置 transform 的默认注册表。
export { Pipeline } from './src/pipeline.js';
export { Registry, validateTransform } from './src/registry.js';
export { createContext } from './src/context.js';
export { parseCode, generateCode, normalizeCode } from './src/utils/ast.js';
export { probes, runProbes } from './probes/index.js';
export { planRecipe, profileCode, detectControlFlowStrategies } from './src/planner.js';
export { verifyEquivalence, canonicalizeValue } from './src/verify.js';
export { unifiedDiff } from './src/diff.js';
export {
  CATEGORY_LABELS,
  TRANSFORM_CATALOG,
  TRANSFORM_META_MAP,
  DISPATCHER_STRATEGIES,
} from './src/metadata.js';
// Read-only abstract interpreter: computes known values along a state graph without mutating AST.
export { interpret, describe as describeValue, K, UNK, NESTR } from './src/utils/interpret.js';

import { Registry } from './src/registry.js';
import normalizeStringLiteral from './transforms/normalize-string-literal.js';
import resolveDecoderAliases from './transforms/resolve-decoder-aliases.js';
import decodeStringArray from './transforms/decode-string-array.js';
import dropDecoderCluster from './transforms/drop-decoder-cluster.js';
import normalizeLogical from './transforms/normalize-logical.js';
import restoreTernary from './transforms/restore-ternary.js';
import restoreSequence from './transforms/restore-sequence.js';
import normalizeBlock from './transforms/normalize-block.js';
import restoreReturn from './transforms/restore-return.js';
import constantFold from './transforms/constant-fold.js';
import collectJunkDict from './transforms/collect-junk-dict.js';
import inlineJunkDict from './transforms/inline-junk-dict.js';
import recoverControlFlow from './transforms/recover-control-flow.js';
import simplifyControlFlow from './transforms/simplify-control-flow.js';
import decodeCharcodeLoop from './transforms/decode-charcode-loop.js';
import foldStringConcat from './transforms/fold-string-concat.js';
import dropDeadStore from './transforms/drop-dead-store.js';
import recoverIfElse from './transforms/recover-if-else.js';

/** Built-in generic transforms (target-agnostic). */
export const builtinTransforms = [
  // 字符串数组解码组
  normalizeStringLiteral,
  resolveDecoderAliases,
  decodeStringArray,
  dropDecoderCluster,
  // 归一化组
  normalizeLogical,
  restoreTernary,
  restoreSequence,
  normalizeBlock,
  restoreReturn,
  constantFold,
  // 花指令组
  collectJunkDict,
  inlineJunkDict,
  // 控制流组
  recoverControlFlow,
  simplifyControlFlow,
  // 字符串解码组(charcode)
  decodeCharcodeLoop,
  foldStringConcat,
  dropDeadStore,
  recoverIfElse,
];

/**
 * 建一个装好全部内置 transform 的注册表。
 * @returns {Registry}
 */
export function createRegistry() {
  return new Registry().registerAll(builtinTransforms);
}
