import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathExists, runCli, runCliWithInput } from "../helpers.mjs";

/**
 * Tests for:
 * - sync
 * - sync --dry-run
 * - mutation auto-sync / --no-sync
 */
export async function run({ localOverridesPath, runtimePath }) {
  const statePath = path.join(localOverridesPath, "state", "active-profile.json");
  const cursorMcpPath = path.join(runtimePath, ".cursor", "mcp.json");
  const cursorCommandsPath = path.join(runtimePath, ".cursor", "commands");
  const geminiSettingsPath = path.join(runtimePath, ".gemini", "settings.json");
  const localSourceRoot = path.join(localOverridesPath, "fixtures", "sync-source");
  const localSkillPath = path.join(localSourceRoot, "auto-sync-skill");
  const runtimeSkillPath = path.join(runtimePath, ".cursor", "skills", "sync-fixtures", "auto-sync-skill", "SKILL.md");

  await fs.rm(statePath, { force: true });

  const syncDryRun = runCli(["sync", "--profile", "personal", "--dry-run"]);
  assert.equal(
    syncDryRun.stdout.includes("Dry-run sync preview for profile 'personal' complete."),
    true,
    "sync --dry-run should print the sync preview summary."
  );
  assert.equal(await pathExists(statePath), false, "sync --dry-run should not write active binding state.");

  const syncResult = runCli(["sync", "--profile", "personal"]);
  assert.equal(await pathExists(statePath), true, "sync should write active binding state.");
  const stateAfterSync = JSON.parse(await fs.readFile(statePath, "utf8"));
  assert.equal(stateAfterSync.profile, "personal", "sync should apply the requested profile.");
  assert.equal(
    syncResult.stdout.includes("Sync gates"),
    false,
    "sync should not surface removed sync-gate output."
  );
  assert.equal(
    syncResult.stdout.includes("trust approve"),
    false,
    "sync should not suggest removed trust commands."
  );
  assert.equal(
    syncResult.stdout.includes("workspace/source-policy.json"),
    false,
    "sync should not reference the removed workspace/source-policy.json file."
  );
  assert.equal(
    syncResult.stdout.includes("trust-policy-violation"),
    false,
    "sync should not print removed trust-policy diagnostics."
  );

  runCli([
    "profile",
    "add-mcp",
    "personal",
    "sync_no_sync_server",
    "--command",
    "node",
    "--args",
    "noop",
    "--no-sync"
  ]);
  let cursorMcpDoc = JSON.parse(await fs.readFile(cursorMcpPath, "utf8"));
  assert.equal(
    Object.prototype.hasOwnProperty.call(cursorMcpDoc.mcpServers ?? {}, "sync_no_sync_server"),
    false,
    "--no-sync should prevent runtime MCP changes."
  );

  runCli([
    "profile",
    "add-mcp",
    "personal",
    "sync_auto_server",
    "--command",
    "node",
    "--args",
    "noop"
  ]);
  cursorMcpDoc = JSON.parse(await fs.readFile(cursorMcpPath, "utf8"));
  assert.equal(
    Object.prototype.hasOwnProperty.call(cursorMcpDoc.mcpServers ?? {}, "sync_auto_server"),
    true,
    "profile add-mcp should auto-sync by default."
  );

  runCli(["profile", "remove-mcp", "personal", "sync_auto_server"]);
  cursorMcpDoc = JSON.parse(await fs.readFile(cursorMcpPath, "utf8"));
  assert.equal(
    Object.prototype.hasOwnProperty.call(cursorMcpDoc.mcpServers ?? {}, "sync_auto_server"),
    false,
    "profile remove-mcp should auto-sync by default."
  );

  const cursorPartialCommandPath = path.join(cursorCommandsPath, "sync-partial-command.md");
  runCli([
    "profile",
    "add-command",
    "personal",
    "sync-partial-command",
    "--body",
    "Summarize only the staged changes.",
    "--no-sync"
  ]);
  assert.equal(
    await pathExists(cursorPartialCommandPath),
    false,
    "--no-sync should prevent runtime command changes."
  );

  const cursorMcpBeforeCommandOnlySync = await fs.readFile(cursorMcpPath, "utf8");
  runCli([
    "sync",
    "--profile",
    "personal",
    "--entities",
    "commands"
  ]);
  assert.equal(
    await pathExists(cursorPartialCommandPath),
    true,
    "sync --entities commands should apply command projections without requiring a full sync."
  );
  assert.equal(
    await fs.readFile(cursorMcpPath, "utf8"),
    cursorMcpBeforeCommandOnlySync,
    "sync --entities commands should not rewrite unrelated MCP config."
  );

  runCli(["profile", "remove-command", "personal", "sync-partial-command"]);
  assert.equal(
    await pathExists(cursorPartialCommandPath),
    false,
    "profile remove-command should auto-sync command removals by default."
  );

  runCli([
    "profile",
    "add-hook",
    "personal",
    "sync-partial-hook",
    "--event",
    "beforeTool",
    "--command",
    "echo partial hook",
    "--no-sync"
  ]);
  let geminiSettingsDoc = JSON.parse(await fs.readFile(geminiSettingsPath, "utf8"));
  assert.equal(
    JSON.stringify(geminiSettingsDoc).includes("echo partial hook"),
    false,
    "--no-sync should prevent runtime hook changes."
  );

  const geminiSettingsBeforeHookOnlySync = await fs.readFile(geminiSettingsPath, "utf8");
  runCli([
    "sync",
    "--profile",
    "personal",
    "--entities",
    "hooks"
  ]);
  geminiSettingsDoc = JSON.parse(await fs.readFile(geminiSettingsPath, "utf8"));
  assert.equal(
    JSON.stringify(geminiSettingsDoc).includes("echo partial hook"),
    true,
    "sync --entities hooks should apply hook projections without requiring a full sync."
  );
  assert.deepEqual(
    geminiSettingsDoc.mcpServers,
    JSON.parse(geminiSettingsBeforeHookOnlySync).mcpServers,
    "sync --entities hooks should not rewrite unrelated MCP state."
  );

  runCli(["profile", "remove-hook", "personal", "sync-partial-hook"]);
  geminiSettingsDoc = JSON.parse(await fs.readFile(geminiSettingsPath, "utf8"));
  assert.equal(
    JSON.stringify(geminiSettingsDoc).includes("echo partial hook"),
    false,
    "profile remove-hook should auto-sync hook removals by default."
  );

  await fs.mkdir(localSkillPath, { recursive: true });
  await fs.writeFile(
    path.join(localSkillPath, "SKILL.md"),
    [
      "---",
      "title: auto-sync-skill",
      "summary: Version one",
      "---",
      "",
      "# auto-sync-skill",
      "",
      "Version one."
    ].join("\n"),
    "utf8"
  );

  runCli([
    "profile",
    "add-skill",
    "personal",
    "--source",
    localSourceRoot,
    "--provider",
    "local-path",
    "--upstream-id",
    "sync-fixtures",
    "--all"
  ]);
  assert.equal(await pathExists(runtimeSkillPath), true, "profile add-skill should auto-sync by default.");

  await fs.writeFile(
    path.join(localSkillPath, "SKILL.md"),
    [
      "---",
      "title: auto-sync-skill",
      "summary: Version two",
      "---",
      "",
      "# auto-sync-skill",
      "",
      "Version two."
    ].join("\n"),
    "utf8"
  );

  runCli(["profile", "refresh", "personal", "--upstream", "sync-fixtures"]);
  const refreshedRuntimeSkill = await fs.readFile(runtimeSkillPath, "utf8");
  assert.equal(
    refreshedRuntimeSkill.includes("Version two."),
    true,
    "profile refresh should auto-sync updated imported skills by default."
  );

  runCli([
    "profile",
    "remove-skill",
    "personal",
    "--upstream",
    "sync-fixtures",
    "--all",
    "--prune-upstream",
    "--yes"
  ]);
  assert.equal(await pathExists(runtimeSkillPath), false, "profile remove-skill should auto-sync by default.");

  const exportPath = path.join(localOverridesPath, "exports", "sync-profile.json");
  runCli(["profile", "export", "personal", "--output", exportPath]);

  const importedProfileName = "sync-imported-profile";
  runCli(["profile", "import", importedProfileName, "--input", exportPath]);
  const stateAfterImport = JSON.parse(await fs.readFile(statePath, "utf8"));
  assert.equal(
    stateAfterImport.profile,
    importedProfileName,
    "profile import should auto-sync the imported profile by default."
  );

  // --- install detection: sync skips agents that are not installed, in an isolated HOME ---
  const detectionHome = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-detect-"));
  const detectionEnv = {
    HOME: detectionHome,
    USERPROFILE: detectionHome,
    SKILLS_SYNC_HOME: path.join(detectionHome, ".skills-sync")
  };
  try {
    await fs.mkdir(path.join(detectionHome, ".claude", "projects"), { recursive: true });
    await fs.writeFile(path.join(detectionHome, ".claude", "projects", "session.json"), "{\"id\": 1}\n", "utf8");
    // What unlink leaves behind: the folder and an empty MCP shell, nothing the agent wrote.
    await fs.mkdir(path.join(detectionHome, ".cursor"), { recursive: true });
    await fs.writeFile(path.join(detectionHome, ".cursor", "mcp.json"), "{ \"mcpServers\": {} }\n", "utf8");
    runCliWithInput(["init"], { env: detectionEnv });
    runCliWithInput(
      ["profile", "add-mcp", "detect_probe", "--url", "https://example.invalid/mcp", "--transport", "http", "--no-sync"],
      { env: detectionEnv }
    );

    const firstSync = runCliWithInput(["sync"], { env: detectionEnv });
    assert.match(firstSync.stdout, /Skipped codex: not installed/, "sync should skip an agent with no home directory.");
    assert.match(
      firstSync.stdout,
      /Skipped cursor: not installed/,
      "sync should skip an agent whose home holds only empty shells skills-sync could have left."
    );
    assert.doesNotMatch(firstSync.stdout, /Skipped claude/, "sync should project into an agent with files of its own.");
    assert.equal(await pathExists(path.join(detectionHome, ".codex")), false, "sync must not create a skipped agent's home.");

    const inventory = JSON.parse(runCliWithInput(["agents", "inventory", "--format", "json"], { env: detectionEnv }).stdout);
    const installedById = Object.fromEntries(inventory.agents.map((agent) => [agent.tool, agent.installed]));
    assert.deepEqual(
      installedById,
      { codex: false, claude: true, cursor: false, copilot: false, gemini: false },
      "inventory should use the same install detection as sync."
    );

    const driftOutput = runCliWithInput(["agents", "drift", "--dry-run"], { env: detectionEnv }).stdout;
    assert.match(driftOutput, /not installed/, "drift should report skipped agents as not installed without failing.");

    runCliWithInput(["sync", "--agents", "cursor"], { env: detectionEnv });
    const cursorMcp = JSON.parse(await fs.readFile(path.join(detectionHome, ".cursor", "mcp.json"), "utf8"));
    assert.equal(Boolean(cursorMcp.mcpServers?.detect_probe), true, "sync --agents should project into an undetected agent.");

    const resync = runCliWithInput(["sync"], { env: detectionEnv });
    assert.doesNotMatch(resync.stdout, /Skipped cursor/, "an agent skills-sync already manages must keep syncing.");
    const cursorMcpAfter = JSON.parse(await fs.readFile(path.join(detectionHome, ".cursor", "mcp.json"), "utf8"));
    assert.equal(Boolean(cursorMcpAfter.mcpServers?.detect_probe), true, "a plain sync must not remove a managed agent's bindings.");
  } finally {
    runCliWithInput(["unlink"], { env: detectionEnv });
    await fs.rm(detectionHome, { recursive: true, force: true });
  }
}
