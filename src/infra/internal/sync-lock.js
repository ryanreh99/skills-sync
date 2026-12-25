// One command at a time may change the generated runtime and the agents' files. The lock is a folder,
// because making one either works or fails at once, and a file in it names the process that holds it.
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { SKILLS_SYNC_HOME, logInfo } from "./core.js";
import { isBusyError } from "./runtime-swap.js";

const LOCK_PATH = path.join(SKILLS_SYNC_HOME, "sync.lock");
const LOCK_WAIT_MS = 10_000; // A normal sync takes 1 to 3 s.
const LOCK_POLL_MS = 100;
const LOCK_NOTICE_MS = 1_000; // Below this, a wait is not worth a line.
const UNSIGNED_LOCK_MS = 5_000; // A holder signs the folder right after making it, so an older one was abandoned.

let isHeldHere = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Handles the expected codes of a file operation and passes every other error on. */
const onCode = (codes, value) => (error) => {
  if (codes.includes(error.code)) {
    return value;
  }
  throw error;
};

/** The first two words, because options can hold secrets. */
export function describeRunningCommand() {
  const words = process.argv.slice(2);
  const firstOption = words.findIndex((word) => word.startsWith("-"));
  return words.slice(0, firstOption === -1 ? 2 : Math.min(firstOption, 2)).join(" ") || "shell";
}

/** Returns null for a folder nobody signed, and a holder without a pid when the signature is unreadable. */
async function readHolder() {
  // EPERM: Windows is still deleting the folder of a holder that just finished.
  const [name] = await fs.readdir(LOCK_PATH).catch(onCode(["ENOENT", "EPERM", "EBUSY"], []));
  if (!name) {
    return null;
  }
  const file = path.join(LOCK_PATH, name);
  const text = await fs.readFile(file, "utf8").catch(onCode(["ENOENT", "EPERM", "EBUSY"], ""));
  try {
    return { file, ...JSON.parse(text) };
  } catch {
    return { file }; // Half written: by a holder that is signing right now, or by one that was stopped while it did.
  }
}

async function isAbandoned(holder) {
  if (!holder?.pid) {
    const stats = await fs.stat(LOCK_PATH).catch(onCode(["ENOENT", "EPERM"], null));
    return stats !== null && Date.now() - stats.mtimeMs > UNSIGNED_LOCK_MS;
  }
  if (holder.pid === process.pid) {
    return !isHeldHere;
  }
  if (Date.parse(holder.startedAt) < Date.now() - os.uptime() * 1000) {
    return true; // The machine restarted since, so another program may have the number now.
  }
  try {
    process.kill(holder.pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH"; // EPERM means that it runs, as another user.
  }
}

/**
 * Two waiting commands can both get here, so only the dead holder's own file is deleted, and rmdir spares a
 * folder that is signed again.
 */
async function removeAbandonedLock(holder) {
  if (holder) {
    await fs.unlink(holder.file).catch(onCode(["ENOENT"]));
  }
  return fs.rmdir(LOCK_PATH).then(() => true, onCode(["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM", "EBUSY"], false));
}

async function tryLock() {
  const signature = path.join(LOCK_PATH, `${process.pid}.json`);
  const holder = { pid: process.pid, command: describeRunningCommand(), startedAt: new Date().toISOString() };
  await fs.mkdir(LOCK_PATH);
  try {
    await fs.writeFile(signature, JSON.stringify(holder));
  } catch (error) {
    await fs.rm(signature, { force: true });
    await fs.rmdir(LOCK_PATH).catch(onCode(["ENOENT", "ENOTEMPTY"]));
    throw error;
  }
}

async function releaseLock() {
  try {
    await fs.unlink(path.join(LOCK_PATH, `${process.pid}.json`));
    await fs.rmdir(LOCK_PATH);
  } catch {
    // The work is done, and the next command clears the lock of a process that has ended.
  }
}

function busyError(holder) {
  const who = holder?.pid
    ? `: '${holder.command}', process ${holder.pid}, started ${new Date(holder.startedAt).toLocaleString()}`
    : "";
  return new Error(
    `Another skills-sync command is still running${who}.\n` +
      `Run this one again when that one is done. If it is not running any more, delete ${LOCK_PATH} first.`
  );
}

async function takeLock(waitMs) {
  const startedAt = Date.now();
  for (let isAnnounced = false; ; ) {
    try {
      return await tryLock();
    } catch (error) {
      // ENOENT: another command took the unsigned folder for an abandoned one, and removed it.
      if (error.code !== "EEXIST" && error.code !== "ENOENT" && !isBusyError(error)) {
        throw error;
      }
      const holder = await readHolder();
      if ((await isAbandoned(holder)) && (await removeAbandonedLock(holder))) {
        continue;
      }
      const waited = Date.now() - startedAt;
      if (waited >= waitMs) {
        throw error.code === "EEXIST" ? busyError(holder) : error;
      }
      if (!isAnnounced && holder?.pid && waited >= LOCK_NOTICE_MS) {
        logInfo(`Waiting for '${holder.command}' (process ${holder.pid}) to finish.`);
        isAnnounced = true;
      }
      await sleep(LOCK_POLL_MS);
    }
  }
}

/** Runs work() while no other skills-sync command changes the runtime or the agents' files. */
export async function withSyncLock(work, { waitMs = LOCK_WAIT_MS } = {}) {
  const isNewHome = !(await fs.pathExists(SKILLS_SYNC_HOME));
  await fs.ensureDir(SKILLS_SYNC_HOME);
  await takeLock(waitMs);
  isHeldHere = true;
  try {
    return await work();
  } finally {
    isHeldHere = false;
    await releaseLock();
    if (isNewHome) {
      await fs.rmdir(SKILLS_SYNC_HOME).catch(onCode(["ENOENT", "ENOTEMPTY"]));
    }
  }
}
