// Slash commands: how each agent writes the profile's commands, and which ones it has installed.
import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { fileSha256, readJsonFile, sha256Text } from "./core.js";
import { hashSkillFolder, listFolders, listSkillFolders } from "./folder-scan.js";
import { normalizeOptionalText, sortStrings } from "../../shared/text.js";

function sanitizePathSegment(value) {
  const normalized = String(value ?? "")
    .trim()
    .replace(/[\s:]+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "");
  return normalized.length > 0 ? normalized.toLowerCase() : "command";
}

function splitCommandName(name, id) {
  const raw = normalizeOptionalText(name) ?? normalizeOptionalText(id) ?? "command";
  const segments = raw
    .split(/[\\/]+|:+/g)
    .map((segment) => sanitizePathSegment(segment))
    .filter(Boolean);
  return segments.length > 0 ? segments : [sanitizePathSegment(id ?? "command")];
}

function createRelativeCommandBase(command, usedBases) {
  const segments = splitCommandName(command.name, command.id);
  let candidateSegments = [...segments];
  let candidate = candidateSegments.join("/");
  if (!usedBases.has(candidate)) {
    usedBases.add(candidate);
    return candidate;
  }

  const suffix = command.id ? command.id.slice(0, 12) : "command";
  candidateSegments[candidateSegments.length - 1] = `${candidateSegments.at(-1)}-${sanitizePathSegment(suffix)}`;
  candidate = candidateSegments.join("/");
  let attempt = 2;
  while (usedBases.has(candidate)) {
    candidateSegments[candidateSegments.length - 1] = `${segments.at(-1)}-${sanitizePathSegment(suffix)}-${attempt}`;
    candidate = candidateSegments.join("/");
    attempt += 1;
  }
  usedBases.add(candidate);
  return candidate;
}

function normalizeYamlScalar(value) {
  return JSON.stringify(String(value ?? ""));
}

function renderYamlFrontmatter(fields) {
  const lines = ["---"];
  for (const [key, value] of fields) {
    if (value === null || value === undefined || String(value).trim().length === 0) {
      continue;
    }
    lines.push(`${key}: ${normalizeYamlScalar(value)}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

function buildArgumentHint(args) {
  return args.map(({ name, required }) => (required ? `<${name}>` : `[${name}]`)).join(" ");
}

/** An agent that passes arguments on needs to be told where they go, unless the command's own text says it. */
function renderBody({ body, args = [] }, support, { placeholder, pattern }) {
  const text = body.trimEnd();
  return support.args && args.length > 0 && !pattern.test(body) ? `${text}\n\nUser arguments: ${placeholder}\n` : `${text}\n`;
}

function renderMarkdownCommand(command, support) {
  const body = renderBody(command, support, { placeholder: "$ARGUMENTS", pattern: /\$(?:ARGUMENTS|\d+)/ });
  if (!support.frontmatter) {
    return body;
  }
  const header = renderYamlFrontmatter([
    ["description", command.description],
    ["argument-hint", support.args ? buildArgumentHint(command.args ?? []) : null]
  ]);
  return header + body;
}

function escapeTomlMultiline(value) {
  return value.replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"');
}

function renderTomlCommand(command, support) {
  const body = renderBody(command, support, { placeholder: "{{args}}", pattern: /\{\{\s*args\s*\}\}/i });
  const lines = [
    ...(support.description && command.description ? [`description = ${JSON.stringify(command.description)}`] : []),
    'prompt = """',
    escapeTomlMultiline(body).replace(/\r\n/g, "\n").trimEnd(),
    '"""'
  ];
  return `${lines.join("\n")}\n`;
}

// Codex refuses a skill without a description, so a command that has none gets one from its own text.
function describeCommand(command) {
  const description = normalizeOptionalText(command.description);
  if (description) {
    return description;
  }
  const firstLine = String(command.body ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0);
  return `Use when the user asks for /${command.name}.${firstLine ? ` ${firstLine.slice(0, 200)}` : ""}`;
}

function renderCommandSkill(command) {
  const lines = [
    renderYamlFrontmatter([
      ["name", command.name],
      ["description", describeCommand(command)]
    ]).trimEnd(),
    "",
    `# /${command.name}`,
    "",
    String(command.body ?? "").trimEnd()
  ];
  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * How each kind of agent keeps a command: a file with this extension or, where a command is a skill, a folder with a
 * SKILL.md. The hash is the one that fileSha256 and hashPathContent give for what is installed.
 */
const COMMAND_FORMATS = {
  "markdown-files": { extension: ".md", render: renderMarkdownCommand },
  "toml-files": { extension: ".toml", render: renderTomlCommand },
  "skills-backed": { extension: null, render: renderCommandSkill }
};

function renderCommand({ extension, render }, command, support) {
  const content = render(command, support);
  return extension
    ? { type: "file", contentHash: sha256Text(content), content }
    : { type: "dir", contentHash: hashSkillText(content), files: [{ relativePath: "SKILL.md", content }] };
}

function hashSkillText(content) {
  return crypto.createHash("sha256").update("dir:\n").update("file:SKILL.md\n").update(content, "utf8").digest("hex");
}

function listEnabledCommands(commandsDocument) {
  return (Array.isArray(commandsDocument?.commands) ? commandsDocument.commands : [])
    .filter((command) => command?.enabled !== false)
    .sort((left, right) => left.id.localeCompare(right.id));
}

const LOSSY_FIELDS = ["description", "args", "tags"];

function listLossyFields(command, support) {
  return LOSSY_FIELDS.filter((field) => command[field]?.length > 0 && !support[field]);
}

/** One agent's rendering of the profile's commands, with a warning for each thing its format cannot hold. */
export function buildCommandProjection(commandsDocument, agent) {
  const support = agent.support.commands;
  const format = COMMAND_FORMATS[agent.commandKind] ?? null;
  const usedBases = new Set();
  const commands = [];
  const skipped = [];
  const diagnostics = [];

  for (const command of listEnabledCommands(commandsDocument)) {
    if (!format) {
      skipped.push({
        id: command.id,
        name: command.name,
        reason: "agent does not support profile-managed commands"
      });
      diagnostics.push({
        code: "unsupported-command",
        severity: "warning",
        commandId: command.id,
        commandName: command.name,
        message: `Agent '${agent.id}' does not support managed commands for '${command.name}'.`
      });
      continue;
    }

    const lossyFields = listLossyFields(command, support);
    if (lossyFields.length > 0) {
      diagnostics.push({
        code: "lossy-command-translation",
        severity: "warning",
        commandId: command.id,
        commandName: command.name,
        fields: lossyFields,
        message: `Command '${command.name}' loses ${lossyFields.join(", ")} metadata on agent '${agent.id}'.`
      });
    }

    const relativePath = `${createRelativeCommandBase(command, usedBases)}${format.extension ?? ""}`;
    commands.push({ id: command.id, name: command.name, relativePath, ...renderCommand(format, command, support) });
  }

  commands.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  skipped.sort((left, right) => left.id.localeCompare(right.id));
  diagnostics.sort((left, right) => left.message.localeCompare(right.message));

  return { commands, skipped, diagnostics };
}

/** Writes the commands of one agent into the generated runtime. */
export async function projectCommandsForAgent({ bundleCommandsPath, runtimeCommandsPath, agent }) {
  const { commands } = buildCommandProjection(await readJsonFile(bundleCommandsPath), agent);
  await fs.remove(runtimeCommandsPath);
  await fs.ensureDir(runtimeCommandsPath);
  for (const command of commands) {
    const targetPath = path.join(runtimeCommandsPath, command.relativePath);
    for (const file of command.files ?? [{ relativePath: "", content: command.content }]) {
      await fs.outputFile(path.join(targetPath, file.relativePath), file.content, "utf8");
    }
  }
}

/** The commands in an agent's folder, the user's own among them. */
export async function discoverInstalledCommandsForAgent({ agent, commandsPath }) {
  const { extension } = COMMAND_FORMATS[agent.commandKind];
  const paths = extension
    ? await listFilesWithExtension(commandsPath, extension)
    : await listSkillFolders(commandsPath, { followLinks: true });
  const hash = extension ? fileSha256 : hashSkillFolder;
  const commands = [];
  for (const relativePath of paths) {
    commands.push({
      type: extension ? "file" : "dir",
      relativePath,
      name: extension ? relativePath.slice(0, -extension.length) : relativePath,
      contentHash: await hash(path.join(commandsPath, relativePath))
    });
  }
  return commands;
}

async function listFilesWithExtension(rootPath, extension) {
  const folders = await listFolders(rootPath, { followLinks: true });
  const files = folders.flatMap((folder) => folder.files.map((file) => path.posix.join(folder.path, file.name)));
  return sortStrings(files.filter((file) => file.toLowerCase().endsWith(extension)));
}
