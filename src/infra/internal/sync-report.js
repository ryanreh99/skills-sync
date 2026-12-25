// Prints what a sync or an unlink would do, grouped so that agents which get the same things share a line.
import { logInfo } from "./core.js";

const MAX_NAMES = 12; // Longer lists of new or changed entries are cut; what is removed, kept or saved is always shown whole.

const ACTIONS = [
  { id: "create", title: "Create" },
  { id: "update", title: "Update" },
  { id: "remove", title: "Remove", showsAll: true },
  { id: "keep", title: "Keep yours", showsAll: true, showsPaths: true },
  { id: "save", title: "Save your version first", showsAll: true, showsPaths: true }
];

const SURFACE_LABELS = {
  skills: "skills",
  commands: "commands",
  mcp: "MCP servers",
  hooks: "hooks",
  instructions: "instructions"
};

function formatNames(names, showsAll) {
  const shown = showsAll ? names : names.slice(0, MAX_NAMES);
  const rest = names.length - shown.length;
  return `${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** Agents with the same list of names share one line. */
function formatEntries(entries, showsAll) {
  const namesBySubject = new Map();
  for (const { tool, surface, name } of entries) {
    const key = JSON.stringify([surface, tool]);
    namesBySubject.set(key, [...(namesBySubject.get(key) ?? []), name]);
  }
  const toolsByLine = new Map();
  for (const [key, names] of namesBySubject) {
    const [surface, tool] = JSON.parse(key);
    const line = `${SURFACE_LABELS[surface] ?? "files"}: ${formatNames([...new Set(names)], showsAll)}`;
    toolsByLine.set(line, [...(toolsByLine.get(line) ?? []), tool]);
  }
  return [...toolsByLine].map(([line, tools]) => `${[...new Set(tools)].join(", ")} ${line}`);
}

/** The lines for a plan's report, as `Create`, `Update`, ... each followed by what it covers. */
export function formatReport(report) {
  return ACTIONS.flatMap(({ id, title, showsAll, showsPaths }) => {
    const entries = report.filter((entry) => entry.action === id);
    if (entries.length === 0) {
      return [];
    }
    const lines = showsPaths
      ? [...new Set(entries.map((entry) => `${entry.path}${entry.to ? ` -> ${entry.to}` : ""}${entry.note ? ` (${entry.note})` : ""}`))]
      : formatEntries(entries, showsAll);
    return [`${title}:`, ...lines.map((line) => `  ${line}`)];
  });
}

export function printReport(report) {
  const lines = formatReport(report);
  for (const line of lines.length > 0 ? lines : ["Nothing would change."]) {
    logInfo(line);
  }
}
