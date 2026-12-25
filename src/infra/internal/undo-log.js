// Everything a sync changes goes through the table below. Each change is written to a log before it is
// made, together with what was there, so that a sync that fails can be taken back: right away, or by the
// next command when the process was stopped. Deleting the log is what makes a sync final.
import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { removeLeftoverCopies, resolveWrittenPath, writeFileAtomic } from "./atomic-file.js";
import { clearConfigCopies, editConfigCopy } from "./config-copy.js";
import {
  RUNTIME_INTERNAL_ROOT,
  SKILLS_SYNC_HOME,
  createDirectoryBinding,
  detectOsName,
  existsOrLink,
  logWarn,
  pathsEqual,
  resolveLinkTarget
} from "./core.js";
import { hashPathContent } from "./digest.js";
import {
  clearStagedDirectories,
  dropPreviousDirectory,
  removeLiveDirectory,
  renamePath,
  restorePreviousDirectory,
  swapStagedDirectory,
  withRetries
} from "./runtime-swap.js";
import { describeRunningCommand } from "./sync-lock.js";
import { CancelledError } from "../../shared/errors.js";

const LOG_PATH = path.join(SKILLS_SYNC_HOME, "unfinished-sync.jsonl");
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const HALF_COPY_ENDING = ".skills-sync-tmp"; // So that an agent never finds a skill with some of its files.

const MOVE_ATTEMPTS = 6; // Windows refuses a rename while a scanner or an agent reads the file. These wait 2 s in all.

const sha256 = (content) => crypto.createHash("sha256").update(content).digest("hex");

async function unlessMissing(operation, value = null) {
  try {
    return await operation;
  } catch (error) {
    if (error.code === "ENOENT") {
      return value;
    }
    throw error;
  }
}

const move = (from, to) => withRetries(MOVE_ATTEMPTS, () => renamePath(from, to));

/** The folders that have to be made for filePath, deepest first. */
async function listMissingParents(filePath) {
  const missing = [];
  for (let folder = path.dirname(filePath); !(await fs.pathExists(folder)); folder = path.dirname(folder)) {
    missing.push(folder);
  }
  return missing;
}

async function removeEmptyFolder(folder) {
  await fs.rmdir(folder).catch((error) => {
    // ENOTEMPTY: someone put a file there since, which is theirs to keep.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) {
      throw error;
    }
  });
}

async function saveFile(filePath) {
  const content = await unlessMissing(fs.readFile(filePath));
  return content === null ? {} : { before: content.toString("base64"), mode: (await fs.stat(filePath)).mode };
}

/** Puts the saved content back, unless another program wrote to the file after the change. */
async function restoreFile({ path: filePath, before, mode, after, bindings }) {
  const saved = before === undefined ? null : Buffer.from(before, "base64");
  const current = await unlessMissing(fs.readFile(filePath));
  if (current === null ? saved === null : saved !== null && current.equals(saved)) {
    return null;
  }
  if (current !== null && sha256(current) !== after) {
    if (!bindings) {
      return `${filePath} was changed by another program in the meantime, so it was left as it is.`;
    }
    // Agents write to their settings all the time, so only what this sync added is taken out again.
    const edited = await editConfigCopy(filePath, bindings);
    await writeFileAtomic(filePath, edited);
    return (
      `${filePath} was changed by another program in the meantime, so only the profile's entries were taken out. ` +
      "Run sync to add them again."
    );
  }
  await (saved === null ? fs.unlink(filePath) : writeFileAtomic(filePath, saved, { mode }));
  return null;
}

/**
 * One entry per kind of change. `record` returns what `undo` needs, before `make` does it. `undo` has to
 * work for a change that was never made, or that was undone already. It returns a sentence when the user
 * should know that it could not go all the way back.
 */
const CHANGES = {
  removeLink: {
    record: async ({ path: linkPath }) => ({ target: await resolveLinkTarget(linkPath) }),
    make: ({ path: linkPath }) => unlessMissing(fs.unlink(linkPath)),
    undo: async ({ path: linkPath, target }) => {
      if (target && !(await existsOrLink(linkPath))) {
        await createDirectoryBinding(target, linkPath, detectOsName());
      }
    }
  },
  removeFile: {
    record: ({ path: filePath }) => saveFile(filePath),
    make: ({ path: filePath }) => unlessMissing(fs.unlink(filePath)),
    undo: async (entry) => ((await existsOrLink(entry.path)) || entry.before === undefined ? null : restoreFile(entry))
  },
  removeFolder: {
    record: async () => ({}),
    make: ({ path: folder }) => removeEmptyFolder(folder),
    undo: ({ path: folder }) => fs.ensureDir(folder)
  },
  move: {
    record: async ({ to }) => ({ folders: await listMissingParents(to) }),
    make: async ({ path: from, to }) => {
      await fs.ensureDir(path.dirname(to));
      await move(from, to);
    },
    undo: async ({ path: from, to, folders }) => {
      if ((await existsOrLink(to)) && (await existsOrLink(from))) {
        return `${from} could not be put back, because a new file is there. The earlier one is ${to}.`;
      }
      await unlessMissing(move(to, from));
      await undoFolders(folders);
      return null;
    }
  },
  link: {
    record: async ({ path: linkPath }) => ({ folders: await listMissingParents(linkPath) }),
    make: async (step) => {
      step.method = await createDirectoryBinding(step.target, step.path, detectOsName());
    },
    undo: async ({ path: linkPath, target, folders }) => {
      const current = await resolveLinkTarget(linkPath);
      if (current && pathsEqual(current, target)) {
        await fs.unlink(linkPath);
      }
      await undoFolders(folders);
    }
  },
  write: {
    record: async ({ path: filePath, content }) => {
      const written = await resolveWrittenPath(filePath);
      return { path: written, ...(await saveFile(written)), after: sha256(content), folders: await listMissingParents(written) };
    },
    make: ({ path: filePath, content }) => writeFileAtomic(filePath, content),
    undo: async (entry) => {
      const note = await restoreFile(entry);
      await undoFolders(entry.folders);
      return note;
    }
  },
  copy: {
    record: async ({ path: copyPath }) => ({ folders: await listMissingParents(copyPath) }),
    make: async ({ from, path: copyPath }) => {
      await fs.copy(from, `${copyPath}${HALF_COPY_ENDING}`);
      await move(`${copyPath}${HALF_COPY_ENDING}`, copyPath);
    },
    undo: async ({ from, path: copyPath, folders }) => {
      await fs.rm(`${copyPath}${HALF_COPY_ENDING}`, { recursive: true, force: true });
      if (await existsOrLink(copyPath)) {
        // Between a stopped process and this one the user can have put something of their own there.
        const isTheCopy = (await fs.pathExists(from)) && (await hashPathContent(copyPath)) === (await hashPathContent(from));
        if (!isTheCopy) {
          return `${copyPath} was changed in the meantime, so it was left as it is.`;
        }
        await fs.rm(copyPath, { recursive: true, force: true });
      }
      await undoFolders(folders);
      return null;
    }
  },
  swapFolder: {
    record: async ({ path: folder }) => ({ existed: await fs.pathExists(folder) }),
    make: ({ path: folder }) => swapStagedDirectory(folder),
    undo: ({ path: folder, existed }) => (existed ? restorePreviousDirectory(folder) : removeLiveDirectory(folder))
  }
};

/** Makes the changes without a log, for a caller that has nothing to put back. */
export async function performChanges(changes) {
  for (const change of changes) {
    await CHANGES[change.kind].make(change);
  }
}

async function undoFolders(folders) {
  for (const folder of folders ?? []) {
    await removeEmptyFolder(folder);
  }
}

/** Takes the logged changes back, the last one first. Goes on after a failure, so that one stuck file does not keep the rest. */
async function undoAll(entries) {
  const failures = [];
  for (const entry of [...entries].reverse()) {
    try {
      if (!CHANGES[entry.kind]) {
        throw new Error(`this version of skills-sync does not know the change '${entry.kind}'. Upgrade it`);
      }
      const note = await CHANGES[entry.kind].undo(entry);
      if (note) {
        logWarn(note);
      }
    } catch (error) {
      failures.push(`  ${entry.path}: ${error.message}`);
    }
  }
  return failures;
}

function stuckMessage(failures) {
  return (
    `Not everything could be put back:\n${failures.join("\n")}\n` +
    `Close the programs that use these files and run the command again: it puts the rest back first.\n` +
    `What they held before is in ${LOG_PATH}. Delete that file to leave everything as it is now.`
  );
}

export async function hasUnfinishedSync() {
  return fs.pathExists(LOG_PATH);
}

function parseLog(text) {
  try {
    // The last line can be cut off. Its change was not made yet, because the log comes first.
    return text.split("\n").slice(0, -1).map((line) => JSON.parse(line));
  } catch (error) {
    throw new Error(
      `The log of a command that was stopped halfway is damaged: ${LOG_PATH} (${error.message}).\n` +
        "Each line in it names a file that may have changed. Check those, delete the log, then run sync."
    );
  }
}

/** Takes back what a stopped process left half done. The caller holds the sync lock, so no other process is at it. */
export async function recoverUnfinishedSync() {
  const text = await unlessMissing(fs.readFile(LOG_PATH, "utf8"));
  if (text !== null) {
    const [header, ...entries] = parseLog(text);
    // First, or a half-written copy would keep the folder that was made for it.
    for (const entry of entries.filter((item) => item.kind === "write")) {
      await removeLeftoverCopies(entry.path, header.pid);
    }
    const failures = await undoAll(entries);
    if (failures.length > 0) {
      throw new Error(`An earlier '${header.command}' was stopped halfway. ${stuckMessage(failures)}`);
    }
    await fs.unlink(LOG_PATH);
    if (entries.length > 0) {
      logWarn(`An earlier '${header.command}' was stopped halfway. What it had changed was put back.`);
    }
  }
  await clearStagedDirectories(RUNTIME_INTERNAL_ROOT);
  await clearConfigCopies();
}

/**
 * Calls work(make), where make(changes) performs an array of `{ kind, path, ... }` from the table above.
 * Either all of them last, or none.
 */
export async function runUndoable(work) {
  const entries = [];
  let stoppedBy = null;
  const onSignal = (signal) => {
    stoppedBy = signal;
  };

  const assertNotStopped = () => {
    if (stoppedBy) {
      throw new CancelledError(`Stopped by ${stoppedBy}.`);
    }
  };

  const make = async (changes) => {
    for (let index = 0; index < changes.length; ) {
      // Changes of one kind do not depend on each other, so one write to the log covers them.
      const { kind } = changes[index];
      let end = index;
      while (end < changes.length && changes[end].kind === kind) {
        end += 1;
      }
      const group = changes.slice(index, end);
      const recorded = [];
      for (const change of group) {
        // The log keeps a fingerprint of new content, not the content.
        recorded.push({ ...change, content: undefined, ...(await CHANGES[kind].record(change)) });
      }
      assertNotStopped();
      await fs.appendFile(LOG_PATH, recorded.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
      entries.push(...recorded);
      await performChanges(group);
      index = end;
    }
  };

  STOP_SIGNALS.forEach((signal) => process.on(signal, onSignal));
  try {
    const header = { command: describeRunningCommand(), pid: process.pid, startedAt: new Date().toISOString() };
    await fs.writeFile(LOG_PATH, `${JSON.stringify(header)}\n`, { mode: 0o600 });
    const result = await work(make);
    assertNotStopped();
    await fs.unlink(LOG_PATH);
    for (const entry of entries.filter((item) => item.kind === "swapFolder")) {
      await dropPreviousDirectory(entry.path);
    }
    return result;
  } catch (error) {
    const failures = await undoAll(entries);
    if (failures.length > 0) {
      error.message += `\n${stuckMessage(failures)}`;
      throw error;
    }
    await fs.rm(LOG_PATH, { force: true }).catch(() => {
      // The next command reads a log whose changes are undone already, and that does nothing.
    });
    if (entries.length > 0) {
      logWarn("The command did not finish, so everything it had changed was put back.");
    }
    throw error;
  } finally {
    STOP_SIGNALS.forEach((signal) => process.off(signal, onSignal));
  }
}
