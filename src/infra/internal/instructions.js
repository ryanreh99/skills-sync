import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { existsOrLink, fileSha256, pathsEqual } from "./core.js";

/**
 * Global instructions surface.
 *
 * A pack may provide `instructions/AGENTS.md`. When present (and not blank) it is COPIED to each
 * supporting agent's global instruction file (e.g. ~/.codex/AGENTS.md, ~/.claude/CLAUDE.md).
 * Copies (not links) are used because Windows symlinks need elevation and Claude resolves
 * `@imports` relative to the file's own location.
 */

export const INSTRUCTIONS_DIR_NAME = "instructions";
export const INSTRUCTIONS_FILE_NAME = "AGENTS.md";
export const INSTRUCTIONS_BINDING_KIND = "instructions-file";
export const INSTRUCTIONS_BACKUP_MARKER = ".skills-sync-backup-";

export function getPackInstructionsPath(packRoot) {
  return path.join(packRoot, INSTRUCTIONS_DIR_NAME, INSTRUCTIONS_FILE_NAME);
}

export function getBundleInstructionsPath(runtimeInternalRoot) {
  return path.join(runtimeInternalRoot, "common", INSTRUCTIONS_DIR_NAME, INSTRUCTIONS_FILE_NAME);
}

function isBlank(content) {
  return String(content ?? "").trim().length === 0;
}

/**
 * Resolve the effective instructions file for a profile chain. Later packs (children) win.
 * Missing or whitespace-only files are treated as absent, so an empty seed is a no-op.
 *
 * @param {string[]} packRoots ordered base-first
 * @returns {Promise<null | { sourcePath: string, packRoot: string, hash: string, bytes: number }>}
 */
export async function resolveEffectiveInstructions(packRoots) {
  const roots = Array.isArray(packRoots) ? packRoots : [packRoots];
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    const candidate = getPackInstructionsPath(roots[index]);
    if (!(await fs.pathExists(candidate))) {
      continue;
    }
    const stats = await fs.stat(candidate);
    if (!stats.isFile()) {
      continue;
    }
    const content = await fs.readFile(candidate);
    if (isBlank(content.toString("utf8"))) {
      continue;
    }
    return {
      sourcePath: candidate,
      packRoot: roots[index],
      hash: await fileSha256(candidate),
      bytes: content.length
    };
  }
  return null;
}

/**
 * Copy the effective instructions file into the runtime bundle. Removes any stale bundle copy when
 * the profile has no instructions.
 */
export async function materializeBundleInstructions(effectiveInstructions, runtimeInternalRoot) {
  const bundlePath = getBundleInstructionsPath(runtimeInternalRoot);
  if (!effectiveInstructions) {
    await fs.remove(bundlePath);
    return null;
  }
  await fs.ensureDir(path.dirname(bundlePath));
  await fs.copyFile(effectiveInstructions.sourcePath, bundlePath);
  return bundlePath;
}

export async function readBundleInstructions(runtimeInternalRoot) {
  const bundlePath = getBundleInstructionsPath(runtimeInternalRoot);
  if (!(await fs.pathExists(bundlePath))) {
    return null;
  }
  const content = await fs.readFile(bundlePath);
  if (isBlank(content.toString("utf8"))) {
    return null;
  }
  return { sourcePath: bundlePath, content, hash: await fileSha256(bundlePath) };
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
  await fs.ensureDir(path.dirname(targetPath));
  // Remove a link first so we never write through a symlink into someone else's file.
  const stats = await fs.lstat(targetPath).catch(() => null);
  if (stats?.isSymbolicLink()) {
    await fs.remove(targetPath);
  }
  await fs.writeFile(targetPath, content);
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
  const hash = sha256Buffer(content);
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

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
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
        "Copy your edits into the pack's instructions/AGENTS.md, then re-run sync or remove the file manually."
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
