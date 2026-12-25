import fs from "fs-extra";
import path from "node:path";
import { RUNTIME_INTERNAL_ROOT } from "../internal/core.js";
import { readAppliedState } from "../internal/applied-state.js";

/** Returns the state, or null with the error when the file is there but cannot be used. */
export async function loadActiveStateDocument() {
  return readAppliedState().then(
    (state) => ({ state, error: null }),
    (error) => ({ state: null, error })
  );
}

export function getRuntimeBundlePath(...segments) {
  return path.join(RUNTIME_INTERNAL_ROOT, ...segments);
}

export async function runtimePathExists(...segments) {
  return fs.pathExists(getRuntimeBundlePath(...segments));
}

export async function readRuntimeJson(...segments) {
  return fs.readJson(getRuntimeBundlePath(...segments));
}
