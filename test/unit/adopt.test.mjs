import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { extractSkillSummary, parseSimpleFrontmatter } from "../../src/infra/internal/core.js";
import { fetchRefAndResolveCommit } from "../../src/infra/internal/git-runtime.js";
import { normalizeSourceInput, suggestLongerRef } from "../../src/infra/internal/source-normalization.js";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/**
 * Serves a local repository as https://github.com/owner/repo.git and https://gitlab.com/group/sub/repo.git.
 * `gitCalls` returns the git commands that ran, from git's own trace.
 */
async function withRemote(refs, run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-refs-"));
  const keep = Object.fromEntries(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TRACE"].map((name) => [name, process.env[name]]));
  const tracePath = path.join(root, "trace.log");
  try {
    for (const served of [["github", "owner", "repo.git"], ["gitlab", "group", "sub", "repo.git"]]) {
      const repo = path.join(root, ...served);
      await fs.mkdir(repo, { recursive: true });
      git(repo, "init", "-q", "--bare");
      const tree = git(repo, "mktree");
      const commit = git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit-tree", tree, "-m", "first");
      for (const ref of refs) {
        git(repo, "update-ref", ref, commit);
      }
    }
    const served = (name) => `file:///${path.join(root, name).split(path.sep).join("/").replace(/^\//, "")}/`;
    await fs.writeFile(
      path.join(root, "gitconfig"),
      `[url "${served("github")}"]\n\tinsteadOf = https://github.com/\n[url "${served("gitlab")}"]\n\tinsteadOf = https://gitlab.com/\n`
    );
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TRACE: tracePath });
    const gitCalls = async () => {
      const trace = await fs.readFile(tracePath, "utf8").catch(() => "");
      return trace.split("\n").filter((line) => /trace: built-in: git /.test(line)).map((line) => line.split("built-in: git ")[1]);
    };
    await run({ root, gitCalls });
  } finally {
    for (const [name, value] of Object.entries(keep)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const REFS = ["refs/heads/main", "refs/heads/feature/x", "refs/heads/feature/x-2", "refs/tags/release/v1", "refs/heads/fix#12/y"];

test("a pasted address is split at the longest branch or tag the repository has", async () => {
  await withRemote(REFS, async ({ gitCalls }) => {
    const split = async (url, options) => {
      const { repo, defaultRef, root } = await normalizeSourceInput(url, options);
      return { repo, defaultRef, root };
    };
    const repo = "https://github.com/owner/repo.git";
    assert.deepEqual(await split("https://github.com/owner/repo/tree/feature/x/skills/foo"), { repo, defaultRef: "feature/x", root: "skills/foo" });
    assert.deepEqual(await split("https://github.com/owner/repo/tree/feature/x"), { repo, defaultRef: "feature/x", root: null });
    assert.deepEqual(await split("https://github.com/owner/repo/tree/release/v1/skills"), { repo, defaultRef: "release/v1", root: "skills" });
    assert.deepEqual(await split("https://github.com/owner/repo/tree/fix%2312/y/my%20skill"), { repo, defaultRef: "fix#12/y", root: "my skill" });
    assert.deepEqual(await split("https://gitlab.com/group/sub/repo/-/tree/feature/x/skills/foo"), {
      repo: "https://gitlab.com/group/sub/repo.git",
      defaultRef: "feature/x",
      root: "skills/foo"
    });

    const before = (await gitCalls()).length;
    assert.deepEqual(await split("https://github.com/owner/repo/tree/feature/x/skills/foo"), { repo, defaultRef: "feature/x", root: "skills/foo" });
    assert.equal((await gitCalls()).length, before, "the same address should be looked up once.");
  });
});

test("an address that leaves no question asks the network nothing", async () => {
  await withRemote(REFS, async ({ gitCalls }) => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const cases = [
      ["owner/plain", {}, null, null],
      ["https://github.com/owner/plain", {}, null, null],
      ["https://gitlab.com/group/sub/plain", {}, null, null],
      ["https://github.com/owner/plain/tree/v2", {}, "v2", null],
      ["https://github.com/owner/plain/tree/main/skills/foo", {}, "main", "skills/foo"],
      [`https://github.com/owner/plain/tree/${commit}/skills/foo`, {}, commit, "skills/foo"],
      ["https://github.com/owner/plain/tree/topic/y/skills/foo", { defaultRef: "topic/y" }, "topic/y", "skills/foo"]
    ];
    for (const [url, options, defaultRef, root] of cases) {
      const descriptor = await normalizeSourceInput(url, options);
      assert.deepEqual([descriptor.defaultRef, descriptor.root], [defaultRef, root], url);
    }
    assert.deepEqual(await gitCalls(), []);
  });
});

test("an address without a matching ref keeps its first segment, and the error names the options", async () => {
  await withRemote(REFS, async ({ root }) => {
    const unmatched = "https://github.com/owner/repo/tree/gone/x/skills";
    const descriptor = await normalizeSourceInput(unmatched);
    assert.deepEqual([descriptor.defaultRef, descriptor.root], ["gone", "x/skills"]);
    const clone = path.join(root, "clone");
    git(root, "clone", "-q", "--bare", descriptor.repo, clone);
    await assert.rejects(
      fetchRefAndResolveCommit(clone, "gone", { repo: descriptor.repo, missingRefHint: suggestLongerRef(unmatched, "gone") }),
      /Ref 'gone' was not found .*--ref and the folder with --root or --path/
    );
    assert.equal(suggestLongerRef(unmatched, "other"), "", "a ref the user named needs no advice about the address.");

    const unreachable = await normalizeSourceInput("https://github.com/owner/missing/tree/feature/x/skills");
    assert.deepEqual([unreachable.defaultRef, unreachable.root], ["feature", "x/skills"]);
  });
});

test("~ in a source path falls back to the account's home folder", async () => {
  const keep = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  delete process.env.HOME;
  delete process.env.USERPROFILE;
  try {
    const descriptor = await normalizeSourceInput("~", { provider: "local-path" });
    assert.equal(descriptor.path, path.resolve(os.homedir()));
  } finally {
    Object.assign(process.env, Object.fromEntries(Object.entries(keep).filter(([, value]) => value !== undefined)));
  }
});

test("a skill header is read with its folded, literal and quoted values", async () => {
  const read = (...lines) => parseSimpleFrontmatter(["---", ...lines, "---", "", "Body"].join("\n")).frontmatter;
  assert.equal(read("description: >", "  Reviews code.", "  Use before a commit: always.", "", "  Second part.", "name: x").description, "Reviews code. Use before a commit: always.\nSecond part.");
  assert.equal(read("description: >-", "  One", "  two").description, "One two");
  assert.equal(read("description: |", "  One", "    two", "  three", "name: x").description, "One\n  two\nthree");
  assert.equal(read("description: |2-", "   One").description, "One");
  assert.equal(read("description: >", "  Steps:", "    a", "    b", "  End").description, "Steps:\n  a\n  b\nEnd");
  assert.equal(read("description: >", "  Text", "name: after").name, "after", "a block should end at the next key.");
  assert.equal(read("description: \"Says \\\"hi\\\" \\u00e9\" # note").description, "Says \"hi\" é");
  assert.equal(read("description: 'It''s quoted'").description, "It's quoted");
  assert.equal(read("description: \"Starts here", "  and ends here\"").description, "Starts here and ends here");
  assert.equal(read("description: Starts here", "  and ends here").description, "Starts here and ends here");
  assert.equal(read("description:", "  On the next line").description, "On the next line");
  assert.equal(read("description: Plain: with # signs").description, "Plain: with # signs");
  assert.deepEqual(read("name: top", "metadata:", "  type: feedback", "  name: nested", "tags:", "  - a"), { name: "top", type: "feedback" });
  assert.deepEqual(parseSimpleFrontmatter("---\nname: x\nno end").frontmatter, {});
  assert.deepEqual(parseSimpleFrontmatter("---\r\ndescription: >\r\n  One\r\n  two\r\n---\r\nBody\r\n"), { frontmatter: { description: "One two" }, bodyLines: ["Body", ""] });
});

test("a summary stays on one line, so a list can print it in a cell", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-summary-"));
  try {
    const skillPath = path.join(folder, "SKILL.md");
    await fs.writeFile(skillPath, "---\nname: x\ndescription: |\n  First line.\n  Second line.\n---\n");
    assert.equal(await extractSkillSummary(skillPath), "First line. Second line.");
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});
