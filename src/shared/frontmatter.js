// Reads the `---` header of a SKILL.md or command file: `key: value` lines, quoted values, and YAML's folded
// (`>`) and literal (`|`) blocks. It is not a full YAML parser: a list stays text, and the keys of a nested
// map come back beside the top-level ones, which win when both have the same name.

const ENTRY_PATTERN = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/;
const BLOCK_PATTERN = /^([|>])(?:[-+]?([1-9])?[-+]?)(?:\s+#.*)?$/;
const ESCAPES = { 0: "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b" };

const isBlank = (line) => line.trim().length === 0;
const indentOf = (line) => line.length - line.trimStart().length;

/** Resolves the backslash escapes that YAML and TOML allow between double quotes. */
export function unescapeDoubleQuoted(text) {
  return text.replace(
    /\\(?:([ \t]*\r?\n\s*)|x([0-9a-f]{2})|u([0-9a-f]{4})|U([0-9a-f]{8})|([\s\S]))/gi,
    (_, lineBreak, short, four, eight, letter) => {
      if (lineBreak !== undefined) {
        return ""; // A backslash at the end of a line joins it to the next one.
      }
      return letter === undefined ? String.fromCodePoint(Number.parseInt(short ?? four ?? eight, 16)) : (ESCAPES[letter] ?? letter);
    }
  );
}

function unquote(text) {
  const double = text.match(/^"((?:[^"\\]|\\[\s\S])*)"(?:\s+#.*)?$/);
  if (double) {
    return unescapeDoubleQuoted(double[1]);
  }
  const single = text.match(/^'((?:[^']|'')*)'(?:\s+#.*)?$/);
  if (single) {
    return single[1].replaceAll("''", "'");
  }
  // Quotes that do not match up are not YAML, but the text between them is still what was meant.
  return /^(["'])[\s\S]*\1$/.test(text) && text.length > 1 ? text.slice(1, -1) : text;
}

/** Joins lines the way YAML does: one line break becomes a space, and indented lines keep their own. */
function fold(lines) {
  let text = lines[0] ?? "";
  let isIndented = /^\s/.test(text);
  let blankLines = 0;
  for (const line of lines.slice(1)) {
    if (line.length === 0) {
      blankLines += 1;
      continue;
    }
    const keepsBreak = isIndented || /^\s/.test(line);
    text += blankLines === 0 && !keepsBreak ? " " : "\n".repeat(blankLines + (keepsBreak ? 1 : 0));
    text += line;
    isIndented = /^\s/.test(line);
    blankLines = 0;
  }
  return text;
}

function readBlock(style, indentation, lines) {
  const depth = indentation ?? indentOf(lines.find((line) => !isBlank(line)) ?? "");
  const content = lines.map((line) => (isBlank(line) ? "" : line.slice(Math.min(depth, indentOf(line)))));
  return style === "|" ? content.join("\n") : fold(content);
}

/** The lines below `start` that belong to a key with this indent. */
function readIndentedLines(lines, start, indent) {
  const length = lines.slice(start).findIndex((line) => !isBlank(line) && indentOf(line) <= indent);
  return length === -1 ? lines.slice(start) : lines.slice(start, start + length);
}

function readEntries(lines) {
  const entries = {};
  const topLevel = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    const [, rawKey, value] = lines[index].match(ENTRY_PATTERN) ?? [];
    if (rawKey === undefined) {
      continue;
    }
    const indent = indentOf(lines[index]);
    const below = readIndentedLines(lines, index + 1, indent);
    const block = value.match(BLOCK_PATTERN);
    const isParent = value.length === 0 && /^\s*(?:-(?:\s|$)|[A-Za-z0-9_-]+\s*:)/.test(below.find((line) => !isBlank(line)) ?? "");
    const text = block
      ? readBlock(block[1], block[2] ? indent + Number(block[2]) : null, below)
      : unquote(fold([value, ...below.map((line) => line.trim())]).trim());
    if (isParent || (text.length === 0 && value.length === 0)) {
      continue;
    }
    const key = rawKey.toLowerCase();
    if (indent === 0 || !topLevel.has(key)) {
      entries[key] = text.trim();
    }
    if (indent === 0) {
      topLevel.add(key);
    }
    index += below.length;
  }
  return entries;
}

/** Splits a Markdown file into its header values and the lines below the header. */
export function parseSimpleFrontmatter(markdown) {
  const lines = markdown.split(/\r?\n/);
  const end = lines[0].trim() === "---" ? lines.findIndex((line, index) => index > 0 && /^---\s*$/.test(line)) : -1;
  return end === -1
    ? { frontmatter: {}, bodyLines: lines }
    : { frontmatter: readEntries(lines.slice(1, end)), bodyLines: lines.slice(end + 1) };
}
