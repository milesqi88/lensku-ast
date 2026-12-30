// Synthetic Sample 02: Bit-sliced packed-switch flattening with .apply(this, arguments) wrappers,
// ternary dispatch chain, multi-entry irreducible cycle, unreachable dead state,
// fragmented property key assembly, and short variable reuse.

function runLedger(entry, n, trace) {
  for (var p = arguments[0], acc, k1, k2, prop, dead; void 0 !== p;) {
    var u = 31 & p, j = 31 & p >> 5, x = 31 & p >> 10;
    switch (u) {
      case 0:
        var w0 = function () {
          switch (j) {
            case 0:
              var r0 = function () {
                0 === x
                  ? (acc = n, k1 = "pu", k2 = "sh", prop = k1 + k2, trace[prop]("init:" + acc), p = 32)
                  : 1 === x
                    ? (k1 = "pu", k2 = "sh", prop = k1 + k2, trace[prop]("end:" + acc), p = void 0)
                    : void 0;
              }.apply(this, arguments);
              if (r0) return r0;
              break;
            case 1:
              var r1 = function () {
                0 === x
                  ? (acc = acc > 0 ? acc - 1 : 0, k1 = "pu", k2 = "sh", prop = k1 + k2, trace[prop]("step:" + acc), p = acc > 0 ? 32 : 1024)
                  : 1 === x
                    ? (dead = "never-executed", trace.push(dead), p = void 0)
                    : void 0;
              }.apply(this, arguments);
              if (r1) return r1;
              break;
          }
        }.apply(this, arguments);
        if (w0) return w0[0];
        break;
      case 1:
        var w1 = function () {
          switch (j) {
            case 0:
              var r2 = function () {
                0 === x
                  ? (acc = n, k1 = "pu", k2 = "sh", prop = k1 + k2, trace[prop]("altA:" + acc), p = 33)
                  : 1 === x
                    ? (k1 = "pu", k2 = "sh", prop = k1 + k2, trace[prop]("altC:" + acc), acc -= 2, p = acc > 0 ? 33 : 1024)
                    : void 0;
              }.apply(this, arguments);
              if (r2) return r2;
              break;
            case 1:
              var r3 = function () {
                0 === x
                  ? (k1 = "pu", k2 = "sh", prop = k1 + k2, trace[prop]("altB:" + acc), acc -= 1, p = acc > 0 ? 1025 : 1024)
                  : void 0;
              }.apply(this, arguments);
              if (r3) return r3;
              break;
          }
        }.apply(this, arguments);
        if (w1) return w1[0];
        break;
    }
  }
  return acc;
}

function evaluateLedger(mode, n) {
  var trace = [];
  var finalAcc = mode === 0 ? runLedger(0, n, trace) : runLedger(1, n, trace);
  return { finalAcc: finalAcc, trace: trace };
}
