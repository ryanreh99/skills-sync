import fs from "fs-extra";
import path from "node:path";
import { projectCommandsForAgent } from "../commands.js";
import { readJsonFile } from "../core.js";
import { renderRuntimeMcpConfig } from "../mcp-config.js";
import { projectSkillsForAgent } from "./common.js";

export async function projectCursorFromBundle(options) {
  const {
    agent = null,
    runtimeInternalRoot,
    bundleSkillsPath,
    bundleMcpPath,
    bundleCommandsPath,
    packRoot
  } = options;
  const runtimeRoot = path.join(runtimeInternalRoot, ".cursor");
  await fs.ensureDir(runtimeRoot);

  const runtimeSkillsPath = path.join(runtimeRoot, "skills");
  const { skillsMethod, projectionPlan } = await projectSkillsForAgent(bundleSkillsPath, runtimeSkillsPath, agent ?? "cursor");
  const { commandsMethod } = await projectCommandsForAgent({
    bundleCommandsPath,
    runtimeCommandsPath: path.join(runtimeRoot, "commands"),
    agent: agent ?? { id: "cursor", commandKind: "markdown-files", support: { commands: {} } }
  });

  await fs.writeFile(path.join(runtimeRoot, "mcp.json"), renderRuntimeMcpConfig(await readJsonFile(bundleMcpPath), agent), "utf8");

  const overrideSource = path.join(packRoot, "tool-overrides", "cursor");
  if (await fs.pathExists(overrideSource)) {
    await fs.copy(overrideSource, path.join(runtimeRoot, "tool-overrides"));
  }

  return {
    skillsMethod,
    commandsMethod,
    mcpMethod: "generated",
    projectionPlan
  };
}

export const projectFromBundle = projectCursorFromBundle;
