import fs from "fs-extra";

const RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function withRetries(maxAttempts, operation) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!RETRYABLE_CODES.has(error?.code) || attempt >= maxAttempts) {
        throw error;
      }
      await sleep(150 * attempt);
    }
  }
}

async function removeDirectory(targetPath) {
  await withRetries(6, () => fs.rm(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
}

function siblingPaths(targetPath) {
  return { next: `${targetPath}.next`, previous: `${targetPath}.previous` };
}

/**
 * Returns an empty folder beside targetPath to build into. Agents link into targetPath, so it has to
 * stay complete until a whole replacement exists; commitStagedDirectory then swaps the two.
 */
export async function prepareStagedDirectory(targetPath) {
  const { next, previous } = siblingPaths(targetPath);
  if (!(await fs.pathExists(targetPath)) && (await fs.pathExists(previous))) {
    // A run stopped between the two renames below, so the last complete copy is still set aside.
    await fs.rename(previous, targetPath);
  }
  await removeDirectory(next);
  await removeDirectory(previous);
  await fs.ensureDir(next);
  return next;
}

export async function commitStagedDirectory(targetPath, { rename = fs.rename } = {}) {
  const { next, previous } = siblingPaths(targetPath);
  let setAside = false;
  if (await fs.pathExists(targetPath)) {
    try {
      await withRetries(2, () => rename(targetPath, previous));
      setAside = true;
    } catch (error) {
      if (!RETRYABLE_CODES.has(error?.code)) {
        throw error;
      }
      // Windows refuses to rename a folder while a program holds anything inside it open, such as an
      // agent watching its skills. Deleting still works, and the replacement is already complete.
      await removeDirectory(targetPath);
    }
  }
  try {
    await withRetries(6, () => rename(next, targetPath));
  } catch (error) {
    if (setAside) {
      await fs.rename(previous, targetPath);
    }
    throw error;
  }
  // A leftover copy is harmless, and prepareStagedDirectory clears it on the next run.
  await removeDirectory(previous).catch(() => {});
}

export async function discardStagedDirectory(targetPath) {
  await removeDirectory(siblingPaths(targetPath).next).catch(() => {});
}
