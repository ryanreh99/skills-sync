#!/usr/bin/env node
// Runs the post-build test stages concurrently. Each stage uses its own
// SKILLS_SYNC_HOME (integration: a per-run .tmp-test-run-*, tui: a per-worker
// .tmp-tui-test-home-*, unit: os.tmpdir()), and all of them only read dist/,
// so they cannot collide. Output is buffered per stage and printed whole when
// the stage ends, so logs never interleave. Set SKILLS_SYNC_TEST_SERIAL=1 to
// run the stages one after another (useful when debugging a failure).
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

// Agent folders resolve from the user's home, so every stage runs with an empty one.
const userHome = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-test-home-"));
const isolatedEnv = { HOME: userHome, USERPROFILE: userHome, SKILLS_SYNC_HOME: path.join(userHome, ".skills-sync") };

const stages = [
  { name: "unit", command: process.execPath, args: ["--test", "./test/smoke.test.mjs", "./test/unit.test.mjs"] },
  // The integration chain split into independent groups, each in its own
  // run root; see SKILLS_SYNC_TEST_GROUP in test/integration/run.mjs.
  ...["commands", "manage", "runtime", "sync", "instructions", "reliability", "ownership"].map((group) => ({
    name: `integration:${group}`,
    command: process.execPath,
    args: ["./test/integration/run.mjs"],
    env: { SKILLS_SYNC_TEST_GROUP: group }
  })),
  { name: "tui", command: npx, args: ["tui-test"], shell: process.platform === "win32" }
];

function runStage(stage) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const chunks = [];
    const child = spawn(stage.command, stage.args, {
      cwd: repoRoot,
      env: { ...process.env, ...isolatedEnv, ...stage.env },
      shell: stage.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    const finish = (code, error) => {
      const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
      const output = Buffer.concat(chunks).toString("utf8") + (error ? `\n${error.message}\n` : "");
      process.stdout.write(`\n===== ${stage.name} (exit ${code}, ${seconds}s) =====\n${output}`);
      resolve({ name: stage.name, code, seconds });
    };
    child.on("error", (error) => finish(1, error));
    child.on("close", (code) => finish(code ?? 1));
  });
}

const startedAt = performance.now();
const results = [];
if (process.env.SKILLS_SYNC_TEST_SERIAL === "1") {
  for (const stage of stages) {
    results.push(await runStage(stage));
  }
} else {
  results.push(...(await Promise.all(stages.map(runStage))));
}

await fs.rm(userHome, { recursive: true, force: true });

const total = ((performance.now() - startedAt) / 1000).toFixed(1);
process.stdout.write("\n===== summary =====\n");
for (const result of results) {
  process.stdout.write(`${result.code === 0 ? "PASS" : "FAIL"}  ${result.name.padEnd(26)} ${result.seconds}s\n`);
}
process.stdout.write(`total ${total}s\n`);
process.exit(results.every((result) => result.code === 0) ? 0 : 1);
