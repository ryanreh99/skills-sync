# Agent integrations

One JSON file per agent, `src/assets/integrations/agents/<id>.json`, describes where the agent keeps its files, in which formats, and what it supports. One projector, `src/infra/internal/agent-projector.js`, works from these files for every agent.

A file has seven sections: `config` and `detection` for skills-sync itself, and `skills`, `commands`, `mcp`, `hooks` and `instructions` for what the agent gets. [`cursor.json`](../src/assets/integrations/agents/cursor.json) is a good one to read first.

Every key is required and nothing fills in a missing one, so a file says all there is to know. The schema is `src/assets/contracts/runtime/agent-integration.schema.json`, and a unit test checks every file against it.

## Conservative Support Matrix

`skills-sync` only projects commands and hooks where the agent has a documented user-level surface that matches the normalized model closely enough for honest translation.

| Agent | Commands | Hooks | Notes |
| --- | --- | --- | --- |
| Codex | yes | yes | Commands are projected as skill-backed slash commands. Shell hooks merge into the `hooks` key of `~/.codex/hooks.json` (Claude-shaped `PreToolUse`/`PostToolUse`/`SessionStart`/`SessionEnd`/`UserPromptSubmit`/`Stop` groups). Codex has no `Notification` event, runs hooks without `cwd`/`env`, and skips new or changed user hooks until they are trusted with `/hooks` in the Codex CLI. `codex-hook-trust.js` finds those by the hashes in `~/.codex/config.toml`. |
| Claude Code | yes | yes | Commands render as markdown files with frontmatter. Hooks merge into the `hooks` key of `~/.claude/settings.json`. The only agent with `onFailure`, which lets a guard fail closed. |
| Cursor | yes | no | Commands render as markdown files. Cursor documents `~/.cursor/hooks.json`, but its event model differs from the normalized one and user-level loading is unreliable in the Cursor CLI, so hooks stay unsupported for now. |
| Gemini CLI | yes | yes | Commands render as TOML files. Hooks merge into the shared JSON settings file. |
| GitHub Copilot | no | no | Its custom instructions and hooks for one repository are not part of a personal setup. |

Unsupported or partial cases stay visible in `agents inventory`, `agents drift`, and sync diagnostics instead of being silently flattened away.

### Global Instructions

The `instructions` section maps the text assembled from the pack's optional `instructions/*.md` to the agent's documented user-level instructions file. Only agents with a documented global file location are marked `markdown-file`.

| Agent | Instructions target | A line `@/full/path.md` in that file |
| --- | --- | --- |
| Codex | `~/.codex/AGENTS.md` | plain text |
| Claude Code | `~/.claude/CLAUDE.md` | followed, also for `~/` paths, up to four files deep |
| Gemini CLI | `~/.gemini/GEMINI.md` | refused outside the folders it allows; `~/` is not expanded |
| GitHub Copilot | `~/.copilot/copilot-instructions.md` | not loaded, and neither are `~/` paths |
| Cursor | unsupported | |

Relative includes start at the file that has the line in all of them, so `sync` puts the text of a file in the pack in place of its line before it copies. The full-path column decides `instructions.followsIncludes`.

Sources: [Claude Code](https://code.claude.com/docs/en/memory#import-additional-files), [Gemini CLI](https://geminicli.com/docs/reference/memport/), [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions), [Codex](https://learn.chatgpt.com/docs/agent-configuration/agents-md).

## Field Guide

| Key | Purpose |
| --- | --- |
| `id` | Stable agent id, used in code, state and `--agents`. The file has the same name. |
| `name` | Label for CLI text and JSON output. |
| `config.order` | Position in every list. Lower comes first. |
| `config.projectionVersion` | Raise it when the projector writes something different for this agent, so that `agents drift` names what is stale. |
| `detection.targets.<os>.homeDir` | The agent's own home directory (for example `$HOME/.codex`). `sync` skips the agent unless skills-sync already manages it or this directory holds a file the agent wrote. Use `$HOME` or `%USERPROFILE%` so test and demo sandboxes can redirect it. |
| `skills.internalDir`, `commands.internalDir`, `mcp.internalConfig`, `hooks.internalConfig` | Place in the generated runtime, below `~/.skills-sync/internal/`. |
| `skills.targets.<os>.dir` | The agent's skills folder. |
| `skills.support.nestedDiscovery` | `true` if the agent finds a skill in a nested folder such as `vendor/skill`. With `false` it gets a flat `vendor__...` name instead. |
| `skills.support.manualOnly` | How the agent is told to run a skill only when the user asks: `frontmatter` (`disable-model-invocation` in `SKILL.md`), `openai-yaml` (`agents/openai.yaml`) or `none`. |
| `skills.support.*` | Which parts of a skill the agent reads. The others are left out of its copy, and reported. |
| `commands.targets.<os>.dir` | The agent's commands folder. |
| `commands.kind` | How a command is written: `markdown-files`, `toml-files`, `skills-backed` or `unsupported`. |
| `commands.support.*` | Which of `description`, `args` and `tags` the format holds; the others are reported as lost. `frontmatter` says whether a markdown command has a header. |
| `mcp.targets.<os>.config` | The agent's MCP config file. |
| `mcp.kind` | How a server is written: `json-mcpServers`, `claude-json-type`, `json-command-url`, `copilot-json-type` or `toml-managed-block`. |
| `mcp.hasNonMcpConfig` | Whether that file also holds settings other than MCP servers. `detect` shows it. The generated runtime config holds the profile's MCP servers only. |
| `mcp.support.transports.*`, `auth.*`, `capabilities.*`, `advanced.*`, `config.*` | What the agent can do with a server. A server that needs a transport, header or config field marked `false` stops the build. |
| `mcp.support.config.mergeStrategy` | `managed-block` when the format needs a section of its own in the file, otherwise `replace`. |
| `hooks.targets.<os>.config` | The agent's hook config file. |
| `hooks.kind` | `json-hooks` or `unsupported`. |
| `hooks.hasNonHookConfig` | Whether that file also holds settings other than hooks. Only the managed hook groups in it are replaced. |
| `hooks.support.actions.*`, `events.*`, `config.*` | Which hook actions, events and options the agent has, for `agents inventory`. The rules for translating a hook are in `hook-config.js`. |
| `instructions.kind` | `markdown-file` or `unsupported`. |
| `instructions.targets.<os>.file` | The agent's global instructions file. The text assembled from the pack's `instructions/*.md` is copied there. Left out when unsupported. |
| `instructions.followsIncludes` | `true` if the agent reads the file that a line `@/full/path.md` names, wherever that file is. Other agents get the text of the files enabled with `profile set-include`. |
| `notes` | Shown in `agents inventory --format json`. No runtime behavior. |

## Capability Model

The integration matrices are used in four concrete places:

- skill projection strips unsupported optional skill content such as `scripts/`, `assets/`, `references/`, `helpers/`, or `SKILL.md` frontmatter
- command projection emits agent-native command files or skill-backed command directories and records lossy metadata drops
- hook projection emits agent-native hook config only where the integration says hooks are supported and records unsupported or lossy cases
- MCP projection leaves a server out of an agent that has no way to fill in a `${NAME}` reference the server needs, and says so
- MCP projection and doctor validation reject agent projections that require unsupported transport or config features for the current profile MCP manifest and `mcp.kind`

The `kind` fields choose how a file is written and read. The support maps only say what the agent does with it.

## Changing Or Adding An Agent

1. Change or add `src/assets/integrations/agents/<id>.json`. Set `support` conservatively, from the agent's documented behavior.
2. A format that no agent has yet needs an entry in `COMMAND_FORMATS` (`commands.js`), `MCP_FORMATS` (`mcp-agent-format.js`) or `AGENT_HOOK_EVENTS` (`hook-config.js`), all in `src/infra/internal/`.
3. Run `npm run build` and `npm test`.

## What To Check

- `sync` writes runtime projections to `~/.skills-sync/internal/.<agent>/`.
- `sync` links skills one by one into the agent's skills folder, puts commands in its commands folder and merges hooks into its hook config, where supported.
- MCP config is written in the agent's native shape.
- `agents inventory` detects the installed skills, commands, hooks, and MCP servers cleanly.
- `agents drift --dry-run` only reports real drift, skipped unsupported surfaces, and honest lossy translations.
- `doctor` passes.
