import { formatHookName } from "../../infra/internal/agent-inventory.js";
import { toCanonicalManagedName } from "../../infra/internal/mcp-config.js";
import {
  accent,
  danger,
  muted,
  renderKeyValueRows,
  renderSection,
  renderSimpleList,
  renderTable,
  success,
  warning
} from "../../infra/internal/terminal-ui.js";
import { maskMcpServerSecrets } from "../../shared/mask-mcp-server.js";
import { redactPathDetails, sortStrings, uniqueSorted } from "../../shared/text.js";

/** `vendor__team__tool` is how an agent that looks one folder deep gets the skill `team/tool`. */
function toDisplayName(skillPath) {
  const alias = skillPath.startsWith("vendor__") ? skillPath.slice("vendor__".length) : "";
  return alias.includes("__") ? alias.split("__").join("/") : skillPath;
}

const LISTS = [
  { title: "Skills", names: ({ skills }) => uniqueSorted(skills.map(toDisplayName)) },
  { title: "MCP Servers", names: ({ mcpServers }) => uniqueSorted(mcpServers.map((server) => toCanonicalManagedName(server.name))) },
  { title: "Commands", names: ({ commands }) => sortStrings(commands.map((command) => command.name)) },
  { title: "Hooks", names: ({ hooks }) => sortStrings(hooks.map(formatHookName)) }
];

export function renderParseErrors(parseErrors) {
  if (parseErrors.length === 0) {
    return renderSimpleList([success("none")]);
  }
  return renderSimpleList(parseErrors.map((issue) => `[${danger(issue.kind)}] ${redactPathDetails(issue.message)}`));
}

export function toPublicParseErrors(parseErrors) {
  return parseErrors.map(({ kind, message }) => ({ kind, message: redactPathDetails(message) }));
}

function describeInstructions({ paths, inventory }) {
  if (!paths.instructions) {
    return muted("unsupported");
  }
  const [file] = inventory.instructions;
  return file ? `${file.name} (${file.bytes} bytes)` : muted("absent");
}

function renderAgent(agent) {
  const lists = LISTS.map(({ title, names }) => ({ title, names: names(agent.inventory) }));
  const countOf = (title) => String(lists.find((list) => list.title === title).names.length);
  const rows = [
    ["Status", agent.installed ? success("detected") : agent.leftOut ? muted("left out") : warning("not detected")],
    ["Surface", agent.managedSurface],
    ["Skills", countOf("Skills")],
    ["Commands", countOf("Commands")],
    ["MCP Servers", countOf("MCP Servers")],
    ["Hooks", countOf("Hooks")],
    ["Instructions", describeInstructions(agent)],
    ["Parse Errors", agent.parseErrors.length === 0 ? success("none") : warning(String(agent.parseErrors.length))]
  ];
  const sections = lists.map(({ title, names }) => [
    renderSection(title, { count: names.length }),
    names.length === 0 ? renderSimpleList([]) : renderTable(["Name"], names.map((name) => [name]))
  ]);
  sections.push([renderSection("Parse Errors", { count: agent.parseErrors.length }), renderParseErrors(agent.parseErrors)]);
  return [
    accent(agent.tool),
    renderKeyValueRows(rows.map(([key, value]) => ({ key, value }))),
    ...sections.flatMap((section) => ["", ...section])
  ].join("\n");
}

function toPublicAgent(agent) {
  return {
    tool: agent.tool,
    name: agent.name,
    managedSurface: agent.managedSurface,
    hasNonMcpConfig: agent.hasNonMcpConfig,
    hasNonHookConfig: agent.hasNonHookConfig,
    installed: agent.installed,
    leftOut: agent.leftOut,
    installReason: agent.installReason,
    hasSkillsPath: agent.exists.skills,
    hasCommandsPath: agent.exists.commands,
    hasMcpPath: agent.exists.mcp,
    hasHooksPath: agent.exists.hooks,
    hasInstructionsPath: agent.exists.instructions,
    inventory: { ...agent.inventory, mcpServers: agent.inventory.mcpServers.map(maskMcpServerSecrets) },
    notes: agent.metadata.notes,
    support: agent.metadata.support,
    parseErrors: toPublicParseErrors(agent.parseErrors)
  };
}

export function presentAgentInventory({ os, agents }, { format = "text", stream = process.stdout } = {}) {
  if (format === "json") {
    stream.write(`${JSON.stringify({ os, agents: agents.map(toPublicAgent) }, null, 2)}\n`);
    return;
  }
  const host = `${renderSection("Host")}\n${renderKeyValueRows([{ key: "OS", value: accent(os) }])}`;
  stream.write(`${[host, ...agents.map(renderAgent)].join("\n\n")}\n`);
}

export function presentDetectedAgents({ agents }, { format = "text", stream = process.stdout } = {}) {
  const ids = agents.filter((agent) => agent.installed).map((agent) => agent.tool);
  if (format === "json") {
    stream.write(`${JSON.stringify(ids, null, 2)}\n`);
    return;
  }
  stream.write(ids.length > 0 ? ids.map((id) => `${id}\n`).join("") : "No agents detected.\n");
}
