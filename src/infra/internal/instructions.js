// Puts a profile's global instructions into the runtime bundle and into each agent's own file, such as
// ~/.codex/AGENTS.md or ~/.claude/CLAUDE.md. They are copies, because Windows links need elevation and an
// agent resolves an `@path` line from the folder of the file it reads.
import fs from "fs-extra";
import path from "node:path";
import { writeFileAtomic } from "./atomic-file.js";
import { existsOrLink, fileSha256, pathsEqual } from "./core.js";
import { INSTRUCTIONS_DIR_NAME, INSTRUCTIONS_FILE_NAME, describeContent, readMarkdownLines } from "./instruction-files.js";

export { resolveEffectiveInstructions } from "./instruction-files.js";

export const INSTRUCTIONS_BINDING_KIND = "instructions-file";
export const INSTRUCTIONS_BACKUP_MARKER = ".skills-sync-backup-";

export function getPackInstructionsPath(packRoot) {
  return path.join(packRoot, INSTRUCTIONS_DIR_NAME, INSTRUCTIONS_FILE_NAME);
}

export function getBundleInstructionsPath(runtimeInternalRoot) {
  return path.join(runtimeInternalRoot, "common", INSTRUCTIONS_DIR_NAME, INSTRUCTIONS_FILE_NAME);
}

function getExpandedBundlePath(runtimeInternalRoot) {
  return path.join(runtimeInternalRoot, "common", INSTRUCTIONS_DIR_NAME, "expanded.md");
}

export function assertInstructionsResolved(instructions) {
  if (instructions?.problems.length > 0) {
    throw new Error(`The global instructions have lines that cannot be resolved:\n${instructions.problems.join("\n")}`);
  }
}

/** The text one agent gets: the kept `@path` lines if it follows them, or the enabled files in their place. */
export function selectInstructionsForAgent(instructions, agent) {
  return agent?.instructionsFollowsIncludes ? instructions : instructions.expanded;
}

/**
 * Writes the assembled instructions into the runtime bundle: AGENTS.md for the agents that follow `@path`
 * lines, and expanded.md for the others when their text differs.
 */
export async function materializeBundleInstructions(effectiveInstructions, runtimeInternalRoot) {
  assertInstructionsResolved(effectiveInstructions);
  const bundlePath = getBundleInstructionsPath(runtimeInternalRoot);
  const expandedPath = getExpandedBundlePath(runtimeInternalRoot);
  await fs.remove(expandedPath);
  if (!effectiveInstructions) {
    await fs.remove(bundlePath);
    return null;
  }
  await fs.outputFile(bundlePath, effectiveInstructions.content);
  if (effectiveInstructions.expanded.hash !== effectiveInstructions.hash) {
    await fs.outputFile(expandedPath, effectiveInstructions.expanded.content);
  }
  return bundlePath;
}

async function readBundleFile(sourcePath) {
  if (!(await fs.pathExists(sourcePath))) {
    return null;
  }
  const content = await fs.readFile(sourcePath);
  return content.toString("utf8").trim() === "" ? null : { sourcePath, ...describeContent(content) };
}

export async function readBundleInstructions(runtimeInternalRoot) {
  const kept = await readBundleFile(getBundleInstructionsPath(runtimeInternalRoot));
  return kept && { ...kept, expanded: (await readBundleFile(getExpandedBundlePath(runtimeInternalRoot))) ?? kept };
}

/**
 * The most bytes an agent's documentation allows for the instruction files it combines, or null when it names
 * no limit. The agent's own config can set another number.
 */
export async function readInstructionsLimit(agent, agentConfigPath) {
  const limit = agent.instructionsSizeLimit;
  if (!limit) {
    return null;
  }
  const config = (await fs.pathExists(agentConfigPath)) ? await fs.readFile(agentConfigPath, "utf8") : "";
  const topLevelKeys = config.split(/^\s*\[/m)[0];
  const own = topLevelKeys.match(new RegExp(`^\\s*${limit.setting}\\s*=\\s*([\\d_]+)`, "m"))?.[1];
  return own ? Number(own.replaceAll("_", "")) : limit.bytes;
}

export function describeOversizedInstructions(agent, bytes, limitBytes) {
  if (!limitBytes || bytes <= limitBytes) {
    return null;
  }
  return `The global instructions for ${agent.id} are ${bytes} bytes. ${agent.name} documents a limit of ${limitBytes} bytes ` +
    "for the instruction files it combines, and may leave out the rest. " +
    `Shorten them, or raise ${agent.instructionsSizeLimit.setting} in its config.`;
}

/** Tells which agents get an `@path` line that they do not follow, or null when there is none. */
export function describeUnfollowedIncludes(instructions, agents) {
  if (instructions.problems?.length > 0) {
    return null; // The lines at fault are reported on their own.
  }
  const others = agents.filter((agent) => !agent.instructionsFollowsIncludes).map((agent) => agent.id);
  const paths = [...readMarkdownLines(instructions.expanded.content.toString("utf8"))].flatMap(({ include }) => include ?? []);
  if (others.length === 0 || paths.length === 0) {
    return null;
  }
  const lines = [...new Set(paths)].map((item) => `@${item}`).join(", ");
  return `Not followed by ${others.join(", ")}: ${lines}. They get the line, not the file. ` +
    "To send them the text, run: skills-sync profile set-include <path> --enable";
}

function formatBackupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

export async function nextBackupPath(targetPath, date = new Date()) {
  const base = `${targetPath}${INSTRUCTIONS_BACKUP_MARKER}${formatBackupTimestamp(date)}`;
  let candidate = base;
  let suffix = 2;
  while (await existsOrLink(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

async function readTargetState(targetPath) {
  let stats;
  try {
    stats = await fs.lstat(targetPath);
  } catch {
    return { exists: false, hash: null };
  }
  if (stats.isDirectory()) {
    throw new Error(
      "Refusing to replace an unmanaged existing target: expected an instructions file but found a directory.\n" +
        "Remediation:\n" +
        " - Move or remove the existing directory manually.\n" +
        " - Re-run sync."
    );
  }
  if (stats.isSymbolicLink() && !(await fs.pathExists(targetPath))) {
    // Dangling link: treat as an unmanaged entry that must be backed up, with no readable content.
    return { exists: true, hash: null, dangling: true };
  }
  return { exists: true, hash: await fileSha256(targetPath) };
}

async function writeTargetFile(targetPath, content) {
  // Remove a link first so we never write through a symlink into someone else's file.
  const stats = await fs.lstat(targetPath).catch(() => null);
  if (stats?.isSymbolicLink()) {
    await fs.remove(targetPath);
  }
  await writeFileAtomic(targetPath, content);
}

/**
 * Apply the managed instructions copy to one agent target.
 *
 * Cases:
 * - target missing -> create.
 * - target identical to source -> adopt without backup (unlink leaves it in place unless we created it).
 * - target managed by us (hash matches previous binding) -> overwrite in place.
 * - target unmanaged, or managed but edited by hand (drift) -> rename to
 *   `<target>.skills-sync-backup-<timestamp>` and write the managed copy.
 *
 * @returns {Promise<{
 *   action: "create" | "no-change" | "update" | "backup-replace",
 *   wouldWrite: boolean,
 *   method: "copy",
 *   hash: string,
 *   backupPath: string | null,
 *   createdBackupPath: string | null,
 *   adopted: boolean,
 *   drifted: boolean
 * }>}
 */
export async function applyManagedInstructionsFile({
  sourceContent,
  targetPath,
  previousBinding = null,
  dryRun = false,
  now = new Date()
}) {
  const content = Buffer.isBuffer(sourceContent) ? sourceContent : Buffer.from(String(sourceContent ?? ""), "utf8");
  const { hash } = describeContent(content);
  const target = await readTargetState(targetPath);
  const managed = Boolean(
    previousBinding &&
      previousBinding.kind === INSTRUCTIONS_BINDING_KIND &&
      typeof previousBinding.targetPath === "string" &&
      pathsEqual(previousBinding.targetPath, targetPath)
  );
  const previousBackupPath = managed && typeof previousBinding.backupPath === "string" ? previousBinding.backupPath : null;
  const previousAdopted = managed && previousBinding.adopted === true;

  const result = {
    action: "no-change",
    wouldWrite: false,
    method: "copy",
    hash,
    backupPath: previousBackupPath,
    createdBackupPath: null,
    adopted: previousAdopted,
    drifted: false
  };

  if (!target.exists) {
    result.action = "create";
    result.wouldWrite = true;
    if (!dryRun) {
      await writeTargetFile(targetPath, content);
    }
    return result;
  }

  if (target.hash === hash) {
    if (!managed) {
      result.adopted = true;
    }
    return result;
  }

  if (managed && target.hash !== null && target.hash === previousBinding.hash) {
    result.action = "update";
    result.wouldWrite = true;
    if (!dryRun) {
      await writeTargetFile(targetPath, content);
    }
    return result;
  }

  // Unmanaged content, or a managed file that was edited by hand since the last sync.
  result.action = "backup-replace";
  result.wouldWrite = true;
  result.drifted = managed;
  const backupPath = await nextBackupPath(targetPath, now);
  result.createdBackupPath = backupPath;
  if (!managed) {
    result.backupPath = backupPath;
    result.adopted = false;
  }
  if (!dryRun) {
    await fs.move(targetPath, backupPath, { overwrite: false });
    await writeTargetFile(targetPath, content);
  }
  return result;
}

/**
 * Inspect a managed instructions binding against the filesystem.
 * @returns {Promise<"in-sync" | "missing" | "drifted">}
 */
export async function inspectInstructionsBinding(binding) {
  if (!(await existsOrLink(binding.targetPath))) {
    return "missing";
  }
  if (!(await fs.pathExists(binding.targetPath))) {
    return "drifted";
  }
  const hash = await fileSha256(binding.targetPath);
  return binding.hash && hash === binding.hash ? "in-sync" : "drifted";
}

/**
 * Remove a managed instructions file and restore the pre-sync backup when one was taken.
 * Throws when the target was edited after sync so the caller keeps the binding (no data loss).
 */
export async function removeManagedInstructionsFile(binding, options = {}) {
  const { dryRun = false } = options;
  const backupPath = typeof binding.backupPath === "string" && binding.backupPath.length > 0 ? binding.backupPath : null;
  const backupExists = backupPath ? await existsOrLink(backupPath) : false;
  const status = await inspectInstructionsBinding(binding);

  if (status === "drifted") {
    throw new Error(
      "Managed instructions file was edited after sync; leaving it in place. " +
        "Copy your edits into the pack's instructions/ folder, then re-run sync or remove the file manually."
    );
  }

  let removed = false;
  let restoredBackup = false;
  if (status === "in-sync") {
    if (backupExists) {
      if (!dryRun) {
        await fs.remove(binding.targetPath);
        await fs.move(backupPath, binding.targetPath, { overwrite: false });
      }
      removed = true;
      restoredBackup = true;
    } else if (binding.adopted === true) {
      // The file pre-dated skills-sync with identical content; leave the user's file untouched.
      removed = true;
    } else {
      if (!dryRun) {
        await fs.remove(binding.targetPath);
      }
      removed = true;
    }
  } else if (status === "missing" && backupExists) {
    if (!dryRun) {
      await fs.move(backupPath, binding.targetPath, { overwrite: false });
    }
    removed = true;
    restoredBackup = true;
  }
  return { removed, restoredBackup, backupPath: restoredBackup ? backupPath : null };
}
