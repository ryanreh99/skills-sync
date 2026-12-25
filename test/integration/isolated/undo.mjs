import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cliPath, pathExists, repoRoot, runCliWithInput } from "../helpers.mjs";

// A sync does all of its work or none of it: with any write failing, with the process stopped at any write,
// with files it cannot read, and with a second sync at the same time. And a dry run says what a sync does.

async function write(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

const read = (filePath) => fs.readFile(filePath, "utf8");
const skillText = (name) => `---\nname: ${name}\ndescription: Fixture skill ${name}.\n---\n\n# ${name}\n`;

async function withHome(label, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-undo-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  const workspace = path.join(home, ".skills-sync", "workspace");
  try {
    await write(path.join(home, ".claude", "settings.json"), { model: "x" });
    await write(path.join(home, ".codex", "config.toml"), "model = \"x\"\n");
    await write(path.join(home, ".gemini", "settings.json"), { theme: "x" });
    cli(["init"]);
    cli(["use", "personal"]);
    await write(path.join(workspace, "packs", "personal", "skills", "notes", "SKILL.md"), skillText("notes"));
    cli(["profile", "add-mcp", "personal", "server", "--command", "node", "--no-sync"]);
    cli(["profile", "add-command", "personal", "hello", "--body", "Say hello.", "--no-sync"]);
    await fn({ home, env, cli, workspace, statePath: path.join(workspace, "state", "active-profile.json") });
    // unlink removes the links into the runtime first, so the recursive delete follows none. A home whose
    // scenario failed stays, to be looked at.
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  } catch (error) {
    error.message += `\nThe home is still there: ${home}`;
    throw error;
  }
}

/** Every path under the home with its content or link target, except the clones. */
async function snapshot(root) {
  const found = {};
  const visit = async (relative) => {
    for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const next = path.join(relative, entry.name);
      const absolute = path.join(root, next);
      if (entry.name === "upstreams_cache") {
        continue;
      }
      if (entry.isSymbolicLink()) {
        found[next] = `link to ${await fs.readlink(absolute)}`;
      } else if (entry.isDirectory()) {
        found[next] = "folder";
        await visit(next);
      } else {
        found[next] = (await fs.readFile(absolute)).toString("base64");
      }
    }
  };
  await visit("");
  return found;
}

/** Runs failing-writes.mjs in a new home and returns its report. */
async function runSyncProgram(mode) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-undo-${mode}-`));
  const program = path.join(repoRoot, "test", "integration", "failing-writes.mjs");
  const result = spawnSync(process.execPath, [program, home, mode], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  await fs.rm(home, { recursive: true, force: true });
  return JSON.parse(result.stdout);
}

async function failEveryWrite(mode) {
  const { summary, errorsFound } = await runSyncProgram(mode);
  for (const { label, failures, writes } of summary) {
    process.stdout.write(`[tests]   ${label}: undone after ${failures} of its ${writes} writes\n`);
  }
  assert.deepEqual(errorsFound, []);
  assert.equal(summary.every((item) => item.failures > 30), true, "most of the writes should have been made to fail.");
}

async function runBusyAgentChecks() {
  assert.deepEqual(await runSyncProgram("busy"), {
    savedMeanwhile: true,
    servers: ["first", "own"],
    own: { own: { command: "node", args: ["mine"], timeout: 5 } }
  });
}

async function runFailedWriteChecks() {
  await failEveryWrite("once");
}

async function runStoppedProcessChecks() {
  await failEveryWrite("stopped");
}

/** Everything that cannot be read is named in one go, and nothing is written before that. */
async function runBrokenFileChecks() {
  await withHome("broken", async ({ home, cli, statePath }) => {
    const claude = path.join(home, ".claude.json");
    const gemini = path.join(home, ".gemini", "settings.json");
    const codex = path.join(home, ".codex", "config.toml");
    await write(codex, "model = \n");
    await write(claude, { mcpServers: ["not", "an", "object"] });
    await write(gemini, "{ not json");
    const before = await snapshot(home);
    const refused = cli(["sync"], 2).stderr;
    assert.match(refused, /Nothing was changed/);
    assert.match(refused, /'mcpServers' in .*\.claude\.json must be an object/);
    assert.match(refused, /settings\.json is not valid JSON/);
    assert.match(refused, /config\.toml is not valid TOML/);
    assert.doesNotMatch(refused, /settings-copies/, "a message should name the user's file, not a temporary one.");
    assert.deepEqual(await snapshot(home), before, "a refused first sync should leave no trace.");
    const preview = cli(["sync", "--dry-run"], 2).stderr;
    assert.match(preview, /config\.toml[\s\S]*\.claude\.json[\s\S]*settings\.json/, "a dry run should name them too.");

    await write(codex, "model = \"x\"\n");
    await write(claude, {});
    await write(gemini, { theme: "x" });
    cli(["sync"]);
    const state = await read(statePath);
    assert.equal(JSON.parse(state).schemaVersion, 1);

    // The record of what is installed: damaged, from a newer version, and from one that wrote no version.
    await write(gemini, "{ not json");
    for (const [content, pattern] of [
      [state.slice(0, 200), /is damaged: .*active-profile\.json/],
      ["", /is damaged: .*active-profile\.json/],
      [{ profile: "personal" }, /is damaged: .*active-profile\.json/],
      [{ ...JSON.parse(state), schemaVersion: 2 }, /newer skills-sync[\s\S]*npm install -g/]
    ]) {
      await write(statePath, content);
      const damaged = await snapshot(home);
      const message = cli(["sync"], 2).stderr;
      assert.match(message, pattern);
      assert.match(message, /settings\.json is not valid JSON/, "the state and the agents' files should be reported together.");
      for (const args of [["unlink"], ["unlink", "--dry-run"], ["agents", "drift", "--dry-run"], ["list", "skills"]]) {
        assert.match(cli(args, 2).stderr, pattern, `${args.join(" ")} should not take a damaged record for an empty one.`);
      }
      assert.match(cli(["doctor"], 1).stdout, pattern);
      assert.deepEqual(await snapshot(home), damaged);
    }
    await write(statePath, { ...JSON.parse(state), schemaVersion: undefined });

    // unlink does what it can, and keeps the record of what it could not take out.
    assert.match(cli(["unlink"]).stderr, /Skipped the profile's entries in a file: .*settings\.json is not valid JSON/);
    assert.equal(await pathExists(path.join(home, ".claude", "skills")), false);
    assert.deepEqual(JSON.parse(await read(statePath)).bindings.map((binding) => binding.tool), ["gemini", "gemini"]);
    await write(gemini, { mcpServers: { server: { command: "node", args: [] } } });
    cli(["unlink"]);
    assert.deepEqual(JSON.parse(await read(gemini)).mcpServers, {});
  });
}

/** A server that another program added while a stopped sync waits to be undone stays, and the sync's own goes. */
async function runChangedSinceChecks() {
  await withHome("changed", async ({ home, cli }) => {
    const claude = path.join(home, ".claude.json");
    const logPath = path.join(home, ".skills-sync", "unfinished-sync.jsonl");
    const mine = { command: "node", args: ["mine"] };
    await write(claude, { mcpServers: { mine } });
    cli(["sync"]);
    const { bindings } = JSON.parse(await read(path.join(home, ".skills-sync", "workspace", "state", "active-profile.json")));
    cli(["unlink"]);

    const header = { command: "sync", pid: 1, startedAt: new Date().toISOString() };
    const entry = {
      kind: "write",
      path: claude,
      before: Buffer.from(JSON.stringify({ mcpServers: { mine } })).toString("base64"),
      after: "0",
      folders: [],
      bindings: bindings.filter((item) => item.targetPath === claude)
    };
    await write(logPath, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n{"kind":"wri`);
    await write(claude, { mcpServers: { mine, server: { command: "node", args: [] }, later: { command: "x" } }, seen: 1 });

    assert.match(cli(["sync", "--dry-run"]).stderr, /stopped halfway/);
    assert.match(cli(["doctor"], 1).stdout, /stopped halfway/);
    const recovered = cli(["unlink"]);
    assert.match(recovered.stderr, /only the profile's entries were taken out[\s\S]*stopped halfway/);
    assert.deepEqual(JSON.parse(await read(claude)), { mcpServers: { mine, later: { command: "x" } }, seen: 1 });
    assert.equal(await pathExists(logPath), false);
  });
}

function startCli(args, env) {
  const child = spawn(process.execPath, [cliPath, ...args], { cwd: repoRoot, env: { ...process.env, ...env } });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.on("close", (status) => resolve({ status, output })));
}

async function runLockChecks() {
  await withHome("lock", async ({ home, env, cli }) => {
    const lockPath = path.join(home, ".skills-sync", "sync.lock");
    const results = await Promise.all([startCli(["sync"], env), startCli(["sync"], env), startCli(["agents", "drift"], env)]);
    assert.deepEqual(results.map((result) => result.status), [0, 0, 0], results.map((result) => result.output).join("\n"));
    assert.equal(await pathExists(lockPath), false);
    cli(["doctor"]);

    // This test process is alive, so its lock counts. Nobody holds the number of a process that has ended.
    const holder = { pid: process.pid, command: "profile refresh", startedAt: new Date().toISOString() };
    await write(path.join(lockPath, `${process.pid}.json`), holder);
    const before = await snapshot(home);
    const refused = cli(["sync"], 2);
    assert.match(refused.stdout, /Waiting for 'profile refresh'/);
    assert.match(refused.stderr, new RegExp(`'profile refresh', process ${process.pid}, started`));
    assert.deepEqual(await snapshot(home), before);
    cli(["sync", "--dry-run"]);
    await fs.rm(lockPath, { recursive: true });

    const ended = spawnSync(process.execPath, ["-e", ""]).pid;
    await write(path.join(lockPath, `${ended}.json`), { ...holder, pid: ended });
    cli(["sync"]);
    assert.equal(await pathExists(lockPath), false, "the lock of a process that is gone should be taken over.");
  });
}

/** The dry run lists names, also of what goes away, and its own files are not taken for the user's. */
async function runPreviewChecks() {
  await withHome("preview", async ({ home, cli, workspace }) => {
    const commands = path.join(home, ".claude", "commands");
    await write(path.join(home, ".claude", "CLAUDE.md"), "My notes.\n");
    await write(path.join(home, ".gemini", "skills", "notes", "SKILL.md"), skillText("notes"));
    await write(path.join(workspace, "packs", "personal", "instructions", "AGENTS.md"), "Rules.\n");
    const lines = (args) =>
      cli(args)
        .stdout.split("\n")
        .map((line) => line.replace(/^\[skills-sync\] /, "").trimEnd())
        .filter((line) => !line.startsWith("Skipped"));
    const section = (list, title) => {
      const start = list.indexOf(`${title}:`);
      const end = list.findIndex((line, index) => index > start && !line.startsWith("  "));
      return start === -1 ? [] : list.slice(start + 1, end === -1 ? undefined : end).map((line) => line.trim());
    };

    const first = lines(["sync", "--dry-run"]);
    assert.deepEqual(section(first, "Create").filter((line) => line.includes("skills")), ["codex, claude skills: notes"]);
    assert.equal(section(first, "Create").includes("codex, claude, gemini MCP servers: server"), true, first.join("\n"));
    assert.match(section(first, "Save your version first").join(), /CLAUDE\.md -> .*CLAUDE\.md\.skills-sync-backup-/);
    assert.match(section(first, "Keep yours").join(), /notes \(gemini does not get the profile's\)/);
    cli(["sync"]);
    const again = lines(["sync", "--dry-run"]).slice(1).filter((line) => line && !/Keep yours|notes/.test(line));
    assert.deepEqual(again, [], "a second sync has nothing to do.");

    cli(["profile", "remove-command", "personal", "hello", "--no-sync"]);
    cli(["profile", "remove-mcp", "personal", "server", "--no-sync"]);
    await write(path.join(workspace, "packs", "personal", "skills", "notes", "SKILL.md"), `${skillText("notes")}\nMore.\n`);
    const second = lines(["sync", "--dry-run"]);
    assert.deepEqual(section(second, "Remove").sort(), [
      "claude commands: hello.md",
      "codex commands: hello",
      "codex, claude, gemini MCP servers: server",
      "gemini commands: hello.toml"
    ]);
    assert.deepEqual(section(second, "Update"), ["codex, claude skills: notes"]);
    assert.doesNotMatch(second.join("\n"), /hello\.md.*(keep|yours)/i);
    cli(["sync"]);
    assert.equal(await pathExists(commands), false, "a folder that sync made and that is empty now should go.");
    const removed = section(lines(["unlink", "--dry-run"]), "Remove");
    assert.deepEqual(removed.filter((line) => line.includes("skills")), ["codex, claude skills: notes"]);
  });
}

export const scenarios = [
  runFailedWriteChecks,
  runStoppedProcessChecks,
  runBrokenFileChecks,
  runLockChecks,
  runPreviewChecks,
  runChangedSinceChecks,
  runBusyAgentChecks
];
