// Loads src/assets/integrations/agents/<id>.json: where each agent keeps its files, in which formats, and what it
// supports. The files say everything, there are no defaults; a unit test checks them against their schema.
import fs from "fs-extra";
import path from "node:path";
import { ASSETS_ROOT, readJsonFile } from "./core.js";

const OS_NAMES = ["windows", "macos", "linux"];
const INTEGRATIONS_ROOT = path.join(ASSETS_ROOT, "integrations", "agents");

const withoutEmpty = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

function describeIntegration({ id, name, config, detection, skills, commands, mcp, hooks, instructions, notes }) {
  const targetsFor = (osName) =>
    withoutEmpty({
      skillsDir: skills.targets[osName].dir,
      commandsDir: commands.targets[osName].dir,
      mcpConfig: mcp.targets[osName].config,
      hooksConfig: hooks.targets[osName].config,
      instructionsFile: instructions.targets[osName].file,
      homeDir: detection.targets[osName].homeDir
    });
  return {
    id,
    name,
    order: config.order,
    projectionVersion: config.projectionVersion,
    notes,
    internal: {
      skills: skills.internalDir,
      commands: commands.internalDir,
      config: mcp.internalConfig,
      hooks: hooks.internalConfig
    },
    targets: Object.fromEntries(OS_NAMES.map((osName) => [osName, targetsFor(osName)])),
    hasNonMcpConfig: mcp.hasNonMcpConfig,
    hasNonHookConfig: hooks.hasNonHookConfig,
    commandKind: commands.kind,
    mcpKind: mcp.kind,
    hookKind: hooks.kind,
    instructionsKind: instructions.kind,
    instructionsFollowsIncludes: instructions.followsIncludes,
    support: { skills: skills.support, commands: commands.support, mcp: mcp.support, hooks: hooks.support }
  };
}

async function readIntegrations() {
  const files = (await fs.readdir(INTEGRATIONS_ROOT)).filter((name) => name.endsWith(".json"));
  const documents = await Promise.all(files.map((name) => readJsonFile(path.join(INTEGRATIONS_ROOT, name))));
  return documents.map(describeIntegration).sort((left, right) => left.order - right.order);
}

let integrations = null;

/** Every supported agent, in the order people see them. */
export function loadAgentIntegrations() {
  integrations ??= readIntegrations();
  return integrations;
}

export async function getAgentIntegrationsById() {
  return new Map((await loadAgentIntegrations()).map((integration) => [integration.id, integration]));
}

export function buildTargetsDocument(agents, osName) {
  return Object.fromEntries(
    agents.map(({ id, targets, hasNonMcpConfig, hasNonHookConfig }) => [id, { ...targets[osName], hasNonMcpConfig, hasNonHookConfig }])
  );
}

/** Where the generated runtime holds an agent's `skills`, `commands`, `hooks` or MCP `config`. */
export function resolveAgentRuntimePath(runtimeInternalRoot, integration, kind) {
  return path.join(runtimeInternalRoot, ...integration.internal[kind].split("/"));
}
