// `agents`: what the installed agents hold, compared with the profile.
import { lazyFunctions } from "../lazy.js";
import { collectOptionValues, parseFormatOption } from "../options.js";

const { cmdAgentDrift, cmdAgentInventory } = lazyFunctions(() => import("../../../infra/internal/agents.js"));
const { resolveProfileForAgentDrift } = lazyFunctions(() => import("../prompts.js"));

export function addAgentsCommands(program) {
  const agentCommand = program.command("agents").description("Inspect detected agent installs and profile drift.");
  agentCommand
    .command("inventory")
    .description("Inspect installed skills and MCP servers per detected agent.")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      return cmdAgentInventory({ format });
    });
  agentCommand
    .command("drift")
    .description("Check or reconcile drift between profile-expected config and detected agent installs.")
    .option("--profile <name>", "profile name (falls back to default profile)")
    .option("--entities <entities>", "optional comma-separated entity filter: skills,mcp,commands,hooks,instructions")
    .option("--dry-run", "report drift only without mutating files")
    .option("--adopt <server>", "copy an agent's own MCP server into the profile (repeatable)", collectOptionValues, [])
    .option("--format <format>", "output format: text|json", "text")
    .action(async (options) => {
      const format = parseFormatOption(options.format);
      const profile = await resolveProfileForAgentDrift(options.profile);
      return cmdAgentDrift({
        profile,
        dryRun: options.dryRun === true,
        adopt: Array.isArray(options.adopt) ? options.adopt : [],
        format,
        entities: options.entities
      });
    });
}
