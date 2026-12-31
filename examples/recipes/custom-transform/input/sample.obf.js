// Example input for demonstrating a custom namespaced transform (`custom:member-dot-notation`)
// alongside built-in normalization passes.

function formatGreeting(name) {
  var parts = [];
  var prefix = "\x48\x65\x6c\x6c\x6f";
  parts["push"](prefix), parts["push"](name ? name : "Lensku");
  return parts["join"](", ");
}
