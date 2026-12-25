import fs from "fs-extra";
import path from "node:path";
import { projectCommandsForAgent } from "../commands.js";
import { projectHooksForAgent } from "../hook-config.js";
import { readJsonFile } from "../core.js";
import { renderRuntimeMcpConfig } from "../mcp-config.js";
import { projectSkillsForAgent } from "./common.js";

export async function projectCodexFromBundle(options) {
  const {
    agent = null,
    runtimeInternalRoot,
    bundleSkillsPath,
    bundleMcpPath,
    bundleCommandsPath,
    bundleHooksPath,
    packRoot
  } = options;
  const runtimeRoot = path.join(runtimeInternalRoot, ".codex");
  await fs.ensureDir(runtimeRoot);

  const { skillsMethod, projectionPlan } = await projectSkillsForAgent(
    bundleSkillsPath,
    path.join(runtimeRoot, "skills"),
    "codex"
  );
  const { commandsMethod } = await projectCommandsForAgent({
    bundleCommandsPath,
    runtimeCommandsPath: path.join(runtimeRoot, "commands"),
    agent: agent ?? { id: "codex", commandKind: "skills-backed", support: { commands: {} } }
  });

  await fs.writeFile(path.join(runtimeRoot, "config.toml"), renderRuntimeMcpConfig(await readJsonFile(bundleMcpPath), agent), "utf8");
  const mcpMethod = "generated";
  const { hooksMethod } = await projectHooksForAgent({
    bundleHooksPath,
    runtimeHooksPath: path.join(runtimeRoot, "hooks.json"),
    agent: agent ?? { id: "codex", hookKind: "json-hooks" }
  });

  const overrideSource = path.join(packRoot, "tool-overrides", "codex");
  if (await fs.pathExists(overrideSource)) {
    await fs.copy(overrideSource, path.join(runtimeRoot, "tool-overrides"));
  }

  return {
    skillsMethod,
    commandsMethod,
    mcpMethod,
    hooksMethod,
    projectionPlan
  };
}

export const projectFromBundle = projectCodexFromBundle;
