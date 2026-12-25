// Commands that create, choose and delete whole profiles.
import { normalizeOptionalText } from "../../../shared/text.js";
import { lazyFunctions } from "../lazy.js";

const { cmdCurrentProfile, cmdListProfiles, cmdNewProfile, cmdRemoveProfile, writeDefaultProfile } = lazyFunctions(
  () => import("../../../infra/internal/config.js")
);
const { resolveRequiredTextOption } = lazyFunctions(() => import("../prompts.js"));

export function addProfilesCommands(program) {
  program
    .command("use [name]")
    .description("Set the default profile; auto-scaffolds an empty local profile if missing.")
    .action(async (name) => {
      const resolvedName = normalizeOptionalText(name) || "personal";
      return writeDefaultProfile(resolvedName);
    });

  program
    .command("current")
    .description("Print the current default profile name.")
    .action(() => cmdCurrentProfile());

  program
    .command("ls")
    .description("List all available profiles, marking the current default with ->.")
    .action(() => cmdListProfiles());

  program
    .command("new [name]")
    .description("Scaffold a new profile and pack.")
    .action(async (name) => cmdNewProfile(normalizeOptionalText(name) || "personal"));

  program
    .command("remove [name]")
    .description("Delete a profile definition (pack is preserved).")
    .action(async (name) =>
      cmdRemoveProfile(await resolveRequiredTextOption({
        value: name,
        label: "Profile name",
        placeholder: "my-profile",
        missingMessage: "Profile name is required. Usage: remove <name>."
      })));
}
