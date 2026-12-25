# skills-sync

**One source of truth for your AI coding agents.** Author skills, MCP servers, slash commands, hooks and global instructions once, then sync them into Codex, Claude Code, Cursor, GitHub Copilot and Gemini CLI in each tool's native format.

[![npm version](https://img.shields.io/npm/v/@ryanreh99/skills-sync?color=cb3837&logo=npm)](https://www.npmjs.com/package/@ryanreh99/skills-sync)
[![npm downloads](https://img.shields.io/npm/dw/@ryanreh99/skills-sync)](https://www.npmjs.com/package/@ryanreh99/skills-sync)
[![node](https://img.shields.io/node/v/@ryanreh99/skills-sync)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@ryanreh99/skills-sync)](LICENSE)

![skills-sync: one profile synced to five agents](https://raw.githubusercontent.com/ryanreh99/skills-sync/main/docs/demo/sync-everywhere.svg)

## Why

Every agent keeps its configuration somewhere different, in a different shape. Codex wants MCP servers in TOML, Claude Code in JSON with a `type` field, Gemini wants commands as TOML files, and each tool reads global instructions from its own filename. Keeping five of them aligned by hand means copy-paste, silent drift and no record of where a skill came from.

skills-sync keeps one profile in a local workspace and projects it into every agent. It translates what each agent supports, reports what it cannot translate instead of guessing, and tells you when an installed agent no longer matches the profile.

## Install

```bash
npm install -g @ryanreh99/skills-sync
```

Requires Node.js 20 or later. Works on macOS, Linux and Windows.

## Quick start

```bash
skills-sync init                                  # create ~/.skills-sync/workspace
skills-sync profile new-skill code-review --description "Reviews a diff for bugs. Use before committing."
skills-sync profile add-mcp github --url https://api.githubcopilot.com/mcp/ --header 'Authorization: Bearer ${GH_TOKEN}'
skills-sync sync --dry-run                        # preview every change
skills-sync sync                                  # project into every installed agent
skills-sync agents drift --dry-run                # confirm each agent matches
```

`sync` only touches agents you have installed and names the ones it skips; `sync --agents cursor` includes one anyway.

Already set up one agent by hand? `skills-sync profile import-agent claude` copies its skills, commands and MCP servers into your profile, so the others get them too.

Prefer a starting point? `skills-sync init --seed` replaces the local workspace with a starter profile that imports skills from the built-in upstreams and defines a few MCP servers.

## What it syncs

| Surface | Codex | Claude Code | Cursor | Copilot CLI | Gemini CLI |
| --- | :---: | :---: | :---: | :---: | :---: |
| Skills | ✅ | ✅ | ✅ | ✅ | ✅ |
| MCP servers | ✅ | ✅ | ✅ | ✅ | ✅ |
| Slash commands | ✅ ¹ | ✅ | ✅ | reported | ✅ |
| Hooks | ✅ ³ | ✅ | reported | reported | ✅ |
| Global instructions | ✅ `AGENTS.md` | ✅ `CLAUDE.md` | reported ² | ✅ `copilot-instructions.md` | ✅ `GEMINI.md` |

¹ Codex receives commands as skills. ² Cursor keeps global rules in its settings UI, which has no file to write. ³ Codex runs a new or changed hook only after you trust it with `/hooks` in the Codex CLI.

**reported** means skills-sync does not invent a projection the agent cannot read. The gap appears in `agents inventory` and `agents drift` so you always know what each agent actually has.

## How it works

```text
~/.skills-sync/workspace/packs/<profile>/
├── skills/                  local skills (SKILL.md folders)
├── sources.json             skills imported from git repos or local paths
├── mcp/servers.json         MCP servers
├── commands/commands.json   slash commands
├── hooks/hooks.json         hooks
└── instructions/*.md        global instructions, AGENTS.md first
        │
        │  skills-sync sync
        ▼
~/.codex   ~/.claude   ~/.cursor   ~/.copilot   ~/.gemini
```

`sync` builds normalized runtime artifacts, then hands each agent its native shape: each skill is linked into the agent's skills folder (symlinks, or junctions on Windows), MCP entries are merged into the agent's config without disturbing your other settings, and instructions and command files are written as real copies.

The agent's folders stay yours. Skills and commands you already have there keep working next to the profile's, and win when a name is the same. If you or an agent edit a synced skill in place, the next `sync` saves your version under `~/.skills-sync/workspace/backups/` before it restores the profile's. A sync that fails or is stopped halfway puts every link, file and setting back. Imported skills are pinned in a lock file, so `profile inspect` shows where every skill came from and `profile refresh` updates them deliberately.

## Catch drift before it bites

![skills-sync detecting a hand-edited CLAUDE.md and restoring it](https://raw.githubusercontent.com/ryanreh99/skills-sync/main/docs/demo/drift-repair.svg)

skills-sync records a content hash for everything it writes. A hand edit shows up in `agents drift` and `doctor`. The next `sync` backs the edited file up to `<file>.skills-sync-backup-<timestamp>` before restoring the managed copy. `unlink` removes everything skills-sync installed and restores instruction files it replaced.

```bash
skills-sync agents drift --dry-run      # report only; exits 1 on missing or changed entries
skills-sync agents drift                # report, then sync the profile to the agents
skills-sync doctor                      # validate manifests, state, pins and runtime artifacts
skills-sync doctor --skills             # find skills that will not load, or lose part of their text
```

## Import skills from any repository

![skills-sync importing a skill from the anthropics/skills upstream](https://raw.githubusercontent.com/ryanreh99/skills-sync/main/docs/demo/import-skills.svg)

`anthropics/skills`, `openai/skills` and `github/awesome-copilot` are registered out of the box. Add any other git repository, subdirectory or local path as an upstream:

```bash
skills-sync profile add-upstream --source your-org/agent-skills
skills-sync list upstream-content --upstream your-org_agent-skills
skills-sync profile add-skill --upstream your-org_agent-skills --path skills/release-notes
skills-sync profile add-skill --source https://github.com/openai/skills/tree/main/skills/.curated --all
skills-sync search skills --query pdf --scope discoverable
```

## Choose who gets what

```bash
skills-sync profile set-skill release-notes --agents claude,codex   # only these agents
skills-sync profile set-skill deploy --manual                       # runs only when you ask for it
skills-sync profile set-skill old-helper --disable                  # keep it, send it to no agent
skills-sync profile set-mcp github --disable
```

"Run only when I ask" is written the way each agent reads it: `disable-model-invocation` in `SKILL.md` for Claude Code, Cursor and Copilot CLI, and `agents/openai.yaml` for Codex. A skill whose author already set `disable-model-invocation` is translated for Codex too. Gemini CLI has no such setting, and `doctor --skills` says so.

## Keep secrets out of the profile

`${NAME}` in an MCP server's headers, `env`, arguments or address names an environment variable. `sync` writes it the way each agent reads one: `${NAME}` for Claude Code, Copilot CLI and Gemini CLI, `${env:NAME}` for Cursor, and `bearer_token_env_var`, `env_http_headers` or `env_vars` for Codex. A server is left out of an agent that cannot read the variable there, and `sync` says why. [Details](docs/user-guide.md#mcp-servers-that-need-a-login)

## Check your skills

`doctor --skills` reads every synced skill the way agents do and reports:

- a missing or placeholder description, or a header that YAML readers misread
- a skill too long for Claude Code, which keeps the first 5,000 tokens of each skill when it summarizes a long chat, with the sections that can be lost
- descriptions over the length agents accept, and how much room the whole skill list takes
- settings or features that some of its agents ignore

`sync` prints the serious ones. Sizes are estimates, and nothing is rewritten for you.

## Global instructions

Put your rules in `packs/<profile>/instructions/AGENTS.md` and `sync` copies them to every agent's global instructions file. Other `.md` files in that folder follow it in name order, and a line with only `@style.md` is replaced by that file, so Codex gets them too although it reads one file and follows no includes.

A line that names a file outside the pack, such as `@~/notes/global.md`, stays as it is: Claude Code follows it, the other agents see only the line. `skills-sync profile set-include ~/notes/global.md --enable` sends them the text. The [user guide](docs/user-guide.md#global-instructions) has the details.

The rules are conservative:

- No pack file means nothing is touched.
- An existing file that skills-sync did not write is backed up before the first managed copy replaces it, and `unlink` restores it.
- Deleting the pack files releases the managed copies on the next sync.
- `skills-sync list instructions` shows the files, their includes, and the size and target for each agent, and `--entities instructions` limits `sync`, `unlink` or `agents drift` to this surface.

## Commands and hooks

Write a command or hook once. Each adapter translates it into the agent's own format, or reports that it cannot.

```bash
skills-sync profile add-command review-pr --body "Review the staged diff and flag risky changes."
skills-sync profile add-hook pre-tool-check --event beforeTool --command "echo validating tool call"

# A hook script that only understands some agents' payloads can be limited to them
skills-sync profile add-hook guard --event beforeTool --condition "Bash|PowerShell" \
  --command "python guard.py" --agent claude --agent codex
```

Hooks merge into the `hooks` key of `~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.gemini/settings.json`, leaving the rest of each file and your own hooks alone.

## More commands

| Task | Command |
| --- | --- |
| Switch or create profiles | `skills-sync use work`, `skills-sync ls`, `skills-sync new client-x` |
| Compare two profiles | `skills-sync profile diff personal work` |
| See what a profile contains | `skills-sync profile show`, `skills-sync list skills --detail full` |
| See what agents have installed | `skills-sync agents inventory`, `skills-sync detect` |
| Move your setup to another computer | `skills-sync init --from <you>/agent-setup` ([guide](docs/user-guide.md#move-your-setup-to-another-computer)) |
| Back up or share a whole workspace | `skills-sync workspace export`, `skills-sync workspace diff` (see below) |
| Remove everything skills-sync installed | `skills-sync unlink` |
| Check Claude memory against your instructions | `skills-sync doctor --memory` |
| Browse interactively | `skills-sync shell` |

Profile mutations sync automatically. Pass `--no-sync` to batch several changes and sync once.

## Back up a workspace

`workspace export` writes the workspace config to one JSON manifest: the default profile, upstreams, and every profile with its pack (sources, MCP servers, commands, hooks, skill files and instructions). Output is deterministic, with sorted keys and identity-sorted lists, so exporting the same config twice gives identical bytes and a backup diff shows only real changes.

The lock (`skills-sync.lock.json`) is resolution state and is left out by default. Pass `--include-lock` to also export one pin per upstream ref (`upstream`, `ref`, `resolvedRevision`, `sourceIdentity`, `sourceDescriptor`) so pinned imports restore their exact revisions. Timestamps and content hashes are never exported.

```bash
skills-sync workspace export --output backup.json                  # config only
skills-sync workspace export --output backup.json --include-lock   # config and pinned revisions
skills-sync workspace diff --input backup.json                     # exit 1 if config differs, 2 if it fails
skills-sync workspace import --input backup.json --replace && skills-sync sync   # restore
```

An import is checked completely before it changes anything. Without `--replace` it only adds, and refuses when a profile or source of the same name exists. An export holds MCP `env` values as they are, and names the servers whose values look like secrets.

A manifest without a lock leaves the local lock untouched, and `sync` rebuilds whatever is missing: floating imports resolve to their ref's current head. `import` warns about each pinned import that has no lock pin, since its exact revision cannot be restored. `workspace diff` reports `Config Changed` and `Lock Changed` separately; a lock-only difference exits 0. Manifests exported with a full lock by older versions still import.

## Agent skill

[`skills/skills-sync/SKILL.md`](skills/skills-sync/SKILL.md) tells an agent when skills-sync fits a request and which commands to run.

Claude Code:

```text
/plugin marketplace add ryanreh99/skills-sync
/plugin install skills-sync@skills-sync
```

On Claude Code 2.1.275 or later one line does both: `/plugin install skills-sync --marketplace ryanreh99/skills-sync`.

Other agents: import it into your profile and sync it everywhere,

```bash
skills-sync profile add-skill --source ryanreh99/skills-sync --path skills/skills-sync
```

or copy the `skills/skills-sync` folder into the agent's skills directory (for example `~/.codex/skills`).

## Documentation

- [Command reference](https://github.com/ryanreh99/skills-sync/blob/main/docs/commands.md)
- [User guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md)
- [Agent integrations](https://github.com/ryanreh99/skills-sync/blob/main/docs/agent-integrations.md)
- [Changelog](https://github.com/ryanreh99/skills-sync/blob/main/docs/changelog.md)

## License

[MIT](LICENSE)
