import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathExists, runCliWithInput } from "../helpers.mjs";
import { createDirectoryBinding, detectOsName } from "../../../src/infra/internal/core.js";

// Who owns what: the user's own skills, commands and MCP settings next to the profile's, edits made
// inside synced folders, a sync that fails halfway, and which agent receives which skill or server.
// Every scenario has its own home under os.tmpdir().

const skillText = (name, body, header = "") => `---\nname: ${name}\ndescription: Fixture skill ${name}.\n${header}---\n\n# ${name}\n\n${body}\n`;

async function write(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

const read = (filePath) => fs.readFile(filePath, "utf8");
const readJson = async (filePath) => JSON.parse(await read(filePath));
const isLink = async (filePath) => (await fs.lstat(filePath)).isSymbolicLink();

async function withHome(label, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-own-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  try {
    for (const [agent, file, content] of [
      [".claude", "settings.json", "{\"model\": \"x\"}\n"],
      [".codex", "config.toml", "model = \"x\"\n"],
      [".cursor", "own.json", "{\"id\": 1}\n"],
      [".copilot", "own.json", "{\"id\": 1}\n"],
      [".gemini", "settings.json", "{\"theme\": \"x\"}\n"]
    ]) {
      await write(path.join(home, agent, file), content);
    }
    cli(["init"]);
    cli(["use", "personal"]);
    const pack = path.join(home, ".skills-sync", "workspace", "packs", "personal");
    await fn({
      home,
      cli,
      pack,
      skills: (agent) => path.join(home, agent, ...(agent === ".codex" ? ["skills", "vendor_imports"] : ["skills"])),
      addSkill: (name, body = "Profile version.", header = "") => write(path.join(pack, "skills", name, "SKILL.md"), skillText(name, body, header))
    });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function runCoexistenceChecks() {
  await withHome("coexist", async ({ home, cli, skills, addSkill }) => {
    const claude = skills(".claude");
    const ownSkill = path.join(claude, "own-skill", "SKILL.md");
    const clash = path.join(claude, "shared-name", "SKILL.md");
    const ownCommand = path.join(home, ".claude", "commands", "own.md");
    await write(ownSkill, skillText("own-skill", "Mine."));
    await write(clash, skillText("shared-name", "My version."));
    await write(ownCommand, "Mine.\n");
    await addSkill("from-profile");
    await addSkill("shared-name");
    cli(["profile", "add-command", "personal", "greet", "--body", "Say hello.", "--no-sync"]);

    const first = cli(["sync"]);
    assert.match(first.stderr, /Kept your own .*shared-name/, "a name clash should be reported.");
    assert.equal(await isLink(claude), false, "the agent's skills folder should stay a real folder.");
    assert.equal(await isLink(path.join(claude, "from-profile")), true, "a profile skill should be linked next to the user's own.");
    assert.match(await read(clash), /My version\./, "the user's skill should win over a profile skill of the same name.");
    assert.match(await read(path.join(skills(".cursor"), "shared-name", "SKILL.md")), /Profile version\./, "other agents should still receive it.");
    assert.equal(await pathExists(path.join(home, ".claude", "commands", "greet.md")), true);

    const drift = JSON.parse(cli(["agents", "drift", "--dry-run", "--format", "json"]).stdout);
    const codes = drift.agents.find((agent) => agent.tool === "claude").classes.map((item) => item.code);
    assert.equal(codes.includes("kept-own-skill"), true, "a kept skill should be a warning, not drift.");
    assert.match(cli(["doctor"]).stderr, /uses your own .*shared-name/);

    // A command file is a copy, so an edit to it is set aside instead of blocking the next sync.
    await write(path.join(home, ".claude", "commands", "greet.md"), "Edited.\n");
    assert.match(cli(["sync"]).stderr, /greet\.md was edited since the last sync/);
    const commands = await fs.readdir(path.join(home, ".claude", "commands"));
    assert.equal(commands.some((name) => name.startsWith("greet.md.skills-sync-backup-")), true);
    assert.match(await read(path.join(home, ".claude", "commands", "greet.md")), /Say hello\./);

    // A link that the user replaced with a folder is the user's from then on.
    await fs.unlink(path.join(claude, "from-profile"));
    await write(path.join(claude, "from-profile", "SKILL.md"), skillText("from-profile", "Taken over."));
    cli(["sync"]);
    assert.match(await read(path.join(claude, "from-profile", "SKILL.md")), /Taken over\./);

    cli(["unlink"]);
    for (const file of [ownSkill, clash, ownCommand]) {
      assert.equal(await pathExists(file), true, `unlink should leave the user's own file: ${file}`);
    }
    assert.equal(await pathExists(skills(".cursor")), false, "unlink should remove a folder that sync created and nobody used.");
  });
}

async function runEditRescueChecks() {
  await withHome("edits", async ({ home, cli, skills, addSkill }) => {
    const claude = skills(".claude");
    const workspace = path.join(home, ".skills-sync", "workspace");
    const backups = async () => fs.readdir(path.join(workspace, "backups")).catch(() => []);
    await addSkill("notes");
    cli(["sync"]);
    cli(["sync"]);
    assert.deepEqual(await backups(), [], "syncs without edits should save nothing.");

    await write(path.join(claude, "notes", "SKILL.md"), skillText("notes", "Edited in the agent's folder."));
    await write(path.join(claude, "notes", "extra.md"), "Added in the agent's folder.\n");
    assert.match(cli(["sync", "--dry-run"]).stdout, /Save your version first:[\s\S]*all-agents: notes -> .*agent-edits-/);
    assert.deepEqual(await backups(), [], "a dry run should save nothing.");

    assert.match(cli(["sync"]).stderr, /Saved to .*agent-edits-/);
    const [saved] = await backups();
    const savedSkill = path.join(workspace, "backups", saved, "all-agents", "skills", "notes");
    assert.match(await read(path.join(savedSkill, "SKILL.md")), /Edited in the agent's folder\./);
    assert.match(await read(path.join(savedSkill, "extra.md")), /Added in the agent's folder\./);
    assert.match(await read(path.join(claude, "notes", "SKILL.md")), /Profile version\./);
    cli(["sync"]);
    assert.equal((await backups()).length, 1, "a saved edit should not be saved again.");
  });
}

/** One copy of a skill serves every agent that takes it unchanged; an agent that needs a rewritten one gets its own. */
async function runSharedCopyChecks() {
  await withHome("shared", async ({ home, cli, skills, addSkill }) => {
    const internal = path.join(home, ".skills-sync", "internal");
    const agents = [".claude", ".codex", ".cursor", ".copilot", ".gemini"];
    const group = path.join(skills(".codex"), "team");
    await addSkill("plain");
    await addSkill("asked", "Only when asked.", "disable-model-invocation: true\n");
    await addSkill("team/tool");
    await addSkill("team/tool/inner");
    cli(["sync"]);

    const locate = async (agent, name) => path.relative(await fs.realpath(internal), await fs.realpath(path.join(skills(agent), name)));
    for (const agent of agents) {
      assert.equal(await locate(agent, "plain"), path.join("common", "skills", "plain"), `${agent} should use the shared copy.`);
      const askedRoot = agent === ".codex" ? path.join(".codex", "skills") : path.join("common", "skills");
      assert.equal(await locate(agent, "asked"), path.join(askedRoot, "asked"));
    }
    assert.deepEqual(await fs.readdir(path.join(internal, ".claude", "skills")), [], "an unchanged skill should not be copied per agent.");
    assert.equal(await locate(".claude", "vendor__team__tool__inner"), path.join("common", "skills", "team", "tool", "inner"));

    const drift = JSON.parse(cli(["agents", "drift", "--dry-run", "--format", "json"]).stdout);
    assert.deepEqual(
      drift.agents.flatMap((agent) => (agent.classes ?? []).filter((issue) => issue.code === "extra-skill")),
      [],
      "a skill inside another one is not unexpected."
    );
    assert.equal(await isLink(group), false, "a folder that groups skills should be a real one.");
    await write(path.join(group, "mine", "SKILL.md"), skillText("mine", "Made next to the synced skills."));
    cli(["profile", "set-skill", "team/tool", "--manual"]);
    assert.equal(await locate(".codex", "team/tool"), path.join(".codex", "skills", "team", "tool"), "a rewritten skill should be the agent's own copy.");
    assert.match(await read(path.join(group, "tool", "agents", "openai.yaml")), /allow_implicit_invocation: false/);
    assert.equal(await pathExists(path.join(group, "tool", "inner", "SKILL.md")), true);
    const listed = JSON.parse(cli(["list", "skills", "--format", "json"]).stdout).skills.map((item) => item.name);
    assert.deepEqual(listed.sort(), ["asked", "plain", "team/tool"], "a folder that groups skills is not a skill.");
    cli(["agents", "drift", "--dry-run"]);
    cli(["doctor"]);
    cli(["profile", "set-skill", "team/tool", "--agents", "claude"]);
    const reaches = (agent) => pathExists(path.join(skills(agent), "vendor__team__tool__inner"));
    assert.deepEqual([await reaches(".claude"), await reaches(".cursor")], [true, false], "an inner skill goes where the outer one goes.");
    cli(["agents", "drift", "--dry-run"]);
    cli(["unlink"]);
    assert.deepEqual(await fs.readdir(group), ["mine"], "unlink should keep the user's own skill and its folder.");
  });
}

/** Up to 1.4, the whole skills folder was one link, so a skill made there lived in the generated runtime. */
async function runWholeFolderLinkChecks() {
  await withHome("whole-folder", async ({ home, cli, skills, addSkill }) => {
    const claude = skills(".claude");
    const commands = path.join(home, ".claude", "commands");
    const runtime = path.join(home, ".skills-sync", "internal", ".claude");
    const statePath = path.join(home, ".skills-sync", "workspace", "state", "active-profile.json");
    await addSkill("notes");
    cli(["profile", "add-command", "personal", "greet", "--body", "Say hello.", "--no-sync"]);
    cli(["sync"]);

    const state = await readJson(statePath);
    const isClaudeEntry = (binding) => binding.tool === "claude" && ["dir", "command-dir", "command-file"].includes(binding.kind);
    for (const binding of state.bindings.filter(isClaudeEntry)) {
      await fs.unlink(binding.targetPath);
    }
    state.bindings = state.bindings.filter((binding) => !isClaudeEntry(binding));
    for (const [kind, target, source] of [
      ["dir", claude, path.join(runtime, "skills")],
      ["command-dir", commands, path.join(runtime, "commands")]
    ]) {
      await fs.rmdir(target);
      const method = await createDirectoryBinding(source, target, detectOsName());
      state.bindings.push({ tool: "claude", kind, targetPath: target, sourcePath: source, method, hash: null, managedBy: "skills-sync" });
    }
    delete state.createdDirectories;
    delete state.keptOwn;
    // That runtime also held a copy of every skill per agent, and no list of where they are.
    await fs.cp(path.join(runtime, "..", "common", "skills"), path.join(runtime, "skills"), { recursive: true });
    await fs.rm(path.join(runtime, "skills.json"));
    await fs.writeFile(statePath, JSON.stringify(state), "utf8");
    await fs.rm(path.join(home, ".skills-sync", "internal", "common", "agent-files.json"));
    await write(path.join(claude, "made-here", "SKILL.md"), skillText("made-here", "Made in the agent's folder."));
    await write(path.join(claude, "made-here", "scripts", "run.sh"), "echo hi\n");
    await write(path.join(commands, "mine.md"), "My command.\n");
    await write(path.join(claude, "notes", "SKILL.md"), skillText("notes", "Edited."));

    const upgraded = cli(["sync"]);
    assert.match(upgraded.stdout, /Kept your own claude skill 'made-here'/);
    assert.match(upgraded.stderr, /claude: notes/, "an edited skill should be named.");
    for (const folder of [claude, commands, path.join(claude, "made-here")]) {
      assert.equal(await isLink(folder), false, `${folder} should be a real folder after the upgrade.`);
    }
    assert.match(await read(path.join(claude, "made-here", "SKILL.md")), /Made in the agent's folder\./);
    assert.equal(await pathExists(path.join(claude, "made-here", "scripts", "run.sh")), true);
    assert.equal(await read(path.join(commands, "mine.md")), "My command.\n");
    assert.equal(await isLink(path.join(claude, "notes")), true);
    cli(["sync"]);
    assert.equal(await pathExists(path.join(claude, "made-here", "SKILL.md")), true, "it should survive later syncs too.");
    cli(["doctor"]);
  });
}

async function runFailedSyncChecks() {
  await withHome("failed", async ({ home, cli, skills, addSkill }) => {
    await addSkill("notes");
    cli(["profile", "add-mcp", "personal", "server", "--command", "node", "--no-sync"]);
    cli(["profile", "add-command", "personal", "greet", "--body", "Say hello.", "--no-sync"]);
    cli(["sync"]);
    const claudeConfig = path.join(home, ".claude.json");
    const before = await read(claudeConfig);

    // Gemini's config comes after Claude's, so by then sync has already replaced most bindings.
    const geminiConfig = path.join(home, ".gemini", "settings.json");
    const geminiText = await read(geminiConfig);
    await fs.writeFile(geminiConfig, "{ not json", "utf8");
    const failed = cli(["sync"], 2);
    assert.match(failed.stderr, /settings\.json/, "the file that stopped the sync should be named.");
    assert.equal(await pathExists(path.join(skills(".claude"), "notes", "SKILL.md")), true, "a failed sync should leave skills installed.");
    assert.equal(await pathExists(path.join(home, ".claude", "commands", "greet.md")), true);
    assert.deepEqual(JSON.parse(await read(claudeConfig)), JSON.parse(before), "a failed sync should leave MCP servers configured.");

    await fs.writeFile(geminiConfig, geminiText, "utf8");
    cli(["sync"]);
    cli(["doctor"]);
    await fs.rm(path.join(home, ".skills-sync", "workspace", "state", "active-profile.json"));
    assert.match(cli(["doctor"], 1).stdout, /no record of installed links/, "doctor should not pass when the record of links is gone.");
    cli(["sync"]);
    cli(["unlink"]);
    cli(["doctor"]);
  });
}

async function runMcpOwnershipChecks() {
  await withHome("mcp", async ({ home, cli }) => {
    const codexConfig = path.join(home, ".codex", "config.toml");
    const claudeConfig = path.join(home, ".claude.json");
    const ownCodex = [
      "[mcp_servers.tool]",
      "command = \"node\"",
      "args = [",
      "  \"own.js\"",
      "]",
      "startup_timeout_sec = 45",
      "enabled_tools = [",
      "  \"read\"",
      "]",
      "",
      "[mcp_servers.tool.tools.read]",
      "approval_mode = \"approve\"",
      "",
      "[mcp_servers.remote]",
      "url = \"https://own.example.com/mcp\"",
      "bearer_token_env_var = \"OWN_TOKEN\""
    ].join("\n");
    await fs.writeFile(codexConfig, `model = "x"\n\n${ownCodex}\n`, "utf8");
    await fs.writeFile(
      claudeConfig,
      JSON.stringify({ mcpServers: { tool: { command: "node", args: ["own.js"], timeout: 9000 }, remote: { type: "http", url: "https://own.example.com/mcp", headers: { Authorization: "Bearer own" } } } }),
      "utf8"
    );
    cli(["profile", "add-mcp", "personal", "tool", "--command", "node", "--arg", "profile.js", "--no-sync"]);
    cli(["profile", "add-mcp", "personal", "remote", "--url", "https://profile.example.com/mcp", "--no-sync"]);

    for (let round = 0; round < 2; round += 1) {
      cli(["sync"]);
      const toml = await read(codexConfig);
      assert.match(toml, /args = \["profile\.js"\]/);
      assert.equal(toml.match(/startup_timeout_sec = 45/g)?.length, 1, "a timeout should survive a sync, once.");
      assert.match(toml, /enabled_tools = \[\n {2}"read"\n\]/);
      assert.match(toml, /\[mcp_servers\.tool\.tools\.read\]\napproval_mode = "approve"/);
      assert.doesNotMatch(toml, /bearer_token_env_var/, "auth must not follow a name to a different address.");
      const { mcpServers } = await readJson(claudeConfig);
      assert.equal(mcpServers.tool.timeout, 9000);
      assert.deepEqual(mcpServers.tool.args, ["profile.js"]);
      assert.equal("headers" in mcpServers.remote, false, "auth must not follow a name to a different address.");
    }

    // Codex writes into the managed block on its own: approvals for our server, and tables of its own.
    await fs.writeFile(
      codexConfig,
      (await read(codexConfig)).replace(/(\[mcp_servers\.tool\.tools\.read\]\napproval_mode = "approve")/, "$1\n\n[mcp_servers.tool.tools.write]\napproval_mode = \"approve\"\n\n[desktop]\ntheme = \"dark\"\n\n[mcp_servers.added_by_codex]\ncommand = \"added\""),
      "utf8"
    );
    cli(["sync"]);
    const afterCodex = await read(codexConfig);
    for (const text of ["[mcp_servers.tool.tools.write]", "[desktop]", "theme = \"dark\"", "[mcp_servers.added_by_codex]"]) {
      assert.equal(afterCodex.split(text).length, 2, `sync should keep exactly one ${text}.`);
    }

    const edited = await readJson(claudeConfig);
    edited.mcpServers.tool.args = ["edited.js"];
    await fs.writeFile(claudeConfig, JSON.stringify(edited), "utf8");
    assert.match(cli(["sync"]).stderr, /'tool' was edited in .*\.claude\.json/, "a replaced edit should be reported.");
    assert.doesNotMatch(cli(["sync"]).stderr, /was edited in/, "an unchanged server should not be reported.");

    cli(["unlink"]);
    const restored = await read(codexConfig);
    assert.match(restored, /"own\.js"/);
    assert.match(restored, /bearer_token_env_var = "OWN_TOKEN"/);
    assert.equal((await readJson(claudeConfig)).mcpServers.remote.headers.Authorization, "Bearer own");
  });
}

async function runUsageChecks() {
  await withHome("usage", async ({ home, cli, pack, skills, addSkill }) => {
    const installed = async (agent, name) => pathExists(path.join(skills(agent), name, "SKILL.md"));
    const agents = [".claude", ".codex", ".cursor", ".copilot", ".gemini"];
    await addSkill("plain");
    await write(path.join(pack, "skills", "plain", "scripts", "run.sh"), "echo hi\n");
    await write(path.join(pack, "skills", "plain", "helpers", "note.md"), "Note.\n");
    await addSkill("asked", "Only when asked.", "disable-model-invocation: true\n");
    await write(path.join(pack, "skills", "asked", "agents", "openai.yaml"), "interface:\n  display_name: \"Asked\"\n");
    cli(["sync"]);
    for (const agent of agents) {
      for (const file of [["scripts", "run.sh"], ["helpers", "note.md"]]) {
        assert.equal(await pathExists(path.join(skills(agent), "plain", ...file)), true, `${agent} should receive ${file.join("/")}.`);
      }
    }
    const codexPolicy = (name) => read(path.join(skills(".codex"), name, "agents", "openai.yaml"));
    assert.match(await codexPolicy("asked"), /display_name: "Asked"\npolicy:\n {2}allow_implicit_invocation: false/);
    assert.doesNotMatch(await read(path.join(pack, "skills", "asked", "agents", "openai.yaml")), /policy/, "the source must stay as it is.");

    const warnsAboutGemini = ({ stdout, stderr }) => /Gemini CLI cannot be told that/.test(stdout + stderr);
    assert.ok(warnsAboutGemini(cli(["profile", "set-skill", "plain", "--manual", "--no-sync"])));
    assert.ok(!warnsAboutGemini(cli(["profile", "set-skill", "plain", "--agents", "claude,codex", "--manual"])));
    assert.deepEqual(await Promise.all(agents.map((agent) => installed(agent, "plain"))), [true, true, false, false, false]);
    assert.match(await read(path.join(skills(".claude"), "plain", "SKILL.md")), /disable-model-invocation: true/);
    assert.match(await codexPolicy("plain"), /allow_implicit_invocation: false/);
    cli(["agents", "drift", "--dry-run"]);
    cli(["doctor"]);

    cli(["profile", "set-skill", "personal", "asked", "--auto"]);
    assert.doesNotMatch(await read(path.join(skills(".claude"), "asked", "SKILL.md")), /disable-model-invocation/);
    assert.doesNotMatch(await codexPolicy("asked"), /allow_implicit_invocation: false/);
    cli(["profile", "set-skill", "asked", "--disable"]);
    assert.equal(await installed(".claude", "asked"), false, "a disabled skill should reach no agent.");
    const listed = JSON.parse(cli(["list", "skills", "--format", "json"]).stdout).skills;
    assert.equal(listed.find((item) => item.name === "asked").enabled, false, "a disabled skill should still be listed.");
    cli(["agents", "drift", "--dry-run"]);

    const manifest = path.join(home, "manifest.json");
    cli(["workspace", "export", "--output", manifest]);
    cli(["profile", "set-skill", "asked", "--enable", "--default-invocation"]);
    cli(["profile", "set-skill", "plain", "--all-agents", "--default-invocation"]);
    assert.deepEqual(await Promise.all(agents.map((agent) => installed(agent, "asked"))), agents.map(() => true));
    assert.deepEqual(await readJson(path.join(pack, "skills.json")), { schemaVersion: 1, skills: {} });
    cli(["workspace", "import", "--input", manifest, "--replace"]);
    assert.deepEqual((await readJson(path.join(pack, "skills.json"))).skills.asked, { enabled: false, invocation: "auto" });

    cli(["profile", "add-mcp", "personal", "team/server", "--command", "node", "--no-sync"]);
    cli(["profile", "set-mcp", "team/server", "--agents", "claude"]);
    assert.deepEqual(Object.keys((await readJson(path.join(home, ".claude.json"))).mcpServers), ["team_server"]);
    assert.doesNotMatch(await read(path.join(home, ".codex", "config.toml")), /team\/server/);
    cli(["doctor"]);
    cli(["agents", "drift", "--dry-run"]);
    cli(["profile", "add-mcp", "personal", "team/server", "--command", "deno"]);
    assert.doesNotMatch(await read(path.join(home, ".codex", "config.toml")), /team\/server/, "updating a server should keep its agents.");
    cli(["profile", "set-mcp", "team/server", "--disable"]);
    assert.deepEqual((await readJson(path.join(home, ".claude.json"))).mcpServers, {});
    cli(["doctor"]);

    assert.match(cli(["profile", "set-skill", "nope", "--disable"], 2).stderr, /'nope' is not in this profile/);
    assert.match(cli(["profile", "set-skill", "plain"], 2).stderr, /Nothing to change/);
  });
}

async function runVisibilityChecks() {
  await withHome("visible", async ({ home, cli, addSkill }) => {
    const source = path.join(home, "source");
    await write(path.join(source, "first", "SKILL.md"), skillText("first", "One."));
    await write(path.join(source, "left-out", "SKILL.md"), skillText("left-out", "Not wanted."));
    cli(["profile", "add-skill", "personal", "--source", source, "--provider", "local-path", "--upstream-id", "src", "--path", "first"]);
    assert.match(cli(["sync"]).stdout, /No imported skill changed/);
    await write(path.join(source, "first", "SKILL.md"), skillText("first", "Two."));
    await write(path.join(source, "later", "SKILL.md"), skillText("later", "New."));
    const changed = cli(["sync"]).stdout;
    assert.match(changed, /New or changed skills: src\/first\./);
    assert.match(changed, /New in 'src' but not in profile 'personal': later\. To add: .*--path later/);
    assert.doesNotMatch(changed, /left-out/, "a skill that was left out from the start should not be suggested.");

    cli(["profile", "add-mcp", "personal", "keyed", "--command", "node", "--arg", "--api-key", "--arg", "abc123", "--env", "API_TOKEN=hunter2", "MODE=fast", "--no-sync"]);
    for (const args of [["list", "mcps"], ["profile", "show"], ["list", "mcps", "--format", "json"]]) {
      const output = cli(args).stdout;
      assert.doesNotMatch(output, /hunter2|abc123/, `'${args.join(" ")}' should not print secrets.`);
      assert.match(output, /fast/, "ordinary values should stay visible.");
    }

    cli(["profile", "new-skill", "fresh-skill"]);
    cli(["profile", "new-skill", "described", "--description", "Reviews: code, and tests."]);
    const pack = path.join(home, ".skills-sync", "workspace", "packs", "personal", "skills");
    assert.match(await read(path.join(pack, "described", "SKILL.md")), /^---\nname: described\ndescription: "Reviews: code, and tests\."\n---\n/);
    await write(path.join(pack, "bare", "SKILL.md"), "# bare\n\nNo header.\n");
    await addSkill("long", `${"Filler text. ".repeat(1700)}\n\n## Rules at the end\n\nImportant.`);
    const synced = cli(["sync"]).stderr;
    assert.match(synced, /Skill 'long': .*can be lost: Rules at the end/);
    assert.match(synced, /Skill 'bare': SKILL\.md does not start with/);
    const report = JSON.parse(cli(["doctor", "--skills", "--format", "json"], 1).stdout);
    const codesOf = (name) => report.skills.find((skill) => skill.name === name).issues.map((issue) => issue.code);
    assert.deepEqual(codesOf("bare"), ["missing-header"]);
    assert.deepEqual(codesOf("fresh-skill"), ["placeholder-description"]);
    assert.deepEqual(codesOf("described"), []);
    assert.deepEqual(codesOf("long"), ["long-body"]);
    assert.match(cli(["doctor", "--skills"], 1).stdout, /Skill list, claude/);
  });
}

export const scenarios = [
  runSharedCopyChecks,
  runCoexistenceChecks,
  runEditRescueChecks,
  runWholeFolderLinkChecks,
  runFailedSyncChecks,
  runMcpOwnershipChecks,
  runUsageChecks,
  runVisibilityChecks
];
