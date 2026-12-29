// Writes one agent's part of the generated runtime from the bundle: its skills, commands, MCP servers and hooks, each in the
// place and format that the agent's integration file names.
import fs from "fs-extra";
import { resolveAgentRuntimePath } from "./agent-integrations.js";
import { projectCommandsForAgent } from "./commands.js";
import { readJsonFile } from "./core.js";
import { projectHooksForAgent } from "./hook-config.js";
import { renderRuntimeMcpConfig } from "./mcp-config.js";
import { projectSkillsForAgent } from "./skill-projection.js";

/** Returns how each part got there, for the record in bundle.json. `skillPaths` are the folders of the bundle's skills. */
export async function projectForAgent({ agent, runtimeInternalRoot, bundle, skillPaths }) {
  const pathOf = (kind) => resolveAgentRuntimePath(runtimeInternalRoot, agent, kind);
  const skillsMethod = await projectSkillsForAgent(bundle.bundleSkillsPath, pathOf("skills"), agent, skillPaths);
  await fs.outputFile(pathOf("config"), renderRuntimeMcpConfig(await readJsonFile(bundle.bundleMcpPath), agent), "utf8");
  if (agent.commandKind !== "unsupported") {
    await projectCommandsForAgent({ bundleCommandsPath: bundle.bundleCommandsPath, runtimeCommandsPath: pathOf("commands"), agent });
  }
  if (agent.hookKind !== "unsupported") {
    await projectHooksForAgent({ bundleHooksPath: bundle.bundleHooksPath, runtimeHooksPath: pathOf("hooks"), agent });
  }
  const methodOf = (kind) => (kind === "unsupported" ? "unsupported" : "generated");
  return { skillsMethod, commandsMethod: methodOf(agent.commandKind), mcpMethod: "generated", hooksMethod: methodOf(agent.hookKind) };
}
