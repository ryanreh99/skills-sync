// The record of what the last sync installed. Everything that is not in it belongs to the user, so a file
// that exists but cannot be read is an error, never "nothing installed".
import fs from "fs-extra";
import path from "node:path";
import { LOCAL_OVERRIDES_ROOT } from "./core.js";

const STATE_SCHEMA_VERSION = 1;

export const STATE_PATH = path.join(LOCAL_OVERRIDES_ROOT, "state", "active-profile.json");

/** Left behind by a full unlink, so doctor can tell that from links that went missing. */
export const UNLINKED_MARKER_PATH = path.join(LOCAL_OVERRIDES_ROOT, "state", "unlinked");

function damagedStateError(reason) {
  return new Error(
    `The record of what skills-sync installed is damaged: ${STATE_PATH} (${reason}).\n` +
      "Repair the file or restore it from a backup. Without one, delete it and run sync: skills are linked again, and\n" +
      "MCP servers, commands and instructions from earlier syncs then count as your own, so unlink leaves them in place."
  );
}

/** Returns the state document, or null when nothing is installed. */
export async function readAppliedState() {
  let text;
  try {
    text = await fs.readFile(STATE_PATH, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  let state;
  try {
    state = JSON.parse(text);
  } catch (error) {
    throw damagedStateError(error.message);
  }
  if (!state || typeof state !== "object" || !Array.isArray(state.bindings)) {
    throw damagedStateError("it has no list of bindings");
  }
  // Files without a version hold the same fields as version 1.
  const version = state.schemaVersion ?? STATE_SCHEMA_VERSION;
  if (!Number.isInteger(version) || version < 1) {
    throw damagedStateError(`'${version}' is not a schemaVersion`);
  }
  if (version > STATE_SCHEMA_VERSION) {
    throw new Error(
      `${STATE_PATH} was written by a newer skills-sync (format ${version}, this version reads up to ${STATE_SCHEMA_VERSION}).\n` +
        "Upgrade with 'npm install -g @ryanreh99/skills-sync', then run the command again."
    );
  }
  return state;
}

export function formatStateDocument(state) {
  return `${JSON.stringify({ ...state, schemaVersion: STATE_SCHEMA_VERSION }, null, 2)}\n`;
}
