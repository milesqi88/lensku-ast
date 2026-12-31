function formatGreeting(name) {
  var parts = [];
  var prefix = "Hello";
  parts.push(prefix);
  parts.push(name ? name : "Lensku");
  return parts.join(", ");
}
