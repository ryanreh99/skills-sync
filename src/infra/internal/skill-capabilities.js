import fs from "fs-extra";
import path from "node:path";
import { extractSkillSummary, extractSkillTitleFromMarkdown, isInsidePath, parseSimpleFrontmatter } from "./core.js";
import { isGitMetadata } from "./digest.js";
import { isManualOnlyMarkdown } from "./skill-invocation.js";
import { uniqueSorted } from "../../shared/text.js";

async function listTopLevelEntries(skillRoot) {
  const entries = await fs.readdir(skillRoot, { withFileTypes: true }).catch(() => []);
  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

function detectCapabilitiesFromEntries(entries) {
  const capabilities = ["instructions"];
  const names = new Set(entries.map((entry) => entry.name.toLowerCase()));

  if (names.has("scripts")) {
    capabilities.push("scripts");
  }
  if (names.has("references")) {
    capabilities.push("references");
  }
  if (names.has("assets")) {
    capabilities.push("assets");
  }
  if (names.has("helpers") || names.has("helper")) {
    capabilities.push("helpers");
  }

  return uniqueSorted(capabilities);
}

/** The first link below a folder that leads out of it, or null. The folder has to be a real path. */
export async function findLinkLeaving(realRoot, currentPath = realRoot) {
  for (const entry of await fs.readdir(currentPath, { withFileTypes: true })) {
    const entryPath = path.join(currentPath, entry.name);
    if (isGitMetadata(entryPath)) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      // A link to nothing has no real path, so it is judged by the place it names.
      const target = await fs
        .realpath(entryPath)
        .catch(async () => path.resolve(currentPath, await fs.readlink(entryPath)));
      if (!isInsidePath(realRoot, target)) {
        return entryPath;
      }
    } else if (entry.isDirectory()) {
      const found = await findLinkLeaving(realRoot, entryPath);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

/**
 * Refuses a skill that reaches outside its own folder. Agents read whatever a link leads to as part of
 * the skill, so a link could hand them any file the user can read. A git repository is not trusted to
 * place the skill folder itself either: with repoPath, the folder has to be inside the repository.
 */
async function assertStaysInside(skillRoot, { upstreamId, selectionPath, repoPath }) {
  const realRoot = await fs.realpath(skillRoot);
  const remedy = `To drop it, run 'profile remove-skill --upstream ${upstreamId} --path ${selectionPath}'.`;
  if (repoPath && !isInsidePath(await fs.realpath(repoPath), realRoot)) {
    throw new Error(`Skill '${selectionPath}' in upstream '${upstreamId}' is a link to a folder outside its repository. ${remedy}`);
  }
  const link = await findLinkLeaving(realRoot);
  if (link) {
    const relative = path.relative(realRoot, link).split(path.sep).join("/");
    throw new Error(
      `Skill '${selectionPath}' in upstream '${upstreamId}' has a link that points outside the skill folder: ` +
        `'${relative}' -> '${await fs.readlink(link)}'. ${remedy}`
    );
  }
}

/**
 * Checks a skill before anything reads or copies it. A skill its source no longer has is reported by
 * name, instead of a bare ENOENT on its SKILL.md.
 */
export async function assertSkillSource(skillRoot, { upstreamId, selectionPath, revision = null, repoPath = null }) {
  if (await fs.pathExists(path.join(skillRoot, "SKILL.md"))) {
    await assertStaysInside(skillRoot, { upstreamId, selectionPath, repoPath });
    return;
  }
  throw new Error(
    `Skill '${selectionPath}' was not found in upstream '${upstreamId}'${revision ? ` at revision ${revision.slice(0, 7)}` : ""}. ` +
      "It was moved or deleted at the source. " +
      `To drop it, run 'profile remove-skill --upstream ${upstreamId} --path ${selectionPath}'.` +
      (revision ? " To keep it, restore a lock that pins a revision that still has it (see 'workspace export --include-lock')." : "")
  );
}

export async function scanSkillDirectory(skillRoot) {
  const skillMdPath = path.join(skillRoot, "SKILL.md");
  const raw = await fs.readFile(skillMdPath, "utf8");
  const { frontmatter } = parseSimpleFrontmatter(raw);
  const entries = await listTopLevelEntries(skillRoot);
  const capabilities = detectCapabilitiesFromEntries(entries);
  if (Object.keys(frontmatter).length > 0) {
    capabilities.push("frontmatter");
  }
  if (isManualOnlyMarkdown(raw)) {
    capabilities.push("manualOnly");
  }

  return {
    title: extractSkillTitleFromMarkdown(raw, path.basename(skillRoot)),
    summary: await extractSkillSummary(skillMdPath),
    frontmatter,
    capabilities: uniqueSorted(capabilities),
    optionalEntries: entries
      .filter((entry) => entry.name !== "SKILL.md")
      .map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? "directory" : "file"
      }))
  };
}
