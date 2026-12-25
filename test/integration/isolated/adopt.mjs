import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pathExists, repoRoot, runCliWithInput } from "../helpers.mjs";
import { createDirectoryBinding, detectOsName } from "../../../src/infra/internal/core.js";

// `profile import-agent`: what it finds, what it leaves alone and why, that an original is never lost, and
// that a failure puts everything back. Every scenario has its own home under os.tmpdir().

const skillText = (name, body = "Mine.") =>
  `---\nname: ${name}\ndescription: Fixture skill ${name}.\n---\n\n# ${name}\n\n${body}\n`;

async function write(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

const read = (filePath) => fs.readFile(filePath, "utf8");
const readJson = async (filePath) => JSON.parse(await read(filePath));
const isLink = async (filePath) => (await fs.lstat(filePath)).isSymbolicLink();

/** Every file below a folder with its content, without following links. */
async function snapshot(folder) {
  const files = {};
  const walk = async (current) => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
      } else {
        files[path.relative(folder, entryPath)] = entry.isSymbolicLink() ? await fs.readlink(entryPath) : await read(entryPath);
      }
    }
  };
  await walk(folder);
  return files;
}

async function withHome(label, files, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-adopt-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0, extraEnv = {}) => runCliWithInput(args, { env: { ...env, ...extraEnv }, expectedStatus });
  const links = [];
  try {
    for (const [file, content] of Object.entries(files)) {
      await write(path.join(home, file), content);
    }
    const at = (...parts) => path.join(home, ...parts);
    const link = async (target, linkPath) => {
      await createDirectoryBinding(target, linkPath, detectOsName());
      links.push(linkPath);
    };
    const workspace = at(".skills-sync", "workspace");
    await fn({ home, at, cli, link, pack: path.join(workspace, "packs", "personal"), backups: path.join(workspace, "backups") });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    cli(["unlink"]);
    for (const linkPath of links) {
      await fs.unlink(linkPath);
    }
    await fs.rm(home, { recursive: true, force: true });
  }
}

const CLAUDE_CONFIG = {
  numStartups: 3,
  mcpServers: { github: { command: "npx", args: ["-y", "gh-mcp"], env: { GITHUB_TOKEN: "ghp_abcdefghijklmnop1234" }, timeout: 9000 } }
};

async function runImportChecks() {
  await withHome(
    "all",
    {
      ".claude/settings.json": "{\"model\": \"x\"}\n",
      ".claude/skills/notes/SKILL.md": skillText("notes"),
      ".claude/skills/notes/scripts/run.sh": "echo hi\n",
      ".claude/commands/git/commit.md":
        "---\ndescription: Commits it\nargument-hint: <message> [scope]\n---\n\nCommit with $ARGUMENTS.\n",
      ".claude.json": JSON.stringify(CLAUDE_CONFIG),
      ".cursor/own.json": "{\"id\": 1}\n"
    },
    async ({ home, at, cli, pack, backups }) => {
      const started = cli(["init"]).stdout.trimEnd().split("\n").at(-1);
      const hint = /claude \(1 skill, 1 command, 1 MCP server\)\. .*profile import-agent claude$/;
      assert.match(started, hint, "init should end with the hint.");

      const before = await snapshot(home);
      const refused = cli(["profile", "import-agent", "claude"], 1);
      assert.match(refused.stderr, /--skills "notes" --commands "git:commit" --mcp "github", or with --all/);
      assert.match(cli(["profile", "import-agent", "claude", "--skills", "nope"], 1).stderr, /skill 'nope' .*It can import: notes\./);
      const planned = cli(["profile", "import-agent", "claude", "--dry-run"]);
      assert.match(planned.stdout, /1 skill: notes[\s\S]*1 command: git:commit[\s\S]*1 MCP server: github/);
      assert.doesNotMatch(planned.stdout + planned.stderr, /ghp_/, "a secret should be named, not printed.");
      assert.deepEqual(await snapshot(home), before, "a refusal and a dry run should change nothing.");

      const imported = cli(["profile", "import-agent", "claude", "--all"]);
      assert.match(imported.stderr, /'github' holds a plain secret \(GITHUB_TOKEN\)/);
      assert.equal(await read(path.join(pack, "skills", "notes", "SKILL.md")), skillText("notes"));
      const { commands } = await readJson(path.join(pack, "commands", "commands.json"));
      assert.deepEqual(commands, [
        {
          id: "git:commit",
          name: "git:commit",
          description: "Commits it",
          body: "Commit with $ARGUMENTS.",
          args: [{ name: "message", required: true }, { name: "scope" }]
        }
      ]);
      assert.equal((await readJson(path.join(pack, "mcp", "servers.json"))).servers.github.command, "npx");

      const [saved] = await fs.readdir(backups);
      const original = path.join(backups, saved, "claude", "skills", "notes");
      assert.equal(imported.stdout.includes(original), true, "the path of the kept original should be printed.");
      assert.equal(await read(path.join(original, "scripts", "run.sh")), "echo hi\n");
      assert.match(await read(path.join(backups, saved, "claude", "commands", "git", "commit.md")), /argument-hint: <message> \[scope\]/);

      assert.equal(await isLink(at(".claude", "skills", "notes")), true, "the original should be replaced by the link.");
      assert.doesNotMatch(imported.stderr, /Kept your own/, "no original should block the managed copy.");
      assert.match(await read(at(".claude", "commands", "git", "commit.md")), /Commit with \$ARGUMENTS\./);
      assert.equal(await isLink(at(".cursor", "skills", "notes")), true, "the other agents should get the skill.");
      assert.equal((await readJson(at(".cursor", "mcp.json"))).mcpServers.github.command, "npx");
      assert.equal((await readJson(at(".claude.json"))).mcpServers.github.timeout, 9000, "the user's own setting should stay.");

      assert.match(cli(["profile", "import-agent", "claude", "--all"]).stdout, /nothing to import/, "a second run should find nothing.");
      assert.doesNotMatch(cli(["init"]).stdout, /import-agent/, "init should not point at what sync placed.");
      cli(["doctor"]);
    }
  );
}

async function runLeftAloneChecks() {
  const sharedServer = "\n[mcp_servers.own]\ncommand = \"node\"\nargs = [\"a.js\"]\n";
  const remoteServers = [
    "[mcp_servers.token]\nurl = \"https://a.example.com/mcp\"\nbearer_token_env_var = \"TOKEN\"\n",
    "[mcp_servers.\"with-table\"]\nurl = \"https://b.example.com/mcp\"\n\n[mcp_servers.\"with-table\".http_headers]\nX-Team = \"a\"\n"
  ].join("\n");
  await withHome(
    "left",
    {
      ".codex/config.toml": `model = "x"\n\n[mcp_servers.node_repl]\ncommand = "node_repl"\n${sharedServer}\n${remoteServers}`,
      ".codex/skills/.system/creator/SKILL.md": skillText("creator"),
      ".codex/skills/codex-primary-runtime/slides/SKILL.md": skillText("slides"),
      ".codex/skills/team/tool/SKILL.md": skillText("tool"),
      ".codex/skills/taken/SKILL.md": skillText("taken"),
      ".codex/prompts/old.md": "Old prompt.\n",
      ".claude/settings.json": "{\"model\": \"x\"}\n",
      ".claude/skills/holder/SKILL.md": skillText("holder"),
      ".claude/skills/group/inside/SKILL.md": skillText("inside"),
      ".claude.json": JSON.stringify({
        mcpServers: {
          old: { type: "sse", url: "https://a.example.com/sse" },
          login: { type: "http", url: "https://a.example.com/mcp", headers: { Authorization: "Bearer hunter2" } }
        }
      }),
      ".gemini/settings.json": "{\"mcpServers\": {\"streamed\": {\"httpUrl\": \"https://a.example.com/mcp\"}}}\n",
      ".claude/commands/deploy.md": "---\nallowed-tools:\n  - Bash(git:*)\ndescription: Deploys\n---\nDeploy.\n",
      ".claude/commands/hinted.md": "---\nargument-hint: [file]\n---\nNo place for it.\n",
      ".claude/commands/My Command.md": "Named with a space.\n",
      ".claude/commands/mixed/fine.md": "Fine.\n",
      ".claude/commands/mixed/tuned.md": "---\nmodel: opus\n---\nTuned.\n",
      "elsewhere/linked/SKILL.md": skillText("linked")
    },
    async ({ at, cli, link, pack }) => {
      cli(["init"]);
      await write(path.join(pack, "skills", "taken", "SKILL.md"), skillText("taken", "Profile version."));
      await link(at("elsewhere", "linked"), at(".claude", "skills", "linked"));
      await link(at("elsewhere"), at(".claude", "skills", "holder", "data"));

      const codex = cli(["profile", "import-agent", "codex", "--dry-run"]).stdout;
      assert.doesNotMatch(codex, /creator|slides|node_repl/, "what came with Codex should not be offered.");
      assert.match(codex, /team\/tool/);
      assert.match(codex, /skill 'taken': the profile already has 'taken'/);
      assert.match(codex, /command 'old': .*add-command old --body-file/);
      assert.match(codex, /MCP server 'token': an import would lose its bearer_token_env_var\./);
      assert.match(codex, /MCP server 'with-table': an import would lose its http_headers\./);
      assert.match(codex, /MCP servers \(1\)\s+own/);
      const gemini = cli(["profile", "import-agent", "gemini", "--dry-run"]).stdout;
      assert.match(gemini, /'streamed': an import would lose its httpUrl\. Run: profile add-mcp streamed .*--transport http/);

      const claude = cli(["profile", "import-agent", "claude", "--dry-run"]);
      const listing = claude.stdout.replaceAll("\\", "/");
      assert.match(listing, /skill 'linked': it is a link to .*elsewhere\/linked\. To share .*: profile add-skill --source/);
      assert.match(listing, /skill 'holder': it holds a link, data to .*elsewhere/);
      assert.doesNotMatch(listing, /inside/, "Claude Code does not read a skill inside a plain folder.");
      assert.match(listing, /MCP server 'old': an import would lose its SSE transport\. Run: profile add-mcp old .*--transport sse/);
      assert.match(listing, /MCP server 'login': an import would lose its headers\./);
      assert.doesNotMatch(listing, /hunter2/);
      assert.match(listing, /command 'deploy': it uses allowed-tools/);
      assert.match(listing, /command 'hinted': it has an argument-hint, but no \$ARGUMENTS/);
      assert.match(listing, /command 'My Command': .*my-command\.md\. Rename the file/);
      const refused = cli(["profile", "import-agent", "claude", "--commands", "deploy"], 1).stderr;
      assert.match(refused, /'deploy' from claude: it uses allowed-tools/);

      // A command folder that keeps one file of the user's keeps them all, because sync links whole folders.
      const mixed = cli(["profile", "import-agent", "claude", "--commands", "mixed/fine"]);
      assert.match(mixed.stderr, /'mixed:fine': claude goes on using your own file/);
      assert.equal(await read(at(".claude", "commands", "mixed", "fine.md")), "Fine.\n");
      assert.equal(await pathExists(at(".codex", "skills", "vendor_imports", "commands", "mixed", "fine", "SKILL.md")), true);

      // The advice for a linked skill works as printed.
      cli(["profile", "add-skill", "--source", at("elsewhere", "linked"), "--provider", "local-path", "--all"]);

      cli(["profile", "import-agent", "codex", "--skills", "team/tool", "--mcp", "own"]);
      assert.equal(await isLink(at(".codex", "skills", "vendor_imports", "team", "tool")), true);
      assert.equal(await pathExists(at(".codex", "skills", "team")), false, "the emptied group folder should go.");
      const config = await read(at(".codex", "config.toml"));
      assert.equal(config.match(/\[mcp_servers\."?own"?\]/g).length, 1, "the adopted server should be there once.");
      assert.match(config, /\[mcp_servers\.node_repl\]/);
    }
  );
}

async function runUndoChecks() {
  await withHome(
    "undo",
    {
      ".claude/settings.json": "{\"model\": \"x\"}\n",
      ".claude/skills/notes/SKILL.md": skillText("notes"),
      ".claude/commands/git/commit.md": "Commit.\n",
      ".claude.json": JSON.stringify(CLAUDE_CONFIG),
      "source/first/SKILL.md": skillText("first")
    },
    async ({ at, cli, pack, backups }) => {
      cli(["init"]);
      cli(["profile", "add-skill", "--source", at("source"), "--provider", "local-path", "--all"]);
      await fs.rm(at("source", "first"), { recursive: true });
      const look = async () => ({
        claude: await snapshot(at(".claude")),
        pack: await snapshot(pack),
        config: await read(at(".claude.json"))
      });
      const before = await look();

      const failed = cli(["profile", "import-agent", "claude", "--all"], 1);
      assert.match(failed.stderr, /The import was undone[\s\S]*ERROR: Skill 'first' was not found/);
      assert.deepEqual(await look(), before);
      assert.deepEqual(await fs.readdir(backups), [], "no empty backup folder should be left.");

      await write(at("source", "first", "SKILL.md"), skillText("first"));
      cli(["profile", "import-agent", "claude", "--all"]);
      assert.equal(await isLink(at(".claude", "skills", "notes")), true, "the same command should work once the cause is gone.");
    }
  );
}

/** An agent whose folder held nothing but the imported skill still gets it, also when backups are on another drive. */
async function runLastFileChecks() {
  const files = {
    ".claude/skills/only/SKILL.md": skillText("only"),
    ".gemini/commands/explain.toml": "description = 'Explains'\nprompt = \"\"\"\nExplain {{args}} in \\\"C:\\\\dir\\\".\n\"\"\"\n"
  };
  await withHome("last", files, async ({ home, at, cli, pack, backups }) => {
    cli(["init"]);
    const preload = path.join(home, "other-drive.mjs");
    await write(
      preload,
      [
        "import { createRequire } from \"node:module\";",
        `const fs = createRequire(${JSON.stringify(path.join(repoRoot, "package.json"))})("fs-extra");`,
        "const rename = fs.rename;",
        "fs.rename = async (from, to) => {",
        "  if (String(to).includes(\"agent-import-\")) throw Object.assign(new Error(\"cross-device link\"), { code: \"EXDEV\" });",
        "  return rename(from, to);",
        "};"
      ].join("\n")
    );
    cli(["profile", "import-agent", "claude", "--all"], 0, { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
    const [saved] = await fs.readdir(backups);
    assert.equal(await read(path.join(backups, saved, "claude", "skills", "only", "SKILL.md")), skillText("only"));
    assert.equal(await isLink(at(".claude", "skills", "only")), true, "the agent should not be skipped as unused.");

    const gemini = cli(["profile", "import-agent", "gemini", "--all"]);
    assert.match(gemini.stderr, /'explain' uses \{\{args\}\}, which only Gemini CLI acts on/);
    const [command] = (await readJson(path.join(pack, "commands", "commands.json"))).commands;
    assert.deepEqual(command, { id: "explain", name: "explain", description: "Explains", body: "Explain {{args}} in \"C:\\dir\"." });
    assert.match(await read(at(".gemini", "commands", "explain.toml")), /description = "Explains"/);
  });
}

/** A pasted address whose branch name has a slash, from the command line to the agent's folder. */
async function runBranchAddressChecks() {
  const files = { ".claude/settings.json": "{\"model\": \"x\"}\n", "work/skills/foo/SKILL.md": skillText("foo") };
  await withHome("branch", files, async ({ at, cli }) => {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    const git = (...args) => execFileSync("git", [...identity, ...args], { cwd: at("work"), stdio: "ignore" });
    git("init", "-q");
    git("checkout", "-q", "-b", "feature/x");
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    git("clone", "-q", "--bare", at("work"), at("served", "owner", "repo.git"));
    await write(at("gitconfig"), `[url "${pathToFileURL(at("served")).href}/"]\n\tinsteadOf = https://github.com/\n`);
    const served = { GIT_CONFIG_GLOBAL: at("gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
    cli(["init"]);

    const address = "https://github.com/owner/repo/tree";
    const wrong = cli(["profile", "add-skill", "--source", `${address}/gone/y/skills/foo`, "--path", "."], 1, served);
    assert.match(wrong.stderr, /Ref 'gone' was not found .*pass the branch with --ref and the folder with --root or --path/);
    cli(["profile", "add-skill", "--source", `${address}/feature/x/skills/foo`, "--all"], 0, served);
    const { upstreams } = await readJson(at(".skills-sync", "workspace", "upstreams.json"));
    const added = upstreams.find((item) => item.repo === "https://github.com/owner/repo.git");
    assert.deepEqual([added.defaultRef, added.root], ["feature/x", "skills/foo"]);
    assert.equal((await fs.readdir(at(".claude", "skills"))).some((name) => name.endsWith("foo")), true);
  });
}

export const scenarios = [runImportChecks, runLeftAloneChecks, runUndoChecks, runLastFileChecks, runBranchAddressChecks];
