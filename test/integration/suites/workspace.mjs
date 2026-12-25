import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCliWithInput } from "../helpers.mjs";

// Portable workspace manifests: config-only export, --include-lock without
// runtime fields, byte-stable output across syncs, lock-free restore into an
// empty workspace, pinned-import warnings and diff exit codes. Every home is a
// fresh directory under os.tmpdir(); the real ~/.skills-sync is never touched.

const RUNTIME_FIELDS = ["materializedAgents", "appliedAt", "installedAt", "refreshedAt", "updatedAt", "contentHash"];
const FAKE_REVISION = "0123456789abcdef0123456789abcdef01234567";

async function createIsolatedHome(label) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-ws-${label}-`));
  // A file Claude Code wrote, so sync treats claude as installed and projects
  // into it.
  await fs.mkdir(path.join(home, ".claude", "projects"), { recursive: true });
  await fs.writeFile(path.join(home, ".claude", "projects", "session.json"), "{\"id\": 1}\n", "utf8");
  return {
    home,
    workspace: path.join(home, ".skills-sync", "workspace"),
    env: { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") }
  };
}

// Removes a temporary home without following links: a symlink or junction is
// unlinked as an entry, never descended into, so a link target is never deleted.
async function removeTreeNoFollow(target) {
  const tmpRoot = path.resolve(os.tmpdir());
  assert.equal(
    path.resolve(target).startsWith(tmpRoot + path.sep),
    true,
    `refusing to remove '${target}' outside the OS temp directory`
  );
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) {
    return;
  }
  if (stat.isSymbolicLink()) {
    await fs.unlink(target);
    return;
  }
  if (stat.isDirectory()) {
    for (const entry of await fs.readdir(target)) {
      await removeTreeNoFollow(path.join(target, entry));
    }
    await fs.rmdir(target);
    return;
  }
  await fs.unlink(target);
}

function cli(ctx, args, expectedStatus = 0) {
  return runCliWithInput(args, { env: ctx.env, expectedStatus });
}

async function readText(filePath) {
  return fs.readFile(filePath, "utf8");
}

function assertNoRuntimeFields(text, label) {
  for (const field of RUNTIME_FIELDS) {
    assert.equal(text.includes(`"${field}"`), false, `${label} must not contain runtime field '${field}'.`);
  }
}

export async function run() {
  const source = await createIsolatedHome("src");
  const restore = await createIsolatedHome("dst");
  try {
    // --- source workspace: a local-path upstream skill and an MCP server, synced into claude ---
    const fixturesRoot = path.join(source.home, "fixtures");
    await fs.mkdir(path.join(fixturesRoot, "ws-skill"), { recursive: true });
    await fs.writeFile(
      path.join(fixturesRoot, "ws-skill", "SKILL.md"),
      ["---", "name: ws-skill", "description: Workspace manifest fixture.", "---", "", "# ws-skill", ""].join("\n"),
      "utf8"
    );
    cli(source, ["init"]);
    cli(source, [
      "profile", "add-skill", "personal",
      "--source", fixturesRoot,
      "--provider", "local-path",
      "--upstream-id", "ws-fixtures",
      "--all",
      "--no-sync"
    ]);
    cli(source, ["profile", "add-mcp", "ws_probe", "--url", "https://example.invalid/mcp", "--transport", "http", "--no-sync"]);
    cli(source, ["sync"]);

    const lockPath = path.join(source.workspace, "skills-sync.lock.json");
    const liveLock = JSON.parse(await readText(lockPath));
    // Earlier versions also kept in the lock which agents got a skill, and when the last sync was.
    const lastRun = new Date().toISOString();
    Object.assign(liveLock.imports[0], {
      materializedAgents: [{ id: "claude", mode: "symlink", appliedAt: lastRun }],
      refreshedAt: lastRun
    });

    // Seed one git pin so --include-lock has something to carry. The personal
    // profile does not import from 'anthropic', so sync never resolves it.
    liveLock.pins = [
      {
        upstream: "anthropic",
        ref: "main",
        resolvedRevision: FAKE_REVISION,
        sourceIdentity: "git:https://github.com/anthropics/skills.git",
        sourceDescriptor: { provider: "git", repo: "https://github.com/anthropics/skills.git" },
        updatedAt: new Date().toISOString()
      }
    ];
    await fs.writeFile(lockPath, `${JSON.stringify(liveLock, null, 2)}\n`, "utf8");

    // --- export without a lock ---
    const configOnlyPath = path.join(source.home, "export-a.json");
    cli(source, ["workspace", "export", "--output", configOnlyPath]);
    const configOnlyText = await readText(configOnlyPath);
    const configOnly = JSON.parse(configOnlyText);
    assert.equal(configOnly.schemaVersion, 2, "export should keep manifest schemaVersion 2.");
    assert.equal("lock" in configOnly.workspace, false, "default export must leave the lock out.");
    assert.deepEqual(
      Object.keys(configOnly.workspace),
      ["defaultProfile", "profiles", "upstreams"],
      "default export should contain only config, with sorted keys."
    );
    assert.equal(
      configOnly.workspace.upstreams.some((item) => item.id === "ws-fixtures"),
      true,
      "export should include the profile's upstream."
    );
    assertNoRuntimeFields(configOnlyText, "config-only export");

    // --- export with --include-lock: pins only, no runtime fields ---
    const withLockPath = path.join(source.home, "export-lock-a.json");
    cli(source, ["workspace", "export", "--output", withLockPath, "--include-lock"]);
    const withLockText = await readText(withLockPath);
    const withLock = JSON.parse(withLockText);
    assert.deepEqual(Object.keys(withLock.workspace.lock), ["pins", "schemaVersion"], "exported lock should hold pins only.");
    assert.deepEqual(
      withLock.workspace.lock.pins,
      [
        {
          ref: "main",
          resolvedRevision: FAKE_REVISION,
          sourceDescriptor: { provider: "git", repo: "https://github.com/anthropics/skills.git" },
          sourceIdentity: "git:https://github.com/anthropics/skills.git",
          upstream: "anthropic"
        }
      ],
      "exported pins should keep upstream, ref, resolvedRevision, sourceIdentity and sourceDescriptor only."
    );
    assertNoRuntimeFields(withLockText, "--include-lock export");

    // --- determinism: a sync in between must not change either export ---
    await new Promise((resolve) => setTimeout(resolve, 20));
    cli(source, ["sync"]);
    const syncedLock = await readText(lockPath);
    assert.doesNotMatch(syncedLock, /appliedAt|refreshedAt/i, "a sync should leave the last run out of the lock.");
    cli(source, ["sync"]);
    assert.equal(await readText(lockPath), syncedLock, "a sync that changes nothing should leave the lock file as it is.");
    const configOnlyAgainPath = path.join(source.home, "export-b.json");
    const withLockAgainPath = path.join(source.home, "export-lock-b.json");
    cli(source, ["workspace", "export", "--output", configOnlyAgainPath]);
    cli(source, ["workspace", "export", "--output", withLockAgainPath, "--include-lock"]);
    assert.equal(await readText(configOnlyAgainPath), configOnlyText, "config-only exports around a sync should be byte-identical.");
    assert.equal(await readText(withLockAgainPath), withLockText, "--include-lock exports around a sync should be byte-identical.");

    // --- diff: clean, lock-only, then a config change ---
    const cleanDiff = JSON.parse(cli(source, ["workspace", "diff", "--input", configOnlyPath, "--format", "json"], 0).stdout);
    assert.equal(cleanDiff.configChanged, false, "diff right after export should report no config change.");
    assert.equal(cleanDiff.lockCompared, false, "diff against a lock-free manifest should not compare the lock.");
    assert.equal(cleanDiff.lockChanged, false, "an uncompared lock should not count as changed.");
    assert.match(
      cli(source, ["workspace", "diff", "--input", configOnlyPath], 0).stdout,
      /not compared/,
      "text diff should say the lock was not compared."
    );

    const pinnedLock = JSON.parse(await readText(lockPath));
    pinnedLock.pins[0].resolvedRevision = "fedcba9876543210fedcba9876543210fedcba98";
    await fs.writeFile(lockPath, `${JSON.stringify(pinnedLock, null, 2)}\n`, "utf8");
    const lockOnlyDiff = JSON.parse(cli(source, ["workspace", "diff", "--input", withLockPath, "--format", "json"], 0).stdout);
    assert.equal(lockOnlyDiff.configChanged, false, "a changed pin is not a config change.");
    assert.equal(lockOnlyDiff.lockChanged, true, "a changed pin should be reported as a lock change.");
    const lockOnlyText = cli(source, ["workspace", "diff", "--input", withLockPath], 0).stdout;
    assert.match(lockOnlyText, /Config Changed\s+no/, "text diff should show the config as unchanged.");
    assert.match(lockOnlyText, /pinned revisions only, not config/, "text diff should label a lock-only change.");
    const unchangedPinDiff = JSON.parse(
      cli(source, ["workspace", "diff", "--input", configOnlyPath, "--format", "json"], 0).stdout
    );
    assert.equal(unchangedPinDiff.configChanged, false, "runtime lock churn must not affect a lock-free diff.");

    cli(source, ["profile", "add-mcp", "ws_probe_two", "--url", "https://example.invalid/two", "--transport", "http", "--no-sync"]);
    const configDiff = JSON.parse(cli(source, ["workspace", "diff", "--input", configOnlyPath, "--format", "json"], 1).stdout);
    assert.equal(configDiff.configChanged, true, "a new MCP server should be a config change.");
    assert.equal(configDiff.profileContentChanged, true, "a new MCP server should change profile content.");
    cli(source, ["workspace", "diff", "--input", withLockPath], 1);
    cli(source, ["workspace", "sync", "--input", configOnlyPath, "--dry-run"], 0);

    // --- restore a lock-free manifest into an empty workspace, then sync ---
    cli(restore, ["workspace", "import", "--input", configOnlyPath, "--replace"]);
    assert.equal(
      await fs.lstat(path.join(restore.workspace, "skills-sync.lock.json")).then(() => true).catch(() => false),
      false,
      "importing a lock-free manifest should not write a lock."
    );
    cli(restore, ["sync"]);
    const restoredLock = JSON.parse(await readText(path.join(restore.workspace, "skills-sync.lock.json")));
    assert.equal(
      (restoredLock.imports ?? []).some((record) => record.upstream === "ws-fixtures" && record.profile === "personal"),
      true,
      "sync after a lock-free import should rebuild the lock records."
    );
    const restoredExportPath = path.join(restore.home, "export-restored.json");
    cli(restore, ["workspace", "export", "--output", restoredExportPath]);
    const restored = JSON.parse(await readText(restoredExportPath));
    assert.deepEqual(restored.workspace.upstreams, configOnly.workspace.upstreams, "restore should reproduce upstreams.");
    assert.deepEqual(restored.workspace.profiles, configOnly.workspace.profiles, "restore should reproduce profiles.");
    assert.equal(await readText(restoredExportPath), configOnlyText, "a restored workspace should export the same bytes.");
    cli(restore, ["workspace", "diff", "--input", configOnlyPath], 0);

    // --- a pinned import without a lock record warns on import ---
    const pinnedManifest = structuredClone(configOnly);
    const personalEntry = pinnedManifest.workspace.profiles.find((entry) => entry.profile.name === "personal");
    personalEntry.pack.sources.imports.push({
      upstream: "anthropic",
      ref: "main",
      tracking: "pinned",
      paths: ["skills/pdf"],
      destPrefix: "anthropic"
    });
    const pinnedManifestPath = path.join(restore.home, "pinned.json");
    await fs.writeFile(pinnedManifestPath, `${JSON.stringify(pinnedManifest, null, 2)}\n`, "utf8");
    const warned = cli(restore, ["workspace", "import", "--input", pinnedManifestPath, "--replace"]);
    assert.match(
      `${warned.stdout}${warned.stderr}`,
      /Pinned import anthropic@main in profile 'personal' has no lock record/,
      "import should warn when a pinned import has no lock pin."
    );

    pinnedManifest.workspace.lock = withLock.workspace.lock;
    await fs.writeFile(pinnedManifestPath, `${JSON.stringify(pinnedManifest, null, 2)}\n`, "utf8");
    const quiet = cli(restore, ["workspace", "import", "--input", pinnedManifestPath, "--replace"]);
    assert.doesNotMatch(`${quiet.stdout}${quiet.stderr}`, /Pinned import/, "a pinned import with a lock pin should not warn.");
    const writtenLock = JSON.parse(await readText(path.join(restore.workspace, "skills-sync.lock.json")));
    assert.equal(writtenLock.pins[0].resolvedRevision, FAKE_REVISION, "import should write the manifest's lock pins.");
  } finally {
    for (const ctx of [source, restore]) {
      try {
        runCliWithInput(["unlink"], { env: ctx.env });
      } catch {
        // Best effort: removeTreeNoFollow below never follows a leftover link.
      }
      await removeTreeNoFollow(ctx.home);
    }
  }
}
