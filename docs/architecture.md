# Architecture

skills-sync keeps one profile of skills, MCP servers, slash commands, hooks and global instructions, and writes it into every agent in that agent's own format.

## Why this shape

Agents change their folders and file formats often; your profile should not have to. So there are three stages, and each one only knows the one before it:

1. The **workspace** is what you wrote. It is the only source of truth, and the only generated things in it are the lock file, the state and backups.
2. The **runtime** is generated from the workspace: one bundle that no agent dictates, and beside it what each agent needs different. It can be deleted and built again.
3. The **agents** get links to the runtime, and small managed parts inside config files that stay theirs.

A new agent format then touches one JSON file and one adapter, not your profile.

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
2. **Build** into `internal.next`, beside the live runtime. The bundle comes first, then each agent's adapter. A skill that an agent takes as it is has one copy, in the bundle; only a skill that has to change gets a copy for that agent.
3. **Swap.** Save files that were edited in the live runtime since the last sync, rename the new folder into place, write the lock.
4. **Apply.** Remember every installed link and managed file, remove them, and install the new ones: skills are linked one by one into the agent's real folder, command files are copied, and MCP servers and hooks go into the managed part of the agent's config, and the instructions into the agent's own file. Agents that are not installed are skipped.
5. **Check** the skills and print what would keep an agent from loading one.

A dry run builds into a temporary folder, skips step 3, and prints what step 4 would do. `unlink` is step 4 without the new half: it removes what the state file lists and nothing else.

## Where the code is

Each layer imports only from itself and from the layers below it. ESLint refuses the rest, and a unit test looks for import cycles.

- `src/presentation/`: everything a person or a script sees.
  - `cli/program.js` builds the Commander program, the only list of commands and options. Each file in `cli/commands/` adds one group and loads the code behind a command when it runs. The shell's completion and Explorer, the check for mistyped names and the test of [commands.md](commands.md) read that program.
  - `cli/run-cli.js` prints errors and picks the exit code. `presenters/` turns results into text or JSON. `shell/` is the full-screen shell, which runs each command in a process of its own.
- `src/app/use-cases/`: sync, doctor, detect, search and `init --from`, from start to result, without printing.
- `src/infra/internal/`: files, git and agent formats. The main ones are `upstreams.js` (sources and pins), `build.js` and `bundle.js` (the runtime), `bindings.js` (apply, unlink, put back), `mcp-config.js` and `hook-config.js` (the managed part of a config file) and `inventory.js` (what a profile and the agents hold).
  - `mcp-agent-format.js` knows how each agent writes an MCP server, its headers and its environment references. `codex-toml.js` is the one reader and writer of the servers in Codex's `config.toml`.
  - `pack-files.js` has the one table of what a pack holds. New packs, loading, exports and imports are driven from it, so a part added there works everywhere.
  - `instruction-files.js` puts the pack's `instructions/*.md` together and resolves lines like `@style.md`; `instructions.js` writes the result for each agent.
  - `agent-own-items.js` finds what one agent has and the profile lacks. `agent-import.js` (`profile import-agent`) copies it into the pack, moves the originals to the backups, and undoes all of it if a step or the sync fails.
  - `workspace-restore.js` (`init --from`) fetches a setup beside the workspace, checks and describes it, and puts it in place only once it is accepted.
  - Nothing here asks the user. A command that has to ask, or to show something halfway, passes the function in.
- `src/domain/`: checks that need no files. `src/shared/`: text helpers, the error classes, and `foreign-input.js`, the rules for names, paths and text that somebody else may have written.
- `src/assets/integrations/agents/<id>.json` describes an agent: its folders, its formats and what it supports. `src/infra/internal/adapters/<id>.js` holds only what cannot be said in that JSON.

## Rules that keep it reliable

- **What is yours stays.** A skill or command of yours with the same name as the profile's is kept and reported. An MCP server or setting that the profile does not have is not touched.
- **Nothing is replaced by something incomplete.** The runtime is swapped as a whole. Files that an agent or you may be reading are written with `writeFileAtomic`: the old content or the new, never half.
- **A failed sync puts things back.** Before step 4 removes a link or changes a file, it remembers it.
- **Edits are saved first.** Agents reach the runtime through links, so an edit in an agent's folder lands there, and the next build would drop it.
- **Say what was not done.** What an agent does not support is reported, not left out silently. `agents drift` compares the profile with what is really installed.
- **A finding is not a failure.** Exit code 1 means the command found something, 2 that it could not do its work. Errors are told apart by the classes in `src/shared/errors.js`, never by their text.
- **An import is checked as a whole first.** A manifest, a profile export or a setup from git changes nothing until every name, path and document in it is accepted.
- **Secrets are masked** wherever an MCP server is printed, and named before a file that holds one leaves the computer.

## Known limits

- If step 4 fails, links and config files are put back, but they lead to the new runtime, so skills already have their new content.
- Two syncs at the same time are not kept apart.
- The lock holds one pin for each source and ref. Skills from the same ref move together.
- Local folders are copied as they are at that moment; they have no pin.
- Command files are copies, because Windows needs elevation to link a file. After a change in the profile they are out of date until the next sync.
- Nine files in `src/infra/internal/` still print and set the exit code themselves. They are listed in `eslint.config.js`.
