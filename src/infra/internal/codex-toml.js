// The MCP servers in Codex's config.toml: one reader and one writer. A TOML parser does the reading.
// Writing edits the text instead, because the user's comments, order and other settings must stay.
import { CODEX_MCP_BLOCK_END, CODEX_MCP_BLOCK_START } from "./core.js";

const SERVERS_KEY = "mcp_servers";

// Loaded only when there is a TOML file to read, so other commands do not pay for it.
const loadToml = () => import("smol-toml");

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

async function parseConfig(text, filePath) {
  const { parse, TomlError } = await loadToml();
  try {
    return parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    if (!(error instanceof TomlError)) {
      throw error;
    }
    // The parser's message goes on to quote the file, which may hold secrets.
    const [reason] = error.message.replace("Invalid TOML document: ", "").split("\n");
    throw new Error(
      `${filePath} is not valid TOML (line ${error.line}: ${reason}). Correct that line, then run the command again.`
    );
  }
}

/** The MCP server tables of a config, by server name, as plain objects. */
export async function readCodexServers(text, filePath) {
  if (text.trim().length === 0) {
    return {};
  }
  const servers = (await parseConfig(text, filePath))[SERVERS_KEY];
  return isRecord(servers) ? servers : {};
}

/** What Codex remembers about each hook, by the hook's place: whether it is on, and the hash that was trusted. */
export async function readCodexHookStates(text, filePath) {
  const states = text.trim().length === 0 ? null : (await parseConfig(text, filePath)).hooks?.state;
  return isRecord(states) ? states : {};
}

/** Throws unless the text is a config Codex can load. Called on every edited text before it is written. */
export async function assertCodexConfig(text, filePath) {
  try {
    await readCodexServers(text, filePath);
  } catch {
    // The text before the edit was valid, so the one thing that can break it is a second definition of a table.
    throw new Error(
      `Cannot add MCP servers to ${filePath} without damaging it. ` +
        `Write each server there as its own [${SERVERS_KEY}.<name>] table, then run the command again.`
    );
  }
}

/* Writing */

const tomlString = (value) => JSON.stringify(String(value ?? ""));

function tomlValue(value) {
  if (Array.isArray(value)) {
    return `[${value.map(tomlString).join(", ")}]`;
  }
  if (isRecord(value)) {
    const names = Object.keys(value).sort((left, right) => left.localeCompare(right));
    return `{ ${names.map((name) => `${tomlString(name)} = ${tomlString(value[name])}`).join(", ")} }`;
  }
  return tomlString(value);
}

/** One table per server. `ownSettings` holds lines and sub-tables of the user's that go with a server. */
export function renderCodexServers(servers) {
  return servers
    .map(({ name, entry, ownSettings = "" }) =>
      [
        `[${SERVERS_KEY}.${tomlString(name)}]`,
        ...Object.entries(entry).map(([field, value]) => `${field} = ${tomlValue(value)}`),
        ...(ownSettings ? [ownSettings] : [])
      ].join("\n")
    )
    .join("\n\n");
}

export function renderCodexManagedBlock(servers) {
  return [CODEX_MCP_BLOCK_START, renderCodexServers(servers), CODEX_MCP_BLOCK_END].filter(Boolean).join("\n");
}

/** Joins pieces of a config with one empty line between them. */
export function joinCodexConfig(pieces) {
  const texts = pieces.map((piece) => piece.trimEnd()).filter((piece) => piece.length > 0);
  return texts.length > 0 ? `${texts.join("\n\n")}\n` : "";
}

/* Cutting the text into the parts that belong to someone */

// Strings and comments come first: a bracket or line break inside one means nothing.
const TOKEN =
  /"""(?:\\[\s\S]|[^\\])*?"""(?!")|'''[\s\S]*?'''(?!')|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|[[{]|[\]}]|\n|[^"'#[\]{}\n]+/g;

/** Every statement with its line end: a table header, a pair (which may span lines), a comment or an empty line. */
function splitStatements(text) {
  const statements = [];
  let start = 0;
  let depth = 0;
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    if (token === "[" || token === "{") {
      depth += 1;
    } else if (token === "]" || token === "}") {
      depth -= 1;
    } else if (token === "\n" && depth === 0) {
      statements.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  return start < text.length ? [...statements, text.slice(start)] : statements;
}

const isComment = (statement) => statement.trimStart().startsWith("#");
const isPair = (statement) => statement.trim().length > 0 && !isComment(statement);

// A header or a dotted key on its own parses to objects with one key each, which are its path.
function readPath(node) {
  const path = [];
  while (isRecord(node) && Object.keys(node).length > 0) {
    const [key] = Object.keys(node);
    path.push(key);
    node = node[key];
  }
  return path;
}

/**
 * The text cut at its table headers. `path` is the table's key path, empty for the lines before the first
 * header. A comment that touches a header belongs to that header's table.
 */
function splitSections(text, parse) {
  const sections = [{ path: [], statements: [] }];
  for (const statement of splitStatements(text)) {
    const { statements } = sections.at(-1);
    if (!statement.trimStart().startsWith("[")) {
      statements.push(statement);
      continue;
    }
    let firstComment = statements.length;
    while (firstComment > 0 && isComment(statements[firstComment - 1])) {
      firstComment -= 1;
    }
    sections.push({ path: readPath(parse(statement.trim())), statements: [...statements.splice(firstComment), statement] });
  }
  return sections;
}

// A server can also be written as a pair, such as `docs = { command = "x" }` below [mcp_servers].
function listServersInPair(section, statement, parse) {
  if (!isPair(statement) || statement.trimStart().startsWith("[") || section.path.length > 1) {
    return [];
  }
  const pair = parse(statement.trim());
  if (section.path.length === 1) {
    return section.path[0] === SERVERS_KEY ? Object.keys(pair) : [];
  }
  return isRecord(pair[SERVERS_KEY]) ? Object.keys(pair[SERVERS_KEY]) : [];
}

/**
 * Takes the tables of the named servers out of the text, because TOML rejects a table defined twice.
 * Returns them by server name so they can be put back.
 */
export async function takeCodexServers(text, filePath, names) {
  if (text.trim().length === 0) {
    return { rest: text, taken: {} };
  }
  const { parse, stringify } = await loadToml();
  const servers = await readCodexServers(text, filePath);
  const wanted = new Set(names);
  const rest = [];
  const taken = {};
  const writtenAsPair = new Set();
  for (const section of splitSections(text, parse)) {
    const [root, name] = section.path;
    if (root === SERVERS_KEY && name !== undefined) {
      if (wanted.has(name)) {
        (taken[name] ??= []).push(section.statements.join(""));
      } else {
        rest.push(...section.statements);
      }
      continue;
    }
    for (const statement of section.statements) {
      const found = listServersInPair(section, statement, parse);
      if (!found.some((item) => wanted.has(item))) {
        rest.push(statement);
      } else if (found.length === 1) {
        writtenAsPair.add(found[0]);
      } else {
        throw new Error(
          `${filePath} defines its MCP servers in one line. ` +
            `Write each as its own [${SERVERS_KEY}.<name>] table, then run the command again.`
        );
      }
    }
  }
  return {
    rest: rest.join(""),
    taken: Object.fromEntries([
      ...Object.entries(taken).map(([name, tables]) => [name, tables.join("").trimEnd()]),
      // A pair has no meaning away from its table, so it comes back as a table of its own.
      ...[...writtenAsPair].map((name) => [name, stringify({ [SERVERS_KEY]: { [name]: servers[name] } }).trimEnd()])
    ])
  };
}

const MANAGED_BLOCK = new RegExp(`(?:\\r?\\n)?${CODEX_MCP_BLOCK_START}([\\s\\S]*?)${CODEX_MCP_BLOCK_END}(?:\\r?\\n)?`, "g");

/**
 * Separates what an earlier sync wrote from the user's text. Codex adds tables of its own wherever it
 * likes, also inside the managed block; those stay with the user's text. Without managedNames every
 * server in the block counts as written by a sync.
 */
export async function splitManagedBlock(text, filePath, managedNames = null) {
  const blocks = Array.from(text.matchAll(MANAGED_BLOCK), ([, content]) => content);
  if (blocks.length === 0) {
    return { own: text, managed: {}, found: false };
  }
  const names = managedNames ?? Object.keys(await readCodexServers(blocks.join("\n"), filePath));
  const { rest, taken } = await takeCodexServers(blocks.join("\n"), filePath, names);
  // split() returns the text around each block with the block's content in between.
  const [first, ...others] = text.split(MANAGED_BLOCK).filter((_, index) => index % 2 === 0);
  return { own: joinCodexConfig([first, ...[...others, rest].map((piece) => piece.trimStart())]), managed: taken, found: true };
}

/** The lines and sub-tables of one server's text that isOwn accepts by field name, such as timeouts and approvals. */
export async function pickCodexSettings(text, isOwn) {
  const { parse } = await loadToml();
  const lines = [];
  const tables = [];
  for (const section of splitSections(text, parse)) {
    const [, , field] = section.path;
    if (field === undefined) {
      const pairs = section.statements.filter((statement) => isPair(statement) && !statement.trimStart().startsWith("["));
      lines.push(...pairs.filter((pair) => isOwn(Object.keys(parse(pair.trim()))[0])).map((pair) => pair.trimEnd()));
    } else if (isOwn(field)) {
      tables.push(section.statements.join("").trimEnd());
    }
  }
  return [...lines, ...tables.map((table) => `\n${table}`)].join("\n");
}
