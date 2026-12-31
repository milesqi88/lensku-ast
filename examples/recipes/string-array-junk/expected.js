function formatChecksum(items) {
  var out = [];
  if (!items || items.length === 0) {
    return "EMPTY";
  }
  var sum = 0;
  var i = 0;
  for (; i < items.length; i++) {
    var val = items[i];
    if (val < 0) {
      sum = sum + val * -1;
    } else {
      sum = sum + val;
    }
  }
  out["push"]("SUM:" + sum);
  if (sum % 2 === 0) {
    out["push"]("EVEN");
  } else {
    out["push"]("ODD");
  }
  return out["join"]("-");
}
