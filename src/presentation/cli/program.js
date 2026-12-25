// Builds the Commander program, the one place that lists every command and option. Each group of commands is a file in commands/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { styleHelpOutput } from "../../infra/internal/terminal-ui.js";
import { UnknownNameError } from "../../shared/errors.js";
import { closestMatch } from "../../shared/suggestions.js";
import { visibleOptions } from "./command-list.js";
import { addAgentsCommands } from "./commands/agents.js";
import { addHealthCommands } from "./commands/health.js";
import { addListCommands } from "./commands/list.js";
import { addProfileCommands } from "./commands/profile.js";
import { addProfilesCommands } from "./commands/profiles.js";
import { addSearchCommands } from "./commands/search.js";
import { addSetupCommands } from "./commands/setup.js";
import { addShellCommand } from "./commands/shell.js";
import { addUpstreamCommands } from "./commands/upstream.js";
import { addWorkspaceCommands } from "./commands/workspace.js";

function readPackageVersion() {
  const __filename = fileURLToPath(import.meta.url);
  const packageRoot = path.resolve(path.dirname(__filename), "..", "..", "..");
  const packageJsonPath = path.join(packageRoot, "package.json");
  try {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
    if (typeof packageJson.version === "string" && packageJson.version.trim().length > 0) {
      return packageJson.version.trim();
    }
  } catch {
    // Fallback version keeps --version functional even in atypical environments.
  }
  return "0.0.0";
}

/** Commander's command, except that an unknown option is reported by its name instead of in a finished sentence. */
class CliCommand extends Command {
  createCommand(name) {
    return new CliCommand(name);
  }

  unknownOption(name) {
    const suggestion = closestMatch(name, visibleOptions(this).map((option) => option.long));
    throw new UnknownNameError(`Unknown option '${name}'`, { code: "unknown-option", suggestion });
  }
}

export function createProgram() {
  const program = new CliCommand();
  program
    .name("skills-sync")
    .description("Profile-scoped skills + MCP sync for multiple AI agents.")
    .version(readPackageVersion())
    .exitOverride()
    .configureOutput({
      writeOut: (str) => process.stdout.write(styleHelpOutput(str, process.stdout)),
      writeErr: (str) => process.stderr.write(styleHelpOutput(str, process.stderr)),
      outputError: () => {}
    });
  program.addHelpText(
    "after",
    [
      "",
      "Typical workflow:",
      "  1. Edit or add skills, commands, hooks, or MCPs",
      "  2. Run:",
      "",
      "     skills-sync sync",
      "",
      "Preview changes without modifying agents:",
      "",
      "  skills-sync sync --dry-run",
      "",
      "Profile mutations sync automatically unless you pass --no-sync."
    ].join("\n")
  );

  addSetupCommands(program);
  addHealthCommands(program);
  addListCommands(program);
  addProfilesCommands(program);
  addProfileCommands(program);
  addAgentsCommands(program);
  addUpstreamCommands(program);
  addSearchCommands(program);
  addWorkspaceCommands(program);
  addShellCommand(program);

  program.command("help").description("Show help.").action(() => program.outputHelp());
  return program;
}
