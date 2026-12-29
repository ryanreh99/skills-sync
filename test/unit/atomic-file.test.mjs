import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeFileAtomic } from "../../src/infra/internal/atomic-file.js";

test("writeFileAtomic never shows a reader a partial file, and leaves an unchanged one alone", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-atomic-"));
  const file = path.join(root, "nested", "settings.json");
  try {
    const versions = ["a", "b"].map((letter) => letter.repeat(2_000_000));
    assert.equal(await writeFileAtomic(file, versions[0]), true);
    const { mtimeMs } = await fs.stat(file);
    assert.equal(await writeFileAtomic(file, versions[0]), false);
    assert.equal((await fs.stat(file)).mtimeMs, mtimeMs);

    let done = false;
    const reader = (async () => {
      while (!done) {
        assert.ok(versions.includes(await fs.readFile(file, "utf8")), "a reader should see one whole version.");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    })();
    for (let round = 1; round <= 6; round += 1) {
      await writeFileAtomic(file, versions[round % 2]);
    }
    done = true;
    await reader;
    const open = await fs.open(file);
    await writeFileAtomic(file, "written while another program holds it");
    await open.close();
    assert.equal(await fs.readFile(file, "utf8"), "written while another program holds it");
    assert.deepEqual(await fs.readdir(path.dirname(file)), ["settings.json"], "no temporary file should be left.");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("writeFileAtomic writes through a link to a file, and leaves the link", { skip: process.platform === "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-atomic-link-"));
  try {
    const at = (...parts) => path.join(root, ...parts);
    await fs.mkdir(at("dotfiles"));
    await fs.mkdir(at("home"));
    await fs.writeFile(at("dotfiles", "settings.json"), "old", { mode: 0o600 });
    await fs.symlink(at("dotfiles", "settings.json"), at("dotfiles", "again.json"));
    await fs.symlink("../dotfiles/again.json", at("home", "settings.json"));
    await fs.symlink("../dotfiles/later.json", at("home", "later.json"));
    await fs.symlink(at("dotfiles"), at("home", "folder"));

    assert.equal(await writeFileAtomic(at("home", "settings.json"), "new"), true);
    assert.equal(await writeFileAtomic(at("home", "settings.json"), "new"), false);
    assert.equal(await fs.readFile(at("dotfiles", "settings.json"), "utf8"), "new");
    assert.equal((await fs.stat(at("dotfiles", "settings.json"))).mode & 0o777, 0o600);
    await writeFileAtomic(at("home", "later.json"), "made");
    assert.equal(await fs.readFile(at("dotfiles", "later.json"), "utf8"), "made", "a link can come before its file.");
    await writeFileAtomic(at("home", "folder", "inside.json"), "inside");
    assert.equal(await fs.readFile(at("dotfiles", "inside.json"), "utf8"), "inside");
    for (const link of [at("home", "settings.json"), at("home", "later.json"), at("home", "folder"), at("dotfiles", "again.json")]) {
      assert.equal((await fs.lstat(link)).isSymbolicLink(), true, `${link} should still be a link.`);
    }
    assert.deepEqual((await fs.readdir(at("dotfiles"))).sort(), ["again.json", "inside.json", "later.json", "settings.json"], "no temporary file stays.");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
