// Works out the next content of agent settings files on copies, so that every file is read and checked
// before the first one is written, and each one is then written once. Settings can hold secrets, so the
// copies of a command that is stopped are deleted by the next one.
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { SKILLS_SYNC_HOME, normalizePathForCompare, stableJsonStringify } from "./core.js";
import { removeManagedHookConfig } from "./hook-config.js";
import { removeManagedMcpConfig } from "./mcp-config.js";

const COPIES_ROOT = path.join(SKILLS_SYNC_HOME, "settings-copies");

/** Takes the entries of one binding out of the file at filePath. */
export function removeManagedEntries(binding, filePath, options = {}) {
  const remove = binding.kind === "config" ? removeManagedMcpConfig : removeManagedHookConfig;
  return remove({ ...binding, targetPath: filePath }, options);
}

export async function readIfPresent(filePath) {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Two texts can differ in layout only, and that is no reason to rewrite a file the user looks after. */
function holdsTheSame(filePath, before, after) {
  if (before === null || after === null) {
    return before === after;
  }
  if (before.equals(after)) {
    return true;
  }
  if (!filePath.endsWith(".json")) {
    return false;
  }
  const [left, right] = [before, after].map((content) => stableJsonStringify(JSON.parse(content.toString("utf8").replace(/^\uFEFF/, ""))));
  return left === right;
}

export async function clearConfigCopies(root = COPIES_ROOT) {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * Calls work(open), where open(path) returns the copy of a file; every call for the same file returns the
 * same copy. A preview holds no lock and must leave skills-sync's own folder alone, so its copies go elsewhere.
 */
export async function withConfigCopies(work, { isPreview = false } = {}) {
  const root = isPreview ? await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-settings-")) : COPIES_ROOT;
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const copies = new Map();

  const open = async (originalPath) => {
    const key = normalizePathForCompare(originalPath);
    if (!copies.has(key)) {
      const copyPath = path.join(root, String(copies.size), path.basename(originalPath));
      const before = await readIfPresent(originalPath);
      await fs.ensureDir(path.dirname(copyPath));
      if (before !== null) {
        await fs.writeFile(copyPath, before, { mode: 0o600 });
      }
      copies.set(key, {
        originalPath,
        path: copyPath,
        before,
        /** The new content, or null when the file can stay as it is. */
        readChange: async () => {
          const after = await readIfPresent(copyPath);
          return holdsTheSame(originalPath, before, after) ? null : after;
        },
        /** What went wrong, about the user's file and not about the copy. */
        explain: (error) => error.message.replaceAll(copyPath, originalPath)
      });
    }
    return copies.get(key);
  };

  try {
    return await work(open);
  } finally {
    await clearConfigCopies(root).catch(() => {
      // Nothing reads them any more, and the next command deletes what is left.
    });
  }
}

/** The content of filePath without the entries of these bindings. */
export async function editConfigCopy(filePath, bindings) {
  return withConfigCopies(async (open) => {
    const copy = await open(filePath);
    for (const binding of bindings) {
      await removeManagedEntries(binding, copy.path);
    }
    return fs.readFile(copy.path);
  });
}
