// Commands that check the installation and change nothing.
import { lazyFunctions } from "../lazy.js";
import { parseFormatOption } from "../options.js";

const { readDefaultProfile } = lazyFunctions(() => import("../../../infra/internal/config.js"));
const { cmdDetect } = lazyFunctions(() => import("../detect-command.js"));
const { cmdDoctor, cmdDoctorMemory, cmdDoctorSkills } = lazyFunctions(() => import("../doctor-command.js"));

export function addHealthCommands(program) {
  program
    .command("doctor")
    .description("Validate manifests, state, upstream pins, and materialized runtime artifacts.")
    .option(
      "--profile <name>",
      "profile name for source/upstream validation (falls back to default profile)"
    )
    .option("--memory", "read-only check that Claude and Codex memories are reflected in shared instruction files")
    .option("--skills", "check the synced skills: descriptions, size, and settings an agent ignores")
    .option("--format <format>", "output format for --memory and --skills: text|json", "text")
    .action(async (options) => {
      if (options.memory === true && options.skills === true) {
        throw new Error("Use either --memory or --skills, not both.");
      }
      if (options.memory === true) {
        return cmdDoctorMemory({ format: parseFormatOption(options.format) });
      }
      if (options.skills === true) {
        return cmdDoctorSkills({ format: parseFormatOption(options.format) });
      }
      return cmdDoctor(options.profile ?? await readDefaultProfile());
    });

  program
    .command("detect")
    .description("Detect agent support and installation status.")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = (options.format || "text").toLowerCase();
      if (format !== "text" && format !== "json") {
        throw new Error("Invalid --format value. Use text or json.");
      }
      return cmdDetect({ format });
    });
}
