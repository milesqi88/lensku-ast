// Synthetic Sample 04: String-state simple-switch flattening combined with
// a charcode XOR decode loop, fragmented += string assembly, dead store, and labeled block.

function buildTag(code, flag) {
  var s = "INIT", prefix = "", src, idx, tmp, tag, junk, suffix;
  for (; s !== "END";) {
    switch (s) {
      case "INIT":
        // Encoded "LENSKU" XOR 0x22 -> "nglqiw"
        src = "nglqiw";
        prefix = "";
        idx = 0;
        while (idx < src.length) {
          tmp = 34 ^ src.charCodeAt(idx);
          prefix += String.fromCharCode(tmp);
          idx++;
        }
        junk = "discarded-literal";
        junk = "live-" + code;
        s = "ASSEMBLE";
        break;
      case "ASSEMBLE":
        tag = "v1";
        suffix = flag ? "active" : "idle";
        tag += "-";
        suffix = suffix.toUpperCase();
        tag += "ok";
        s = "FINAL";
        break;
      case "FINAL":
        var rev = "tsa".split("").reverse().join("");
        s = "END";
        break;
    }
  }
  return prefix + ":" + rev + ":" + tag + ":" + junk + ":" + suffix;
}
