import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const REPO_URL = "https://github.com/ryanreh99/skills-sync/blob/main/";
const RAW_URL = "https://raw.githubusercontent.com/ryanreh99/skills-sync/main/";

const readText = (file) => fs.readFile(path.join(repoRoot, file), "utf8");
const readJson = async (file) => JSON.parse(await readText(file));
const exists = (file) => fs.access(path.join(repoRoot, file)).then(() => true, () => false);

test("the Claude Code and Codex plugins describe this package and its skill", async () => {
  const pkg = await readJson("package.json");
  const claude = await readJson(".claude-plugin/marketplace.json");
  const codexCatalog = await readJson(".agents/plugins/marketplace.json");
  const [claudePlugin] = claude.plugins;
  const [codexEntry] = codexCatalog.plugins;
  const codex = await readJson(path.join(codexEntry.source.path, ".codex-plugin", "plugin.json"));

  assert.equal(codex.version, pkg.version, "Codex shows this version, so it follows package.json.");
  for (const { name } of [claude, claudePlugin, codexCatalog, codexEntry, codex]) {
    assert.equal(name, "skills-sync", "the install commands in the README use this name.");
  }
  // Both agents copy the whole folder, and Claude Code installs the npm packages of one with a package.json.
  assert.equal(claudePlugin.source, "./skills");
  assert.equal(codexEntry.source.path, "./skills");
  assert.equal(await exists("skills/package.json"), false);

  const files = [...claudePlugin.skills, codex.skills].map((skill) => `${skill}/SKILL.md`);
  for (const file of [...files, codex.interface.logo, codex.interface.composerIcon]) {
    assert.match(file, /^\.\//, "a path in a plugin starts at its folder.");
    assert.ok(await exists(path.join("skills", file)), `${file} is missing.`);
  }
  // The limits in the plugin documentation of Codex.
  assert.ok(codex.interface.shortDescription.length <= 30);
  assert.ok(codex.interface.defaultPrompt.length <= 3);
  assert.ok(codex.interface.defaultPrompt.every((prompt) => prompt.length <= 128));
});

/** The anchors GitHub gives the headings of a page. */
function anchorsOf(text) {
  const withoutCode = text.replace(/^```[\s\S]*?^```/gm, "");
  return new Set(
    [...withoutCode.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) =>
      heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .trim()
        .replace(/\s/g, "-")
    )
  );
}

test("links between the pages lead somewhere", async () => {
  const docs = (await fs.readdir(path.join(repoRoot, "docs"))).filter((file) => file.endsWith(".md"));
  const pages = ["README.md", "skills/skills-sync/SKILL.md", ...docs.map((file) => `docs/${file}`)];
  const broken = [];
  let checked = 0;
  for (const page of pages) {
    const text = (await readText(page)).replace(/^```[\s\S]*?^```/gm, "");
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const own = [REPO_URL, RAW_URL].find((base) => target.startsWith(base));
      if (!own && /^[a-z]+:/i.test(target)) {
        continue; // Another site.
      }
      const [file, anchor] = (own ? target.slice(own.length) : target).split("#");
      const linked = file === "" ? page : own ? file : path.posix.join(path.posix.dirname(page), file);
      checked += 1;
      if (!(await exists(linked)) || (anchor && !anchorsOf(await readText(linked)).has(anchor))) {
        broken.push(`${page}: ${target}`);
      }
    }
  }
  assert.deepEqual(broken, []);
  assert.ok(checked > 50, "the links should have been found.");
});
