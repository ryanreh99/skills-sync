// Runs one command line: Commander parses it and starts the command, and what went wrong is printed here and turned
// into the exit code. A command that only found something to report sets process.exitCode and ends normally.
import { CommanderError } from "commander";
import { danger } from "../../infra/internal/terminal-ui.js";
import { CancelledError, EXIT_CANCELLED, EXIT_FAILURE, UnknownNameError, getErrorCode } from "../../shared/errors.js";
import { checkCommandName, normalizeCommandWords } from "./command-list.js";
import { startShell } from "./commands/shell.js";
import { createProgram } from "./program.js";

// Commander ends --help and --version by throwing an error with one of these codes.
const COMPLETED_CODES = new Set(["commander.help", "commander.helpDisplayed", "commander.version"]);

function asksForJson(words) {
  return words.some((word, index) => /^--format=json$/i.test(word) || (word === "--format" && /^json$/i.test(words[index + 1] ?? "")));
}

function printError(error, words) {
  const isCommanderError = error instanceof CommanderError;
  const code = isCommanderError ? "usage" : getErrorCode(error);
  const message = isCommanderError ? error.message.replace(/^error: /, "") : error.message;
  if (asksForJson(words)) {
    process.stdout.write(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
  }
  const speaksForItself = error instanceof UnknownNameError || error instanceof CancelledError;
  process.stderr.write(speaksForItself ? `${message}\n` : `${danger("[skills-sync] ERROR:", process.stderr)} ${message}\n`);
}

export async function runCli(argv = process.argv.slice(2)) {
  try {
    if (argv.length === 0) {
      await startShell();
      return 0;
    }
    const program = createProgram();
    const words = normalizeCommandWords(program, argv);
    checkCommandName(program, words);
    await program.parseAsync(words, { from: "user" });
    return 0;
  } catch (error) {
    if (COMPLETED_CODES.has(error.code)) {
      return 0;
    }
    printError(error, argv);
    return error instanceof CancelledError ? EXIT_CANCELLED : EXIT_FAILURE;
  }
}
