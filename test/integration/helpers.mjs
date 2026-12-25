import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const repoRoot = path.resolve(__dirname, "..", "..");
export const cliPath = path.join(repoRoot, "dist", "index.js");
// Each run gets its own root so concurrent runs (other checkouts' agents,
// parallel stages) never share writable state.
export const testRunRoot = mkdtempSync(path.join(os.tmpdir(), "skills-sync-run-"));
export const testHomePath = path.join(testRunRoot, "home");
export const testRuntimePath = path.join(testRunRoot, "runtime");
// Agent folders resolve from the user's home, not from SKILLS_SYNC_HOME, so the CLI also gets a home
// of its own. Without it, a suite that writes no targets override would act on the real ~/.claude.
export const testUserHomePath = path.join(testRunRoot, "user-home");
mkdirSync(testUserHomePath);
// Only the check of the real seed sources reaches the network. Everything else gets a refusal from git instead.
export const usesNetwork = process.env.SKILLS_SYNC_TEST_GROUP === "network";
const isolatedEnv = {
  HOME: testUserHomePath,
  USERPROFILE: testUserHomePath,
  SKILLS_SYNC_HOME: testHomePath,
  ...(usesNetwork ? {} : { GIT_ALLOW_PROTOCOL: "file" })
};
export const localOverridesPath = path.join(testHomePath, "workspace");
export const distPath = path.join(testHomePath, "internal");

/**
 * Run the CLI with the given arguments.
 * Throws if the exit code does not match expectedStatus.
 * Returns the spawnSync result on success.
 */
export function runCli(args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      ...isolatedEnv
    }
  });
  if (result.status !== expectedStatus) {
    throw new Error(
      [
        `Command failed: node ${path.relative(repoRoot, cliPath)} ${args.join(" ")}`,
        `Expected exit ${expectedStatus}, got ${result.status}`,
        "",
        "STDOUT:",
        result.stdout ?? "",
        "",
        "STDERR:",
        result.stderr ?? ""
      ].join("\n")
    );
  }
  return result;
}

/**
 * Run the CLI with stdin input and additional env overrides.
 */
export function runCliWithInput(args, {
  expectedStatus = 0,
  input = "",
  env = {}
} = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    input,
    env: {
      ...process.env,
      ...isolatedEnv,
      ...env
    }
  });

  if (result.status !== expectedStatus) {
    throw new Error(
      [
        `Command failed: node ${path.relative(repoRoot, cliPath)} ${args.join(" ")}`,
        `Expected exit ${expectedStatus}, got ${result.status}`,
        "",
        "STDOUT:",
        result.stdout ?? "",
        "",
        "STDERR:",
        result.stderr ?? ""
      ].join("\n")
    );
  }
  return result;
}

/**
 * Returns true if the path exists (any kind: file, dir, symlink).
 */
export async function pathExists(targetPath) {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Counts skill directories (containing a SKILL.md) under skillsRoot.
 */
export async function countDiscoverableSkills(skillsRoot) {
  const entries = await fs.readdir(skillsRoot, { withFileTypes: true }).catch(() => []);
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const skillFilePath = path.join(skillsRoot, entry.name, "SKILL.md");
    if (await pathExists(skillFilePath)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns a sorted list of workspace backup directory names.
 */
export async function listBackupDirs() {
  await fs.mkdir(testHomePath, { recursive: true });
  const entries = await fs.readdir(testHomePath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("workspace.backup"))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}
