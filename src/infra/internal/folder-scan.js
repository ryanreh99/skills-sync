// Finds skills and other files below a folder. Agents follow links in their own folders, so a scan of those does too; the
// generated runtime is read as it is.
import fs from "fs-extra";
import path from "node:path";
import { sortStrings } from "../../shared/text.js";
import { hashPathContent } from "./digest.js";

async function isFolder(entryPath, entry, followLinks) {
  if (!entry.isSymbolicLink() || !followLinks) {
    return entry.isDirectory();
  }
  try {
    return (await fs.stat(entryPath)).isDirectory();
  } catch (error) {
    // A link that leads nowhere, or in a circle, is no folder.
    if (["ENOENT", "ELOOP"].includes(error.code)) {
      return false;
    }
    throw error;
  }
}

/** Every folder from rootPath ("") down, as `{ path, files }`: the path with forward slashes, the files as Dirent objects. */
export async function listFolders(rootPath, { followLinks = false } = {}, relativePath = "", ancestors = []) {
  const absolutePath = path.join(rootPath, relativePath);
  const realPath = followLinks ? await fs.realpath(absolutePath) : absolutePath;
  if (ancestors.includes(realPath)) {
    return []; // A link back to a folder above it.
  }
  const files = [];
  const folders = [];
  for (const entry of await fs.readdir(absolutePath, { withFileTypes: true })) {
    if (await isFolder(path.join(absolutePath, entry.name), entry, followLinks)) {
      const next = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      folders.push(...(await listFolders(rootPath, { followLinks }, next, [...ancestors, realPath])));
    } else {
      files.push(entry);
    }
  }
  return [{ path: relativePath, files }, ...folders];
}

/** The folders below rootPath that hold a SKILL.md, a skill before those inside it. */
export async function listSkillFolders(rootPath, options) {
  const isSkill = (folder) => folder.path !== "" && folder.files.some((file) => file.isFile() && file.name === "SKILL.md");
  return sortStrings((await listFolders(rootPath, options)).filter(isSkill).map((folder) => folder.path));
}

/** The hash of a skill, or null when a link inside it leads nowhere: then it is installed, but there is nothing to compare. */
export async function hashSkillFolder(skillPath) {
  try {
    return await hashPathContent(skillPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}
