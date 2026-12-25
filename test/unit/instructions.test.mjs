import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readMarkdownLines, resolveEffectiveInstructions, saveEnabledInclude } from "../../src/infra/internal/instruction-files.js";
import {
  describeOversizedInstructions,
  materializeBundleInstructions,
  readBundleInstructions,
  readInstructionsLimit
} from "../../src/infra/internal/instructions.js";
import { loadAgentIntegrations } from "../../src/infra/internal/agent-integrations.js";

const posix = (filePath) => filePath.split(path.sep).join("/");

/** Writes `{ "base/AGENTS.md": "text" }` below packs named base and child, then resolves the chain. */
async function withPacks(files, run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-instr-"));
  const packs = [path.join(root, "base"), path.join(root, "child")];
  const write = async (name, content) => {
    const [pack, ...rest] = name.split("/");
    const filePath = pack === "outside" ? path.join(root, name) : path.join(root, pack, "instructions", ...rest);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
    return filePath;
  };
  try {
    for (const [name, content] of Object.entries(files)) {
      await write(name, content);
    }
    await run({ root, packs, write, resolve: () => resolveEffectiveInstructions(packs) });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const text = (instructions) => instructions.content.toString("utf8");
const expanded = (instructions) => instructions.expanded.content.toString("utf8");

test("one file without includes in the pack is passed on byte for byte", async () => {
  const lines = [
    "\uFEFF# Rules\r",
    "@D:/elsewhere/global.md\r",
    "@/elsewhere/global.md\r",
    "@~/elsewhere/global.md",
    "See @docs/inline.md, mail me@example.md",
    "@README",
    "@https://example.com/rules.md",
    "    @indented/code.md",
    "```md",
    "@fenced.md",
    "```",
    "~~~~",
    "~~~",
    "@also-fenced.md",
    "~~~~",
    "<!--",
    "@commented-out.md",
    "-->",
    "last line without a break  "
  ].join("\n");
  await withPacks({ "base/AGENTS.md": lines }, async ({ resolve }) => {
    const instructions = await resolve();
    assert.equal(Buffer.compare(instructions.content, Buffer.from(lines)), 0);
    assert.equal(instructions.expanded.hash, instructions.hash);
    assert.deepEqual(instructions.problems, []);
    assert.deepEqual(
      instructions.includes.map((item) => [item.path, item.line, item.inPack, item.enabled]),
      [
        ["D:/elsewhere/global.md", 2, false, false],
        ["/elsewhere/global.md", 3, false, false],
        ["~/elsewhere/global.md", 4, false, false]
      ]
    );
  });
});

test("a fence closes only with its own marker, and text after it can include again", () => {
  const markdown = "```\n~~~\n@a.md\n```\n@b.md\n``` not a fence ```\n   @c\\ d.md\n";
  const includes = [...readMarkdownLines(markdown)].flatMap(({ include }) => include ?? []);
  assert.deepEqual(includes, ["b.md", "c\\ d.md"]);
});

test("AGENTS.md comes first, then the other files in name order; hidden, blank and other files are left out", async () => {
  await withPacks(
    {
      "base/zeta.md": "zeta\n",
      "base/alpha.md": "alpha\n\n\n",
      "base/AGENTS.md": "agents\n",
      "base/blank.md": " \n",
      "base/._AGENTS.md": "metadata",
      "base/notes.txt": "notes",
      "base/parts/only-included.md": "part"
    },
    async ({ resolve }) => {
      const instructions = await resolve();
      assert.equal(text(instructions), "agents\n\nalpha\n\nzeta\n");
      assert.deepEqual(instructions.parts.map((part) => part.name), ["AGENTS.md", "alpha.md", "zeta.md"]);
    }
  );
});

test("a child's file replaces the parent's file of the same name, also where the parent includes it", async () => {
  await withPacks(
    { "base/AGENTS.md": "base\n@style.md\n", "base/style.md": "base style\n", "base/tools.md": "base tools\n" },
    async ({ write, resolve }) => {
      assert.equal(text(await resolve()), "base\nbase style\n\nbase tools\n");
      await write("child/style.md", "child style\n");
      assert.equal(text(await resolve()), "base\nchild style\n\nbase tools\n");
      await write("child/AGENTS.md", "child\n");
      assert.equal(text(await resolve()), "child\n\nchild style\n\nbase tools\n");
      await write("child/AGENTS.md", "@../../base/instructions/AGENTS.md\nand more\n");
      assert.equal(text(await resolve()), "base\nchild style\nand more\n\nbase tools\n");
    }
  );
});

test("an include in the pack is replaced by its text, relative to the file that has the line", async () => {
  await withPacks(
    {
      "base/AGENTS.md": "top\n@parts/one\\ two.md\nbottom\n@./style.md",
      "base/parts/one two.md": "\uFEFFone\n@deep/three.md\n",
      "base/parts/deep/three.md": "three\n\n",
      "base/style.md": "style\n"
    },
    async ({ resolve }) => {
      const instructions = await resolve();
      assert.equal(text(instructions), "top\none\nthree\nbottom\nstyle", "style.md should stand where it is included, once.");
      assert.deepEqual(instructions.problems, []);
    }
  );
});

test("missing files, circles and paths that leave the pack are reported with file and line", async () => {
  await withPacks(
    {
      "base/AGENTS.md": "a\n@missing.md\n@b.md\n@../../outside/x.md\n@parts\n@parts.md\n",
      "base/b.md": "\n@./AGENTS.md\n",
      "base/parts.md/keep.txt": "",
      "outside/x.md": "secret"
    },
    async ({ root, resolve }) => {
      const instructions = await resolve();
      const file = (name) => path.join(root, "base", "instructions", name);
      const found = instructions.problems.filter((item) => item.startsWith(`${file("AGENTS.md")}:`));
      assert.match(found[0], /AGENTS\.md:2: '@missing\.md' does not exist in the pack/);
      assert.match(found[1], /AGENTS\.md:4: .*leaves the pack/);
      assert.match(found[2], /AGENTS\.md:6: '@parts\.md' is not a file/);
      assert.match(instructions.problems.join("\n"), /b\.md:2: .*circle: AGENTS\.md > b\.md > AGENTS\.md/);
      assert.doesNotMatch(expanded(instructions), /secret/);
      await assert.rejects(() => materializeBundleInstructions(instructions, path.join(root, "runtime")), /AGENTS\.md:2/);
    }
  );
});

test("an include never follows a link out of the pack", { skip: process.platform === "win32" }, async () => {
  await withPacks({ "outside/secret.md": "secret\n", "base/AGENTS.md": "a\n@parts/linked.md\n" }, async ({ root, resolve }) => {
    await fs.mkdir(path.join(root, "base", "instructions", "parts"));
    await fs.symlink(path.join(root, "outside", "secret.md"), path.join(root, "base", "instructions", "parts", "linked.md"));
    const instructions = await resolve();
    assert.match(instructions.problems[0], /AGENTS\.md:2: .*link to a file outside the pack/);
    assert.doesNotMatch(expanded(instructions), /secret/);
  });
});

test("a file outside the pack is read only for an enabled path, and its own includes are not followed", async () => {
  await withPacks(
    { "outside/a b.md": "outside\n@next.md\n@~/other.md\n", "outside/next.md": "next\n" },
    async ({ root, packs, write, resolve }) => {
      const outside = posix(path.join(root, "outside", "a b.md")).replaceAll(" ", "\\ ");
      const next = posix(path.join(root, "outside", "next.md")).replaceAll(" ", "\\ ");
      await write("base/AGENTS.md", `top\n@${outside}\n`);
      assert.equal(expanded(await resolve()), `top\n@${outside}\n`);

      assert.equal(await saveEnabledInclude(packs[1], outside, true), true);
      assert.equal(await saveEnabledInclude(packs[1], outside, true), false);
      let instructions = await resolve();
      assert.equal(text(instructions), `top\n@${outside}\n`, "an agent that follows the line should keep it.");
      assert.equal(expanded(instructions), `top\noutside\n@${next}\n@~/other.md\n`, "a relative line should become a full path.");
      assert.deepEqual(instructions.includes.map((item) => item.enabled), [true, false, false]);

      await saveEnabledInclude(packs[0], next, true);
      assert.equal(expanded(await resolve()), "top\noutside\nnext\n@~/other.md\n");

      await fs.rm(path.join(root, "outside", "next.md"));
      instructions = await resolve();
      assert.match(instructions.problems[0], /a b\.md:2: .*set-include .* --disable/);

      const runtime = path.join(root, "runtime");
      await saveEnabledInclude(packs[0], next, false);
      await materializeBundleInstructions(await resolve(), runtime);
      let bundled = await readBundleInstructions(runtime);
      assert.notEqual(bundled.expanded.sourcePath, bundled.sourcePath);
      await saveEnabledInclude(packs[1], outside, false);
      await materializeBundleInstructions(await resolve(), runtime);
      bundled = await readBundleInstructions(runtime);
      assert.equal(bundled.expanded.sourcePath, bundled.sourcePath);
    }
  );
});

test("the size limit is Codex's documented default unless its config sets another one", async () => {
  const codex = (await loadAgentIntegrations()).find((agent) => agent.id === "codex");
  const claude = (await loadAgentIntegrations()).find((agent) => agent.id === "claude");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-instr-limit-"));
  const config = path.join(root, "config.toml");
  try {
    assert.equal(await readInstructionsLimit(claude, config), null);
    assert.equal(await readInstructionsLimit(codex, config), 32_768);
    await fs.writeFile(config, "model = \"x\"\n[profiles.big]\nproject_doc_max_bytes = 9\n");
    assert.equal(await readInstructionsLimit(codex, config), 32_768);
    await fs.writeFile(config, "project_doc_max_bytes = 65_536\n[features]\n");
    assert.equal(await readInstructionsLimit(codex, config), 65_536);
    assert.equal(describeOversizedInstructions(codex, 32_768, 32_768), null);
    assert.match(describeOversizedInstructions(codex, 32_769, 32_768), /32769 bytes.*32768 bytes.*project_doc_max_bytes/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
