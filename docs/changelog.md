## Unreleased

Changes
- A `sync` that finds nothing to change takes about half the time. The schema checks are compiled when the package is built, skills are read, copied and compared side by side, and a source that is already in the cache needs no git process of its own
- A backup that is already pushed takes one git process after a sync. It used to take five

## 1.5.0

Set up a new computer from git, keep keys out of your files, and trust a sync: it does all of its work or none, and leaves what is yours alone.

Features
- `init --from <repository>` sets up another computer from a workspace that you pushed to git. It lists the commands that hooks and MCP servers run, and the files outside the setup that its instructions name, and asks before it installs them
- `init` writes a `.gitignore` for the workspace, and `init`, `sync` and exports name MCP servers whose values look like plain secrets before those leave the computer
- MCP servers can have headers: `profile add-mcp --header`. Headers, `env` values, arguments and addresses can name an environment variable as `${NAME}`, which each agent gets in its own form. A server is left out of an agent that cannot read it, and `sync`, `doctor` and `agents drift` say why
- `profile import-agent <agent>` copies the skills, commands and MCP servers you already have in one agent into the profile, so every agent gets them. `init` says when there is something to import
- `profile set-skill` turns a skill on or off, limits it to some agents, or makes it run only when you ask, and names an agent that cannot be told so. `profile set-mcp` does the first two for MCP servers
- A skill marked `disable-model-invocation: true` runs only when asked in Codex too: its copy gets the matching `agents/openai.yaml` policy
- `doctor --skills` reports skills that will not load, descriptions that are missing, too long or misread as YAML, skills so long that Claude Code drops their last sections after summarizing a chat, and settings some agents ignore. `sync` prints the serious ones
- Global instructions can be split over several `.md` files in the pack's `instructions/` folder, and a line `@style.md` is replaced by that file for every agent. A child profile replaces its parent's instructions file by file
- `profile set-include` sends the text of a file outside the pack, such as `@~/notes/global.md`, to agents that do not follow such a line. Without it the line is passed on as it is
- `list instructions` shows the files, their includes and the size for each agent
- Exports and imports carry every `.md` file below a pack's `instructions/` folder
- `sync` names the imported skills it changed, and new skills in a local source folder that the profile does not have
- With `--format json`, a failure prints `{"error": {"code", "message"}}` on stdout, and `doctor` prints JSON
- The interactive shell completes every command and option, and its Explorer offers commands, hooks, `set-skill` and `set-mcp`
- `profile new-skill --description`
- `workspace backup` keeps a file with the whole setup up to date after every sync, and with `--push` commits and pushes it
- `unlink --agents` removes one agent and leaves it out of later syncs on this computer. `unlink` removed all agents or none
- `sync` and `doctor` name the hooks that Codex skips because they are not trusted, changed after they were trusted, or are turned off
- A plugin for Codex, beside the one for Claude Code. The [README](../README.md#let-your-agent-do-it) has the commands

Changes
- `sync` changes only what differs. It used to remove and make again every link, command file and MCP entry
- Agents share one copy of a skill, and get their own only when something in it has to differ. On a profile with one large skill the generated folder went from 403 MB to 28 MB, and a `sync` takes about a third of the time
- Commands start faster, because each one loads only the code it uses, and `agents drift` no longer copies every skill to compare it
- Exit code 1 now only means that a command found something, such as drift or a failed check. A command that fails exits 2; it used to exit 1 as well, so a script that tests for 1 to catch failures needs 2
- Skills and commands are installed one by one into the agent's real folder instead of replacing the folder with one link. The first sync converts existing installs and moves skills and commands you created there back as real files
- `sync` works when an agent already has its own skills or commands. One with the same name as the profile's stays, and is reported
- `sync --dry-run` lists by name what would be created, updated, removed, kept and saved, instead of a count per agent. `unlink --dry-run` does the same
- A second command that changes the agents' files waits for the first one, and names it when that takes long. Two at the same time used to fail
- `sync` stops, with the file and line, when a line `@file.md` in the instructions names a file the pack does not have. For a file in the agent's own folder write the full path, such as `@~/.claude/extra.md`. Every `.md` file in the `instructions/` folder is used, not only `AGENTS.md`
- `workspace import` and `profile import` without `--replace` only add, and refuse when something of the same name exists. They used to replace the list of sources first
- The lock file no longer records the last sync or the agents of one computer, so a sync that changes nothing leaves it as it is and it can be committed
- A profile's `packPath` has to be a folder in `workspace/packs/`
- `init` without `--profile` completes the default profile instead of adding `personal`
- An install brings 20 other packages instead of 70
- Agent settings are written in one step, so a running agent never reads half a file
- An unknown option is named in the error, a mistyped command or option gets a suggestion, and an unknown upstream lists the registered ones
- `doctor` says that `agentOverrides` in a profile has no effect. The generated runtime no longer holds a copy of a pack's `tool-overrides/` folder, which no agent read
- `doctor` shows real paths, and fails when a built profile has no record of its installed links
- Values that look like secrets are masked in `profile show`, `list mcps` and `agents inventory`

Fixes
- A manifest or profile export could write files outside the workspace, and `workspace sync` could delete a folder outside it, through a name or path with `..`. Those are refused, as are names that Windows treats specially
- `workspace import` changed files before it found a problem, and `--replace` deleted the old pack first. An import is checked completely before it changes anything
- `profile import --replace` kept instructions that the import does not have
- A lock file, manifest or pack file from a newer version now asks for an upgrade instead of showing a schema error
- A git ref or address that starts with a dash was read by git as an option, and git errors could show the password in an address
- Skills created or edited inside an agent's skills folder were deleted by the next `sync`. Edits are saved to `workspace/backups/` first
- A `sync` that failed after it had removed the old links left agents without skills, commands and MCP servers. Everything is put back now, also after a first `sync`, after Ctrl+C, and by the next command when the process was killed
- A `sync` that found one broken settings file had changed the others already. It reads all of them first, and names every one that is broken
- `sync --dry-run` took files that `sync` had placed for your own, and did not mention what would be removed
- A damaged record of installed links was read as an empty one, so everything in it counted as your own from then on. Commands stop and name the file
- On Windows, `sync` waited for up to two minutes while an agent watched a synced folder
- `scripts/` was removed from skills for Cursor, Copilot CLI and Gemini CLI, and `helpers/` for every agent
- Codex rejected commands synced as skills, and Codex and Gemini CLI rejected skills made with `profile new-skill`, because they had no description
- Timeouts, tool lists, approvals and other settings of an MCP server were lost when the profile had a server of the same name. They stay when both entries start the same command or reach the same address
- Tables that Codex wrote inside the managed block of `config.toml` were deleted by the next `sync`
- `sync` says so when it replaces an MCP server that was edited in an agent's config
- `doctor` reported Claude Code MCP servers with a slash in their name as missing
- `agents drift --adopt` saved a broken command and no arguments for a Codex server with a comment or an array over several lines, then replaced the working one
- `agents drift --adopt` dropped headers and the SSE transport, and could not read Gemini CLI's `httpUrl`. A server with a setting that a profile cannot hold is now left alone, and named
- A Codex `config.toml` with text that looks like a table inside a string, or a server written as one line, could be damaged by `sync`. A change that would not load is never written
- Each `sync` copied all of `~/.claude.json`, account data included, and the Codex and Gemini CLI settings into the generated runtime. It holds the profile's MCP servers only
- MCP servers that use SSE were sent to Codex, which cannot reach them
- A pasted URL such as `.../tree/feature/x/skills/foo` took only `feature` as the branch. The repository's branches and tags decide where the name ends now, and an error about a missing ref names `--ref` and `--root`
- `list everything --detail full` ended with an error
- Lists and search showed `>` or `|` as the description of a skill that writes it as a YAML block, and left escapes in quoted ones
- On Windows, an upstream with a very long file path could leave a skill incomplete without an error
- `profile set-skill` and `list skills` failed when a pack kept skills inside a group folder
- A skill inside another skill was reported as unexpected, and `set-skill` for the outer one did not apply to it
- `doctor --memory` did not notice stale paths on macOS and Linux
- A source path starting with `~` failed when neither `HOME` nor `USERPROFILE` was set
- Run by a git hook, skills-sync used the repository of that hook for its own git commands
- The Claude Code plugin brought the whole repository and 92 MB of npm packages along. It is one skill of a few KB

Docs
- The README starts with the two ways to begin, and the user guide has one section per task. Details moved from the README to the guide, and `docs/README.md` lists every page

## 1.4.2

Imported skills cannot reach outside their own folder.

Fixes
- On macOS and Linux, an imported skill could carry a symlink to any file or folder on the machine, and agents read it as part of the skill. A skill with a link that points outside its folder is now refused, and the error names the link. The same goes for a skill path that leaves its git repository through a link. Links that stay inside the skill keep working
- `sync` stops on such a skill if a profile already imports it, and changes nothing. The error shows the `profile remove-skill` command that drops it. `profile refresh` keeps the installed revision when a later one adds such a link

## 1.4.1

Imports read the ref and the repository they name.

Fixes
- `profile add-skill --source` with a ref in the URL (`.../tree/v1.0`) recorded the upstream's default ref when that repository was already registered, and so installed the default branch. The ref in the URL is used now, and `--ref` still wins over it
- An upstream id given to another repository kept reading the clone of the earlier one. `list upstream-content --source` and `search skills --source` mixed up git sources the same way, because every unregistered source shares one cache folder. A clone made from a different repository is replaced

## 1.4.0

Portable workspace backups, syncs that cannot take skills away when they fail, refreshes that reach the agents, and dry runs that change nothing.

Features
- Hooks accept `onFailure` (`profile add-hook --on-failure block|continue`), so a Claude Code guard can fail closed from the profile. Agents without the setting get the hook and a warning that it fails open there
- `profile inspect --check` compares imported skills with their sources and flags the stale and unavailable ones

Changes
- `agents drift` no longer copies an agent's own MCP servers into the profile. It lists them, and `--adopt <server>` copies the named one
- `profile refresh` marks a skill `changed` only when its files differ, exits 1 when a skill cannot be read, and reports skills as `held` when another skill sharing their pin is gone upstream or pinned
- `profile inspect` shows `Stale Imports` as `not checked` (`null` in JSON) without `--check`. It used to print 0 without asking any source
- Command errors show the paths and file names involved instead of `<path>` and `<file>`
- `workspace export` writes config only by default (default profile, upstreams, profiles and packs). The lock is machine-local state that changed on every sync, so it made two exports of the same config differ. `--include-lock` exports lock pins only (`upstream`, `ref`, `resolvedRevision`, `sourceIdentity`, `sourceDescriptor`), never import records, timestamps or `materializedAgents`
- Export output is deterministic: object keys are sorted and profiles, upstreams, skill files and pins are sorted by identity, so the same config exports to identical bytes
- `workspace import` of a manifest without a lock keeps the local lock instead of emptying it, and warns for each pinned import that has no lock pin. Manifests with a full lock from earlier versions still import
- `workspace diff` reports config and lock changes separately (`configChanged`, `upstreamContentChanged`, `defaultProfileChanged`, `lockCompared`), compares lock pins rather than runtime fields, and exits 1 when config differs; a lock-only difference exits 0
- `doctor --memory` reads the shared Claude memory folder named by `autoMemoryDirectory` in `~/.claude/settings.json` and verifies its `claude-mirror--shared--*` notes, instead of reporting them as orphaned. `codex-mirror--*` files in that folder are copies of Codex memory and are not expected to have a mirror note
- A ref that its repository does not have is an error instead of a silent switch to the default branch. That includes a recorded default branch that was renamed upstream; import from the new name with `--ref`. Only an assumed `main` (nobody named a ref and the default branch could not be read) still gives way to the real default branch
- `npm run install:global` installs the checkout as the global command from a packed tarball, without linking to it

Fixes
- A failed `sync` deleted the runtime every agent links into, so one missing source skill removed all skills from every agent. The runtime is now built aside and swapped in when complete, and the error names the missing skill
- `sync --dry-run` (and `apply --build --dry-run`) replaced the runtime every agent links into and rewrote the lock file, so the preview deployed changed skills and then reported that no files were modified. It now builds the preview in a temporary folder; only the upstream git cache can change
- `unlink --dry-run` created `workspace/state` in a home without one
- `profile add-skill --ref <ref>` with a ref that does not exist installed the default branch under that ref's name. The ref, from `--ref` or from the source URL, is now checked before anything is recorded, and the error names it and the repository. `sync`, `profile refresh`, `list upstream-content` and `search skills` refuse a missing ref too; an import that is already pinned stays at its pinned commit
- `profile refresh` did not update skills from git upstreams: it left the lock pin where it was, and the sync that followed reinstalled the old revision
- Syncing an MCP server that `~/.codex/config.toml` already defined wrote its table twice, which Codex cannot parse. The existing tables are replaced and restored by `unlink`
- `[mcp_servers.<name>.env]` in the Codex config was read as a separate server, and its values were lost
- `doctor` reported a skill imported from an upstream's repository root (path `.`) as missing at its commit
- `sync --entities ...` and `sync --agents ...` dropped the Codex commands binding when `~/.codex/skills/vendor_imports` is a single link, because that binding lives inside the runtime every sync rebuilds. `doctor` then reported a missing binding target until the next full sync
- `doctor` no longer reports a missing hooks file for an agent that receives no hooks, or mismatched Codex MCP tables for a profile without MCP servers
- A skill imported from a repository root no longer deploys that repository's `.git` folder, and its content hash no longer changes when git updates its own files

## 1.3.1

Hook merges no longer rewrite hooks you wrote yourself.

Fixes
- Syncing hooks into `~/.claude/settings.json`, `~/.codex/hooks.json` or `~/.gemini/settings.json` rebuilt every hook entry from the fields skills-sync models, so hand-written hooks lost fields such as `onFailure: "block"` and `statusMessage` (a fail-closed guard became fail-open), and a group whose handlers were all of a type skills-sync does not model (for example Codex `mcp_tool`) was dropped. Hooks skills-sync does not manage are now written back exactly as found, and a group a managed hook shadows is recorded and restored by `unlink` verbatim

## 1.3.0

Global agent instructions, Codex hooks with per-hook agent targets, install-aware sync, a drift exit code for CI, a cross-agent memory parity doctor check, Claude hook/skill fixes, and MCP cleanup fixes.

Features
- Added the `instructions` surface: an optional `packs/<profile>/instructions/AGENTS.md` is copied to each agent's global instructions file (Codex `~/.codex/AGENTS.md`, Claude Code `~/.claude/CLAUDE.md`, Gemini CLI `~/.gemini/GEMINI.md`, Copilot CLI `~/.copilot/copilot-instructions.md`)
- Unmanaged instruction files are backed up to `<target>.skills-sync-backup-<timestamp>` before replacement and restored by `unlink`; managed copies are hash-tracked for drift
- Added `doctor --memory [--format text|json]`: a read-only check that Claude Code memories which state rules appear in the owning repository's `AGENTS.md` or the global instructions file, flags stranded or oversized Claude memory, stale paths, a global import of the wrong Codex memory store, and the health of a Claude-to-Codex `claude-mirror--*` note mirror
- `agents drift` now exits 1 when error-severity drift (a missing or changed entry, or an agent config it cannot parse) remains, so it can gate CI or a pre-commit hook; warnings such as unsupported surfaces do not fail it
- `agents drift` text output reports each agent as `in sync`, `ok (N warnings)` or `drifted`, instead of flagging warnings-only agents as `attention`
- Codex hooks: shell hooks now project into `~/.codex/hooks.json` as Claude-shaped `PreToolUse`/`PostToolUse`/`SessionStart`/`SessionEnd`/`UserPromptSubmit`/`Stop` groups, merged with any hooks you wrote yourself. Codex runs new or changed hooks only after they are trusted with `/hooks`
- Hook `targets`: a hook can list the agents it applies to (`profile add-hook --agent <id>`, repeatable). Other agents receive nothing and report no warning, which keeps agent-specific hook scripts away from agents whose payloads they do not understand
- `sync` skips agents that are not installed instead of writing config into every known agent's home. Installed means skills-sync already manages the agent, or its home directory (`~/.codex`, `~/.claude`, ...) holds a file the agent wrote; leftovers from skills-sync itself do not count. `sync --agents <id>` forces one. Already-managed agents keep syncing, so nothing is removed. `detect`, `list agents`, `agents inventory` (new `installReason`) and `agents drift` (`not installed`) share the rule
- Added `list instructions`, `--entities instructions`, instructions inventory/drift reporting, a doctor check, and profile/workspace export support

Fixes
- Claude Code hooks now merge into `~/.claude/settings.json`, where Claude Code reads user hooks, instead of `~/.claude.json`
- Claude Code skill projection now includes bundled `scripts/` (Claude skills can run them via `${CLAUDE_SKILL_DIR}`)
- Sync now removes orphaned `skills-sync__`-prefixed MCP entries that the profile no longer projects (left behind by older naming)
- `profile remove-mcp` no longer restores a "shadowed" server that was identical to the managed entry being removed
- Interactive shell commands (inline and terminal handoff) launch the CLI entry point again; the path broke when the shell module moved
- Seed profile no longer imports the OpenAI curated `spreadsheet` skill, which was removed upstream
- `upstream add`, `profile add-upstream` and `profile add-skill --source` now say when the source is already registered (for example as a built-in upstream) instead of exiting silently
- `init` no longer suggests `use <profile>` when that profile already became the default
- One-to-one hook event translations (`beforeTool` to `PreToolUse` and similar) are no longer reported as lossy; only `beforeAgent`/`afterAgent`, which map to the nearest native event, are
- `agents drift` no longer reports Codex's projected command skills (`commands/<name>`) as unexpected extra skills right after a clean sync

Docs
- Removed the Homebrew instructions and formula generator; the tap was never published, and npm is the supported install
- Rewrote the README around a per-agent support matrix and replaced the 3 to 14 MB demo GIFs with animated SVG recordings of real CLI runs (`npm run demos`)

## 1.2.3

Claude support hardening and release metadata update.

Features
- Promoted Claude Code from experimental to supported in the public support matrix
- Switched Claude skill projection to top-level alias discovery so nested imported skills are reliably discoverable, matching the flat projection behavior used for Gemini-style integrations
- Fixed Claude MCP sync to target the documented `~/.claude.json` user/local config and emit Claude's `type`-based MCP server shape
- Added integration coverage to verify Claude skill projections expose top-level discoverable skills after apply
- Updated Claude storage/projection notes to reflect the tested runtime behavior

## 1.2.1

Interactive shell polish and demo refresh.

Features
- Rebuilt the interactive shell into an explorer-first full-screen TTY experience using `neo-blessed`
- Simplified the shell explorer so `Skills`, `MCPs`, and `Upstreams` each keep related list and manage actions together, with upstream content browsing included directly in the explorer
- Removed the old shell fallback mode and standardized on the new TTY shell plus normal non-interactive CLI commands
- Added a persistent transcript with cursor navigation, search, selection, and clipboard copy support
- Improved transcript readability by adding clearer section emphasis for list-style output inside interactive mode
- Tightened shell behavior around focus, prompt opening, command-state clearing, and modal dismissal
- Added a real PTY-based interactive test suite and expanded shell unit coverage
- Reworked demo recording to capture the live interactive shell with color instead of a mocked frame renderer
- Regenerated README demo GIFs to reflect the new explorer-first shell and navigation flows

## 1.1.1

Major UX and workflow update.

Features
- Added an interactive shell with command completion, shortcut menus, profile context, and improved terminal UI
- Added workspace manifest workflows with `workspace export`, `workspace import`, `workspace diff`, and `workspace sync`
- Added richer agent inventory and drift reporting, plus MCP inventory output
- Added richer reproducibility metadata for imported skills in `workspace/skills-sync.lock.json`, including source identity, normalized source descriptors, resolved revisions, content digests, projection metadata, refresh metadata, and eval placeholders
- Added explicit agent compatibility metadata so projections can describe discovery rules, nested skill handling, MCP assumptions, and projection contract versions
- Added structured drift diagnostics such as `content-mismatch`, `projection-mismatch`, `changed-managed-mcp`, and `compatibility-degraded`
- Fixed Copilot MCP projection so managed stdio/remote servers use Copilot's current `type`-based config shape instead of legacy `transport` output
- Added source normalization and upstream discovery support for GitHub shorthand, hosted subdirectory URLs, GitLab tree URLs, and local-path sources
- Added git and local-path providers, import lock handling, profile runtime state, and skill capability scanning
- Added profile inspection and refresh workflows, along with stronger profile import/export, clone, and skill scaffolding support
- Added demo automation scripts and recorded workflow GIFs for the README
- Standardized CLI and docs around `sync` as the primary workflow
- Profile mutations now sync automatically by default, with `--no-sync` to opt out
- Improved Git ref resolution with fallback behavior when resolving upstream refs, with matching test coverage for the recovery path

## 1.0.0

Initial public release.

Features
- Skills synchronization across AI agents
- MCP configuration management
- Profile-based setup
- CLI commands: init, build, apply, doctor
