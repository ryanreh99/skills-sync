// What was chosen for this computer only: the agents that sync leaves out, and the backup file it keeps up to
// date. It is beside the record of installed links, in the folder that git and exports leave out.
import fs from "fs-extra";
import path from "node:path";
import { LOCAL_OVERRIDES_ROOT } from "./core.js";

const SCHEMA_VERSION = 1;

export const COMPUTER_SETTINGS_PATH = path.join(LOCAL_OVERRIDES_ROOT, "state", "computer.json");

function assertSettings(settings) {
  const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
  const isBackup = (value) => value && typeof value.path === "string" && typeof value.push === "boolean";
  if (!settings || typeof settings !== "object" || !Number.isInteger(settings.schemaVersion)) {
    throw new Error("it has no schemaVersion");
  }
  if (settings.schemaVersion > SCHEMA_VERSION) {
    throw new Error("it was written by a newer skills-sync. Upgrade with 'npm install -g @ryanreh99/skills-sync'");
  }
  if ((settings.leftOutAgents && !isStringList(settings.leftOutAgents)) || (settings.backup && !isBackup(settings.backup))) {
    throw new Error("a value in it has the wrong form");
  }
}

/** @returns {Promise<{ leftOutAgents: string[], backup: { path: string, push: boolean } | null }>} */
export async function readComputerSettings() {
  let settings = { schemaVersion: SCHEMA_VERSION };
  try {
    settings = JSON.parse(await fs.readFile(COMPUTER_SETTINGS_PATH, "utf8"));
    assertSettings(settings);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new Error(`Cannot use ${COMPUTER_SETTINGS_PATH}: ${error.message}. Repair the file, or delete it to start without these settings.`);
    }
  }
  return { leftOutAgents: settings.leftOutAgents ?? [], backup: settings.backup ?? null };
}

/** The change that saves the settings, in the form that `runUndoable` makes. */
export function planComputerSettings(settings) {
  const document = {
    schemaVersion: SCHEMA_VERSION,
    ...(settings.leftOutAgents.length > 0 ? { leftOutAgents: [...settings.leftOutAgents].sort() } : {}),
    ...(settings.backup ? { backup: settings.backup } : {})
  };
  return { kind: "write", path: COMPUTER_SETTINGS_PATH, content: `${JSON.stringify(document, null, 2)}\n` };
}
