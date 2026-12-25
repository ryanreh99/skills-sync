// Reads an agent's own command file back into the profile's command format. A file is accepted only when
// writing the result out again gives the same command at the same path, so an import never drops a setting
// without naming it.

import { parseSimpleFrontmatter, unescapeDoubleQuoted } from "../../shared/frontmatter.js";
import { buildCommandProjection } from "./commands.js";
import { stableJsonStringify } from "./core.js";
import { normalizeCommandsDocument } from "./profile-entities.js";

const HEADER_FIELDS = new Set(["description", "argument-hint"]);
const ARGUMENT_PATTERN = /^(?:<([^<>[\]]+)>|\[([^<>[\]]+)\])(?:\s+|$)/;
const TOML_STRINGS = [
  { pattern: /^"""\r?\n?((?:[^\\]|\\[\s\S])*?)"""/, read: unescapeDoubleQuoted },
  { pattern: /^'''\r?\n?([\s\S]*?)'''/, read: (text) => text },
  { pattern: /^"((?:[^"\\\r\n]|\\.)*)"/, read: unescapeDoubleQuoted },
  { pattern: /^'([^'\r\n]*)'/, read: (text) => text }
];

// What only one agent acts on inside a command's text.
const AGENT_SYNTAX = {
  claude: [["$ARGUMENTS", /\$(?:ARGUMENTS|\d)/], ["!`command`", /!`[^`\n]+`/]],
  gemini: [["{{args}}", /\{\{\s*args\s*\}\}/i], ["!{command}", /!\{/], ["@{file}", /@\{/]]
};

/** Says why a command file cannot be imported. The message continues "command 'x': ". */
class UnreadableCommandError extends Error {}

/** Reads `<file> [mode]` into the arguments that are written out as exactly that. */
function readArgumentHint(hint) {
  const args = [];
  for (let rest = hint.trim(); rest.length > 0; ) {
    const [token, required, optional] = rest.match(ARGUMENT_PATTERN) ?? [];
    if (!token) {
      throw new UnreadableCommandError(`its argument-hint is not a list of <name> and [name] entries: ${hint}`);
    }
    args.push({ name: (required ?? optional).trim(), ...(required ? { required: true } : {}) });
    rest = rest.slice(token.length);
  }
  return args;
}

function readMarkdownCommand(text, support) {
  const { frontmatter, bodyLines } = parseSimpleFrontmatter(text);
  const lines = text.split(/\r?\n/);
  if (bodyLines.length === lines.length) {
    return { body: text };
  }
  if (!support.description) {
    throw new UnreadableCommandError("it has a header, which would be lost when the command is written back");
  }
  const header = lines.slice(1, lines.length - bodyLines.length - 1);
  const fields = header.flatMap((line) => line.match(/^([^\s#:-][^:]*):/)?.[1].trim() ?? []);
  const unknown = fields.filter((field) => !HEADER_FIELDS.has(field.toLowerCase()));
  if (unknown.length > 0) {
    throw new UnreadableCommandError(`it uses ${unknown.join(", ")}, which a command in the profile cannot hold`);
  }
  const body = bodyLines.join("\n");
  const args = readArgumentHint(frontmatter["argument-hint"] ?? "");
  if (args.length > 0 && !/\$(?:ARGUMENTS|\d)/.test(body)) {
    throw new UnreadableCommandError("it has an argument-hint, but no $ARGUMENTS in its text. Add that where the arguments go");
  }
  return { description: frontmatter.description, body, args };
}

function readTomlString(text) {
  for (const { pattern, read } of TOML_STRINGS) {
    const match = text.match(pattern);
    if (match) {
      return { value: read(match[1]), length: match[0].length };
    }
  }
  return null;
}

function readTomlCommand(text) {
  const fields = {};
  for (let rest = text.trimStart(); rest.length > 0; rest = rest.trimStart()) {
    const comment = rest.match(/^#.*/);
    if (comment) {
      rest = rest.slice(comment[0].length);
      continue;
    }
    const [key, name] = rest.match(/^(description|prompt)[ \t]*=[ \t]*/) ?? [];
    const string = key ? readTomlString(rest.slice(key.length)) : null;
    const lineEnd = string ? rest.slice(key.length + string.length).match(/^[ \t]*(?:#.*)?(?:\r?\n|$)/) : null;
    if (!lineEnd) {
      throw new UnreadableCommandError(`it holds more than a description and a prompt: ${rest.split(/\r?\n/)[0].slice(0, 60)}`);
    }
    fields[name] = string.value;
    rest = rest.slice(key.length + string.length + lineEnd[0].length);
  }
  return { description: fields.description, body: fields.prompt ?? "" };
}

const READERS = { "markdown-files": readMarkdownCommand, "toml-files": readTomlCommand };

/** The profile's name for a command file: folders separate with ":", as agents show them. */
export function commandNameFromPath(relativePath) {
  return relativePath.replace(/\.(?:md|toml)$/i, "").split("/").join(":");
}

/** Returns `{ command }`, or `{ reason }` when the file cannot be kept without loss. */
export function readCommandFile({ content, relativePath, agent }) {
  const name = commandNameFromPath(relativePath);
  const read = (text) => {
    const fields = READERS[agent.commandKind](text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n"), agent.support.commands);
    return normalizeCommandsDocument({ commands: [{ id: name, name, ...fields }] });
  };
  try {
    const document = read(content);
    if (document.commands.length === 0) {
      return { reason: "it has no text" };
    }
    const [written] = buildCommandProjection(document, agent).commands;
    if (written.relativePath !== relativePath) {
      return { reason: `the profile would write it as ${written.relativePath}. Rename the file to that first` };
    }
    if (stableJsonStringify(read(written.content)) !== stableJsonStringify(document)) {
      return { reason: "it would not come back the same" };
    }
    return { command: document.commands[0] };
  } catch (error) {
    if (error instanceof UnreadableCommandError) {
      return { reason: error.message };
    }
    throw error;
  }
}

/** Names the parts of a command's text that only this agent acts on. */
export function findAgentSyntax(body, agentId) {
  return (AGENT_SYNTAX[agentId] ?? []).filter(([, pattern]) => pattern.test(body)).map(([name]) => name);
}
