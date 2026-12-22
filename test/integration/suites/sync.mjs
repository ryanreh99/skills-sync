import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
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

  await runFreshCodexHomeChecks();
}

function runGit(args, cwd) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "skills-sync-tests",
      GIT_AUTHOR_EMAIL: "skills-sync-tests@example.com",
      GIT_COMMITTER_NAME: "skills-sync-tests",
      GIT_COMMITTER_EMAIL: "skills-sync-tests@example.com"
    }
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} should succeed.\n${result.stdout ?? ""}\n${result.stderr ?? ""}`);
}

/**
 * In a Codex home without a vendor_imports folder, the skills binding is one link into the generated
 * runtime and the commands binding lives inside it. Rebuilding the runtime removes that nested
 * binding, so a sync that selects other surfaces or agents has to put it back.
 */
async function runFreshCodexHomeChecks() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-codex-home-"));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const vendorImports = path.join(home, ".codex", "skills", "vendor_imports");
  const commandSkill = path.join(vendorImports, "commands", "nested-command", "SKILL.md");
  const rootSkillRepo = path.join(home, "root-skill");
  try {
    for (const agentHome of [".codex", ".claude"]) {
      await fs.mkdir(path.join(home, agentHome, "sessions"), { recursive: true });
      await fs.writeFile(path.join(home, agentHome, "sessions", "session.json"), "{\"id\": 1}\n", "utf8");
    }
    // The skill is the repository itself, so its selection path is ".".
    await fs.mkdir(rootSkillRepo, { recursive: true });
    await fs.writeFile(
      path.join(rootSkillRepo, "SKILL.md"),
      "---\nname: root-skill\ndescription: Skill at the repository root.\n---\n\n# root-skill\n",
      "utf8"
    );
    runGit(["init"], rootSkillRepo);
    runGit(["checkout", "-B", "main"], rootSkillRepo);
    runGit(["add", "."], rootSkillRepo);
    runGit(["commit", "-m", "init"], rootSkillRepo);

    runCliWithInput(["init"], { env });
    runCliWithInput(["use", "personal"], { env });
    runCliWithInput(
      ["profile", "add-command", "personal", "nested-command", "--body", "Summarize the staged changes.", "--no-sync"],
      { env }
    );
    runCliWithInput(
      ["upstream", "add", "root-skill", "--source", rootSkillRepo, "--provider", "git", "--default-ref", "main"],
      { env }
    );
    runCliWithInput(
      ["profile", "add-skill", "personal", "--upstream", "root-skill", "--all", "--dest-prefix", "custom", "--no-sync"],
      { env }
    );

    runCliWithInput(["sync"], { env });
    assert.equal((await fs.lstat(vendorImports)).isSymbolicLink(), true, "a fresh Codex home should get one skills link.");
    assert.equal(await pathExists(commandSkill), true, "a full sync should bind Codex commands inside the skills link.");
    for (const skillPath of [
      path.join(vendorImports, "custom", "root-skill"),
      path.join(home, ".claude", "skills", "vendor__custom__root-skill")
    ]) {
      assert.equal(await pathExists(path.join(skillPath, "SKILL.md")), true, "a repository-root skill should be deployed.");
      assert.equal(await pathExists(path.join(skillPath, ".git")), false, "git metadata should not be deployed with a skill.");
    }
    // Also covers importing a skill from the repository root, and a profile without hooks or MCP
    // servers: sync writes no hooks file for it, and doctor must not ask for one.
    assert.equal(await pathExists(path.join(home, ".codex", "hooks.json")), false, "sync should not write an empty hooks file.");
    runCliWithInput(["doctor"], { env });
    runCliWithInput(["agents", "drift", "--dry-run"], { env });

    for (const args of [
      ["--entities", "instructions"],
      ["--entities", "skills"],
      ["--agents", "claude"]
    ]) {
      runCliWithInput(["sync", ...args], { env });
      assert.equal(await pathExists(commandSkill), true, `sync ${args.join(" ")} should keep the nested Codex commands binding.`);
      runCliWithInput(["doctor"], { env });
    }
  } finally {
    runCliWithInput(["unlink"], { env });
    await fs.rm(home, { recursive: true, force: true });
  }
}
