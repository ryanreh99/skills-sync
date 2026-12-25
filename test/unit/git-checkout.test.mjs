import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkoutCommit } from "../../src/infra/internal/git-runtime.js";

test("checkoutCommit completes a checkout that stopped halfway, and copes with long paths", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-checkout-"));
  const source = path.join(root, "source");
  const clone = path.join(root, "clone".padEnd(60, "x"));
  const longFile = path.join("skills", "a".repeat(120), `${"b".repeat(60)}.md`);
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "core.longpaths=true", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
  const readClone = async (file) => (await fs.readFile(path.join(clone, file), "utf8")).trim();
  try {
    await fs.mkdir(path.dirname(path.join(source, longFile)), { recursive: true });
    await fs.writeFile(path.join(source, longFile), "long\n");
    await fs.writeFile(path.join(source, "SKILL.md"), "short\n");
    git(source, "init", "-q");
    git(source, "add", ".");
    git(source, "commit", "-qm", "init");
    git(root, "clone", "-q", "--no-checkout", source, clone);
    const commit = git(clone, "rev-parse", "HEAD");
    // HEAD names the commit, but no file was written, as after a checkout that failed.
    await fs.writeFile(path.join(clone, ".git", "HEAD"), `${commit}\n`);

    await checkoutCommit(clone, commit, new Map());
    assert.equal(await readClone("SKILL.md"), "short");
    assert.equal(await readClone(longFile), "long");

    await fs.rm(path.join(clone, "SKILL.md"));
    await assert.rejects(checkoutCommit(clone, "0".repeat(40), new Map()));
    await checkoutCommit(clone, commit, new Map());
    assert.equal(await readClone("SKILL.md"), "short", "a failed checkout should not count as done.");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
