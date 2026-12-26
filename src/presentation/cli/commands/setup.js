// Commands that create the workspace and carry a profile to the agents and back.
import { lazyFunctions } from "../lazy.js";

const { runRestoreWorkspaceUseCase } = lazyFunctions(() => import("../../../app/use-cases/setup/restore-workspace-use-case.js"));
const { unlinkBindings } = lazyFunctions(() => import("../../../infra/internal/bindings.js"));
const { cmdInit } = lazyFunctions(() => import("../../../infra/internal/init.js"));
const { presentSetup } = lazyFunctions(() => import("../../presenters/setup-presenter.js"));
const { confirmSetupInstall } = lazyFunctions(() => import("../prompts.js"));
const { cmdApplyWithOptionalBuild, cmdBuild, cmdSync } = lazyFunctions(() => import("../shared-actions.js"));

export function addSetupCommands(program) {
  program
    .command("init")
    .description(
      "Initialize local workspace state (non-destructive). Use --seed to replace with seed content, or --from to restore a setup from git."
    )
    .option("--seed", "replace local workspace with bundled seed content")
    .option("--dry-run", "show planned init changes without mutating filesystem")
    .option("--profile <name>", "profile name to scaffold and set as default (default: personal)")
    .option("--from <repository>", "restore and sync the workspace that a git repository (url or owner/repo) or a folder holds")
    .option("--yes", "with --from, accept the hooks and MCP servers of the setup without asking")
    .action((options) => {
      const common = { seed: options.seed === true, dryRun: options.dryRun === true, profile: options.profile };
      return options.from
        ? runRestoreWorkspaceUseCase({
            ...common,
            from: options.from,
            yes: options.yes === true,
            showSetup: presentSetup,
            confirmInstall: confirmSetupInstall
          })
        : cmdInit(common);
    });

  program
    .command("sync")
    .description("Recommended: prepare runtime artifacts and sync them to agent targets.")
    .option("--profile <name>", "profile name (falls back to default profile)")
    .option("--entities <entities>", "optional comma-separated entity filter: skills,mcp,commands,hooks,instructions")
    .option("--dry-run", "preview sync changes without modifying agents, runtime artifacts or the lock file")
    .option("--agents <ids>", "comma-separated agents to sync even if not detected as installed (default: installed agents)")
    .action((options) =>
      cmdSync(options.profile, {
        dryRun: options.dryRun === true,
        entities: options.entities,
        agents: options.agents ?? null
      }));

  program
    .command("build", { hidden: true })
    .description("Advanced: build deterministic runtime artifacts from a profile.")
    .option("--profile <name>", "profile name (falls back to default profile)")
    .option("--lock <mode>", "lock mode: read|write|refresh", "write")
    .action((options) => cmdBuild(options.profile, options.lock));

  program
    .command("apply", { hidden: true })
    .description("Advanced: bind prebuilt runtime artifacts to tool target paths.")
    .option("--profile <name>", "profile name (optional; defaults to runtime bundle profile)")
    .option("--build", "run build before applying")
    .option("--entities <entities>", "optional comma-separated entity filter: skills,mcp,commands,hooks,instructions")
    .option("--dry-run", "show planned changes without mutating filesystem")
    .action((options) =>
      cmdApplyWithOptionalBuild(options.profile, options.build === true, {
        dryRun: options.dryRun === true,
        entities: options.entities
      }));

  program
    .command("unlink")
    .description("Remove managed runtime bindings using the state file.")
    .option("--entities <entities>", "optional comma-separated entity filter: skills,mcp,commands,hooks,instructions")
    .option("--agents <ids>", "comma-separated agents to remove, and to leave out of later syncs on this computer")
    .option("--dry-run", "show what unlink would remove without mutating filesystem")
    .action((options) =>
      unlinkBindings({ dryRun: options.dryRun === true, entities: options.entities, agents: options.agents ?? null }));
}
