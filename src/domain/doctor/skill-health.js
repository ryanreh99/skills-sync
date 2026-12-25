// Problems in a skill that only show up inside an agent: it is not loaded, not chosen, or half forgotten.

const FRONTMATTER_PATTERN = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const BYTES_PER_TOKEN = 4;

export const SKILL_LIMITS = Object.freeze({
  nameLength: 64,
  descriptionLength: 1024,
  claudeDescriptionLength: 1536,
  // Claude Code keeps this much of each skill when it summarizes a long chat.
  claudeKeptTokens: 5000,
  claudeListingShare: 0.01
});

export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / BYTES_PER_TOKEN);
}

function readScalar(frontmatter, key) {
  const lines = frontmatter.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^${key}[ \\t]*:`).test(line));
  if (start === -1) {
    return null;
  }
  const first = lines[start].slice(lines[start].indexOf(":") + 1).trim();
  const continuation = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) {
      break;
    }
    continuation.push(line.trim());
  }
  const isBlock = /^[|>][-+]?\d*$/.test(first);
  return { raw: first, isBlock, text: [isBlock ? "" : first, ...continuation].join(" ").trim() };
}

function unquote(text) {
  const match = text.match(/^(["'])([\s\S]*)\1$/);
  return match ? match[2] : text;
}

/** Plain values that YAML readers reject or read differently from what was meant. */
function findYamlProblem({ raw, isBlock, text }) {
  if (isBlock || text.length === 0) {
    return null;
  }
  if (/^["']/.test(raw)) {
    return /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/.test(text) ? null : "its quotes do not match";
  }
  if (/:\s/.test(text)) {
    return "it contains ': ' without quotes";
  }
  if (/\s#/.test(text)) {
    return "everything after ' #' is read as a comment";
  }
  return /^[[\]{}@`%&*!|>?,]/.test(text) ? `it starts with '${text[0]}' without quotes` : null;
}

function headingsAfter(body, tokens) {
  const limit = tokens * BYTES_PER_TOKEN;
  const headings = [];
  let bytes = 0;
  let isFenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      isFenced = !isFenced;
    }
    const heading = isFenced ? null : line.match(/^#{1,3}\s+(.+?)\s*#*$/);
    if (heading && bytes >= limit) {
      headings.push(heading[1]);
    }
    bytes += Buffer.byteLength(line, "utf8") + 1;
  }
  return headings;
}

const CLAUDE_ONLY = [
  { feature: "context: fork", in: "frontmatter", pattern: /^context[ \t]*:[ \t]*fork/m },
  { feature: "hooks in the header", in: "frontmatter", pattern: /^hooks[ \t]*:/m },
  { feature: "$ARGUMENTS", in: "body", pattern: /\$ARGUMENTS\b/ },
  { feature: "!`command` output", in: "body", pattern: /(?:^|[^`\w])!`[^`\n]+`/m },
  { feature: "${CLAUDE_SKILL_DIR}", in: "body", pattern: /\$\{?CLAUDE_(?:SKILL_DIR|PLUGIN_ROOT)/ }
];

function listNames(names, limit = 6) {
  const shown = names.slice(0, limit).join(", ");
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
}

/**
 * @param {{ name: string, markdown: string, agents: string[], isManualOnly: boolean, agentsWithoutManualOnly: string[] }} skill
 */
export function checkSkill({ name, markdown, agents, isManualOnly, agentsWithoutManualOnly }) {
  const issues = [];
  const add = (severity, code, message) => issues.push({ severity, code, message });
  const text = String(markdown ?? "");
  const match = text.match(FRONTMATTER_PATTERN);
  const frontmatter = match?.[1] ?? "";
  const body = match ? text.slice(match[0].length) : text;
  const description = readScalar(frontmatter, "description");
  const declaredName = readScalar(frontmatter, "name");
  const descriptionText = description ? unquote(description.text) : "";
  const bodyTokens = estimateTokens(body);

  if (!match) {
    add("error", "missing-header", "SKILL.md does not start with a '---' header holding a name and a description, so agents skip the skill.");
  } else if (descriptionText.length === 0) {
    add("error", "missing-description", "It has no description. Codex and Gemini CLI skip such a skill, and other agents cannot tell when to use it.");
  } else if (/^TODO\b/i.test(descriptionText)) {
    add("warning", "placeholder-description", "Its description is still the placeholder. Say what the skill does and when to use it.");
  }
  if (match && !declaredName?.text) {
    add("warning", "missing-name", "It has no name. Gemini CLI skips such a skill.");
  }
  if (declaredName && unquote(declaredName.text).length > SKILL_LIMITS.nameLength) {
    add("error", "long-name", `Its name is longer than ${SKILL_LIMITS.nameLength} characters, which Codex rejects.`);
  }
  for (const [key, scalar] of [["name", declaredName], ["description", description]]) {
    const problem = scalar ? findYamlProblem(scalar) : null;
    if (problem) {
      add("warning", "ambiguous-yaml", `Its ${key} may be misread: ${problem}. Put the ${key} in double quotes.`);
    }
  }
  if (descriptionText.length > SKILL_LIMITS.claudeDescriptionLength) {
    add("warning", "long-description", `Its description has ${descriptionText.length} characters. Claude Code cuts it at ${SKILL_LIMITS.claudeDescriptionLength}, and other agents allow ${SKILL_LIMITS.descriptionLength}.`);
  } else if (descriptionText.length > SKILL_LIMITS.descriptionLength) {
    add("warning", "long-description", `Its description has ${descriptionText.length} characters. The shared standard and Copilot CLI allow ${SKILL_LIMITS.descriptionLength}.`);
  }
  if (agents.includes("claude") && bodyTokens > SKILL_LIMITS.claudeKeptTokens) {
    const lost = headingsAfter(body, SKILL_LIMITS.claudeKeptTokens);
    add(
      "warning",
      "long-body",
      `It is about ${bodyTokens.toLocaleString("en-US")} tokens. After Claude Code summarizes a long chat it keeps the first ` +
        `${SKILL_LIMITS.claudeKeptTokens.toLocaleString("en-US")}${lost.length > 0 ? `, so these sections can be lost: ${listNames(lost)}` : ""}. ` +
        "Put the rules that matter most first, and move detail into separate files."
    );
  }
  if (isManualOnly) {
    const ignoring = agents.filter((agent) => agentsWithoutManualOnly.includes(agent));
    if (ignoring.length > 0) {
      add("warning", "manual-only-ignored", `It should run only when you ask, but ${ignoring.join(", ")} cannot be told that and may start it.`);
    }
    if (agents.includes("copilot")) {
      add("info", "manual-only-copilot", "Some Copilot CLI versions cannot find a skill that runs only when asked (github/copilot-cli#4438).");
    }
  }
  const others = agents.filter((agent) => agent !== "claude");
  const claudeOnly = CLAUDE_ONLY.filter((item) => item.pattern.test(item.in === "frontmatter" ? frontmatter : body)).map((item) => item.feature);
  if (others.length > 0 && claudeOnly.length > 0) {
    add("info", "claude-only", `It uses ${claudeOnly.join(", ")}, which only Claude Code acts on. ${others.join(", ")} read it as plain text or ignore it.`);
  }
  return { name, bodyTokens, listingTokens: estimateTokens(`- ${name}: ${descriptionText}\n`), descriptionLength: descriptionText.length, issues };
}
