import fs from "fs-extra";
import path from "node:path";
import { readJsonFile } from "../core.js";
import { renderRuntimeMcpConfig } from "../mcp-config.js";
import { projectSkillsForAgent } from "./common.js";

export async function projectCopilotFromBundle(options) {
  const {
    agent = null,
    runtimeInternalRoot,
    bundleSkillsPath,
    bundleMcpPath,
    packRoot
  } = options;
  const runtimeRoot = path.join(runtimeInternalRoot, ".copilot");
  await fs.ensureDir(runtimeRoot);

  const runtimeSkillsPath = path.join(runtimeRoot, "skills");
  const { skillsMethod, projectionPlan } = await projectSkillsForAgent(bundleSkillsPath, runtimeSkillsPath, agent ?? "copilot");

  await fs.writeFile(path.join(runtimeRoot, "mcp-config.json"), renderRuntimeMcpConfig(await readJsonFile(bundleMcpPath), agent), "utf8");

  const overrideSource = path.join(packRoot, "tool-overrides", "copilot");
  if (await fs.pathExists(overrideSource)) {
    await fs.copy(overrideSource, path.join(runtimeRoot, "tool-overrides"));
  }

  return {
    skillsMethod,
    commandsMethod: "unsupported",
    mcpMethod: "generated",
    hooksMethod: "unsupported",
    projectionPlan
  };
}

export const projectFromBundle = projectCopilotFromBundle;
