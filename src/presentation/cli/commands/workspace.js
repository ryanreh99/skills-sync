// `workspace`: carries the whole workspace to another machine in one manifest file.
import { lazyFunctions } from "../lazy.js";
import { parseFormatOption } from "../options.js";

const { cmdWorkspaceDiff, cmdWorkspaceExport, cmdWorkspaceImport, cmdWorkspaceSync } = lazyFunctions(
  () => import("../../../infra/internal/workspace-manifest.js")
);

const { cmdWorkspaceBackup } = lazyFunctions(() => import("../../../infra/internal/backup.js"));

export function addWorkspaceCommands(program) {
  const workspaceCommand = program.command("workspace").description("Manage full workspace manifests.");
  workspaceCommand
    .command("export")
    .description(
      "Export workspace config (default profile, upstreams, profiles and packs) to a deterministic manifest. " +
        "Machine-local lock state is left out unless --include-lock is passed."
    )
    .option("--output <path>", "output path (defaults to workspace/skills-sync.manifest.json)")
    .option(
      "--include-lock",
      "also export lock pins (upstream, ref, resolvedRevision, source identity) so imports restore exact revisions; runtime fields are never exported"
    )
    .action((options) =>
      cmdWorkspaceExport({
        output: options.output,
        includeLock: options.includeLock === true
      }));
  workspaceCommand
    .command("backup")
    .description("Keep one file up to date with the whole workspace, after every sync. Without options, show what is kept.")
    .option("--output <file>", "the file to keep up to date")
    .option("--push", "the file is in a git repository: commit it and push the branch whenever it changes")
    .option("--off", "stop updating the file")
    .action((options) =>
      cmdWorkspaceBackup({
        output: options.output ?? null,
        push: options.push === true,
        off: options.off === true
      }));
  workspaceCommand
    .command("import")
    .description(
      "Import workspace state from a manifest file. A manifest without a lock keeps the local lock; run sync afterwards to rebuild it."
    )
    .option("--input <path>", "manifest path (defaults to workspace/skills-sync.manifest.json)")
    .option("--replace", "replace existing local profiles when conflicts are found")
    .action((options) =>
      cmdWorkspaceImport({
        input: options.input,
        replace: options.replace === true
      }));
  workspaceCommand
    .command("diff")
    .description(
      "Compare a manifest file to the live workspace. Reports config and lock changes separately; " +
        "exits 1 when config differs and 0 when only lock pins differ."
    )
    .option("--input <path>", "manifest path (defaults to workspace/skills-sync.manifest.json)")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) =>
      cmdWorkspaceDiff({
        input: options.input,
        format: parseFormatOption(options.format)
      }));
  workspaceCommand
    .command("sync")
    .description("Reconcile the live workspace to a manifest file.")
    .option("--input <path>", "manifest path (defaults to workspace/skills-sync.manifest.json)")
    .option("--dry-run", "show drift without importing the manifest")
    .action((options) =>
      cmdWorkspaceSync({
        input: options.input,
        dryRun: options.dryRun === true
      }));
}
