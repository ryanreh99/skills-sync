import fs from "fs-extra";
import path from "node:path";
import { readComputerSettings } from "./computer-settings.js";
import { expandTargetPath } from "./core.js";

// An agent counts as installed when skills-sync already manages it, or when the agent's own home
// directory (for example ~/.codex) holds a file the agent wrote. Files skills-sync leaves behind do
// not count: links it created, *.skills-sync-backup-* copies, and the empty config shells that
// `unlink` leaves (a 0-byte config.toml, `{ "mcpServers": {} }`). Otherwise every agent that
// skills-sync ever touched would look installed forever.
//
// An agent that was removed with `unlink --agents` counts as not installed, whatever its folder holds.

const MAX_SCAN_DEPTH = 3;
const MAX_SCAN_ENTRIES = 400;
const MAX_SHELL_BYTES = 4096;
const BACKUP_PATTERN = /\.skills-sync-backup-/i;

function isEmptyValue(value) {
  if (value === null || value === undefined || value === "") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((item) => isEmptyValue(item));
  }
  if (typeof value === "object") {
    return Object.values(value).every((item) => isEmptyValue(item));
  }
  return false;
}

async function isEmptyShellFile(filePath, size) {
  if (size === 0) {
    return true;
  }
  if (size > MAX_SHELL_BYTES) {
    return false;
  }
  const raw = await fs.readFile(filePath, "utf8").catch(() => null);
  if (raw === null) {
    return false;
  }
  const content = raw.trim();
  if (content.length === 0) {
    return true;
  }
  if (/\.json$/i.test(filePath)) {
    try {
      return isEmptyValue(JSON.parse(content));
    } catch {
      return false;
    }
  }
  return false;
}

async function findAgentWrittenFile(directory, depth, budget) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return false;
  }
  const subdirectories = [];
  for (const entry of entries) {
    budget.remaining -= 1;
    if (budget.remaining < 0) {
      // A directory this busy was not produced by skills-sync alone.
      return true;
    }
    const entryPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      subdirectories.push(entryPath);
      continue;
    }
    if (!entry.isFile() || BACKUP_PATTERN.test(entry.name)) {
      continue;
    }
    // A junction can surface as a plain entry on some platforms, so confirm with lstat.
    const stats = await fs.lstat(entryPath).catch(() => null);
    if (!stats || stats.isSymbolicLink()) {
      continue;
    }
    if (!(await isEmptyShellFile(entryPath, stats.size))) {
      return true;
    }
  }
  if (depth >= MAX_SCAN_DEPTH) {
    return false;
  }
  for (const subdirectory of subdirectories) {
    if (await findAgentWrittenFile(subdirectory, depth + 1, budget)) {
      return true;
    }
  }
  return false;
}

/**
 * @returns {Promise<{ installed: boolean, reason: string, homeDir: string | null }>}
 */
async function detectAgentInstall({ homeDirRaw, osName, managed = false }) {
  if (managed) {
    return { installed: true, reason: "already managed by skills-sync", homeDir: null };
  }
  if (typeof homeDirRaw !== "string" || homeDirRaw.trim().length === 0) {
    // Integrations without a detection path keep the previous always-sync behavior.
    return { installed: true, reason: "no detection path defined", homeDir: null };
  }
  const homeDir = expandTargetPath(homeDirRaw, osName);
  if (!(await fs.pathExists(homeDir))) {
    return { installed: false, reason: `${homeDir} does not exist`, homeDir };
  }
  const found = await findAgentWrittenFile(homeDir, 0, { remaining: MAX_SCAN_ENTRIES });
  return found
    ? { installed: true, reason: "agent files found", homeDir }
    : { installed: false, reason: `${homeDir} holds no files written by the agent`, homeDir };
}

/**
 * @returns {Promise<Map<string, { installed: boolean, leftOut: boolean, reason: string, homeDir: string | null }>>}
 */
export async function detectInstalledAgents({ integrations, targets, osName, stateBindings = [] }) {
  const managedTools = new Set(
    (Array.isArray(stateBindings) ? stateBindings : []).map((binding) => binding?.tool).filter(Boolean)
  );
  const { leftOutAgents } = await readComputerSettings();
  const results = new Map();
  for (const integration of Array.isArray(integrations) ? integrations : []) {
    const leftOut = leftOutAgents.includes(integration.id);
    const install = leftOut
      ? { installed: false, reason: "left out on this computer", homeDir: null }
      : await detectAgentInstall({
          homeDirRaw: targets?.[integration.id]?.homeDir ?? null,
          osName,
          managed: managedTools.has(integration.id)
        });
    results.set(integration.id, { ...install, leftOut });
  }
  return results;
}
