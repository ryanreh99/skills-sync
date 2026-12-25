// `list`: what the profiles, the upstreams and the agents hold.
import { Option } from "commander";
import { lazyFunctions } from "../lazy.js";
import { parseDetailOption, parseFormatOption } from "../options.js";

const { cmdListAgents } = lazyFunctions(() => import("../../../infra/internal/agents.js"));
const { cmdListProfiles } = lazyFunctions(() => import("../../../infra/internal/config.js"));
const {
  cmdListCommands,
  cmdListEverything,
  cmdListHooks,
  cmdListLocalSkills,
  cmdListMcps
} = lazyFunctions(() => import("../../../infra/internal/inventory.js"));
const { loadProfileInstructions } = lazyFunctions(() => import("../../../infra/internal/instructions-view.js"));
const { cmdListUpstreamContent, cmdListUpstreams } = lazyFunctions(() => import("../../../infra/internal/upstreams.js"));
const { presentInstructions } = lazyFunctions(() => import("../../presenters/instructions-presenter.js"));

export function addListCommands(program) {
  const listCommand = program.command("list").description("List available resources.");
  listCommand
    .command("skills")
    .description("List effective skills (local + imported) for the active/default profile.")
    .option("--profile <name>", "profile name (defaults to active/default profile)")
    .option("--detail <detail>", "detail level: concise|full", "concise")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      const detail = parseDetailOption(options.detail);
      return cmdListLocalSkills({
        profile: options.profile,
        format,
        detail
      });
    });
  listCommand
    .command("commands")
    .description("List effective commands for the active/default profile.")
    .option("--profile <name>", "profile name (defaults to active/default profile)")
    .option("--detail <detail>", "detail level: concise|full", "concise")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      const detail = parseDetailOption(options.detail);
      return cmdListCommands({
        profile: options.profile,
        format,
        detail
      });
    });
  listCommand
    .command("hooks")
    .description("List effective hooks for the active/default profile.")
    .option("--profile <name>", "profile name (defaults to active/default profile)")
    .option("--detail <detail>", "detail level: concise|full", "concise")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      const detail = parseDetailOption(options.detail);
      return cmdListHooks({
        profile: options.profile,
        format,
        detail
      });
    });
  listCommand
    .command("instructions")
    .description("Show the global instructions (the pack's instructions/*.md), the files they include, and what each agent gets.")
    .option("--profile <name>", "profile name (defaults to active/default profile)")
    .option("--format <format>", "output format: text|json", "text")
    .action(async (options) => {
      const format = parseFormatOption(options.format);
      await presentInstructions(await loadProfileInstructions({ profile: options.profile }), { format });
    });
  listCommand
    .command("mcps")
    .description("List MCP servers for the active/default profile.")
    .option("--profile <name>", "profile name (defaults to active/default profile)")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      return cmdListMcps({
        profile: options.profile,
        format
      });
    });
  listCommand
    .command("upstreams")
    .description("List configured upstream repositories.")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      return cmdListUpstreams({ format });
    });
  listCommand
    .command("profiles")
    .description("List all profiles discovered in local workspace and seed.")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      return cmdListProfiles({ format });
    });
  listCommand
    .command("everything")
    .description("List all profiles with their effective skills and MCP servers.")
    .option("--detail <detail>", "detail level: concise|full", "concise")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      const detail = parseDetailOption(options.detail);
      return cmdListEverything({ format, detail });
    });
  listCommand
    .command("agents")
    .description("List locally detected agents.")
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      return cmdListAgents({ format });
    });
  listCommand
    .command("upstream-content")
    .description("List skills and discoverable MCP server manifests available in upstream repository refs.")
    .option("--upstream <id>", "upstream id (optional; defaults to all configured upstreams)")
    .option("--source <locator>", "ad hoc source locator (GitHub shorthand/url, git url, or local path)")
    .option("--provider <provider>", "provider: auto|git|local-path", "auto")
    .option("--root <path>", "optional source root/subdirectory")
    .option("--ref <ref>", "ref/branch/tag")
    .option("--profile <name>", "profile name to infer upstream/ref defaults")
    .option("--verbose", "include skill titles (slower; reads SKILL.md contents)")
    .addOption(new Option("--versbose", "accepted misspelling of --verbose").hideHelp())
    .option("--format <format>", "output format: text|json", "text")
    .action((options) => {
      const format = parseFormatOption(options.format);
      return cmdListUpstreamContent({
        upstream: options.upstream,
        source: options.source,
        provider: options.provider,
        root: options.root,
        ref: options.ref,
        profile: options.profile,
        format,
        verbose: options.verbose === true || options.versbose === true
      });
    });
}
