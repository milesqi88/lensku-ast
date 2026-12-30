// Synthetic Sample 03: Bytecode opcode-array dispatcher with parameter-passed 2D table,
// binary-search if-tree, relative & absolute jumps, ternary conditional jump,
// out-of-range termination, and trampoline multi-entry wrappers.

var BYTECODE_TABLE = [
  [0, 1, 2, 3, 4, 1, 3, 5, 4]
];

function createAccumulator(tbl) {
  function runVM(p0, limit, trace) {
    var pc = p0, arr = tbl[0], op, acc = 0, i = 0;
    while (1) {
      op = arr[pc++];
      if (op < 3) {
        if (op < 1) {
          i = 0;
          acc = 1;
        } else if (op < 2) {
          acc += i + 1;
          trace.push("acc=" + acc);
          i++;
        } else {
          i < limit ? (pc += -2) : 0;
        }
      } else {
        if (op < 4) {
          trace.push("mark:" + acc);
        } else if (op < 5) {
          return { acc: acc, trace: trace };
        } else {
          acc *= 2;
          trace.push("dbl=" + acc);
        }
      }
    }
    return { acc: acc, trace: trace };
  }

  function modeLoop() {
    var z = [0];
    Array.prototype.push.apply(z, arguments);
    return runVM.apply(this, z);
  }

  function modeDouble() {
    var z = [5];
    Array.prototype.push.apply(z, arguments);
    return runVM.apply(this, z);
  }

  return function runAccumulator(kind, limit) {
    var trace = [];
    return kind === "loop" ? modeLoop(limit, trace) : modeDouble(limit, trace);
  };
}

var runAccumulator = createAccumulator(BYTECODE_TABLE);
