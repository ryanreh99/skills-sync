# Agent storage map

Where each agent keeps its settings, skills, instructions and memory, with links to the documentation that says so.

[Codex CLI](#codex-cli-openai) · [Claude Code](#claude-code-anthropic) · [Cursor](#cursor) · [GitHub Copilot](#github-copilot) · [Gemini CLI](#gemini-cli-google)

What an agent's documentation does not say clearly is marked **UNVERIFIED**, and `skills-sync` uses a careful default there.

## Codex CLI (OpenAI)

### Config and MCP
- User config: `~/.codex/config.toml` (Windows equivalent: `%USERPROFILE%\\.codex\\config.toml`)
- Project config: `.codex/config.toml` (project-scoped config)
- MCP schema: TOML tables under `[mcp_servers.<name>]` with keys like:
  - `transport`
  - `command`, `args`, `env`, `env_vars`, `cwd` (stdio)
  - `url`, `bearer_token_env_var`, `http_headers`, `env_http_headers` (HTTP)

### Skills / discovery
- Codex skills docs describe discovery from `.agents/skills` and other scopes.
- `SKILL.md`-based folders are supported.

### Precedence and env vars
- Docs show user + project config and per-run overrides (`-c/--config`).
- `CODEX_HOME` controls Codex home location.

### Stability
- MCP and skills are documented as first-class features (treated as stable for this repo).

### Sources
- https://developers.openai.com/codex/config-advanced
- https://developers.openai.com/codex/mcp
- https://developers.openai.com/codex/skills

---

### Memory (read by `doctor --memory`, never written)
- Codex generates memories into `$CODEX_HOME/memories/` (v1) or `$CODEX_HOME/memories_v2/`. An existing `memories/` stays the default store unless `memories.version` is set; `memories.dual_write` writes both during migration. OpenAI documents these as generated state and recommends `AGENTS.md` for rules that must always apply.
- Source: https://learn.chatgpt.com/docs/customization/memories

## Claude Code (Anthropic)

### Config and MCP
- Settings files:
  - User: `~/.claude/settings.json`
  - Project: `.claude/settings.json`
  - Local project override: `.claude/settings.local.json`
- MCP config locations documented as:
  - Local/user scope: `~/.claude.json`
  - Project scope: `.mcp.json`
  - Managed/admin scope: system-wide `managed-mcp.json`
  - The documented `.mcp.json` / `managed-mcp.json` examples use `mcpServers` entries with Claude-style `type` values like `http` and `stdio`.

### Skills / sub-agents discovery
- Sub-agents:
  - User: `~/.claude/agents/`
  - Project: `.claude/agents/`
- Skills:
  - User: `~/.claude/skills/<name>/SKILL.md`
  - Project: `.claude/skills/<name>/SKILL.md`
  - `<name>` can be a link to a folder elsewhere. `~/.claude/skills/synced/` is reserved for skills downloaded from claude.ai.
  - Discovery is top-level only, so `skills-sync` projects flat aliases for nested skill namespaces.
  - Source: https://code.claude.com/docs/en/skills

### Precedence and env vars
- Settings precedence is documented (managed > user/project tiers).
- `CLAUDE_CONFIG_DIR` is documented for config/data location control.

### Stability
- Claude settings + MCP are documented.
- Sub-agents are documented as primary feature.
- Plugin marketplaces can also bundle MCP servers, but that is a separate plugin-installation path from user/project MCP config files.

### Sources
- https://docs.anthropic.com/en/docs/claude-code/settings
- https://docs.anthropic.com/en/docs/claude-code/mcp
- https://docs.anthropic.com/en/docs/claude-code/sub-agents

---

### Memory (read by `doctor --memory`, never written)
- Auto memory: `~/.claude/projects/<key>/memory/` (`CLAUDE_CONFIG_DIR` relocates `~/.claude`), one file per fact plus a `MEMORY.md` index, scoped per repository and shared across worktrees. `<key>` is the project path with every non-alphanumeric character replaced by `-`. Only the first 200 lines or 25KB of `MEMORY.md` load at startup. `autoMemoryDirectory` in `~/.claude/settings.json` replaces the per-repository folders with one folder shared by every project; `doctor --memory` reads it as well and verifies its mirror notes, but does not check its rules against a repository `AGENTS.md`.
- `doctor --memory` checks that rule memories (`feedback`, `project`) are reflected in the repository `AGENTS.md`, the global instructions file, or a file it `@`-imports.
- When Claude memory is mirrored into Codex as `extensions/ad_hoc/notes/claude-mirror--*.md` notes (for example by a hook), `doctor --memory` also verifies the mirror: every memory has a current note in each Codex store, and no unretracted note is left without a source.
- Source: https://code.claude.com/docs/en/memory

## Cursor

### Config and MCP
- MCP config:
  - User: `~/.cursor/mcp.json`
  - Project: `.cursor/mcp.json`
- MCP schema uses JSON `mcpServers` objects with keys like `command`, `args`, `env`.

### Skills / discovery
- Cursor-native locations:
  - `.agents/skills/`
  - `.cursor/skills/`
  - `~/.agents/skills/`
  - `~/.cursor/skills/`
- Compatibility loading (officially documented):
  - `.claude/skills/`
  - `.codex/skills/`
  - `~/.claude/skills/`
  - `~/.codex/skills/`
- Discovery is **top-level only** (same constraint as Gemini). Nested skill namespaces require flat aliases at the skills directory root for reliable detection.

### Precedence and env vars
- Project vs global MCP files are documented.
- Cursor CLI config has documented envs:
  - `CURSOR_CONFIG_DIR`
  - `XDG_CONFIG_HOME` (Linux/BSD)
- MCP-specific env-override variable for config file location is **UNVERIFIED**.

### Stability
- MCP and skills pages are official docs pages.

### Sources
- https://cursor.com/docs/context/mcp
- https://cursor.com/docs/context/skills
- https://cursor.com/docs/context/rules
- https://cursor.com/docs/cli/reference/configuration

---

## GitHub Copilot

### Config and MCP
- MCP config:
  - User: `~/.copilot/mcp-config.json`
- Copilot MCP server entries are JSON objects keyed under `mcpServers`.
- Current docs show:
  - local/stdio servers use keys like `type`, `command`, `args`, `env`, `tools`
  - remote servers use keys like `type`, `url`, `headers`, `tools`
- `skills-sync` projects command-based servers to `type: "stdio"` and URL-based servers to `type: "http"` by default unless the input manifest explicitly marks them as `sse`.

### Skills / discovery
- Project and user skill directories are supported via `.copilot/skills` and `~/.copilot/skills`.
- Top-level aliases improve discoverability for nested imported skills.

### Precedence and env vars
- The MCP config file location is documented.
- Additional override/env behavior is still treated conservatively unless explicitly documented.

### Stability
- MCP support is documented and actively evolving; the Copilot adapter should be treated as a projection layer over a volatile external contract.

### Sources
- https://docs.github.com/copilot/customizing-copilot/extending-copilot-chat-with-mcp
- https://docs.github.com/copilot/customizing-copilot/adding-custom-instructions-for-github-copilot

---

## Gemini CLI (Google)

### Config and MCP
- Settings files:
  - User: `~/.gemini/settings.json`
  - Project: `.gemini/settings.json`
- MCP config lives in `settings.json` under:
  - `mcpServers` (server definitions)
  - `mcp` (global MCP behavior settings)

### Skills / sub-agents discovery
- Skills discovery:
  - `.gemini/skills/` and alias `.agents/skills/` (project)
  - `~/.gemini/skills/` and alias `~/.agents/skills/` (user)
  - discovery is path-local (`SKILL.md` or `*/SKILL.md`), so nested namespace trees require flatten/aliasing for reliable detection.
  - documented precedence includes workspace over user over extension.
- Custom agents/subagents:
  - docs show `.gemini/agents/*.md` and `~/.gemini/agents/*.md`
  - subagents are explicitly marked experimental.

### Precedence and env vars
- Settings precedence is explicitly documented.
- `GEMINI_CLI_HOME` controls user config/storage root.

### Stability
- Settings/MCP/skills are documented.
- Subagents/agent-mode area includes experimental labeling.

### Sources
- https://geminicli.com/docs/reference/configuration
- https://geminicli.com/docs/tools/mcp-server/
- https://geminicli.com/docs/cli/skills/
- https://geminicli.com/docs/core/subagents/

---

## Conservative defaults used by this repo

- `sync` manages **user-level targets only** by default.
- Claude, Cursor, Copilot, and Gemini use flat alias projection for nested skill paths — skills are projected under `~/.skills-sync/internal/.<agent>/skills` with `vendor__*` aliases when needed, then bound to the agent runtime skills directory during sync.
- When schema/path behavior is ambiguous, docs are preserved in this file and implementation avoids destructive assumptions.
