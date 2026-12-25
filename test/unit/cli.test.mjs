import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const srcRoot = fileURLToPath(new URL("../../src/", import.meta.url));

async function readSourceFiles() {
  const names = (await fs.readdir(srcRoot, { recursive: true })).filter((name) => name.endsWith(".js"));
  return Promise.all(
    names.map(async (name) => {
      const filePath = path.join(srcRoot, name);
      return { filePath, text: await fs.readFile(filePath, "utf8") };
    })
  );
}

const relative = (filePath) => path.relative(srcRoot, filePath).split(path.sep).join("/");

/** File -> the project files its static imports name. A file loads all of them before its first line runs. */
async function readStaticImports() {
  const imports = new Map();
  for (const { filePath, text } of await readSourceFiles()) {
    const targets = [...text.matchAll(/^(?:import|export)\s[^;"]*?from "(\.[^"]+)";/gm), ...text.matchAll(/^import "(\.[^"]+)";/gm)];
    imports.set(relative(filePath), targets.map((match) => relative(path.resolve(path.dirname(filePath), match[1]))));
  }
  return imports;
}

test("help, --version and a mistyped command load no code that a command needs to run", async () => {
  const imports = await readStaticImports();
  const loaded = new Set();
  const visit = (file) => {
    if (!loaded.has(file)) {
      loaded.add(file);
      imports.get(file).forEach(visit);
    }
  };
  visit("index.js");
  assert.deepEqual([...loaded].filter((file) => /^(app|infra|domain)\/|^presentation\/shell\//.test(file)), ["infra/internal/terminal-ui.js"]);
});

test("every function that loads on demand exists", async () => {
  let checked = 0;
  const files = (await readSourceFiles()).filter(({ filePath }) => !filePath.endsWith("lazy.js"));
  for (const { filePath, text } of files) {
    const uses = [...text.matchAll(/const \{([^}]+)\} = lazyFunctions\(\s*\(\) => import\("([^"]+)"\)\s*\);/g)];
    const written = [...text.matchAll(/ = lazyFunctions\(/g)].length;
    assert.equal(uses.length, written, `${relative(filePath)} uses lazyFunctions in a form this test cannot read.`);
    for (const [, names, target] of uses) {
      const loaded = await import(pathToFileURL(path.resolve(path.dirname(filePath), target)));
      for (const name of names.split(",").map((item) => item.trim())) {
        assert.equal(typeof loaded[name], "function", `${relative(filePath)} loads ${name}, which ${target} does not export.`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 30, "the commands should load their code on demand.");
});
