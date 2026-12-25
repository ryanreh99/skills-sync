// The shell's own vocabulary: its aliases, the shortcuts that jump to a place in the Explorer, its help and key hints.
export const SHELL_ALIASES = [":help", ":profile", ":clear", ":exit", "help", "clear", "exit", "quit"];
// Commands that get the shell's profile as --profile. The others that take one mean something else by it, or follow the default.
export const PROFILE_AWARE_COMMANDS = new Set(["sync", "build", "apply", "doctor"]);

// A word that opens a place in the Explorer, and the id of that place.
const SHELL_SHORTCUT_TARGETS = {
  list: "skills-list",
  skills: "skills",
  mcps: "mcps",
  upstreams: "upstreams",
  agents: "agents",
  profiles: "profiles",
  profile: "profiles",
  search: "skills-search"
};
export const SHELL_SHORTCUTS = Object.keys(SHELL_SHORTCUT_TARGETS);

export function normalizeRootToken(token) {
  if (typeof token !== "string") {
    return token;
  }
  const trimmed = token.trim();
  if (trimmed.startsWith("/") && trimmed.length > 1) {
    return trimmed.slice(1);
  }
  return trimmed;
}

export function isShellShortcut(input) {
  return SHELL_SHORTCUTS.includes(normalizeRootToken(input));
}

export function tokenizeCommandLine(input) {
  const tokens = [];
  let current = "";
  let quote = null;

  for (const character of String(input ?? "")) {
    if (quote) {
      if (character === quote) {
        quote = null;
      } else {
        current += character;
      }
      continue;
    }

    if (character === "\"" || character === "'") {
      quote = character;
      continue;
    }

    if (/\s/.test(character)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += character;
  }

  if (quote) {
    throw new Error("Unterminated quote in command.");
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export function handleShellAlias(rawLine, activeProfile) {
  const line = String(rawLine ?? "").trim();
  const lower = line.toLowerCase();

  if (lower === "exit" || lower === "quit" || lower === ":exit") {
    return { type: "exit", nextProfile: activeProfile };
  }
  if (lower === "help" || lower === "?" || lower === ":help") {
    return { type: "help", nextProfile: activeProfile };
  }
  if (lower === "clear" || lower === ":clear") {
    return { type: "clear", nextProfile: activeProfile };
  }
  if (lower === ":profile") {
    return { type: "show-profile", nextProfile: activeProfile };
  }
  if (lower.startsWith(":profile ")) {
    const value = line.slice(":profile ".length).trim();
    if (value === "" || value.toLowerCase() === "none") {
      return { type: "set-profile", nextProfile: null };
    }
    if (value.toLowerCase() === "default") {
      return { type: "set-profile-default", nextProfile: activeProfile };
    }
    return { type: "set-profile", nextProfile: value };
  }
  return { type: "none", nextProfile: activeProfile };
}

export function findShellExplorerShortcutTargetId(shortcut) {
  return SHELL_SHORTCUT_TARGETS[normalizeRootToken(shortcut)] ?? null;
}

export function createShellHelpLines(activeProfile, sectionLabels) {
  const lines = [
    "Interactive shell commands",
    "  Explorer catalog      Browse the interactive skills, MCP, upstream, and agent workflows",
    "  help / :help         Show shell help in the Transcript",
    "  exit / quit / :exit  Exit shell mode",
    "  clear / :clear       Clear the Transcript",
    "  :profile <name>      Set shell profile context",
    "  :profile default     Reset shell profile to current default profile",
    "  :profile none        Disable shell profile context",
    "  skills mcps upstreams agents profiles search  Jump Explorer focus to common groups",
    "",
    "Explorer sections",
    `  ${sectionLabels.join(", ")}`,
    "  Guided explorer actions open an in-shell stepper, while ':' stays available",
    "",
    "Shell UI keys",
    "  Tab                  Switch between Explorer and Transcript",
    "  Enter / Right        Expand Explorer branches or run selected actions",
    "  Left                 Collapse Explorer branch or move to parent",
    "  :                    Open the raw command prompt",
    "  /                    Filter the Explorer or search the Transcript",
    "  Space                Start or clear Transcript selection",
    "  y / Ctrl+Y           Copy the current selection or the full Transcript",
    "  Esc                  Close the prompt, clear selection, or exit",
    "  Ctrl+Q               Force exit shell mode",
    "",
    "Tip: use quoted arguments when paths contain spaces."
  ];
  if (activeProfile) {
    lines.push(`Current shell profile context: ${activeProfile}`);
  }
  return lines;
}

export function getShellPromptText(activeProfile) {
  return activeProfile ? `skills-sync(${activeProfile}) > ` : "skills-sync > ";
}

export function getShellFooterHints(context = {}) {
  const activePane = context.activePane ?? "explorer";
  const promptMode = context.promptMode ?? null;
  const guidedKind = context.guidedKind ?? null;
  const hasSelection = context.hasSelection === true;

  if (promptMode === "command") {
    return [
      { key: "Enter", label: "run" },
      { key: "Tab", label: "complete" },
      { key: "Up/Down", label: "history" },
      { key: "Esc", label: "close" }
    ];
  }

  if (promptMode === "filter") {
    return [
      { key: "Enter", label: "apply" },
      { key: "Esc", label: "close" }
    ];
  }

  if (promptMode === "guided") {
    if (guidedKind === "picker") {
      return [
        { key: "Up/Down", label: "choose" },
        { key: "Space", label: "toggle" },
        { key: "Enter", label: "next" },
        { key: "Esc", label: "back" }
      ];
    }
    if (guidedKind === "select" || guidedKind === "review") {
      return [
        { key: "Up/Down", label: "choose" },
        { key: "Enter", label: guidedKind === "review" ? "confirm" : "next" },
        { key: "Esc", label: "back" }
      ];
    }
    return [
      { key: "Enter", label: "next" },
      { key: "Esc", label: "back" },
      { key: "Ctrl+Q", label: "exit" }
    ];
  }

  if (activePane === "transcript") {
    return [
      { key: "Tab", label: "explorer" },
      { key: "Space", label: hasSelection ? "clear selection" : "select" },
      { key: "y", label: "copy" },
      { key: "/", label: "search" },
      { key: "Esc", label: "back" }
    ];
  }

  return [
    { key: "Enter", label: "expand / run" },
    { key: ":", label: "command" },
    { key: "/", label: "filter" },
    { key: "Tab", label: "transcript" },
    { key: "Esc", label: "exit" }
  ];
}

export function injectProfileIfNeeded(tokens, activeProfile) {
  if (!activeProfile || tokens.includes("--profile")) {
    return tokens;
  }
  const normalizedRoot = normalizeRootToken(tokens[0]);
  if (!PROFILE_AWARE_COMMANDS.has(normalizedRoot)) {
    return tokens;
  }
  return [...tokens, "--profile", activeProfile];
}
