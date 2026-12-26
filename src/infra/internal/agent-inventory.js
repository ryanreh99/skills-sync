// What each agent holds right now, read from its own folders and files: skills, MCP servers, commands, hooks and
// instructions. Something that cannot be read ends up in `parseErrors` and does not hide the rest.
import fs from "fs-extra";
import path from "node:path";
import { normalizeOptionalText, toPosixPath } from "../../shared/text.js";
import { detectInstalledAgents } from "./agent-detection.js";
import { loadAgentIntegrations } from "./agent-integrations.js";
import { readAppliedState } from "./applied-state.js";
import { discoverInstalledCommandsForAgent } from "./commands.js";
import { loadEffectiveTargets } from "./config.js";
import { MCP_MANAGED_PREFIX, detectOsName, expandTargetPath, fileSha256 } from "./core.js";
import { ENTITIES, isTakenByAgent } from "./entity-surfaces.js";
import { hashSkillFolder, listSkillFolders } from "./folder-scan.js";
import { readInstalledHooksForAgent } from "./hook-config.js";
import { readInstalledMcpServersForAgent, resolveAgentMcpConfigKind, toCanonicalManagedName } from "./mcp-config.js";

/** How to read each kind from an agent, and what the inventory shows without it. */
const READERS = {
  skills: { read: readSkills, empty: { skills: [], skillDetails: [] } },
  mcp: { read: readMcpServers, empty: { mcpServers: [] } },
  commands: { read: readCommands, empty: { commands: [] } },
  hooks: { read: readHooks, empty: { hooks: [] } },
  instructions: { read: readInstructions, empty: { instructions: [] } }
};

// The order in which `detect` and `agents inventory` name what an agent takes.
const SURFACE_ORDER = ["skills", "commands", "mcp", "hooks", "instructions"];

async function readSkills({ metadata, paths }) {
  // Codex takes commands as skills, inside its skills folder. Those are commands here.
  const commandsPrefix = paths.commands ? toPosixPath(path.relative(paths.skills, paths.commands)) : null;
  const isCommand = (skillPath) => skillPath === commandsPrefix || skillPath.startsWith(`${commandsPrefix}/`);
  // A skill inside another one is part of that one's files for an agent that does not look deeper.
  const isFound = (skillPath) => metadata.support.skills.nestedDiscovery || !skillPath.includes("/");
  const skills = (await listSkillFolders(paths.skills, { followLinks: true })).filter(
    (skillPath) => isFound(skillPath) && !isCommand(skillPath)
  );
  const skillDetails = [];
  for (const skillPath of skills) {
    skillDetails.push({ path: skillPath, contentHash: await hashSkillFolder(path.join(paths.skills, skillPath)) });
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
  const isTaken = (entity) => Boolean(paths[entity.name]) && isTakenByAgent(entity, integration);
  const supported = new Set(ENTITIES.filter(isTaken).map((entity) => entity.name));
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
  for (const [name, { read, empty }] of Object.entries(READERS)) {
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
  return { ...agent, exists, installed: installation.installed, leftOut: installation.leftOut, installReason: installation.reason, inventory, parseErrors };
}

export async function collectAgentInventories() {
  const osName = detectOsName();
  const targets = await loadEffectiveTargets(osName);
  const integrations = await loadAgentIntegrations();
  const bindings = (await readAppliedState())?.bindings ?? [];
  // The same rule sync uses: managed by skills-sync, or the agent's home holds files it wrote.
  const installations = await detectInstalledAgents({ integrations, targets, osName, stateBindings: bindings });
  const agents = await Promise.all(
    integrations.map((integration) =>
      readAgent(describeAgent(integration, targets[integration.id], osName), { bindings, installation: installations.get(integration.id) })
    )
  );
  return { os: osName, agents };
}
