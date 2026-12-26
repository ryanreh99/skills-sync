# Commands

Every command and option. For how to do a task, see the [User guide](user-guide.md).

[Set up and sync](#set-up-and-sync) · [Look](#look) · [Skills](#skills) · [Commands and hooks](#commands-and-hooks) · [MCP servers](#mcp-servers) · [Instructions](#instructions) · [Profiles](#profiles) · [Upstreams](#upstreams) · [Agents](#agents) · [Workspace files](#workspace-files) · [Exit codes](#exit-codes) · [How sync behaves](#how-sync-behaves) · [Interactive screen](#interactive-screen)

- `[name]` can be left out. In a terminal the command then uses the default profile or asks; in a script it stops if there is no default to use
- Every command with `--no-sync` syncs by itself, and so does `profile import-agent`. It installs the profile you changed, even if that is not the default one
- `--help` after a command explains its options

## Set up and sync

- `init [--seed] [--dry-run] [--profile <name>]`: make a workspace. `--seed` replaces it with an example setup and moves the old one to `~/.skills-sync/workspace.backup`
- `init --from <repository> [--yes] [--dry-run] [--profile <name>]`: restore a workspace from git and sync it. See [Restore from git](#restore-from-git)
- `sync [--profile <name>] [--entities <comma-list>] [--agents <comma-list>] [--dry-run]`: write the profile into the agents. See [How sync behaves](#how-sync-behaves)
- `unlink [--entities <comma-list>] [--dry-run]`: take out what `sync` installed
- `unlink --agents <ids> [--dry-run]`: take it out of the named agents only, and leave them out of later syncs on this computer. `sync --agents` brings one back
- `doctor [--profile <name>] [--format text|json]`: check the workspace, the last sync and the agents' files
- `doctor --skills [--format text|json]`: check the synced skills: descriptions, size, and settings an agent ignores. Read-only
- `doctor --memory [--format text|json]`: compare Claude Code's and Codex's memories with your instructions. Read-only
- `shell [--profile <name>]`: open the [interactive screen](#interactive-screen), as `skills-sync` alone does
- `help`: list the commands
- `--version`: print the version

`--entities` takes `skills`, `commands`, `hooks`, `mcp` and `instructions`.

### Dry runs

`sync --dry-run` lists by name what would be created, updated and removed, which files of yours stay in the place of the profile's, and which are saved first. `unlink --dry-run` prints the same list for an unlink. The preview is built in a temporary folder. The runtime, the lock file, the active state and every agent file stay as they are; only `upstreams_cache/` can change, when a git import without a lock pin has to be fetched.

### Restore from git

`init --from` takes a git address, `owner/repo` on GitHub, or a folder, and expects the content of a workspace folder in it. It clones the repository into the workspace, so `git pull` works there later, and copies a folder that is not a repository of its own. Private repositories use your own git setup.

It lists every enabled hook and MCP server with the command it runs and asks before it installs anything. `--yes` accepts them, and is required without a terminal. `--dry-run` only prints the list. A workspace that is not empty is never overwritten. `state/`, `backups/` and `manifests/` are left out if the repository has them, because they describe the computer that wrote them.

## Look

- `detect [--format text|json]`: which agents are installed, and where
- `list skills [--profile <name>] [--detail concise|full] [--format text|json]`
- `list commands [--profile <name>] [--detail concise|full] [--format text|json]`
- `list hooks [--profile <name>] [--detail concise|full] [--format text|json]`
- `list instructions [--profile <name>] [--format text|json]`: the files, the lines that include another file, and the size for each agent
- `list mcps [--profile <name>] [--format text|json]`
- `list upstreams [--format text|json]`
- `list profiles [--format text|json]`
- `list agents [--format text|json]`
- `list everything [--detail concise|full] [--format text|json]`
- `list upstream-content [--upstream <id>] [--source <locator>] [--provider auto|git|local-path] [--root <path>] [--ref <ref>] [--profile <name>] [--verbose] [--format text|json]`: what a source has to import
- `search skills --query <text> [--upstream <id>] [--source <locator>] [--provider auto|git|local-path] [--root <path>] [--ref <ref>] [--profile <name>] [--scope installed|discoverable|all] [--verbose] [--format text|json]`: `discoverable`, what you could import, is the default scope

`list skills --detail full` adds where each skill came from, its revision and content hashes, the agents that have it, and what they ignore.

Values that look like secrets are shown as `***` by `profile show`, `list mcps` and `agents inventory`. The profile's `mcp/servers.json` keeps them.

## Skills

- `profile new-skill <skillName> [--profile <name>] [--description <text>] [--path <path>] [--include-scripts] [--include-references]`: make a skill of your own
- `profile add-skill [name] [--upstream <id>] [--upstream-id <id>] [--source <locator>] [--provider auto|git|local-path] [--root <path>] [--path <repoPath> ...] [--all] [--interactive] [--ref <ref>] [--pin] [--dest-prefix <prefix>] [--no-sync]`: import skills
- `profile remove-skill [name] [--upstream <id>] [--path <repoPath> ...] [--all] [--interactive] [--ref <ref>] [--dest-prefix <prefix>] [--prune-upstream] [--no-sync] [--yes]`: remove imported skills. Asks first in a terminal, unless `--yes` is given
- `profile set-skill [name] [skill] [--enable | --disable] [--agents <ids> | --all-agents] [--manual | --auto | --default-invocation] [--no-sync]`: choose who gets a skill, and whether agents start it by themselves
- `profile inspect [name] [--check] [--format text|json]`: where each imported skill came from
- `profile refresh [name] [--upstream <id>] [--path <repoPath> ...] [--all] [--no-sync] [--dry-run] [--format text|json]`: update imported skills

**Importing**

- `profile add-skill --source` registers the source as an upstream when it is new
- `--ref` takes a branch, tag or full commit id, and wins over a ref in the source URL. `profile add-skill` checks a ref named by `--ref` or by the source URL first, and changes nothing if the repository does not have it
- Without a ref, an import uses the default ref recorded for its upstream. If that is `main` and the repository has no `main`, its real default branch is used

**Updating**

- `profile inspect` reads only the lock, so `Stale Imports` says `not checked` (`null` in JSON). `--check` asks each source, flags skills whose files differ upstream as `stale` and skills it cannot read there as `unavailable`, and changes nothing
- `profile refresh` reports a skill as `changed` only when its files differ, not when its repository has newer commits. The lock holds one pin for each upstream and ref, so a refresh moves every skill imported from that ref together, including ones `--path` did not name. If one of them is gone upstream or is pinned, the pin stays and the changed skills are reported as `held`. Any `error` row exits 1

## Commands and hooks

- `profile add-command [name] [command] [--display-name <name>] [--description <text>] [--body <text> | --body-file <path>] [--arg <name> ...] [--tag <tag> ...] [--disabled] [--no-sync]`: add or change a slash command
- `profile remove-command [name] [command] [--no-sync]`
- `profile add-hook [name] [hook] [--display-name <name>] [--event <event>] [--type shell|prompt|http|other] [--command <text> | --prompt <text> | --url <url>] [--condition <value> ...] [--timeout-ms <ms>] [--on-failure block|continue] [--retry <count>] [--async] [--agent <id> ...] [--disabled] [--no-sync]`: add or change a hook
- `profile remove-hook [name] [hook] [--no-sync]`

Options shown with `...` can be repeated.

- `profile add-hook` needs exactly one of `--command`, `--prompt` and `--url`
- `profile add-hook --agent <id>` limits the hook to the named agents and stores them as `targets`; without it the hook reaches every agent that supports hooks. Agents left out this way are not reported as unsupported
- `profile add-hook --on-failure block` makes a guard fail closed: if the hook crashes, times out or cannot start, the action it guards is blocked. Only Claude Code's command and http hooks support it. Other agents still get the hook, without the setting, and `agents drift` warns that the action runs there if the hook fails

## MCP servers

- `profile add-mcp [name] [server] [--command <command> [--args <arg...> | --arg <arg>...] [--env <KEY=VALUE...>] | --url <url> [--header <Name: value>]...] [--transport stdio|http|sse] [--no-sync]`: add or change a server
- `profile remove-mcp [name] [server] [--no-sync]`
- `profile set-mcp [name] [server] [--enable | --disable] [--agents <ids> | --all-agents] [--no-sync]`: choose who gets a server

`profile add-mcp` takes `${NAME}` in `--header`, `--env`, `--arg` and `--url` for an environment variable that the agent reads. Put it in single quotes. See [MCP servers that need a login](user-guide.md#mcp-servers-that-need-a-login).

## Instructions

- `profile set-include <path> --enable | --disable [--profile <name>] [--no-sync]`: send the text of a file outside the pack to agents that do not follow a line naming it. See [Global instructions](user-guide.md#global-instructions)

## Profiles

- `use [name]`: set the default profile
- `current`: print it
- `ls`: list the profiles
- `new [name]`: make an empty profile
- `remove [name]`: delete a profile. Its pack folder stays, and the command names it
- `profile show [name] [--detail concise|full] [--format text|json]`
- `profile clone <source> <target>`
- `profile diff <left> <right> [--format text|json]`
- `profile import-agent <agent> [--profile <name>] [--skills <names>] [--commands <names>] [--mcp <names>] [--all] [--dry-run]`: copy what an agent already has into a profile
- `profile export [name] [--output <path>]`: print one profile, or write it to a file
- `profile import [name] [--input <path>] [--replace] [--no-sync]`: read it back. It needs `--input`

`use` and `new` take `personal` when you name none.

**`profile import-agent`**

- It copies an agent's own skills, commands and MCP servers into the profile and syncs. Names are separated by commas. Without names it asks, and outside a terminal it stops and prints what can be named. `--dry-run` shows the plan and changes nothing. Originals move to `workspace/backups/`, and a failed import or sync puts everything back
- It accepts a command file only if it can be written back unchanged: a description, `<name>` and `[name]` arguments and the text. It names any other setting that stands in the way, such as `allowed-tools`

## Upstreams

- `upstream add [id] [--source <locator>] [--repo <url>] [--provider auto|git|local-path] [--root <path>] [--default-ref <ref>] [--type git]`: register a source under a short name
- `upstream remove [id]`
- `profile add-upstream [id] [--source <locator>] [--repo <url>] [--provider auto|git|local-path] [--root <path>] [--default-ref <ref>] [--type git]`: the same as `upstream add`
- `profile remove-upstream [id]`: the same as `upstream remove`

`--source` takes:

- `owner/repo` on GitHub
- the address of a GitHub repository, or of a folder in it
- a GitLab folder address
- any git address
- a local folder

`--repo` is another name for `--source` with a git address.

A pasted folder URL may name a branch or tag with slashes (`.../tree/feature/x/skills/foo`). The repository is asked where the name ends, unless the URL starts with `main`, `master` or a full commit id. If it cannot be reached, the first part is taken as the branch: name the branch with `--ref` and the folder with `--root` instead.

## Agents

- `agents inventory [--format text|json]`: everything each agent has
- `agents drift [--profile <name>] [--entities <comma-list>] [--dry-run] [--adopt <server> ...] [--format text|json]`: compare the agents with the profile, then sync. `--dry-run` only compares

**What drift does.** Without `--dry-run`, `agents drift` syncs the profile to the agents. It never copies the other way unless asked: MCP servers an agent has outside the profile are listed and left alone, because agents register servers of their own. `--adopt <server>` (repeatable) copies the named one into the profile, including its `env` values and headers, and so into every other agent. It warns when one of them is a plain secret. A server with a setting that a profile cannot hold, or that could not be read in full, is not copied: the message names the setting, and the command exits 1.

**What it reports.** Each finding has a class, such as `missing-skill`, `content-mismatch`, `projection-mismatch`, `compatibility-degraded`, `missing-managed-mcp`, `changed-managed-mcp`, `extra-managed-mcp`, `unsupported-mcp`, `kept-own-mcp`, `missing-command`, `changed-command`, `unsupported-command`, `missing-hook`, `changed-hook`, and `unsupported-hook`.

| Status | Means | Exit code |
| --- | --- | --- |
| `in sync` | nothing to report | 0 |
| `ok (N warnings)` | extra entries, or something the agent does not support | 0 |
| `drifted` | a missing or changed entry, or an agent config that cannot be read, remains after the command ran | 1 |

So `agents drift --dry-run` can gate a script or a pre-commit hook.

## Workspace files

- `workspace export [--output <path>] [--include-lock]`: write the whole workspace to one file
- `workspace backup [--output <file>] [--push] [--off]`: keep such a file up to date after every sync. Without options, it says what is kept
- `workspace import [--input <path>] [--replace]`: read it back
- `workspace diff [--input <path>] [--format text|json]`: compare the file with the workspace
- `workspace sync [--input <path>] [--dry-run]`: make the workspace like the file

Without a path, all but `workspace backup` use `workspace/skills-sync.manifest.json`.

**Export.** The file holds config only (default profile, upstreams, profiles and packs) with sorted keys and identity-sorted lists, so the same config always exports to the same bytes. `--include-lock` adds lock pins (`upstream`, `ref`, `resolvedRevision`, `sourceIdentity`, `sourceDescriptor`); import records, timestamps and content hashes are never exported. The export names the MCP servers whose values look like plain secrets, because the file holds them as they are. So does `profile export`, which also records the time and has no lock pins.

**Backup.** The file is what `workspace export --include-lock` writes, and it changes only when the setup does. With `--push` it has to be in a git repository. Then only that file is committed, also when others are changed or staged there, and the branch is pushed, together with commits of yours that were waiting. Nothing is written or pushed while an MCP server holds what looks like a plain secret. A backup that fails is a warning, the sync itself is done by then, and the next sync tries again.

The setting belongs to this computer. It is in `workspace/state/computer.json`, with the agents that `unlink --agents` left out.

**Import.** `workspace import` and `profile import` check the whole file before they change anything. Without `--replace` they only add: an existing profile, pack folder or source with another address is named and nothing is imported, and the default profile stays. With `--replace`, each pack becomes exactly what the file has.

`workspace import` writes the file's lock only when it has one; otherwise the local lock is kept and the next `sync` rebuilds what is missing. It warns for each pinned import with no lock pin, which the next `sync` pins to the ref's current head. A floating import resolves to the current head too, so restoring without `--include-lock` fails if a skill has since been deleted upstream; a file with lock pins restores it.

**Diff.** `workspace diff` reports `configChanged` (with `defaultProfileChanged`, `upstreamContentChanged`, `profileContentChanged`) separately from `lockChanged`, and `lockCompared` is false when the file has no lock. It exits 1 when config differs and 0 when only lock pins differ. `workspace sync --dry-run` prints the same report and always exits 0.

## Exit codes

| Code | Means |
| --- | --- |
| `0` | Done, and nothing to report |
| `1` | Done, and it found something: `agents drift` a missing or changed entry, `doctor` a problem, `workspace diff` a different config, `profile refresh` a skill it could not read |
| `2` | Failed. The command line is wrong, or the command could not finish; the error says which |
| `130` | You cancelled a question |

With `--format json`, a failure also prints `{"error": {"code": "...", "message": "..."}}` on stdout. `code` is one of:

- `unknown-command` and `unknown-option`
- `usage`: a value is missing, not allowed, or given together with one it excludes
- `cancelled`
- `failed`: everything else, such as a damaged file, a profile that does not exist or a repository that cannot be reached

An unknown command or option fails with the closest one that exists: `Unknown command. Did you mean 'doctor'? See: help`

## How sync behaves

**Which agents**

- `sync`, `detect`, `list agents`, `agents inventory` and `agents drift` cover every agent. `sync --agents` picks some
- `sync` skips agents that are not installed and says so. An agent counts as installed when skills-sync already manages it, or when its home directory (`~/.codex`, `~/.claude`, `~/.cursor`, `~/.copilot`, `~/.gemini`) holds a file the agent wrote. Empty folders, `*.skills-sync-backup-*` files and the empty config shells `unlink` leaves behind do not count
- `sync --agents <id>` syncs an agent regardless; after that it is managed and keeps syncing until you run `unlink`
- An agent removed with `unlink --agents` stays left out, whatever is in its folder, until `sync --agents` names it
- What an agent cannot take, or takes only in part, is a warning in `agents inventory` and `agents drift`. It never stops an import or a sync. `sync` itself mentions only MCP servers it leaves out

**All or nothing**

- `sync` reads every agent's settings before it changes anything. If some cannot be read, it names all of them and stops
- It builds the new runtime in a folder beside the live one and swaps it in only when it is complete, so a sync that fails, for example because an imported skill was deleted at its source, leaves every agent as it was
- A command that fails or is stopped halfway, also the first `sync`, puts back every file, link and setting it had changed. If the process was killed, the next `sync` or `unlink` does it. A settings file that another program changed in the meantime keeps that change and only loses what the stopped command had added
- Only one command at a time changes the agents' files. A second one waits up to 10 seconds, and then names the command it waits for

**What it tells you**

- `sync` and `doctor` name the hooks of the profile that Codex skips, because they are not trusted yet, changed after you trusted them or are turned off there
- `sync` names the imported skills it changed, and skills that a local source folder gained since the profile first used it but that the profile does not have

**What it records**

- `workspace/state/active-profile.json` records what is installed. If it is damaged, commands stop and name it, because without it your own files and those of `sync` cannot be told apart
- `workspace/skills-sync.lock.json` holds the exact revision of every import. A sync that installs the same content leaves it unchanged, so it can be committed

## Interactive screen

`skills-sync` without a command opens it. It needs a real terminal; questions such as the ones of `profile import-agent` need one too. The [User guide](user-guide.md#interactive-screen) has the keys.

- The tree offers every command except `workspace` and `shell`. Those still run from the `:` prompt
- A command that needs a value opens the prompt with the command filled in
- `list`, `agents`, `profile` and `search` jump to their part of the tree
- `:profile <name>`, `:profile default` and `:profile none` set the profile for `sync`, `doctor` and the guided steps
- `profile add-skill --interactive` and similar questions use the normal terminal, and the screen returns afterwards

## Run from the source

- `npm run dev -- <command> [options]` runs a command from the checkout
- `npm run install:global` builds, packs and installs a copy as the global command. Run it again after every change, because the copy does not follow the checkout
