import { muted, renderTable } from "../../infra/internal/terminal-ui.js";

const TEXT_RESULT_LIMIT = 20; // More rows than this scroll the best matches off the screen.

export function presentSearchResults(results, { query, format = "text", stream = process.stdout } = {}) {
  if (format === "json") {
    stream.write(`${JSON.stringify(results, null, 2)}\n`);
    return;
  }
  if (results.length === 0) {
    stream.write(`No skills matched "${query}".\n`);
    return;
  }
  const rows = results.slice(0, TEXT_RESULT_LIMIT).map((result) => [
    result.upstream ? `${result.sourceScope}:${result.upstream}` : result.sourceScope,
    result.path,
    result.title || muted("-", stream)
  ]);
  stream.write(`${renderTable(["Scope", "Path", "Title"], rows, { stream })}\n`);
  const hidden = results.length - rows.length;
  if (hidden > 0) {
    stream.write(`${muted(`Showing top ${TEXT_RESULT_LIMIT} matches. ${hidden} additional match(es) hidden.`)}\n`);
  }
}
