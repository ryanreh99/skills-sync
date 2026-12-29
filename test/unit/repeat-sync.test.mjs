// What a sync with nothing to change relies on to be quick: file work that runs side by side, and compiled schema checks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadValidator as loadBuiltValidator } from "../../dist/infra/internal/validators.js";
import { SCHEMAS } from "../../src/infra/internal/core.js";
import { checkoutCommit } from "../../src/infra/internal/git-runtime.js";
import { loadValidator } from "../../src/infra/internal/validators.js";
import { mapTogether } from "../../src/shared/map-together.js";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("mapTogether keeps the order, stays below its limit, and fails like a loop", async () => {
  let running = 0;
  let most = 0;
  const items = Array.from({ length: 12 }, (_, index) => index);
  const work = async (item) => {
    running += 1;
    most = Math.max(most, running);
    await pause(12 - item);
    running -= 1;
    return item * 2;
  };
  assert.deepEqual(
    await mapTogether(items, work, 3),
    items.map((item) => item * 2)
  );
  assert.equal(most, 3);
  assert.deepEqual(await mapTogether([], work), []);

  const ended = [];
  const failing = async (item) => {
    await pause(item === 1 ? 20 : 1);
    ended.push(item);
    if (item === 1 || item === 2) {
      throw new Error(`item ${item}`);
    }
  };
  await assert.rejects(
    mapTogether(items, failing, 4),
    /item 1/,
    "the first in order counts, not the first in time."
  );
  assert.ok(
    ended.includes(1) && !ended.includes(11),
    "what runs is finished, and nothing new starts."
  );
});

test("the build has a compiled check for every schema, and it says what ajv says", async () => {
  const documents = [
    null,
    {},
    { schemaVersion: 99 },
    { schemaVersion: 2, name: "", packPath: 5 },
    {
      schemaVersion: 3,
      upstreams: [{ id: "" }, { id: "a", provider: "git", repo: 5 }],
      pins: [{}],
      imports: [{ profile: "" }]
    },
    { servers: { a: {}, b: { command: "", url: 3 } } },
    {
      schemaVersion: 1,
      commands: [{ id: "A b" }, {}],
      hooks: [{ id: 1 }],
      skills: { x: { targets: ["a", "a"], invocation: "z" } }
    }
  ];
  for (const [name, schemaPath] of Object.entries(SCHEMAS)) {
    const [built, compiled] = [
      await loadBuiltValidator(schemaPath),
      await loadValidator(schemaPath)
    ];
    for (const document of documents) {
      assert.equal(built(document), compiled(document), name);
      assert.deepEqual(built.errors, compiled.errors, name);
    }
  }
});

test("checkouts of one clone share the work, and take turns when they want different commits", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-checkouts-"));
  const source = path.join(root, "source");
  const clone = path.join(root, "clone");
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args
      ],
      { cwd, encoding: "utf8" }
    ).trim();
  const commit = async (text) => {
    await fs.writeFile(path.join(source, "SKILL.md"), text);
    git(source, "add", ".");
    git(source, "commit", "-qm", text);
    return git(source, "rev-parse", "HEAD");
  };
  try {
    await fs.mkdir(source);
    git(source, "init", "-q");
    const first = await commit("first");
    const second = await commit("second");
    git(root, "clone", "-q", "--no-checkout", source, clone);
    const tracker = new Map();
    const read = () => fs.readFile(path.join(clone, "SKILL.md"), "utf8");
    // Without turns, git would refuse all but one of these because of its index.lock.
    await Promise.all(
      [first, first, first, second].map((wanted) => checkoutCommit(clone, wanted, tracker))
    );
    assert.equal(await read(), "second");
    await checkoutCommit(clone, first, tracker);
    assert.equal(await read(), "first");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
