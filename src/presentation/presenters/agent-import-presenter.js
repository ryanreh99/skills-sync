import { groupByKind } from "../../infra/internal/agent-own-items.js";
import { renderSection, renderSimpleList } from "../../infra/internal/terminal-ui.js";

function describeSecrets(item) {
  return item.secrets?.length > 0 ? ` (holds a plain secret: ${item.secrets.join(", ")})` : "";
}

/** What an agent has of its own: the items an import can take, and why it leaves the others. */
export function presentOwnItems({ agent, items, left }, profileName, { stream = process.stdout } = {}) {
  const sections = groupByKind(items).map((kind) => [kind.title, kind.items.map((item) => `${item.name}${describeSecrets(item)}`)]);
  if (left.length > 0) {
    const lines = groupByKind(left).flatMap((kind) => kind.items.map((item) => `${kind.noun} '${item.name}': ${item.reason}.`));
    sections.push(["Left alone", lines]);
  }
  stream.write(`In ${agent.name}, outside profile '${profileName}':\n`);
  for (const [title, lines] of sections) {
    stream.write(`\n${renderSection(title, { count: lines.length, stream })}\n${renderSimpleList(lines)}\n`);
  }
  stream.write("\n");
}
