// `profile`: what one profile contains. A command that changes it syncs afterwards unless --no-sync is given.
import { Option } from "commander";
import { UsageError } from "../../../shared/errors.js";
import { normalizeOptionalText } from "../../../shared/text.js";
import { lazyFunctions } from "../lazy.js";
import { collectOptionValues, parseDetailOption, parseFormatOption, resolveBodyOption, resolveMcpArgsOption } from "../options.js";

const { cmdProfileImportAgent } = lazyFunctions(() => import("../../../infra/internal/agent-import.js"));
const { parseAgentFilterOption } = lazyFunctions(() => import("../../../infra/internal/agent-registry.js"));
const { setInstructionInclude } = lazyFunctions(() => import("../../../infra/internal/instructions-view.js"));
const { cmdShowProfileInventory } = lazyFunctions(() => import("../../../infra/internal/inventory.js"));
const {
  cmdProfileAddCommand,
  cmdProfileAddHook,
  cmdProfileAddMcp,
  cmdProfileAddSkill,
  cmdProfileRemoveCommand,
  cmdProfileRemoveHook,
  cmdProfileRemoveMcp,
  cmdProfileRemoveSkill,
  cmdProfileSetMcp,
  cmdProfileSetSkill
} = lazyFunctions(() => import("../../../infra/internal/manage.js"));
const {
  cmdProfileClone,
  cmdProfileDiff,
  cmdProfileInspect,
  cmdProfileNewSkill,
  cmdProfileRefresh
} = lazyFunctions(() => import("../../../infra/internal/profile-extensions.js"));
const { cmdProfileExport, cmdProfileImport } = lazyFunctions(() => import("../../../infra/internal/profile-transfer.js"));
const {
  confirmProfileMutation,
  getImportQuestion,
  promptForMissingMcpTransportSettings,
  resolveMcpProfileAndServerArgs,
  resolveProfileAndEntityArgs,
  resolveProfileForProfileMutation,
  resolveRequiredTextOption,
  resolveUpstreamIdOption
} = lazyFunctions(() => import("../prompts.js"));
const { presentOwnItems } = lazyFunctions(() => import("../../presenters/agent-import-presenter.js"));
const { presentIncludeChange } = lazyFunctions(() => import("../../presenters/instructions-presenter.js"));
const { cmdSync, runPostMutationSync, runUpstreamAddAction, runUpstreamRemoveAction } = lazyFunctions(() => import("../shared-actions.js"));
const { resolveImportedRemovalGroups, resolveSelectedSkillPaths } = lazyFunctions(() => import("../skill-selection.js"));

export function addProfileCommands(program) {
  const profileCommand = program.command("profile").description("Inspect and modify profile-level skill/MCP/upstream configuration.");
  profileCommand
    .command("show [name]")
    .description("Show skills, commands, hooks, and MCP servers for a profile (defaults to current profile).")
    .option("--detail <detail>", "detail level: concise|full", "concise")
    .option("--format <format>", "output format: text|json", "text")
    .action((name, options) => {
      const format = parseFormatOption(options.format);
      const detail = parseDetailOption(options.detail);
      return cmdShowProfileInventory({
        profile: name,
        format,
        detail
      });
    });
  profileCommand
    .command("inspect [name]")
    .description("Inspect imported skill provenance, freshness, and capability tolerance for a profile.")
    .option("--check", "compare imported skills with their sources and mark the stale ones")
    .option("--format <format>", "output format: text|json", "text")
    .action(async (name, options) =>
      cmdProfileInspect({
        profile: await resolveProfileForProfileMutation(name, "profile inspect [name]"),
        check: options.check === true,
        format: parseFormatOption(options.format)
      }));
  profileCommand
    .command("refresh [name]")
    .description("Refresh imported skills for a profile.")
    .option("--upstream <id>", "limit refresh to a single upstream")
    .option("--path <repoPath>", "imported skill selection path", collectOptionValues, [])
    .option("--all", "refresh all imported skills")
    .addOption(new Option("--build", "internal: with --no-sync, update runtime artifacts after refresh").hideHelp())
    .addOption(new Option("--apply", "internal: with --no-sync, update agent targets after refresh").hideHelp())
    .option("--no-sync", "skip the automatic sync after refresh")
    .option("--dry-run", "show refresh results without writing lock state")
    .option("--format <format>", "output format: text|json", "text")
    .action(async (name, options) => {
      const profile = await resolveProfileForProfileMutation(name, "profile refresh [name]");
      await cmdProfileRefresh({
        profile,
        upstream: normalizeOptionalText(options.upstream),
        skillPaths: Array.isArray(options.path) ? options.path : [],
        all: options.all === true,
        build: false,
        apply: false,
        dryRun: options.dryRun === true,
        format: parseFormatOption(options.format)
      });
      if (options.dryRun !== true) {
        await runPostMutationSync(profile, {
          noSync: options.sync === false,
          build: options.build === true,
          apply: options.apply === true
        });
      }
    });
  profileCommand
    .command("add-skill [name]")
    .description("Attach imported skills from an upstream or source to a profile.")
    .option("--upstream <id>", "upstream id")
    .option("--upstream-id <id>", "preferred upstream id when auto-registering from --source")
    .option("--source <locator>", "source locator (GitHub shorthand/url, git url, or local path)")
    .option("--provider <provider>", "provider: auto|git|local-path", "auto")
    .option("--root <path>", "optional source root/subdirectory")
    .option("--path <repoPath>", "upstream repository path, e.g. skills/my-skill", collectOptionValues, [])
    .option("--all", "attach all discoverable skills from the source")
    .option("--interactive", "discover source skills and prompt for selection")
    .option("--ref <ref>", "ref/branch/tag (defaults to upstream defaultRef)")
    .option("--pin", "track the import as pinned instead of floating")
    .option("--dest-prefix <prefix>", "destination prefix in bundled skills tree")
    .addOption(new Option("--build", "internal: with --no-sync, update runtime artifacts after attaching the skill").hideHelp())
    .addOption(new Option("--apply", "internal: with --no-sync, update agent targets after attaching the skill").hideHelp())
    .option("--no-sync", "skip the automatic sync after attaching the skill")
    .action(async (name, options) => {
      const profile = await resolveProfileForProfileMutation(name, "profile add-skill [name]");
      const upstream = normalizeOptionalText(options.upstream);
      const source = normalizeOptionalText(options.source);
      const resolvedUpstream = source
        ? upstream
        : await resolveUpstreamIdOption({
            value: upstream,
            missingMessage: "--upstream <id> or --source <locator> is required."
          });
      const skillPaths = await resolveSelectedSkillPaths({
        upstream: resolvedUpstream,
        source,
        provider: options.provider,
        root: options.root,
        ref: options.ref,
        providedPaths: Array.isArray(options.path) ? options.path : [],
        all: options.all === true,
        interactive: options.interactive === true
      });

      await cmdProfileAddSkill({
        profile,
        upstream: resolvedUpstream,
        source,
        provider: options.provider,
        root: options.root,
        upstreamId: options.upstreamId,
        skillPaths,
        all: options.all === true,
        ref: options.ref,
        pin: options.pin === true,
        destPrefix: options.destPrefix,
        build: false,
        apply: false
      });
      await runPostMutationSync(profile, {
        noSync: options.sync === false,
        build: options.build === true,
        apply: options.apply === true
      });
    });
  profileCommand
    .command("remove-skill [name]")
    .description("Remove imported skill attachments from a profile.")
    .option("--upstream <id>", "upstream id")
    .option("--path <repoPath>", "upstream repository path, e.g. skills/my-skill", collectOptionValues, [])
    .option("--all", "remove all imported skills for the selected upstream or profile")
    .option("--interactive", "prompt for imported skills to remove")
    .option("--ref <ref>", "optional ref filter")
    .option("--dest-prefix <prefix>", "optional destination prefix filter")
    .option("--prune-upstream", "remove an upstream registration if nothing else references it")
    .addOption(new Option("--build", "internal: with --no-sync, update runtime artifacts after removing the skill").hideHelp())
    .addOption(new Option("--apply", "internal: with --no-sync, update agent targets after removing the skill").hideHelp())
    .option("--no-sync", "skip the automatic sync after removing the skill")
    .option("--yes", "skip the confirmation prompt")
    .action(async (name, options) => {
      const profile = await resolveProfileForProfileMutation(name, "profile remove-skill [name]");
      const groups = await resolveImportedRemovalGroups({
        profile,
        upstream: options.upstream,
        providedPaths: Array.isArray(options.path) ? options.path : [],
        all: options.all === true,
        interactive: options.interactive === true
      });

      await confirmProfileMutation({
        message: `Remove ${groups.reduce((count, entry) => count + entry.skillPaths.length, 0)} imported skill entr${
          groups.reduce((count, entry) => count + entry.skillPaths.length, 0) === 1 ? "y" : "ies"
        } from profile '${profile}'?`,
        yes: options.yes === true
      });

      for (const group of groups) {
        await cmdProfileRemoveSkill({
          profile,
          upstream: group.upstream,
          skillPaths: group.skillPaths,
          ref: options.ref,
          destPrefix: options.destPrefix,
          pruneUpstream: options.pruneUpstream === true,
          build: false,
          apply: false
        });
      }

      await runPostMutationSync(profile, {
        noSync: options.sync === false,
        build: options.build === true,
        apply: options.apply === true
      });
    });
  profileCommand
    .command("add-command [name] [command]")
    .description("Add or update a profile-managed custom command.")
    .option("--display-name <name>", "optional display name (defaults to the command id)")
    .option("--description <text>", "optional command description")
    .option("--body <text>", "command body/prompt text")
    .option("--body-file <path>", "path to a file containing the command body")
    .option("--arg <name>", "argument name (repeatable)", collectOptionValues, [])
    .option("--tag <tag>", "tag (repeatable)", collectOptionValues, [])
    .option("--disabled", "store the command as disabled")
    .option("--no-sync", "skip the automatic sync after adding or updating the command")
    .action(async (name, command, options) => {
      const resolved = await resolveProfileAndEntityArgs({
        profileArg: name,
        entityArg: command,
        commandName: "profile add-command",
        entityLabel: "Command id",
        placeholder: "my-command"
      });
      await cmdProfileAddCommand({
        profile: resolved.profile,
        id: resolved.id,
        name: options.displayName,
        description: options.description,
        body: resolveBodyOption({
          body: options.body,
          bodyFile: options.bodyFile
        }),
        args: Array.isArray(options.arg) ? options.arg : [],
        tags: Array.isArray(options.tag) ? options.tag : [],
        disabled: options.disabled === true
      });
      await runPostMutationSync(resolved.profile, {
        noSync: options.sync === false
      });
    });
  profileCommand
    .command("remove-command [name] [command]")
    .description("Remove a profile-managed custom command.")
    .option("--no-sync", "skip the automatic sync after removing the command")
    .action(async (name, command, options) => {
      const resolved = await resolveProfileAndEntityArgs({
        profileArg: name,
        entityArg: command,
        commandName: "profile remove-command",
        entityLabel: "Command id",
        placeholder: "my-command"
      });
      await cmdProfileRemoveCommand({
        profile: resolved.profile,
        id: resolved.id
      });
      await runPostMutationSync(resolved.profile, {
        noSync: options.sync === false
      });
    });
  profileCommand
    .command("add-hook [name] [hook]")
    .description("Add or update a profile-managed hook.")
    .option("--display-name <name>", "optional display name (defaults to the hook id)")
    .option("--event <event>", "hook event")
    .option("--type <type>", "hook action type: shell|prompt|http|other")
    .option("--command <command>", "shell command payload")
    .option("--prompt <text>", "prompt payload")
    .option("--url <url>", "http payload")
    .option("--condition <value>", "hook condition or matcher (repeatable)", collectOptionValues, [])
    .option("--timeout-ms <ms>", "timeout in milliseconds")
    .option("--on-failure <mode>", "what happens to the triggering action when the hook itself fails: block|continue")
    .option("--retry <count>", "retry count")
    .option("--async", "run the hook asynchronously where supported")
    .option("--agent <id>", "only project the hook to this agent (repeatable; default: every agent)", collectOptionValues, [])
    .option("--disabled", "store the hook as disabled")
    .option("--no-sync", "skip the automatic sync after adding or updating the hook")
    .action(async (name, hook, options) => {
      const resolved = await resolveProfileAndEntityArgs({
        profileArg: name,
        entityArg: hook,
        commandName: "profile add-hook",
        entityLabel: "Hook id",
        placeholder: "pre-tool-check"
      });

      const payloadOptions = [
        normalizeOptionalText(options.command),
        normalizeOptionalText(options.prompt),
        normalizeOptionalText(options.url)
      ].filter(Boolean);
      if (payloadOptions.length !== 1) {
        throw new UsageError("Provide exactly one of --command, --prompt, or --url for profile add-hook.");
      }

      const inferredType = normalizeOptionalText(options.command)
        ? "shell"
        : normalizeOptionalText(options.prompt)
          ? "prompt"
          : "http";
      const actionType = normalizeOptionalText(options.type)?.toLowerCase() ?? inferredType;
      const actionPayload = actionType === "shell"
        ? normalizeOptionalText(options.command)
        : actionType === "prompt"
          ? normalizeOptionalText(options.prompt)
          : normalizeOptionalText(options.url);
      if (!actionPayload) {
        throw new UsageError(`Hook action payload is required for type '${actionType}'.`);
      }

      await cmdProfileAddHook({
        profile: resolved.profile,
        id: resolved.id,
        name: options.displayName,
        event: options.event,
        actionType,
        actionPayload,
        conditions: Array.isArray(options.condition) ? options.condition : [],
        timeoutMs: options.timeoutMs ? Number.parseInt(options.timeoutMs, 10) : null,
        onFailure: options.onFailure ?? null,
        retry: options.retry ? Number.parseInt(options.retry, 10) : null,
        async: options.async === true,
        disabled: options.disabled === true,
        agents: Array.isArray(options.agent) ? options.agent : []
      });
      await runPostMutationSync(resolved.profile, {
        noSync: options.sync === false
      });
    });
  profileCommand
    .command("remove-hook [name] [hook]")
    .description("Remove a profile-managed hook.")
    .option("--no-sync", "skip the automatic sync after removing the hook")
    .action(async (name, hook, options) => {
      const resolved = await resolveProfileAndEntityArgs({
        profileArg: name,
        entityArg: hook,
        commandName: "profile remove-hook",
        entityLabel: "Hook id",
        placeholder: "pre-tool-check"
      });
      await cmdProfileRemoveHook({
        profile: resolved.profile,
        id: resolved.id
      });
      await runPostMutationSync(resolved.profile, {
        noSync: options.sync === false
      });
    });
  profileCommand
    .command("new-skill <skillName>")
    .description("Scaffold a new skill directory for a profile without re-initializing the workspace.")
    .option("--profile <name>", "profile name (defaults to current profile)")
    .option("--path <path>", "optional explicit target directory")
    .option("--description <text>", "what the skill does and when to use it; agents read this to choose a skill")
    .addOption(new Option("--frontmatter", "accepted and ignored: SKILL.md always gets a name and a description").hideHelp())
    .option("--include-scripts", "create a scripts/ placeholder directory")
    .option("--include-references", "create a references/ placeholder directory")
    .action(async (skillName, options) =>
      cmdProfileNewSkill({
        profile: await resolveProfileForProfileMutation(options.profile, "profile new-skill <skillName>"),
        name: skillName,
        skillPath: options.path,
        description: options.description,
        includeScripts: options.includeScripts === true,
        includeReferences: options.includeReferences === true
      }));
  profileCommand
    .command("add-mcp [name] [server]")
    .description("Add or update an MCP server in a profile (defaults to current profile when omitted).")
    .option("--command <command>", "server command executable (stdio transport)")
    .option("--url <url>", "server URL")
    .option("--transport <transport>", "transport type: stdio|http|sse")
    .option("--args <values...>", "optional command args")
    .option(
      "--arg <value>",
      "single command arg (repeat to include values that start with '-')",
      collectOptionValues,
      []
    )
    .option("--env <entries...>", "optional env vars as KEY=VALUE entries, or 'KEY=${NAME}' to read a variable")
    .option("--header <header>", "HTTP header as 'Name: value' for --url, which may hold ${NAME} (repeatable)", collectOptionValues, [])
    .option("--no-sync", "skip the automatic sync after adding or updating the MCP server")
    .action(async (name, server, options) => {
      const resolved = await resolveMcpProfileAndServerArgs({
        profileArg: name,
        serverArg: server,
        commandName: "profile add-mcp"
      });
      const resolvedArgs = resolveMcpArgsOption({ args: options.args, arg: options.arg });
      const resolvedTransport = await promptForMissingMcpTransportSettings({
        command: options.command,
        url: options.url,
        transport: options.transport,
        args: resolvedArgs,
        env: options.env
      });
      await cmdProfileAddMcp({
        profile: resolved.profile,
        name: resolved.server,
        command: resolvedTransport.command,
        url: resolvedTransport.url,
        transport: resolvedTransport.transport,
        args: resolvedTransport.args,
        env: resolvedTransport.env,
        headers: options.header
      });
      await runPostMutationSync(resolved.profile, {
        noSync: options.sync === false
      });
    });
  profileCommand
    .command("remove-mcp [name] [server]")
    .description("Remove an MCP server from a profile (defaults to current profile when omitted).")
    .option("--no-sync", "skip the automatic sync after removing the MCP server")
    .action(async (name, server, options) => {
      const resolved = await resolveMcpProfileAndServerArgs({
        profileArg: name,
        serverArg: server,
        commandName: "profile remove-mcp"
      });
      await cmdProfileRemoveMcp({
        profile: resolved.profile,
        name: resolved.server
      });
      await runPostMutationSync(resolved.profile, {
        noSync: options.sync === false
      });
    });
  const parseUsageOptions = async (options, commandName) => {
    if (options.enable && options.disable) {
      throw new UsageError("Use either --enable or --disable, not both.");
    }
    if (options.agents && options.allAgents) {
      throw new UsageError("Use either --agents or --all-agents, not both.");
    }
    if ([options.manual, options.auto, options.defaultInvocation].filter(Boolean).length > 1) {
      throw new UsageError("Use only one of --manual, --auto and --default-invocation.");
    }
    const changes = {
      enabled: options.enable ? true : options.disable ? false : null,
      agents: options.allAgents ? [] : options.agents ? await parseAgentFilterOption(options.agents) : null,
      invocation: options.manual ? "manual" : options.auto ? "auto" : options.defaultInvocation ? "default" : null
    };
    if (Object.values(changes).every((value) => value === null)) {
      throw new UsageError(`Nothing to change. See 'profile ${commandName} --help' for the options.`);
    }
    return changes;
  };
  profileCommand
    .command("set-skill [name] [skill]")
    .description("Turn a skill on or off, choose which agents get it, or stop agents from starting it on their own.")
    .option("--enable", "send the skill to agents")
    .option("--disable", "keep the skill in the profile but send it to no agent")
    .option("--agents <ids>", "send it only to these comma-separated agents")
    .option("--all-agents", "send it to every agent")
    .option("--manual", "agents run it only when you ask for it by name")
    .option("--auto", "agents may start it on their own, whatever the skill says")
    .option("--default-invocation", "follow the skill's own setting")
    .option("--no-sync", "skip the automatic sync after the change")
    .action(async (name, skill, options) => {
      const changes = await parseUsageOptions(options, "set-skill");
      const resolved = await resolveProfileAndEntityArgs({
        profileArg: name,
        entityArg: skill,
        commandName: "profile set-skill",
        entityLabel: "Skill name",
        placeholder: "code-review"
      });
      await cmdProfileSetSkill({ profile: resolved.profile, name: resolved.id, changes });
      await runPostMutationSync(resolved.profile, { noSync: options.sync === false });
    });
  profileCommand
    .command("set-mcp [name] [server]")
    .description("Turn an MCP server on or off, or choose which agents get it.")
    .option("--enable", "send the server to agents")
    .option("--disable", "keep the server in the profile but send it to no agent")
    .option("--agents <ids>", "send it only to these comma-separated agents")
    .option("--all-agents", "send it to every agent")
    .option("--no-sync", "skip the automatic sync after the change")
    .action(async (name, server, options) => {
      const changes = await parseUsageOptions(options, "set-mcp");
      const resolved = await resolveMcpProfileAndServerArgs({
        profileArg: name,
        serverArg: server,
        commandName: "profile set-mcp"
      });
      await cmdProfileSetMcp({ profile: resolved.profile, name: resolved.server, changes });
      await runPostMutationSync(resolved.profile, { noSync: options.sync === false });
    });
  profileCommand
    .command("set-include <path>")
    .description("Choose what agents that do not follow an @path line to a file outside the pack get: its text or the line.")
    .option("--enable", "send them the text of the file")
    .option("--disable", "send them the line as it is")
    .option("--profile <name>", "profile name (defaults to active/default profile)")
    .option("--no-sync", "skip the automatic sync after the change")
    .action(async (includePath, options) => {
      if (Boolean(options.enable) === Boolean(options.disable)) {
        throw new UsageError("profile set-include needs either --enable or --disable.");
      }
      await presentIncludeChange(await setInstructionInclude({ profile: options.profile, includePath, enable: options.enable === true }));
      await runPostMutationSync(options.profile ?? null, { noSync: options.sync === false });
    });
  profileCommand
    .command("diff <left> <right>")
    .description("Compare the effective skills, commands, hooks, and MCP servers of two profiles.")
    .option("--format <format>", "output format: text|json", "text")
    .action((left, right, options) =>
      cmdProfileDiff({
        left,
        right,
        format: parseFormatOption(options.format)
      }));
  profileCommand
    .command("clone <source> <target>")
    .description("Clone a profile definition and its local pack into a new profile.")
    .action((source, target) =>
      cmdProfileClone({
        source,
        target
      }));
  profileCommand
    .command("export [name]")
    .description("Export a profile's config (pack manifest, sources, MCP, and local skills) to JSON.")
    .option("--output <path>", "optional output path (defaults to stdout)")
    .action((name, options) =>
      cmdProfileExport({
        profile: name,
        output: options.output
      }));
  profileCommand
    .command("import [name]")
    .description("Import profile config JSON.")
    .option("--input <path>", "path to exported profile JSON")
    .option("--replace", "overwrite existing local profile files if present")
    .option("--no-sync", "skip the automatic sync after importing the profile")
    .action(async (name, options) => {
      const profile = await resolveRequiredTextOption({
        value: name,
        label: "Profile name",
        placeholder: "imported-profile",
        missingMessage: "Profile name is required. Usage: profile import <name>."
      });
      await cmdProfileImport({
        profile,
        input: await resolveRequiredTextOption({
          value: options.input,
          label: "Import file path",
          placeholder: "profile-export.json",
          missingMessage: "--input <path> is required."
        }),
        replace: options.replace === true
      });
      await runPostMutationSync(profile, {
        noSync: options.sync === false
      });
    });
  profileCommand
    .command("import-agent <agent>")
    .description("Copy the skills, commands and MCP servers that an agent has of its own into a profile, then sync.")
    .option("--profile <name>", "profile name (falls back to default profile)")
    .option("--skills <names>", "comma-separated skills to import")
    .option("--commands <names>", "comma-separated commands to import")
    .option("--mcp <names>", "comma-separated MCP servers to import")
    .option("--all", "import everything that can be imported")
    .option("--dry-run", "show what the agent has and what an import would do, and change nothing")
    .action(async (agent, { profile: profileName, all, dryRun, ...names }) => {
      const profile = await resolveProfileForProfileMutation(profileName, "profile import-agent <agent> --profile <name>");
      await cmdProfileImportAgent({
        profile,
        agent,
        names,
        all: all === true,
        dryRun: dryRun === true,
        sync: (agents) => cmdSync(profile, { agents }),
        showFound: presentOwnItems,
        askForNames: await getImportQuestion()
      });
    });
  profileCommand
    .command("add-upstream [id]")
    .description("Register an external source as an upstream (profile workflow alias).")
    .option("--source <locator>", "source locator (GitHub shorthand/url, git url, or local path)")
    .option("--repo <url>", "git repository URL")
    .option("--provider <provider>", "provider: auto|git|local-path", "auto")
    .option("--root <path>", "optional source root/subdirectory")
    .option("--default-ref <ref>", "default ref/branch/tag (auto-detected when omitted)")
    .option("--type <type>", "upstream type (currently only git)", "git")
    .action(runUpstreamAddAction);
  profileCommand
    .command("remove-upstream [id]")
    .description("Remove an upstream repository (profile workflow alias).")
    .action(runUpstreamRemoveAction);
}
