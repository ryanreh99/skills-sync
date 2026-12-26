---
name: skills-sync
description: Keeps one set of agent skills, MCP servers, slash commands, hooks and global instructions (AGENTS.md, CLAUDE.md, GEMINI.md) in sync across Claude Code, Codex, Cursor, GitHub Copilot CLI and Gemini CLI using the skills-sync CLI (npm package @ryanreh99/skills-sync). Use when the user wants to share or reuse skills or MCP servers between coding agents, copy a Claude Code setup into Codex (or the reverse), keep CLAUDE.md and AGENTS.md aligned, stop agent configs drifting apart, switch between agents without losing their setup, or reproduce the same agent setup on a new machine.
---

# skills-sync

skills-sync keeps one profile in a local workspace (`~/.skills-sync/workspace`) and projects it into each installed agent in that agent's native format: MCP servers as TOML for Codex and JSON for Claude Code, commands as Markdown or TOML files, global instructions as `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` or `copilot-instructions.md`. It reports surfaces an agent cannot read instead of guessing, and detects hand edits that make an agent drift from the profile.

## When to use

- The user runs two or more of Claude Code, Codex, Cursor, Copilot CLI or Gemini CLI and wants the same skills, MCP servers, commands, hooks or global instructions in each.
- Agent configs have drifted apart and the user wants to see or repair the differences.
- The user is moving to another agent, or alternating between agents, and wants to keep the setup.
- The user is setting up a new machine and wants the same agent configuration as before.

## When not to use

- Only one agent is in use. Its own config files are simpler.
- The rules are project-scoped and already live in a repository `AGENTS.md`. skills-sync manages user-level (global) configuration, not per-repository files.

## Install

Try it without installing (Node.js 20 or later):

```bash
npx @ryanreh99/skills-sync detect
```

Install globally:

```bash
npm install -g @ryanreh99/skills-sync
```

The package name is scoped; the installed command is `skills-sync`.

## Core workflow

```bash
skills-sync init                                   # create ~/.skills-sync/workspace
skills-sync detect                                 # which agents are installed
skills-sync profile new-skill code-review --description "Reviews a diff for bugs. Use before committing."
skills-sync profile add-skill --source anthropics/skills --path skills/frontend-design   # or import one
skills-sync profile add-mcp github --url https://api.githubcopilot.com/mcp/ --header 'Authorization: Bearer ${GH_TOKEN}'
skills-sync sync --dry-run                         # preview every change
skills-sync sync                                   # project into every installed agent
skills-sync agents drift --dry-run                 # report drift; exits 1 on missing or changed entries
```

Exit code 1 means that a command found something, 2 that it failed.

- An agent that is already set up by hand: `skills-sync profile import-agent claude --dry-run` lists its skills, commands and MCP servers that the profile lacks. Then name them with `--skills`, `--commands` and `--mcp`, or pass `--all`. Ask the user which ones first.

- Global instructions: put them in `~/.skills-sync/workspace/packs/<profile>/instructions/AGENTS.md`, or split them over more `.md` files there, then run `skills-sync sync`. An existing instructions file that skills-sync did not write is backed up first.
- Commands and hooks: `skills-sync profile add-command <name> --body "<prompt>"` and `skills-sync profile add-hook <name> --event beforeTool --command "<shell command>"`.
- Profile mutations (`add-skill`, `add-mcp`, `add-command`, `add-hook` and their `remove-` forms) sync automatically unless `--no-sync` is passed.
- New machine: when the workspace folder is pushed to a git repository, `skills-sync init --from <repository>` restores it there. It lists the commands that hooks and MCP servers run. Show the user that list, and pass `--yes` only after they agree.
- Backup file: `skills-sync workspace export` writes the workspace config to `workspace/skills-sync.manifest.json` (deterministic, lock left out; add `--include-lock` to carry pinned revisions); on the other machine, `skills-sync workspace import --input <path> --replace` then `skills-sync sync`. `skills-sync workspace diff --input <path>` exits 1 only when config differs.
- MCP servers with a login: name an environment variable, in single quotes, such as `--header 'Authorization: Bearer ${GH_TOKEN}'` or `--env 'KEY=${KEY}'`. Never write the secret itself.
- Choose who gets what: `skills-sync profile set-skill <name> --agents claude,codex`, `--disable`, or `--manual` (runs only when the user asks). `skills-sync profile set-mcp` takes `--agents` and `--disable`.
- Check skills: `skills-sync doctor --skills` reports skills that will not load, or are so long that Claude Code drops their last sections.
- Edit a skill in the pack or its source, never in an agent's folder: the next sync replaces it there and saves the edit under `workspace/backups/`.
- Keep a backup by itself: `skills-sync workspace backup --output <file> --push` updates one file after every sync, and commits and pushes it when it is in a git repository. Ask the user before turning on `--push`.
- An agent the user no longer uses: `skills-sync unlink --agents <id>` removes the profile from it and leaves it out of later syncs. `skills-sync sync --agents <id>` brings it back.
- When `sync` or `doctor` says that Codex does not run a hook, tell the user. Only they can trust it, with `/hooks` in the Codex CLI.
- Undo: `skills-sync unlink` removes everything skills-sync installed and restores instruction files it replaced.

Run `skills-sync help` or see the command reference at https://github.com/ryanreh99/skills-sync/blob/main/docs/commands.md for every flag.
