// Describes a profile's global instructions: its files, the files they include, and what each agent receives.
// Also turns on and off that agents get the text of an included file outside the pack.
import { loadAgentIntegrations } from "./agent-integrations.js";
import { parseAgentFilterOption } from "./agent-registry.js";
import { loadEffectiveTargets, readDefaultProfile, resolvePack, resolveProfile } from "./config.js";
import { detectOsName, expandTargetPath, pathsEqual } from "./core.js";
import { resolveIncludePath, saveEnabledInclude, toIncludePath } from "./instruction-files.js";
import { describeUnfollowedIncludes, selectInstructionsForAgent } from "./instructions.js";
import { loadEffectiveProfileState } from "./profile-runtime.js";
import { formatBadge, renderSection, renderSimpleList, renderTable } from "./terminal-ui.js";
import { UsageError } from "../../shared/errors.js";
import { normalizeOptionalText } from "../../shared/text.js";

const STATUS_TONES = { managed: "success", inactive: "warning", unsupported: "muted" };

async function requireProfileName(profile) {
  const name = normalizeOptionalText(profile) ?? await readDefaultProfile();
  if (!name) {
    throw new UsageError("Profile is required. Set a default first with 'use <name>'.");
  }
  return name;
}

export async function buildInstructionsInventory(instructions, selectedAgents = null) {
  const osName = detectOsName();
  const targets = await loadEffectiveTargets(osName);
  const integrations = (await loadAgentIntegrations()).filter((agent) => !selectedAgents || selectedAgents.has(agent.id));
  const agents = [];
  const receiving = [];
  for (const integration of integrations) {
    const rawTarget = normalizeOptionalText(targets[integration.id]?.instructionsFile);
    const supported = integration.instructionsKind !== "unsupported" && rawTarget !== null;
    const agent = {
      id: integration.id,
      status: !supported ? "unsupported" : instructions ? "managed" : "inactive",
      target: supported ? expandTargetPath(rawTarget, osName) : null
    };
    agents.push(agent);
    if (agent.status !== "managed") {
      continue;
    }
    agent.bytes = selectInstructionsForAgent(instructions, integration).bytes;
    receiving.push(integration);
  }
  return {
    present: Boolean(instructions),
    source: instructions?.sourcePath ?? null,
    bytes: instructions?.bytes ?? 0,
    contentHash: instructions?.hash ?? null,
    parts: instructions?.parts ?? [],
    includes: instructions?.includes ?? [],
    problems: instructions?.problems ?? [],
    unfollowed: instructions ? describeUnfollowedIncludes(instructions, receiving) : null,
    agents
  };
}

export function renderAgentTable(agents) {
  return renderTable(
    ["Agent", "Bytes", "Target", "Status"],
    agents.map((agent) => [
      agent.id,
      agent.bytes === undefined ? "-" : String(agent.bytes),
      agent.target ?? "-",
      formatBadge(agent.status, STATUS_TONES[agent.status], process.stdout)
    ]),
    { stream: process.stdout }
  );
}

export function formatInstructionsBlock({ instructions }) {
  const lines = [renderSection("Instructions", { count: instructions.parts.length, stream: process.stdout })];
  lines.push(
    instructions.present
      ? renderAgentTable(instructions.agents)
      : renderSimpleList([], { empty: "(none: add instructions/AGENTS.md to the pack)" })
  );
  return lines;
}

/** What `list instructions` shows. */
export async function loadProfileInstructions({ profile, agents = null }) {
  const name = await requireProfileName(profile);
  const selectedAgents = agents ? new Set(await parseAgentFilterOption(agents)) : null;
  const { effectiveInstructions } = await loadEffectiveProfileState(name);
  return { profile: name, instructions: await buildInstructionsInventory(effectiveInstructions, selectedAgents) };
}

/** Returns the file, the line that names it when there is one, and whether agents now get its text. */
export async function setInstructionInclude({ profile, includePath, enable }) {
  const profileName = await requireProfileName(profile);
  const { profile: profileDocument } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profileDocument);
  const { effectiveInstructions } = await loadEffectiveProfileState(profileName);
  const outside = (effectiveInstructions?.includes ?? []).filter((item) => !item.inPack);
  // The line's own spelling is stored, so `~/notes.md` stays valid in another home.
  const target = resolveIncludePath(includePath.replace(/^@/, ""), process.cwd());
  const include = outside.find((item) => pathsEqual(item.target, target))?.path;
  if (enable && !include) {
    const known = [...new Set(outside.map((item) => `@${item.path}`))].join(", ") || "none";
    throw new Error(
      `No line in the instructions of profile '${profileName}' names '${target}'. Add the line '@${toIncludePath(target)}' first. ` +
        `Lines that name a file outside the pack: ${known}.`
    );
  }
  const changed = await saveEnabledInclude(packRoot, include ?? target, enable);
  if (!enable && !changed) {
    throw new Error(
      `'${target}' is not enabled in profile '${profileName}'. If a parent profile enables it, name that one with --profile.`
    );
  }
  return { target, include, enabled: enable };
}
