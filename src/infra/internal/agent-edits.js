import fs from "fs-extra";
import path from "node:path";
import { loadAgentIntegrations, resolveAgentRuntimePath } from "./agent-integrations.js";
import { getSharedSkillsPath, readAgentSkillFolders } from "./agent-skill-folders.js";
import { buildCommandProjection } from "./commands.js";
import {
  LOCAL_OVERRIDES_ROOT,
  detectOsName,
  existsOrLink,
  expandTargetPath,
  fileSha256,
  logInfo,
  logWarn,
  writeJsonFile
} from "./core.js";
import { planBundledSkillProjection } from "./skill-projection.js";

// Agents reach the generated runtime through links, so a skill edited or created inside an agent's
// folder is written into the runtime, which every build replaces. This module notices those files
// before the old runtime goes away and keeps them.

const MANIFEST_RELATIVE_PATH = path.join("common", "agent-files.json");
const HASH_CONCURRENCY = 16;
// Stands for every agent that links to the one shared copy of a skill.
const ALL_AGENTS = "all-agents";
// Files that tools write on their own; losing them loses nothing.
const IGNORED_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini", "__pycache__", "node_modules", ".git"]);

function pendingPath() {
  return path.join(LOCAL_OVERRIDES_ROOT, "state", "own-agent-files.json");
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function fromPosix(value) {
  return value.split("/").join(path.sep);
}

async function mapConcurrently(items, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(HASH_CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await worker(items[index]);
      }
    })
  );
  return results;
}

async function listFiles(rootPath, relative = "", found = []) {
  const entries = await fs.readdir(path.join(rootPath, relative), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name.toLowerCase()) || entry.name.endsWith(".pyc") || entry.isSymbolicLink()) {
      continue;
    }
    const next = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      await listFiles(rootPath, next, found);
    } else if (entry.isFile()) {
      found.push(toPosix(next));
    }
  }
  return found;
}

async function describeFiles(rootPath, describe) {
  const files = (await listFiles(rootPath)).sort((left, right) => left.localeCompare(right));
  const values = await mapConcurrently(files, (file) => describe(path.join(rootPath, fromPosix(file))));
  return Object.fromEntries(files.map((file, index) => [file, values[index]]));
}

// Size and time identify a written file well enough, and reading every file on each sync would not
// scale to profiles with hundreds of megabytes of assets.
async function fileStamp(filePath) {
  const stats = await fs.stat(filePath);
  return `${stats.size}:${Math.trunc(stats.mtimeMs)}`;
}

function agentSurfaces(integration) {
  return integration.commandKind === "unsupported" ? ["skills"] : ["skills", "commands"];
}

/** Records what the build wrote for each agent, so the next build can tell the user's changes apart. */
export async function writeAgentFilesManifest(runtimeRoot) {
  const agents = {};
  for (const integration of await loadAgentIntegrations()) {
    agents[integration.id] = {};
    for (const surface of agentSurfaces(integration)) {
      agents[integration.id][surface] = await describeFiles(resolveAgentRuntimePath(runtimeRoot, integration, surface), fileStamp);
    }
  }
  agents[ALL_AGENTS] = { skills: await describeFiles(getSharedSkillsPath(runtimeRoot), fileStamp) };
  await writeJsonFile(path.join(runtimeRoot, MANIFEST_RELATIVE_PATH), { schemaVersion: 1, agents });
}

/**
 * The expected files of a runtime without a manifest. Skills are compared with the bundle they were
 * copied from. Commands are rendered, and rendering changes between versions, so only the names count.
 */
async function deriveExpectedFiles(runtimeRoot, integration, surface, actualFiles) {
  if (surface === "commands") {
    const document = await fs.readJson(path.join(runtimeRoot, "common", "commands.json")).catch(() => null);
    const expected = {};
    for (const command of buildCommandProjection(document, integration).commands) {
      const files = command.type === "dir" ? command.files.map((file) => `${command.relativePath}/${file.relativePath}`) : [command.relativePath];
      for (const file of files) {
        expected[file] = actualFiles[file] ?? null;
      }
    }
    return expected;
  }

  const bundleSkillsPath = path.join(runtimeRoot, "common", "skills");
  if (!(await fs.pathExists(bundleSkillsPath))) {
    return actualFiles;
  }
  const expected = {};
  for (const [canonicalPath, projectedPaths] of (await planBundledSkillProjection(bundleSkillsPath, integration)).entries()) {
    const hashes = await describeFiles(path.join(bundleSkillsPath, fromPosix(canonicalPath)), fileSha256);
    // Runtimes from before the manifest held the nested folder next to its alias.
    for (const projectedPath of new Set([canonicalPath, ...projectedPaths])) {
      for (const [file, hash] of Object.entries(hashes)) {
        expected[`${projectedPath}/${file}`] = hash;
      }
    }
  }
  return expected;
}

/** Files under the live runtime's agent folders that the last build did not write. */
export async function findAgentEdits(runtimeRoot) {
  const manifest = await fs.readJson(path.join(runtimeRoot, MANIFEST_RELATIVE_PATH)).catch(() => null);
  const edits = [];
  const collect = (agent, surface, surfaceRoot, actual, expected) => {
    for (const [file, value] of Object.entries(actual)) {
      if (expected[file] !== value) {
        edits.push({ agent, surface, file, state: file in expected ? "changed" : "added", absolutePath: path.join(surfaceRoot, fromPosix(file)) });
      }
    }
  };
  for (const integration of await loadAgentIntegrations()) {
    for (const surface of agentSurfaces(integration)) {
      const surfaceRoot = resolveAgentRuntimePath(runtimeRoot, integration, surface);
      if (!(await fs.pathExists(surfaceRoot))) {
        continue;
      }
      const recorded = manifest?.agents?.[integration.id]?.[surface] ?? null;
      const actual = await describeFiles(surfaceRoot, recorded ? fileStamp : fileSha256);
      collect(integration.id, surface, surfaceRoot, actual, recorded ?? (await deriveExpectedFiles(runtimeRoot, integration, surface, actual)));
    }
  }
  // Runtimes whose agents each had their own copy recorded nothing here, and no agent linked to it.
  const shared = manifest?.agents?.[ALL_AGENTS]?.skills;
  if (shared) {
    const sharedRoot = getSharedSkillsPath(runtimeRoot);
    collect(ALL_AGENTS, "skills", sharedRoot, await describeFiles(sharedRoot, fileStamp), shared);
  }
  return edits;
}

/** The files a user created themselves: whole skills (a folder with a new SKILL.md) and new command files. */
function collectOwnItems(edits) {
  const own = [];
  for (const edit of edits.filter((item) => item.state === "added")) {
    if (edit.surface === "commands") {
      own.push({ agent: edit.agent, surface: "commands", name: edit.file, relativePath: edit.file });
    } else if (path.posix.basename(edit.file) === "SKILL.md" && edit.file.includes("/")) {
      const folder = path.posix.dirname(edit.file);
      own.push({ agent: edit.agent, surface: "skills", name: path.posix.basename(folder), relativePath: folder });
    }
  }
  return own;
}

/** One line per agent and skill, or command file, that holds changed files. */
export function describeAgentEdits(edits) {
  const groups = new Set(
    edits.map((edit) => `${edit.agent}: ${edit.surface === "skills" && edit.file.includes("/") ? path.posix.dirname(edit.file) : edit.file}`)
  );
  return [...groups].sort((left, right) => left.localeCompare(right));
}

/** Where the next runtime keeps the file that `edit` changed. The skill may have moved into or out of the shared copy. */
async function findNextFile(nextRoot, integration, edit) {
  if (edit.agent === ALL_AGENTS) {
    return path.join(getSharedSkillsPath(nextRoot), fromPosix(edit.file));
  }
  const surfaceRoot = resolveAgentRuntimePath(nextRoot, integration, edit.surface);
  if (edit.surface === "skills") {
    const folder = (await readAgentSkillFolders(nextRoot, surfaceRoot)).find((item) => edit.file.startsWith(`${item.path}/`));
    if (folder) {
      return path.join(folder.sourcePath, fromPosix(edit.file.slice(folder.path.length + 1)));
    }
  }
  return path.join(surfaceRoot, fromPosix(edit.file));
}

/**
 * Copies edited and added files out of the live runtime before nextRoot replaces it. A file that the
 * new runtime holds with the same content needs no copy. Skills and commands the user created are
 * noted for restoreOwnAgentFiles.
 */
export async function preserveAgentEdits(liveRoot, nextRoot) {
  if (!(await fs.pathExists(liveRoot))) {
    return null;
  }
  const integrationsById = new Map((await loadAgentIntegrations()).map((item) => [item.id, item]));
  const edits = [];
  for (const edit of await findAgentEdits(liveRoot)) {
    const nextFile = await findNextFile(nextRoot, integrationsById.get(edit.agent), edit);
    if (!(await fs.pathExists(nextFile)) || (await fileSha256(nextFile)) !== (await fileSha256(edit.absolutePath))) {
      edits.push(edit);
    }
  }
  if (edits.length === 0) {
    return null;
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const base = path.join(LOCAL_OVERRIDES_ROOT, "backups", `agent-edits-${stamp}`);
  let backupRoot = base;
  for (let suffix = 2; await fs.pathExists(backupRoot); suffix += 1) {
    backupRoot = `${base}-${suffix}`;
  }
  const backupPathOf = (item, relativePath) => path.join(backupRoot, item.agent, item.surface, fromPosix(relativePath));
  for (const edit of edits) {
    await fs.copy(edit.absolutePath, backupPathOf(edit, edit.file));
  }

  const own = collectOwnItems(edits).map((item) => ({ ...item, backupPath: backupPathOf(item, item.relativePath) }));
  if (own.length > 0) {
    const pending = await fs.readJson(pendingPath()).catch(() => ({ items: [] }));
    await writeJsonFile(pendingPath(), { schemaVersion: 1, items: [...(pending.items ?? []), ...own] });
  }

  const isOwn = (edit) =>
    own.some((item) => item.agent === edit.agent && item.surface === edit.surface && (edit.file === item.relativePath || edit.file.startsWith(`${item.relativePath}/`)));
  const changed = edits.filter((edit) => !isOwn(edit));
  if (changed.length > 0) {
    logWarn(
      `Files changed inside synced agent folders were replaced by the profile's version. Saved to ${backupRoot}:\n` +
        describeAgentEdits(changed).map((line) => `  ${line}`).join("\n") +
        "\nTo keep a change, make it in the skill's source."
    );
  }
  return { backupRoot, edits, own };
}

/** Puts skills and commands the user created back into the agent's folder, now as real files. */
export async function restoreOwnAgentFiles(effectiveTargets) {
  const document = await fs.readJson(pendingPath()).catch(() => null);
  const osName = detectOsName();
  for (const item of Array.isArray(document?.items) ? document.items : []) {
    const target = effectiveTargets[item.agent] ?? {};
    const rawRoot = item.surface === "commands" ? target.commandsDir : target.skillsDir;
    if (typeof rawRoot !== "string" || rawRoot.trim().length === 0 || !(await fs.pathExists(item.backupPath))) {
      continue;
    }
    const targetPath = path.join(expandTargetPath(rawRoot, osName), fromPosix(item.name));
    if (await existsOrLink(targetPath)) {
      logWarn(`Your own ${item.agent} ${item.surface === "commands" ? "command" : "skill"} '${item.name}' was saved to ${item.backupPath}, because ${targetPath} is taken.`);
      continue;
    }
    await fs.copy(item.backupPath, targetPath);
    logInfo(`Kept your own ${item.agent} ${item.surface === "commands" ? "command" : "skill"} '${item.name}' at ${targetPath}.`);
  }
  await fs.remove(pendingPath());
}

/** Moves a file the user edited out of the way of the managed copy and returns where it went. */
export async function setAsideEditedFile(filePath) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  let backupPath = `${filePath}.skills-sync-backup-${stamp}`;
  for (let suffix = 2; await fs.pathExists(backupPath); suffix += 1) {
    backupPath = `${filePath}.skills-sync-backup-${stamp}-${suffix}`;
  }
  await fs.move(filePath, backupPath);
  return backupPath;
}
