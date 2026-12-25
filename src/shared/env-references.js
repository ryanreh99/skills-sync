// How a profile names an environment variable instead of holding its value: ${NAME}, or ${NAME:-default}.
// ${env:NAME}, which is how Cursor writes it, is read as the same reference.
const REFERENCE = /\$\{(?:env:)?([A-Za-z_]\w*)(?::-([^}]*))?\}/g;

/** Calls replace({ text, name, fallback }) for each reference. fallback is undefined when it has no default. */
export function replaceReferences(value, replace) {
  return String(value).replace(REFERENCE, (text, name, fallback) => replace({ text, name, fallback }));
}

export function listReferences(value) {
  return Array.from(String(value).matchAll(REFERENCE), ([text, name, fallback]) => ({ text, name, fallback }));
}

/** The one reference a value consists of, or null when it holds anything else. */
export function parseWholeReference(value) {
  const [reference] = listReferences(value);
  return reference?.text === value ? reference : null;
}

export function formatReference({ name, fallback }) {
  return fallback === undefined ? `\${${name}}` : `\${${name}:-${fallback}}`;
}
