import fs from "fs-extra";
import path from "node:path";
import { SKILL_LIMITS, checkSkill } from "../../domain/doctor/skill-health.js";
import { discoverBundledSkills } from "./adapters/common.js";
import { loadAgentIntegrations } from "./agent-integrations.js";
import { getStatePath } from "./bindings.js";
import { loadEffectiveTargets } from "./config.js";
import { RUNTIME_INTERNAL_ROOT, detectOsName, expandTargetPath, logWarn } from "./core.js";
import { isManualOnlyMarkdown } from "./skill-invocation.js";
import { getSkillSetting, isSkillSentToAgent } from "./skill-settings.js";

export const SYNC_WARNING_CODES = new Set(["missing-header", "missing-description", "long-name", "ambiguous-yaml", "long-body"]);
const SYNC_WARNING_LIMIT = 5;

async function codexHidesDescriptions() {
  const targets = await loadEffectiveTargets(detectOsName()).catch(() => null);
  const configPath = targets?.codex?.mcpConfig ? expandTargetPath(targets.codex.mcpConfig, detectOsName()) : null;
  const content = configPath ? await fs.readFile(configPath, "utf8").catch(() => "") : "";
  return !/^\s*(?:features\.)?omit_skill_descriptions\s*=\s*false\b/m.test(content);
}

/** Checks the skills of the profile that was synced last, for the agents that received them. */
export async function buildSkillHealthReport() {
  const commonRoot = path.join(RUNTIME_INTERNAL_ROOT, "common");
  const bundle = await fs.readJson(path.join(commonRoot, "bundle.json")).catch(() => null);
  if (!bundle) {
    throw new Error("No synced profile found. Run sync, then doctor --skills.");
  }
  const settings = await fs.readJson(path.join(commonRoot, "skill-settings.json")).catch(() => null);
  const integrations = await loadAgentIntegrations();
  const state = await fs.readJson(await getStatePath()).catch(() => null);
  const managed = new Set((state?.bindings ?? []).map((binding) => binding.tool));
  const agentIds = integrations.map((item) => item.id).filter((id) => managed.size === 0 || managed.has(id));
  const agentsWithoutManualOnly = integrations.filter((item) => item.support?.skills?.manualOnly === "none").map((item) => item.id);

  const skills = [];
  const listing = Object.fromEntries(agentIds.map((id) => [id, 0]));
  for (const name of (await discoverBundledSkills(path.join(commonRoot, "skills"))).sort((left, right) => left.localeCompare(right))) {
    const agents = agentIds.filter((id) => isSkillSentToAgent(settings, name, id));
    if (agents.length === 0) {
      continue;
    }
    const markdown = await fs.readFile(path.join(commonRoot, "skills", ...name.split("/"), "SKILL.md"), "utf8");
    const invocation = getSkillSetting(settings, name).invocation;
    const isManualOnly = invocation ? invocation === "manual" : isManualOnlyMarkdown(markdown);
    const result = checkSkill({ name, markdown, agents, isManualOnly, agentsWithoutManualOnly });
    skills.push({ ...result, agents });
    for (const agent of agents) {
      // Agents leave manual-only skills out of the list they choose from.
      if (!isManualOnly || agentsWithoutManualOnly.includes(agent)) {
        listing[agent] += result.listingTokens;
      }
    }
  }

  const count = (severity) => skills.reduce((total, skill) => total + skill.issues.filter((issue) => issue.severity === severity).length, 0);
  return {
    profile: bundle.profile,
    skills,
    listingTokens: listing,
    limits: SKILL_LIMITS,
    codexHidesDescriptions: agentIds.includes("codex") && (await codexHidesDescriptions()),
    summary: { skills: skills.length, errors: count("error"), warnings: count("warning"), notes: count("info") }
  };
}

/** The problems worth a line after every sync: a skill that will not load, or loses part of its text. */
export async function warnAboutSkillHealth() {
  const report = await buildSkillHealthReport().catch(() => null);
  const lines = (report?.skills ?? []).flatMap((skill) =>
    skill.issues.filter((issue) => SYNC_WARNING_CODES.has(issue.code)).map((issue) => `Skill '${skill.name}': ${issue.message}`)
  );
  for (const line of lines.slice(0, SYNC_WARNING_LIMIT)) {
    logWarn(line);
  }
  if (lines.length > SYNC_WARNING_LIMIT) {
    logWarn(`${lines.length - SYNC_WARNING_LIMIT} more skill warning(s). Run 'doctor --skills' to see all of them.`);
  }
}
