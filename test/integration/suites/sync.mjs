import assert from "node:assert/strict";
import crypto from "node:crypto";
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
  const runtimeSkillPath = path.join(runtimePath, ".cursor", "skills", "vendor__sync-fixtures__auto-sync-skill", "SKILL.md");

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
  await runDryRunChecks();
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

/** A Codex home without a vendor_imports folder gets a real one, with a link per skill and command inside. */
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
    assert.equal((await fs.lstat(vendorImports)).isSymbolicLink(), false, "a fresh Codex home should get a real skills folder.");
    assert.equal((await fs.lstat(path.join(vendorImports, "custom"))).isSymbolicLink(), false, "a folder that groups skills should be a real one.");
    assert.equal((await fs.lstat(path.join(vendorImports, "custom", "root-skill"))).isSymbolicLink(), true, "skills should be linked one by one.");
    assert.equal(await pathExists(commandSkill), true, "a full sync should install Codex commands.");
    assert.match(await fs.readFile(commandSkill, "utf8"), /^---\nname: "nested-command"\ndescription: ".*Summarize the staged changes\."/, "Codex rejects a skill without a description.");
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

/** Maps every path under root to its kind, content, link target and write time, without following links. */
async function snapshotTree(root, ignored) {
  const entries = {};
  async function visit(relative) {
    const absolute = path.join(root, relative);
    const stats = await fs.lstat(absolute);
    if (stats.isSymbolicLink()) {
      entries[relative] = `link ${await fs.readlink(absolute)}`;
    } else if (stats.isDirectory()) {
      entries[relative] = "dir";
      for (const name of await fs.readdir(absolute)) {
        if (path.join(relative, name) !== ignored) {
          await visit(path.join(relative, name));
        }
      }
    } else {
      const digest = crypto.createHash("sha256").update(await fs.readFile(absolute)).digest("hex");
      entries[relative] = `file ${digest} ${stats.mtimeMs}`;
    }
  }
  await visit("");
  return entries;
}

/** No --dry-run command may write anything except the upstream git cache, whatever state it starts from. */
async function runDryRunChecks() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-dry-run-"));
  const temp = path.join(home, "temp");
  // The temporary folder is inside the compared tree, so files a dry run leaves behind count as changes.
  const env = {
    HOME: home,
    USERPROFILE: home,
    SKILLS_SYNC_HOME: path.join(home, ".skills-sync"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp
  };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  const upstreamCache = path.join(".skills-sync", "upstreams_cache");
  const assertUnchangedBy = async (args, expectedStatus = 0) => {
    const before = await snapshotTree(home, upstreamCache);
    const result = cli(args, expectedStatus);
    const after = await snapshotTree(home, upstreamCache);
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => before[key] !== after[key]);
    assert.deepEqual(changed, [], `'${args.join(" ")}' should not change any file.`);
    return result;
  };
  const writeSkill = async (root, name, body) => {
    await fs.mkdir(path.join(root, name), { recursive: true });
    await fs.writeFile(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture.\n---\n\n${body}\n`, "utf8");
  };

  try {
    await fs.mkdir(temp);
    const packRoot = path.join(home, ".skills-sync", "workspace", "packs", "personal");
    const localSource = path.join(home, "local-source");
    const gitSource = path.join(home, "git-source");
    const manifestPath = path.join(home, "manifest.json");
    const installed = path.join(home, ".claude", "skills", "vendor__local__alpha", "SKILL.md");
    await fs.mkdir(path.join(home, ".claude"));
    await fs.writeFile(path.join(home, ".claude", "settings.json"), "{\"model\": \"x\"}\n", "utf8");
    await fs.writeFile(path.join(home, ".claude", "CLAUDE.md"), "Own notes.\n", "utf8");
    await fs.mkdir(path.join(home, ".codex", "skills", "vendor_imports"), { recursive: true });
    await fs.writeFile(path.join(home, ".codex", "config.toml"), "model = \"x\"\n", "utf8");
    await writeSkill(localSource, "alpha", "Version one.");
    await writeSkill(gitSource, "beta", "Version one.");
    runGit(["init"], gitSource);
    runGit(["checkout", "-B", "main"], gitSource);
    runGit(["add", "."], gitSource);
    runGit(["commit", "-m", "init"], gitSource);

    // Before a workspace exists, and before a first sync.
    await assertUnchangedBy(["init", "--dry-run"]);
    await assertUnchangedBy(["unlink", "--dry-run"]);
    cli(["init"]);
    cli(["use", "personal"]);
    for (const args of [
      ["add-skill", "personal", "--source", localSource, "--provider", "local-path", "--upstream-id", "local", "--all"],
      ["add-skill", "personal", "--source", gitSource, "--provider", "git", "--upstream-id", "remote", "--all"],
      ["add-mcp", "personal", "first_server", "--command", "node"],
      ["add-command", "personal", "first-command", "--body", "Summarize."]
    ]) {
      cli(["profile", ...args, "--no-sync"]);
    }
    const firstPreview = await assertUnchangedBy(["sync", "--dry-run"]);
    assert.match(firstPreview.stdout, /Create:[\s\S]*claude skills: vendor__local__alpha/, "a dry run before the first sync should still show a preview.");

    cli(["sync"]);
    cli(["workspace", "export", "--output", manifestPath]);
    const syncedPreview = await assertUnchangedBy(["sync", "--dry-run"]);

    // Change every kind of source, then preview.
    await writeSkill(localSource, "alpha", "Version two.");
    await writeSkill(gitSource, "beta", "Version two.");
    runGit(["commit", "-am", "beta two"], gitSource);
    await writeSkill(path.join(packRoot, "skills"), "gamma", "New.");
    await fs.writeFile(path.join(packRoot, "instructions", "AGENTS.md"), "Shared rules.\n", "utf8");
    cli(["profile", "add-mcp", "personal", "second_server", "--command", "node", "--no-sync"]);
    cli(["profile", "add-hook", "personal", "a-hook", "--event", "beforeTool", "--command", "echo", "--no-sync"]);

    const preview = await assertUnchangedBy(["sync", "--dry-run"]);
    assert.match(preview.stdout, /No files were modified/);
    assert.match(syncedPreview.stdout, /Nothing would change\./);
    assert.match(preview.stdout, /Save your version first:\n.*CLAUDE\.md -> .*CLAUDE\.md\.skills-sync-backup-/, "the preview should cover the changed profile.");
    const created = /Create:([\s\S]*?)Update:/.exec(preview.stdout)[1];
    for (const pattern of [/codex.* skills: gamma/, /codex instructions: AGENTS\.md/, /codex.* MCP servers: second_server/, /codex.* hooks: PreToolUse/]) {
      assert.match(created, pattern, "the preview should name each new thing.");
    }
    assert.match(preview.stdout, /Update:[\s\S]*claude skills: vendor__local__alpha/, "a skill with new content should be named.");
    await assertUnchangedBy(["sync", "--dry-run", "--entities", "skills"]);
    await assertUnchangedBy(["sync", "--dry-run", "--agents", "cursor"]);
    await assertUnchangedBy(["apply", "--dry-run"]);
    await assertUnchangedBy(["apply", "--build", "--dry-run"]);
    await assertUnchangedBy(["unlink", "--dry-run"]);
    await assertUnchangedBy(["agents", "drift", "--dry-run"], 1);
    await assertUnchangedBy(["profile", "refresh", "personal", "--dry-run"]);
    await assertUnchangedBy(["workspace", "sync", "--input", manifestPath, "--dry-run"]);
    await assertUnchangedBy(["init", "--dry-run"]);
    await assertUnchangedBy(["init", "--seed", "--dry-run"]);
    assert.match(await fs.readFile(installed, "utf8"), /Version one\./, "a dry run should not install the changed skill.");

    // A dry run that fails must be as harmless as one that succeeds.
    await fs.rename(path.join(localSource, "alpha"), path.join(home, "alpha-aside"));
    await assertUnchangedBy(["sync", "--dry-run"], 2);
    await fs.rename(path.join(home, "alpha-aside"), path.join(localSource, "alpha"));

    cli(["sync"]);
    assert.match(await fs.readFile(installed, "utf8"), /Version two\./, "the sync after a dry run should install the change.");
  } finally {
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  }
}
