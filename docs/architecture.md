# Architecture

skills-sync keeps one profile of skills, MCP servers, slash commands, hooks and global instructions, and writes it into every agent in that agent's own format.

## Why this shape

Agents change their folders and file formats often; your profile should not have to. So there are three stages, and each one only knows the one before it:

1. The **workspace** is what you wrote. It is the only source of truth, and the only generated things in it are the lock file, the state and backups.
2. The **runtime** is generated from the workspace: one bundle that no agent dictates, and beside it what each agent needs different. It can be deleted and built again.
3. The **agents** get links to the runtime, and small managed parts inside config files that stay theirs.

A new agent format then touches one JSON file, not your profile.

| Under `~/.skills-sync` (or `SKILLS_SYNC_HOME`) | Holds |
| --- | --- |
| `workspace/` | Profiles, packs, upstreams. A profile can extend another |
| `workspace/skills-sync.lock.json` | The exact revision and content hash of every imported skill. It can be committed: it holds nothing about one computer or one run |
| `workspace/state/active-profile.json` | Every link and file the last sync installed, and what it left alone |
| `workspace/backups/` | Files that were edited inside a synced folder, and originals that `profile import-agent` took over |
| `internal/common/` | The bundle |
| `internal/.<agent>/` | What was rewritten for one agent |
| `upstreams_cache/` | Clones of git sources. File contents are fetched when a skill needs them |

## How a sync runs

1. **Resolve.** Read the profile and the profiles it extends, and put its instruction files together. Each import from git becomes a commit: the one in the lock, or, without one, the newest of its ref, which is then written to the lock.
2. **Build** into `internal.next`, beside the live runtime. The bundle comes first, then `agent-projector.js` writes each agent's part of it. A skill that an agent takes as it is has one copy, in the bundle; only a skill that has to change gets a copy for that agent.
3. **Plan.** Read the state and every agent's files, and work out each change without making one. A settings file that cannot be read stops the sync here, and all of them are named together.
4. **Install.** Save files that were edited in the live runtime since the last sync, rename the new folder into place, then make the planned changes: skills are linked one by one into the agent's real folder, command files are copied, and MCP servers and hooks go into the managed part of the agent's config, and the instructions into the agent's own file. Agents that are not installed are skipped. The state and the lock come last, and then the earlier runtime is deleted.
5. **Check** the skills and print what would keep an agent from loading one.

A dry run builds into a temporary folder and prints the plan of step 3. `unlink` is the same plan and installation without a new half: it removes what the state file lists and nothing else.

## Where the code is

Each layer imports only from itself and from the layers below it. ESLint refuses the rest, and a unit test looks for import cycles.

- `src/presentation/`: everything a person or a script sees.
  - `cli/program.js` builds the Commander program, the only list of commands and options. Each file in `cli/commands/` adds one group and loads the code behind a command when it runs. The shell's completion and Explorer, the check for mistyped names and the test of [commands.md](commands.md) read that program.
  - `cli/run-cli.js` prints errors and picks the exit code. `presenters/` turns results into text or JSON. `shell/` is the full-screen shell, which runs each command in a process of its own.
- `src/app/use-cases/`: sync, doctor, detect, `agents drift`, search and `init --from`, from start to result, without printing.
- `src/infra/internal/`: files, git and agent formats. The main ones are `upstreams.js` (sources and pins), `build.js` and `bundle.js` (the runtime), `bindings.js` (sync, apply and unlink), `mcp-config.js` and `hook-config.js` (the managed part of a config file) `inventory.js` (what a profile holds) and `agent-inventory.js` (what the agents hold).
  - `entity-surfaces.js` has the one table of the kinds of things that agents get: skills, MCP servers, commands, hooks and instructions. `agent-drift.js` compares the two inventories with one table entry for each kind. A new kind needs an entry in both, a reader in `agent-inventory.js` and a writer in `agent-projector.js`.
  - `skill-projection.js` decides which agents can share the bundle's copy of a skill and writes the others. `folder-scan.js` finds skills below a folder. `mcp-adoption.js` copies an agent's MCP server into the profile.
  - `sync-plan.js` works out what a sync or an unlink will do; a real run and a dry run share it. `undo-log.js` has the table of changes a sync can make, each with what is noted before it and how it is taken back. `sync-lock.js` lets one command at a time do that. `applied-state.js` reads and writes the state.
  - `validators.js` checks a document against its schema. The build replaces it in `dist/` with the compiled checks (`src/scripts/build-validators.mjs`), because compiling them on each run took longer than most of a sync.
  - `git-runtime.js` runs git. A new process is slow on Windows, so a sync takes a pinned commit from the cache without one when two files in the clone say that it is the right repository with that commit checked out. `doctor` and `agents drift` always ask git.
  - `computer-settings.js` keeps what was chosen for this computer only: the agents that sync leaves out, and the backup file. `backup.js` writes that file after a sync, when the lock is free again, and never fails the sync. `codex-hook-trust.js` works out by Codex's own rule which hooks it skips; if Codex changes the hash, a unit test with a hash from Codex 0.179 still passes, so compare with a new version now and then.
  - `mcp-agent-format.js` knows how each agent writes an MCP server, its headers and its environment references. `codex-toml.js` is the one reader and writer of the servers in Codex's `config.toml`.
  - `pack-files.js` has the one table of what a pack holds. New packs, loading, exports and imports are driven from it, so a part added there works everywhere.
  - `instruction-files.js` puts the pack's `instructions/*.md` together and resolves lines like `@style.md`; `instructions.js` writes the result for each agent.
  - `agent-own-items.js` finds what one agent has and the profile lacks. `agent-import.js` (`profile import-agent`) copies it into the pack, moves the originals to the backups, and undoes all of it if a step or the sync fails.
  - `workspace-restore.js` (`init --from`) fetches a setup beside the workspace, checks and describes it, and puts it in place only once it is accepted.
  - Nothing here asks the user. A command that has to ask, or to show something halfway, passes the function in.
- `src/domain/`: checks that need no files. `src/shared/`: text helpers, the error classes, `map-together.js`, which runs file work side by side, and `foreign-input.js`, the rules for names, paths and text that somebody else may have written.
- `src/assets/integrations/agents/<id>.json` describes an agent: its folders, its formats and what it supports. It is complete, and nothing in the code repeats or completes it.

## Rules that keep it reliable

- **What is yours stays.** A skill or command of yours with the same name as the profile's is kept and reported. An MCP server or setting that the profile does not have is not touched.
- **Nothing is replaced by something incomplete.** The runtime is swapped as a whole. Files that an agent or you may be reading are written with `writeFileAtomic`: the old content or the new, never half.
- **A sync does all of its work or none.** Each change of step 4 is written to `unfinished-sync.jsonl` before it is made, with what was there. When one fails, they are taken back, the last one first. When the process was stopped, the next command does that. Deleting the log is what makes a sync final.
- **One at a time.** The folder `sync.lock` names the process that changes the runtime and the agents' files. The next one waits, and takes over when that process is gone.
- **An agent keeps what it writes meanwhile.** Settings that changed after the plan are planned again. Undoing a sync takes only the profile's entries out of a file that another program has written to since.
- **A damaged state is not an empty one.** What is not in the state counts as the user's, so a state that cannot be read stops every command that needs it.
- **Edits are saved first.** Agents reach the runtime through links, so an edit in an agent's folder lands there, and the next build would drop it.
- **Say what was not done.** What an agent does not support is reported, not left out silently. `agents drift` compares the profile with what is really installed.
- **A finding is not a failure.** Exit code 1 means the command found something, 2 that it could not do its work. Errors are told apart by the classes in `src/shared/errors.js`, never by their text.
- **An import is checked as a whole first.** A manifest, a profile export or a setup from git changes nothing until every name, path and document in it is accepted.
- **Secrets are masked** wherever an MCP server is printed, and named before a file that holds one leaves the computer.

## Known limits

- The lock holds one pin for each source and ref. Skills from the same ref move together.
- Local folders are copied as they are at that moment; they have no pin.
- Command files are copies, because Windows needs elevation to link a file. After a change in the profile they are out of date until the next sync.
- Eight files in `src/infra/internal/` still print and set the exit code themselves. They are listed in `eslint.config.js`.
