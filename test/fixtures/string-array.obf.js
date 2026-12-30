// Synthetic string-array cluster fixture: getter array function + decoder + rotation IIFE + alias call.
// Rotation check matches on first iteration (0 shifts) for deterministic unit testing.
function _0xarr() {
  var _0xdata = ["log", "Hello", "World", "1", "1", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "s12", "s13", "s14", "s15", "s16", "s17", "s18", "s19", "s20", "s21", "s22", "s23"];
  _0xarr = function () {
    return _0xdata;
  };
  return _0xarr();
}
function _0xdec(_0xi, _0xk) {
  var _0xa = _0xarr();
  _0xdec = function (_0xi2, _0xk2) {
    _0xi2 = _0xi2 - 0x0;
    var _0xr = _0xa[_0xi2];
    return _0xr;
  };
  return _0xdec(_0xi, _0xk);
}
(function (_0xf, _0xn) {
  var _0xg = _0xdec;
  while (true) {
    try {
      var _0xsum = parseInt(_0xg(0x3)) / 0x1 + parseInt(_0xg(0x4)) / 0x1;
      if (_0xsum === _0xn) break;else _0xf()["push"](_0xf()["shift"]());
    } catch (_0xe) {
      _0xf()["push"](_0xf()["shift"]());
    }
  }
})(_0xarr, 0x2);
console[_0xdec(0x0)](_0xdec(0x1) + " " + _0xdec(0x2));
var _0xalias = _0xdec;
_0xalias(0x1);
