// Reads the list of commands from the Commander program, the only place that has one. The unknown-command check, shell
// completion, the shell's Explorer and the test of docs/commands.md all go through here, so none of them can fall behind.
import { UnknownNameError } from "../../shared/errors.js";
import { closestMatch } from "../../shared/suggestions.js";

// Where people look for a command first, when its name is not simply misspelled.
export const COMMAND_HINTS = {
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
const ACCEPTED_SPELLINGS = { agent: "agents" };

/** The subcommands help shows, without the `help` that Commander adds to every group. */
export function visibleCommands(command) {
  return command.createHelp().visibleCommands(command).filter((item) => command.commands.includes(item));
}

/** The options help shows, without the `--help` that Commander adds to every command. */
export function visibleOptions(command) {
  return command.createHelp().visibleOptions(command).filter((option) => command.options.includes(option));
}

/** Every command that help shows and that does something itself, with its full name. */
export function listCommands(group, parents = []) {
  return visibleCommands(group).flatMap((command) => {
    const names = [...parents, command.name()];
    return command.commands.length > 0 ? listCommands(command, names) : [{ name: names.join(" "), command }];
  });
}

/** The command that the first words name, and how many of them its name takes. Finds hidden commands too. */
export function findCommand(program, words) {
  let command = program;
  let depth = 0;
  for (; depth < words.length; depth += 1) {
    const next = command.commands.find((item) => item.name() === words[depth]);
    if (!next) {
      break;
    }
    command = next;
  }
  return { command, depth };
}

/** The first word as a command name. `/list` works too, also after Git Bash has turned it into `C:/Program Files/Git/list`. */
export function normalizeCommandWords(program, [first = "", ...rest]) {
  const word = first.trim();
  const candidates = [word, word.split(/[\\/]/).at(-1)].map((item) => ACCEPTED_SPELLINGS[item] ?? item);
  return [candidates.find((item) => program.commands.some((command) => command.name() === item)) ?? word, ...rest];
}

/** Throws when a word stands where a command name belongs but is none, and names what was probably meant. */
export function checkCommandName(program, words) {
  const { command, depth } = findCommand(program, words);
  const word = words[depth];
  // Commander answers `list help` itself.
  if (command.commands.length === 0 || !word || word.startsWith("-") || word === "help") {
    return;
  }
  const known = words.slice(0, depth);
  const closest = closestMatch(word, visibleCommands(command).map((item) => item.name()));
  throw new UnknownNameError("Unknown command", {
    code: "unknown-command",
    suggestion: COMMAND_HINTS[[...known, word].join(" ")] ?? (closest ? [...known, closest].join(" ") : null)
  });
}
