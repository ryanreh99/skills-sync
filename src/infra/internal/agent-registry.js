// Which agents a user may name, and which features of a skill each of them ignores.
import { UsageError } from "../../shared/errors.js";
import { loadAgentIntegrations } from "./agent-integrations.js";

/** The ids in text like "claude, codex", in the usual order. Nothing named means every agent. */
export async function parseAgentFilterOption(rawAgents) {
  const known = (await loadAgentIntegrations()).map((agent) => agent.id);
  const requested = [rawAgents ?? []]
    .flat()
    .join(",")
    .toLowerCase()
    .split(/[,\s]+/)
    .filter(Boolean);
  const unknown = requested.find((id) => !known.includes(id));
  if (unknown) {
    throw new UsageError(`Unknown agent '${unknown}'. Valid values: ${known.join(", ")}.`);
  }
  return requested.length > 0 ? known.filter((id) => requested.includes(id)) : known;
}

/** Checks what a skill uses, as listed by scanSkillDirectory, against what the agent supports. */
export function summarizeSkillFeatureSupport(features, agent) {
  const support = agent?.support?.skills ?? {};
  const checks = (features ?? [])
    .filter((feature) => feature !== "instructions")
    .map((feature) => ({
      feature,
      supported: feature === "manualOnly" ? (support.manualOnly ?? "none") !== "none" : support[feature] === true
    }));
  return { checks, unsupported: checks.filter((check) => !check.supported) };
}
