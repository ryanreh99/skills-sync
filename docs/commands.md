# Commands

## Run Modes

- installed globally: `skills-sync <command> [options]`
- local dev source: `npm run dev -- <command> [options]`
- global command from this checkout: `npm run install:global` (builds, packs and installs a copy; rerun it after every change, because the installed copy does not follow the checkout)
- built local binary: `node ./dist/index.js <command> [options]`

Running `skills-sync` with no command opens interactive shell mode.
Shell mode is a TTY-only explorer-first full-screen shell UI with `Explorer` and `Transcript` panes plus an on-demand prompt.
The `Explorer` offers every command except `workspace` and `shell`, and parameterized commands open the prompt with a prefilled command line.
When TTY features are unavailable, use normal CLI commands directly instead of shell mode.

## Root Commands

- `init [--seed] [--dry-run] [--profile <name>]`
- `init --from <repository> [--yes] [--dry-run] [--profile <name>]`
- `sync [--profile <name>] [--entities <comma-list>] [--agents <comma-list>] [--dry-run]`
- `unlink [--entities <comma-list>] [--dry-run]`
- `doctor [--profile <name>] [--format text|json]`
- `doctor --memory [--format text|json]` (read-only cross-agent memory parity check)
- `doctor --skills [--format text|json]` (read-only check of the synced skills: descriptions, size, and settings an agent ignores)
- `detect [--format text|json]`
- `use [name]`
- `current`
- `ls`
- `new [name]`
- `remove [name]`
- `shell [--profile <name>]`
- `help`
- `--version`, and `--help` after any command

## Exit codes

- `0`: done, and nothing to report
- `1`: done, and it found something: `agents drift` a missing or changed entry, `doctor` a problem, `workspace diff` a different config, `profile refresh` a skill it could not read
- `2`: failed. The command line is wrong, or the command could not finish; the error says which
- `130`: you cancelled a question

With `--format json`, a failure also prints `{"error": {"code": "...", "message": "..."}}` on stdout. `code` is one of:

- `unknown-command` and `unknown-option`
- `usage`: a value is missing, not allowed, or given together with one it excludes
- `cancelled`
- `failed`: everything else, such as a damaged file, a profile that does not exist or a repository that cannot be reached

## Dry runs

`sync --dry-run` lists by name what would be created, updated and removed, which files of yours stay in the place of the profile's, and which are saved first. `unlink --dry-run` prints the same list for an unlink. The preview is built in a temporary folder. The runtime, the lock file, the active state and every agent file stay as they are; only `upstreams_cache/` can change, when a git import without a lock pin has to be fetched.

## List

- `list skills [--profile <name>] [--detail concise|full] [--format text|json]`
- `list commands [--profile <name>] [--detail concise|full] [--format text|json]`
- `list hooks [--profile <name>] [--detail concise|full] [--format text|json]`
- `list instructions [--profile <name>] [--format text|json]`
- `list mcps [--profile <name>] [--format text|json]`
- `list upstreams [--format text|json]`
- `list profiles [--format text|json]`
- `list everything [--detail concise|full] [--format text|json]`
- `list agents [--format text|json]`
- `list upstream-content [--upstream <id>] [--source <locator>] [--provider auto|git|local-path] [--root <path>] [--ref <ref>] [--profile <name>] [--verbose] [--format text|json]`

`list skills --detail full` shows profile ownership, source provenance, tracking mode, resolved revision, content digests, materialized agents, projection staleness, and feature-support metadata.

## Search

- `search skills --query <text> [--upstream <id>] [--source <locator>] [--provider auto|git|local-path] [--root <path>] [--ref <ref>] [--profile <name>] [--scope installed|discoverable|all] [--verbose] [--format text|json]`

`--scope discoverable` remains the default. JSON output returns full ranked results with source metadata.

## Profile

- `profile show [name] [--detail concise|full] [--format text|json]`
- `profile inspect [name] [--check] [--format text|json]`
- `profile refresh [name] [--upstream <id>] [--path <repoPath> ...] [--all] [--no-sync] [--dry-run] [--format text|json]`
- `profile diff <left> <right> [--format text|json]`
- `profile clone <source> <target>`
- `profile new-skill <skillName> [--profile <name>] [--description <text>] [--path <path>] [--include-scripts] [--include-references]`
- `profile add-skill [name] [--upstream <id>] [--upstream-id <id>] [--source <locator>] [--provider auto|git|local-path] [--root <path>] [--path <repoPath> ...] [--all] [--interactive] [--ref <ref>] [--pin] [--dest-prefix <prefix>] [--no-sync]`
- `profile remove-skill [name] [--upstream <id>] [--path <repoPath> ...] [--all] [--interactive] [--ref <ref>] [--dest-prefix <prefix>] [--prune-upstream] [--no-sync] [--yes]`
- `profile add-command [name] [command] [--display-name <name>] [--description <text>] [--body <text> | --body-file <path>] [--arg <name> ...] [--tag <tag> ...] [--disabled] [--no-sync]`
- `profile remove-command [name] [command] [--no-sync]`
- `profile add-hook [name] [hook] [--display-name <name>] [--event <event>] [--type shell|prompt|http|other] [--command <text> | --prompt <text> | --url <url>] [--condition <value> ...] [--timeout-ms <ms>] [--on-failure block|continue] [--retry <count>] [--async] [--agent <id> ...] [--disabled] [--no-sync]`
- `profile remove-hook [name] [hook] [--no-sync]`
- `profile add-mcp [name] [server] [--command <command> [--args <arg...> | --arg <arg>...] [--env <KEY=VALUE...>] | --url <url> [--header <Name: value>]...] [--transport stdio|http|sse] [--no-sync]`
- `profile remove-mcp [name] [server] [--no-sync]`
- `profile set-skill [name] [skill] [--enable | --disable] [--agents <ids> | --all-agents] [--manual | --auto | --default-invocation] [--no-sync]`
- `profile set-mcp [name] [server] [--enable | --disable] [--agents <ids> | --all-agents] [--no-sync]`
- `profile set-include <path> --enable | --disable [--profile <name>] [--no-sync]`
- `profile export [name] [--output <path>]`
- `profile import [name] [--input <path>] [--replace] [--no-sync]`
- `profile import-agent <agent> [--profile <name>] [--skills <names>] [--commands <names>] [--mcp <names>] [--all] [--dry-run]`
- `profile add-upstream [id] [--source <locator>] [--repo <url>] [--provider auto|git|local-path] [--root <path>] [--default-ref <ref>] [--type git]`
- `profile remove-upstream [id]`

Notes:

- `profile add-upstream` and `profile remove-upstream` are aliases of `upstream add` and `upstream remove`
- `--ref` takes a branch, tag or full commit id, and wins over a ref in the source URL. `profile add-skill` checks a ref named by `--ref` or by the source URL first, and changes nothing if the repository does not have it
- Without a ref, an import uses the default ref recorded for its upstream. If that is `main` and the repository has no `main`, its real default branch is used
- `--repo` remains supported as a backward-compatible alias for git sources
- `profile add-skill` can auto-register an upstream from `--source`
- `profile remove-skill` prompts for confirmation in TTY mode unless `--yes` is passed
- `profile import-agent` copies an agent's own skills, commands and MCP servers into the profile and syncs. Names are separated by commas. Without names it asks, and outside a terminal it stops and prints what can be named. `--dry-run` shows the plan and changes nothing. Originals move to `workspace/backups/`, and a failed import or sync puts everything back
- `profile import-agent` accepts a command file only if it can be written back unchanged: a description, `<name>` and `[name]` arguments and the text. It names any other setting that stands in the way, such as `allowed-tools`
- `profile add-command` accepts repeated `--arg`, repeated `--tag`, and `--body-file` for longer prompt bodies
- profile-managed commands and hooks are authored once per profile and then projected to every supported agent automatically
- `profile add-hook` requires exactly one payload option from `--command`, `--prompt`, or `--url`
- `profile add-hook --agent <id>` (repeatable) limits the hook to the listed agents and stores them as `targets`; without it the hook reaches every agent that supports hooks. Agents left out by `targets` are not reported as unsupported
- `profile add-hook --on-failure block` makes a guard fail closed: if the hook crashes, times out or cannot start, the action it guards is blocked. Only Claude Code's command and http hooks support it. Other agents still get the hook, without the setting, and `agents drift` warns that the action runs there if the hook fails
- `profile add-mcp` takes `${NAME}` in `--header`, `--env`, `--arg` and `--url` for an environment variable that the agent reads. Put it in single quotes. See [MCP servers that need a login](user-guide.md#mcp-servers-that-need-a-login)
- `profile inspect` reads only the lock, so `Stale Imports` says `not checked` (`null` in JSON). `--check` asks each source, flags skills whose files differ upstream as `stale` and skills it cannot read there as `unavailable`, and changes nothing
- `profile refresh` reports a skill as `changed` only when its files differ, not when its repository has newer commits. The lock holds one pin for each upstream and ref, so a refresh moves every skill imported from that ref together, including ones `--path` did not name. If one of them is gone upstream or is pinned, the pin stays and the changed skills are reported as `held`. Any `error` row exits 1
- these commands sync automatically unless `--no-sync` is passed:
  `profile add-skill`, `profile remove-skill`, `profile add-command`, `profile remove-command`, `profile add-hook`, `profile remove-hook`, `profile add-mcp`, `profile remove-mcp`, `profile set-skill`, `profile set-mcp`, `profile set-include`, `profile refresh`, `profile import`

## Upstream

- `upstream add [id] [--source <locator>] [--repo <url>] [--provider auto|git|local-path] [--root <path>] [--default-ref <ref>] [--type git]`
- `upstream remove [id]`

Supported native source locators:

- GitHub shorthand such as `owner/repo`
- full GitHub repo URLs
- GitHub subdirectory URLs
- GitLab tree URLs
- generic git URLs
- local filesystem paths

A pasted folder URL may name a branch or tag with slashes (`.../tree/feature/x/skills/foo`). The repository is asked where the name ends, unless the URL starts with `main`, `master` or a full commit id. If it cannot be reached, the first part is taken as the branch: name the branch with `--ref` and the folder with `--root` instead.

## Agents

- `agents inventory [--format text|json]`
- `agents drift [--profile <name>] [--entities <comma-list>] [--dry-run] [--adopt <server> ...] [--format text|json]`

`agents drift` includes structured classes such as `missing-skill`, `content-mismatch`, `projection-mismatch`, `compatibility-degraded`, `missing-managed-mcp`, `changed-managed-mcp`, `extra-managed-mcp`, `unsupported-mcp`, `kept-own-mcp`, `missing-command`, `changed-command`, `unsupported-command`, `missing-hook`, `changed-hook`, and `unsupported-hook`.

Without `--dry-run`, `agents drift` syncs the profile to the agents. It never copies the other way unless asked: MCP servers an agent has outside the profile are listed and left alone, because agents register servers of their own. `--adopt <server>` (repeatable) copies the named one into the profile, including its `env` values and headers, and so into every other agent. It warns when one of them is a plain secret. A server with a setting that a profile cannot hold, or that could not be read in full, is not copied: the message names the setting, and the command exits 1.

`agents drift` exits 1 when any error-severity class (a missing or changed entry) or an unparseable agent config remains after it runs, so it can gate CI or a pre-commit hook. Warning-severity classes, such as extra entries and surfaces an agent does not support, leave the exit code at 0. The text status column matches: `drifted` for errors, `ok (N warnings)` for warnings only, and `in sync` when there is nothing to report.

## Workspace

- `workspace export [--output <path>] [--include-lock]`
- `workspace import [--input <path>] [--replace]`
- `workspace diff [--input <path>] [--format text|json]`
- `workspace sync [--input <path>] [--dry-run]`

Default manifest path: `workspace/skills-sync.manifest.json`

`workspace export` writes config only (default profile, upstreams, profiles and packs) with sorted keys and identity-sorted lists, so the same config always exports to the same bytes. `--include-lock` adds lock pins (`upstream`, `ref`, `resolvedRevision`, `sourceIdentity`, `sourceDescriptor`); import records, timestamps and content hashes are never exported. It names the MCP servers whose values look like plain secrets, because the file holds them as they are. `profile export` does the same.

`workspace import` and `profile import` check the whole file before they change anything. Without `--replace` they only add: an existing profile, pack folder or source with another address is named and nothing is imported, and the default profile stays. With `--replace`, each pack becomes exactly what the file has.

`workspace import` writes the manifest's lock only when it has one; otherwise the local lock is kept and the next `sync` rebuilds what is missing. It warns for each pinned import with no lock pin, which the next `sync` pins to the ref's current head. A floating import resolves to the current head too, so restoring without `--include-lock` fails if a skill has since been deleted upstream; a manifest with lock pins restores it.

`workspace diff` reports `configChanged` (with `defaultProfileChanged`, `upstreamContentChanged`, `profileContentChanged`) separately from `lockChanged`, and `lockCompared` is false when the manifest has no lock. It exits 1 when config differs and 0 when only lock pins differ. `workspace sync --dry-run` prints the same report and always exits 0.

## Restore From Git

`init --from` takes a git address, `owner/repo` on GitHub, or a folder, and expects the content of a workspace folder in it. It clones the repository into the workspace, so `git pull` works there later, and copies a folder that is not a repository of its own. Private repositories use your own git setup.

It lists every enabled hook and MCP server with the command it runs and asks before it installs anything. `--yes` accepts them, and is required without a terminal. `--dry-run` only prints the list. A workspace that is not empty is never overwritten. `state/`, `backups/` and `manifests/` are left out if the repository has them, because they describe the computer that wrote them.

## Behavior Notes

- `sync` names the imported skills it changed, and skills that a local source folder gained since the profile first used it but that the profile does not have
- values that look like secrets are shown as `***` by `profile show`, `list mcps` and `agents inventory`. The profile's `mcp/servers.json` keeps them

- prompts appear only on interactive TTY terminals
- `use [name]` and `new [name]` default to `personal`
- `sync` and `doctor` can omit `--profile` when a default profile is set
- `sync`, `detect`, `list agents`, `agents inventory`, and `agents drift` always operate across all managed agents; use `--entities` when you only want a surface-level slice
- `sync` skips agents that are not installed and says so (`Skipped cursor: not installed (...)`). An agent counts as installed when skills-sync already manages it, or when its home directory (`~/.codex`, `~/.claude`, `~/.cursor`, `~/.copilot`, `~/.gemini`) holds a file the agent wrote. Empty folders, `*.skills-sync-backup-*` files and the empty config shells `unlink` leaves behind do not count. `sync --agents <id>` syncs an agent regardless; after that it is managed and keeps syncing until you run `unlink`. `detect`, `list agents`, `agents inventory` (`installed`, `installReason`) and `agents drift` (`not installed`) use the same rule
- `sync` builds the new runtime in a folder beside the live one and swaps it in only when it is complete, so a sync that fails, for example because an imported skill was deleted at its source, leaves every agent as it was
- `sync` reads every agent's settings before it changes anything. If some cannot be read, it names all of them and stops
- A command that fails or is stopped halfway, also the first `sync`, puts back every file, link and setting it had changed. If the process was killed, the next `sync` or `unlink` does it. A settings file that another program changed in the meantime keeps that change and only loses what the stopped command had added
- Only one command at a time changes the agents' files. A second one waits up to 10 seconds, and then names the command it waits for
- `workspace/state/active-profile.json` records what is installed. If it is damaged, commands stop and name it, because without it your own files and those of `sync` cannot be told apart
- `workspace/skills-sync.lock.json` is the canonical imported-source lockfile. A sync that installs the same content leaves it unchanged, so it can be committed
- `workspace/skills-sync.manifest.json` is the canonical whole-workspace manifest
- `--entities` accepts `skills`, `commands`, `hooks`, `mcp`, and `instructions` for partial sync/apply/unlink/drift flows
- unsupported optional skill capabilities are surfaced as warnings, not fatal import/sync errors
- unsupported or lossy command/hook translations are surfaced in inventory and drift output rather than being silently dropped
- an unknown command or option fails with the closest one that exists: `Unknown command. Did you mean 'doctor'? See: help`

## Interactive Shell Shortcuts

- `list`
- `agents`
- `profile`
- `search`
- `:profile <name>`
- `:profile default`
- `:profile none`

TTY shell notes:

- typed commands still use the normal CLI syntax and quoting rules
- the shell launches with `Explorer` focused and the command prompt hidden
- `Explorer` is a nested tree for `Setup`, `Profiles`, `Skills`, `MCPs`, `Commands and hooks`, `Upstreams`, and `Agents`
- `Transcript` keeps the running session output instead of replacing it with only the latest result
- `Tab` switches between `Explorer` and `Transcript`
- `:` opens the raw command prompt, `/` filters the `Explorer` or searches the `Transcript`
- `Space` starts or clears transcript selection, `y` copies the current selection or block, and `Ctrl+Y` copies the full transcript
- `workspace` commands still run from the raw prompt, but they do not appear in the explorer tree
- prompt-heavy flows such as `profile add-skill --interactive` temporarily hand control back to the normal terminal, then restore the TUI shell
