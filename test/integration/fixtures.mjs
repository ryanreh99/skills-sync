import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Builds a targets override pointing all tool paths into runtimePath,
 * and writes it to workspace/manifests/targets.override.json.
 */
export async function writeTargetsOverride(localOverridesPath, runtimePath) {
  const overridePath = path.join(localOverridesPath, "manifests", "targets.override.json");
  const override = {
    codex: {
      homeDir: path.join(runtimePath, ".codex"),
      skillsDir: path.join(runtimePath, ".codex", "skills", "vendor_imports"),
      commandsDir: path.join(runtimePath, ".codex", "skills", "vendor_imports", "commands"),
      mcpConfig: path.join(runtimePath, ".codex", "config.toml"),
      hooksConfig: path.join(runtimePath, ".codex", "hooks.json"),
      instructionsFile: path.join(runtimePath, ".codex", "AGENTS.md"),
      hasNonMcpConfig: true
    },
    claude: {
      homeDir: path.join(runtimePath, ".claude"),
      skillsDir: path.join(runtimePath, ".claude", "skills"),
      commandsDir: path.join(runtimePath, ".claude", "commands"),
      mcpConfig: path.join(runtimePath, ".claude.json"),
      hooksConfig: path.join(runtimePath, ".claude", "settings.json"),
      instructionsFile: path.join(runtimePath, ".claude", "CLAUDE.md"),
      hasNonMcpConfig: true,
      hasNonHookConfig: true
    },
    cursor: {
      homeDir: path.join(runtimePath, ".cursor"),
      skillsDir: path.join(runtimePath, ".cursor", "skills"),
      commandsDir: path.join(runtimePath, ".cursor", "commands"),
      mcpConfig: path.join(runtimePath, ".cursor", "mcp.json"),
      hooksConfig: path.join(runtimePath, ".cursor", "settings.json"),
      hasNonMcpConfig: false
    },
    copilot: {
      homeDir: path.join(runtimePath, ".copilot"),
      skillsDir: path.join(runtimePath, ".copilot", "skills"),
      commandsDir: path.join(runtimePath, ".copilot", "commands"),
      mcpConfig: path.join(runtimePath, ".copilot", "mcp-config.json"),
      hooksConfig: path.join(runtimePath, ".copilot", "hooks.json"),
      instructionsFile: path.join(runtimePath, ".copilot", "copilot-instructions.md"),
      hasNonMcpConfig: false
    },
    gemini: {
      homeDir: path.join(runtimePath, ".gemini"),
      skillsDir: path.join(runtimePath, ".gemini", "skills"),
      commandsDir: path.join(runtimePath, ".gemini", "commands"),
      mcpConfig: path.join(runtimePath, ".gemini", "settings.json"),
      hooksConfig: path.join(runtimePath, ".gemini", "settings.json"),
      instructionsFile: path.join(runtimePath, ".gemini", "GEMINI.md"),
      hasNonMcpConfig: true,
      hasNonHookConfig: true
    }
  };
  await fs.mkdir(path.dirname(overridePath), { recursive: true });
  await fs.writeFile(overridePath, `${JSON.stringify(override, null, 2)}\n`, "utf8");
}

/**
 * Creates pre-existing user-side configs in runtimePath, simulating a real
 * user environment with unmanaged keys that should survive apply/unlink.
 */
export async function seedUserConfigs(runtimePath) {
  const codexVendorImportsPath = path.join(runtimePath, ".codex", "skills", "vendor_imports");
  const codexUnmanagedDirPath = path.join(codexVendorImportsPath, "manual-skills");
  const codexUnmanagedMarkerPath = path.join(codexVendorImportsPath, "README.local.txt");

  await fs.mkdir(path.join(runtimePath, ".codex"), { recursive: true });
  await fs.mkdir(codexVendorImportsPath, { recursive: true });
  await fs.mkdir(path.join(runtimePath, ".cursor"), { recursive: true });
  await fs.mkdir(path.join(runtimePath, ".copilot"), { recursive: true });
  await fs.mkdir(path.join(runtimePath, ".gemini"), { recursive: true });
  await fs.mkdir(codexUnmanagedDirPath, { recursive: true });
  await fs.writeFile(codexUnmanagedMarkerPath, "keep me\n", "utf8");

  await fs.writeFile(
    path.join(runtimePath, ".codex", "config.toml"),
    [
      'model = "gpt-5-codex"',
      "",
      '[mcp_servers."keep_me"]',
      'transport = "stdio"',
      'command = "echo"',
      'args = ["keep"]',
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(runtimePath, ".claude.json"),
    `${JSON.stringify(
      {
        mcpServers: { keep_me: { transport: "stdio", command: "echo", args: ["keep"] } },
        settings: { verbose: true }
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  await fs.mkdir(path.join(runtimePath, ".claude"), { recursive: true });
  await fs.writeFile(
    path.join(runtimePath, ".claude", "settings.json"),
    `${JSON.stringify(
      {
        permissions: { allow: ["Bash(echo:*)"] },
        // A hand-written hook with fields skills-sync does not model; sync must leave it untouched.
        hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-stop", onFailure: "block", statusMessage: "Wrapping up" }] }] }
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  await fs.writeFile(
    path.join(runtimePath, ".claude", "CLAUDE.md"),
    "# Personal Claude notes\n\nunmanaged content that must survive\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(runtimePath, ".cursor", "mcp.json"),
    `${JSON.stringify(
      { mcpServers: { keep_me: { transport: "stdio", command: "echo", args: ["keep"] } } },
      null,
      2
    )}\n`,
    "utf8"
  );
  await fs.writeFile(
    path.join(runtimePath, ".copilot", "mcp-config.json"),
    `${JSON.stringify(
      {
        mcpServers: { keep_me: { transport: "stdio", command: "echo", args: ["keep"] } },
        editor: { chat: { autoSuggest: true } }
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  await fs.writeFile(
    path.join(runtimePath, ".gemini", "settings.json"),
    `${JSON.stringify(
      {
        mcpServers: { keep_me: { transport: "stdio", command: "echo", args: ["keep"] } },
        ui: { theme: "dark" }
      },
      null,
      2
    )}\n`,
    "utf8"
  );
}

/**
 * Writes the personal-pack entries that the manage suite leaves behind and the
 * runtime phases (apply, agent drift, sync, ...) assert on, so the runtime group
 * can run in its own run root without replaying phases 1-6. Keep in step with
 * the add-command / add-hook / add-mcp cases in suites/manage.mjs.
 */
export async function seedRuntimeGroupPack(localOverridesPath) {
  const packRoot = path.join(localOverridesPath, "packs", "personal");
  const writeJson = async (relativePath, value) => {
    const target = path.join(packRoot, relativePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  };

  await writeJson(path.join("commands", "commands.json"), {
    schemaVersion: 1,
    commands: [
      {
        id: "unit-test-command",
        name: "unit-test-command",
        description: "Command fixture",
        body: "Explain the current change set.",
        args: [{ name: "context" }],
        tags: ["fixture"]
      }
    ]
  });
  await writeJson(path.join("hooks", "hooks.json"), {
    schemaVersion: 1,
    hooks: [
      {
        id: "unit-test-hook",
        name: "unit-test-hook",
        event: "beforeTool",
        action: { type: "shell", payload: "echo hook-fixture" }
      }
    ]
  });

  const serversPath = path.join(packRoot, "mcp", "servers.json");
  const servers = JSON.parse(await fs.readFile(serversPath, "utf8"));
  Object.assign(servers.servers, {
    unit_test_atlassian_server: { url: "https://mcp.atlassian.com/v1/mcp" },
    unit_test_dash_args_server: {
      command: "npx",
      args: ["-y", "example-mcp-server@latest", "--transport", "stdio"]
    },
    unit_test_env_server: { command: "node", args: ["run"], env: { MCP_TEST_HOME: "$HOME" } },
    unit_test_http_server: { url: "https://example.com/mcp" },
    unit_test_sse_server: { url: "https://example.com/sse", transport: "sse" }
  });
  await fs.writeFile(serversPath, `${JSON.stringify(servers, null, 2)}\n`, "utf8");
}

/**
 * Asserts that the JSON string contains managed MCP keys blended with the
 * pre-existing unmanaged keep_me key.
 */
export function assertManagedJsonMerged(content, label) {
  const doc = JSON.parse(content);
  assert.equal(typeof doc.mcpServers, "object", `${label}: mcpServers should be an object.`);
  assert.equal("keep_me" in doc.mcpServers, true, `${label}: expected unmanaged key keep_me.`);
  const managed = Object.keys(doc.mcpServers).filter((key) => key !== "keep_me");
  assert.equal(managed.length > 0, true, `${label}: expected managed keys.`);
}

/**
 * Asserts that managed MCP keys have been removed but unmanaged ones remain.
 */
export function assertManagedJsonRemoved(content, label) {
  const doc = JSON.parse(content);
  const managed = Object.keys(doc.mcpServers ?? {}).filter((key) => key !== "keep_me");
  assert.equal(managed.length, 0, `${label}: managed keys should be removed by unlink.`);
  assert.equal("keep_me" in (doc.mcpServers ?? {}), true, `${label}: unmanaged key should remain.`);
}
