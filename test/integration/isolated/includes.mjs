import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathExists, runCliWithInput } from "../helpers.mjs";

// Global instructions from several files: what each agent gets for an `@path.md` line, and a line that
// cannot be resolved. Every scenario has its own home under os.tmpdir().

const TARGETS = {
  codex: [".codex", "AGENTS.md"],
  claude: [".claude", "CLAUDE.md"],
  copilot: [".copilot", "copilot-instructions.md"],
  gemini: [".gemini", "GEMINI.md"]
};

async function write(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

async function withHome(label, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-includes-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  try {
    for (const [agent, file, content] of [
      [".claude", "settings.json", "{\"model\": \"x\"}\n"],
      [".codex", "config.toml", "model = \"x\"\n"],
      [".copilot", "own.json", "{\"id\": 1}\n"],
      [".gemini", "settings.json", "{\"theme\": \"x\"}\n"]
    ]) {
      await write(path.join(home, agent, file), content);
    }
    cli(["init"]);
    cli(["use", "personal"]);
    const folder = path.join(home, ".skills-sync", "workspace", "packs", "personal", "instructions");
    await fn({
      home,
      cli,
      folder,
      writePart: (name, content) => write(path.join(folder, name), content),
      received: async (agent) => fs.readFile(path.join(home, ...TARGETS[agent]), "utf8"),
      drift: (status = 0) =>
        JSON.parse(cli(["agents", "drift", "--entities", "instructions", "--dry-run", "--format", "json"], status).stdout)
    });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function runOutsideFileChecks() {
  await withHome("outside", async ({ home, cli, folder, writePart, received, drift }) => {
    const outside = path.join(home, "notes", "global.md");
    const line = `@${outside.split(path.sep).join("/")}`;
    const authored = `# Rules\n\nClaude loads the next file through the import. Codex gets it another way.\n\n${line}\n`;
    await write(outside, "Shared memory.\n");
    await writePart("AGENTS.md", authored);

    assert.match(cli(["sync"]).stdout, /Not followed by codex, copilot, gemini: .*global\.md.*set-include/);
    for (const agent of Object.keys(TARGETS)) {
      assert.equal(await received(agent), authored, `${agent} should get a line that names an outside file as it is.`);
    }
    assert.doesNotMatch(cli(["sync"]).stdout, /Not followed by/, "a sync that changes no file should not repeat it.");

    const unknown = cli(["profile", "set-include", "~/notes/other.md", "--enable", "--no-sync"], 1);
    assert.match(unknown.stderr, /other\.md.*Lines that name a file outside the pack: .*global\.md/s);
    assert.match(cli(["profile", "set-include", "~/notes/global.md"], 1).stderr, /--enable or --disable/);

    cli(["profile", "set-include", "~/notes/global.md", "--enable"]);
    const withText = authored.replace(line, "Shared memory.");
    assert.equal(await received("claude"), authored, "Claude Code follows the line, so it should keep it.");
    for (const agent of ["codex", "copilot", "gemini"]) {
      assert.equal(await received(agent), withText, `${agent} should get the text of an enabled file.`);
    }
    assert.deepEqual(drift().agents.flatMap((agent) => agent.classes), [], "each agent should be compared with its own text.");
    cli(["doctor"]);

    await write(outside, "Changed memory.\n");
    const changed = drift(1).agents.filter((agent) => agent.classes.some((item) => item.code === "changed-instructions"));
    assert.deepEqual(changed.map((agent) => agent.tool).sort(), ["codex", "copilot", "gemini"]);
    cli(["sync"]);
    assert.match(await received("codex"), /Changed memory/);

    // Somebody else's profile may name any path on this machine, so an export carries no enabled path.
    const exported = path.join(home, "profile.json");
    cli(["profile", "export", "personal", "--output", exported]);
    cli(["profile", "import", "copy", "--input", exported, "--no-sync"]);
    assert.equal(await pathExists(path.join(folder, "..", "..", "copy", "instructions", "includes.json")), false);

    cli(["profile", "set-include", "~/notes/global.md", "--disable"]);
    assert.equal(await received("codex"), authored);
    assert.match(cli(["profile", "set-include", "~/notes/global.md", "--disable"], 1).stderr, /is not enabled/);
  });
}

async function runPartsChecks() {
  await withHome("parts", async ({ home, cli, writePart, received, drift }) => {
    await writePart("AGENTS.md", "First.\n@parts/style.md\n");
    await writePart("parts/style.md", "Style.\n");
    await writePart("tools.md", "Tools.\n");
    cli(["sync"]);
    for (const agent of Object.keys(TARGETS)) {
      assert.equal(await received(agent), "First.\nStyle.\n\nTools.\n");
    }
    assert.deepEqual(drift().expected.instructions, ["AGENTS.md", "tools.md"]);

    const listed = cli(["list", "instructions"]).stdout;
    assert.match(listed, /tools\.md/);
    assert.match(listed, /@parts\/style\.md .*AGENTS\.md:2 .*its text/);
    const { instructions } = JSON.parse(cli(["list", "instructions", "--format", "json"]).stdout);
    assert.deepEqual(instructions.parts.map((part) => part.name), ["AGENTS.md", "tools.md"]);
    assert.deepEqual(
      instructions.agents.map((agent) => [agent.id, agent.bytes, agent.limitBytes]),
      [["codex", 22, 32_768], ["claude", 22, null], ["cursor", undefined, undefined], ["copilot", 22, null], ["gemini", 22, null]]
    );

    await writePart("tools.md", `${"x".repeat(40_000)}\n`);
    assert.match(cli(["sync"]).stderr, /for codex are 40016 bytes.*32768 bytes/);
    await write(path.join(home, ".codex", "config.toml"), "project_doc_max_bytes = 65536\n");
    assert.doesNotMatch(cli(["sync"]).stderr, /bytes/, "a limit the user raised should count.");
  });
}

async function runBrokenIncludeChecks() {
  await withHome("broken", async ({ cli, folder, writePart, received }) => {
    await writePart("AGENTS.md", "Good.\n");
    cli(["sync"]);
    await writePart("AGENTS.md", "Better.\n@gone.md\n");
    for (const args of [["sync"], ["sync", "--dry-run"], ["agents", "drift", "--dry-run"]]) {
      const { stderr } = cli(args, 1);
      assert.ok(stderr.includes(`${path.join(folder, "AGENTS.md")}:2: '@gone.md' does not exist`), stderr);
    }
    assert.equal(await received("codex"), "Good.\n", "a sync that stops should leave the agents' files alone.");
    assert.match(cli(["doctor"], 1).stdout, /AGENTS\.md:2/);
    assert.match(cli(["list", "instructions"]).stderr, /AGENTS\.md:2/);
    cli(["list", "skills"]);

    await writePart("AGENTS.md", "Better.\n@a.md\n");
    await writePart("a.md", "@b.md\n");
    await writePart("b.md", "@a.md\n");
    assert.match(cli(["sync"], 1).stderr, /b\.md:1: '@a\.md' closes a circle: AGENTS\.md > a\.md > b\.md > a\.md/);
  });
}

export const scenarios = [runOutsideFileChecks, runPartsChecks, runBrokenIncludeChecks];
