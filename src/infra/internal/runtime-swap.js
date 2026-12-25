// Replaces the generated runtime as a whole. Agents link into it, so the live folder stays complete until
// a finished replacement stands beside it, and the earlier one stays beside it until the sync is done.
import nodeFs from "node:fs/promises";
import fs from "fs-extra";

const RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Windows reports a file or folder that another program holds open with one of these. */
export function isBusyError(error) {
  return RETRYABLE_CODES.has(error?.code);
}

const longerEachTime = (attempt) => 150 * attempt;

/** Repeats an operation that fails because something is busy. pauseMs(attempt) is the wait after each attempt. */
export async function withRetries(maxAttempts, operation, pauseMs = longerEachTime) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isBusyError(error) || attempt >= maxAttempts) {
        throw error;
      }
      await sleep(pauseMs(attempt));
    }
  }
}

/** fs-extra repeats a refused rename for up to a minute on Windows, which callers here have a better answer to. */
export async function renamePath(fromPath, toPath) {
  await nodeFs.rename(fromPath, toPath);
}

async function removeDirectory(targetPath) {
  await withRetries(6, () => fs.rm(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
}

function siblingPaths(targetPath) {
  return { next: `${targetPath}.next`, previous: `${targetPath}.previous`, copying: `${targetPath}.previous.tmp` };
}

/** Clears what a process that was stopped left beside targetPath. */
export async function clearStagedDirectories(targetPath) {
  const { next, previous, copying } = siblingPaths(targetPath);
  if (!(await fs.pathExists(targetPath)) && (await fs.pathExists(previous))) {
    // It stopped between the two renames below, so the last complete copy is still set aside.
    await renamePath(previous, targetPath);
  }
  for (const leftover of [next, previous, copying]) {
    await removeDirectory(leftover);
  }
}

/** Returns an empty folder beside targetPath to build into; swapStagedDirectory then puts it in place. */
export async function prepareStagedDirectory(targetPath) {
  await clearStagedDirectories(targetPath);
  const { next } = siblingPaths(targetPath);
  await fs.ensureDir(next);
  return next;
}

/** Whatever goes wrong in here, restorePreviousDirectory brings the earlier folder back. */
export async function swapStagedDirectory(targetPath, { rename = renamePath } = {}) {
  const { next, previous, copying } = siblingPaths(targetPath);
  if (await fs.pathExists(targetPath)) {
    try {
      await withRetries(2, () => rename(targetPath, previous));
    } catch (error) {
      if (!isBusyError(error)) {
        throw error;
      }
      // Windows refuses to rename a folder while a program holds anything inside it open, such as an
      // agent watching its skills. Copying and deleting still work, and a copy keeps the file times there.
      await fs.copy(targetPath, copying);
      await rename(copying, previous);
      await removeDirectory(targetPath);
    }
  }
  await withRetries(6, () => rename(next, targetPath));
}

/** Puts the folder that swapStagedDirectory set aside back. Without one, the live folder was never touched. */
export async function restorePreviousDirectory(targetPath) {
  const { previous } = siblingPaths(targetPath);
  if (await fs.pathExists(previous)) {
    await removeDirectory(targetPath);
    await withRetries(6, () => renamePath(previous, targetPath));
  }
}

export async function removeLiveDirectory(targetPath) {
  await removeDirectory(targetPath);
}

export async function dropPreviousDirectory(targetPath) {
  await removeDirectory(siblingPaths(targetPath).previous).catch(() => {
    // A leftover copy is harmless, and the next run clears it.
  });
}

/** Replaces a folder in one go, for a caller that has nothing else to put back. */
export async function commitStagedDirectory(targetPath, options) {
  try {
    await swapStagedDirectory(targetPath, options);
  } catch (error) {
    await restorePreviousDirectory(targetPath);
    throw error;
  }
  await dropPreviousDirectory(targetPath);
}

export async function discardStagedDirectory(targetPath) {
  await removeDirectory(siblingPaths(targetPath).next).catch(() => {
    // Nothing reads an unfinished build, and the next run clears it.
  });
}
