import fs from "node:fs/promises";
import path from "node:path";
import { runCli, testHomePath } from "../helpers.mjs";

/**
 * Tests for: doctor
 */
export async function run() {
  const explicitDoctor = runCli(["doctor", "--profile", "personal"]);
  if (explicitDoctor.stderr.includes("[trust-policy-violation]")) {
    throw new Error("doctor should not surface removed trust-policy diagnostics.");
  }
  // doctor with no profile falls back to defaultProfile (set by earlier use call)
  const implicitDoctor = runCli(["doctor"]);
  if (implicitDoctor.stderr.includes("[trust-policy-violation]")) {
    throw new Error("doctor should not surface removed trust-policy diagnostics when using the default profile.");
  }

  await runMemoryDoctor();
}

async function runMemoryDoctor() {
  const claudeHome = path.join(testHomePath, "memory-claude");
  const codexHome = path.join(testHomePath, "memory-codex");
  await fs.mkdir(path.join(codexHome, "memories"), { recursive: true });
  const previous = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };
  process.env.CLAUDE_CONFIG_DIR = claudeHome;
  process.env.CODEX_HOME = codexHome;
  try {
    const result = runCli(["doctor", "--memory", "--format", "json"]);
    const parsed = JSON.parse(result.stdout);
    if (parsed.codexStore?.active !== "memories" || !Array.isArray(parsed.findings)) {
      throw new Error(`doctor --memory json output is malformed:\n${result.stdout}`);
    }
    const text = runCli(["doctor", "--memory"]);
    if (!text.stdout.includes("Memory Parity")) {
      throw new Error(`doctor --memory text output is missing its heading:\n${text.stdout}`);
    }
    runCli(["doctor", "--memory", "--format", "yaml"], 1);
  } finally {
    for (const [key, value] of [["CLAUDE_CONFIG_DIR", previous.claude], ["CODEX_HOME", previous.codex]]) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await fs.rm(claudeHome, { recursive: true, force: true });
    await fs.rm(codexHome, { recursive: true, force: true });
  }
}
