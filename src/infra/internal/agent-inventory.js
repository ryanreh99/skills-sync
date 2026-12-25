// What each agent holds right now, read from its own folders and files: skills, MCP servers, commands, hooks and
// instructions. Something that cannot be read ends up in `parseErrors` and does not hide the rest.
import fs from "fs-extra";
import path from "node:path";
import { normalizeOptionalText, sortStrings, toPosixPath } from "../../shared/text.js";
import { detectInstalledAgents } from "./agent-detection.js";
import { loadAgentIntegrations } from "./agent-integrations.js";
import { getStatePath } from "./bindings.js";
import { discoverInstalledCommandsForAgent } from "./commands.js";
import { loadEffectiveTargets } from "./config.js";
import { MCP_MANAGED_PREFIX, detectOsName, expandTargetPath, fileSha256, readJsonFile } from "./core.js";
import { hashPathContent } from "./digest.js";
import { readInstalledHooksForAgent } from "./hook-config.js";
import { readInstalledMcpServersForAgent, resolveAgentMcpConfigKind, toCanonicalManagedName } from "./mcp-config.js";

/**
 * What an agent can hold, one entry each: `target` names its path in the agent's targets, `kind` the format in the
 * agent's integration file, where "unsupported" means that the agent does not take it, and `read` returns the part of the
 * inventory that `empty` shows.
 */
const ENTITIES = [
  { name: "skills", target: "skillsDir", read: readSkills, empty: { skills: [], skillDetails: [] } },
  { name: "mcp", target: "mcpConfig", kind: "mcpKind", read: readMcpServers, empty: { mcpServers: [] } },
  { name: "commands", target: "commandsDir", kind: "commandKind", read: readCommands, empty: { commands: [] } },
  { name: "hooks", target: "hooksConfig", kind: "hookKind", read: readHooks, empty: { hooks: [] } },
  { name: "instructions", target: "instructionsFile", kind: "instructionsKind", read: readInstructions, empty: { instructions: [] } }
];

// The order in which `detect` and `agents inventory` name what an agent takes.
const SURFACE_ORDER = ["skills", "commands", "mcp", "hooks", "instructions"];

/** What the last sync installed. */
export async function loadInstalledState() {
  const statePath = await getStatePath();
  return (await fs.pathExists(statePath)) ? readJsonFile(statePath) : {};
}

async function isDirectoryEntry(parentPath, entry) {
  if (!entry.isSymbolicLink()) {
    return entry.isDirectory();
  }
  try {
    return (await fs.stat(path.join(parentPath, entry.name))).isDirectory();
  } catch (error) {
    // A link that leads nowhere, or in a circle, is no folder.
    if (["ENOENT", "ELOOP"].includes(error.code)) {
      return false;
    }
    throw error;
  }
}

async function findSkillFolders(rootPath, relativePath = "", ancestors = []) {
  const absolutePath = path.join(rootPath, relativePath);
  const realPath = await fs.realpath(absolutePath);
  if (ancestors.includes(realPath)) {
    return [];
  }
  const children = await fs.readdir(absolutePath, { withFileTypes: true });
  const found = relativePath && children.some((child) => child.isFile() && child.name === "SKILL.md") ? [toPosixPath(relativePath)] : [];
  for (const child of children) {
    if (await isDirectoryEntry(absolutePath, child)) {
      found.push(...(await findSkillFolders(rootPath, path.join(relativePath, child.name), [...ancestors, realPath])));
    }
  }
  return found;
}

/** Null when a link inside the skill leads nowhere: the skill counts as installed, but has no content to compare. */
export async function hashSkillContent(skillPath) {
  try {
    return await hashPathContent(skillPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function readSkills({ paths }) {
  // Codex takes commands as skills, inside its skills folder. Those are commands here.
  const commandsPrefix = paths.commands ? toPosixPath(path.relative(paths.skills, paths.commands)) : null;
  const isCommand = (skillPath) => skillPath === commandsPrefix || skillPath.startsWith(`${commandsPrefix}/`);
  const skills = sortStrings(await findSkillFolders(paths.skills)).filter((skillPath) => !isCommand(skillPath));
  const skillDetails = [];
  for (const skillPath of skills) {
    skillDetails.push({ path: skillPath, contentHash: await hashSkillContent(path.join(paths.skills, ...skillPath.split("/"))) });
  }
  return { skills, skillDetails };
}

async function readMcpServers({ metadata, paths }, { managedMcpNames }) {
  const servers = await readInstalledMcpServersForAgent({ agent: metadata, configPath: paths.mcp });
  const isManaged = (name) => managedMcpNames.has(toCanonicalManagedName(name)) || name.startsWith(MCP_MANAGED_PREFIX);
  return { mcpServers: servers.map((server) => ({ ...server, managed: isManaged(server.name) })) };
}

async function readCommands({ metadata, paths }) {
  return { commands: await discoverInstalledCommandsForAgent({ agent: metadata, commandsPath: paths.commands }) };
}

export function formatHookName({ event, matcher }) {
  return matcher ? `${event} [${matcher}]` : event;
}

async function readHooks({ metadata, paths }) {
  return { hooks: await readInstalledHooksForAgent({ agent: metadata, configPath: paths.hooks }) };
}

async function readInstructions({ paths }) {
  const stats = await fs.stat(paths.instructions);
  if (!stats.isFile()) {
    throw new Error(`Expected a file at ${paths.instructions}.`);
  }
  const contentHash = await fileSha256(paths.instructions);
  return { instructions: [{ name: path.basename(paths.instructions), bytes: stats.size, contentHash }] };
}

function describeAgent(integration, target, osName) {
  if (!normalizeOptionalText(target?.mcpConfig)) {
    throw new Error(`Missing MCP config target path for agent '${integration.id}'.`);
  }
  const paths = {};
  for (const entity of ENTITIES) {
    const rawPath = normalizeOptionalText(target[entity.target]);
    paths[entity.name] = rawPath ? expandTargetPath(rawPath, osName) : null;
  }
  const takes = (entity) => Boolean(paths[entity.name]) && integration[entity.kind] !== "unsupported";
  const supported = new Set(ENTITIES.filter(takes).map((entity) => entity.name));
  return {
    tool: integration.id,
    name: integration.name,
    metadata: integration,
    managedSurface: SURFACE_ORDER.filter((name) => supported.has(name)).join("+"),
    paths,
    supported,
    hasNonMcpConfig: Boolean(target.hasNonMcpConfig),
    hasNonHookConfig: Boolean(target.hasNonHookConfig),
    mcpConfigKind: resolveAgentMcpConfigKind(integration)
  };
}

async function readAgent(agent, { bindings, installation }) {
  const managedMcpNames = new Set(
    bindings
      .filter((binding) => binding.kind === "config" && binding.tool === agent.tool)
      .flatMap((binding) => (binding.managedNames ?? []).map(toCanonicalManagedName))
  );
  const exists = {};
  const parseErrors = [];
  const inventory = {};
  for (const { name, read, empty } of ENTITIES) {
    const entityPath = agent.paths[name];
    exists[name] = entityPath ? await fs.pathExists(entityPath) : false;
    Object.assign(inventory, empty);
    if (!exists[name] || !agent.supported.has(name)) {
      continue;
    }
    try {
      Object.assign(inventory, await read(agent, { managedMcpNames }));
    } catch (error) {
      parseErrors.push({ kind: name, path: entityPath, message: error.message });
    }
  }
  return { ...agent, exists, installed: installation.installed, installReason: installation.reason, inventory, parseErrors };
}

export async function collectAgentInventories() {
  const osName = detectOsName();
  const targets = await loadEffectiveTargets(osName);
  const integrations = await loadAgentIntegrations();
  const { bindings = [] } = await loadInstalledState();
  // The same rule sync uses: managed by skills-sync, or the agent's home holds files it wrote.
  const installations = await detectInstalledAgents({ integrations, targets, osName, stateBindings: bindings });
  const agents = await Promise.all(
    integrations.map((integration) =>
      readAgent(describeAgent(integration, targets[integration.id], osName), { bindings, installation: installations.get(integration.id) })
    )
  );
  return { os: osName, agents };
}
