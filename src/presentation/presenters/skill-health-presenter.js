import { accent, danger, muted, renderKeyValueRows, renderSection, success, warning } from "../../infra/internal/terminal-ui.js";
import { EXIT_FINDINGS } from "../../shared/errors.js";

const LABELS = {
  error: (stream) => danger("problem", stream),
  warning: (stream) => warning("warning", stream),
  info: (stream) => muted("note", stream)
};
const ORDER = ["error", "warning", "info"];

function formatTokens(value) {
  return `about ${value.toLocaleString("en-US")} tokens`;
}

export function presentSkillHealth(report, { format = "text", stream = process.stdout } = {}) {
  if (report.summary.errors > 0) {
    process.exitCode = EXIT_FINDINGS;
  }
  if (format === "json") {
    stream.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const lines = [renderSection("Skill Check", { stream })];
  lines.push(
    renderKeyValueRows(
      [
        { key: "Profile", value: accent(report.profile, stream) },
        { key: "Skills", value: String(report.summary.skills) },
        { key: "Result", value: report.summary.errors + report.summary.warnings === 0 ? success("no problems", stream) : `${report.summary.errors} problem(s), ${report.summary.warnings} warning(s)` }
      ],
      { stream }
    )
  );
  for (const skill of report.skills.filter((item) => item.issues.length > 0)) {
    lines.push("", accent(skill.name, stream));
    for (const issue of [...skill.issues].sort((left, right) => ORDER.indexOf(left.severity) - ORDER.indexOf(right.severity))) {
      lines.push(`  ${LABELS[issue.severity](stream)}: ${issue.message}`);
    }
  }

  lines.push("", renderSection("Size", { stream }));
  const largest = [...report.skills].sort((left, right) => right.bodyTokens - left.bodyTokens).slice(0, 5);
  lines.push(
    renderKeyValueRows(
      [
        ...Object.entries(report.listingTokens).map(([agent, tokens]) => ({ key: `Skill list, ${agent}`, value: formatTokens(tokens) })),
        ...largest.map((skill) => ({ key: skill.name, value: formatTokens(skill.bodyTokens) }))
      ],
      { stream }
    )
  );
  if ("claude" in report.listingTokens) {
    lines.push(
      "",
      `Claude Code gives the whole skill list ${report.limits.claudeListingShare * 100}% of its context: 2,000 tokens on a 200,000-token model, ` +
        "10,000 on a 1,000,000-token one. Its own skills and plugins share that space. Past it, the skills you use least lose their description."
    );
  }
  if (report.codexHidesDescriptions) {
    lines.push(
      "",
      "Codex CLI 0.176 and later choose skills by name alone. To show it the descriptions, set omit_skill_descriptions = false under [features] in ~/.codex/config.toml."
    );
  }
  stream.write(`${lines.join("\n")}\n`);
}
