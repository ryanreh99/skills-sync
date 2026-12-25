// How each agent writes an MCP server in its own config, and how its entries read back as a profile
// server. Both directions sit side by side, so what a sync writes and what drift expects cannot disagree.
import os from "node:os";
import { formatReference, listReferences, parseWholeReference, replaceReferences } from "../../shared/env-references.js";
import { sha256Text } from "./core.js";

const hasText = (value) => typeof value === "string" && value.trim().length > 0;
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const mapValues = (record, map) => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value, key)]));

function resolveHome(value) {
  const text = String(value ?? "");
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  if (text === "~" || text.startsWith("~/") || text.startsWith("~\\")) {
    return `${home}${text.slice(1)}`;
  }
  return text
    .replace(/\$\{HOME\}/g, () => home)
    .replace(/\$HOME\b/g, () => home)
    .replace(/%USERPROFILE%/gi, () => home);
}

/** A profile server with only the fields agents read, and the home folder filled in. */
export function resolveProfileServer(server) {
  if (hasText(server?.url)) {
    return {
      url: resolveHome(server.url.trim()),
      ...(hasText(server.transport) ? { transport: server.transport.trim().toLowerCase() } : {}),
      ...(Object.keys(server.headers ?? {}).length > 0 ? { headers: mapValues(server.headers, resolveHome) } : {})
    };
  }
  return {
    command: String(server?.command ?? ""),
    args: (Array.isArray(server?.args) ? server.args : []).map(resolveHome),
    ...(Object.keys(server?.env ?? {}).length > 0 ? { env: mapValues(server.env, resolveHome) } : {})
  };
}

/**
 * Names the server's own environment sets to plain text. A reference to one of them in the arguments is
 * meant for the program that starts, which finds it there, so every agent gets it as written.
 */
function listOwnVariables(server) {
  return new Set(
    Object.entries(server.env ?? {})
      .filter(([, value]) => listReferences(value).length === 0)
      .map(([name]) => name)
  );
}

/**
 * How an entry reaches its server. Agents spell streamable HTTP in several ways and may leave a field out;
 * null means the entry has an address and does not say how it is reached.
 */
function readTransport({ transport, url }) {
  const text = String(transport ?? "")
    .trim()
    .toLowerCase();
  if (/^(?:streamable[-_]?)?http$/.test(text)) {
    return "http";
  }
  return text === "local" || (text === "" && !url) ? "stdio" : text || null;
}

/* JSON agents. Their entries differ in a type field and in how a variable is written. */

// For agents that read ${NAME} and ${NAME:-default} themselves.
const keepReference = (reference) => formatReference(reference);
const cursorReference = (reference) => (reference.fallback === undefined ? `\${env:${reference.name}}` : null);
const remoteType = (server) => (server.transport === "sse" ? "sse" : "http");

/**
 * writeReference returns null when the agent cannot express a reference. readsDollarName: `$NAME` works
 * too. ownPlaceholders look like variables but are filled in by that agent alone. preferences are fields
 * about using a server, not about starting or reaching it, so a copy works without them.
 */
const JSON_FORMATS = {
  "json-mcpServers": {
    label: "Cursor",
    writeReference: cursorReference,
    ownPlaceholders: ["workspaceFolder", "workspaceFolderBasename", "userHome", "pathSeparator"],
    preferences: ["disabled", "timeout"],
    toEntry: (server, fields) => (server.url ? fields : { transport: "stdio", ...fields })
  },
  "claude-json-type": {
    label: "Claude Code",
    writeReference: keepReference,
    ownPlaceholders: ["CLAUDE_PROJECT_DIR", "CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA"],
    preferences: ["timeout", "alwaysLoad"],
    toEntry: (server, fields) => ({ type: server.url ? remoteType(server) : "stdio", ...fields })
  },
  "copilot-json-type": {
    label: "Copilot CLI",
    writeReference: keepReference,
    readsDollarName: true,
    preferences: ["tools", "timeout", "deferTools", "disableToolCache", "slowConnectionThresholdMs"],
    toEntry: (server, fields) => ({ type: server.url ? remoteType(server) : "stdio", ...fields, tools: ["*"] })
  },
  "json-command-url": {
    label: "Gemini CLI",
    writeReference: keepReference,
    readsDollarName: true,
    preferences: ["timeout", "trust", "description", "includeTools", "excludeTools"],
    // An address without a type is tried as streamable HTTP and then as SSE.
    toEntry(server, fields) {
      if (server.transport === "http") {
        const { url, ...others } = fields;
        return { httpUrl: url, ...others };
      }
      return server.transport === "sse" ? { ...fields, type: "sse" } : fields;
    }
  }
};

function writeJsonEntry(format, server) {
  const unsupported = [];
  const ownVariables = listOwnVariables(server);
  const write = (field, value) =>
    replaceReferences(value, (reference) => {
      if (format.ownPlaceholders?.includes(reference.name) || (field === "arguments" && ownVariables.has(reference.name))) {
        return reference.text;
      }
      const written = format.writeReference(reference);
      if (written === null) {
        unsupported.push(`${format.label} has no default values for variables, as in \${${reference.name}:-...} (${field})`);
      }
      return written ?? reference.text;
    });
  const fields = server.url
    ? {
        url: write("address", server.url),
        ...(server.headers ? { headers: mapValues(server.headers, (value, name) => write(`header ${name}`, value)) } : {})
      }
    : {
        command: write("command", server.command),
        args: server.args.map((arg) => write("arguments", arg)),
        ...(server.env ? { env: mapValues(server.env, (value, name) => write(`environment value ${name}`, value)) } : {})
      };
  return { entry: format.toEntry(server, fields), unsupported };
}

function readJsonFields(format, raw, reader) {
  const ownVariables = listOwnVariables({ env: isRecord(raw.env) ? raw.env : {} });
  const read = (value, field) => {
    const text = format.readsDollarName ? value.replace(/\$([A-Za-z_]\w*)/g, "${$1}") : value;
    return replaceReferences(text, (reference) => {
      if (format.ownPlaceholders?.includes(reference.name)) {
        reader.beyondProfile.add(formatReference({ name: reference.name }));
      } else if (format.writeReference === keepReference || (field === "args" && ownVariables.has(reference.name))) {
        return reference.text;
      } else if (reference.text === format.writeReference(reference)) {
        return formatReference(reference);
      } else {
        reader.unfilled.add(formatReference({ name: reference.name }));
      }
      return reference.text;
    });
  };
  const headers = mapValues(reader.record("headers"), (value) => read(value));
  const httpUrl = reader.text("httpUrl");
  return {
    url: hasText(httpUrl) ? httpUrl : reader.text("url"),
    transport: reader.text(raw.transport === undefined ? "type" : "transport") ?? (hasText(httpUrl) ? "http" : null),
    read,
    ...(Object.keys(headers).length > 0 ? { headers } : {})
  };
}

/* Codex. It fills no variable into a text: it names the variable in a field of its own. */

const BEARER = /^Bearer\s+(\$\{.*\})$/i;

function writeCodexEntry(server) {
  const unsupported = [];
  const refuse = (value, field, allowed = new Set()) => {
    const reference = listReferences(value).find(({ name }) => !allowed.has(name));
    if (reference) {
      unsupported.push(`Codex cannot fill \${${reference.name}} into the ${field}`);
    }
    return value;
  };
  if (server.url) {
    if (server.transport === "sse") {
      unsupported.push("Codex reaches a server by streamable HTTP, not by SSE");
    }
    const plain = {};
    const fromVariable = {};
    let bearer = null;
    for (const [name, value] of Object.entries(server.headers ?? {})) {
      const token = name.toLowerCase() === "authorization" ? parseWholeReference(value.match(BEARER)?.[1] ?? "") : null;
      const whole = parseWholeReference(value);
      if (token && token.fallback === undefined) {
        bearer = token.name;
      } else if (whole && whole.fallback === undefined) {
        fromVariable[name] = whole.name;
      } else if (listReferences(value).length > 0) {
        unsupported.push(
          `Codex fills a header only from one whole variable without a default, or "Bearer \${NAME}" in Authorization (header ${name})`
        );
      } else {
        plain[name] = value;
      }
    }
    return {
      entry: {
        url: refuse(server.url, "address"),
        ...(bearer ? { bearer_token_env_var: bearer } : {}),
        ...(Object.keys(plain).length > 0 ? { http_headers: plain } : {}),
        ...(Object.keys(fromVariable).length > 0 ? { env_http_headers: fromVariable } : {})
      },
      unsupported
    };
  }

  const plain = {};
  const forwarded = [];
  for (const [name, value] of Object.entries(server.env ?? {})) {
    const whole = parseWholeReference(value);
    if (whole && whole.name === name && whole.fallback === undefined) {
      forwarded.push(name);
    } else if (listReferences(value).length > 0) {
      unsupported.push(
        `Codex passes a variable on only under its own name and without a default, as in ${name}=\${${name}} (environment value ${name})`
      );
    } else {
      plain[name] = value;
    }
  }
  return {
    entry: {
      transport: "stdio",
      command: refuse(server.command, "command"),
      args: server.args.map((arg) => refuse(arg, "arguments", listOwnVariables(server))),
      ...(Object.keys(plain).length > 0 ? { env: plain } : {}),
      ...(forwarded.length > 0 ? { env_vars: forwarded } : {})
    },
    unsupported
  };
}

function readCodexFields(raw, reader) {
  const ownVariables = listOwnVariables({ env: isRecord(raw.env) ? raw.env : {} });
  const envVars = [];
  for (const item of Array.isArray(raw.env_vars) ? raw.env_vars : []) {
    if (hasText(item) || (hasText(item?.name) && (item.source ?? "local") === "local")) {
      envVars.push(item.name ?? item);
    } else {
      reader.beyondProfile.add("env_vars");
    }
  }
  const bearer = reader.text("bearer_token_env_var");
  const headers = {
    ...reader.record("http_headers"),
    ...mapValues(reader.record("env_http_headers"), (name) => formatReference({ name })),
    ...(bearer ? { Authorization: `Bearer ${formatReference({ name: bearer })}` } : {})
  };
  const read = (value, field) => {
    for (const reference of listReferences(value)) {
      if (field !== "args" || !ownVariables.has(reference.name)) {
        reader.unfilled.add(formatReference({ name: reference.name }));
      }
    }
    return value;
  };
  Object.values(reader.record("http_headers")).forEach((value) => read(value));
  return {
    url: reader.text("url"),
    transport: reader.text("transport"),
    read,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(envVars.length > 0 ? { envVars: envVars.sort() } : {})
  };
}

const COMMAND_FIELDS = ["type", "transport", "command", "args", "env", "url"];

const CODEX_FORMAT = {
  label: "Codex",
  fields: new Set([...COMMAND_FIELDS, "env_vars", "bearer_token_env_var", "http_headers", "env_http_headers"]),
  preferences: new Set([
    "name",
    "enabled",
    "required",
    "startup_readiness",
    "startup_timeout_sec",
    "startup_timeout_ms",
    "tool_timeout_sec",
    "enabled_tools",
    "disabled_tools",
    "tools",
    "default_tools_approval_mode",
    "supports_parallel_tool_calls",
    "tool_input_schema_max_bytes",
    "omit_tools_from"
  ]),
  write: writeCodexEntry,
  readFields: readCodexFields
};

/** By config kind: `write` and `readFields` translate, `fields` are the ones they cover. */
export const MCP_FORMATS = Object.freeze({
  ...mapValues(JSON_FORMATS, (format) => ({
    label: format.label,
    fields: new Set([...COMMAND_FIELDS, "headers", "httpUrl"]),
    preferences: new Set(format.preferences),
    write: (server) => writeJsonEntry(format, server),
    readFields: (raw, reader) => readJsonFields(format, raw, reader)
  })),
  "toml-managed-block": CODEX_FORMAT
});

/* Reading */

// Collects what is wrong with an entry while its fields are read, instead of guessing a value.
function createFieldReader(raw, format) {
  const malformed = [];
  const scalar = (value) => ["string", "number", "boolean"].includes(typeof value);
  const missing = (field) => raw[field] === undefined || raw[field] === null;
  const others = Object.keys(raw).filter((field) => !missing(field) && !format.fields.has(field));
  return {
    malformed,
    unfilled: new Set(),
    beyondProfile: new Set(others.filter((field) => !format.preferences.has(field))),
    preferences: others.filter((field) => format.preferences.has(field)),
    text(field) {
      if (!missing(field) && typeof raw[field] !== "string") {
        malformed.push(`'${field}' is not text`);
      }
      return typeof raw[field] === "string" ? raw[field] : null;
    },
    list(field) {
      if (missing(field)) {
        return [];
      }
      if (!Array.isArray(raw[field]) || !raw[field].every(scalar)) {
        malformed.push(`'${field}' is not a list of texts`);
        return [];
      }
      return raw[field].map(String);
    },
    record(field) {
      if (missing(field)) {
        return {};
      }
      if (!isRecord(raw[field]) || !Object.values(raw[field]).every(scalar)) {
        malformed.push(`'${field}' is not a set of names and texts`);
        return {};
      }
      return Object.fromEntries(
        Object.entries(raw[field])
          .filter(([name]) => name.length > 0)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([name, value]) => [name, String(value)])
      );
    }
  };
}

/**
 * One entry of an agent's config as a profile would describe it. `malformed` says why the entry could not
 * be understood, `unfilled` lists references the agent passes on as written, `beyondProfile` what the
 * entry has that a profile cannot hold, and `preferences` the settings that stay with the agent. Each is
 * there only when it applies.
 */
export function readAgentServer(kind, name, raw) {
  if (!isRecord(raw)) {
    return { name, command: null, url: null, transport: null, args: [], env: {}, malformed: "it is not a set of settings" };
  }
  const format = MCP_FORMATS[kind];
  const reader = createFieldReader(raw, format);
  const { url, transport, read, ...optional } = format.readFields(raw, reader);
  const command = reader.text("command");
  const server = {
    name,
    command: hasText(command) ? read(command, "command") : null,
    url: hasText(url) ? read(url, "url") : null,
    transport,
    args: reader.list("args").map((arg) => read(arg, "args")),
    env: mapValues(reader.record("env"), (value) => read(value, "env")),
    ...optional
  };
  if (reader.malformed.length === 0 && Boolean(server.command) === Boolean(server.url)) {
    reader.malformed.push(server.url ? "it has both a command and an address" : "it has neither a command nor an address");
  }
  const way = readTransport(server);
  if (way && !(server.url ? ["http", "sse"] : ["stdio"]).includes(way)) {
    reader.beyondProfile.add(`the transport "${way}"`);
  }
  const { malformed, unfilled, beyondProfile, preferences } = reader;
  return {
    ...server,
    ...(malformed.length > 0 ? { malformed: malformed.join(", ") } : {}),
    ...(unfilled.size > 0 ? { unfilled: [...unfilled].sort() } : {}),
    ...(beyondProfile.size > 0 ? { beyondProfile: [...beyondProfile].sort() } : {}),
    ...(preferences.length > 0 ? { preferences: preferences.sort() } : {})
  };
}

/** Why a server found in an agent cannot be copied into a profile, or null when it can. */
export function explainNotAdoptable(kind, installed) {
  if (installed.malformed) {
    return `not every setting could be read: ${installed.malformed}`;
  }
  if (installed.unfilled) {
    return `it contains ${installed.unfilled.join(", ")}, which ${MCP_FORMATS[kind].label} passes on as written`;
  }
  return installed.beyondProfile ? `it uses ${installed.beyondProfile.join(", ")}, which a profile cannot hold` : null;
}

/** The profile entry for a server found in an agent. */
export function toProfileServer(installed) {
  if (installed.url) {
    const transport = readTransport(installed);
    return {
      url: installed.url.trim(),
      ...(transport ? { transport } : {}),
      ...(installed.headers ? { headers: installed.headers } : {})
    };
  }
  const env = {
    ...installed.env,
    ...Object.fromEntries((installed.envVars ?? []).map((name) => [name, formatReference({ name })]))
  };
  return {
    command: installed.command.trim(),
    args: installed.args,
    ...(Object.keys(env).length > 0 ? { env } : {})
  };
}

/* Comparing and merging */

// Every other field of an agent's entry is the user's own setting.
const PROFILE_FIELDS = new Set([...COMMAND_FIELDS, "httpUrl"]);
// These belong to the profile when it sets headers or forwards variables, and to the user when it does not.
const HEADER_FIELDS = ["headers", "bearer_token_env_var", "http_headers", "env_http_headers"];
export const SHARED_FIELDS = Object.freeze([...HEADER_FIELDS, "env_vars"]);

/**
 * Whether a field of the user's entry stays when the profile's entry replaces it. writtenBefore names the
 * shared fields that an earlier sync wrote from the profile, so a header removed there does not live on.
 */
export function isOwnField(field, entry, writtenBefore = []) {
  if (PROFILE_FIELDS.has(field) || writtenBefore.includes(field)) {
    return false;
  }
  const group = HEADER_FIELDS.includes(field) ? HEADER_FIELDS : [field];
  return field === "tools" || !group.some((item) => item in entry);
}

/**
 * True when both entries start the same program or reach the same address. Settings such as auth headers
 * must not follow a name to a different server.
 */
export function isSameEndpoint(own, entry) {
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  const addressOf = (item) => text(item?.httpUrl) || text(item?.url);
  if (addressOf(entry)) {
    return addressOf(own) === addressOf(entry);
  }
  return text(entry?.command).length > 0 && !addressOf(own) && text(own?.command) === text(entry.command);
}

/** Whether an agent still has what the profile defines. Fields the profile leaves open do not count. */
export function matchesProfile(expected, installed) {
  const describe = ({ command, url, transport, args, env, headers, envVars, malformed, unfilled }) =>
    JSON.stringify([
      command?.trim() || null,
      url?.trim() || null,
      readTransport({ transport, url }) ?? "http",
      args,
      Object.entries(env).sort(([left], [right]) => left.localeCompare(right)),
      expected.headers ? Object.entries(headers ?? {}).sort(([left], [right]) => left.localeCompare(right)) : null,
      expected.envVars ? (envVars ?? []) : null,
      malformed ?? null,
      unfilled ?? null
    ]);
  return describe(expected) === describe(installed);
}

/* Names */

function sanitizeClaudeName(name) {
  const normalized = name.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return normalized.length > 0 ? normalized : "mcp";
}

/** Returns a function that gives each server its name in an agent's config, unique within that config. */
export function createServerNamer(kind) {
  const usedNames = new Set();
  return (rawName) => {
    const trimmed = String(rawName ?? "").trim() || "mcp";
    // Claude Code allows no slash or dot in a server name.
    const base = kind === "claude-json-type" ? sanitizeClaudeName(trimmed) : trimmed;
    const suffixed = `${base}_${sha256Text(rawName).slice(0, 8)}`;
    let name = usedNames.has(base) ? suffixed : base;
    for (let attempt = 2; usedNames.has(name); attempt += 1) {
      name = `${suffixed}_${attempt}`;
    }
    usedNames.add(name);
    return name;
  };
}
