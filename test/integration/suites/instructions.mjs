import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathExists, runCli } from "../helpers.mjs";

async function listBackups(targetPath) {
  const entries = await fs.readdir(path.dirname(targetPath)).catch(() => []);
  const prefix = `${path.basename(targetPath)}.skills-sync-backup-`;
  return entries.filter((name) => name.startsWith(prefix)).sort();
}

async function readState(statePath) {
  return JSON.parse(await fs.readFile(statePath, "utf8"));
}

function instructionBindings(state) {
  return (state.bindings ?? []).filter((binding) => binding.kind === "instructions-file");
}

/**
 * Tests for:
 * - the global instructions surface (pack instructions/AGENTS.md -> agent global instruction files)
 * - `list instructions`, `sync --entities instructions`, `unlink --entities instructions`
 * - agents drift / doctor reporting for instructions
 * - Claude hooks targeting ~/.claude/settings.json
 * - remove-mcp not resurrecting an identical shadowed server
 */
export async function run({ localOverridesPath, runtimePath }) {
  const statePath = path.join(localOverridesPath, "state", "active-profile.json");
  const packInstructionsPath = path.join(localOverridesPath, "packs", "personal", "instructions", "AGENTS.md");
  const codexTarget = path.join(runtimePath, ".codex", "AGENTS.md");
  const claudeTarget = path.join(runtimePath, ".claude", "CLAUDE.md");
  const geminiTarget = path.join(runtimePath, ".gemini", "GEMINI.md");
  const copilotTarget = path.join(runtimePath, ".copilot", "copilot-instructions.md");
  const cursorDir = path.join(runtimePath, ".cursor");
  const originalClaude = await fs.readFile(claudeTarget, "utf8");

  // --- Absent pack file: the surface is a no-op and never touches existing agent files ---
  await fs.rm(packInstructionsPath, { force: true });
  const emptyList = runCli(["list", "instructions", "--profile", "personal"]);
  assert.equal(emptyList.stdout.includes("(no instructions)"), true, "list instructions should report none.");
  runCli(["sync", "--profile", "personal"]);
  assert.equal(await fs.readFile(claudeTarget, "utf8"), originalClaude, "absent instructions must not touch CLAUDE.md.");
  assert.equal(await pathExists(codexTarget), false, "absent instructions must not create AGENTS.md.");
  assert.deepEqual(await listBackups(claudeTarget), [], "absent instructions must not create backups.");
  assert.equal(instructionBindings(await readState(statePath)).length, 0, "no instruction bindings without a pack file.");

  // Blank file is treated as absent.
  await fs.mkdir(path.dirname(packInstructionsPath), { recursive: true });
  await fs.writeFile(packInstructionsPath, "\n   \n", "utf8");
  runCli(["sync", "--profile", "personal"]);
  assert.equal(await fs.readFile(claudeTarget, "utf8"), originalClaude, "blank instructions must be a no-op.");

  // --- Pack file present ---
  const canonical = "# Shared agent instructions\n\nPrefer small, reviewed changes.\n";
  await fs.writeFile(packInstructionsPath, canonical, "utf8");

  const listJson = JSON.parse(runCli(["list", "instructions", "--profile", "personal", "--format", "json"]).stdout);
  assert.equal(listJson.instructions.present, true, "list instructions should report the pack file.");
  const listedStatus = Object.fromEntries(listJson.instructions.agents.map((agent) => [agent.id, agent.status]));
  assert.equal(listedStatus.codex, "managed");
  assert.equal(listedStatus.claude, "managed");
  assert.equal(listedStatus.cursor, "unsupported");

  // Dry-run plans a backup but changes nothing.
  runCli(["build", "--profile", "personal"]);
  const dryRun = runCli(["sync", "--profile", "personal", "--entities", "instructions", "--dry-run"]);
  assert.equal(dryRun.stdout.includes("Dry-run sync preview"), true);
  assert.equal(await fs.readFile(claudeTarget, "utf8"), originalClaude, "dry-run must not modify CLAUDE.md.");
  assert.equal(await pathExists(codexTarget), false, "dry-run must not create AGENTS.md.");
  assert.deepEqual(await listBackups(claudeTarget), [], "dry-run must not create backups.");

  const firstSync = runCli(["sync", "--profile", "personal", "--entities", "instructions"]);
  assert.equal(await fs.readFile(codexTarget, "utf8"), canonical, "codex AGENTS.md should be a copy of the pack file.");
  assert.equal(await fs.readFile(claudeTarget, "utf8"), canonical, "claude CLAUDE.md should be a copy of the pack file.");
  assert.equal(await fs.readFile(geminiTarget, "utf8"), canonical, "gemini GEMINI.md should be a copy of the pack file.");
  assert.equal(await fs.readFile(copilotTarget, "utf8"), canonical, "copilot instructions should be a copy.");
  assert.equal((await fs.lstat(claudeTarget)).isSymbolicLink(), false, "instructions must be copied, not linked.");
  const cursorEntries = await fs.readdir(cursorDir);
  assert.equal(
    cursorEntries.some((name) => /agents\.md|instructions/i.test(name)),
    false,
    "cursor has no documented global instructions file and must not receive one."
  );
  const claudeBackups = await listBackups(claudeTarget);
  assert.equal(claudeBackups.length, 1, "existing unmanaged CLAUDE.md should be backed up once.");
  const claudeBackupPath = path.join(path.dirname(claudeTarget), claudeBackups[0]);
  assert.equal(await fs.readFile(claudeBackupPath, "utf8"), originalClaude, "backup should hold the original content.");
  assert.equal(firstSync.stderr.includes("Backed up the existing file"), true, "sync should report the backup.");

  let state = await readState(statePath);
  const claudeBinding = instructionBindings(state).find((binding) => binding.tool === "claude");
  assert.equal(typeof claudeBinding?.hash, "string", "state should record a managed hash.");
  assert.equal(path.resolve(claudeBinding.backupPath), path.resolve(claudeBackupPath), "state should record the backup.");
  assert.equal(
    state.bindings.some((binding) => binding.kind === "config"),
    true,
    "partial instructions sync must keep unrelated bindings."
  );

  // Re-sync is idempotent: no new backups, no rewrites.
  runCli(["sync", "--profile", "personal"]);
  assert.equal((await listBackups(claudeTarget)).length, 1, "re-sync must not create more backups.");
  assert.deepEqual(await listBackups(codexTarget), [], "managed codex file must not be backed up on re-sync.");

  // --- Drift detection ---
  const inSync = JSON.parse(
    runCli(["agents", "drift", "--profile", "personal", "--entities", "instructions", "--dry-run", "--format", "json"]).stdout
  );
  assert.equal(
    inSync.agents.every((agent) => agent.classes.length === 0),
    true,
    "instructions should be in sync right after sync."
  );
  assert.deepEqual(inSync.expected.instructions, ["AGENTS.md"]);

  await fs.writeFile(codexTarget, `${canonical}\nlocal hand edit\n`, "utf8");
  // Error-severity drift exits 1 so the command can gate CI or a pre-commit hook.
  const drifted = JSON.parse(
    runCli(["agents", "drift", "--profile", "personal", "--entities", "instructions", "--dry-run", "--format", "json"], 1).stdout
  );
  const codexDrift = drifted.agents.find((agent) => agent.tool === "codex");
  assert.equal(
    codexDrift.classes.some((issue) => issue.code === "changed-instructions"),
    true,
    "agents drift should classify edited instructions."
  );
  const inventory = JSON.parse(runCli(["agents", "inventory", "--format", "json"]).stdout);
  const codexInventory = inventory.agents.find((agent) => agent.tool === "codex");
  assert.equal(codexInventory.inventory.instructions.length, 1, "agents inventory should report the instructions file.");
  assert.equal(codexInventory.managedSurface.includes("instructions"), true);

  const doctor = runCli(["doctor", "--profile", "personal"]);
  assert.equal(
    `${doctor.stdout}\n${doctor.stderr}`.includes("drifted"),
    true,
    "doctor should warn about drifted managed instructions."
  );

  // Unlink refuses to delete hand-edited content.
  runCli(["unlink", "--entities", "instructions"]);
  assert.equal(await pathExists(codexTarget), true, "unlink must not delete a drifted instructions file.");

  // The next sync backs up the hand edit and restores the managed copy.
  runCli(["sync", "--profile", "personal", "--entities", "instructions"]);
  assert.equal(await fs.readFile(codexTarget, "utf8"), canonical, "sync should restore managed content.");
  const codexBackups = await listBackups(codexTarget);
  assert.equal(codexBackups.length, 1, "drifted managed file should be backed up before replacing.");
  assert.equal(
    (await fs.readFile(path.join(path.dirname(codexTarget), codexBackups[0]), "utf8")).includes("local hand edit"),
    true
  );
  await fs.rm(path.join(path.dirname(codexTarget), codexBackups[0]), { force: true });

  // --- Unlink restores pre-sync state ---
  runCli(["unlink", "--entities", "instructions"]);
  assert.equal(await fs.readFile(claudeTarget, "utf8"), originalClaude, "unlink should restore the CLAUDE.md backup.");
  assert.deepEqual(await listBackups(claudeTarget), [], "restored backup should be consumed.");
  assert.equal(await pathExists(codexTarget), false, "unlink should remove files skills-sync created.");
  assert.equal(await pathExists(geminiTarget), false);
  state = await readState(statePath);
  assert.equal(instructionBindings(state).length, 0, "unlink should drop instruction bindings.");
  assert.equal(state.bindings.length > 0, true, "entity-scoped unlink must keep other bindings.");

  // --- Removing the pack file releases managed targets on the next sync ---
  runCli(["sync", "--profile", "personal"]);
  assert.equal(await fs.readFile(claudeTarget, "utf8"), canonical);
  await fs.rm(packInstructionsPath, { force: true });
  runCli(["sync", "--profile", "personal"]);
  assert.equal(await fs.readFile(claudeTarget, "utf8"), originalClaude, "release should restore the original file.");
  assert.equal(await pathExists(codexTarget), false, "release should remove created files.");
  assert.deepEqual(await listBackups(claudeTarget), []);

  // --- Claude hooks live in ~/.claude/settings.json, not ~/.claude.json ---
  state = await readState(statePath);
  const claudeHookBinding = state.bindings.find((binding) => binding.tool === "claude" && binding.kind === "hook-config");
  if (claudeHookBinding) {
    assert.equal(
      path.resolve(claudeHookBinding.targetPath),
      path.resolve(path.join(runtimePath, ".claude", "settings.json")),
      "claude hook bindings should target ~/.claude/settings.json."
    );
  }

  // --- remove-mcp must not resurrect a pre-existing identical server definition ---
  const cursorMcpPath = path.join(runtimePath, ".cursor", "mcp.json");
  const readCursorServers = async () => JSON.parse(await fs.readFile(cursorMcpPath, "utf8")).mcpServers;
  runCli(["profile", "add-mcp", "personal", "shadow_probe", "--command", "node", "--args", "probe"]);
  const projectedProbe = (await readCursorServers()).shadow_probe;
  assert.equal(typeof projectedProbe, "object", "add-mcp should project the server.");
  runCli(["profile", "remove-mcp", "personal", "shadow_probe"]);
  assert.equal("shadow_probe" in (await readCursorServers()), false);

  // Seed an unmanaged entry identical to the projection, so the next add records it as a shadow.
  const seeded = JSON.parse(await fs.readFile(cursorMcpPath, "utf8"));
  seeded.mcpServers.shadow_probe = projectedProbe;
  await fs.writeFile(cursorMcpPath, `${JSON.stringify(seeded, null, 2)}
`, "utf8");
  runCli(["profile", "add-mcp", "personal", "shadow_probe", "--command", "node", "--args", "probe"]);
  state = await readState(statePath);
  const cursorConfigBinding = state.bindings.find((binding) => binding.tool === "cursor" && binding.kind === "config");
  assert.equal("shadow_probe" in (cursorConfigBinding?.shadowedServers ?? {}), true, "identical entry is shadowed.");
  runCli(["profile", "remove-mcp", "personal", "shadow_probe"]);
  const withoutProbe = await readCursorServers();
  assert.equal("shadow_probe" in withoutProbe, false, "remove-mcp should really remove the server.");
  assert.equal("keep_me" in withoutProbe, true, "unmanaged servers survive.");
}
