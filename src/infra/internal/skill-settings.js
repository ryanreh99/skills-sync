import fs from "fs-extra";
import path from "node:path";
import { SCHEMAS, assertJsonFileMatchesSchema, assertObjectMatchesSchema, logInfo, logWarn, writeJsonFile } from "./core.js";
import { loadAgentIntegrations } from "./agent-integrations.js";

// How a profile uses its skills: on or off, which agents get them, and whether an agent may start them
// on its own. Kept in the pack's skills.json, apart from the skills, so imported skills stay untouched.

const INVOCATION_MODES = Object.freeze(["manual", "auto"]);

function getSkillSettingsPath(packRoot) {
  return path.join(packRoot, "skills.json");
}

export function emptySkillSettings() {
  return { schemaVersion: 1, skills: {} };
}

function normalizeSetting(setting) {
  const targets = [...new Set(Array.isArray(setting?.targets) ? setting.targets : [])].sort((left, right) => left.localeCompare(right));
  return {
    ...(setting?.enabled === false ? { enabled: false } : {}),
    ...(targets.length > 0 ? { targets } : {}),
    ...(INVOCATION_MODES.includes(setting?.invocation) ? { invocation: setting.invocation } : {})
  };
}

function normalizeDocument(document) {
  const entries = Object.entries(document?.skills ?? {})
    .map(([name, setting]) => [name, normalizeSetting(setting)])
    .filter(([, setting]) => Object.keys(setting).length > 0)
    .sort(([left], [right]) => left.localeCompare(right));
  return { schemaVersion: 1, skills: Object.fromEntries(entries) };
}

export async function loadSkillSettings(packRoot) {
  const settingsPath = getSkillSettingsPath(packRoot);
  if (!(await fs.pathExists(settingsPath))) {
    return emptySkillSettings();
  }
  return normalizeDocument(await assertJsonFileMatchesSchema(settingsPath, SCHEMAS.skillSettings));
}

/** Later documents win, whole skill by whole skill, as with every other entity a profile inherits. */
export function mergeSkillSettings(documents) {
  return normalizeDocument({ skills: Object.assign({}, ...documents.map((document) => document?.skills ?? {})) });
}

export function getSkillSetting(settings, skillName) {
  return settings?.skills?.[skillName] ?? {};
}

/** An entry without `targets` reaches every agent. The same rule serves skills, MCP servers and hooks. */
function reachesAgent(entry, agentId) {
  const targets = Array.isArray(entry?.targets) ? entry.targets : [];
  return entry?.enabled !== false && (targets.length === 0 || targets.includes(agentId));
}

/** A skill inside another one goes where the outer one goes. */
export function isSkillSentToAgent(settings, skillName, agentId) {
  const parts = skillName.split("/");
  return parts.every((part, index) => reachesAgent(getSkillSetting(settings, parts.slice(0, index + 1).join("/")), agentId));
}

/** The MCP servers one agent receives, without the fields only skills-sync reads. */
export function selectMcpServersForAgent(canonicalMcp, agentId) {
  return {
    ...canonicalMcp,
    mcpServers: Object.fromEntries(
      Object.entries(canonicalMcp?.mcpServers ?? {})
        .filter(([, server]) => reachesAgent(server, agentId))
        .map(([name, server]) => {
          const selected = { ...server };
          delete selected.enabled;
          delete selected.targets;
          return [name, selected];
        })
    )
  };
}

/** Applies on/off, agent and invocation changes to one entry. An omitted option keeps its value. */
export function applyEntrySettings(entry, { enabled = null, agents = null, invocation = null }) {
  const next = { ...entry };
  if (enabled !== null) {
    if (enabled) {
      delete next.enabled;
    } else {
      next.enabled = false;
    }
  }
  if (agents !== null) {
    if (agents.length > 0) {
      next.targets = agents;
    } else {
      delete next.targets;
    }
  }
  if (invocation !== null) {
    if (INVOCATION_MODES.includes(invocation)) {
      next.invocation = invocation;
    } else {
      delete next.invocation;
    }
  }
  return next;
}

export function describeEntrySettings(entry) {
  return [
    entry?.enabled === false ? "off" : "on",
    Array.isArray(entry?.targets) && entry.targets.length > 0 ? `only ${entry.targets.join(", ")}` : "every agent",
    ...(entry?.invocation === "manual" ? ["runs only when asked"] : []),
    ...(entry?.invocation === "auto" ? ["agents may start it"] : [])
  ].join(", ");
}

/** Accepts a skill's full name (custom/close), its installed name, or its last part when only one matches. */
export function resolveSkillName(requested, skillNames) {
  const wanted = String(requested ?? "").trim().replace(/^vendor__/, "").split("__").join("/");
  if (skillNames.includes(wanted)) {
    return wanted;
  }
  const matches = skillNames.filter((name) => path.posix.basename(name) === wanted);
  if (matches.length === 1) {
    return matches[0];
  }
  throw new Error(
    matches.length > 1
      ? `Skill '${requested}' is ambiguous. Use one of: ${matches.join(", ")}.`
      : `Skill '${requested}' is not in this profile. Run 'list skills' to see its skills.`
  );
}

export async function saveSkillSetting({ packRoot, profileName, skillName, changes }) {
  const settingsPath = getSkillSettingsPath(packRoot);
  const document = await loadSkillSettings(packRoot);
  document.skills[skillName] = applyEntrySettings(document.skills[skillName] ?? {}, changes);
  const next = normalizeDocument(document);
  await assertObjectMatchesSchema(next, SCHEMAS.skillSettings, settingsPath);
  await writeJsonFile(settingsPath, next);
  const setting = next.skills[skillName];
  logInfo(`Skill '${skillName}' in profile '${profileName}': ${describeEntrySettings(setting)}.`);
  if (setting?.invocation === "manual") {
    const ignoring = (await loadAgentIntegrations())
      .filter((agent) => agent.support.skills.manualOnly === "none" && reachesAgent(setting, agent.id))
      .map((agent) => agent.name);
    if (ignoring.length > 0) {
      logWarn(`${ignoring.join(", ")} cannot be told that and may start it. Leave an agent out with --agents.`);
    }
  }
}
