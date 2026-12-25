import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { copyToClipboard } from "../../src/presentation/shell/clipboard.js";

// The commands here write to a file, so that a test run leaves the real clipboard alone.
test("copyToClipboard uses the first command that works and passes the text on unchanged", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-clipboard-"));
  const target = path.join(folder, "copied.txt");
  const text = "Zeile 1\nÄpfel → 日本語 🙂 \"quoted\" $HOME `x`\n";
  const save = "const c = []; process.stdin.on('data', (d) => c.push(d)).on('end', () => require('fs').writeFileSync(process.argv[1], Buffer.concat(c)))";
  try {
    await copyToClipboard(text, [
      ["no-such-clipboard-command", []],
      [process.execPath, ["-e", "process.exit(1)"]],
      [process.execPath, ["-e", save, target]]
    ]);
    assert.equal(await fs.readFile(target, "utf8"), text);
    await assert.rejects(copyToClipboard(text, [["no-such-clipboard-command", []]]), /none of no-such-clipboard-command worked/);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});
