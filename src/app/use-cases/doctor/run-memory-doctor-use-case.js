import fs from "fs-extra";
import os from "node:os";
import { RUNTIME_INTERNAL_ROOT } from "../../../infra/internal/core.js";
import { getBundleInstructionsPath } from "../../../infra/internal/instructions.js";
import {
  resolveClaudeHome,
  resolveCodexHome,
  runMemoryParityScan
} from "../../../infra/internal/memory-parity.js";

/**
 * Read-only cross-agent memory parity check. Compares the global instructions file from the last
 * build (the copy every agent receives) with Claude auto memory and Codex's memory store.
 */
export async function runMemoryDoctorUseCase({ env = process.env } = {}) {
  const bundleInstructions = getBundleInstructionsPath(RUNTIME_INTERNAL_ROOT);
  return runMemoryParityScan({
    claudeHome: resolveClaudeHome(env),
    codexHome: resolveCodexHome(env),
    globalInstructionsPath: (await fs.pathExists(bundleInstructions)) ? bundleInstructions : null,
    homeDir: env.USERPROFILE || env.HOME || os.homedir()
  });
}
