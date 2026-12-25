#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import {
  repoRoot,
  testRunRoot,
  testHomePath,
  testRuntimePath,
  testUserHomePath,
  localOverridesPath,
  distPath,
  runCli,
  usesNetwork
} from "./helpers.mjs";
import { createSeedSources, listSeedSkills, useSeedSources } from "./seed-sources.mjs";
import { writeTargetsOverride, seedUserConfigs, seedRuntimeGroupPack } from "./fixtures.mjs";
import * as suiteInit from "./suites/init.mjs";
import * as suiteBuild from "./suites/build.mjs";
import * as suiteProfiles from "./suites/profiles.mjs";
import * as suiteManage from "./suites/manage.mjs";
import * as suiteList from "./suites/list.mjs";
import * as suiteSearch from "./suites/search.mjs";
import * as suiteDetect from "./suites/detect.mjs";
import * as suiteHelp from "./suites/help.mjs";
import * as suiteUnknown from "./suites/unknown.mjs";
import * as suiteApply from "./suites/apply.mjs";
import * as suiteAgent from "./suites/agent.mjs";
import * as suiteUnlink from "./suites/unlink.mjs";
import * as suiteDoctor from "./suites/doctor.mjs";
import * as suiteSync from "./suites/sync.mjs";
import * as suiteInstructions from "./suites/instructions.mjs";
import * as suiteWorkspace from "./suites/workspace.mjs";

const runtimePath = testRuntimePath;

const ctx = {
  repoRoot,
  localOverridesPath,
  distPath,
  runtimePath
};

async function runSuite(name, fn) {
  process.stdout.write(`[tests] Running suite: ${name}\n`);
  const startedAt = performance.now();
  await fn();
  process.stdout.write(`[tests]   ${name}: ${((performance.now() - startedAt) / 1000).toFixed(1)}s\n`);
}

/**
 * Suites under isolated/ export `scenarios`, functions that each make their own temporary homes and need
 * neither a workspace nor the network. A file added there is a group of its own.
 */
async function listIsolatedGroups() {
  return (await fs.readdir(new URL("./isolated/", import.meta.url)))
    .filter((file) => file.endsWith(".mjs"))
    .map((file) => file.slice(0, -".mjs".length))
    .sort();
}

/** SKILLS_SYNC_TEST_SCENARIO picks one scenario by name; SKILLS_SYNC_TEST_SHARD=2/3 picks every third, from the second. */
async function runIsolatedGroup(group) {
  const { scenarios } = await import(`./isolated/${group}.mjs`);
  const only = process.env.SKILLS_SYNC_TEST_SCENARIO;
  const [shard, shards] = (process.env.SKILLS_SYNC_TEST_SHARD ?? "1/1").split("/").map(Number);
  const failures = [];
  for (const scenario of scenarios.filter((item, index) => (only ? item.name === only : index % shards === shard - 1))) {
    await runSuite(`${group}: ${scenario.name}`, () =>
      scenario().catch((error) => failures.push(`${scenario.name}: ${error.message}`))
    );
  }
  if (failures.length > 0) {
    throw new Error(failures.join("\n\n"));
  }
}

/** The one check that needs the network: the public repositories still have what the seed profile imports from them. */
async function runNetworkCheck() {
  runCli(["init", "--seed"]);
  runCli(["use", "personal"]);
  runCli(["build", "--profile", "personal"]);
  for (const { name } of await listSeedSkills()) {
    await fs.access(path.join(distPath, "common", "skills", name, "SKILL.md"));
  }
}

async function runTests() {
  await fs.mkdir(testHomePath, { recursive: true });
  const isolatedGroups = await listIsolatedGroups();
  process.stdout.write(`[tests] Running in ${testRunRoot}\n`);

  try {
    if (usesNetwork) {
      await runSuite("seed sources", runNetworkCheck);
      return;
    }
    // SKILLS_SYNC_TEST_GROUP splits the chain so test/run-all.mjs can run the
    // halves concurrently, each in its own run root:
    //   commands     - phases 1-6 except manage (init, build, profiles, list, ...)
    //   manage       - phase 3b, from a seeded workspace with a lockfile, plus
    //                  the workspace manifest suite in its own temporary homes
    //   runtime      - phases 8-9 (apply, agent drift, unlink, doctor)
    //   sync         - phase 10
    //   instructions - phase 11
    //   any file in isolated/ - phase 12, in its own temporary homes
    //   network      - only the seed profile, from the public repositories
    // runtime, sync and instructions start from a seeded workspace plus the Phase 7 build.
    // Unset runs everything in order in one root, as before.
    const group = process.env.SKILLS_SYNC_TEST_GROUP ?? "all";
    const groups = ["commands", "manage", "runtime", "sync", "instructions", ...isolatedGroups];
    const isIsolated = isolatedGroups.includes(group);
    if (group !== "all" && !groups.includes(group)) {
      throw new Error(`Unknown SKILLS_SYNC_TEST_GROUP '${group}'. Use one of: ${groups.join(", ")}.`);
    }
    const runs = (name) => group === "all" || group === name;
    if (!isIsolated) {
      // test/run-all.mjs builds the repositories once for all groups.
      const sources = process.env.SKILLS_SYNC_TEST_SOURCES ?? path.join(testRunRoot, "sources");
      if (!process.env.SKILLS_SYNC_TEST_SOURCES) {
        await createSeedSources(sources);
      }
      await useSeedSources(testUserHomePath, sources);
    }

    if (runs("commands")) {
      // Phase 1: scaffold and basic build output
      await runSuite("init", () => suiteInit.run(ctx));

      // Phase 2: build lock-mode behaviour (workspace exists from init --seed)
      await runSuite("build", () => suiteBuild.run(ctx));

      // Phase 3: profile management commands
      await runSuite("profiles (use/current/ls/new/remove)", () => suiteProfiles.run(ctx));

      if (group === "all") {
        // Phase 3b: profile/upstream mutation and inventory commands
        await runSuite("manage (profile/upstream inventory + mutations)", () => suiteManage.run(ctx));
        await runSuite("workspace manifests (isolated homes)", () => suiteWorkspace.run(ctx));
      }

      // Phase 4: upstream-list and search
      await runSuite("list skills", () => suiteList.run(ctx));
      await runSuite("search skills", () => suiteSearch.run(ctx));

      // Phase 5: standalone informational commands
      await runSuite("detect", () => suiteDetect.run(ctx));
      await runSuite("help", () => suiteHelp.run(ctx));

      // Phase 6: unknown/removed command rejection
      await runSuite("unknown commands", () => suiteUnknown.run(ctx));
    } else if (group === "manage") {
      // Standalone manage group: the seeded, locked workspace phases 1-3 leave.
      runCli(["init", "--seed"]);
      runCli(["use", "personal"]);
      runCli(["build", "--profile", "personal", "--lock=write"]);
      await runSuite("manage (profile/upstream inventory + mutations)", () => suiteManage.run(ctx));
      await runSuite("workspace manifests (isolated homes)", () => suiteWorkspace.run(ctx));
    } else if (!isIsolated) {
      // Standalone runtime groups: the seeded workspace phases 1-6 would leave.
      runCli(["init", "--seed"]);
      runCli(["use", "personal"]);
      await seedRuntimeGroupPack(localOverridesPath);
    }

    if (!isIsolated && !["commands", "manage"].includes(group)) {
      // Phase 7: integration - wire up test-scoped targets, seed user configs, rebuild
      await writeTargetsOverride(localOverridesPath, runtimePath);
      await seedUserConfigs(runtimePath);
      runCli(["build", "--profile", "personal"]);
    }

    if (runs("runtime")) {
      // Phase 8: apply / unlink integration (depends on Phase 7 build)
      await runSuite("apply", () => suiteApply.run(ctx));
      await runSuite("agent inventory/drift", () => suiteAgent.run(ctx));
      await runSuite("unlink", () => suiteUnlink.run(ctx));

      // Phase 9: doctor (depends on runtime artifacts from Phase 7)
      await runSuite("doctor", () => suiteDoctor.run(ctx));
    }

    if (runs("sync")) {
      // Phase 10: sync UX and mutation auto-sync behaviour
      await runSuite("sync", () => suiteSync.run(ctx));
    }

    if (runs("instructions")) {
      // Phase 11: global instructions surface, Claude hook target, remove-mcp shadow handling
      await runSuite("instructions", () => suiteInstructions.run(ctx));
    }

    // Phase 12: every isolated suite
    for (const isolatedGroup of isolatedGroups.filter(runs)) {
      await runIsolatedGroup(isolatedGroup);
    }
  } finally {
    await fs.rm(testRunRoot, { recursive: true, force: true });
  }
}

runTests()
  .then(() => {
    process.stdout.write("[tests] All checks passed.\n");
  })
  .catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
