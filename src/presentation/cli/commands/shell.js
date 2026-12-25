// `shell`: the full-screen shell, which also opens when no command is given.

// The interactive shell needs a terminal UI library that no other command uses.
export async function startShell(options) {
  const { cmdShell } = await import("../../shell/index.js");
  return cmdShell(options);
}

export function addShellCommand(program) {
  program
    .command("shell")
    .description("Launch interactive shell mode. Requires a capable TTY terminal (minimum 80x18).")
    .option("--profile <name>", "optional shell profile context for sync/doctor commands")
    .action((options) =>
      startShell({
        profile: options.profile
      }));
}
