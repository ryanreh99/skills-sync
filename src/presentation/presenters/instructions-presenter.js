import path from "node:path";
import { logInfo, logWarn } from "../../infra/internal/core.js";
import { renderAgentTable } from "../../infra/internal/instructions-view.js";
import { renderTable } from "../../infra/internal/terminal-ui.js";

function describeDelivery(include) {
  if (include.inPack) {
    return "its text";
  }
  return include.enabled ? "its text, or the line if the agent follows it" : "the line";
}

export function presentInstructions({ profile, instructions }, { format = "text", stream = process.stdout } = {}) {
  if (format === "json") {
    stream.write(`${JSON.stringify({ profile, instructions }, null, 2)}\n`);
    return;
  }
  if (!instructions.present) {
    stream.write("(no instructions)\n");
    return;
  }
  const files = instructions.parts.map((part) => [part.name, String(part.bytes), part.path]);
  const includes = instructions.includes.map((item) => [
    `@${item.path}`,
    `${path.basename(item.file)}:${item.line}`,
    describeDelivery(item)
  ]);
  const tables = [
    renderTable(["File", "Bytes", "Path"], files, { stream }),
    ...(includes.length > 0 ? [renderTable(["Include", "Line", "Agents get"], includes, { stream })] : []),
    renderAgentTable(instructions.agents),
    ...(instructions.unfollowed ? [`  ${instructions.unfollowed}`] : [])
  ];
  stream.write(`${tables.join("\n\n")}\n`);
  instructions.problems.forEach((message) => logWarn(message));
}

export function presentIncludeChange({ target, include, enabled }) {
  logInfo(
    enabled
      ? `Agents that do not follow '@${include}' get the text of the file. Each sync reads it again.`
      : `Every agent gets the line that names '${target}', not the text of the file.`
  );
}
