import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashCodexHook } from "../../../dist/infra/internal/codex-hook-trust.js";
import { pathExists, runCliWithInput } from "../helpers.mjs";

// What keeps a setup going without the user: agents that stay left out, hooks that Codex skips, and the backup
// file. Every scenario has its own home under os.tmpdir().

const GUARD = 'python -I "guard.py"';

async function write(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, "utf8");
}

const read = (filePath) => fs.readFile(filePath, "utf8");
const readJson = async (filePath) => JSON.parse(await read(filePath));
const skillText = (name, body = "Do it.") => `---\nname: ${name}\ndescription: Fixture skill ${name}. Use in tests.\n---\n\n${body}\n`;

function git(cwd, ...args) {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** The git commands that `work` starts, each without the options in front of its name. Git itself writes them down. */
async function listGitCommands(home, work) {
  const trace = path.join(home, "git-trace.jsonl");
  await fs.rm(trace, { force: true });
  work({ GIT_TRACE2_EVENT: trace });
  const events = (await read(trace)).trim().split("\n").map((line) => JSON.parse(line));
  return events.filter((event) => event.event === "start").map(({ argv }) => argv.slice(argv[1] === "-c" ? 3 : 1).join(" "));
}

async function withHome(label, fn) {
  // git prints real paths, and the temporary folder of macOS is a link.
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-upkeep-${label}-`)));
  const identity = { GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync"), ...identity };
  const run = (args, { status = 0, extraEnv = {} } = {}) => {
    const { stdout, stderr } = runCliWithInput(args, { env: { ...env, ...extraEnv }, expectedStatus: status });
    return `${stdout}${stderr}`;
  };
  const workspace = path.join(home, ".skills-sync", "workspace");
  const pack = path.join(workspace, "packs", "personal");
  try {
    await write(path.join(home, ".claude", "settings.json"), { model: "x" });
    await write(path.join(home, ".codex", "config.toml"), 'model = "x"\n');
    await write(path.join(home, ".cursor", "mcp.json"), { mcpServers: { mine: { command: "node" } } });
    run(["init"]);
    await write(path.join(pack, "skills", "notes", "SKILL.md"), skillText("notes"));
    await fn({ home, run, workspace, pack });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    run(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function runLeftOutAgentChecks() {
  await withHome("agents", async ({ home, run, workspace }) => {
    const cursorSkill = path.join(home, ".cursor", "skills", "notes");
    const claudeSkill = path.join(home, ".claude", "skills", "notes");
    const statusOf = (tool) => JSON.parse(run(["detect", "--format", "json"])).tools.find((item) => item.tool === tool);
    run(["profile", "add-mcp", "docs", "--url", "https://example.com/mcp"]);
    assert.equal(await pathExists(cursorSkill), true);

    assert.match(run(["unlink", "--agents", "cursor", "--dry-run"]), /cursor skills: notes/);
    assert.equal(await pathExists(cursorSkill), true, "a dry run changes nothing.");
    assert.equal(statusOf("cursor").leftOut, false);

    const output = run(["unlink", "--agents", "cursor"]);
    assert.match(output, /leave out cursor from now on/);
    assert.doesNotMatch(output, /unresolved/, "what the other agents have is not a leftover.");
    assert.equal(await pathExists(cursorSkill), false);
    assert.deepEqual(Object.keys((await readJson(path.join(home, ".cursor", "mcp.json"))).mcpServers), ["mine"]);
    assert.equal(await pathExists(claudeSkill), true);

    // Cursor's own file is still there, so without the setting it would count as installed again.
    assert.match(run(["sync"]), /Left out on this computer: cursor/);
    assert.equal(await pathExists(cursorSkill), false);
    assert.deepEqual([statusOf("cursor").installed, statusOf("cursor").leftOut, statusOf("claude").leftOut], [false, true, false]);
    assert.match(run(["agents", "drift", "--dry-run"]), /cursor\s+left out/);
    assert.match(run(["profile", "import-agent", "cursor", "--all"], { status: 2 }), /sync --agents cursor/);

    // Another agent by name does not bring it back, and neither does a full unlink.
    run(["sync", "--agents", "claude"]);
    run(["unlink"]);
    run(["sync"]);
    assert.equal(await pathExists(cursorSkill), false);
    run(["sync", "--agents", "cursor"]);
    assert.equal(await pathExists(cursorSkill), true);
    assert.doesNotMatch(run(["sync"]), /Left out/);
    assert.equal(await pathExists(cursorSkill), true);

    // An agent can be left out before anything was synced.
    run(["unlink"]);
    run(["unlink", "--agents", "cursor,copilot"]);
    assert.deepEqual((await readJson(path.join(workspace, "state", "computer.json"))).leftOutAgents, ["copilot", "cursor"]);

    assert.match(run(["unlink", "--agents", "cursor", "--entities", "skills"], { status: 2 }), /cannot be combined/);
    assert.match(run(["unlink", "--agents", ","], { status: 2 }), /Name the agents/);
    assert.match(run(["unlink", "--agents", "nope"], { status: 2 }), /Unknown agent 'nope'/);
    await write(path.join(workspace, "state", "computer.json"), "{");
    assert.match(run(["sync"], { status: 2 }), /computer\.json/);
    await fs.rm(path.join(workspace, "state", "computer.json"));
  });
}

async function runHookTrustChecks() {
  await withHome("trust", async ({ home, run }) => {
    const hooksPath = path.join(home, ".codex", "hooks.json");
    const configPath = path.join(home, ".codex", "config.toml");
    const addGuard = (command = GUARD) =>
      run(["profile", "add-hook", "guard", "--event", "beforeTool", "--condition", "Bash", "--command", command, "--timeout-ms", "10000", "--agent", "codex"]);
    const trust = async (group, command, extra = "") => {
      const text = (await read(configPath)).replace(/\n\[hooks\.state.*\n(?:\w+ = .*\n)*/, "");
      const hash = hashCodexHook("PreToolUse", "Bash", { command, timeout: 10 });
      await write(configPath, `${text}\n[hooks.state.'${hooksPath}:pre_tool_use:${group}:0']\ntrusted_hash = "${hash}"\n${extra}`);
    };
    const doctor = () => JSON.parse(run(["doctor", "--format", "json"])).warnings.filter((item) => item.startsWith("Codex does not run"));

    // The user's own hook sorts first, and is nobody else's business.
    await write(hooksPath, { hooks: { PreToolUse: [{ matcher: "Alpha", hooks: [{ type: "command", command: "own" }] }] } });
    assert.match(addGuard(), /Codex does not run this hook: PreToolUse \(Bash\), because you have not trusted it yet.*\/hooks/);
    assert.equal(doctor().length, 1);

    await trust(1, GUARD);
    assert.doesNotMatch(run(["sync"]), /Codex does not run/);
    assert.deepEqual(doctor(), []);
    assert.match(await read(configPath), /trusted_hash/, "a sync keeps what Codex wrote.");

    await trust(1, GUARD, "enabled = false\n");
    assert.match(doctor()[0], /turned off in Codex/);
    await trust(1, GUARD);
    assert.match(addGuard("python other.py"), /changed after you trusted it/);
    run(["profile", "remove-hook", "guard"]);
    assert.deepEqual(doctor(), []);
  });
}

async function runRepeatedSyncChecks() {
  await withHome("repeat", async ({ home, run }) => {
    const source = path.join(home, "source");
    for (const name of ["one", "two"]) {
      await write(path.join(source, "skills", name, "SKILL.md"), skillText(name));
    }
    git(source, "init", "--quiet", "--initial-branch=main");
    git(source, "add", "--all");
    git(source, "commit", "--quiet", "--message=fixture");
    run(["upstream", "add", "source", "--source", source, "--provider", "git", "--default-ref", "main"]);
    run(["profile", "add-skill", "--upstream", "source", "--path", "skills/one", "--path", "skills/two"]);
    const sync = () => listGitCommands(home, (extraEnv) => run(["sync"], { extraEnv }));
    const clone = path.join(home, ".skills-sync", "upstreams_cache", "source");
    const installed = path.join(home, ".claude", "skills", "vendor__source__one", "SKILL.md");
    assert.equal(await read(installed), skillText("one"));
    const lock = path.join(home, ".skills-sync", "workspace", "skills-sync.lock.json");
    const lockBefore = await read(lock);
    assert.deepEqual(await sync(), ["--version"], "the cache answers everything else.");
    assert.equal(await read(lock), lockBefore);

    // Without the note that every file is there, git writes them again.
    await fs.rm(path.join(clone, ".git", "skills-sync-checkout"));
    await fs.rm(path.join(clone, "skills", "one", "SKILL.md"));
    assert.equal((await sync()).some((command) => command.startsWith("checkout --force")), true);
    assert.equal(await read(installed), skillText("one"));

    // A clone of another repository is replaced, whatever its note says.
    git(clone, "config", "remote.origin.url", path.join(home, "elsewhere"));
    await write(path.join(clone, "skills", "one", "SKILL.md"), "from elsewhere\n");
    assert.equal((await sync()).some((command) => command.startsWith("clone ")), true);
    assert.equal(await read(installed), skillText("one"));
    assert.equal(await read(lock), lockBefore);
  });
}

async function runBackupFileChecks() {
  await withHome("file", async ({ home, run, workspace }) => {
    const folder = path.join(home, "backups");
    const file = path.join(folder, "setup.json");
    await fs.mkdir(folder);
    assert.match(run(["workspace", "backup"]), /No backup is kept/);
    assert.match(run(["workspace", "backup", "--push"], { status: 2 }), /--output/);
    assert.match(run(["workspace", "backup", "--output", folder], { status: 2 }), /is a folder/);
    assert.match(run(["workspace", "backup", "--output", path.join(workspace, "x.json")], { status: 2 }), /outside the workspace/);
    assert.match(run(["workspace", "backup", "--output", path.join(home, "x.json"), "--push"], { status: 2 }), /not in a git repository/);

    run(["workspace", "backup", "--output", file]);
    assert.ok((await readJson(file)).workspace.lock, "a restore needs the exact versions.");
    run(["profile", "add-mcp", "docs", "--url", "https://example.com/mcp"]);
    assert.ok((await readJson(file)).workspace.profiles[0].pack.mcpServers.servers.docs, "a change to the profile reaches the backup.");
    assert.doesNotMatch(run(["sync"]), /Backup updated/, "the same setup is not written again.");
    run(["workspace", "diff", "--input", file]);

    run(["workspace", "backup", "--off"]);
    run(["profile", "remove-mcp", "docs"]);
    assert.ok((await readJson(file)).workspace.profiles[0].pack.mcpServers.servers.docs, "the file stays as it was.");
  });
}

async function runPushedBackupChecks() {
  await withHome("push", async ({ home, run }) => {
    const remote = path.join(home, "remote.git");
    const repository = path.join(home, "backups");
    const file = path.join(repository, "setup", "skills-sync.json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    git(home, "init", "--quiet", "--bare", "--initial-branch=main", remote);
    git(repository, "init", "--quiet", "--initial-branch=main");
    const commits = (where = repository) => git(where, "log", "--format=%s", "main").split("\n").filter((line) => line.startsWith("skills-sync:")).length;
    run(["profile", "add-mcp", "docs", "--url", "https://example.com/mcp"]);

    // Only this file is committed, whatever else is going on in the repository.
    await write(path.join(repository, "other.txt"), "staged\n");
    git(repository, "add", "other.txt");
    assert.match(run(["workspace", "backup", "--output", file, "--push"], { status: 2 }), /no remote branch/);
    git(repository, "remote", "add", "origin", remote);
    git(repository, "push", "--quiet", "-u", "origin", "main");
    run(["workspace", "backup", "--output", file, "--push"]);
    assert.deepEqual([commits(), commits(remote)], [1, 1]);
    assert.equal(git(repository, "diff", "--cached", "--name-only"), "other.txt");
    assert.equal(git(repository, "show", "--name-only", "--format=", "HEAD"), "setup/skills-sync.json");
    assert.match(run(["workspace", "backup"]), /commits and pushes it/);
    assert.match(run(["profile", "remove-mcp", "docs"]), /Backup updated and pushed/);
    assert.equal(commits(remote), 2);
    const commands = await listGitCommands(home, (extraEnv) => assert.doesNotMatch(run(["sync"], { extraEnv }), /Backup/));
    assert.deepEqual(commands.map((command) => command.split(" ")[0]), ["status"], "one look is enough for a backup that is pushed.");

    // A checkout with Windows line endings is the same backup.
    await write(file, (await read(file)).replaceAll("\n", "\r\n"));
    git(repository, "config", "core.autocrlf", "true");
    assert.doesNotMatch(run(["sync"]), /Backup/);

    // A plain secret stays on this computer, and the sync still works.
    const secret = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
    const leaky = run(["profile", "add-mcp", "leaky", "--command", "node", "--env", `GITHUB_TOKEN=${secret}`]);
    assert.match(leaky, /not up to date.*plain secret.*leaky/);
    assert.equal(leaky.includes(secret), false);
    assert.equal((await read(file)).includes(secret), false);
    assert.equal(commits(), 2);
    run(["profile", "remove-mcp", "leaky"]);

    // Out of reach is not lost: the next sync that gets through pushes it.
    await fs.rename(remote, `${remote}.away`);
    assert.match(run(["profile", "add-mcp", "docs", "--url", "https://example.com/mcp"]), /Synced profile[\s\S]*not up to date/);
    assert.deepEqual([commits(), commits(`${remote}.away`)], [3, 2]);
    await fs.rename(`${remote}.away`, remote);
    assert.match(run(["sync"]), /Backup updated and pushed/);
    assert.equal(commits(remote), 3);

    // In the middle of a rebase nothing is committed.
    git(repository, "checkout", "--quiet", "--detach");
    assert.match(run(["profile", "remove-mcp", "docs"]), /not on a branch/);
    git(repository, "checkout", "--quiet", "main");
    assert.match(run(["sync"]), /Backup updated and pushed/);
    assert.equal(commits(), 4);
  });
}

/** Git sets GIT_DIR and more for the hooks it runs, and those name the repository of the hook. */
async function runInsideGitHookChecks() {
  await withHome("hook", async ({ home, run, pack }) => {
    const source = path.join(home, "source");
    await write(path.join(source, "skills", "imported", "SKILL.md"), skillText("imported"));
    git(source, "init", "--quiet", "--initial-branch=main");
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", "one");
    const other = path.join(home, "other");
    await write(path.join(other, "file.txt"), "x\n");
    git(other, "init", "--quiet", "--initial-branch=main");
    git(other, "add", ".");
    git(other, "commit", "--quiet", "-m", "other");
    const before = [git(other, "rev-parse", "HEAD"), git(other, "status", "--porcelain")];

    const gitDir = path.join(other, ".git");
    const extraEnv = { GIT_DIR: gitDir, GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(gitDir, "index"), GIT_PREFIX: "" };
    run(["profile", "add-skill", "--source", `file://${source.startsWith("/") ? "" : "/"}${source.replaceAll("\\", "/")}`, "--path", "skills/imported"], { extraEnv });
    assert.equal(await read(path.join(home, ".claude", "skills", "vendor__source__imported", "SKILL.md")), skillText("imported"));
    assert.deepEqual([git(other, "rev-parse", "HEAD"), git(other, "status", "--porcelain")], before);
    assert.equal(git(other, "remote"), "", "the hook's repository stays as it was.");
    assert.ok(await pathExists(pack));
  });
}

export const scenarios = [
  runLeftOutAgentChecks,
  runHookTrustChecks,
  runPushedBackupChecks,
  runBackupFileChecks,
  runInsideGitHookChecks,
  runRepeatedSyncChecks
];
