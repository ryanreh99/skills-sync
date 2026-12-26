import { DRIFT_ENTITIES, hasErrorDrift } from "../../infra/internal/agent-drift.js";
import { logInfo, logWarn } from "../../infra/internal/core.js";
import { ENTITY_NAMES } from "../../infra/internal/entity-surfaces.js";
import { listExtraMcpServers } from "../../infra/internal/mcp-adoption.js";
import {
  accent,
  danger,
  formatBadge,
  muted,
  renderKeyValueRows,
  renderSection,
  renderTable,
  success,
  warning
} from "../../infra/internal/terminal-ui.js";
import { EXIT_FINDINGS } from "../../shared/errors.js";
import { renderParseErrors, toPublicParseErrors } from "./agent-inventory-presenter.js";

const ISSUES_SHOWN = 3; // The class summary above them counts all, and --format json lists them.

function isInSync({ summary, classes }) {
  return summary.extraTotal === 0 && summary.parseErrors === 0 && classes.length === 0;
}

// "drifted" is what makes the command exit 1. An agent with warnings alone reads as "ok", so real drift stands out.
function formatStatus(agent) {
  if (!agent.installed) {
    return muted(agent.leftOut ? "left out" : "not installed");
  }
  if (isInSync(agent)) {
    return success("in sync");
  }
  if (hasErrorDrift(agent)) {
    return danger("drifted");
  }
  const warnings = agent.classes.length;
  return `${success("ok")}${muted(` (${warnings} warning${warnings === 1 ? "" : "s"})`)}`;
}

function formatCount(count) {
  return { text: count > 0 ? warning(String(count)) : success("0"), align: "right" };
}

function listBadges({ drift }) {
  return ENTITY_NAMES.flatMap((name) => {
    const { key } = DRIFT_ENTITIES.find((entity) => entity.name === name);
    return Object.entries(drift[key])
      .filter(([, ids]) => ids.length > 0)
      .map(([kind, ids]) => formatBadge(name === "instructions" ? `${name}-${kind}` : `${name}-${kind}:${ids.length}`, "warning"));
  });
}

function renderAgentDetails(agent) {
  const byClass = Object.entries(agent.summary.byClass).map(([code, count]) => `${code}=${count}`);
  const lines = [
    accent(agent.tool),
    renderKeyValueRows([
      { key: "Surface", value: agent.managedSurface },
      { key: "Installed", value: agent.installed ? success("yes") : warning("no") },
      { key: "Class Summary", value: byClass.join(", ") || muted("(none)") }
    ])
  ];
  if (agent.parseErrors.length > 0) {
    lines.push(renderSection("Parse Errors", { count: agent.parseErrors.length }), renderParseErrors(agent.parseErrors));
  }
  if (agent.classes.length > 0) {
    const paintSeverity = (severity) => (severity === "error" ? danger(severity) : warning(severity));
    lines.push(
      renderSection("Issues", { count: agent.classes.length }),
      renderTable(
        ["Class", "Severity", "Message"],
        agent.classes.slice(0, ISSUES_SHOWN).map((issue) => [issue.code, paintSeverity(issue.severity), issue.message])
      )
    );
  }
  const badges = listBadges(agent);
  if (badges.length > 0) {
    lines.push(renderSection("Drift Summary"), `  ${badges.join(" ")}`);
  }
  return lines.join("\n");
}

function renderDrift({ profile, expected, agents }) {
  const overview = [
    renderSection("Agent Drift"),
    renderKeyValueRows([
      { key: "Profile", value: accent(profile) },
      ...DRIFT_ENTITIES.map(({ key, label }) => ({ key: `Expected ${label}`, value: String(expected[key].length) }))
    ]),
    "",
    renderSection("Agents", { count: agents.length }),
    renderTable(
      ["Agent", "Status", "Missing", "Extra", "Changed", "Warnings", "Parse"],
      agents.map(({ summary, ...agent }) => [
        accent(agent.tool),
        formatStatus({ summary, ...agent }),
        formatCount(summary.missingTotal),
        formatCount(summary.extraTotal),
        formatCount(summary.changedTotal),
        formatCount(summary.featureWarnings),
        formatCount(summary.parseErrors)
      ])
    )
  ].join("\n");
  const detailed = agents.filter((agent) => !isInSync(agent));
  if (detailed.length === 0) {
    return overview;
  }
  const details = `${renderSection("Details", { count: detailed.length })}\n${detailed.map(renderAgentDetails).join("\n\n")}`;
  return `${overview}\n\n${details}`.trimEnd();
}

/** Drift sets the exit code, so the command can guard a commit. Warnings never go away, so they do not. */
export function presentAgentDrift(drift, { format = "text", stream = process.stdout } = {}) {
  if (drift.agents.some(hasErrorDrift)) {
    process.exitCode = EXIT_FINDINGS;
  }
  if (format === "json") {
    const agents = drift.agents.map((agent) => ({ ...agent, parseErrors: toPublicParseErrors(agent.parseErrors) }));
    stream.write(`${JSON.stringify({ ...drift, agents }, null, 2)}\n`);
    return;
  }
  stream.write(`${renderDrift(drift)}\n`);
  const extras = listExtraMcpServers(drift);
  if (extras.length > 0) {
    logInfo(
      `Not in the profile, left alone: ${extras.map(({ name, tool }) => `${name} (${tool})`).join(", ")}. ` +
        "Copy one into the profile with 'agents drift --adopt <server>'."
    );
  }
}

/** What `--adopt` took from the agents. Warnings go to stderr, so JSON output stays readable. */
export function presentAdoption({ added, leftInAgent, plainSecrets, unresolved, conflicts }, profileName, { format = "text" } = {}) {
  if (format !== "json") {
    if (added.length > 0) {
      logInfo(`Adopted ${added.length} MCP server${added.length === 1 ? "" : "s"} into profile '${profileName}': ${added.join(", ")}`);
    }
    for (const { name, tool, fields } of leftInAgent) {
      logInfo(`MCP server '${name}': ${fields.join(", ")} stays a setting of ${tool} alone.`);
    }
  }
  for (const { name, places } of plainSecrets) {
    logWarn(
      `MCP server '${name}' holds a plain secret (${places.join(", ")}). ` +
        `The profile stores it as text and every agent gets it. To limit it, run: profile set-mcp ${name} --agents <ids>`
    );
  }
  for (const { name, tool, reason } of unresolved) {
    logWarn(`MCP server '${name}' was not adopted from ${tool} and stays as it is: ${reason}.`);
    process.exitCode = EXIT_FINDINGS;
  }
  for (const { name, keptTool, ignoredTool } of conflicts) {
    logWarn(`MCP server conflict for '${name}': kept ${keptTool}, ignored ${ignoredTool}.`);
  }
}
