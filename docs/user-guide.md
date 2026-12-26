# User guide

Each section is one task. For every option of a command, see [Commands](commands.md).

**Set up**
[Four words](#four-words) · [Start](#start) · [Bring in what an agent already has](#bring-in-what-an-agent-already-has) · [Move your setup to another computer](#move-your-setup-to-another-computer)

**What your agents get**
[Write your own skills](#write-your-own-skills) · [Import skills](#import-skills) · [Update imported skills](#update-imported-skills) · [Remove skills](#remove-skills) · [Choose who gets what](#choose-who-gets-what) · [MCP servers that need a login](#mcp-servers-that-need-a-login) · [Commands and hooks](#commands-and-hooks) · [Global instructions](#global-instructions)

**Look after it**
[Keep agents in line](#keep-agents-in-line) · [Your own files in agent folders](#your-own-files-in-agent-folders) · [Check your skills](#check-your-skills) · [Profiles](#profiles) · [Back up a workspace](#back-up-a-workspace) · [Interactive screen](#interactive-screen) · [Where things are](#where-things-are)

## Four words

- The **workspace** is the folder that holds everything you write: `~/.skills-sync/workspace`.
- A **profile** is one setup, such as `personal` or `work`. One of them is the default.
- A **pack** is the profile's folder, `workspace/packs/<profile>/`, with its skills, MCP servers, commands, hooks and instructions.
- An **upstream** is a git repository or folder that you import skills from.

`skills-sync sync` writes the default profile into every agent that is installed.

## Start

```bash
skills-sync init            # an empty workspace with the profile 'personal'
skills-sync sync --dry-run  # what would change, by name
skills-sync sync
```

`init --seed` starts with an example profile instead: a few skills from public repositories and some MCP servers. A workspace that is already there moves to `~/.skills-sync/workspace.backup`; using `--seed` again deletes that backup.

`sync` skips agents that are not installed and names them. `sync --agents cursor` includes one anyway.

Do you no longer use one of them? `skills-sync unlink --agents cursor` takes the profile out of it, and later syncs on this computer leave it out. `sync --agents cursor` brings it back.

`skills-sync unlink` takes out everything skills-sync installed, and puts back the instruction files and MCP servers it had replaced. Skills in the agents' folders are links into `~/.skills-sync/internal`, so run `unlink` before you delete `~/.skills-sync`.

## Bring in what an agent already has

```bash
skills-sync profile import-agent claude --dry-run
skills-sync profile import-agent claude
skills-sync profile import-agent codex --skills notes,review --mcp github
```

This lists the skills, command files and MCP servers that you gave one agent and the profile does not have. It asks which ones to import, copies them into the profile's pack and syncs, so every other agent gets them. Outside a terminal, name them with `--skills`, `--commands` and `--mcp`, or pass `--all`.

Hooks and the agent's instructions file, such as `CLAUDE.md`, are not taken over. Put the instructions in the pack's [`instructions/AGENTS.md`](#global-instructions) and add hooks with [`profile add-hook`](#commands-and-hooks).

- What skills-sync placed, and what came with the agent, is not listed. Links, and commands with settings the profile cannot hold, are listed with the reason they stay where they are
- The originals of imported skills and commands move to `workspace/backups/agent-import-<timestamp>/`, and the agent gets the profile's version in their place. The command prints each path. `unlink` does not bring them back, so copy one from there if you need it
- If the import or its sync fails, everything is put back as it was
- An MCP server with a token or password written into its settings reaches every agent with it. The command names such servers. `profile set-mcp <server> --agents <ids>` limits one

## Move your setup to another computer

The workspace folder can be a git repository. Commit it, push it, and restore it elsewhere:

```bash
# in ~/.skills-sync/workspace on this computer
git init; skills-sync init; git add .; git commit -m "My agent setup"
gh repo create agent-setup --private --source . --push

# on the other computer, instead of a plain init
npm install -g @ryanreh99/skills-sync
skills-sync init --from <you>/agent-setup
```

Any git address works in place of `<you>/agent-setup`, and so does a folder. Later, `git pull` in the workspace and `skills-sync sync` bring in new changes.

- The restore shows the commands of every hook and MCP server, and the files on that computer that the instructions name, and asks before it installs them. Without a terminal, add `--yes`
- `skills-sync init` writes a `.gitignore` that leaves out what belongs to one computer, and a `.gitattributes` that keeps line endings as they are. It also names MCP servers with what looks like a plain secret. Write [`${NAME}`](#mcp-servers-that-need-a-login) for those values before you push
- A source that is a local folder is not part of the workspace. The restore names those that the other computer does not have. Copy them there, then run `skills-sync sync`
- If your dotfiles repository has the workspace in a subfolder, clone it and pass that folder to `--from`

## Write your own skills

```bash
skills-sync profile new-skill review-helper --description "Reviews a diff for bugs. Use before committing." --include-scripts
```

This makes `skills/review-helper/SKILL.md` in the pack. Write the skill there, then run `skills-sync sync`. The file always has a `name` and a `description`, because Codex and Gemini CLI skip a skill without them.

A skill is its whole folder, not only `SKILL.md`. Scripts, references and assets go along, and each agent uses the parts it knows. `list skills --detail full` and `agents inventory` show what an agent ignores.

## Import skills

![Importing a skill from the anthropics/skills repository](https://raw.githubusercontent.com/ryanreh99/skills-sync/main/docs/demo/import-skills.svg)

```bash
# one skill, or all skills in a folder
skills-sync profile add-skill --source anthropics/skills --path skills/frontend-design
skills-sync profile add-skill --source https://github.com/openai/skills/tree/main/skills/.curated --all

# from a folder on this computer
skills-sync profile add-skill --source ./team-skills --provider local-path --all
```

A source can be `owner/repo` on GitHub, a GitHub or GitLab folder URL, any git address or a local folder.

To look before you import:

```bash
skills-sync list upstream-content --source ./team-skills --provider local-path
skills-sync search skills --query pdf
```

`anthropics/skills`, `openai/skills` and `github/awesome-copilot` are registered from the start, under the names `anthropic`, `openai` and `awesome-copilot`. Register your own to use a short name too:

```bash
skills-sync upstream add team --source your-org/agent-skills
skills-sync list upstream-content --upstream team
skills-sync profile add-skill --upstream team --path skills/release-notes
```

- An import from git stays at the commit you imported until you [update it](#update-imported-skills). The commit is in `workspace/skills-sync.lock.json`. A local folder is read again by every `sync`
- In an agent's folder, an imported skill has a longer name, such as `vendor__anthropic__pdf`. If you have a skill `pdf` there yourself, the agent sees both
- Nothing checks what an imported skill tells your agent to do. Read it first
- A skill may contain symlinks only to files inside its own folder. One that links to anything else is refused, because agents would read the target as part of the skill

**Your own skills in a git repository.** Import them once from its folder on this computer. A git hook can then sync after every commit, so the agents always have what you committed. Save this as `.githooks/post-commit` in that repository and run `git config core.hooksPath .githooks` there:

```sh
#!/bin/sh
[ -n "$SKILLS_SYNC_BACKUP" ] || skills-sync sync
```

The first part skips the commits that `workspace backup --push` makes. On Windows, also add the line `/.githooks/* text eol=lf` to the repository's `.gitattributes`, because a hook with Windows line endings does not run.

## Update imported skills

```bash
skills-sync profile inspect --check       # which skills changed at their source
skills-sync profile refresh --dry-run     # what an update would do
skills-sync profile refresh               # update and sync
skills-sync profile refresh --upstream anthropic
```

- File contents are compared, so a skill counts as changed only when its own files differ
- All skills from the same branch or tag of a repository move together. If one of them no longer exists there, all of them stay where they are
- If the branch or tag itself is gone, the refresh reports an error that names it. The installed skills stay at their commit; the default branch is never used instead

## Remove skills

```bash
skills-sync profile remove-skill personal --upstream anthropic --path skills/frontend-design --yes
skills-sync profile remove-skill personal --upstream team --all --prune-upstream --yes
```

A skill of your own goes when you delete its folder from the pack and sync.

## Choose who gets what

```bash
skills-sync profile set-skill review-helper --agents claude,codex   # only these agents
skills-sync profile set-skill deploy --manual                       # runs only when you ask (not in Gemini CLI)
skills-sync profile set-skill old-helper --disable                  # keep it, send it to no agent
skills-sync profile set-mcp github --agents claude
```

| Option | Undo it with |
| --- | --- |
| `--disable` keeps the entry in the profile and sends it to no agent | `--enable` |
| `--agents` limits an entry to the named agents | `--all-agents` |
| `--manual` makes a skill run only when you ask for it. `--auto` lets agents start it, whatever the skill says | `--default-invocation`, which follows the skill's own setting |

- `--manual` is written the way each agent reads it: `disable-model-invocation` in `SKILL.md` for Claude Code, Cursor and Copilot CLI, and `agents/openai.yaml` for Codex. Gemini CLI has no such setting and may start the skill. To prevent that, leave it out with `--agents claude,codex,cursor,copilot`
- A skill whose author set `disable-model-invocation` runs only when asked in Codex too
- A skill can be named in full (`custom/close`) or by its last part when only one skill has it

Skill settings live in the pack's `skills.json`, apart from the skills, so imported skills are not modified. Server settings are the `enabled` and `targets` fields in `mcp/servers.json`. A profile that extends another can override either. Exports carry both.

## MCP servers that need a login

Name an environment variable instead of writing the secret. Each agent then reads it when it starts the server.

```bash
skills-sync profile add-mcp github --url https://api.githubcopilot.com/mcp/ --header 'Authorization: Bearer ${GH_TOKEN}'
skills-sync profile add-mcp search --command npx --arg search-server --env 'SEARCH_KEY=${SEARCH_KEY}' MODE=fast
```

- `${NAME}` works in headers, `env` values, arguments and the address. `${NAME:-default}` adds a value for when the variable is not set
- Use single quotes. Inside double quotes your shell puts the value, or nothing, in its place. Only the old Windows command prompt, cmd.exe, needs double quotes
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

## Commands and hooks

Write a command or hook once. `sync` translates it into each agent's format. `agents drift --dry-run` lists the agents that cannot have it.

```bash
skills-sync profile add-command review-pr --body "Review the staged diff and flag risky changes."
skills-sync profile add-hook pre-tool-check --event beforeTool --command "echo validating tool call"

# a hook script that only understands some agents' input can be limited to them
skills-sync profile add-hook guard --event beforeTool --condition "Bash|PowerShell" \
  --command "python guard.py" --agent claude --agent codex
```

- Commands become Markdown files for Claude Code and Cursor, TOML files for Gemini CLI and skills for Codex. Copilot CLI has no place for them
- Hooks go into the `hooks` part of `~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.gemini/settings.json`. The rest of each file, and your own hooks, stay as they are. Cursor and Copilot CLI get none
- Codex runs a new or changed hook only after you trust it with `/hooks` in the Codex CLI. Until then it skips the hook without a word, so `sync` and `doctor` say so
- `--on-failure block` makes a guard block the action when the guard itself fails. Only Claude Code can do that; `agents drift` warns about the others

The [formats](contracts.md#commands-input) and the names of the events are in Contracts.

## Global instructions

`sync` puts the `.md` files in the pack's `instructions/` folder together and copies the result to each agent's global instructions file: `AGENTS.md` for Codex, `CLAUDE.md` for Claude Code, `GEMINI.md` for Gemini CLI and `copilot-instructions.md` for Copilot CLI. Cursor has no such file. `skills-sync list instructions` shows the files, the lines that include another file, and the size for each agent.

- `AGENTS.md` comes first, then the others in name order, with a blank line between them. Blank and hidden files and subfolders are left out
- Without files in that folder, agents' instructions are not touched. Delete the files, and the next `sync` removes its copies
- An instructions file that skills-sync did not write is backed up before the first copy replaces it. `unlink` puts it back
- In a profile that extends another, a file replaces the parent's file of the same name, and the parent's other files are inherited. To add to the parent's rules, give the new file its own name
- `--entities instructions` limits `sync`, `unlink` or `agents drift` to instructions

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

## Keep agents in line

```bash
skills-sync agents drift --dry-run   # report only; exits 1 if something is missing or changed
skills-sync agents drift             # report, then sync the profile to the agents
skills-sync agents inventory         # everything each agent has, yours included
skills-sync doctor                   # check the workspace, the last sync and the agents' files
skills-sync doctor --memory          # find rules that only Claude Code's memory has
```

skills-sync remembers what it wrote, so a change made by hand or by an agent shows up as drift. The next `sync` saves the edited version and puts the profile's back.

`agents drift --dry-run` can run in a script or a pre-commit hook. Something an agent does not support is a warning and does not make it exit 1.

## Your own files in agent folders

`sync` installs skills and commands one by one into the agent's real folder and leaves everything else in it alone.

- A skill or command of yours with the same name as one in the pack stays, and that agent does not get the profile's. `sync`, `doctor` and `agents drift` say so. Rename yours to get both
- An agent's skills folder that is itself a link to somewhere else is not written to. `sync` names it and goes on with the other agents
- A synced skill edited in place is saved to `workspace/backups/agent-edits-<timestamp>/<agent>/` before the profile's version returns. Edit the skill in the pack or in its source to keep a change
- An edited command or instructions file is saved beside the original as `<file>.skills-sync-backup-<timestamp>`
- If your profile and an agent's config define the same MCP server, the profile decides its command, arguments, environment, address and headers. Your other settings for it, such as timeouts, tool lists and approvals, and your headers when the profile has none, stay as long as both entries start the same command or reach the same address. `unlink` puts your version back
- A server of yours that `sync` cannot read in full is never replaced. `sync` and `agents drift` name it
- An MCP server edited in the agent's config is put back by the next `sync`, which names it. Change it with `profile add-mcp`
- `sync --dry-run` lists every change by name before anything happens. A `sync` that fails or is stopped halfway puts everything back

## Check your skills

```bash
skills-sync doctor --skills
```

This reads every synced skill the way agents do, and reports:

- a missing or placeholder description, or a header that YAML readers misread
- a skill so long that Claude Code can lose its last sections, with the names of those sections
- descriptions over the length agents accept, and how much room the whole skill list takes
- settings and features that some of its agents ignore

It covers the profile that was synced last and exits 1 when a skill has a problem that keeps an agent from loading it. Nothing is rewritten for you. `sync` prints the serious ones too.

Token counts are estimates, at four bytes per token. The limits come from each agent's documentation:

| Agent | Limit |
| --- | --- |
| Claude Code | Keeps the first 5,000 tokens of a skill after it summarizes a chat, cuts a description at 1,536 characters, and gives the skill list 1% of its context |
| Copilot CLI, and the Agent Skills standard | 1,024 characters per description |
| Codex CLI 0.176 and later | Chooses skills by name alone, unless `omit_skill_descriptions = false` is set under `[features]` |

## Profiles

```bash
skills-sync new work                       # an empty profile
skills-sync profile clone personal work    # or a copy of one
skills-sync use work                       # make it the default
skills-sync sync                           # and give it to the agents
skills-sync profile diff personal work
skills-sync profile show
```

Agents have one profile at a time: a sync replaces what the last profile had installed. A profile can also extend another and hold only what is different; see [Contracts](contracts.md#profile).

Changes made with `profile` commands, such as `add-skill` or `set-mcp`, sync by themselves. Pass `--no-sync` to make several and sync once. `new-skill` and files you edit yourself wait for your next `sync`.

**Careful:** that sync installs the profile you changed, even if it is not the default one. Use `--no-sync` while you prepare another profile.

## Back up a workspace

A [git repository](#move-your-setup-to-another-computer) is the simplest backup. `workspace export` is for when you want one file instead:

```bash
skills-sync workspace export --output backup.json                  # config only
skills-sync workspace export --output backup.json --include-lock   # and the exact version of each import
skills-sync workspace diff --input backup.json                     # exits 1 if the config differs
skills-sync workspace import --input backup.json --replace
skills-sync sync
```

- The file holds the default profile, the upstreams, and every profile with its pack. The same config always gives the same bytes, so a diff between two backups shows only real changes
- Without `--include-lock`, another computer gets the newest version of each imported skill
- An import is checked completely before it changes anything. Without `--replace` it only adds, and refuses when a profile or source of the same name exists
- The file holds MCP `env` values as they are. The export names the servers whose values look like secrets

**Without thinking about it.** `workspace backup` keeps one file up to date: every sync that finds a change in your setup writes it again.

```bash
skills-sync workspace backup --output ~/backups/agent-setup.json          # a file on this computer
skills-sync workspace backup --output ~/notes/agent-setup.json --push     # in a git repository: commit and push it too
skills-sync workspace backup --off
```

- With `--push`, only that file is committed. The push takes the whole branch, so commits of yours that were waiting go along
- It is not written or pushed while an MCP server holds what looks like a plain secret. Keep the repository private anyway
- A backup that fails, for example without a network, is a warning. The next sync tries again
- To restore, use `workspace import` as above

`profile export` and `profile import` carry one profile. The export goes to the screen unless you name a file with `--output`, holds the time it was made and has no exact versions. The import syncs right away; `--no-sync` stops that.

## Interactive screen

`skills-sync` without a command opens a full-screen view: every task in a tree on the left, the output on the right.

| Key | Does |
| --- | --- |
| `Enter` or `Right` | Opens a branch or runs the selected action |
| `Tab` | Switches between the two sides |
| `:` | Opens a prompt for any command, without `skills-sync` in front |
| `/` | Filters the tree, or searches the output |
| `Space`, then `y` | Selects output and copies it. `Ctrl+Y` copies all of it |

`:profile <name>` sets the profile for `sync`, `doctor` and the guided steps, and `exit` closes the screen. It needs a real terminal; in scripts, use the commands.

## Where things are

Everything is under `~/.skills-sync`, or the folder that the environment variable `SKILLS_SYNC_HOME` names.

```text
workspace/
├── packs/<profile>/
│   ├── skills/                  your own skills
│   ├── sources.json             imported skills
│   ├── skills.json              which agents get which skill
│   ├── mcp/servers.json         MCP servers
│   ├── commands/commands.json   slash commands
│   ├── hooks/hooks.json         hooks
│   └── instructions/*.md        global instructions, AGENTS.md first
├── profiles/<name>.json         where a profile's pack is, and which profile it extends
├── upstreams.json               registered sources
├── skills-sync.lock.json        the exact version of every import; belongs in git
├── skills-sync.manifest.json    the default place of an export
├── state/                       what the last sync installed, and what you chose for this computer only
└── backups/                     edits and originals that were saved before a change
internal/                        generated by every sync; the agents' skills link into it
upstreams_cache/                 copies of git sources; fetched again if you delete it
```

Where each agent keeps its own files is in [Agent storage map](agent-storage-map.md).
