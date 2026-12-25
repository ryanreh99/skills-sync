# User Guide

`skills-sync` manages profile-scoped skills and MCP servers across Codex, Claude Code, Cursor, Copilot, and Gemini.

The normal workflow is:

1. register or reference an external source
2. attach skills to a profile
3. run `skills-sync sync`
4. inspect, refresh, or reconcile later

## Initialize a Workspace

```bash
skills-sync init --seed
skills-sync use personal
skills-sync sync
```

Check the current environment:

```bash
skills-sync profile show
skills-sync list skills --detail full
skills-sync list mcps
skills-sync doctor
```

## Bring In What An Agent Already Has

```bash
skills-sync profile import-agent claude --dry-run
skills-sync profile import-agent claude
skills-sync profile import-agent codex --skills notes,review --mcp github
```

The command lists the skills, command files and MCP servers that you gave one agent and the profile does not have. It asks which ones to import, copies them into the profile's pack and syncs, so every other agent gets them. Outside a terminal, name them with `--skills`, `--commands` and `--mcp`, or pass `--all`.

- What skills-sync placed, and what came with the agent, is not listed. Links, and commands with settings the profile cannot hold, are listed with the reason they stay where they are
- The originals of imported skills and commands move to `workspace/backups/agent-import-<timestamp>/`, and the agent gets the profile's version in their place. The command prints each path. `unlink` does not bring them back, so copy one from there if you need it
- If the import or its sync fails, everything is put back as it was
- An MCP server with a token or password written into its settings reaches every agent with it. The command names such servers. `profile set-mcp <server> --agents <ids>` limits one

## Move Your Setup To Another Computer

The workspace folder can be a git repository. Commit it, push it, and restore it elsewhere:

```bash
# in ~/.skills-sync/workspace on this computer
git init; skills-sync init; git add .; git commit -m "My agent setup"
gh repo create agent-setup --private --source . --push

# on the other computer
skills-sync init --from <you>/agent-setup
```

Any git address works in place of `<you>/agent-setup`, and so does a folder. Later, `git pull` in the workspace and `skills-sync sync` bring in new changes.

- The restore shows the commands of every hook and MCP server, and the files on that computer that the instructions name, and asks before it installs them. Without a terminal, add `--yes`
- `skills-sync init` writes a `.gitignore` that leaves out what belongs to one computer, and a `.gitattributes` that keeps line endings as they are. It also names MCP servers with what looks like a plain secret. Write [`${NAME}`](#mcp-servers-that-need-a-login) for those values before you push
- A source that is a local folder is not part of the workspace. The restore names those that the other computer does not have. Copy them there, then run `skills-sync sync`
- If your dotfiles repository has the workspace in a subfolder, clone it and pass that folder to `--from`

## Import Skills Natively

Register an upstream explicitly:

```bash
skills-sync upstream add anthropic --source anthropics/skills
skills-sync list upstream-content --upstream anthropic
skills-sync profile add-skill personal --upstream anthropic --path skills/frontend-design
```

Or import directly from an ad hoc source:

```bash
skills-sync profile add-skill personal \
  --source https://github.com/openai/skills/tree/main/skills/.curated \
  --upstream-id openai_curated \
  --all
```

Local path sources are first-class too:

```bash
skills-sync profile add-skill personal \
  --source ./team-skills \
  --provider local-path \
  --all
```

## Imported Source Behavior

Imported sources are accepted without a separate review step.

- there is no `workspace/source-policy.json`
- `sync` builds and applies directly; there is no separate sync-gate phase
- `workspace/skills-sync.lock.json` records source identity, normalized source descriptors, resolved revisions, content digests and projection metadata
- `workspace/skills-sync.manifest.json` records the exported workspace shape and currently uses schema version `2`

## Discover Skills

Search discoverable and installed content:

```bash
skills-sync search skills --query design --scope discoverable
skills-sync search skills --query notebook --profile personal --scope installed
skills-sync search skills --query skill --profile personal --scope all --format json
```

Inspect source content before attaching:

```bash
skills-sync list upstream-content --upstream anthropic --verbose
skills-sync list upstream-content --source ./team-skills --provider local-path --format json
```

## Capability Handling Across Agents

`skills-sync` manages full skill directories, not just `SKILL.md`.

- optional files such as scripts, helpers, references, assets, and frontmatter are preserved
- agents can consume different subsets of the same skill
- if an agent ignores an optional capability, that does not block import, sync, or refresh
- unsupported skill features are surfaced through inventory, `profile inspect`, `doctor`, and `agents drift`

The baseline portable unit is still the instruction content in `SKILL.md`, but the full directory remains the managed artifact.

Use these commands to inspect that state:

```bash
skills-sync list skills --detail full
skills-sync profile inspect personal
skills-sync agents drift --dry-run
```

Capability mismatches are surfaced as warnings or metadata. They do not block import, sync, or refresh on their own.

## Refresh Imported Skills

Preview changes:

```bash
skills-sync profile inspect personal --check
skills-sync profile refresh personal --dry-run
```

Both compare file contents, so a skill counts as changed only when its own files differ. A refresh moves all skills from one upstream ref together, and holds them at the current revision if one of them no longer exists there.

If the branch or tag itself is gone from the repository, the refresh reports an error that names it. The installed skills stay at their pinned commit; a missing ref is never replaced by the default branch.

An imported skill may contain symlinks only to files inside its own folder. One that links to anything else is refused, because agents would read the target as part of the skill.

Refresh one source and sync:

```bash
skills-sync profile refresh personal --upstream anthropic
```

Imported-source state is stored in `workspace/skills-sync.lock.json`.
The lockfile records source identity, normalized source descriptors, resolved revisions, content digests and projection metadata. It says nothing about one computer or one sync, so it belongs in git with the rest of the workspace.
The current lockfile schema version is `3`.
These commands sync automatically unless you pass `--no-sync`: `profile add-skill`, `profile remove-skill`, `profile add-mcp`, `profile remove-mcp`, `profile refresh`, and `profile import`.

## Remove Skills Cleanly

```bash
skills-sync profile remove-skill personal --upstream anthropic --path skills/frontend-design --yes
skills-sync profile remove-skill personal --upstream team_skills --all --prune-upstream --yes
```

Use `unlink --entities ...` when you only want to remove one managed surface while keeping the rest in place.

## Profiles and Skill Authoring

Create or clone profiles:

```bash
skills-sync new work
skills-sync profile clone personal work
skills-sync profile diff personal work --format json
```

Scaffold a new local skill:

```bash
skills-sync profile new-skill review-helper --profile personal --description "Reviews a diff for bugs. Use before committing." --include-scripts
```

The new `SKILL.md` always has a `name` and a `description`, because Codex and Gemini CLI skip a skill without them.

## Choosing Which Agents Get A Skill Or MCP Server

```bash
skills-sync profile set-skill review-helper --agents claude,codex
skills-sync profile set-skill deploy --manual
skills-sync profile set-skill old-helper --disable
skills-sync profile set-mcp github --agents claude
```

- `--disable` keeps the entry in the profile and sends it to no agent. `--enable` undoes it
- `--agents` limits an entry to the named agents. `--all-agents` undoes it
- `--manual` makes a skill run only when you ask for it, and `--auto` lets agents start it whatever the skill says. `--default-invocation` follows the skill's own setting
- A skill can be named in full (`custom/close`) or by its last part when only one skill has it

Skill settings live in the pack's `skills.json`, apart from the skills, so imported skills are not modified. Server settings are the `enabled` and `targets` fields in `mcp/servers.json`. A profile that extends another can override either. Exports carry both.

## MCP Servers That Need A Login

Name an environment variable instead of writing the secret. Each agent then reads it when it starts the server.

```bash
skills-sync profile add-mcp github --url https://api.githubcopilot.com/mcp/ --header 'Authorization: Bearer ${GH_TOKEN}'
skills-sync profile add-mcp search --command npx --arg search-server --env 'SEARCH_KEY=${SEARCH_KEY}' MODE=fast
```

- `${NAME}` works in headers, `env` values, arguments and the address. `${NAME:-default}` adds a value for when the variable is not set
- Use single quotes. Inside double quotes your shell puts the value, or nothing, in its place
- `--header` can be repeated
- The variable must be set where the agent starts, for example in your shell profile or the system's settings

Every agent has its own way to read a variable, and `sync` writes that. Where an agent has none, the server is left out of that agent, and `sync`, `agents drift` and `doctor` say why.

| In the profile | Claude Code, Copilot CLI, Gemini CLI | Cursor | Codex |
| --- | --- | --- | --- |
| Header `Authorization: Bearer ${NAME}` | as written | `Bearer ${env:NAME}` | `bearer_token_env_var` |
| Header that is only `${NAME}` | as written | `${env:NAME}` | `env_http_headers` |
| Header with other text around `${NAME}` | as written | `${env:NAME}` | left out |
| `env` value `NAME=${NAME}` | as written | `${env:NAME}` | `env_vars` |
| `env` value `OTHER=${NAME}` | as written | `${env:NAME}` | left out |
| `${NAME}` in an argument or the address | as written | `${env:NAME}` | left out |
| `${NAME:-default}` | as written | left out | left out |

- If the server's own `env` sets a variable to plain text, a reference to it in the arguments is passed on unchanged to every agent. Programs such as `mcp-remote` fill it in themselves
- Codex reaches servers by streamable HTTP only, so a server with `--transport sse` is left out of Codex
- Claude Code reads a few credential variables, such as `ANTHROPIC_API_KEY` and `NPM_TOKEN`, as empty in headers and addresses. Copy the value into a variable with a name of your own
- A secret written as plain text still works. It is stored in the profile's `mcp/servers.json`, goes to every agent the server is for, and is shown as `***` in every listing

`agents drift --adopt <server>` copies a server from an agent into the profile, with its headers and transport, and turns that agent's way of naming a variable into `${NAME}`. A server with a setting that a profile cannot hold, such as `cwd`, is not copied and stays as it is; the message names the setting.

## Global Instructions

`sync` assembles the `.md` files in the pack's `instructions/` folder and copies the result to each agent's global instructions file. `skills-sync list instructions` shows the files, the lines that include another file, and the size for each agent.

- `AGENTS.md` comes first, then the others in name order, with a blank line between them. Blank and hidden files and subfolders are left out
- In a profile that extends another, a file replaces the parent's file of the same name, and the parent's other files are inherited. To add to the parent's rules, give the new file its own name

**Includes.** A line that holds only `@path/to/file.md` includes that file. Write a space in a path as `\ `. Lines in fenced code or HTML comments, and `@path` inside a sentence, are left alone.

| The line names | What agents get |
| --- | --- |
| a file in the pack: `@style.md`, `@parts/git.md` | Its text, in place of the line. The path starts at the file that has the line, and would break in the agent's own folder |
| a file outside the pack: `@~/notes/global.md`, `@C:/notes/global.md` | The line. Claude Code reads the file itself in every session. The other agents do not follow such a line |
| the same, after `profile set-include` | Its text for the agents that do not follow the line. Claude Code keeps the line, so nothing reaches it twice |

```bash
skills-sync profile set-include ~/notes/global.md --enable
skills-sync profile set-include ~/notes/global.md --disable
```

- An enabled file is read again by each `sync`, and `agents drift` reports agents that have an older text. Lines in it that name other files are not followed until you enable those paths too
- Enabled paths are kept in the pack's `instructions/includes.json`, which exports leave out, so a profile from somebody else cannot make `sync` copy your files. Enable them again after an import. Claude Code follows such a line in any profile, so read an imported profile's instructions first
- A file that is included is not added a second time in name order. Put files that are only included in a subfolder
- `sync` stops before it changes anything when an included file is missing, when files include each other in a circle, or when a relative path leaves the pack, and names the file and line. To leave a relative path of your agent's own folder to the agent, write it in full: `@~/.claude/extra.md`

## Your Own Files In Agent Folders

`sync` installs skills and commands one by one into the agent's real folder and leaves everything else in it alone.

- A skill or command of yours with the same name as one in the profile stays, and that agent does not get the profile's. `sync`, `doctor` and `agents drift` say so. Rename yours to get both
- An agent's skills folder that is itself a link to somewhere else is not written to. `sync` names it and goes on with the other agents
- A synced skill edited in place is saved to `workspace/backups/agent-edits-<timestamp>/<agent>/` before the profile's version returns. Edit the skill in the pack or in its source to keep a change
- An edited command file is saved beside the original as `<file>.skills-sync-backup-<timestamp>`
- If your profile and an agent's config define the same MCP server, the profile decides its command, arguments, environment, address and headers. Your other settings for it, such as timeouts, tool lists and approvals, and your headers when the profile has none, stay as long as both entries start the same command or reach the same address. `unlink` puts your version back
- A server of yours that `sync` cannot read in full is never replaced. `sync` and `agents drift` name it
- An MCP server edited in the agent's config is put back by the next `sync`, which names it. Change it with `profile add-mcp`
- `sync --dry-run` lists every one of these before anything happens. A `sync` that fails or is stopped halfway puts everything back

## Checking Skills

```bash
skills-sync doctor --skills
skills-sync doctor --skills --format json
```

The check covers the profile that was synced last and exits 1 when a skill has a problem that keeps an agent from loading it. Token counts are estimated at four bytes per token. The limits come from each agent's documentation: Claude Code keeps the first 5,000 tokens of a skill after it summarizes a chat, cuts a description at 1,536 characters and gives the skill list 1% of its context. Copilot CLI and the Agent Skills standard allow 1,024 characters per description. Codex CLI 0.176 and later choose skills by name alone unless `omit_skill_descriptions = false` is set under `[features]`.

## Workspace Manifests

Export the current workspace config (deterministic, lock left out):

```bash
skills-sync workspace export
skills-sync workspace export --include-lock   # also carry pinned revisions
```

Compare manifest vs live state (exit 1 when config differs; a lock-only difference exits 0):

```bash
skills-sync workspace diff --format json
```

Restore from a manifest file:

```bash
skills-sync workspace import --input backup.json --replace
skills-sync sync
```

Reconcile from a manifest:

```bash
skills-sync workspace sync --dry-run
skills-sync workspace sync
```

## Workspace State And Files

Important workspace files:

- `workspace/upstreams.json`: registered upstreams and their normalized source descriptors
- `workspace/profiles/<name>.json`: profile metadata, including pack location and inheritance settings
- `workspace/packs/<profile>/sources.json`: imported skill bindings for a profile
- `workspace/packs/<profile>/mcp/servers.json`: MCP servers defined for a profile
- `workspace/skills-sync.lock.json`: resolved imported-source state, revisions, content digests and projection metadata
- `workspace/skills-sync.manifest.json`: exported workspace config for restore or reconcile workflows, plus lock pins when exported with `--include-lock`
- `workspace/state/active-profile.json`: current synced runtime state used by `unlink` and drift checks
- `workspace/packs/<profile>/instructions/includes.json`: files outside the pack whose text is sent to agents, written by `profile set-include`
- `workspace/packs/<profile>/skills.json`: which agents get which skill, written by `profile set-skill`
- `workspace/backups/`: skills and commands that were edited inside an agent's folder, saved before `sync` replaced them, and the originals that `profile import-agent` took over

## Interactive Shell

Run `skills-sync` with no arguments to open shell mode.
Shell mode requires a capable TTY terminal and uses a full-screen interface with:

- an `Explorer` pane on the left grouped into expandable `Setup`, `Profiles`, `Skills`, `MCPs`, `Upstreams`, and `Agents` branches
- a `Transcript` pane on the right that keeps the running shell session output
- a hidden prompt that opens only when you need a raw command or a filter/search query
- a minimal footer that changes with the active pane

When `stdin`/`stdout` are not interactive TTYs, use normal CLI commands directly instead of shell mode.

Inside shell mode:

- `skills`, `mcps`, `upstreams`, `agents`, `profiles`, and `search` jump to the main explorer groups
- `list` jumps to the main skills listing group
- `:profile <name>` sets shell profile context
- `Tab` switches between `Explorer` and `Transcript`
- `Enter` or `Right` expands the selected explorer branch or runs the selected action
- `:` opens the raw command prompt
- `/` filters the `Explorer` or searches the `Transcript`
- `Space` starts or clears transcript selection
- `y` copies the current transcript selection or block, and `Ctrl+Y` copies the full transcript
- `workspace` commands still work from the raw `:` prompt, but they are no longer shown in the explorer tree
- `exit` closes shell mode

Example:

```text
 skills-sync | profile personal | ready | Active: Explorer
+---------------------------+---------------------------------+
| Explorer                  | Transcript                      |
| v Setup                   | [shell] Explorer-first shell    |
|   > Init                  | [shell] Profile context:        |
| > Explore                 | personal                        |
+---------------------------+---------------------------------+
| Enter expand/run | : command | / filter | Tab transcript   |
```

## Migration Notes

- the canonical lockfile is now `workspace/skills-sync.lock.json`
- the current lockfile schema version is `3`
- upstreams, profile docs, and source docs are schema-versioned
- workspace manifests live at `workspace/skills-sync.manifest.json`
- the current workspace manifest schema version is `2`
