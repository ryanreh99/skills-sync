import { logInfo } from "../../infra/internal/core.js";
import { renderTable } from "../../infra/internal/terminal-ui.js";

const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`;

/** Shows what a setup would install, before anyone agrees to it. */
export function presentSetup({ counts, runs, servers, reads }, place, { stream = process.stdout } = {}) {
  logInfo(
    `Found in ${place}: ${count(counts.profiles, "profile")}, ${count(counts.skills, "own skill")}, ` +
      `${count(counts.importedSkills, "imported skill")}, ${count(counts.commands, "command")}, ` +
      `instructions in ${count(counts.withInstructions, "profile")}.`
  );
  const tables = [
    ["Hooks run these commands on this computer", ["Profile", "Hook", "Event", "Runs"], runs],
    ["Agents start or connect to these MCP servers", ["Profile", "Server", "Runs"], servers],
    ["Agents read these files of this computer as instructions", ["Profile", "File"], reads]
  ].filter(([, , rows]) => rows.length > 0);
  for (const [title, headers, rows] of tables) {
    stream.write(`\n${title}:\n${renderTable(headers, rows.map(Object.values), { stream })}\n`);
  }
  if (tables.length > 0) {
    stream.write("\n");
  }
}
