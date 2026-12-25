// Runs one command line: checks the command name, lets Commander parse the rest, prints errors and returns the exit code.
import path from "node:path";
import { danger } from "../../infra/internal/terminal-ui.js";
import { closestMatch } from "../../shared/suggestions.js";
import { isPromptCancelledError } from "../prompt-adapter.js";
import { startShell } from "./commands/shell.js";
import { createProgram } from "./program.js";

const KNOWN_ROOT_COMMANDS = new Set([
  "init",
  "sync",
  "build",
  "apply",
  "doctor",
  "unlink",
  "list",
  "search",
  "use",
  "current",
  "ls",
  "new",
  "remove",
  "profile",
  "agents",
  "upstream",
  "detect",
  "shell",
  "workspace",
  "help"
]);

const UNKNOWN_COMMAND_CODE = "skills-sync.unknownCommand";
const COMMANDER_HELP_CODE = "commander.helpDisplayed";
const COMMANDER_HELP_CODE_ALT = "commander.help";
const COMMANDER_VERSION_CODE = "commander.version";

// Where people look for a command first, when its name is not simply misspelled.
const COMMAND_HINTS = {
  "profile list": "ls",
  "profile ls": "ls",
  "profile use": "use <name>",
  "profile new": "new <name>",
  "profile remove": "remove <name>",
  "profile add-instructions": "list instructions",
  "upstream list": "list upstreams",
  "upstream ls": "list upstreams",
  "agents list": "list agents",
  export: "workspace export",
  import: "workspace import",
  drift: "agents drift",
  inventory: "agents inventory",
  status: "agents drift --dry-run",
  refresh: "profile refresh"
};

function createUnknownCommandError(root, child = null, candidates = []) {
  const error = new Error("Unknown command");
  error.code = UNKNOWN_COMMAND_CODE;
  const typed = child === null ? root : `${root} ${child}`;
  const closest = closestMatch(child ?? root, candidates);
  error.hint = COMMAND_HINTS[typed] ?? (closest ? (child === null ? closest : `${root} ${closest}`) : null);
  return error;
}

function writeUnknownCommandError(error) {
  const option = error?.code === "commander.unknownOption" ? error.message.match(/'([^']+)'/)?.[1] : null;
  const subject = option ? `Unknown option '${option}'.` : "Unknown command.";
  process.stderr.write(`${subject}${error?.hint ? ` Did you mean '${error.hint}'?` : ""} See: help\n`);
}

function normalizeRootCommand(rawRoot) {
  if (typeof rawRoot !== "string") {
    return rawRoot;
  }

  const trimmed = rawRoot.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }

  const candidates = [];
  const addCandidate = (value) => {
    const normalized = String(value ?? "").trim();
    if (normalized.length > 0) {
      candidates.push(normalized);
    }
  };

  addCandidate(trimmed);
  if (trimmed.startsWith("/") && trimmed.length > 1) {
    addCandidate(trimmed.slice(1));
  }
  if (/[\\/]/.test(trimmed)) {
    addCandidate(path.win32.basename(trimmed));
    addCandidate(path.posix.basename(trimmed));
  }

  for (const candidate of candidates) {
    if (candidate === "agent") {
      return "agents";
    }
    if (KNOWN_ROOT_COMMANDS.has(candidate)) {
      return candidate;
    }
  }

  return trimmed;
}

function normalizeCliArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return [];
  }
  const [rawRoot, ...rest] = argv;
  return [normalizeRootCommand(rawRoot), ...rest];
}

function preflightUnknownCommandCheck(argv) {
  if (argv.length === 0) {
    return;
  }

  const [root, child] = argv;
  const listChildren = new Set(["skills", "commands", "hooks", "instructions", "mcps", "upstreams", "profiles", "everything", "upstream-content", "agents"]);
  const searchChildren = new Set(["skills"]);
  const profileChildren = new Set([
    "show",
    "inspect",
    "refresh",
    "diff",
    "clone",
    "new-skill",
    "add-skill",
    "remove-skill",
    "add-command",
    "remove-command",
    "add-hook",
    "remove-hook",
    "add-mcp",
    "remove-mcp",
    "set-skill",
    "set-mcp",
    "export",
    "import",
    "add-upstream",
    "remove-upstream"
  ]);
  const agentChildren = new Set(["inventory", "drift"]);
  const upstreamChildren = new Set(["add", "remove"]);
  const workspaceChildren = new Set(["export", "import", "diff", "sync"]);

  if (root.startsWith("-")) {
    return;
  }
  if (!KNOWN_ROOT_COMMANDS.has(root)) {
    throw createUnknownCommandError(root, null, KNOWN_ROOT_COMMANDS);
  }
  if (root === "list" && child && !child.startsWith("-") && !listChildren.has(child)) {
    throw createUnknownCommandError(root, child, listChildren);
  }
  if (root === "search" && child && !child.startsWith("-") && !searchChildren.has(child)) {
    throw createUnknownCommandError(root, child, searchChildren);
  }
  if (root === "profile" && child && !child.startsWith("-") && !profileChildren.has(child)) {
    throw createUnknownCommandError(root, child, profileChildren);
  }
  if (root === "agents" && child && !child.startsWith("-") && !agentChildren.has(child)) {
    throw createUnknownCommandError(root, child, agentChildren);
  }
  if (root === "upstream" && child && !child.startsWith("-") && !upstreamChildren.has(child)) {
    throw createUnknownCommandError(root, child, upstreamChildren);
  }
  if (root === "workspace" && child && !child.startsWith("-") && !workspaceChildren.has(child)) {
    throw createUnknownCommandError(root, child, workspaceChildren);
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const normalizedArgv = normalizeCliArgv(argv);

  try {
    if (normalizedArgv.length === 0) {
      await startShell();
      return 0;
    }

    preflightUnknownCommandCheck(normalizedArgv);
    const program = createProgram();
    await program.parseAsync(["node", "skills-sync", ...normalizedArgv]);
    return 0;
  } catch (error) {
    if (
      error?.code === COMMANDER_HELP_CODE ||
      error?.code === COMMANDER_HELP_CODE_ALT ||
      error?.message === "(outputHelp)" ||
      error?.code === COMMANDER_VERSION_CODE
    ) {
      return 0;
    }
    if (error?.code === UNKNOWN_COMMAND_CODE || error?.code === "commander.unknownOption" || error?.code === "commander.unknownCommand") {
      writeUnknownCommandError(error);
      return 2;
    }
    if (isPromptCancelledError(error)) {
      process.stderr.write("Prompt cancelled.\n");
      return 130;
    }
    process.stderr.write(`${danger("[skills-sync] ERROR:", process.stderr)} ${error.message}\n`);
    return 1;
  }
}
