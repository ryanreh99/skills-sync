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
