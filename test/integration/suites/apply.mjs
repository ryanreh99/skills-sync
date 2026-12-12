import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { runCli, pathExists, countDiscoverableSkills } from "../helpers.mjs";
import { assertManagedJsonMerged } from "../fixtures.mjs";

/**
 * Tests for: apply (and apply --build)
 * Depends on: build having already run with targets override + seeded user configs.
 */
export async function run({ distPath, runtimePath }) {
  const codexVendorImportsPath = path.join(runtimePath, ".codex", "skills", "vendor_imports");

  // Collect expected skill entries built by the previous build step
  const codexSkillEntries = (
    await fs.readdir(path.join(distPath, ".codex", "skills"), { withFileTypes: true })
  )
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
  assert.equal(codexSkillEntries.length > 0, true, "Expected codex skill directories in dist.");

  // --- Pre-apply dist assertions: verify build output correctness ---

  // Codex (hasNonMcpConfig:true): build merges pre-existing non-MCP user settings into dist
  const distCodexToml = await fs.readFile(path.join(distPath, ".codex", "config.toml"), "utf8");
  assert.equal(
    distCodexToml.includes('model = "gpt-5-codex"'),
    true,
    "Dist Codex config should preserve local non-MCP settings."
  );
  assert.equal(
    distCodexToml.includes('[mcp_servers."filesystem"]'),
    true,
    "Dist Codex config should include canonical MCP server."
  );
  assert.equal(
    distCodexToml.includes('[mcp_servers."keep_me"]'),
    false,
    "Dist Codex config should replace (not merge) local MCP tables."
  );

  // Claude (hasNonMcpConfig:true): build merges pre-existing non-MCP user settings
  const distClaudeDoc = JSON.parse(await fs.readFile(path.join(distPath, ".claude", "mcp.json"), "utf8"));
  assert.equal(
    distClaudeDoc.settings?.verbose,
    true,
    "Dist Claude config should preserve local non-MCP settings."
  );
  assert.equal(
    "keep_me" in (distClaudeDoc.mcpServers ?? {}),
    false,
    "Dist Claude config should replace local MCP servers."
  );
  assert.equal(
    distClaudeDoc.mcpServers?.filesystem?.type,
    "stdio",
    "Dist Claude stdio servers should use Claude's documented 'type' field."
  );
  assert.equal(
    "transport" in (distClaudeDoc.mcpServers?.filesystem ?? {}),
    false,
    "Dist Claude managed MCP entries should not include the legacy transport field."
  );

  // Cursor (hasNonMcpConfig:false): clean config, no user keys
  const distCursorDoc = JSON.parse(await fs.readFile(path.join(distPath, ".cursor", "mcp.json"), "utf8"));
  assert.equal(
    "keep_me" in (distCursorDoc.mcpServers ?? {}),
    false,
    "Dist Cursor config should replace local MCP servers."
  );

  // Copilot (hasNonMcpConfig:false): clean config, no user keys
  const distCopilotDoc = JSON.parse(await fs.readFile(path.join(distPath, ".copilot", "mcp-config.json"), "utf8"));
  assert.equal(
    "keep_me" in (distCopilotDoc.mcpServers ?? {}),
    false,
    "Dist Copilot config should replace local MCP servers."
  );
  assert.equal(
    distCopilotDoc.editor,
    undefined,
    "Dist Copilot config should be fully overrideable (no editor settings)."
  );
  assert.equal(
    distCopilotDoc.mcpServers?.filesystem?.type,
    "stdio",
    "Dist Copilot stdio servers should use Copilot's 'type' field."
  );
  assert.deepEqual(
    distCopilotDoc.mcpServers?.filesystem?.tools,
    ["*"],
    "Dist Copilot managed MCP entries should include a permissive tools allowlist."
  );
  assert.equal(
    "transport" in (distCopilotDoc.mcpServers?.filesystem ?? {}),
    false,
    "Dist Copilot stdio servers should not include the legacy transport field."
  );

  // Gemini (hasNonMcpConfig:true): build merges pre-existing non-MCP user settings
  const distGeminiDoc = JSON.parse(await fs.readFile(path.join(distPath, ".gemini", "settings.json"), "utf8"));
  assert.equal(distGeminiDoc.ui?.theme, "dark", "Dist Gemini config should preserve local non-MCP settings.");
  assert.equal(
    "keep_me" in (distGeminiDoc.mcpServers ?? {}),
    false,
    "Dist Gemini config should replace local MCP servers."
  );

  const distClaudeCommandPath = path.join(distPath, ".claude", "commands", "unit-test-command.md");
  const distCursorCommandPath = path.join(distPath, ".cursor", "commands", "unit-test-command.md");
  const distGeminiCommandPath = path.join(distPath, ".gemini", "commands", "unit-test-command.toml");
  const distCodexCommandPath = path.join(distPath, ".codex", "commands", "unit-test-command", "SKILL.md");
  const distClaudeHooksPath = path.join(distPath, ".claude", "hooks.json");
  const distGeminiHooksPath = path.join(distPath, ".gemini", "hooks.json");

  assert.equal(await pathExists(distClaudeCommandPath), true, "Dist Claude commands projection should be generated.");
  assert.equal(await pathExists(distCursorCommandPath), true, "Dist Cursor commands projection should be generated.");
  assert.equal(await pathExists(distGeminiCommandPath), true, "Dist Gemini commands projection should be generated.");
  assert.equal(await pathExists(distCodexCommandPath), true, "Dist Codex commands projection should be generated.");
  assert.equal(await pathExists(distClaudeHooksPath), true, "Dist Claude hooks projection should be generated.");
  assert.equal(await pathExists(distGeminiHooksPath), true, "Dist Gemini hooks projection should be generated.");

  const distClaudeCommand = await fs.readFile(distClaudeCommandPath, "utf8");
  const distGeminiCommand = await fs.readFile(distGeminiCommandPath, "utf8");
  const distCodexCommand = await fs.readFile(distCodexCommandPath, "utf8");
  const distClaudeHooks = JSON.parse(await fs.readFile(distClaudeHooksPath, "utf8"));
  const distGeminiHooks = JSON.parse(await fs.readFile(distGeminiHooksPath, "utf8"));

  assert.equal(
    distClaudeCommand.includes("argument-hint"),
    true,
    "Dist Claude commands should preserve the projected argument hint."
  );
  assert.equal(
    distGeminiCommand.includes("User arguments: {{args}}"),
    true,
    "Dist Gemini commands should inject the normalized args placeholder."
  );
  assert.equal(
    distCodexCommand.includes("# /unit-test-command"),
    true,
    "Dist Codex commands should be rendered as skill-backed slash-command docs."
  );
  assert.equal(
    Array.isArray(distClaudeHooks.hooks?.PreToolUse),
    true,
    "Dist Claude hooks projection should map normalized events into Claude hook groups."
  );
  assert.equal(
    Array.isArray(distGeminiHooks.hooks?.BeforeTool),
    true,
    "Dist Gemini hooks projection should map normalized events into Gemini hook groups."
  );

  runCli(["apply", "--dry-run"]);
  const codexAfterDryRun = await fs.readFile(path.join(runtimePath, ".codex", "config.toml"), "utf8");
  assert.equal(
    codexAfterDryRun.includes("skills-sync managed mcp start"),
    false,
    "apply --dry-run should not mutate target configs."
  );

  runCli(["apply"]);

  // --- Codex: managed MCP block injected, unmanaged table preserved, $HOME resolved ---
  const codexToml = await fs.readFile(path.join(runtimePath, ".codex", "config.toml"), "utf8");
  assert.equal(codexToml.includes('[mcp_servers."keep_me"]'), true, "Codex should preserve unmanaged table.");
  assert.equal(codexToml.includes("skills-sync managed mcp start"), true, "Codex should inject managed block.");
  assert.equal(codexToml.includes("$HOME"), false, "Codex managed MCP args should resolve $HOME to a runtime path.");
  assert.equal(
    codexToml.includes('[mcp_servers."unit_test_env_server"]'),
    true,
    "Codex should include managed env-bearing server."
  );
  assert.equal(
    codexToml.includes('"MCP_TEST_HOME" = "$HOME"'),
    false,
    "Codex managed MCP env should resolve $HOME to a runtime path."
  );

  // --- Claude, Cursor, Gemini: managed keys merged, unmanaged keys kept ---
  const claudeRuntimeDoc = JSON.parse(await fs.readFile(path.join(runtimePath, ".claude.json"), "utf8"));
  const cursorRuntimeDoc = JSON.parse(await fs.readFile(path.join(runtimePath, ".cursor", "mcp.json"), "utf8"));
  const copilotRuntimeDoc = JSON.parse(await fs.readFile(path.join(runtimePath, ".copilot", "mcp-config.json"), "utf8"));
  assertManagedJsonMerged(JSON.stringify(claudeRuntimeDoc), "claude");
  assertManagedJsonMerged(JSON.stringify(cursorRuntimeDoc), "cursor");
  assertManagedJsonMerged(JSON.stringify(copilotRuntimeDoc), "copilot");
  assert.equal(
    claudeRuntimeDoc.mcpServers?.filesystem?.type,
    "stdio",
    "Claude managed stdio servers should use the 'type' field."
  );
  assert.equal(
    "transport" in (claudeRuntimeDoc.mcpServers?.filesystem ?? {}),
    false,
    "Claude managed MCP entries should not include the legacy transport field."
  );
  assert.equal(
    copilotRuntimeDoc.mcpServers?.filesystem?.type,
    "stdio",
    "Copilot managed stdio servers should use the 'type' field."
  );
  assert.deepEqual(
    copilotRuntimeDoc.mcpServers?.filesystem?.tools,
    ["*"],
    "Copilot managed stdio servers should include a permissive tools allowlist."
  );
  assert.equal(
    "transport" in (copilotRuntimeDoc.mcpServers?.filesystem ?? {}),
    false,
    "Copilot managed stdio servers should not include the legacy transport field."
  );

  const geminiRuntimeDoc = JSON.parse(
    await fs.readFile(path.join(runtimePath, ".gemini", "settings.json"), "utf8")
  );
  assertManagedJsonMerged(JSON.stringify(geminiRuntimeDoc), "gemini");
  assert.equal(
    await pathExists(path.join(runtimePath, ".claude", "commands", "unit-test-command.md")),
    true,
    "Claude command bindings should be applied."
  );
  assert.equal(
    await pathExists(path.join(runtimePath, ".cursor", "commands", "unit-test-command.md")),
    true,
    "Cursor command bindings should be applied."
  );
  assert.equal(
    await pathExists(path.join(runtimePath, ".gemini", "commands", "unit-test-command.toml")),
    true,
    "Gemini command bindings should be applied."
  );
  assert.equal(
    await pathExists(path.join(runtimePath, ".codex", "skills", "vendor_imports", "commands", "unit-test-command", "SKILL.md")),
    true,
    "Codex command bindings should be applied."
  );
  const claudeSettingsDoc = JSON.parse(await fs.readFile(path.join(runtimePath, ".claude", "settings.json"), "utf8"));
  assert.equal(
    Array.isArray(claudeSettingsDoc.hooks?.PreToolUse),
    true,
    "Claude apply should merge managed hooks into ~/.claude/settings.json (where Claude Code reads user hooks)."
  );
  assert.equal(
    claudeSettingsDoc.permissions?.allow?.[0],
    "Bash(echo:*)",
    "Claude hook merge should preserve unrelated settings.json keys."
  );
  assert.deepEqual(
    claudeSettingsDoc.hooks?.Stop,
    [{ hooks: [{ type: "command", command: "echo user-stop", onFailure: "block", statusMessage: "Wrapping up" }] }],
    "Claude hook merge should keep hand-written hooks verbatim, including fields skills-sync does not model."
  );
  assert.equal(
    "hooks" in claudeRuntimeDoc,
    false,
    "Claude hooks should no longer be written to ~/.claude.json."
  );
  assert.equal(
    Array.isArray(geminiRuntimeDoc.hooks?.BeforeTool),
    true,
    "Gemini apply should merge managed hooks into the shared settings file."
  );
  assert.equal(claudeRuntimeDoc.settings?.verbose, true, "Claude apply should keep unmanaged settings.");
  assert.equal(geminiRuntimeDoc.ui?.theme, "dark", "Gemini apply should keep unmanaged settings.");

  for (const [label, doc] of [
    ["claude", claudeRuntimeDoc],
    ["cursor", cursorRuntimeDoc],
    ["copilot", copilotRuntimeDoc],
    ["gemini", geminiRuntimeDoc]
  ]) {
    const envValue = doc.mcpServers?.unit_test_env_server?.env?.MCP_TEST_HOME;
    assert.equal(typeof envValue, "string", `${label}: env-bearing managed server should include MCP_TEST_HOME.`);
    assert.equal(envValue === "$HOME", false, `${label}: MCP_TEST_HOME should be expanded at apply time.`);
  }

  // Gemini managed entries must not include a transport field
  for (const [name, server] of Object.entries(geminiRuntimeDoc.mcpServers ?? {})) {
    if (name !== "keep_me") {
      assert.equal(
        "transport" in server,
        false,
        "Gemini managed MCP entries should not include transport."
      );
    }
  }

  // --- Codex vendor_imports: managed skill dirs copied, unmanaged files preserved ---
  const codexUnmanagedMarkerPath = path.join(codexVendorImportsPath, "README.local.txt");
  const codexUnmanagedDirPath = path.join(codexVendorImportsPath, "manual-skills");
  assert.equal(await pathExists(codexUnmanagedMarkerPath), true, "Codex unmanaged marker should remain after apply.");
  assert.equal(await pathExists(codexUnmanagedDirPath), true, "Codex unmanaged directory should remain after apply.");

  for (const entryName of codexSkillEntries) {
    assert.equal(
      await pathExists(path.join(codexVendorImportsPath, entryName)),
      true,
      `Expected codex managed skill binding: ${entryName}`
    );
  }

  // --- Claude, Cursor, Copilot, and Gemini: skills directories linked ---
  for (const skillsPath of [
    path.join(runtimePath, ".claude", "skills"),
    path.join(runtimePath, ".cursor", "skills"),
    path.join(runtimePath, ".copilot", "skills"),
    path.join(runtimePath, ".gemini", "skills")
  ]) {
    assert.equal(await pathExists(skillsPath), true, `Expected linked skills path: ${skillsPath}`);
  }

  assert.equal(
    (await countDiscoverableSkills(path.join(runtimePath, ".claude", "skills"))) > 0,
    true,
    "Claude skills projection should provide at least one top-level discoverable skill."
  );

  assert.equal(
    (await countDiscoverableSkills(path.join(runtimePath, ".cursor", "skills"))) > 0,
    true,
    "Cursor skills projection should provide at least one top-level discoverable skill."
  );

  assert.equal(
    (await countDiscoverableSkills(path.join(runtimePath, ".gemini", "skills"))) > 0,
    true,
    "Gemini skills projection should provide at least one top-level discoverable skill."
  );

  // --- apply --build: re-builds then applies without error ---
  runCli(["apply", "--build", "--profile", "personal"]);
}
