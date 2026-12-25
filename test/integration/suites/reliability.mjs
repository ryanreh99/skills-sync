import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathExists, runCliWithInput } from "../helpers.mjs";

// Failure behaviour that a healthy workspace never exercises: a source or a ref that disappears, an
// agent's own MCP servers, upstream commits that do and do not touch a skill, and fail-closed hooks.
// Every scenario has its own home under os.tmpdir() and local git repositories, so none needs the network.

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

/** Reads every file under root, so that a refused command can be shown to have written nothing. */
async function readTree(root) {
  const files = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const filePath = path.join(entry.parentPath, entry.name);
      files[path.relative(root, filePath)] = await fs.readFile(filePath, "utf8");
    }
  }
  return files;
}

async function runMissingRefChecks() {
  await withHome("missing-ref", async ({ home, cli, json }) => {
    const repo = path.join(home, "tagged");
    const workspace = path.join(home, ".skills-sync", "workspace");
    const runtime = path.join(home, ".skills-sync", "internal");
    const claudeSkills = path.join(home, ".claude", "skills");
    const listSkills = () => fs.readdir(claudeSkills).catch(() => []);
    const assertRefused = async (args, ref, source = repo) => {
      const before = [await readTree(workspace), await readTree(runtime), await listSkills()];
      const { stderr } = cli(args, 1);
      assert.equal(stderr.includes(`'${ref}'`), true, `'${args.join(" ")}' should name the ref.\n${stderr}`);
      assert.equal(stderr.includes(source), true, `'${args.join(" ")}' should name the repository.\n${stderr}`);
      const after = [await readTree(workspace), await readTree(runtime), await listSkills()];
      assert.deepEqual(after, before, `'${args.join(" ")}' should change nothing.`);
    };

    await writeSkill(repo, "alpha", "Tagged version.");
    git(["init"], repo);
    git(["checkout", "-B", "main"], repo);
    commitAll(repo, "init");
    git(["tag", "v1.0"], repo);
    git(["tag", "v2.0"], repo);
    await writeSkill(repo, "alpha", "Main version.");
    commitAll(repo, "main moves on");
    cli(["sync"]);

    // Asking for a ref that was never there, by every way of naming the skills and the source.
    const fromSource = ["profile", "add-skill", "personal", "--source", repo, "--provider", "git"];
    await assertRefused([...fromSource, "--path", "alpha", "--ref", "v9.9"], "v9.9");
    await assertRefused([...fromSource, "--all", "--ref", "v9.9"], "v9.9");
    cli(["upstream", "add", "tagged", "--source", repo, "--provider", "git"]);
    const fromUpstream = ["profile", "add-skill", "personal", "--upstream", "tagged"];
    await assertRefused([...fromUpstream, "--path", "alpha", "--ref", "v9.9"], "v9.9");
    await assertRefused([...fromUpstream, "--path", "alpha", "--ref", "v9.9", "--no-sync"], "v9.9");
    await assertRefused(["list", "upstream-content", "--upstream", "tagged", "--ref", "v9.9"], "v9.9");
    await assertRefused(["search", "skills", "--query", "alpha", "--upstream", "tagged", "--ref", "v9.9"], "v9.9");

    // A tag deleted after the import was recorded, but before anything was installed from it.
    cli([...fromUpstream, "--path", "alpha", "--ref", "v1.0", "--no-sync"]);
    git(["tag", "-d", "v1.0"], repo);
    await assertRefused(["sync"], "v1.0");
    await assertRefused(["sync", "--dry-run"], "v1.0");
    cli(["profile", "remove-skill", "personal", "--upstream", "tagged", "--all", "--yes"]);

    // A tag deleted after it was installed: the lock still pins its commit, so sync keeps it.
    const installed = path.join(claudeSkills, "vendor__tagged__alpha", "SKILL.md");
    cli([...fromUpstream, "--path", "alpha", "--ref", "v2.0"]);
    assert.match(await fs.readFile(installed, "utf8"), /Tagged version\./);
    git(["tag", "-d", "v2.0"], repo);
    const refresh = json(["profile", "refresh", "personal", "--no-sync"], 1);
    assert.equal(refresh.results[0].status, "error", "refresh should not move a deleted tag to the default branch.");
    assert.match(refresh.results[0].error, /'v2\.0'/);
    cli(["sync"]);
    assert.match(await fs.readFile(installed, "utf8"), /Tagged version\./, "sync should keep the pinned commit.");
    cli(["profile", "remove-skill", "personal", "--upstream", "tagged", "--all", "--yes"]);

    // "main" that nobody asked for is a guess, so a repository that uses "master" still works.
    const masterRepo = path.join(home, "on-master");
    await writeSkill(masterRepo, "omega", "Master version.");
    git(["init"], masterRepo);
    git(["checkout", "-B", "master"], masterRepo);
    commitAll(masterRepo, "init");
    cli(["upstream", "add", "on-master", "--source", masterRepo, "--provider", "git", "--default-ref", "main"]);
    const fromMaster = ["profile", "add-skill", "personal", "--upstream", "on-master"];
    await assertRefused([...fromMaster, "--path", "omega", "--ref", "main"], "main", masterRepo);
    await assertRefused([...fromMaster, "--all", "--ref", "main"], "main", masterRepo);
    await assertRefused(["list", "upstream-content", "--upstream", "on-master", "--ref", "main"], "main", masterRepo);
    cli([...fromMaster, "--all"]);
    assert.match(await fs.readFile(path.join(claudeSkills, "vendor__on-master__omega", "SKILL.md"), "utf8"), /Master version\./);
  });
}

async function runSourceMixupChecks() {
  await withHome("source-mixup", async ({ home, cli, json }) => {
    const remotes = path.join(home, "remotes");
    const claudeSkills = path.join(home, ".claude", "skills");
    const cache = path.join(home, ".skills-sync", "upstreams_cache");
    const installed = (name) => fs.readFile(path.join(claudeSkills, name, "SKILL.md"), "utf8");
    const createRepo = async (name, skill) => {
      const repo = path.join(remotes, name);
      await writeSkill(repo, skill, "Tagged version.");
      git(["init"], repo);
      git(["checkout", "-B", "main"], repo);
      commitAll(repo, "init");
      git(["tag", "v1.0"], repo);
      await writeSkill(repo, skill, "Main version.");
      commitAll(repo, "main moves on");
      return repo;
    };
    await createRepo("tools.git", "alpha");
    const first = await createRepo("first", "from-first");
    const second = await createRepo("second", "from-second");
    // Serves github.com/acme from this folder, so that a GitHub URL needs no network.
    const served = `${remotes.replaceAll("\\", "/")}/`;
    await fs.writeFile(path.join(home, ".gitconfig"), `[url "${served}"]\n\tinsteadOf = https://github.com/acme/\n`, "utf8");

    // A ref in the URL counts even when the repository is registered with another default.
    const url = "https://github.com/acme/tools";
    cli(["upstream", "add", "tools", "--source", url, "--default-ref", "main"]);
    for (const selection of [["--path", "alpha"], ["--all"]]) {
      cli(["profile", "add-skill", "personal", "--source", `${url}/tree/v1.0`, ...selection]);
      assert.match(await installed("vendor__tools__alpha"), /Tagged version\./, "the ref in the source URL should be installed.");
      cli(["profile", "remove-skill", "personal", "--upstream", "tools", "--all", "--yes"]);
    }
    cli(["profile", "add-skill", "personal", "--source", `${url}/tree/v1.0`, "--ref", "main", "--path", "alpha"]);
    assert.match(await installed("vendor__tools__alpha"), /Main version\./, "--ref should win over the ref in the URL.");

    // An id that moves to another repository must not serve the clone of the earlier one.
    const listed = (args) => json(["list", "upstream-content", ...args]).skills.map((skill) => skill.path);
    cli(["profile", "add-skill", "personal", "--source", first, "--provider", "git", "--upstream-id", "reused", "--all"]);
    cli(["profile", "remove-skill", "personal", "--upstream", "reused", "--all", "--prune-upstream", "--yes"]);
    cli(["upstream", "add", "reused", "--source", second, "--provider", "git"]);
    assert.deepEqual(listed(["--upstream", "reused"]), ["from-second"], "a reused id should read its new repository.");
    cli(["profile", "add-skill", "personal", "--upstream", "reused", "--all"]);
    assert.match(await installed("vendor__reused__from-second"), /Main version\./);
    assert.deepEqual(listed(["--source", first, "--provider", "git"]), ["from-first"]);
    assert.deepEqual(listed(["--source", second, "--provider", "git"]), ["from-second"], "sources without an id should not mix.");

    // Replacing a clone must never delete a repository that an id reaches outside the cache.
    const outside = await createRepo(path.join("..", ".skills-sync", "outside"), "untouched");
    cli(["upstream", "add", "../outside", "--source", first, "--provider", "git"]);
    assert.match(cli(["list", "upstream-content", "--upstream", "../outside"], 1).stderr, /outside the upstream cache/);
    assert.equal(await pathExists(path.join(outside, "untouched", "SKILL.md")), true, "a folder outside the cache must survive.");
    cli(["upstream", "remove", "../outside"]);

    // An upstream that did not change keeps its clone, whether it is a URL or a local path.
    const markers = ["tools", "reused"].map((id) => path.join(cache, id, ".git", "kept"));
    await Promise.all(markers.map((marker) => fs.writeFile(marker, "", "utf8")));
    cli(["sync"]);
    cli(["profile", "refresh", "personal"]);
    for (const marker of markers) {
      assert.equal(await pathExists(marker), true, `an unchanged upstream should not be cloned again: ${marker}`);
    }
  });
}

async function removeLinks(root) {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      await fs.unlink(entryPath);
    } else if (entry.isDirectory()) {
      await removeLinks(entryPath);
    }
  }
}

async function runLinkChecks() {
  if (process.platform === "win32") {
    // Windows needs extra rights to create symlinks, and git writes them as text files without those.
    return;
  }
  await withHome("links", async ({ home, cli, json }) => {
    const repo = path.join(home, "linked");
    const secrets = path.join(home, "secrets");
    const claudeSkills = path.join(home, ".claude", "skills");
    const listSkills = () => fs.readdir(claudeSkills).catch(() => []);
    const addSkill = (selection, status = 0) =>
      cli(["profile", "add-skill", "personal", "--upstream", "linked", "--path", selection], status);
    const removeSkill = (selection, upstream = "linked") =>
      cli(["profile", "remove-skill", "personal", "--upstream", upstream, "--path", selection, "--yes"]);
    try {
      await writeSkill(secrets, "notes", "Private notes.");
      await fs.writeFile(path.join(secrets, "key"), "private\n", "utf8");
      const outside = {
        "absolute-file": path.join(secrets, "key"),
        "relative-file": "../../../../secrets/key",
        folder: secrets,
        dangling: path.join(home, "not-there")
      };
      for (const [name, target] of Object.entries(outside)) {
        await writeSkill(repo, name, "Links outside.");
        await fs.mkdir(path.join(repo, name, "references"));
        await fs.symlink(target, path.join(repo, name, "references", "extra"));
      }
      await writeSkill(repo, "inside", "Links inside.");
      await fs.mkdir(path.join(repo, "inside", "references"));
      await fs.symlink("../SKILL.md", path.join(repo, "inside", "references", "extra"));
      await writeSkill(repo, "clean", "No links yet.");
      await fs.symlink(secrets, path.join(repo, "through"));
      git(["init"], repo);
      git(["checkout", "-B", "main"], repo);
      commitAll(repo, "init");
      cli(["upstream", "add", "linked", "--source", repo, "--provider", "git"]);
      cli(["sync"]);

      for (const name of Object.keys(outside)) {
        const { stderr } = addSkill(name, 1);
        assert.match(stderr, new RegExp(`'${name}'.*'linked'.*outside`), "the error should name the skill and its upstream.");
        assert.match(stderr, /references\/extra/, "the error should name the link.");
        assert.deepEqual(await listSkills(), [], `the skill with a ${name} link should not be installed.`);
        removeSkill(name);
      }
      assert.match(addSkill("through/notes", 1).stderr, /'through\/notes'.*outside/, "a path through a link should be refused.");
      assert.deepEqual(await listSkills(), []);
      removeSkill("through/notes");

      addSkill("inside");
      const extra = path.join(claudeSkills, "vendor__linked__inside", "references", "extra");
      assert.match(await fs.readFile(extra, "utf8"), /Links inside\./, "a link inside the skill should keep working.");

      // A link that arrives with a later revision holds the installed one.
      addSkill("clean");
      await writeSkill(repo, "clean", "Now with a link.");
      await fs.symlink(path.join(secrets, "key"), path.join(repo, "clean", "extra"));
      commitAll(repo, "add a link");
      const refresh = json(["profile", "refresh", "personal", "--no-sync"], 1);
      assert.match(refresh.results.find((row) => row.path === "clean").error, /outside/);
      cli(["sync"]);
      const clean = path.join(claudeSkills, "vendor__linked__clean");
      assert.match(await fs.readFile(path.join(clean, "SKILL.md"), "utf8"), /No links yet\./);
      assert.deepEqual(await fs.readdir(clean), ["SKILL.md"]);

      const local = path.join(home, "local");
      await writeSkill(local, "folder", "Links outside.");
      await fs.symlink(secrets, path.join(local, "folder", "references"));
      const fromFolder = ["profile", "add-skill", "personal", "--source", local, "--provider", "local-path", "--all"];
      assert.match(cli(fromFolder, 1).stderr, /'folder'.*'local'.*outside/, "a local source should follow the same rule.");
      assert.match(await fs.readFile(extra, "utf8"), /Links inside\./, "a refused skill should leave the installed ones alone.");
      removeSkill("folder", "local");
    } finally {
      await removeLinks(home);
    }
  });
}

export async function run() {
  const scenarios = [
    runMissingSourceChecks,
    runMissingRefChecks,
    runSourceMixupChecks,
    runLinkChecks,
    runAdoptionChecks,
    runRefreshChecks,
    runFailClosedHookChecks
  ];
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
