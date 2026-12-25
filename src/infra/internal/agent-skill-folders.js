import fs from "fs-extra";
import path from "node:path";
import { writeJsonFile } from "./core.js";

// Most agents take most skills exactly as they are, so the runtime holds one copy of those, in
// common/skills. An agent's own skills folder holds only what was rewritten for it, and this list,
// next to that folder, says where each skill the agent gets is.

function listPath(runtimeSkillsPath) {
  return `${runtimeSkillsPath}.json`;
}

function fromPosix(value) {
  return value.split("/").join(path.sep);
}

export function getSharedSkillsPath(runtimeRoot) {
  return path.join(runtimeRoot, "common", "skills");
}

export async function writeAgentSkillFolders(runtimeSkillsPath, folders) {
  await writeJsonFile(listPath(runtimeSkillsPath), {
    schemaVersion: 1,
    folders: [...folders].sort((left, right) => left.path.localeCompare(right.path))
  });
}

/** The folders an agent gets, as `{ path, sourcePath }`, with `path` relative to the agent's skills folder. */
export async function readAgentSkillFolders(runtimeRoot, runtimeSkillsPath) {
  const { folders } = await fs.readJson(listPath(runtimeSkillsPath));
  return folders.map((folder) => ({
    path: folder.path,
    sourcePath: folder.sharedPath
      ? path.join(getSharedSkillsPath(runtimeRoot), fromPosix(folder.sharedPath))
      : path.join(runtimeSkillsPath, fromPosix(folder.path))
  }));
}
