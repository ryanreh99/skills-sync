// Finds what an agent holds that the user put there and the profile lacks: skill folders, command files and
// MCP servers. It only reads, never goes through a link, and gives a reason for everything it cannot offer.

import fs from "fs-extra";
import path from "node:path";
import { loadAgentIntegrations } from "./agent-integrations.js";
import { getStatePath } from "./bindings.js";
import { collectLocalSkillEntries } from "./bundle.js";
import { commandNameFromPath, readCommandFile } from "./command-files.js";
import { loadEffectiveTargets } from "./config.js";
import {
  MCP_MANAGED_PREFIX,
  SKILLS_SYNC_HOME,
  collisionKey,
  detectOsName,
  expandTargetPath,
  isInsidePath,
  pathsEqual,
  readJsonFile,
  resolveLinkTarget
} from "./core.js";
import { isGitMetadata } from "./digest.js";
import { readInstalledMcpServersForAgent, resolveAgentMcpConfigKind } from "./mcp-config.js";
import { loadEffectiveProfileState } from "./profile-runtime.js";
import { collectSourcePlanning, loadUpstreamsConfig } from "./upstreams.js";
import { maskMcpServerSecrets } from "../../shared/mask-mcp-server.js";
import { toPosixPath } from "../../shared/text.js";

// What an agent places among the user's things by itself. Folders whose name starts with a dot, such as
// Codex's .system, are never the user's.
const SHIPPED_WITH_AGENT = {
  codex: { skills: ["codex-primary-runtime"], servers: ["node_repl"] },
  claude: { skills: ["synced"], servers: [] }
};
// Command files of an agent whose commands sync writes in another form.
const UNWRITTEN_COMMAND_FOLDERS = { codex: "prompts" };

/** The three kinds of things an agent can share. Options, listings and prompts are made from this table. */
export const ITEM_KINDS = Object.freeze([
  { id: "skill", option: "skills", noun: "skill", title: "Skills", find: findSkills },
  { id: "command", option: "commands", noun: "command", title: "Commands", find: findCommands },
  { id: "mcp", option: "mcp", noun: "MCP server", title: "MCP servers", find: findMcpServers }
]);

/** Each kind that occurs among the items, with its share of them. */
export function groupByKind(items) {
  return ITEM_KINDS.map((kind) => ({ ...kind, items: items.filter((item) => item.kind === kind.id) })).filter(
    (kind) => kind.items.length > 0
  );
}

function describeLink(target, exists) {
  return `it is a link to ${target}${exists ? "" : ", which does not exist"}`;
}

/** Skills behind a link live elsewhere, so the profile can read them there instead of taking a copy. */
function describeSkillLink(target, exists) {
  const command = `profile add-skill --source "${target}" --provider local-path --all`;
  return `${describeLink(target, exists)}${exists ? `. To share what is there, run: ${command}` : ""}`;
}

/** Entries of a folder that may hold the user's files, with `linkTarget` set on links. */
async function readEntries(folder) {
  const entries = await fs.readdir(folder, { withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => !entry.name.startsWith("."))
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(async (entry) => {
        const entryPath = path.join(folder, entry.name);
        const linkTarget = await resolveLinkTarget(entryPath);
        return { name: entry.name, path: entryPath, linkTarget, isDirectory: entry.isDirectory() };
      })
  );
}

/**
 * Finds a link that a copy of the folder could not keep: one that leaves the folder, or that names its
 * target by a full path and so would still point at the original.
 */
async function findUnmovableLink(root, folder = root) {
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (isGitMetadata(entryPath)) {
      continue;
    }
    const target = await resolveLinkTarget(entryPath);
    if (target) {
      if (path.isAbsolute(await fs.readlink(entryPath)) || !isInsidePath(root, target)) {
        return { file: toPosixPath(path.relative(root, entryPath)), target };
      }
    } else if (entry.isDirectory()) {
      const found = await findUnmovableLink(root, entryPath);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

/**
 * Adds what one folder holds to `result`. An agent that also reads skills inside plain folders gets those
 * listed as `folder/skill`.
 */
async function scanSkillFolder({ root, group = "", agent, isSkipped, isQuick, result }) {
  for (const entry of await readEntries(path.join(root, ...group.split("/").filter(Boolean)))) {
    const name = group ? `${group}/${entry.name}` : entry.name;
    if (isSkipped(entry, name)) {
      continue;
    }
    if (entry.linkTarget) {
      if ((await fs.stat(entry.path).catch(() => null))?.isFile()) {
        continue;
      }
      result.left.push({ kind: "skill", name, reason: describeSkillLink(entry.linkTarget, await fs.pathExists(entry.linkTarget)) });
    } else if (entry.isDirectory && (await fs.pathExists(path.join(entry.path, "SKILL.md")))) {
      const link = isQuick ? null : await findUnmovableLink(entry.path);
      if (link) {
        const reason = `it holds a link, ${link.file} to ${link.target}. Put the file itself there first`;
        result.left.push({ kind: "skill", name, reason });
      } else {
        result.items.push({ kind: "skill", name, path: entry.path });
      }
    } else if (entry.isDirectory && agent.support.skills.nestedDiscovery) {
      await scanSkillFolder({ root, group: name, agent, isSkipped, isQuick, result });
    }
  }
}

async function findSkills({ agent, paths, isOurs, isQuick }) {
  const result = { items: [], left: [] };
  const shipped = SHIPPED_WITH_AGENT[agent.id]?.skills ?? [];
  // Sync writes to a folder inside the one where Codex users keep their skills, so both are read.
  const own = paths.home ? path.join(paths.home, "skills") : paths.skills;
  const roots = isInsidePath(own, paths.skills) && !pathsEqual(own, paths.skills) ? [paths.skills, own] : [paths.skills];
  for (const root of roots) {
    const linkTarget = await resolveLinkTarget(root);
    if (linkTarget) {
      if (!isOurs(root, linkTarget)) {
        result.left.push({ kind: "skill", name: root, reason: describeSkillLink(linkTarget, await fs.pathExists(linkTarget)) });
      }
      continue;
    }
    if (!(await fs.pathExists(root))) {
      continue;
    }
    const isSkipped = (entry, name) =>
      shipped.includes(name) ||
      isOurs(entry.path, entry.linkTarget) ||
      [paths.commands, ...roots].some((folder) => folder && !pathsEqual(folder, root) && pathsEqual(folder, entry.path));
    await scanSkillFolder({ root, agent, isSkipped, isQuick, result });
  }
  return result;
}

async function listCommandFiles(root, isOurs, group = "") {
  const found = [];
  for (const entry of await readEntries(path.join(root, group))) {
    const relativePath = group ? `${group}/${entry.name}` : entry.name;
    if (isOurs(entry.path, entry.linkTarget)) {
      continue;
    }
    if (entry.isDirectory && !entry.linkTarget) {
      found.push(...(await listCommandFiles(root, isOurs, relativePath)));
    } else {
      found.push({ ...entry, relativePath });
    }
  }
  return found;
}

async function findCommands({ agent, paths, isOurs }) {
  const result = { items: [], left: [] };
  const extension = { "markdown-files": ".md", "toml-files": ".toml" }[agent.commandKind];
  const unwritten = UNWRITTEN_COMMAND_FOLDERS[agent.id];
  const root = extension ? paths.commands : unwritten && paths.home ? path.join(paths.home, unwritten) : null;
  if (!root || !(await fs.pathExists(root))) {
    return result;
  }
  const rootTarget = await resolveLinkTarget(root);
  if (rootTarget) {
    if (!isOurs(root, rootTarget)) {
      result.left.push({ kind: "command", name: root, reason: `${describeLink(rootTarget, true)}, so its commands are not listed` });
    }
    return result;
  }
  for (const file of await listCommandFiles(root, isOurs)) {
    const name = commandNameFromPath(file.relativePath);
    if (file.linkTarget) {
      result.left.push({ kind: "command", name, reason: describeLink(file.linkTarget, await fs.pathExists(file.linkTarget)) });
    } else if (!extension) {
      const reason =
        `${agent.name} gets its commands as skills, so this file cannot be written back. ` +
        `To share its text, run: profile add-command ${name} --body-file "${file.path}"`;
      result.left.push({ kind: "command", name, reason });
    } else if (file.name.toLowerCase().endsWith(extension)) {
      const content = await fs.readFile(file.path, "utf8");
      const { command, reason } = readCommandFile({ content, relativePath: file.relativePath, agent });
      if (command) {
        result.items.push({ kind: "command", name, path: file.path, relativePath: file.relativePath, command });
      } else {
        result.left.push({ kind: "command", name, reason });
      }
    }
  }
  return result;
}

/** Names the parts of a server that hold a secret as plain text, judged as the masked listings judge it. */
function findPlainSecrets(server) {
  const masked = maskMcpServerSecrets(server);
  return [
    ...Object.keys(server.env ?? {}).filter((name) => masked.env[name] !== server.env[name]),
    ...((server.args ?? []).some((arg, index) => masked.args[index] !== arg) ? ["its arguments"] : []),
    ...(server.url && masked.url !== server.url ? ["its address"] : [])
  ];
}

// ---- What adoption cannot carry. It keeps a server's command, arguments, environment and address, so a
// server that depends on more would stop working once the profile's version replaces it.

const LOGIN_FIELDS = ["headers", "http_headers", "env_http_headers", "bearer_token_env_var"];

/** The names of the settings each server has in an agent's own file, JSON or TOML. */
function listServerFields(config) {
  const text = config.trimStart(); // Also drops the mark some Windows editors put first.
  if (text.startsWith("{")) {
    const servers = Object.entries(JSON.parse(text).mcpServers ?? {});
    return new Map(servers.map(([name, server]) => [name, Object.keys(server)]));
  }
  const fields = new Map();
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const [, quoted, bare, table] = line.match(/^\s*\[mcp_servers\.(?:["']([^"']+)["']|([^\s.\]]+))(?:\.([^\s.\]]+))?/) ?? [];
      const name = quoted ?? bare;
      current = name ? (fields.get(name) ?? []) : null;
      if (name) {
        fields.set(name, current);
        current.push(...(table ? [table] : []));
      }
    } else {
      current?.push(...(line.match(/^\s*([\w-]+)\s*=/)?.slice(1) ?? []));
    }
  }
  return fields;
}

function describeLoss(server, fields) {
  const login = LOGIN_FIELDS.filter((field) => fields.includes(field));
  const isSse = server.transport === "sse";
  const lost = [...login, ...(fields.includes("httpUrl") ? ["httpUrl"] : []), ...(isSse ? ["SSE transport"] : [])];
  if (lost.length === 0) {
    return null;
  }
  // No option of add-mcp takes a login, so there is no command to offer for one.
  const command = `. Run: profile add-mcp ${server.name} --url <its address> --transport ${isSse ? "sse" : "http"}`;
  return `an import would lose its ${lost.join(", ")}${login.length > 0 ? "" : command}`;
}

// ---- End of what adoption cannot carry.

async function findMcpServers({ agent, paths, managedServers }) {
  const result = { items: [], left: [] };
  const config = await fs.readFile(paths.mcpConfig, "utf8").catch((error) => {
    if (error.code === "ENOENT") {
      return "";
    }
    throw error;
  });
  // A settings file without a word about servers is normal, and the reader would reject it as damaged.
  if (!/mcpServers|mcp_servers/.test(config)) {
    return result;
  }
  const configKind = resolveAgentMcpConfigKind(agent);
  const servers = await readInstalledMcpServersForAgent({ agent, configPath: paths.mcpConfig, configKind });
  const shipped = SHIPPED_WITH_AGENT[agent.id]?.servers ?? [];
  const fields = listServerFields(config);
  for (const server of servers) {
    if (shipped.includes(server.name) || managedServers.has(server.name) || server.name.startsWith(MCP_MANAGED_PREFIX)) {
      continue;
    }
    const loss = describeLoss(server, fields.get(server.name) ?? []);
    if (loss) {
      result.left.push({ kind: "mcp", name: server.name, reason: loss });
    } else if (server.command || server.url) {
      result.items.push({ kind: "mcp", name: server.name, server, secrets: findPlainSecrets(server) });
    } else {
      result.left.push({ kind: "mcp", name: server.name, reason: "it has neither a command nor an address that skills-sync can read" });
    }
  }
  return result;
}

/** Returns a function that names the profile's own entry for an item, or null when the profile has none. */
async function loadProfileMatcher(profileName) {
  const state = await loadEffectiveProfileState(profileName);
  const upstreams = await loadUpstreamsConfig();
  const skills = [
    ...(await collectLocalSkillEntries(state.packs.map((pack) => pack.packRoot))),
    ...collectSourcePlanning(state.effectiveSources, upstreams.byId).skillImports
  ].map((entry) => entry.destRelative);
  const names = {
    // Two skills with the same last name reach an agent as the same skill twice.
    skill: new Map(skills.map((name) => [collisionKey(path.posix.basename(name)), name])),
    command: new Map(
      state.effectiveCommandsDocument.commands.flatMap(({ id, name }) =>
        [id, name].map((key) => [key.toLowerCase().replaceAll("/", ":"), name])
      )
    ),
    mcp: new Map(Object.keys(state.effectiveMcpDocument.servers).map((name) => [name, name]))
  };
  return ({ kind, name }) => {
    const key = { skill: collisionKey(path.posix.basename(name)), command: name.toLowerCase(), mcp: name }[kind];
    return names[kind].get(key) ?? null;
  };
}

function describeTaken({ kind }, existing) {
  // Sync merges a server into the agent's settings, but leaves a file of the user's in place.
  const next = kind === "mcp" ? "Sync puts that one here" : "To use that one here, move yours away and run sync";
  return `the profile already has '${existing}'. ${next}`;
}

/** Every link and file that skills-sync itself placed, for all agents. */
export async function loadManagedBindings() {
  const statePath = await getStatePath();
  return (await fs.pathExists(statePath)) ? ((await readJsonFile(statePath)).bindings ?? []) : [];
}

/**
 * Lists what the named agents hold beside the profile. `items` can be imported, `left` cannot and says why,
 * and `problems` names files that could not be read. `isQuick` leaves out the search for links inside skills.
 */
export async function findOwnItems({ profileName, agentIds, isQuick = false }) {
  const osName = detectOsName();
  const targets = await loadEffectiveTargets(osName);
  const bindings = await loadManagedBindings();
  const findInProfile = await loadProfileMatcher(profileName);
  const integrations = (await loadAgentIntegrations()).filter((agent) => agentIds.includes(agent.id));

  return Promise.all(
    integrations.map(async (agent) => {
      const target = targets[agent.id] ?? {};
      const expand = (rawPath) => (rawPath ? expandTargetPath(rawPath, osName) : null);
      const paths = {
        home: expand(target.homeDir),
        skills: expand(target.skillsDir),
        commands: expand(target.commandsDir),
        mcpConfig: expand(target.mcpConfig)
      };
      const managed = bindings.filter((binding) => binding.tool === agent.id);
      const context = {
        agent,
        paths,
        isQuick,
        managedServers: new Set(managed.flatMap((binding) => binding.managedNames ?? [])),
        isOurs: (filePath, linkTarget) =>
          (linkTarget !== null && isInsidePath(SKILLS_SYNC_HOME, linkTarget)) ||
          managed.some((binding) => pathsEqual(binding.targetPath, filePath))
      };
      const found = { agent, paths, items: [], left: [], problems: [] };
      for (const kind of ITEM_KINDS) {
        try {
          const { items, left } = await kind.find(context);
          found.left.push(...left);
          for (const item of items) {
            const existing = findInProfile(item);
            const twin = found.items.find((other) => other.kind === item.kind && collisionKey(other.name) === collisionKey(item.name));
            if (existing) {
              found.left.push({ kind: item.kind, name: item.name, reason: describeTaken(item, existing) });
            } else if (twin) {
              found.left.push({ kind: item.kind, name: item.name, reason: `another one with this name is at ${twin.path}` });
            } else {
              found.items.push(item);
            }
          }
        } catch (error) {
          // One damaged file must not hide what the agent has elsewhere. The caller shows the message.
          found.problems.push(`${kind.title} of ${agent.name} could not be read: ${error.message}`);
        }
      }
      return found;
    })
  );
}
