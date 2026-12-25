import assert from "node:assert/strict";
import test from "node:test";
import { getPackName } from "../../src/infra/internal/config.js";
import { SCHEMAS, assertObjectMatchesSchema } from "../../src/infra/internal/core.js";
import { getUpstreamRepoPath, runGit } from "../../src/infra/internal/git-runtime.js";
import { planPackFiles } from "../../src/infra/internal/pack-files.js";
import { assertProfileName, assertRelativePath, printable } from "../../src/shared/foreign-input.js";
import { holdsPlainSecret, maskUrlCredentials } from "../../src/shared/mask-mcp-server.js";

test("a profile name has to be an ordinary file name on every system", () => {
  for (const name of ["work", "work-2", "a.b", "two words", "日本", " padded "]) {
    assert.equal(assertProfileName(name), name.trim());
  }
  for (const name of ["", " ", ".", "..", "../x", "a/b", "a\\b", "C:", "C:x", "a:stream", "x.", "nul", "COM1.txt", "a\nb", "a.next", null, 7]) {
    assert.throws(() => assertProfileName(name), /cannot be used: .+ Use letters/, `${JSON.stringify(name)} should be refused.`);
  }
});

test("a path from a file stays below its folder on Windows and elsewhere", () => {
  for (const path of ["SKILL.md", "notes/SKILL.md", ".keep", "a b/c.d"]) {
    assert.equal(assertRelativePath(path, "a pack", "win32"), path);
  }
  const everywhere = ["", "/etc/x", "../x", "a/../../x", "a//b", "a/", "./a", "a\\..\\..\\x", "\\\\host\\share", null];
  const onWindows = ["C:/x", "c:x", "a/b.", "a/.. /x", "aux", "a/NUL.md", "a/lpt1", "a.md:stream", "what?.md"];
  for (const path of [...everywhere, ...onWindows]) {
    assert.throws(() => assertRelativePath(path, "a pack", "win32"), /in a pack cannot be used/, `${path} should be refused on Windows.`);
  }
  for (const path of everywhere) {
    assert.throws(() => assertRelativePath(path, "a pack", "linux"), /cannot be used/, `${path} should be refused on Linux.`);
  }
  assert.equal(assertRelativePath("what?.md", "a pack", "linux"), "what?.md");
});

test("packPath leads to a pack of the workspace and nowhere else", () => {
  assert.equal(getPackName({ packPath: "workspace/packs/work" }), "work");
  assert.equal(getPackName({ packPath: "local-overrides\\packs\\work\\" }), "work");
  for (const packPath of ["", "workspace", "workspace/packs", "workspace/packs/a/b", "workspace/packs/..", "../workspace/packs/a", "/srv/packs/a", "C:\\packs\\a"]) {
    assert.throws(() => getPackName({ name: "x", packPath }), /not a pack of this workspace|cannot be used/, `${packPath} should be refused.`);
  }
  assert.throws(() => getUpstreamRepoPath("../../elsewhere"), /outside the upstream cache/);
});

test("a pack is checked as a whole and written with a complete pack.json", async () => {
  const plan = (pack) => planPackFiles(pack, { profileName: "work", label: "Profile 'work'" });
  const files = await plan({ skillFiles: [{ path: "a/SKILL.md", contentBase64: "aGk=" }], instructions: "Hi.\n" });
  assert.deepEqual(files.map((file) => file.path), [
    "pack.json",
    "sources.json",
    "mcp/servers.json",
    "commands/commands.json",
    "hooks/hooks.json",
    "skills/a/SKILL.md",
    "instructions/AGENTS.md"
  ]);
  assert.equal(JSON.parse(files[0].content).name, "work");
  assert.equal(String(files[5].content), "hi");
  await assert.rejects(plan(null), /Profile 'work' has no pack/);
  await assert.rejects(plan({ skillFiles: [{ path: "a" }] }), /'a' in Profile 'work', skillFiles has no content/);
  await assert.rejects(plan({ instructionFiles: [{ path: "AGENTS.md", contentBase64: "" }] }), /does not belong there/);
  await assert.rejects(plan({ hooks: { schemaVersion: 2, hooks: [], later: 1 } }), /hooks was written by a newer skills-sync/);
});

test("a newer format asks for an upgrade, and a damaged file does not", async () => {
  const check = (value) => assertObjectMatchesSchema(value, SCHEMAS.upstreamsLock, "The lock");
  await assert.rejects(check({ schemaVersion: 4, pins: [] }), /The lock was written by a newer skills-sync\. Upgrade this one with: npm install -g/);
  await assert.rejects(check({ schemaVersion: 3, pins: {} }), /Schema validation failed for The lock/);
  await assert.rejects(check({ schemaVersion: "4", pins: [] }), /Schema validation failed/);
});

test("secrets are found and kept out of messages", async () => {
  assert.equal(holdsPlainSecret({ command: "npx", args: ["-y", "x"], env: { API_TOKEN: "abc", MODE: "fast" } }), true);
  assert.equal(holdsPlainSecret({ command: "npx", args: ["-y", "x"], env: { API_TOKEN: "${API_TOKEN}" } }), false);
  assert.equal(holdsPlainSecret({ url: "https://user:pw@example.invalid/mcp" }), true);
  assert.equal(maskUrlCredentials("a https://me:pw@h/x and ssh://git@h/y"), "a https://***@h/x and ssh://***@h/y");
  await assert.rejects(runGit(["clone", "--", "https://me:hunter2@127.0.0.1:1/x.git", "nowhere"]), (error) => !error.message.includes("hunter2"));
  assert.equal(printable("a\u001b[2Kb\u202e\n"), "a\\u{1b}[2Kb\\u{202e}\\u{a}");
});
