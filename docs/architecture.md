# Architecture

`skills-sync` is a profile-driven environment manager for agent skills, commands, hooks, and MCP configuration.

It is not a registry clone and it is not just a one-shot installer. The workspace is the stable source of truth, the internal bundle is the stable runtime model, and agent adapters translate that model into each tool's current contract.

## Design Principles

- Internal model is stable.
- External agent contracts are volatile.
- Adapters are thin and mechanical.
- Reproducibility and operator intent are recorded explicitly in workspace state instead of being inferred from local agent folders.

## System Model

- `Source`: a raw origin of skills, such as a git repo, repo subdirectory, or local path.
- `Upstream`: a registered source with a normalized identity, default ref, and provider metadata.
- `Profile`: a named desired environment.
- `Pack`: the profile-local manifests that define imported skills, commands, hooks, and MCP servers.
- `Bundle`: the canonical internal artifact built from local skills, imported skills, normalized commands, normalized hooks, and normalized MCP config.
- `Projection`: an agent-specific runtime view derived from the canonical bundle.
- `Inventory`: a derived read model that combines workspace config, lock state, runtime state, and compatibility metadata.

## State Layers

The docs refer to the managed workspace as `workspace/`. On disk this lives under `$SKILLS_SYNC_HOME/workspace` and defaults to `~/.skills-sync/workspace`.

### Workspace Inputs

The workspace root stores user-authored and workspace-owned inputs:

- `workspace/upstreams.json`
- `workspace/profiles/<name>.json`
- `workspace/packs/<profile>/sources.json`
- `workspace/packs/<profile>/commands/commands.json`
- `workspace/packs/<profile>/hooks/hooks.json`
- `workspace/packs/<profile>/instructions/*.md` (optional)
- `workspace/packs/<profile>/mcp/servers.json`
- `workspace/skills-sync.manifest.json`

These files are the operator-facing model. They are the durable inputs that can be exported, imported, diffed, and reconciled.

### Reproducibility State

`workspace/skills-sync.lock.json` is the canonical imported-source lockfile. It records:

- normalized source descriptors and source identity
- resolved revisions and tracking mode
- content digests
- projection metadata

It is committed with the workspace, so it holds nothing about one computer or one run. Which agents hold a skill is in `workspace/state/`.

This lockfile is the reproducibility layer. It is read by inventory, refresh, drift checks, and manifest workflows.

### Internal Runtime Artifacts

`skills-sync` builds a canonical internal runtime under `~/.skills-sync/internal/`.

The authoritative common artifact is:

- `~/.skills-sync/internal/common/bundle.json`
- `~/.skills-sync/internal/common/skills/`
- `~/.skills-sync/internal/common/commands.json`
- `~/.skills-sync/internal/common/hooks.json`
- `~/.skills-sync/internal/common/mcp.json`
- `~/.skills-sync/internal/common/instructions/AGENTS.md`, and `expanded.md` when agents that follow no includes get another text

Per-agent projections are written beside it:

- `~/.skills-sync/internal/.codex/`
- `~/.skills-sync/internal/.claude/`
- `~/.skills-sync/internal/.cursor/`
- `~/.skills-sync/internal/.copilot/`
- `~/.skills-sync/internal/.gemini/`

The common bundle is the stable internal model. The per-agent folders are generated projections of that model.

### Applied Runtime State

`sync` and `apply` materialize the generated projections into agent runtime locations.

- each skill is linked into the agent's own skills folder, which stays a real folder
- command files are copied, and command folders are linked
- a skill or command of the user's with the same name stays, and is recorded as `keptOwn` in the state
- when any step fails, the previous links, files and state are put back
- hooks are merged into supported agent config files through managed hook sections
- MCP config is merged into managed sections only
- unmanaged user config is preserved

The last applied state is recorded in:

- `workspace/state/active-profile.json`

That state is used by `unlink`, inventory, and drift checks.

## Sync Pipeline

The main control flow is:

1. Resolve the selected profile and its effective pack state.
2. Collect source planning from pack imports and registered upstreams.
3. Resolve upstream references against providers, cache, and lock state.
4. Build the canonical bundle in `~/.skills-sync/internal/common`.
5. Project skills, commands, hooks, and MCP config into per-agent runtime shapes under `~/.skills-sync/internal/.<agent>`.
6. Update lock pins and import records with resolved revisions, digests and projection metadata.
7. Apply managed bindings and config updates to the selected agent runtimes.

A dry run writes steps 4 and 5 to a temporary folder, skips step 6, and reports what step 7 would do with that folder's content.

## Module Boundaries

The refactor-in-progress uses a layered source layout so orchestration, policy, persistence, and rendering can evolve independently.

- `src/presentation/`
  CLI registration, shell/TUI wiring, and text/json presenters.
- `src/app/`
  Use cases and workflow orchestration.
- `src/domain/`
  Pure report shapes, normalization, and policy rules.
- `src/infra/`
  Filesystem-backed repositories and adapter-facing persistence helpers.
- `src/infra/internal/`
  Internal implementation modules that back the layered entrypoints.
- `src/shared/`
  Cross-cutting text/result/error helpers.
Within that layout, the main control points remain:

- `src/infra/internal/manage.js`
  Workspace mutation commands such as upstream registration, `profile add-skill`, `profile remove-skill`, and MCP edits.
- `src/infra/internal/upstreams.js`
  Upstream normalization, reference planning, ref resolution, pin management, and lockfile helpers.
- `src/infra/internal/build.js`
  Canonical bundle build, per-agent projection generation, and lockfile import record updates.
- `src/infra/internal/bundle.js`
  Bundle assembly from local skills, imported skills, command manifests, hook manifests, and MCP state.
- `src/infra/internal/pack-files.js`
  The one table of what a pack holds, which scaffolding, loading, exports and imports are driven from.
- `src/infra/internal/workspace-restore.js`
  Setting a workspace up from a git repository or folder: fetched beside it, checked, shown, then put in place.
- `src/shared/foreign-input.js`
  The rules for names, paths and text that come from a file somebody else may have written.
- `src/infra/internal/profile-entities.js`
  Normalization and inheritance merge logic for profile-managed commands and hooks.
- `src/infra/internal/skill-settings.js`
  Which agents receive a skill or MCP server, and whether agents may start a skill on their own.
- `src/infra/internal/skill-invocation.js`
  Translation of "run only when asked" into each agent's format.
- `src/infra/internal/instruction-files.js`
  Assembles the global instructions from the packs' `instructions/` folders and resolves `@path.md` lines.
- `src/infra/internal/instructions.js`
  Writes the assembled instructions into the runtime bundle and each agent's own file, and compares them.
- `src/infra/internal/instructions-view.js`
  `list instructions` and `profile set-include`.
- `src/infra/internal/agent-edits.js`
  Finds files changed inside synced agent folders and saves them before the runtime is replaced.
- `src/infra/internal/agent-own-items.js`
  Finds the skills, commands and MCP servers that a user gave one agent and the profile lacks, and says why an item cannot be shared.
- `src/infra/internal/agent-import.js`
  `profile import-agent`: copies those items into the pack, keeps the originals in the backups folder, and undoes everything if a step fails.
- `src/infra/internal/command-files.js`
  Reads an agent's command file back into the profile's format, and refuses one it could not write again without loss.
- `src/domain/doctor/skill-health.js`
  The skill checks behind `doctor --skills`, without any file access.
- `src/infra/internal/bindings.js`
  Runtime apply and unlink behavior for managed skills, commands, hooks, and MCP config.
- `src/infra/internal/inventory.js`
  Derived read model used by list, inspect, doctor, and drift reporting.
- `src/infra/internal/commands.js`
  Normalized command projection, command artifact rendering, and installed-command discovery.
- `src/infra/internal/hook-config.js`
  Hook projection, managed hook merge/remove behavior, and installed-hook discovery/validation.
- `src/infra/internal/mcp-config.js`
  Applies, removes and checks MCP servers in each agent's config file, and keeps the user's own.
- `src/infra/internal/mcp-agent-format.js`
  How each agent writes an MCP server, its headers and its environment references, and how an entry reads back.
- `src/infra/internal/codex-toml.js`
  The one reader and writer of MCP tables in Codex's `config.toml`.
- `src/infra/internal/entity-surfaces.js`
  Shared surface metadata used by selective sync, apply, unlink, inventory, and drift filters.
- `src/infra/internal/adapters/*.js`
  Thin per-agent projection code. These modules should stay mechanical and should not absorb policy decisions.

## Adapter Strategy

Adapters are intentionally limited in scope.

Each adapter is responsible for:

- projecting the canonical skill bundle into the target agent's discoverable layout
- projecting normalized commands into the target agent's supported command format
- projecting normalized hooks into the target agent's documented user-level hook format when available
- projecting MCP config into the target agent's native config format

Adapters are not responsible for:

- defining reproducibility state
- owning import, refresh, or review workflows

That separation is important because agent contracts change often. The system should be able to absorb those changes by updating adapters and compatibility metadata without redesigning the workspace model.

## Runtime Mutation Policy

`sync` applies only managed changes.

- skills directories are linked from internal projections into agent runtime locations
- commands are linked or copied from internal projections into agent runtime locations
- hooks are merged only where the agent advertises supported hook config in the integration registry
- managed MCP entries are written with their canonical profile names, or into the managed block format required by the agent
- unmanaged entries are preserved

`unlink` reverses only managed bindings and managed MCP entries. It does not attempt to clean arbitrary user files or unknown runtime content.

## Compatibility Model

Compatibility policy is driven by the agent integration files in `src/assets/integrations/agents/` and the derived registry built by `src/infra/internal/agent-registry.js`.

That registry defines per-agent projection contract versions, nested skill handling, command and hook support, MCP config assumptions, and capability expectations. Inventory and drift use that metadata to classify:

- missing or changed managed runtime content
- unsupported commands or hooks skipped by design
- lossy command or hook translations
- stale projection metadata
- capability degradation that stays diagnostic-only vs cases that should be highlighted more prominently

This keeps compatibility logic centralized instead of scattering tool-specific assumptions across the CLI.

## Why The Architecture Is Shaped This Way

The architecture is optimized for a specific operating model:

- define an environment once in workspace state
- build one stable canonical bundle
- project it mechanically to multiple agents
- let future agent contract churn stay localized to adapters and compatibility metadata

That is what makes `skills-sync` an environment manager rather than a registry mirror or a collection of one-off installer scripts.
