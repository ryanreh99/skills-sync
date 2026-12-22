import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathExists, runCliWithInput } from "../helpers.mjs";

// Failure behaviour that a healthy workspace never exercises: a source that disappears, an agent's
// own MCP servers, upstream commits that do and do not touch a skill, and fail-closed hooks. Every
// scenario has its own home under os.tmpdir() and local git repositories, so none needs the network.

function git(args, cwd) {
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
  assert.equal(result.status, 0, `git ${args.join(" ")} should succeed.\n${result.stderr ?? ""}`);
  return result.stdout.trim();
}

async function writeSkill(root, name, body) {
  await fs.mkdir(path.join(root, name), { recursive: true });
  await fs.writeFile(
    path.join(root, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: Fixture skill ${name}.\n---\n\n# ${name}\n\n${body}\n`,
    "utf8"
  );
}

function commitAll(repo, message) {
  git(["add", "-A"], repo);
  git(["commit", "-m", message], repo);
  return git(["rev-parse", "HEAD"], repo);
}

async function withHome(label, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  const json = (args, expectedStatus = 0) => JSON.parse(cli([...args, "--format", "json"], expectedStatus).stdout);
  try {
    await fs.mkdir(path.join(home, ".claude"), { recursive: true });
    await fs.writeFile(path.join(home, ".claude", "settings.json"), "{\"model\": \"x\"}\n", "utf8");
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    await fs.writeFile(path.join(home, ".codex", "config.toml"), "model = \"x\"\n", "utf8");
    cli(["init"]);
    cli(["use", "personal"]);
    await fn({ home, cli, json });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function runMissingSourceChecks() {
  await withHome("missing-source", async ({ home, cli }) => {
    const source = path.join(home, "source");
    await writeSkill(source, "kept", "Kept.");
    await writeSkill(source, "doomed", "Doomed.");
    cli(["profile", "add-skill", "personal", "--source", source, "--provider", "local-path", "--upstream-id", "src", "--all"]);

    const installed = ["kept", "doomed"].map((name) =>
      path.join(home, ".claude", "skills", `vendor__src__${name}`, "SKILL.md")
    );
    await fs.rm(path.join(source, "doomed"), { recursive: true });
    const failed = cli(["sync"], 1);
    assert.match(failed.stderr, /doomed/, "a missing skill should be named in the error.");
    assert.match(failed.stderr, /'src'/, "the upstream of a missing skill should be named in the error.");
    for (const skill of installed) {
      assert.equal(await pathExists(skill), true, "a failed sync should leave every installed skill in place.");
    }

    await writeSkill(source, "doomed", "Restored.");
    cli(["sync"]);
    assert.match(await fs.readFile(installed[1], "utf8"), /Restored\./, "sync should recover once the source is back.");
    const leftovers = (await fs.readdir(path.join(home, ".skills-sync"))).filter((name) => name.startsWith("internal."));
    assert.deepEqual(leftovers, [], "sync should not leave staging folders behind.");
  });
}

async function runAdoptionChecks() {
  await withHome("adoption", async ({ home, cli, json }) => {
    const codexConfig = path.join(home, ".codex", "config.toml");
    const claudeConfig = path.join(home, ".claude.json");
    const serversPath = path.join(home, ".skills-sync", "workspace", "packs", "personal", "mcp", "servers.json");
    const ownTables = [
      "[mcp_servers.own_tool]",
      "command = \"node\"",
      "args = [\"own.js\"]",
      "startup_timeout_sec = 30",
      "",
      "[mcp_servers.own_tool.env]",
      "OWN_KEY = \"own-value\""
    ].join("\n");
    await fs.writeFile(codexConfig, `model = "x"\n\n${ownTables}\n\n[features]\nmemories = true\n`, "utf8");
    cli(["sync"]);

    const codexRow = json(["agents", "drift", "--dry-run"]).agents.find((agent) => agent.tool === "codex");
    assert.deepEqual(codexRow.drift.mcpServers.extra, ["own_tool"], "an env sub-table is part of its server.");

    const reconcile = cli(["agents", "drift"]);
    assert.match(reconcile.stdout + reconcile.stderr, /own_tool/, "drift should name the server it left alone.");
    const servers = JSON.parse(await fs.readFile(serversPath, "utf8")).servers;
    assert.deepEqual(servers, {}, "drift should not adopt an agent's own MCP server.");
    assert.equal((await fs.readFile(codexConfig, "utf8")).includes(ownTables), true, "Codex's own tables should be untouched.");

    cli(["agents", "drift", "--adopt", "not_there"], 1);
    cli(["agents", "drift", "--adopt", "own_tool", "--dry-run"], 1);
    cli(["agents", "drift", "--adopt", "own_tool"]);
    const adopted = JSON.parse(await fs.readFile(serversPath, "utf8")).servers;
    assert.deepEqual(
      adopted,
      { own_tool: { command: "node", args: ["own.js"], env: { OWN_KEY: "own-value" } } },
      "--adopt should copy the whole server definition, env included."
    );
    const headers = (await fs.readFile(codexConfig, "utf8")).split("\n").filter((line) => /^\[mcp_servers\./.test(line));
    assert.equal(headers.length, 1, `Codex must get one table for an adopted server, got: ${headers.join(" ")}`);
    assert.equal("own_tool" in JSON.parse(await fs.readFile(claudeConfig, "utf8")).mcpServers, true);

    cli(["sync"]);
    cli(["unlink"]);
    const restored = await fs.readFile(codexConfig, "utf8");
    assert.equal(restored.includes(ownTables), true, "unlink should restore the Codex tables it replaced.");
    assert.equal(restored.match(/\[mcp_servers\.own_tool\]/g).length, 1, "unlink should restore them once.");
    assert.equal(restored.includes("memories = true"), true, "other Codex settings should survive.");
  });
}

async function runRefreshChecks() {
  await withHome("refresh", async ({ home, cli, json }) => {
    const repo = path.join(home, "upstream");
    await writeSkill(repo, "alpha", "Version one.");
    await writeSkill(repo, "beta", "Version one.");
    git(["init"], repo);
    git(["checkout", "-B", "main"], repo);
    commitAll(repo, "init");
    cli(["upstream", "add", "up", "--source", repo, "--provider", "git", "--default-ref", "main"]);
    cli(["profile", "add-skill", "personal", "--upstream", "up", "--all"]);

    const lockPath = path.join(home, ".skills-sync", "workspace", "skills-sync.lock.json");
    const readPin = async () => JSON.parse(await fs.readFile(lockPath, "utf8")).pins.find((pin) => pin.upstream === "up").resolvedRevision;
    const installed = (name) => fs.readFile(path.join(home, ".claude", "skills", `vendor__up__${name}`, "SKILL.md"), "utf8");
    const statuses = (payload) => Object.fromEntries(payload.results.map((row) => [row.path, row.status]));

    await fs.writeFile(path.join(repo, "NOTES.md"), "Unrelated.\n", "utf8");
    const unrelated = commitAll(repo, "unrelated");
    assert.deepEqual(
      statuses(json(["profile", "refresh", "personal", "--dry-run"])),
      { alpha: "unchanged", beta: "unchanged" },
      "a commit that does not touch a skill should not report it as changed."
    );
    cli(["profile", "refresh", "personal"]);
    assert.equal(await readPin(), unrelated, "refresh should move the pin even when the skills are unchanged.");

    await writeSkill(repo, "alpha", "Version two.");
    const second = commitAll(repo, "alpha two");
    const unchecked = json(["profile", "inspect", "personal"]);
    assert.equal(unchecked.summary.stale, null, "inspect should not claim a stale count it did not check.");
    const checked = json(["profile", "inspect", "personal", "--check"]);
    assert.equal(checked.summary.stale, 1, "inspect --check should count skills whose upstream content changed.");
    assert.deepEqual(
      checked.imports.filter((item) => item.flags.includes("stale")).map((item) => item.selectionPath),
      ["alpha"]
    );
    assert.match(cli(["profile", "inspect", "personal"]).stdout, /not checked/);
    assert.equal(await readPin(), unrelated, "inspect --check should not move the pin.");

    assert.deepEqual(statuses(json(["profile", "refresh", "personal", "--dry-run"])), { alpha: "changed", beta: "unchanged" });
    assert.equal(await readPin(), unrelated, "a dry run should not move the pin.");
    cli(["profile", "refresh", "personal"]);
    assert.equal(await readPin(), second, "refresh should move the pin.");
    assert.match(await installed("alpha"), /Version two\./, "refresh should install the new git revision.");

    await writeSkill(repo, "alpha", "Version three.");
    await fs.rm(path.join(repo, "beta"), { recursive: true });
    commitAll(repo, "alpha three, beta removed");
    const broken = json(["profile", "refresh", "personal", "--dry-run"], 1);
    assert.deepEqual(statuses(broken), { alpha: "held", beta: "error" }, "one missing skill holds the shared pin.");
    assert.equal(json(["profile", "inspect", "personal", "--check"]).summary.missingUpstream, 1);
    cli(["profile", "refresh", "personal", "--path", "alpha"], 1);
    assert.equal(await readPin(), second, "the pin should stay on the last revision that has every skill.");
    assert.match(await installed("alpha"), /Version two\./);
    assert.match(await installed("beta"), /Version one\./, "the removed skill should stay installed from the pin.");
  });
}

async function runFailClosedHookChecks() {
  await withHome("fail-closed", async ({ home, cli, json }) => {
    cli([
      "profile", "add-hook", "personal", "guard",
      "--event", "beforeTool", "--condition", "Bash", "--command", "guard.py", "--on-failure", "block"
    ]);
    const settings = JSON.parse(await fs.readFile(path.join(home, ".claude", "settings.json"), "utf8"));
    assert.deepEqual(settings.hooks.PreToolUse[0].hooks[0], { type: "command", command: "guard.py", onFailure: "block" });
    const codexHooks = JSON.parse(await fs.readFile(path.join(home, ".codex", "hooks.json"), "utf8"));
    assert.equal("onFailure" in codexHooks.hooks.PreToolUse[0].hooks[0], false, "Codex has no onFailure field.");

    const rows = json(["agents", "drift", "--dry-run"]).agents;
    const messages = (tool) => rows.find((agent) => agent.tool === tool).classes.map((entry) => entry.message).join("\n");
    assert.match(messages("codex"), /onFailure/, "an agent that fails open should be reported.");
    assert.equal(messages("claude"), "", "Claude should match the profile exactly.");

    settings.hooks.PreToolUse[0].hooks[0].onFailure = "continue";
    await fs.writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify(settings), "utf8");
    json(["agents", "drift", "--dry-run"], 1);
    cli(["profile", "add-hook", "personal", "bad", "--event", "beforeTool", "--command", "x", "--on-failure", "maybe"], 1);
  });
}

export async function run() {
  const scenarios = [runMissingSourceChecks, runAdoptionChecks, runRefreshChecks, runFailClosedHookChecks];
  const failures = [];
  for (const scenario of scenarios) {
    try {
      await scenario();
    } catch (error) {
      failures.push(`${scenario.name}: ${error.message}`);
    }
  }
  assert.equal(failures.length, 0, failures.join("\n\n"));
}
