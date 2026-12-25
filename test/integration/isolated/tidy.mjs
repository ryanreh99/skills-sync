import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathExists, runCliWithInput } from "../helpers.mjs";

// What the commands say about files that are damaged, missing or without effect. Every scenario has its own home
// under os.tmpdir().

async function write(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

const readJson = async (filePath) => JSON.parse(await fs.readFile(filePath, "utf8"));
const skillText = (name) => `---\nname: ${name}\ndescription: Fixture skill ${name}.\n---\n\n# ${name}\n`;

async function withHome(label, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-tidy-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  const workspace = path.join(home, ".skills-sync", "workspace");
  try {
    await write(path.join(home, ".claude", "settings.json"), { model: "x" });
    await write(path.join(home, ".codex", "config.toml"), 'model = "x"\n');
    cli(["init"]);
    cli(["use", "personal"]);
    await write(path.join(workspace, "packs", "personal", "skills", "notes", "SKILL.md"), skillText("notes"));
    const pack = path.join(workspace, "packs", "personal");
    await fn({ home, cli, workspace, pack, internal: path.join(home, ".skills-sync", "internal") });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function runUnusedSettingsChecks() {
  await withHome("unused", async ({ cli, workspace, pack, internal }) => {
    const profilePath = path.join(workspace, "profiles", "personal.json");
    await write(profilePath, { ...(await readJson(profilePath)), agentOverrides: { claude: { model: "x" } } });
    await write(path.join(pack, "tool-overrides", "claude", "own.md"), "Mine.\n");
    cli(["sync"]);

    const { warnings } = JSON.parse(cli(["doctor", "--format", "json"]).stdout);
    const about = warnings.filter((warning) => warning.includes("agentOverrides"));
    assert.equal(about.length, 1, "a setting without effect should be named once.");
    assert.equal(about[0].includes(profilePath), true);
    assert.equal(await pathExists(path.join(internal, ".claude", "tool-overrides")), false, "what no agent reads should not be generated.");
    assert.equal(await pathExists(path.join(pack, "tool-overrides", "claude", "own.md")), true);
  });
}

async function runDamagedFileChecks() {
  await withHome("damaged", async ({ home, cli, workspace, internal }) => {
    cli(["sync"]);
    const driftOf = (tool, expectedStatus) => {
      const { stdout } = cli(["agents", "drift", "--dry-run", "--format", "json"], expectedStatus);
      return JSON.parse(stdout).agents.find((agent) => agent.tool === tool);
    };

    // Links that lead nowhere are missing skills, not files that cannot be read.
    await fs.rename(path.join(internal, "common", "skills", "notes"), path.join(internal, "moved"));
    const claude = driftOf("claude", 1);
    assert.deepEqual(claude.parseErrors, []);
    assert.deepEqual(claude.drift.skills.missing, ["notes"]);
    await fs.rename(path.join(internal, "moved"), path.join(internal, "common", "skills", "notes"));
    assert.deepEqual(driftOf("claude", 0).drift.skills, { missing: [], extra: [], changed: [] });

    // One damaged file does not hide what else the agent holds.
    const settingsPath = path.join(home, ".codex", "config.toml");
    const settings = await fs.readFile(settingsPath, "utf8");
    await write(settingsPath, "= damaged");
    const codex = driftOf("codex", 1);
    assert.deepEqual(codex.parseErrors.map((issue) => issue.kind), ["mcp"]);
    assert.deepEqual(codex.drift.skills.missing, []);
    await write(settingsPath, settings);

    // Without the record of what was installed, everything would look like the user's own.
    const statePath = path.join(workspace, "state", "active-profile.json");
    const state = await fs.readFile(statePath, "utf8");
    await write(statePath, "{ damaged");
    for (const command of [["agents", "inventory"], ["agents", "drift", "--dry-run"], ["detect"]]) {
      assert.equal(cli(command, 2).stderr.includes(statePath), true, `${command.join(" ")} should name the damaged file.`);
    }
    await write(statePath, state);
  });
}

async function runListingChecks() {
  await withHome("listing", async ({ cli }) => {
    const { stdout } = cli(["list", "everything", "--detail", "full"]);
    assert.match(stdout, /notes\s+local/);
  });
}

export const scenarios = [runUnusedSettingsChecks, runDamagedFileChecks, runListingChecks];
