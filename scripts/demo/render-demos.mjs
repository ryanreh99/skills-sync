#!/usr/bin/env node
// Records the README demos from real CLI runs and renders them as animated SVGs.
//
//   npm run build && node scripts/demo/render-demos.mjs [name...] [--print]
//
// Every scenario runs the built CLI (dist/index.js) against a throwaway HOME,
// so nothing touches the real agent configuration on this machine. Paths under
// that HOME are shown as "~/..." in the recording. --print dumps the captured
// output instead of writing SVG files.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildTimeline, renderSvg } from "./svg-terminal.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const entryPoint = path.join(repoRoot, "dist", "index.js");
const outputDir = path.join(repoRoot, "docs", "demo");
const AGENT_DIRS = [".codex", ".claude", ".cursor", ".copilot", ".gemini"];

function createSandbox(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `skills-sync-demo-${name}-`));
  const home = path.join(root, "home");
  // Stand in for installed agents: sync skips an agent whose home holds no files it wrote.
  for (const dir of AGENT_DIRS) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
    fs.writeFileSync(path.join(home, dir, "installation.json"), "{ \"demo\": true }\n");
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(SKILLS_SYNC_|HOME$|USERPROFILE$|NO_COLOR$)/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    SKILLS_SYNC_HOME: path.join(home, ".skills-sync"),
    SKILLS_SYNC_DISABLE_PROMPTS: "1",
    FORCE_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0"
  });
  return { root, home, env, pack: path.join(home, ".skills-sync", "workspace", "packs", "personal") };
}

function redact(text, home) {
  const variants = [home, home.split(path.sep).join("/")];
  let result = text;
  for (const variant of variants) {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`${escaped}([^\\s'"]*)`, "g"), (_match, rest) => `~${rest.replace(/\\/g, "/")}`);
  }
  return result;
}

function runCli(sandbox, args, expectedStatus = 0) {
  const capturePath = path.join(sandbox.root, "capture.txt");
  const fd = fs.openSync(capturePath, "w");
  const result = spawnSync(process.execPath, [entryPoint, ...args], {
    cwd: sandbox.home,
    env: sandbox.env,
    stdio: ["ignore", fd, fd]
  });
  fs.closeSync(fd);
  const output = fs.readFileSync(capturePath, "utf8");
  if (result.status !== expectedStatus) {
    throw new Error(`skills-sync ${args.join(" ")} exited ${result.status} (expected ${expectedStatus}):\n${output}`);
  }
  return redact(output, sandbox.home);
}

function quoteArg(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

// Step helpers used by the scenarios below.
const cli = (...args) => ({ kind: "cli", args });
// A step that is expected to fail, such as drift reported on purpose.
const cliExpecting = (expectedStatus, ...args) => ({ kind: "cli", args, expectedStatus });
const shell = (text, action) => ({ kind: "shell", text, action });
const comment = (text) => ({ kind: "comment", text });

/** A Claude Code home with two skills and an MCP server that somebody added by hand. */
function writeClaudeSetup({ home }) {
  const skills = {
    "code-review": "Reviews a diff for bugs. Use before committing.",
    "release-notes": "Writes release notes from merged pull requests. Use when a version is tagged."
  };
  for (const [name, description] of Object.entries(skills)) {
    const dir = path.join(home, ".claude", "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
  }
  const mcpServers = { github: { type: "http", url: "https://api.githubcopilot.com/mcp/" } };
  fs.writeFileSync(path.join(home, ".claude.json"), `${JSON.stringify({ mcpServers }, null, 2)}\n`);
}

const SCENARIOS = {
  "sync-everywhere": {
    title: "skills-sync: from one agent to all of them",
    cols: 92,
    rows: 22,
    setup: [writeClaudeSetup],
    steps: [
      comment("# Claude Code is set up by hand. The other agents have nothing yet"),
      cli("init"),
      cli("profile", "import-agent", "claude", "--all"),
      comment("# Every agent now has the same setup, in its own format"),
      cli("agents", "drift", "--dry-run")
    ]
  },
  "drift-repair": {
    title: "skills-sync: catch and repair drift",
    cols: 92,
    rows: 22,
    setup: [
      cli("init"),
      cli("profile", "new-skill", "code-review"),
      (sandbox) => {
        fs.writeFileSync(path.join(sandbox.pack, "instructions", "AGENTS.md"), "Run the tests before calling work done.\n");
      },
      cli("sync")
    ],
    steps: [
      comment("# Someone hand-edits a file that skills-sync manages"),
      shell('echo "- skip tests on Fridays" >> ~/.claude/CLAUDE.md', (sandbox) => {
        fs.appendFileSync(path.join(sandbox.home, ".claude", "CLAUDE.md"), "- skip tests on Fridays\n");
      }),
      cliExpecting(1, "agents", "drift", "--dry-run", "--entities", "instructions"),
      comment("# sync backs up the edit and restores the managed copy"),
      cli("sync"),
      cli("agents", "drift", "--dry-run", "--entities", "instructions")
    ]
  },
  "import-skills": {
    title: "skills-sync: import skills from any repo",
    cols: 92,
    rows: 22,
    setup: [cli("init")],
    steps: [
      comment("# anthropics/skills, openai/skills and github/awesome-copilot are built in"),
      cli("list", "upstreams"),
      cli("list", "upstream-content", "--upstream", "anthropic"),
      cli("profile", "add-skill", "--upstream", "anthropic", "--path", "skills/webapp-testing"),
      cli("list", "skills")
    ]
  }
};

function recordScenario(name, scenario, { print }) {
  const sandbox = createSandbox(name);
  try {
    for (const step of scenario.setup ?? []) {
      if (typeof step === "function") {
        step(sandbox);
      } else {
        runCli(sandbox, step.args);
      }
    }

    const timelineSteps = [];
    for (const step of scenario.steps) {
      if (step.kind === "comment") {
        timelineSteps.push({ type: "comment", text: step.text });
      } else if (step.kind === "shell") {
        step.action(sandbox);
        timelineSteps.push({ type: "prompt", text: step.text, output: "", holdMs: 500 });
      } else {
        const output = runCli(sandbox, step.args, step.expectedStatus ?? 0);
        timelineSteps.push({ type: "prompt", text: ["skills-sync", ...step.args.map(quoteArg)].join(" "), output });
      }
    }

    if (print) {
      console.log(`\n===== ${name} =====`);
      for (const step of timelineSteps) {
        console.log(step.type === "comment" ? step.text : `$ ${step.text}\n${step.output ?? ""}`);
      }
      return;
    }

    const timeline = buildTimeline(timelineSteps, { cols: scenario.cols });
    const svg = renderSvg(timeline, scenario);
    const target = path.join(outputDir, `${name}.svg`);
    fs.writeFileSync(target, svg);
    console.log(`${path.relative(repoRoot, target)}  ${(svg.length / 1024).toFixed(1)} KB  ${(timeline.total / 1000).toFixed(1)}s`);
  } finally {
    spawnSync(process.execPath, [entryPoint, "unlink"], { cwd: sandbox.home, env: sandbox.env, stdio: "ignore" });
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const print = args.includes("--print");
const names = args.filter((arg) => !arg.startsWith("--"));
if (!fs.existsSync(entryPoint)) {
  throw new Error("dist/index.js is missing. Run `npm run build` first.");
}
for (const name of names.length > 0 ? names : Object.keys(SCENARIOS)) {
  if (!SCENARIOS[name]) {
    throw new Error(`Unknown scenario '${name}'. Known: ${Object.keys(SCENARIOS).join(", ")}`);
  }
  recordScenario(name, SCENARIOS[name], { print });
}
