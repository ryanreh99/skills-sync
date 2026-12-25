import fs from "fs-extra";
import path from "node:path";
import { projectCommandsForAgent } from "../commands.js";
import { readJsonFile } from "../core.js";
import { projectHooksForAgent } from "../hook-config.js";
import { renderRuntimeMcpConfig } from "../mcp-config.js";
import { projectSkillsForAgent } from "./common.js";

export async function projectGeminiFromBundle(options) {
  const {
    agent = null,
    runtimeInternalRoot,
    bundleSkillsPath,
    bundleMcpPath,
    bundleCommandsPath,
    bundleHooksPath,
    packRoot
  } = options;
  const runtimeRoot = path.join(runtimeInternalRoot, ".gemini");
  await fs.ensureDir(runtimeRoot);

  const runtimeSkillsPath = path.join(runtimeRoot, "skills");
  const { skillsMethod, projectionPlan } = await projectSkillsForAgent(bundleSkillsPath, runtimeSkillsPath, agent ?? "gemini");
  const { commandsMethod } = await projectCommandsForAgent({
    bundleCommandsPath,
    runtimeCommandsPath: path.join(runtimeRoot, "commands"),
    agent: agent ?? { id: "gemini", commandKind: "toml-files", support: { commands: {} } }
  });

  await fs.writeFile(path.join(runtimeRoot, "settings.json"), renderRuntimeMcpConfig(await readJsonFile(bundleMcpPath), agent), "utf8");
  const mcpMethod = "generated";
  const { hooksMethod } = await projectHooksForAgent({
    bundleHooksPath,
    runtimeHooksPath: path.join(runtimeRoot, "hooks.json"),
    agent: agent ?? { id: "gemini", hookKind: "json-hooks" }
  });

  const overrideSource = path.join(packRoot, "tool-overrides", "gemini");
  if (await fs.pathExists(overrideSource)) {
    await fs.copy(overrideSource, path.join(runtimeRoot, "tool-overrides"));
  }

  return { skillsMethod, commandsMethod, mcpMethod, hooksMethod, projectionPlan };
}

export const projectFromBundle = projectGeminiFromBundle;
