# skills-sync

**One setup for all your coding agents.** Keep your skills, MCP servers, slash commands, hooks and global instructions in one place. skills-sync writes them into Codex, Claude Code, Cursor, GitHub Copilot CLI and Gemini CLI, each in its own format.

[![npm version](https://img.shields.io/npm/v/@ryanreh99/skills-sync?color=cb3837&logo=npm)](https://www.npmjs.com/package/@ryanreh99/skills-sync)
[![npm downloads](https://img.shields.io/npm/dw/@ryanreh99/skills-sync)](https://www.npmjs.com/package/@ryanreh99/skills-sync)
[![node](https://img.shields.io/node/v/@ryanreh99/skills-sync)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@ryanreh99/skills-sync)](https://github.com/ryanreh99/skills-sync/blob/main/LICENSE)

![One profile, written into the files of five agents](https://raw.githubusercontent.com/ryanreh99/skills-sync/main/docs/demo/overview.svg)

[Quick start](#quick-start) · [Plugin for Claude Code and Codex](#let-your-agent-do-it) · [What it syncs](#what-it-syncs) · [What you can do](#what-you-can-do) · [Your files are safe](#your-files-are-safe) · [Documentation](#documentation)

## Quick start

You need Node.js 20 or later.

```bash
npm install -g @ryanreh99/skills-sync
skills-sync init
```

Your setup is now a folder, `~/.skills-sync/workspace/packs/personal/`. It is called a profile, and everything below goes into it.

**One agent is set up already?** Take over its skills, commands and MCP servers. Every other agent on this computer gets them too.

```bash
skills-sync profile import-agent claude     # or codex, cursor, copilot, gemini
```

Hooks and `CLAUDE.md` are not taken over. Add them as [hooks](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#commands-and-hooks) and [instructions](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#global-instructions).

**Starting fresh?** Add an MCP server and a skill, and write the skill's steps in `skills/code-review/SKILL.md` in that folder. Then look at what would change, and sync.

```bash
skills-sync profile add-mcp aws-docs --url https://knowledge-mcp.global.api.aws --no-sync
skills-sync profile new-skill code-review --description "Finds bugs in a diff. Use before committing."
skills-sync sync --dry-run
skills-sync sync
```

![Copying a Claude Code setup into Codex, Cursor, Copilot CLI and Gemini CLI](https://raw.githubusercontent.com/ryanreh99/skills-sync/main/docs/demo/sync-everywhere.svg)

Changed your mind? `skills-sync unlink` takes out everything it installed. It does not put back skills and commands you took over from an agent: copy those from `~/.skills-sync/workspace/backups/`.

## Let your agent do it

The plugin teaches an agent when skills-sync fits and which commands to run. Then ask for what you want: "copy my Claude Code skills into Codex", or "do my agents still match?" The agent runs the npm package from the quick start, so you need Node.js here too.

**Claude Code**

```text
/plugin marketplace add ryanreh99/skills-sync
/plugin install skills-sync@skills-sync
```

**Codex**

```bash
codex plugin marketplace add ryanreh99/skills-sync --sparse .agents --sparse skills
codex plugin add skills-sync@skills-sync
```

`--sparse` downloads only the plugin, not the whole repository. In the Codex app, you can do the second step under **Plugins**. Start a new chat afterwards.

**All your agents at once**, as a skill in your profile instead of a plugin:

```bash
skills-sync profile add-skill --source ryanreh99/skills-sync --path skills/skills-sync
```

## What it syncs

| | Codex | Claude Code | Cursor | Copilot CLI | Gemini CLI |
| --- | :---: | :---: | :---: | :---: | :---: |
| Skills | ✅ | ✅ | ✅ | ✅ | ✅ |
| MCP servers | ✅ | ✅ | ✅ | ✅ | ✅ |
| Slash commands | ✅ as skills | ✅ | ✅ | – | ✅ |
| Hooks | ✅ ¹ | ✅ | – | – | ✅ |
| Global instructions | ✅ | ✅ | – ² | ✅ | ✅ |

¹ Codex runs a new or changed hook only after you trust it with `/hooks`; `sync` tells you which. ² Cursor keeps global rules in its settings screen, not in a file.

Where an agent cannot take something, skills-sync leaves it out instead of writing a file the agent would ignore. `skills-sync agents drift --dry-run` lists what each agent did not get.

## What you can do

| You want to | Command |
| --- | --- |
| Import a skill from a git repository | `skills-sync profile add-skill --source anthropics/skills --path skills/pdf` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#import-skills)) |
| Send a skill only to some agents | `skills-sync profile set-skill release-notes --agents claude,codex` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#choose-who-gets-what)) |
| Make a skill run only when you ask (Gemini CLI cannot) | `skills-sync profile set-skill deploy --manual` |
| Keep a key out of your files | `--header 'Authorization: Bearer ${GH_TOKEN}'` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#mcp-servers-that-need-a-login)) |
| Give every agent the same rules | Write `instructions/AGENTS.md` in your profile ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#global-instructions)) |
| Write a command or hook once | `skills-sync profile add-command`, `skills-sync profile add-hook` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#commands-and-hooks)) |
| Set up another computer | `skills-sync init --from <you>/agent-setup`, instead of plain `init` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#move-your-setup-to-another-computer)) |
| Keep a backup up to date by itself | `skills-sync workspace backup --output <file> --push` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#back-up-a-workspace)) |
| Stop syncing an agent you no longer use | `skills-sync unlink --agents cursor` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#start)) |
| See whether an agent has drifted | `skills-sync agents drift --dry-run` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#keep-agents-in-line)) |
| Find skills that will not load, or are too long | `skills-sync doctor --skills` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#check-your-skills)) |
| Keep separate setups for work and home | `skills-sync new work`, `skills-sync use work`, then `skills-sync sync` ([guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md#profiles)) |

The `profile` commands in this table change your agents right away. Add `--no-sync` to wait for the next `sync`. `skills-sync` alone opens an interactive screen for all of this.

## Your files are safe

- **What is yours stays.** Skills, commands and settings you already have in an agent are left alone. A skill or command of yours wins over one with the same name in the profile. For an MCP server with the same name, the profile's address and command win, and `unlink` puts yours back.
- **Backups come first.** An instructions file you already have is saved before it is replaced, and `unlink` puts it back. A synced skill, command or instructions file that you edited is saved before the profile's version returns.
- **All or nothing.** A sync that fails or is stopped halfway puts every file, link and setting back.
- **You can look first.** `sync --dry-run` lists every change by name.

![A hand-edited CLAUDE.md is found, backed up and restored](https://raw.githubusercontent.com/ryanreh99/skills-sync/main/docs/demo/drift-repair.svg)

## Good to know

- It manages your **personal** setup, in folders such as `~/.claude` and `~/.codex`. Files inside a project, such as its own `AGENTS.md`, are not touched.
- Skills imported from git stay at the exact version you imported until you run `profile refresh`. They are not checked for harmful content, so read a skill before you import it.
- With only one agent, you do not need this. Its own settings are simpler.
- Releases are tested on Windows and Linux. macOS is supported but not tested before each release, so please [report](https://github.com/ryanreh99/skills-sync/issues) what does not work.

## Documentation

- [User guide](https://github.com/ryanreh99/skills-sync/blob/main/docs/user-guide.md): every task, step by step
- [Commands](https://github.com/ryanreh99/skills-sync/blob/main/docs/commands.md): every command, option and exit code
- [Changelog](https://github.com/ryanreh99/skills-sync/blob/main/docs/changelog.md)
- [All pages](https://github.com/ryanreh99/skills-sync/blob/main/docs/README.md), including how it works inside and how to contribute

## License

[MIT](https://github.com/ryanreh99/skills-sync/blob/main/LICENSE)
