import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";

// Enough to keep a disk busy without opening a whole skill tree at once.
const READ_BATCH_SIZE = 32;

// A skill imported from a repository root sits next to that repository's git metadata, which is not
// skill content and changes on every fetch.
export function isGitMetadata(entryPath) {
  return path.basename(entryPath) === ".git";
}

async function listHashEntries(targetPath, relative = "", entries = []) {
  entries.push({ type: "dir", relative });
  const children = (await fs.readdir(targetPath, { withFileTypes: true }))
    .filter((child) => !isGitMetadata(child.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const child of children) {
    const childPath = path.join(targetPath, child.name);
    const childRelative = relative ? `${relative}/${child.name}` : child.name;
    const isDirectory = child.isSymbolicLink() ? (await fs.stat(childPath)).isDirectory() : child.isDirectory();
    if (isDirectory) {
      await listHashEntries(childPath, childRelative, entries);
    } else {
      entries.push({ type: "file", relative: childRelative, absolute: childPath });
    }
  }
  return entries;
}

export async function hashPathContent(targetPath) {
  const hash = crypto.createHash("sha256");
  const entries = (await fs.stat(targetPath)).isDirectory()
    ? await listHashEntries(targetPath)
    : [{ type: "file", relative: "", absolute: targetPath }];

  for (let start = 0; start < entries.length; start += READ_BATCH_SIZE) {
    const batch = entries.slice(start, start + READ_BATCH_SIZE);
    const contents = await Promise.all(batch.map((entry) => (entry.type === "file" ? fs.readFile(entry.absolute) : null)));
    batch.forEach((entry, index) => {
      hash.update(`${entry.type}:${entry.relative}\n`);
      if (entry.type === "file") {
        hash.update(contents[index]);
      }
    });
  }
  return hash.digest("hex");
}
