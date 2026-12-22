import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Installs this checkout as the global `skills-sync` command from a packed tarball.
// `npm link` and `npm install -g <folder>` link the global package to the checkout instead.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  throw new Error("Run this through npm: npm run install:global");
}

function runNpm(args, options = {}) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd: repoRoot, encoding: "utf8", ...options });
  if (result.status !== 0) {
    throw new Error(`npm ${args[0]} failed.\n${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  }
  return result.stdout;
}

const packDir = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-pack-"));
try {
  runNpm(["run", "clean"]);
  runNpm(["run", "build"]);
  const [{ filename }] = JSON.parse(runNpm(["pack", "--json", "--pack-destination", packDir]));
  runNpm(["install", "--global", path.join(packDir, filename)], { stdio: "inherit" });
} finally {
  await fs.rm(packDir, { recursive: true, force: true });
}
