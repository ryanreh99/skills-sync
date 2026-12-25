#!/usr/bin/env node
// Runs the post-build test stages concurrently. Each stage uses its own
// SKILLS_SYNC_HOME (integration and unit: below os.tmpdir(), tui: a per-worker
// .tmp-tui-test-home-*), and all of them only read dist/,
// so they cannot collide. Output is buffered per stage and printed whole when
// the stage ends, so logs never interleave. Pass --serial to
// run the stages one after another (useful when debugging a failure). Name
// stages on the command line to run only those: node test/run-all.mjs unit tui
// No stage needs the network. SKILLS_SYNC_TEST_NETWORK=1 adds one that installs the
// seed profile from the public repositories.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSeedSources } from "./integration/seed-sources.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

// Agent folders resolve from the user's home, so every stage runs with an empty one.
const userHome = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-test-home-"));
const seedSources = path.join(userHome, "seed-sources");
const isolatedEnv = {
  HOME: userHome,
  USERPROFILE: userHome,
  SKILLS_SYNC_HOME: path.join(userHome, ".skills-sync"),
  SKILLS_SYNC_TEST_SOURCES: seedSources,
  GIT_ALLOW_PROTOCOL: "file" // A test that asks git for an address on the network fails, instead of depending on it.
};

async function listTestFiles(folder, ending) {
  return (await fs.readdir(path.join(repoRoot, "test", folder))).filter((file) => file.endsWith(ending)).sort();
}

const unitFiles = (await listTestFiles("unit", ".test.mjs")).map((file) => `./test/unit/${file}`);
const isolatedGroups = (await listTestFiles("integration/isolated", ".mjs")).map((file) => file.slice(0, -".mjs".length));
const ISOLATED_SHARDS = 2;

const allStages = [
  { name: "unit", command: process.execPath, args: ["--test", "./test/smoke.test.mjs", ...unitFiles] },
  // The integration chain split into independent groups, each in its own
  // run root; see SKILLS_SYNC_TEST_GROUP in test/integration/run.mjs.
  ...["commands", "manage", "runtime", "sync", "instructions"].map((group) => ({
    name: `integration:${group}`,
    command: process.execPath,
    args: ["./test/integration/run.mjs"],
    env: { SKILLS_SYNC_TEST_GROUP: group }
  })),
  ...isolatedGroups.flatMap((group) =>
    Array.from({ length: ISOLATED_SHARDS }, (_, index) => ({
      name: `integration:${group}:${index + 1}`,
      command: process.execPath,
      args: ["./test/integration/run.mjs"],
      env: { SKILLS_SYNC_TEST_GROUP: group, SKILLS_SYNC_TEST_SHARD: `${index + 1}/${ISOLATED_SHARDS}` }
    }))
  ),
  ...(process.env.SKILLS_SYNC_TEST_NETWORK === "1"
    ? [
        {
          name: "integration:network",
          command: process.execPath,
          args: ["./test/integration/run.mjs"],
          env: { SKILLS_SYNC_TEST_GROUP: "network", GIT_ALLOW_PROTOCOL: undefined }
        }
      ]
    : []),
  { name: "tui", command: npx, args: ["tui-test"], shell: process.platform === "win32" }
];

const serial = process.argv.includes("--serial");
const wanted = process.argv.slice(2).filter((argument) => argument !== "--serial");
const stages = wanted.length > 0 ? allStages.filter((stage) => wanted.some((name) => stage.name.includes(name))) : allStages;
if (stages.length === 0) {
  process.stderr.write(`No test stage matches ${wanted.join(", ")}. Stages: ${allStages.map((stage) => stage.name).join(", ")}\n`);
  process.exit(1);
}
// Every stage starts many short processes, so more stages than the machine has room for only slow each
// other down. SKILLS_SYNC_TEST_PARALLEL sets the number, for a machine that is busy with something else.
const STAGE_MEMORY_GB = 0.4;
const roomInMemory = Math.floor((os.freemem() / 2 ** 30 - 1) / STAGE_MEMORY_GB);
const MAX_PARALLEL = serial
  ? 1
  : Number(process.env.SKILLS_SYNC_TEST_PARALLEL) || Math.max(2, Math.min(Math.floor(os.availableParallelism() * 0.6), roomInMemory));
const STAGE_LIMIT_MS = 10 * 60_000; // A stage that hangs is reported as failed instead of blocking the run.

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
    const late = setTimeout(() => {
      chunks.push(Buffer.from(`\nDid not finish in ${STAGE_LIMIT_MS / 60_000} minutes.\n`));
      child.kill();
    }, STAGE_LIMIT_MS);
    child.on("error", (error) => {
      clearTimeout(late);
      finish(1, error);
    });
    child.on("close", (code) => {
      clearTimeout(late);
      finish(code ?? 1);
    });
  });
}

const startedAt = performance.now();
if (stages.some((stage) => stage.name.startsWith("integration:"))) {
  await createSeedSources(seedSources);
}
const results = [];
const waiting = stages.entries();
await Promise.all(
  Array.from({ length: Math.min(MAX_PARALLEL, stages.length) }, async () => {
    for (const [index, stage] of waiting) {
      results[index] = await runStage(stage);
    }
  })
);

await fs.rm(userHome, { recursive: true, force: true });

const total = ((performance.now() - startedAt) / 1000).toFixed(1);
process.stdout.write("\n===== summary =====\n");
for (const result of results) {
  process.stdout.write(`${result.code === 0 ? "PASS" : "FAIL"}  ${result.name.padEnd(30)} ${result.seconds}s\n`);
}
process.stdout.write(`total ${total}s\n`);
process.exit(results.every((result) => result.code === 0) ? 0 : 1);
