import fs from "fs-extra";
import path from "node:path";

// "Run this skill only when I ask" has no shared spelling. Claude Code, Cursor and Copilot CLI read
// `disable-model-invocation` in SKILL.md, Codex reads agents/openai.yaml, and Gemini CLI has neither.

const FRONTMATTER_PATTERN = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/;
const MANUAL_LINE = /^disable-model-invocation[ \t]*:[ \t]*(.*?)[ \t]*$/m;
const CODEX_POLICY_LINE = /^([ \t]+)allow_implicit_invocation[ \t]*:.*$/m;

/** True when SKILL.md itself asks to be started only by the user. */
export function isManualOnlyMarkdown(markdown) {
  const frontmatter = String(markdown ?? "").match(FRONTMATTER_PATTERN)?.[2] ?? "";
  const value = frontmatter.match(MANUAL_LINE)?.[1] ?? "";
  return /^["']?true["']?(?:\s+#.*)?$/i.test(value);
}

export function setMarkdownInvocation(markdown, invocation) {
  const text = String(markdown ?? "");
  const match = text.match(FRONTMATTER_PATTERN);
  if (!match) {
    return text;
  }
  const [whole, open, frontmatter, close] = match;
  const newline = open.endsWith("\r\n") ? "\r\n" : "\n";
  const kept = frontmatter.split(/\r?\n/).filter((line) => !MANUAL_LINE.test(line));
  if (invocation === "manual") {
    kept.push("disable-model-invocation: true");
  }
  return `${open}${kept.join(newline)}${close}${text.slice(whole.length)}`;
}

/** Sets the policy in agents/openai.yaml by line, because the rest of the file belongs to the skill's author. */
export function setCodexInvocation(yaml, invocation, { override = false } = {}) {
  const text = String(yaml ?? "").replace(/\s+$/, "");
  const allowed = invocation === "manual" ? "false" : "true";
  if (CODEX_POLICY_LINE.test(text)) {
    return override ? `${text.replace(CODEX_POLICY_LINE, `$1allow_implicit_invocation: ${allowed}`)}\n` : `${text}\n`;
  }
  if (/^policy[ \t]*:[ \t]*\{/m.test(text)) {
    return `${text.replace(/^(policy[ \t]*:[ \t]*\{)[ \t]*/m, (_, open) => `${open} allow_implicit_invocation: ${allowed}, `)}\n`;
  }
  if (/^policy[ \t]*:[ \t]*(?:#.*)?$/m.test(text)) {
    const indent = text.match(/^policy[ \t]*:[^\n]*\n([ \t]+)\S/m)?.[1] ?? "  ";
    return `${text.replace(/^(policy[ \t]*:[^\n]*)$/m, `$1\n${indent}allow_implicit_invocation: ${allowed}`)}\n`;
  }
  return `${text.length > 0 ? `${text}\n` : ""}policy:\n  allow_implicit_invocation: ${allowed}\n`;
}

/**
 * Writes the invocation rule into one agent's copy of a skill. `invocation` is the profile's choice and
 * wins over the author's; without one, a manual-only SKILL.md is translated for Codex.
 */
export async function applySkillInvocation(skillPath, { manualOnly = "none", invocation = null } = {}) {
  const markdownPath = path.join(skillPath, "SKILL.md");
  if (manualOnly === "none" || !(await fs.pathExists(markdownPath))) {
    return;
  }
  const markdown = await fs.readFile(markdownPath, "utf8");
  if (manualOnly === "frontmatter") {
    if (invocation && isManualOnlyMarkdown(markdown) !== (invocation === "manual")) {
      await fs.writeFile(markdownPath, setMarkdownInvocation(markdown, invocation), "utf8");
    }
    return;
  }
  const wanted = invocation ?? (isManualOnlyMarkdown(markdown) ? "manual" : null);
  const policyPath = path.join(skillPath, "agents", "openai.yaml");
  const hasPolicyFile = await fs.pathExists(policyPath);
  // Codex starts skills on its own by default, so "auto" only matters when a file says otherwise.
  if (!wanted || (wanted === "auto" && !hasPolicyFile)) {
    return;
  }
  const current = hasPolicyFile ? await fs.readFile(policyPath, "utf8") : "";
  if (wanted === "auto" && !CODEX_POLICY_LINE.test(current)) {
    return;
  }
  await fs.ensureDir(path.dirname(policyPath));
  await fs.writeFile(policyPath, setCodexInvocation(current, wanted, { override: Boolean(invocation) }), "utf8");
}
