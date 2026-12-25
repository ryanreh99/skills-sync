import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { hashPathContent, isGitMetadata } from "../digest.js";
import { applySkillInvocation, isManualOnlyMarkdown } from "../skill-invocation.js";
import { getSkillSetting, isSkillSentToAgent } from "../skill-settings.js";
import { createDirectoryBinding, createFileBinding, detectOsName, parseSimpleFrontmatter } from "../core.js";
import { getAgentRegistryById } from "../agent-registry.js";
import { writeAgentSkillFolders } from "../agent-skill-folders.js";

export async function linkDirectoryProjection(sourcePath, targetPath) {
  await fs.ensureDir(path.dirname(targetPath));
  if (await fs.pathExists(targetPath)) {
    await fs.remove(targetPath);
  }

  try {
    const osName = detectOsName();
    return await createDirectoryBinding(sourcePath, targetPath, osName);
  } catch {
    await fs.copy(sourcePath, targetPath);
    return "copy";
  }
}

export async function linkFileProjection(sourcePath, targetPath) {
  await fs.ensureDir(path.dirname(targetPath));
  if (await fs.pathExists(targetPath)) {
    await fs.remove(targetPath);
  }

  try {
    const osName = detectOsName();
    const binding = await createFileBinding(sourcePath, targetPath, osName);
    return binding.method;
  } catch {
    await fs.copyFile(sourcePath, targetPath);
    return "copy";
  }
}

export async function discoverBundledSkills(bundleSkillsPath, currentPath = "", entries = []) {
  const absolutePath = currentPath
    ? path.join(bundleSkillsPath, currentPath.split("/").join(path.sep))
    : bundleSkillsPath;
  const children = await fs.readdir(absolutePath, { withFileTypes: true });

  let hasSkill = false;
  for (const child of children) {
    if (child.isFile() && child.name === "SKILL.md") {
      hasSkill = true;
      break;
    }
  }
  if (hasSkill && currentPath.length > 0) {
    entries.push(currentPath);
  }

  const dirs = children
    .filter((child) => child.isDirectory())
    .map((child) => child.name)
    .sort((left, right) => left.localeCompare(right));
  for (const directory of dirs) {
    const next = currentPath.length > 0 ? `${currentPath}/${directory}` : directory;
    await discoverBundledSkills(bundleSkillsPath, next, entries);
  }
  return entries;
}

function normalizeSkillSupport(skillSupport) {
  const support = skillSupport && typeof skillSupport === "object" && !Array.isArray(skillSupport) ? skillSupport : {};
  return {
    nestedDiscovery: support.nestedDiscovery !== false,
    frontmatter: support.frontmatter !== false,
    scripts: support.scripts !== false,
    assets: support.assets !== false,
    references: support.references !== false,
    helpers: support.helpers !== false,
    manualOnly: support.manualOnly ?? "none"
  };
}

async function resolveAgentSkillSupport(agent) {
  if (agent && typeof agent === "object" && !Array.isArray(agent)) {
    return normalizeSkillSupport(agent.support?.skills);
  }
  if (typeof agent === "string" && agent.trim().length > 0) {
    const registryById = await getAgentRegistryById();
    return normalizeSkillSupport(registryById.get(agent.trim())?.support?.skills);
  }
  return normalizeSkillSupport(null);
}

function shouldProjectSkillEntry(entryName, skillSupport) {
  const normalizedName = String(entryName ?? "").trim().toLowerCase();
  if (isGitMetadata(normalizedName)) {
    return false;
  }
  if (normalizedName === "scripts") {
    return skillSupport.scripts;
  }
  if (normalizedName === "assets") {
    return skillSupport.assets;
  }
  if (normalizedName === "references") {
    return skillSupport.references;
  }
  if (normalizedName === "helpers" || normalizedName === "helper") {
    return skillSupport.helpers;
  }
  return true;
}

export function stripSkillFrontmatter(markdown) {
  const { frontmatter, bodyLines } = parseSimpleFrontmatter(String(markdown ?? ""));
  if (Object.keys(frontmatter).length === 0) {
    return String(markdown ?? "");
  }

  const trimmedBodyLines = [...bodyLines];
  while (trimmedBodyLines.length > 0 && trimmedBodyLines[0].trim().length === 0) {
    trimmedBodyLines.shift();
  }

  const body = trimmedBodyLines.join("\n").trimEnd();
  return body.length > 0 ? `${body}\n` : "";
}

export function renderProjectedSkillMarkdown(markdown, skillSupport) {
  const normalizedSupport = normalizeSkillSupport(skillSupport);
  if (normalizedSupport.frontmatter) {
    return String(markdown ?? "");
  }
  return stripSkillFrontmatter(markdown);
}

export async function materializeProjectedSkillDirectory(sourceSkillPath, targetSkillPath, skillSupport, { invocation = null } = {}) {
  const normalizedSupport = normalizeSkillSupport(skillSupport);
  await fs.remove(targetSkillPath);
  await fs.ensureDir(targetSkillPath);

  const entries = (await fs.readdir(sourceSkillPath, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    if (!shouldProjectSkillEntry(entry.name, normalizedSupport)) {
      continue;
    }

    const sourceEntryPath = path.join(sourceSkillPath, entry.name);
    const targetEntryPath = path.join(targetSkillPath, entry.name);

    if (entry.isFile() && entry.name === "SKILL.md") {
      const markdown = await fs.readFile(sourceEntryPath, "utf8");
      await fs.writeFile(targetEntryPath, renderProjectedSkillMarkdown(markdown, normalizedSupport), "utf8");
      continue;
    }

    await fs.copy(sourceEntryPath, targetEntryPath);
  }
  await applySkillInvocation(targetSkillPath, { manualOnly: normalizedSupport.manualOnly, invocation });
}

/** True when an agent's copy of a skill holds exactly the source's files, so nothing has to be written to know it. */
export async function isUnchangedProjection(sourceSkillPath, skillSupport, { invocation = null } = {}) {
  const support = normalizeSkillSupport(skillSupport);
  if (invocation || !support.frontmatter) {
    return false;
  }
  const entryNames = await fs.readdir(sourceSkillPath);
  if (!entryNames.every((name) => isGitMetadata(name) || shouldProjectSkillEntry(name, support))) {
    return false;
  }
  if (support.manualOnly !== "openai-yaml" || !entryNames.includes("SKILL.md")) {
    return true;
  }
  // A skill that marks itself manual-only gets that rule translated.
  return !isManualOnlyMarkdown(await fs.readFile(path.join(sourceSkillPath, "SKILL.md"), "utf8"));
}

/** The hash of what `materializeProjectedSkillDirectory` writes. */
export async function hashProjectedSkill(sourceSkillPath, skillSupport, { invocation = null } = {}) {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-expected-skill-"));
  try {
    const targetPath = path.join(temporaryRoot, "skill");
    await materializeProjectedSkillDirectory(sourceSkillPath, targetPath, skillSupport, { invocation });
    return await hashPathContent(targetPath);
  } finally {
    await fs.remove(temporaryRoot);
  }
}

function nextVendorAliasName(relativeSkillPath, usedNames) {
  const flattened = relativeSkillPath.split("/").join("__");
  const base = `vendor__${flattened}`;
  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    candidate = `${base}__${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export function buildSkillProjectionPlan(discoveredSkillPaths, nestedSkillDiscoverySupported = true) {
  const sortedPaths = [...new Set(Array.isArray(discoveredSkillPaths) ? discoveredSkillPaths : [])].sort((left, right) =>
    left.localeCompare(right)
  );
  const plan = new Map(sortedPaths.map((relativeSkillPath) => [relativeSkillPath, [relativeSkillPath]]));
  if (nestedSkillDiscoverySupported) {
    return plan;
  }

  const usedNames = new Set(
    sortedPaths
      .map((relativeSkillPath) => relativeSkillPath.split("/")[0])
      .filter((item) => item.length > 0)
  );
  for (const relativeSkillPath of sortedPaths) {
    if (!relativeSkillPath.includes("/")) {
      continue;
    }
    // An agent that only looks one level deep never finds the nested folder, so it gets the alias alone.
    const aliasName = nextVendorAliasName(relativeSkillPath, usedNames);
    usedNames.add(aliasName);
    plan.set(relativeSkillPath, [aliasName]);
  }
  return plan;
}

export async function planBundledSkillProjection(bundleSkillsPath, agent) {
  const skillSupport = await resolveAgentSkillSupport(agent);
  const discovered = await discoverBundledSkills(bundleSkillsPath);
  return buildSkillProjectionPlan(discovered, skillSupport.nestedDiscovery);
}

/** Groups a plan by the outermost folder an agent sees, because a skill inside another skill travels with it. */
function groupByOutermostSkill(projectionPlan) {
  const groups = [];
  for (const [skillPath, [projectedPath]] of projectionPlan) {
    const parent = groups.find((group) => projectedPath.startsWith(`${group.projectedPath}/`));
    if (parent) {
      parent.members.push({ skillPath, projectedPath });
    } else {
      groups.push({ skillPath, projectedPath, members: [{ skillPath, projectedPath }] });
    }
  }
  return groups;
}

/**
 * Prepares one agent's skills and returns, for each folder the agent gets, where its files are: the
 * bundle when the agent takes the skill as it is, or a rewritten copy under runtimeSkillsPath.
 */
export async function projectSkillsForAgent(bundleSkillsPath, runtimeSkillsPath, agent) {
  const skillSupport = await resolveAgentSkillSupport(agent);
  const agentId = typeof agent === "string" ? agent : agent?.id;
  const settings = await fs.readJson(path.join(path.dirname(bundleSkillsPath), "skill-settings.json")).catch(() => null);
  const projectionPlan = buildSkillProjectionPlan(await discoverBundledSkills(bundleSkillsPath), skillSupport.nestedDiscovery);
  const sentSkills = new Map([...projectionPlan].filter(([skillPath]) => isSkillSentToAgent(settings, skillPath, agentId)));
  const inFolder = (root, relativePath) => path.join(root, relativePath.split("/").join(path.sep));
  const optionsOf = (skillPath) => ({ invocation: getSkillSetting(settings, skillPath).invocation ?? null });

  await fs.remove(runtimeSkillsPath);
  await fs.ensureDir(runtimeSkillsPath);

  const skillFolders = await Promise.all(
    groupByOutermostSkill(sentSkills).map(async ({ skillPath, projectedPath, members }) => {
      const unchanged = await Promise.all(
        members.map((member) => isUnchangedProjection(inFolder(bundleSkillsPath, member.skillPath), skillSupport, optionsOf(member.skillPath)))
      );
      if (unchanged.every(Boolean)) {
        return { path: projectedPath, sharedPath: skillPath };
      }
      for (const member of members) {
        await materializeProjectedSkillDirectory(
          inFolder(bundleSkillsPath, member.skillPath),
          inFolder(runtimeSkillsPath, member.projectedPath),
          skillSupport,
          optionsOf(member.skillPath)
        );
      }
      return { path: projectedPath, sharedPath: null };
    })
  );
  await writeAgentSkillFolders(runtimeSkillsPath, skillFolders);

  return {
    skillsMethod: skillFolders.every((folder) => folder.sharedPath) ? "shared" : "generated-copy",
    projectionPlan
  };
}

export async function projectCommonFromBundle({ runtimeInternalRoot, bundleSkillsPath, bundleMcpPath }) {
  const commonRoot = path.join(runtimeInternalRoot, "common");
  await fs.ensureDir(commonRoot);
  const skillsMethod = await linkDirectoryProjection(bundleSkillsPath, path.join(commonRoot, "skills"));
  const mcpMethod = await linkFileProjection(bundleMcpPath, path.join(commonRoot, "mcp.json"));
  return { skillsMethod, mcpMethod };
}

export async function projectToolFromBundle({ tool, runtimeInternalRoot, bundleSkillsPath, bundleMcpPath, packRoot }) {
  const toolDist = path.join(runtimeInternalRoot, tool);
  await fs.ensureDir(toolDist);

  const skillsMethod = await linkDirectoryProjection(bundleSkillsPath, path.join(toolDist, "skills"));
  const mcpMethod = await linkFileProjection(bundleMcpPath, path.join(toolDist, "mcp.json"));

  const overrideSource = path.join(packRoot, "tool-overrides", tool);
  if (await fs.pathExists(overrideSource)) {
    await fs.copy(overrideSource, path.join(toolDist, "tool-overrides"));
  }

  return { skillsMethod, mcpMethod };
}
