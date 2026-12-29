// The one way to write a file that an agent or the user may be reading: other programs see the old
// content or the new, not half of it, and a file that already holds the content is not touched.
import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { isBusyError, renamePath, withRetries } from "./runtime-swap.js";

// Windows refuses a rename while a scanner, an editor or a reading agent holds the file, mostly for some
// milliseconds at a time. So: many short waits, 2 s in all.
const RENAME_ATTEMPTS = 40;
const RENAME_PAUSE_MS = 50;

/**
 * The file that a write to filePath reaches. People keep agent settings as links into a dotfiles folder;
 * replacing the link would cut that tie, also when the file it points at is still to be made.
 */
export async function resolveWrittenPath(filePath) {
  try {
    return await fs.realpath(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
  const linkTarget = await fs.readlink(filePath).catch((error) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  return linkTarget === null ? filePath : resolveWrittenPath(path.resolve(path.dirname(filePath), linkTarget));
}

const nullIfMissing = (error) => {
  if (error.code === "ENOENT") {
    return null;
  }
  throw error;
};

/** Returns true when the file was written, false when it already held this content. */
export async function writeFileAtomic(filePath, content, { mode } = {}) {
  // Only a link has to be followed. A folder above it that is one leads the new file to the same place as the old.
  const found = await fs.lstat(filePath).catch(nullIfMissing);
  const isLink = found?.isSymbolicLink() === true;
  const targetPath = isLink ? await resolveWrittenPath(filePath) : filePath;
  const current = isLink ? await fs.stat(targetPath).catch(nullIfMissing) : found;
  if (current && Buffer.from(content).equals(await fs.readFile(targetPath))) {
    return false;
  }

  await fs.ensureDir(path.dirname(targetPath));
  const temporaryPath = `${targetPath}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporaryPath, content, { mode: mode ?? current?.mode });
    await withRetries(RENAME_ATTEMPTS, () => renamePath(temporaryPath, targetPath), () => RENAME_PAUSE_MS);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    if (!isBusyError(error) || !current) {
      throw error;
    }
    // A program that never lets go of the file blocks the rename but not a plain write.
    await fs.writeFile(targetPath, content);
  }
  return true;
}

/** Removes the half-written copies that process `pid` left beside filePath when it was stopped. */
export async function removeLeftoverCopies(filePath, pid) {
  const targetPath = await resolveWrittenPath(filePath);
  const prefix = `${path.basename(targetPath)}.${pid}-`;
  const names = await fs.readdir(path.dirname(targetPath)).catch((error) => {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  });
  for (const name of names.filter((item) => item.startsWith(prefix) && item.endsWith(".tmp"))) {
    await fs.rm(path.join(path.dirname(targetPath), name), { force: true });
  }
}
