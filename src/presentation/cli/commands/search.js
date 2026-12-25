// `search`: finds skills by words, among installed ones and in the upstreams.
import { Option } from "commander";
import { lazyFunctions } from "../lazy.js";
import { parseFormatOption } from "../options.js";

const { runSearchSkillsUseCase } = lazyFunctions(() => import("../../../app/use-cases/search/run-search-skills-use-case.js"));
const { presentSearchResults } = lazyFunctions(() => import("../../presenters/search-presenter.js"));

export function addSearchCommands(program) {
  const searchCommand = program.command("search").description("Search available resources.");
  searchCommand
    .command("skills")
    .description("Search installed skills, discoverable upstream skills, or both.")
    .option("--query <text>", "search term")
    .option("--upstream <id>", "upstream id (optional; defaults to all configured upstreams)")
    .option("--source <locator>", "ad hoc source locator (GitHub shorthand/url, git url, or local path)")
    .option("--provider <provider>", "provider: auto|git|local-path", "auto")
    .option("--root <path>", "optional source root/subdirectory")
    .option("--ref <ref>", "ref/branch/tag")
    .option("--profile <name>", "profile name to infer upstream/ref defaults")
    .option("--scope <scope>", "search scope: installed|discoverable|all", "discoverable")
    .option("--verbose", "include title metadata and title matching (slower)")
    .addOption(new Option("--versbose", "accepted misspelling of --verbose").hideHelp())
    .option("--format <format>", "output format: text|json", "text")
    .action(async (options) => {
      const format = parseFormatOption(options.format);
      const results = await runSearchSkillsUseCase({
        upstream: options.upstream,
        source: options.source,
        provider: options.provider,
        root: options.root,
        ref: options.ref,
        profile: options.profile,
        query: options.query,
        scope: options.scope,
        verbose: options.verbose === true || options.versbose === true
      });
      await presentSearchResults(results, { query: options.query, format });
    });
}
