// Shows a profile's global instructions: its files, the files they include, and what each agent receives.
// Also holds the command that sends the text of an included file outside the pack to more agents.
import path from "node:path";
import { loadAgentIntegrations } from "./agent-integrations.js";
import { parseAgentFilterOption } from "./agent-registry.js";
import { loadEffectiveTargets, readDefaultProfile, resolvePack, resolveProfile } from "./config.js";
import { detectOsName, expandTargetPath, logInfo, logWarn, pathsEqual } from "./core.js";
import { resolveIncludePath, saveEnabledInclude, toIncludePath } from "./instruction-files.js";
import {
  describeOversizedInstructions,
  describeUnfollowedIncludes,
  readInstructionsLimit,
  selectInstructionsForAgent
} from "./instructions.js";
import { loadEffectiveProfileState } from "./profile-runtime.js";
import { formatBadge, renderSection, renderSimpleList, renderTable } from "./terminal-ui.js";
import { normalizeOptionalText } from "../../shared/text.js";

const STATUS_TONES = { managed: "success", inactive: "warning", unsupported: "muted" };

async function requireProfileName(profile) {
  const name = normalizeOptionalText(profile) ?? await readDefaultProfile();
  if (!name) {
    throw new Error("Profile is required. Set a default first with 'use <name>'.");
  }
  return name;
}

export async function buildInstructionsInventory(instructions, selectedAgents = null) {
  const osName = detectOsName();
  const targets = await loadEffectiveTargets(osName);
  const integrations = (await loadAgentIntegrations()).filter((agent) => !selectedAgents || selectedAgents.has(agent.id));
  const agents = [];
  const receiving = [];
  const warnings = [];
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
    agent.limitBytes = await readInstructionsLimit(integration, expandTargetPath(targets[integration.id].mcpConfig, osName));
    receiving.push(integration);
    warnings.push(describeOversizedInstructions(integration, agent.bytes, agent.limitBytes));
  }
  return {
    present: Boolean(instructions),
    source: instructions?.sourcePath ?? null,
    bytes: instructions?.bytes ?? 0,
    contentHash: instructions?.hash ?? null,
    parts: instructions?.parts ?? [],
    includes: instructions?.includes ?? [],
    problems: instructions?.problems ?? [],
    warnings: warnings.filter(Boolean),
    unfollowed: instructions ? describeUnfollowedIncludes(instructions, receiving) : null,
    agents
  };
}

function renderAgentTable(agents) {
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

function describeDelivery(include) {
  if (include.inPack) {
    return "its text";
  }
  return include.enabled ? "its text, or the line if the agent follows it" : "the line";
}

export async function cmdListInstructions({ profile, format, agents = null }) {
  const name = await requireProfileName(profile);
  const selectedAgents = agents ? new Set(await parseAgentFilterOption(agents)) : null;
  const { effectiveInstructions } = await loadEffectiveProfileState(name);
  const instructions = await buildInstructionsInventory(effectiveInstructions, selectedAgents);
  if (format === "json") {
    process.stdout.write(`${JSON.stringify({ profile: name, instructions }, null, 2)}\n`);
    return;
  }
  if (!instructions.present) {
    process.stdout.write("(no instructions)\n");
    return;
  }
  const tables = [
    renderTable(
      ["File", "Bytes", "Path"],
      instructions.parts.map((part) => [part.name, String(part.bytes), part.path]),
      { stream: process.stdout }
    )
  ];
  if (instructions.includes.length > 0) {
    tables.push(
      renderTable(
        ["Include", "Line", "Agents get"],
        instructions.includes.map((item) => [`@${item.path}`, `${path.basename(item.file)}:${item.line}`, describeDelivery(item)]),
        { stream: process.stdout }
      )
    );
  }
  tables.push(renderAgentTable(instructions.agents));
  if (instructions.unfollowed) {
    tables.push(`  ${instructions.unfollowed}`);
  }
  process.stdout.write(`${tables.join("\n\n")}\n`);
  for (const message of [...instructions.problems, ...instructions.warnings]) {
    logWarn(message);
  }
}

export async function cmdProfileSetInclude({ profile, includePath, enable }) {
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
  logInfo(
    enable
      ? `Agents that do not follow '@${include}' get the text of the file. Each sync reads it again.`
      : `Every agent gets the line that names '${target}', not the text of the file.`
  );
}
