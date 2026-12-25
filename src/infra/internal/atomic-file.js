// The one way to write a file that an agent or the user may be reading: other programs see the old
// content or the new, not half of it, and a file that already holds the content is not touched.
import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { isBusyError, withRetries } from "./runtime-swap.js";

const RENAME_ATTEMPTS = 6; // Windows refuses a rename for a moment while a scanner or editor holds the file.

/** Returns true when the file was written, false when it already held this content. */
export async function writeFileAtomic(filePath, content) {
  // People keep agent settings as links into a dotfiles folder; replacing the link would cut that tie.
  const targetPath = await fs.realpath(filePath).catch((error) => {
    if (error.code === "ENOENT") {
      return filePath;
    }
    throw error;
  });
  const current = await fs.stat(targetPath).catch((error) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (current && Buffer.from(content).equals(await fs.readFile(targetPath))) {
    return false;
  }

  await fs.ensureDir(path.dirname(targetPath));
  const temporaryPath = `${targetPath}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporaryPath, content, { mode: current?.mode });
    await withRetries(RENAME_ATTEMPTS, () => fs.rename(temporaryPath, targetPath));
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
