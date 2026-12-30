// Synthetic Sample 01: String-array cluster (with rotation IIFE & aliases),
// object-dictionary junk helpers, statement-level folding, and literal idioms.

function _0xarr() {
  var _0xdata = [
    "s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9",
    "s10", "s11", "s12", "s13", "s14", "s15",
    "20", "3", "EMPTY", "SUM:", "EVEN", "ODD", "join", "push"
  ];
  _0xarr = function () {
    return _0xdata;
  };
  return _0xarr();
}

function _0xdec(i) {
  var a = _0xarr();
  _0xdec = function (k) {
    return a[k - 0x10];
  };
  return _0xdec(i);
}

(function (fn, target) {
  var arr = fn();
  var d = _0xdec;
  while (true) {
    var v = parseInt(d(0x10)) * parseInt(d(0x11));
    if (v === target) break;
    arr["push"](arr["shift"]());
  }
})(_0xarr, 60);

var _0xa1 = _0xdec;
var _0xa2 = _0xdec;

function formatChecksum(items) {
  var _0xd = {
    add: function (x, y) { return x + y; },
    mul: function (x, y) { return x * y; },
    mod2: function (x) { return x % 2; },
    eq: function (x, y) { return x === y; },
    sep: "-"
  };
  var out = [];
  if (!items || _0xd["eq"](items.length, +[])) return _0xa1(0x12);
  var sum = +[], i = +[];
  for (; i < items.length; i++) {
    var val = items[i];
    val < +[] ? (sum = _0xd["add"](sum, _0xd["mul"](val, -1))) : (sum = _0xd["add"](sum, val));
  }
  out[_0xa2(0x17)](_0xdec(0x13) + sum),
  _0xd["eq"](_0xd["mod2"](sum), +[]) ? out[_0xa2(0x17)](_0xa1(0x14)) : out[_0xa2(0x17)](_0xa2(0x15));
  return out[_0xdec(0x16)](_0xd["sep"]);
}
