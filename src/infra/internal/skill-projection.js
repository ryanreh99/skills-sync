// Turns the bundle's skills into what one agent gets. An agent that takes a skill as it is uses the bundle's copy; only a
// skill that has to change, for a feature the agent lacks or a setting it writes differently, is written for that agent.
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { parseSimpleFrontmatter } from "../../shared/frontmatter.js";
import { sortStrings } from "../../shared/text.js";
import { writeAgentSkillFolders } from "./agent-skill-folders.js";
import { readJsonFile } from "./core.js";
import { isGitMetadata } from "./digest.js";
import { hashSkillFolder, listSkillFolders } from "./folder-scan.js";
import { applySkillInvocation, isManualOnlyMarkdown } from "./skill-invocation.js";
import { getSkillSetting, isSkillSentToAgent } from "./skill-settings.js";

// The folders of a skill that not every agent reads, with the feature in `support.skills` that says so.
const OPTIONAL_FOLDERS = { scripts: "scripts", assets: "assets", references: "references", helpers: "helpers", helper: "helpers" };

function isKept(entryName, support) {
  const feature = OPTIONAL_FOLDERS[entryName.toLowerCase()];
  return !isGitMetadata(entryName) && (!feature || support[feature]);
}

function stripFrontmatter(markdown) {
  const { frontmatter, bodyLines } = parseSimpleFrontmatter(markdown);
  if (Object.keys(frontmatter).length === 0) {
    return markdown;
  }
  const body = bodyLines.join("\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  return body ? `${body}\n` : "";
}

async function writeSkill(sourcePath, targetPath, support, { invocation }) {
  await fs.remove(targetPath);
  await fs.ensureDir(targetPath);
  for (const name of (await fs.readdir(sourcePath)).filter((entryName) => isKept(entryName, support))) {
    await fs.copy(path.join(sourcePath, name), path.join(targetPath, name));
  }
  const markdownPath = path.join(targetPath, "SKILL.md");
  if (!support.frontmatter) {
    await fs.writeFile(markdownPath, stripFrontmatter(await fs.readFile(markdownPath, "utf8")), "utf8");
  }
  await applySkillInvocation(targetPath, { manualOnly: support.manualOnly, invocation });
}

/** True when an agent's copy of a skill holds exactly the source's files, so nothing has to be written to know it. */
async function isTakenAsIs(sourcePath, support, { invocation }) {
  if (invocation || !support.frontmatter) {
    return false;
  }
  const names = await fs.readdir(sourcePath);
  if (!names.every((name) => isGitMetadata(name) || isKept(name, support))) {
    return false;
  }
  if (support.manualOnly !== "openai-yaml" || !names.includes("SKILL.md")) {
    return true;
  }
  // A skill that marks itself manual-only gets that rule translated.
  return !isManualOnlyMarkdown(await fs.readFile(path.join(sourcePath, "SKILL.md"), "utf8"));
}

async function hashWrittenSkill(sourcePath, support, options) {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-expected-skill-"));
  try {
    const targetPath = path.join(temporaryRoot, "skill");
    await writeSkill(sourcePath, targetPath, support, options);
    return await hashSkillFolder(targetPath);
  } finally {
    await fs.remove(temporaryRoot);
  }
}

/** Returns a function that gives the hash of a skill as one agent gets it. It remembers what it computed. */
export function createSkillHasher(settings) {
  const hashes = new Map();
  return async (name, sourcePath, agent) => {
    const options = readOptions(settings, name);
    const support = agent.support.skills;
    // Most agents take a skill as it is, so one hash of the source answers for all of them.
    const [key, computeHash] = (await isTakenAsIs(sourcePath, support, options))
      ? [sourcePath, () => hashSkillFolder(sourcePath)]
      : [`${agent.id}::${name}`, () => hashWrittenSkill(sourcePath, support, options)];
    if (!hashes.has(key)) {
      hashes.set(key, await computeHash());
    }
    return hashes.get(key);
  };
}

function readOptions(settings, name) {
  return { invocation: getSkillSetting(settings, name).invocation ?? null };
}

/**
 * Skill -> the folders in which the agent gets it, relative to its skills folder. An agent that only looks one level deep
 * never finds a nested folder, so there it is called vendor__<group>__<name>.
 */
export function buildSkillProjectionPlan(skillPaths, nestedDiscovery) {
  const paths = sortStrings(new Set(skillPaths));
  const usedNames = new Set(paths.map((skillPath) => skillPath.split("/")[0]));
  const chooseName = (skillPath) => {
    if (nestedDiscovery || !skillPath.includes("/")) {
      return skillPath;
    }
    const alias = `vendor__${skillPath.replaceAll("/", "__")}`;
    let name = alias;
    for (let suffix = 2; usedNames.has(name); suffix += 1) {
      name = `${alias}__${suffix}`;
    }
    usedNames.add(name);
    return name;
  };
  return new Map(paths.map((skillPath) => [skillPath, [chooseName(skillPath)]]));
}

export async function planBundledSkillProjection(bundleSkillsPath, agent) {
  return buildSkillProjectionPlan(await listSkillFolders(bundleSkillsPath), agent.support.skills.nestedDiscovery);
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
 * Prepares one agent's skills and notes, for each folder the agent gets, where its files are: the bundle
 * when the agent takes the skill as it is, or a rewritten copy under runtimeSkillsPath. Returns "shared"
 * when nothing had to be rewritten. The bundle's skill folders are looked up when the caller does not pass them.
 */
export async function projectSkillsForAgent(bundleSkillsPath, runtimeSkillsPath, agent, skillPaths = null) {
  const support = agent.support.skills;
  const settings = await readJsonFile(path.join(path.dirname(bundleSkillsPath), "skill-settings.json"));
  const plan = buildSkillProjectionPlan(skillPaths ?? (await listSkillFolders(bundleSkillsPath)), support.nestedDiscovery);
  const sentSkills = [...plan].filter(([skillPath]) => isSkillSentToAgent(settings, skillPath, agent.id));

  await fs.remove(runtimeSkillsPath);
  await fs.ensureDir(runtimeSkillsPath);
  const skillFolders = await Promise.all(
    groupByOutermostSkill(sentSkills).map(async ({ skillPath, projectedPath, members }) => {
      const sources = members.map((member) => ({
        sourcePath: path.join(bundleSkillsPath, member.skillPath),
        targetPath: path.join(runtimeSkillsPath, member.projectedPath),
        options: readOptions(settings, member.skillPath)
      }));
      const taken = await Promise.all(sources.map(({ sourcePath, options }) => isTakenAsIs(sourcePath, support, options)));
      if (taken.every(Boolean)) {
        return { path: projectedPath, sharedPath: skillPath };
      }
      for (const { sourcePath, targetPath, options } of sources) {
        await writeSkill(sourcePath, targetPath, support, options);
      }
      return { path: projectedPath, sharedPath: null };
    })
  );
  await writeAgentSkillFolders(runtimeSkillsPath, skillFolders);
  return skillFolders.every((folder) => folder.sharedPath) ? "shared" : "generated-copy";
}
