// The shell's Explorer: which commands it offers, in which group, and the tree functions the screen draws it with.
// The layout below only places commands. What they are called and what they do comes from the Commander program, and a
// command that the layout does not place shows up under "More commands".
import { findCommand, listCommands } from "../cli/command-list.js";
import { createProgram } from "../cli/program.js";

// Whole-workspace manifests are for scripts, and the shell cannot start itself.
const NOT_OFFERED = new Set(["workspace", "shell"]);

const program = createProgram();

function section(id, label, children) {
  return { id, label, kind: "section", children };
}

function group(id, label, children) {
  return { id, label, kind: "group", children };
}

/**
 * One command line. It runs as it stands, unless a <value> or [value] is left to type: then the prompt opens with the
 * part before it. `find` adds words for the filter to the ones in the command's description.
 */
function run(id, usage, { find = "", flowId = null, flowDefaults = null } = {}) {
  const valueStart = usage.search(/[<[]/);
  return {
    id,
    label: usage,
    kind: "action",
    mode: flowId ? "guided" : valueStart < 0 ? "execute" : "prefill",
    command: valueStart < 0 ? usage : usage.slice(0, valueStart),
    flowId,
    flowDefaults,
    matchText: `${findCommand(program, usage.split(" ")).command.description()} ${find}`
  };
}

/** A command line whose values are asked for step by step. */
function guide(id, usage, flowId, { flowDefaults = null, find = "" } = {}) {
  return run(id, usage, { find, flowId, flowDefaults });
}

const PLACED_SECTIONS = [
  section("setup", "Setup", [
    group("setup-init", "Init", [
      run("setup-init-default", "init"),
      run("setup-init-seed", "init --seed"),
      run("setup-init-dry-run", "init --dry-run"),
      run("setup-init-profile", "init --profile <name>"),
      run("setup-init-from", "init --from <repository>")
    ]),
    group("setup-sync", "Sync", [
      run("setup-sync-dry-run", "sync --dry-run"),
      run("setup-sync-run", "sync"),
      run("setup-unlink-dry-run", "unlink --dry-run"),
      run("setup-unlink-run", "unlink")
    ]),
    group("setup-health", "Health", [
      run("setup-health-doctor", "doctor"),
      run("setup-health-doctor-skills", "doctor --skills"),
      run("setup-health-detect", "detect"),
      run("setup-health-help", "help")
    ])
  ]),
  section("profiles", "Profiles", [
    group("profiles-current", "Current", [
      run("profiles-current-current", "current", { find: "active" }),
      run("profiles-current-list", "ls"),
      run("profiles-current-use", "use <name>", { find: "switch active" }),
      run("profiles-current-list-profiles", "list profiles")
    ]),
    group("profiles-manage", "Manage", [
      run("profiles-manage-new", "new <name>", { find: "create" }),
      run("profiles-manage-remove", "remove <name>"),
      run("profiles-manage-clone", "profile clone <source> <target>"),
      run("profiles-manage-diff", "profile diff <left> <right>")
    ]),
    group("profiles-inspect", "Inspect", [
      run("profile-summary-show", "profile show"),
      run("profile-summary-inspect", "profile inspect"),
      run("profile-data-export", "profile export"),
      run("profile-data-import", "profile import <name>")
    ])
  ]),
  section("skills", "Skills", [
    group("skills-list", "List", [
      run("explore-skills-list", "list skills"),
      run("explore-skills-list-full", "list skills --detail full"),
      run("explore-everything-list", "list everything")
    ]),
    group("skills-search", "Search", [
      run("explore-skills-search", "search skills --query <text>"),
      run("explore-skills-search-verbose", "search skills --verbose --query <text>")
    ]),
    group("skills-manage", "Manage", [
      guide("profile-skills-add", "profile add-skill --interactive", "skill-add", { find: "import" }),
      guide("profile-skills-add-upstream", "profile add-skill --upstream <id> --path <repoPath>", "skill-add", {
        flowDefaults: { sourceMode: "upstream" },
        find: "import"
      }),
      guide("profile-skills-add-source", "profile add-skill --source <locator>", "skill-add", {
        flowDefaults: { sourceMode: "source" },
        find: "import"
      }),
      guide("profile-skills-remove", "profile remove-skill [name]", "skill-remove"),
      run("profile-skills-new", "profile new-skill <skillName>", { find: "create local" }),
      run("profile-skills-set", "profile set-skill [name] [skill]", { find: "enable disable manual" })
    ]),
    group("skills-refresh", "Refresh", [
      guide("profile-summary-refresh", "profile refresh", "profile-refresh"),
      guide("profile-summary-refresh-dry-run", "profile refresh --dry-run", "profile-refresh", { flowDefaults: { dryRun: true } }),
      guide("profile-summary-refresh-upstream", "profile refresh --upstream <id>", "profile-refresh", {
        flowDefaults: { requireUpstream: true }
      })
    ])
  ]),
  section("mcps", "MCPs", [
    group("mcps-list", "List", [run("explore-mcps-list", "list mcps")]),
    group("mcps-manage", "Manage", [
      guide("profile-mcp-add", "profile add-mcp", "mcp-add"),
      guide("profile-mcp-remove", "profile remove-mcp <profile> <server>", "mcp-remove"),
      run("profile-mcp-set", "profile set-mcp [name] [server]", { find: "enable disable" })
    ])
  ]),
  section("entities", "Commands and hooks", [
    group("entities-list", "List", [
      run("explore-commands-list", "list commands"),
      run("explore-hooks-list", "list hooks"),
      run("explore-instructions-list", "list instructions")
    ]),
    group("entities-manage", "Manage", [
      run("profile-command-add", "profile add-command [name] [command]"),
      run("profile-command-remove", "profile remove-command [name] [command]"),
      run("profile-hook-add", "profile add-hook [name] [hook]"),
      run("profile-hook-remove", "profile remove-hook [name] [hook]"),
      run("profile-include-set", "profile set-include <path>")
    ])
  ]),
  section("upstreams", "Upstreams", [
    group("upstreams-list", "List", [
      run("explore-upstreams-list", "list upstreams"),
      guide("explore-upstream-content", "list upstream-content --upstream <id>", "upstream-content", { find: "browse" })
    ]),
    group("upstreams-manage", "Manage", [
      guide("explore-upstream-add", "upstream add --source <locator>", "upstream-add", {
        flowDefaults: { variant: "upstream" },
        find: "register"
      }),
      guide("explore-upstream-remove", "upstream remove <id>", "upstream-remove", { flowDefaults: { variant: "upstream" } }),
      guide("profile-upstream-add", "profile add-upstream --source <locator>", "upstream-add", { flowDefaults: { variant: "profile" } }),
      guide("profile-upstream-remove", "profile remove-upstream <id>", "upstream-remove", { flowDefaults: { variant: "profile" } })
    ])
  ]),
  section("agents", "Agents", [
    group("agents-list", "List", [
      run("explore-agents-list", "list agents"),
      run("explore-agents-detect", "detect"),
      run("explore-agents-inventory", "agents inventory"),
      run("profile-agent-import", "profile import-agent <agent>", { find: "adopt share" })
    ]),
    group("agents-drift", "Drift", [
      run("explore-agents-drift", "agents drift --dry-run"),
      run("explore-agents-drift-apply", "agents drift", { find: "fix" })
    ])
  ])
];

function listActions(nodes) {
  return nodes.flatMap((node) => (node.children ? listActions(node.children) : [node]));
}

function describeArgument(argument) {
  return argument.required ? `<${argument.name()}>` : `[${argument.name()}]`;
}

/** Sections for the commands that `placedSections` leaves out, by the first word of their name. */
export function placeRemainingCommands(commands, placedSections) {
  const isPlaced = (name) => listActions(placedSections).some(({ label }) => label === name || label.startsWith(`${name} `));
  const groups = new Map();
  for (const { name, command } of commands.filter((item) => !isPlaced(item.name))) {
    const [root] = name.split(" ");
    const usage = [name, ...command.registeredArguments.map(describeArgument)].join(" ");
    groups.set(root, [...(groups.get(root) ?? []), run(`more-${name.replace(" ", "-")}`, usage)]);
  }
  const children = [...groups].map(([root, actions]) => group(`more-${root}-group`, root, actions));
  return children.length > 0 ? [section("more", "More commands", children)] : [];
}

const offeredCommands = listCommands(program).filter(({ name }) => !NOT_OFFERED.has(name.split(" ")[0]));
const EXPLORER_TREE = [...PLACED_SECTIONS, ...placeRemainingCommands(offeredCommands, PLACED_SECTIONS)];

export function createShellExplorerTree() {
  return structuredClone(EXPLORER_TREE);
}

function buildExplorerSearchText(node) {
  return [
    node.label,
    node.command,
    node.matchText,
    Array.isArray(node.children) ? node.children.map((child) => child.label).join(" ") : ""
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function flattenExplorerNode(node, context, depth, parentId, ancestorMatched) {
  const query = context.query;
  const selfMatches = query.length === 0 ? true : buildExplorerSearchText(node).includes(query);
  const hasChildren = Array.isArray(node.children) && node.children.length > 0;
  const childResults = hasChildren
    ? node.children.map((child) => flattenExplorerNode(child, context, depth + 1, node.id, ancestorMatched || selfMatches))
    : [];
  const visibleChildResults = childResults.filter((result) => result.include);
  const hasVisibleDescendants = visibleChildResults.length > 0;
  const include = query.length === 0 ? true : selfMatches || hasVisibleDescendants || ancestorMatched;

  if (!include) {
    return { include: false, rows: [], expandedIds: new Set() };
  }

  const expandedIds = new Set();
  const expanded = hasChildren
    ? (query.length > 0 ? ancestorMatched || selfMatches || hasVisibleDescendants : context.expandedIds.has(node.id))
    : false;

  if (expanded) {
    expandedIds.add(node.id);
  }
  visibleChildResults.forEach((result) => {
    result.expandedIds.forEach((id) => expandedIds.add(id));
  });

  const row = {
    id: node.id,
    label: node.label,
    kind: node.kind,
    mode: node.mode ?? null,
    command: node.command ?? null,
    flowId: node.flowId ?? null,
    flowDefaults: node.flowDefaults ?? null,
    depth,
    hasChildren,
    expanded,
    isMatch: query.length > 0 && selfMatches,
    parentId
  };

  return {
    include: true,
    rows: [row, ...(expanded ? visibleChildResults.flatMap((result) => result.rows) : [])],
    expandedIds
  };
}

/** The first section starts open. */
export function getShellExplorerDefaultExpandedIds(tree = createShellExplorerTree()) {
  return tree.slice(0, 1).map((node) => node.id);
}

export function flattenShellExplorerTree(tree = createShellExplorerTree(), options = {}) {
  const expandedIds = options.expandedIds instanceof Set
    ? options.expandedIds
    : new Set(Array.isArray(options.expandedIds) ? options.expandedIds : getShellExplorerDefaultExpandedIds(tree));
  const query = String(options.filter ?? "").trim().toLowerCase();

  const results = tree.map((node) => flattenExplorerNode(node, { expandedIds, query }, 0, null, false));
  return {
    rows: results.flatMap((result) => result.rows),
    expandedIds: new Set(results.flatMap((result) => [...result.expandedIds]))
  };
}
