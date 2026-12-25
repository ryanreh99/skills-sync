import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCliWithInput } from "../helpers.mjs";

// What a script sees: exit codes that tell a finding from a failure, and JSON on stdout for both.
// Every scenario has its own home under os.tmpdir().

async function withHome(label, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-cli-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  try {
    cli(["init"]);
    cli(["use", "personal"]);
    await fn({ home, cli, pack: path.join(home, ".skills-sync", "workspace", "packs", "personal") });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function runFailureChecks() {
  await withHome("failures", async ({ home, cli }) => {
    const missing = path.join(home, "missing.json");
    for (const [args, code, message] of [
      [["lst", "skills"], "unknown-command", /Did you mean 'list'/],
      [["list", "skils"], "unknown-command", /Did you mean 'list skills'/],
      [["list", "skills", "--detial", "full"], "unknown-option", /'--detial'.*Did you mean '--detail'/],
      [["list", "skills", "--detail", "all"], "usage", /Use concise or full/],
      [["profile", "diff", "personal"], "usage", /^missing required argument 'right'$/],
      [["profile", "diff", "personal", "nowhere"], "failed", /'nowhere' not found/],
      [["workspace", "diff", "--input", missing], "failed", /missing\.json/]
    ]) {
      const { stdout, stderr } = cli([...args, "--format", "json"], 2);
      const { error } = JSON.parse(stdout);
      assert.equal(error.code, code, `${args.join(" ")}: ${stdout}`);
      assert.match(error.message, message);
      assert.equal(stderr.includes(error.message), true, "the terminal should show the same message.");
    }
    const plain = cli(["profile", "diff", "personal", "nowhere"], 2);
    assert.equal(plain.stdout, "", "without --format json a failure should leave stdout empty.");
    assert.match(plain.stderr, /ERROR: .*'nowhere' not found/);
    assert.match(cli(["list", "help"]).stdout, /list \[options\]/);
  });
}

async function runDoctorJsonChecks() {
  await withHome("doctor", async ({ home, cli, pack }) => {
    const skillFile = path.join(pack, "skills", "demo", "SKILL.md");
    await fs.mkdir(path.dirname(skillFile), { recursive: true });
    await fs.writeFile(skillFile, "---\nname: demo\ndescription: Fixture.\n---\n\n# Demo\n");
    await fs.mkdir(path.join(home, ".claude"));
    await fs.writeFile(path.join(home, ".claude", "settings.json"), "{\"model\": \"x\"}\n");
    cli(["sync"]);

    const healthy = JSON.parse(cli(["doctor", "--format", "json"]).stdout);
    const { warnings } = healthy;
    assert.deepEqual(healthy, { summary: { errors: 0, warnings: warnings.length }, errors: [], warnings, remediation: [] });

    await fs.unlink(path.join(home, ".claude", "skills", "demo"));
    const broken = JSON.parse(cli(["doctor", "--format", "json"], 1).stdout);
    assert.equal(broken.summary.errors, broken.errors.length);
    assert.equal(broken.errors.some((message) => message.includes("demo")), true, JSON.stringify(broken));
    assert.equal(broken.remediation.length > 0, true, "a report with errors should say what to do.");
    assert.match(cli(["doctor"], 1).stdout, /Doctor Issues/);

    // Drift is a finding, a profile that does not exist is a failure.
    cli(["agents", "drift", "--dry-run"], 1);
    cli(["agents", "drift", "--dry-run", "--profile", "nowhere"], 2);
    cli(["sync"]);
    cli(["doctor"]);
  });
}

export const scenarios = [runFailureChecks, runDoctorJsonChecks];
