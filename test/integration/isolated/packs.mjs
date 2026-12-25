import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCliWithInput } from "../helpers.mjs";

// Moving a setup: exports and imports of a workspace and of one profile, what an import refuses before it
// writes anything, and restoring a workspace from a git repository or a folder on another computer.
// Every scenario has its own homes under os.tmpdir(), and every repository is a local one.

const skillText = (name) => `---\nname: ${name}\ndescription: Fixture skill ${name}.\n---\n\n# ${name}\n`;
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const read = (filePath) => fs.readFile(filePath, "utf8");
const readJson = async (filePath) => JSON.parse(await read(filePath));
const exists = (filePath) => fs.lstat(filePath).then(() => true, () => false);

async function write(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

/** Every file below a folder with its content, to show that a refused command changed nothing. */
async function snapshot(root) {
  const files = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const filePath = path.join(entry.parentPath, entry.name);
      files[path.relative(root, filePath).split(path.sep).join("/")] = (await fs.readFile(filePath)).toString("base64");
    }
  }
  return files;
}

function git(cwd, ...args) {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];
  const result = spawnSync("git", [...identity, ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

async function withHome(label, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-packs-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  try {
    await write(path.join(home, ".claude", "settings.json"), json({ model: "x" }));
    await fn({ home, cli, workspace: path.join(home, ".skills-sync", "workspace") });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** A workspace that uses every part of a pack in one profile, and only the required one in the other. */
async function writeFullWorkspace(workspace) {
  const files = {
    "config.json": json({ defaultProfile: "work" }),
    "upstreams.json": json({
      upstreams: [
        { id: "team", path: "/srv/team-skills" },
        { id: "acme", repo: "https://example.invalid/acme/skills.git", defaultRef: "v2" }
      ]
    }),
    "skills-sync.lock.json": json({
      schemaVersion: 3,
      imports: [],
      pins: [{ upstream: "acme", ref: "v2", resolvedRevision: "0123456789abcdef0123456789abcdef01234567", updatedAt: "2026-01-01" }]
    }),
    "profiles/work.json": json({ name: "work", packPath: "workspace/packs/work", extends: "personal" }),
    "profiles/personal.json": json({ schemaVersion: 2, name: "personal", packPath: "workspace/packs/personal", description: "Base." }),
    "packs/personal/pack.json": json({ name: "personal", version: "0.0.0" }),
    "packs/work/pack.json": json({ version: "1.2.3", name: "work", tags: ["b", "a"] }),
    "packs/work/sources.json": json({ imports: [{ upstream: "acme", tracking: "pinned", paths: ["skills/pdf"] }] }),
    "packs/work/mcp/servers.json": json({ servers: { probe: { url: "https://example.invalid/mcp" }, local: { command: "node", args: ["b", "a"] } } }),
    "packs/work/commands/commands.json": json({ commands: [{ id: "z", name: "z", body: "Z" }, { id: "a", name: "a", body: "A" }] }),
    "packs/work/hooks/hooks.json": json({
      hooks: [{ id: "guard", name: "guard", event: "beforeTool", action: { type: "shell", payload: "node guard.js" } }]
    }),
    "packs/work/skills.json": json({ schemaVersion: 1, skills: { notes: { targets: ["codex", "claude"], enabled: true }, unused: {} } }),
    "packs/work/skills/.keep": "",
    "packs/work/skills/notes/SKILL.md": skillText("notes"),
    "packs/work/skills/notes/assets/icon.bin": Buffer.from([0, 255, 13, 10, 128]),
    "packs/work/instructions/AGENTS.md": "# Rules\r\n\r\nBe brief.\n"
  };
  for (const [name, content] of Object.entries(files)) {
    await write(path.join(workspace, name), content);
  }
}

// SHA-256 of what 1.4 and the first 1.5 builds export from that workspace. A backup made by one version
// has to compare equal in the next, so a changed hash is a changed format.
const EXPORT_HASHES = {
  workspace: "5e476a4be413c955c62cd2ca6df22b0c3d3381c10813b6f0aacb4cd2f065df95",
  workspaceWithLock: "7bf4fc4bb0c63667f60abd4146573697c6fca536642affb24205b92516b8a74f",
  work: "3fde42f6f3012a21f413a5a8bb8edfb514f2354a791189e3239a88f739e3db80",
  personal: "159647ea2893c79ddacc7877482ce3e666bc2f78f35a0eb76f25f10aa65e8626"
};

async function runExportFormatChecks() {
  await withHome("format", async ({ home, cli, workspace }) => {
    await writeFullWorkspace(workspace);
    const exported = {};
    for (const [name, args] of Object.entries({
      workspace: ["workspace", "export"],
      workspaceWithLock: ["workspace", "export", "--include-lock"],
      work: ["profile", "export", "work"],
      personal: ["profile", "export", "personal"]
    })) {
      const output = path.join(home, `${name}.json`);
      cli([...args, "--output", output]);
      const text = (await read(output)).replace(/"exportedAt": "[^"]+"/, '"exportedAt": ""');
      exported[name] = crypto.createHash("sha256").update(text).digest("hex");
    }
    assert.deepEqual(exported, EXPORT_HASHES);
  });
}

/** Every .md file of the instructions folder travels, and other files in it do not. */
async function runInstructionFilesChecks() {
  await withHome("instructions", async ({ home, cli, workspace }) => {
    cli(["init"]);
    const folder = path.join(workspace, "packs", "personal", "instructions");
    const texts = { "AGENTS.md": "# All\n", "CLAUDE.md": "# Claude only\r\n", "GEMINI.md": "# Gemini only\n" };
    for (const [name, text] of Object.entries(texts)) {
      await write(path.join(folder, name), text);
    }
    await write(path.join(folder, "notes.txt"), "Not an instructions file.\n");
    const [backup, single] = [path.join(home, "backup.json"), path.join(home, "single.json")];
    cli(["workspace", "export", "--output", backup]);
    cli(["profile", "export", "personal", "--output", single]);
    const check = async (target) => {
      assert.deepEqual((await fs.readdir(target)).sort(), Object.keys(texts));
      for (const [name, text] of Object.entries(texts)) {
        assert.equal(await read(path.join(target, name)), text);
      }
    };
    cli(["workspace", "import", "--input", backup, "--replace"]);
    await check(folder);
    cli(["profile", "import", "copy", "--input", single, "--no-sync"]);
    await check(path.join(workspace, "packs", "copy", "instructions"));
  });
}

/** An import that is refused leaves the workspace, and everything next to it, exactly as it was. */
async function runRefusedImportChecks() {
  await withHome("refused", async ({ home, cli, workspace }) => {
    await writeFullWorkspace(workspace);
    const [backup, single, input] = ["backup.json", "single.json", "input.json"].map((name) => path.join(home, name));
    cli(["workspace", "export", "--output", backup]);
    cli(["profile", "export", "work", "--output", single]);
    await write(path.join(home, "victim", "keep.txt"), "Not part of any workspace.\n");
    const [manifest, exported] = [await readJson(backup), await readJson(single)];
    const before = await snapshot(home);

    const refuse = async (document, args, message, why) => {
      await write(input, json(document));
      const result = cli([...args, "--input", input], 1);
      await fs.rm(input);
      assert.match(result.stderr, message, why);
      assert.deepEqual(await snapshot(home), before, `${why} should change nothing.`);
    };
    const changed = (document, change) => {
      const copy = structuredClone(document);
      change(copy.workspace?.profiles.find((entry) => entry.profile.name === "work") ?? copy.profile, copy.workspace);
      return copy;
    };
    const sync = ["workspace", "sync"];

    for (const [change, message, why] of [
      [(entry) => { entry.pack.skillFiles[0].path = "../../../../../victim/keep.txt"; }, /has to lead to a file below/, "A path with '..'"],
      [(entry) => { entry.pack.skillFiles[0].path = "..\\..\\escape.txt"; }, /has to lead to a file below/, "A path with backslashes"],
      [(entry) => { entry.pack.skillFiles.push({ ...entry.pack.skillFiles[0] }); }, /twice/, "The same file twice"],
      [(entry) => { entry.profile.name = "../../../victim"; }, /would lead to another folder/, "A profile name with '..'"],
      [(entry) => { entry.profile.packPath = "workspace/profiles"; }, /not a pack of this workspace/, "A pack that is another folder"],
      [(entry) => { entry.pack.skillSettings = { schemaVersion: 1, skills: { a: { invocation: "never" } } }; }, /Schema validation failed/, "Bad settings"],
      [(entry) => { entry.pack.hooks.schemaVersion = 99; }, /written by a newer skills-sync/, "A part from a newer version"],
      [(entry) => { entry.pack.later = {}; }, /does not know: later/, "An unknown part"],
      [(entry, all) => { all.upstreams[0].id = "../../victim"; }, /leads outside the upstream cache/, "An upstream id with '..'"],
      [(entry, all) => { all.lock = { schemaVersion: 3, pins: [{ upstream: "acme" }] }; }, /Schema validation failed/, "A damaged lock"],
      [(entry, all) => { all.defaultProfile = "../victim"; }, /would lead to another folder/, "A default profile with '..'"]
    ]) {
      await refuse(changed(manifest, change), sync, message, why);
    }
    await refuse({ ...manifest, schemaVersion: 3 }, sync, /written by a newer skills-sync.*npm install -g/, "A newer manifest");
    await refuse({ ...exported, schemaVersion: 2 }, ["profile", "import", "work", "--replace"], /written by a newer skills-sync/, "A newer export");
    await refuse(
      changed(exported, (entry) => { entry.pack.skillFiles[1].path = "../../../escape.txt"; }),
      ["profile", "import", "work", "--replace"],
      /has to lead to a file below/,
      "A profile export with '..'"
    );
    await refuse(exported, ["profile", "import", "../victim"], /would lead to another folder/, "Importing as '../victim'");

    const different = changed(manifest, (entry, all) => { all.upstreams.find((item) => item.id === "acme").repo = "https://example.invalid/other.git"; });
    delete different.workspace.upstreams.find((item) => item.id === "acme").sourceIdentity;
    await refuse(different, ["workspace", "import"], /already has profile 'personal', profile 'work', upstream 'acme'.*--replace/, "An import without --replace");
  });
}

/** Without --replace an import only adds. With it, nothing of the old pack stays. */
async function runImportModeChecks() {
  await withHome("modes", async ({ home, cli, workspace }) => {
    await writeFullWorkspace(workspace);
    const backup = path.join(home, "backup.json");
    cli(["workspace", "export", "--include-lock", "--output", backup]);
    const manifest = await readJson(backup);
    const work = path.join(workspace, "packs", "work");

    await write(path.join(work, "instructions", "CLAUDE.md"), "Added after the export.\n");
    await write(path.join(work, "skills", "later", "SKILL.md"), skillText("later"));
    cli(["workspace", "import", "--input", backup, "--replace"]);
    assert.equal(await exists(path.join(work, "instructions", "CLAUDE.md")), false);
    assert.equal(await exists(path.join(work, "skills", "later")), false);
    cli(["workspace", "diff", "--input", backup]);

    const single = path.join(home, "single.json");
    const document = JSON.parse(cli(["profile", "export", "work"]).stdout);
    delete document.profile.pack.instructions;
    await write(single, json(document));
    cli(["profile", "import", "work", "--input", single, "--replace", "--no-sync"]);
    assert.equal(await exists(path.join(work, "instructions")), false, "replacing should drop instructions that the export does not have.");
    assert.deepEqual((await fs.readdir(path.join(workspace, "packs"))).sort(), ["personal", "work"], "no temporary folder should be left.");

    // A second workspace with its own profile, source and pin takes the manifest in next to them.
    const own = { id: "own", repo: "https://example.invalid/own.git", defaultRef: "main" };
    const pin = { upstream: "own", ref: "main", resolvedRevision: "fedcba9876543210fedcba9876543210fedcba98" };
    await fs.rm(workspace, { recursive: true });
    cli(["init", "--profile", "mine"]);
    await write(path.join(workspace, "upstreams.json"), json({ upstreams: [own] }));
    await write(path.join(workspace, "skills-sync.lock.json"), json({ schemaVersion: 3, imports: [], pins: [pin] }));
    cli(["workspace", "import", "--input", backup]);
    const names = (items, key) => items.map((item) => item[key]).sort();
    assert.deepEqual(names((await readJson(path.join(workspace, "upstreams.json"))).upstreams, "id"), ["acme", "own", "team"]);
    assert.deepEqual(names((await readJson(path.join(workspace, "skills-sync.lock.json"))).pins, "upstream"), ["acme", "own"]);
    assert.equal(cli(["current"]).stdout.trim(), "mine", "an import without --replace should keep the default profile.");
    assert.equal(manifest.workspace.defaultProfile, "work");
  });
}

/** A profile name becomes a file name, so one that leads elsewhere is refused wherever it is given. */
async function runProfileNameChecks() {
  await withHome("names", async ({ home, cli, workspace }) => {
    cli(["init"]);
    await write(path.join(home, "victim.json"), json({ name: "victim", packPath: "workspace/packs/personal" }));
    const before = await snapshot(home);
    const bad = "../../../victim";
    for (const args of [
      ["new", bad],
      ["use", bad],
      ["remove", bad],
      ["init", "--profile", bad],
      ["profile", "clone", "personal", bad],
      ["profile", "clone", bad, "copy"],
      ["profile", "export", bad],
      ["profile", "show", bad],
      ["sync", "--profile", bad],
      ["new", "a\\b"],
      ["new", "nul"]
    ]) {
      assert.match(cli(args, 1).stderr, /Profile name '.+' cannot be used/, args.join(" "));
    }
    assert.deepEqual(await snapshot(home), before);

    await write(path.join(workspace, "config.json"), json({ defaultProfile: bad }));
    assert.match(cli(["sync"], 1).stderr, /default profile in .*config\.json\. Set another with: use <name>/);
    cli(["use", "personal"]);
    await write(path.join(workspace, "profiles", "personal.json"), json({ name: "personal", packPath: home }));
    assert.match(cli(["sync"], 1).stderr, /set packPath to that/);
    await write(path.join(workspace, "profiles", "personal.json"), json({ name: "personal", packPath: "workspace/packs/personal" }));

    await write(path.join(workspace, "skills-sync.lock.json"), json({ schemaVersion: 4, pins: [] }));
    assert.match(cli(["sync"], 1).stderr, /skills-sync\.lock\.json was written by a newer skills-sync\. Upgrade/);
    await fs.rm(path.join(workspace, "skills-sync.lock.json"));
  });
}

const SECRET = "ghp_0123456789abcdefghijABCDEFGHIJ012345";

/** A setup worth restoring: an own skill, an imported one from a git source, instructions, a hook and MCP servers. */
async function writeSetup(ctx, { source }) {
  const { cli, workspace } = ctx;
  const pack = path.join(workspace, "packs", "personal");
  cli(["init"]);
  await write(path.join(pack, "skills", "notes", "SKILL.md"), skillText("notes"));
  await write(path.join(pack, "skills", "notes", "run.sh"), "#!/bin/sh\necho hi\n");
  await write(path.join(pack, "instructions", "AGENTS.md"), "# Rules\n\nBe brief.\n");
  await write(path.join(pack, "hooks", "hooks.json"), json({
    hooks: [
      { id: "guard", name: "guard", event: "beforeTool", action: { type: "shell", payload: "node guard.js \u001b[2K--strict" } },
      { id: "idle", name: "idle", event: "afterTool", enabled: false, action: { type: "shell", payload: "node idle.js" } }
    ]
  }));
  await write(path.join(pack, "mcp", "servers.json"), json({
    servers: { github: { command: "npx", args: ["-y", "github-mcp"], env: { GITHUB_TOKEN: SECRET } }, docs: { url: "https://example.invalid/mcp" } }
  }));
  if (source) {
    cli(["profile", "add-skill", "personal", "--source", source, "--provider", "git", "--upstream-id", "shared", "--all", "--no-sync"]);
  }
}

/** A git repository with one skill, as a source to import from. */
async function writeSkillSource(root) {
  await write(path.join(root, "skills", "shared-one", "SKILL.md"), skillText("shared-one"));
  git(root, "init", "--quiet", "--initial-branch=main");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "One skill");
  return root;
}

const claudeSkills = async (home) => (await fs.readdir(path.join(home, ".claude", "skills"))).sort();

async function runRestoreFromGitChecks() {
  await withHome("push", async (first) => {
    const source = await writeSkillSource(path.join(first.home, "shared-skills"));
    const remote = path.join(first.home, "remote.git");
    await writeSetup(first, { source });
    first.cli(["sync"]);
    await write(path.join(first.workspace, "backups", "agent-edits-1", "old.md"), "An edit.\n");

    git(first.workspace, "init", "--quiet", "--initial-branch=main");
    const warned = first.cli(["init"]).stderr;
    assert.match(warned, /plain secret from these MCP servers: github \(personal\)/, "init should warn before the first commit.");
    assert.doesNotMatch(warned, new RegExp(SECRET), "a warning must not show the secret.");
    git(first.workspace, "add", ".");
    const tracked = git(first.workspace, "ls-files").split("\n");
    assert.deepEqual(tracked.filter((file) => /^(state|backups|manifests)\//.test(file)), [], "state should not be committed.");
    assert.ok(tracked.includes("skills-sync.lock.json") && tracked.includes("packs/personal/skills/notes/run.sh"));
    git(first.workspace, "commit", "--quiet", "-m", "My setup");
    git(first.home, "init", "--quiet", "--bare", "--initial-branch=main", remote);
    git(first.workspace, "remote", "add", "origin", remote);
    git(first.workspace, "push", "--quiet", "origin", "main");
    assert.doesNotMatch(first.cli(["sync"]).stderr, /plain secret/, "a committed file should not be reported on every sync.");
    assert.equal(git(first.workspace, "status", "--porcelain"), "", "a sync that changes nothing should leave the repository clean.");

    await withHome("restore", async (second) => {
      const refused = second.cli(["init", "--from", remote], 1);
      assert.match(refused.stdout, /1 profile, 1 own skill, 1 imported skill, 0 commands, instructions in 1 profile/);
      assert.match(refused.stdout, /personal +guard +beforeTool +node guard\.js \\u\{1b\}\[2K--strict/, "a hook should be shown as it is written.");
      assert.doesNotMatch(refused.stdout, /idle/, "a hook that is off does not run.");
      assert.match(refused.stdout, /personal +github +GITHUB_TOKEN=\*\*\* npx -y github-mcp/);
      assert.match(refused.stdout, /personal +docs +https:\/\/example\.invalid\/mcp/);
      assert.match(refused.stderr, /plain secret from these MCP servers: github/);
      assert.match(refused.stderr, /Nothing was installed.*--yes/);
      assert.doesNotMatch(`${refused.stdout}${refused.stderr}`, new RegExp(SECRET));
      assert.equal(second.cli(["init", "--from", remote, "--dry-run"]).stdout.includes("Nothing was installed."), true);
      assert.deepEqual(await fs.readdir(path.dirname(second.workspace)), [], "a refused setup should leave nothing behind.");

      second.cli(["init", "--from", remote, "--yes"]);
      assert.deepEqual(await claudeSkills(second.home), await claudeSkills(first.home));
      assert.equal(await read(path.join(second.home, ".claude", "CLAUDE.md")), "# Rules\n\nBe brief.\n");
      assert.equal(await read(path.join(second.workspace, "packs", "personal", "skills", "notes", "run.sh")), "#!/bin/sh\necho hi\n");
      assert.equal(git(second.workspace, "status", "--porcelain"), "", "a restored workspace should have nothing to commit after its first sync.");
      assert.match(second.cli(["init", "--from", remote, "--yes"], 1).stderr, /already set up from there[\s\S]*git -C ".*" pull/);

      await write(path.join(first.workspace, "packs", "personal", "skills", "second", "SKILL.md"), skillText("second"));
      git(first.workspace, "add", ".");
      git(first.workspace, "commit", "--quiet", "-m", "Another skill");
      git(first.workspace, "push", "--quiet", "origin", "main");
      git(second.workspace, "pull", "--quiet");
      second.cli(["sync"]);
      assert.equal((await claudeSkills(second.home)).includes("second"), true);
    });
  });
}

async function runRestoreRefusalChecks() {
  await withHome("source", async (first) => {
    const address = "https://someone:hunter2@127.0.0.1:1/setup.git";
    const repository = path.join(first.home, "dotfiles");
    const setup = path.join(repository, "agents");
    await writeFullWorkspace(setup);
    await write(path.join(setup, "State", "active-profile.json"), json({ bindings: [] }));
    await write(path.join(setup, "manifests", "targets.override.json"), json({}));

    await withHome("target", async (second) => {
      const parent = path.dirname(second.workspace);
      const refuse = async (args, message) => {
        const result = second.cli(["init", "--from", ...args], 1);
        assert.match(result.stderr, message);
        assert.doesNotMatch(`${result.stdout}${result.stderr}`, /hunter2/, "a password in an address must not be printed.");
        assert.deepEqual(await fs.readdir(parent).catch(() => []), [], `${args.join(" ")} should leave nothing behind.`);
      };
      await refuse([address], /Could not read the repository.*git clone/);
      await refuse(["--upload-pack=x:y"], /Could not read the repository/);
      await refuse([repository], /not a skills-sync workspace.*profiles/);
      await refuse([setup, "--seed"], /either --from or --seed/);
      await refuse([setup, "--yes", "--profile", "other"], /no profile 'other'.*personal, work/);
      await write(path.join(setup, "profiles", "broken.json"), json({ name: "broken", packPath: "../../elsewhere" }));
      await refuse([setup, "--yes"], /not a pack of this workspace/);
      await fs.rm(path.join(setup, "profiles", "broken.json"));

      // A folder of a dotfiles repository is copied. Its imports read a folder that is not on this computer.
      const sources = path.join(setup, "packs", "work", "sources.json");
      await write(sources, json({ imports: [{ upstream: "team", paths: ["pdf"] }] }));
      assert.match(second.cli(["init", "--from", setup, "--yes"], 1).stderr, /in place but not synced.*team \(.*team-skills\)/);
      assert.deepEqual((await fs.readdir(second.workspace)).filter((name) => ["state", "manifests"].includes(name.toLowerCase())), []);
      assert.equal(await exists(path.join(second.workspace, ".gitignore")), true);

      await write(path.join(second.workspace, "packs", "work", "sources.json"), json({ imports: [] }));
      second.cli(["sync"]);
      const before = await snapshot(second.workspace);
      assert.match(second.cli(["init", "--from", setup, "--yes"], 1).stderr, /already holds a setup[\s\S]*skills-sync unlink[\s\S]*workspace\.old/);
      assert.deepEqual(await snapshot(second.workspace), before);
    });

    // A repository that was pushed with its state: that state is of another computer, and lists files to remove.
    git(setup, "init", "--quiet", "--initial-branch=main");
    await write(path.join(setup, "packs", "work", "sources.json"), json({ imports: [] }));
    git(setup, "add", ".");
    git(setup, "commit", "--quiet", "-m", "Everything");
    await withHome("state", async ({ cli, workspace }) => {
      const result = cli(["init", "--from", setup, "--yes", "--profile", "personal"]);
      assert.match(result.stderr, /Left out state\/, backups\/, manifests\//);
      assert.equal(await exists(path.join(workspace, "manifests", "targets.override.json")), false);
      assert.equal(git(workspace, "ls-files", ":(icase)state"), "");
      assert.equal(cli(["current"]).stdout.trim(), "personal");
    });
  });
}

/** Instructions can name files of the computer they land on, so a restored setup shows which before agents read them. */
async function runOutsideFileChecks() {
  await withHome("outside", async (first) => {
    first.cli(["init"]);
    const instructions = path.join(first.workspace, "packs", "personal", "instructions");
    await write(path.join(instructions, "AGENTS.md"), "@~/private/notes.md\n@parts/style.md\n");
    await write(path.join(instructions, "parts", "style.md"), "Style.\n");
    const exported = path.join(first.home, "profile.json");
    first.cli(["profile", "export", "personal", "--output", exported]);
    first.cli(["profile", "import", "copy", "--input", exported, "--no-sync"]);
    const copied = path.join(first.workspace, "packs", "copy", "instructions", "parts", "style.md");
    assert.equal(await fs.readFile(copied, "utf8"), "Style.\n", "an included file should travel with the profile.");

    await withHome("outside-restore", async (second) => {
      const refused = second.cli(["init", "--from", first.workspace], 1);
      assert.match(refused.stdout, /read these files of this computer[\s\S]*personal +~\/private\/notes\.md/);
      assert.match(refused.stderr, /Nothing was installed.*--yes/);
    });
  });
}

export const scenarios = [
  runOutsideFileChecks,
  runExportFormatChecks,
  runRestoreFromGitChecks,
  runInstructionFilesChecks,
  runRestoreRefusalChecks,
  runRefusedImportChecks,
  runImportModeChecks,
  runProfileNameChecks
];
