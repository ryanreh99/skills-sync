// `upstream`: the registered sources skills are imported from.
import { lazyFunctions } from "../lazy.js";

const { runUpstreamAddAction, runUpstreamRemoveAction } = lazyFunctions(() => import("../shared-actions.js"));

export function addUpstreamCommands(program) {
  const upstreamCommand = program.command("upstream").description("Manage configured upstream repositories.");
  upstreamCommand
    .command("add [id]")
    .description("Add an upstream source (id auto-inferred from --source/--repo when omitted).")
    .option("--source <locator>", "source locator (GitHub shorthand/url, git url, or local path)")
    .option("--repo <url>", "git repository URL")
    .option("--provider <provider>", "provider: auto|git|local-path", "auto")
    .option("--root <path>", "optional source root/subdirectory")
    .option("--default-ref <ref>", "default ref/branch/tag (auto-detected when omitted)")
    .option("--type <type>", "upstream type (currently only git)", "git")
    .action(runUpstreamAddAction);
  upstreamCommand
    .command("remove [id]")
    .description("Remove an upstream repository.")
    .action(runUpstreamRemoveAction);
}
