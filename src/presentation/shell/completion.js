// Completes a line typed into the shell: command names first, then options, both read from the Commander program.
import { findCommand, visibleCommands, visibleOptions } from "../cli/command-list.js";
import { createProgram } from "../cli/program.js";
import { uniqueSorted } from "../../shared/text.js";
import { SHELL_ALIASES, SHELL_SHORTCUTS, normalizeRootToken } from "./shell-shared.js";

const program = createProgram();
const childNames = (command) => visibleCommands(command).map((child) => child.name());
// The shell cannot start itself.
const FIRST_WORDS = uniqueSorted([...childNames(program).filter((name) => name !== "shell"), ...SHELL_ALIASES, ...SHELL_SHORTCUTS]);

/** The words that begin with what is typed, or all of them when none does. */
function narrow(words, typed) {
  const matches = words.filter((word) => word.startsWith(typed));
  return matches.length > 0 ? matches : words;
}

/** What can stand at the end of the line. */
export function getCompletionSuggestions(line) {
  const raw = String(line ?? "");
  const words = raw.split(/\s+/).filter(Boolean);
  const typed = /\s$/.test(raw) ? "" : (words.at(-1) ?? "");
  const { command, depth } = findCommand(program, [normalizeRootToken(words[0] ?? ""), ...words.slice(1)]);
  const children = childNames(command);

  if (words.length <= 1 && depth === words.length && typed && children.length > 0) {
    return children.map((child) => `${words[0]} ${child}`);
  }
  if (words.length <= 1 && (typed || words.length === 0)) {
    return narrow(FIRST_WORDS, typed);
  }
  if (depth === 0) {
    return [];
  }
  if (depth === words.length && typed) {
    return narrow(childNames(command.parent), typed);
  }
  return narrow([...children, ...visibleOptions(command).map((option) => option.long)], typed);
}

export function applyCompletionSuggestion(line, suggestion) {
  const raw = String(line ?? "");
  const normalizedSuggestion = String(suggestion ?? "");
  if (!normalizedSuggestion) {
    return raw;
  }

  if (raw.trim().length === 0 || /\s$/.test(raw)) {
    return `${raw}${normalizedSuggestion}`;
  }

  const lastWhitespaceIndex = Math.max(raw.lastIndexOf(" "), raw.lastIndexOf("\t"));
  if (lastWhitespaceIndex < 0) {
    return normalizedSuggestion;
  }
  return `${raw.slice(0, lastWhitespaceIndex + 1)}${normalizedSuggestion}`;
}
