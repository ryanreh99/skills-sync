import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CancelledError } from "../../src/shared/errors.js";

// The modules read the home folder from the environment once, when they load.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-undo-log-"));
process.env.SKILLS_SYNC_HOME = path.join(root, ".skills-sync");
const { formatReport } = await import("../../src/infra/internal/sync-report.js");
const { hasUnfinishedSync, runUndoable } = await import("../../src/infra/internal/undo-log.js");

const entry = (action, tool, name, more = {}) => ({ action, tool, surface: "skills", name, path: `/home/${tool}/${name}`, ...more });

test("a dry run lists names once for agents that get the same, and never cuts what goes away", () => {
  const many = Array.from({ length: 15 }, (_, index) => `s${index + 1}`);
  const lines = formatReport([
    ...["claude", "codex"].flatMap((tool) => many.map((name) => entry("create", tool, name))),
    entry("create", "gemini", "s1"),
    ...many.map((name) => entry("remove", "claude", `old-${name}`)),
    entry("keep", "claude", "mine", { note: "claude does not get the profile's" }),
    entry("save", "claude", "notes", { to: "/backups/notes" })
  ]);
  assert.deepEqual(lines, [
    "Create:",
    "  claude, codex skills: s1, s2, s3, s4, s5, s6, s7, s8, s9, s10, s11, s12 and 3 more",
    "  gemini skills: s1",
    "Remove:",
    `  claude skills: ${many.map((name) => `old-${name}`).join(", ")}`,
    "Keep yours:",
    "  /home/claude/mine (claude does not get the profile's)",
    "Save your version first:",
    "  /home/claude/notes -> /backups/notes"
  ]);
  assert.deepEqual(formatReport([]), []);
});

test("a group of changes is taken back when a later one fails or the user stops it", async () => {
  const at = (...parts) => path.join(root, ...parts);
  const describe = async () =>
    Promise.all(
      (await fs.readdir(root, { recursive: true }))
        .sort()
        .map(async (name) => [name, (await fs.lstat(at(name))).isFile() ? await fs.readFile(at(name), "utf8") : "folder"])
    );
  try {
    await fs.mkdir(at(".skills-sync"));
    await fs.mkdir(at("skill"));
    for (const name of ["edited", "removed", "moved"]) {
      await fs.writeFile(at(`${name}.md`), `${name}, as it was`);
    }
    const before = await describe();
    const changes = [
      { kind: "removeFile", path: at("removed.md") },
      { kind: "move", path: at("moved.md"), to: at("backups", "moved.md") },
      { kind: "write", path: at("moved.md"), content: "new" },
      { kind: "write", path: at("edited.md"), content: "new" },
      { kind: "link", path: at("agent", "skills", "skill"), target: at("skill") },
      { kind: "copy", from: at("skill"), path: at("agent", "own") }
    ];
    const failing = async (make) => {
      await make(changes);
      assert.equal(await fs.readFile(at("edited.md"), "utf8"), "new");
      assert.equal(await hasUnfinishedSync(), true);
      throw new Error("The next step failed.");
    };
    await assert.rejects(runUndoable(failing), /^Error: The next step failed\.$/);
    assert.deepEqual(await describe(), before);

    const stopped = async (make) => {
      await make(changes);
      process.emit("SIGINT", "SIGINT");
    };
    await assert.rejects(runUndoable(stopped), CancelledError);
    assert.deepEqual(await describe(), before);

    const replaced = async (make) => {
      await make(changes);
      await fs.rm(at("agent", "own"), { recursive: true });
      await fs.mkdir(at("agent", "own"));
      await fs.writeFile(at("agent", "own", "SKILL.md"), "made by the user meanwhile");
      throw new Error("The next step failed.");
    };
    await assert.rejects(runUndoable(replaced));
    assert.equal(await fs.readFile(at("agent", "own", "SKILL.md"), "utf8"), "made by the user meanwhile");
    await fs.rm(at("agent"), { recursive: true });
    assert.deepEqual(await describe(), before);

    await runUndoable((make) => make(changes));
    const after = Object.fromEntries(await describe());
    assert.equal("removed.md" in after, false);
    assert.equal(after["edited.md"], "new");
    assert.equal(await hasUnfinishedSync(), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
