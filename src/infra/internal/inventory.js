import fs from "fs-extra";
import path from "node:path";
import { buildSkillProjectionPlan } from "./adapters/common.js";
import { collectLocalSkillEntries } from "./bundle.js";
import { buildCommandProjection } from "./commands.js";
import { getAgentRegistryById, parseAgentFilterOption, summarizeSkillFeatureSupport } from "./agent-registry.js";
import { LOCAL_OVERRIDES_ROOT, detectOsName, expandTargetPath, isInsidePath } from "./core.js";
import { loadAgentIntegrations } from "./agent-integrations.js";
import { buildHookProjection } from "./hook-config.js";
import { listAvailableProfiles, loadEffectiveTargets, readDefaultProfile, resolveProfile } from "./config.js";
import { hashPathContent } from "./digest.js";
import { loadImportLock, listProfileImportRecords } from "./import-lock.js";
import { loadEffectiveProfileState } from "./profile-runtime.js";
import { scanSkillDirectory } from "./skill-capabilities.js";
import {
  accent,
  formatBadge,
  muted,
  renderKeyValueRows,
  renderSection,
  renderSimpleList,
  renderTable,
  success,
  warning
} from "./terminal-ui.js";
import { collectSourcePlanning, loadUpstreamsConfig } from "./upstreams.js";
import { getStatePath } from "./bindings.js";
import { getSkillSetting } from "./skill-settings.js";
import { maskMcpServerSecrets } from "../../shared/mask-mcp-server.js";
import { normalizeOptionalText, sortStrings } from "../../shared/text.js";

function formatEnvAssignment(key, value) {
  const text = String(value ?? "");
  const quoted = text.length === 0 || /[\s,]/.test(text);
  return `${key}=${quoted ? JSON.stringify(text) : text}`;
}

function inferProfileSource(profilePath) {
  return isInsidePath(LOCAL_OVERRIDES_ROOT, profilePath) ? "local" : "seed";
}

async function loadActiveState() {
  const statePath = await getStatePath();
  if (!(await fs.pathExists(statePath))) {
    return null;
  }
  return fs.readJson(statePath).catch(() => null);
}

function mapMaterializedAgents(state, profileName) {
  if (!state || state.profile !== profileName) {
    return new Map();
  }
  const byTool = new Map();
  for (const binding of Array.isArray(state.bindings) ? state.bindings : []) {
    if (binding.kind !== "dir") {
      continue;
    }
    byTool.set(binding.tool, {
      mode: binding.method,
      targetPath: binding.targetPath
    });
  }
  return byTool;
}

async function collectLocalSkillInventory(packRoots, activeAgents, agentRegistryById, selectedAgents = null) {
  const localEntries = await collectLocalSkillEntries(packRoots);
  const targetAgentIds = selectedAgents ? Array.from(selectedAgents.values()) : Array.from(agentRegistryById.keys());
  const scanned = [];
  for (const entry of localEntries) {
    const metadata = await scanSkillDirectory(entry.sourcePath);
    const materializedAgents = [];
    for (const agentId of targetAgentIds) {
      const applied = activeAgents.get(agentId) ?? { mode: "unapplied" };
      const support = summarizeSkillFeatureSupport(metadata.capabilities, agentRegistryById.get(agentId));
      materializedAgents.push({
        id: agentId,
        installMode: applied.mode,
        featureChecks: support.checks,
        unsupportedFeatures: support.unsupported,
        compatibilityStatus: support.unsupported.length > 0 ? "degraded" : "ok"
      });
    }
    scanned.push({
      name: entry.destRelative,
      basename: path.posix.basename(entry.destRelative),
      title: metadata.title,
      summary: metadata.summary,
      sourceType: "local",
      provider: "local",
      source: entry.sourcePath,
      upstream: null,
      ref: null,
      selectionPath: entry.destRelative,
      tracking: null,
      resolvedRevision: null,
      latestRevision: null,
      flags: ["local"],
      capabilities: metadata.capabilities,
      materializedAgents,
      contentHash: await hashPathContent(entry.sourcePath),
      sourceIdentity: null,
      projectionAdapters: {},
      projectedPathsByAgent: {}
    });
  }
  return scanned.sort((left, right) => left.name.localeCompare(right.name));
}

function mergeImportRecords(
  importRecords,
  planningImports,
  upstreamById,
  activeAgents,
  agentRegistryById,
  selectedAgents = null
) {
  const byKey = new Map();
  const targetAgentIds = selectedAgents ? Array.from(selectedAgents.values()) : Array.from(agentRegistryById.keys());
  for (const record of importRecords) {
    byKey.set(`${record.upstream}::${record.selectionPath}::${record.destRelative}`, record);
  }

  return planningImports.map((entry) => {
    const upstream = upstreamById.get(entry.upstreamId);
    const record = byKey.get(`${entry.upstreamId}::${entry.selectionPath}::${entry.destRelative}`);
    const capabilities = Array.isArray(record?.capabilities) ? [...record.capabilities] : [];
    const flags = [];
    flags.push(upstream.provider === "local-path" ? "imported-local" : "imported");
    flags.push(entry.tracking === "pinned" ? "pinned" : "floating");

    const materializedAgents = [];
    for (const agentId of targetAgentIds) {
      const applied = activeAgents.get(agentId) ?? { mode: "unapplied" };
      const support = summarizeSkillFeatureSupport(capabilities, agentRegistryById.get(agentId));
      materializedAgents.push({
        id: agentId,
        installMode: applied.mode,
        featureChecks: support.checks,
        unsupportedFeatures: support.unsupported,
        compatibilityStatus: support.unsupported.length > 0 ? "degraded" : "ok",
        projectionVersion: record?.projection?.adapters?.[agentId]?.contractVersion ?? null
      });
    }

    return {
      name: entry.destRelative,
      basename: path.posix.basename(entry.destRelative),
      title: record?.title ?? path.posix.basename(entry.destRelative),
      summary: record?.summary ?? "",
      sourceType: "imported",
      provider: upstream.provider,
      source: upstream.provider === "local-path" ? upstream.path : upstream.repo,
      originalInput: upstream.originalInput ?? (upstream.provider === "local-path" ? upstream.path : upstream.repo),
      upstream: upstream.id,
      ref: entry.ref ?? record?.ref ?? record?.resolution?.ref ?? null,
      selectionPath: entry.selectionPath,
      tracking: entry.tracking,
      resolvedRevision: record?.resolvedRevision ?? null,
      // The lock only knows the installed revision. 'profile inspect --check' asks the source.
      latestRevision: null,
      flags,
      capabilities,
      materializedAgents,
      contentHash: record?.contentHash ?? record?.digests?.contentSha256 ?? null,
      sourceIdentity: record?.sourceIdentity ?? record?.source?.identity ?? upstream.sourceIdentity ?? null,
      projectionAdapters: record?.projection?.adapters ?? {},
      projectedPathsByAgent: {}
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

function applyProjectionPlans(items, agentRegistryById, selectedAgents = null) {
  const agentIds = selectedAgents ? Array.from(selectedAgents.values()) : Array.from(agentRegistryById.keys());
  for (const agentId of agentIds) {
      const metadata = agentRegistryById.get(agentId);
      const projectionPlan = buildSkillProjectionPlan(
      items.map((item) => item.name),
      metadata?.support?.skills?.nestedDiscovery !== false
    );
    for (const item of items) {
      item.projectedPathsByAgent[agentId] = projectionPlan.get(item.name) ?? [item.name];
    }
  }
  return items;
}

/** Adds how the profile uses each skill, as fields for JSON and as flags for the tables. */
function applySkillSettings(items, settings) {
  for (const item of items) {
    const setting = getSkillSetting(settings, item.name);
    item.enabled = setting.enabled !== false;
    item.targets = setting.targets ?? [];
    item.invocation = setting.invocation ?? (item.capabilities.includes("manualOnly") ? "manual" : "auto");
    item.flags.push(
      ...(item.enabled ? [] : ["off"]),
      ...(item.targets.length > 0 ? [`only:${item.targets.join("+")}`] : []),
      ...(item.invocation === "manual" ? ["manual"] : [])
    );
  }
  return items;
}

function formatAgentStatus(agent) {
  const unsupportedCount = Array.isArray(agent.unsupportedFeatures) ? agent.unsupportedFeatures.length : 0;
  const compatibilityLabel = agent.compatibilityStatus === "degraded"
    ? `degraded${unsupportedCount > 0 ? `:${unsupportedCount}` : ""}`
    : "ok";
  const compatibilityTone = agent.compatibilityStatus === "degraded" ? "warning" : "success";
  return [
    accent(agent.id, process.stdout),
    formatBadge(agent.installMode, "accent", process.stdout),
    formatBadge(compatibilityLabel, compatibilityTone, process.stdout)
  ].join(" ");
}

function findProjectionStaleAgents(item, agentRegistryById) {
  const stale = [];
  for (const agent of item.materializedAgents ?? []) {
    const expectedVersion = agentRegistryById.get(agent.id)?.projectionVersion ?? 1;
    if (Number.isInteger(agent.projectionVersion) && agent.projectionVersion !== expectedVersion) {
      stale.push(agent.id);
    }
  }
  return stale.sort((left, right) => left.localeCompare(right));
}

function toneForFlag(flag) {
  switch (flag) {
    case "imported":
      return "success";
    case "imported-local":
    case "local":
      return "accent";
    case "pinned":
      return "accent";
    case "floating":
      return "muted";
    case "stale":
    case "off":
      return "warning";
    default:
      return "muted";
  }
}

function formatFlags(flags) {
  if (!Array.isArray(flags) || flags.length === 0) {
    return muted("(none)", process.stdout);
  }
  return flags.map((flag) => formatBadge(flag, toneForFlag(flag), process.stdout)).join(" ");
}

function formatCapabilities(capabilities) {
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    return muted("(none)", process.stdout);
  }
  return capabilities.join(", ");
}

function formatSkillSource(item) {
  return item.upstream ? `${item.upstream}:${item.selectionPath}` : item.source;
}

function formatSkillRows(items, detail, agentRegistryById) {
  if (detail !== "full") {
    return {
      headers: ["Name"],
      rows: items.map((item) => [item.name])
    };
  }

  const includeRevision = items.some((item) => typeof item.resolvedRevision === "string" && item.resolvedRevision.length > 0);
  const includeProjection = items.some((item) => findProjectionStaleAgents(item, agentRegistryById).length > 0);
  const headers = ["Name", "Type", "Source", "State", "Capabilities"];
  if (includeRevision) {
    headers.push("Revision");
  }
  if (includeProjection) {
    headers.push("Projection");
  }

  const rows = items.map((item) => {
    const row = [
      item.name,
      item.sourceType,
      formatSkillSource(item),
      formatFlags(item.flags),
      formatCapabilities(item.capabilities)
    ];
    if (includeRevision) {
      row.push(item.resolvedRevision ? item.resolvedRevision.slice(0, 12) : muted("-", process.stdout));
    }
    if (includeProjection) {
      const staleAgents = findProjectionStaleAgents(item, agentRegistryById);
      row.push(staleAgents.length > 0 ? warning(staleAgents.join(", "), process.stdout) : success("current", process.stdout));
    }
    return row;
  });

  return { headers, rows };
}

function formatMcpName(server) {
  const usage = [...(server.enabled ? [] : ["off"]), ...(server.targets.length > 0 ? [`only ${server.targets.join(", ")}`] : [])];
  return usage.length > 0 ? `${server.name} ${muted(`(${usage.join(", ")})`, process.stdout)}` : server.name;
}

function formatMcpTarget(server) {
  if (typeof server.url === "string" && server.url.length > 0) {
    const headers = sortStrings(Object.keys(server.headers ?? {})).map((name) => `${name}: ${server.headers[name]}`);
    return headers.length > 0 ? `${server.url} [headers: ${headers.join(", ")}]` : server.url;
  }

  const args = Array.isArray(server.args) && server.args.length > 0 ? ` ${server.args.join(" ")}` : "";
  const envEntries = sortStrings(Object.keys(server.env ?? {})).map((key) =>
    formatEnvAssignment(key, server.env[key])
  );
  const env = envEntries.length > 0 ? ` [env: ${envEntries.join(", ")}]` : "";
  return `${server.command}${args}${env}`;
}

function summarizeEntityProjectionState(item, agentId, agentMetadata, builder, fieldName) {
  if (item?.enabled === false) {
    return {
      id: agentId,
      status: "disabled",
      diagnostics: [],
      compatibilityStatus: "disabled"
    };
  }

  const projection = builder(
    {
      schemaVersion: 1,
      [fieldName]: [item]
    },
    agentMetadata
  );
  if ((projection?.skipped ?? []).length > 0) {
    return {
      id: agentId,
      status: "unsupported",
      diagnostics: projection.diagnostics ?? [],
      compatibilityStatus: "unsupported"
    };
  }
  const lossy = (projection?.diagnostics ?? []).filter((entry) => entry.code?.startsWith("lossy-"));
  return {
    id: agentId,
    status: "managed",
    diagnostics: projection.diagnostics ?? [],
    compatibilityStatus: lossy.length > 0 ? "degraded" : "ok"
  };
}

function buildCommandInventoryItems(commandsDocument, agentRegistryById, selectedAgents = null) {
  const agentIds = selectedAgents ? Array.from(selectedAgents.values()) : Array.from(agentRegistryById.keys());
  return (Array.isArray(commandsDocument?.commands) ? commandsDocument.commands : [])
    .map((command) => ({
      id: command.id,
      name: command.name,
      ...(normalizeOptionalText(command.description) ? { description: command.description } : {}),
      enabled: command.enabled !== false,
      tags: Array.isArray(command.tags) ? [...command.tags] : [],
      args: Array.isArray(command.args) ? [...command.args] : [],
      materializedAgents: agentIds.map((agentId) =>
        summarizeEntityProjectionState(command, agentId, agentRegistryById.get(agentId), buildCommandProjection, "commands")
      )
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function buildHookInventoryItems(hooksDocument, agentRegistryById, selectedAgents = null) {
  const agentIds = selectedAgents ? Array.from(selectedAgents.values()) : Array.from(agentRegistryById.keys());
  return (Array.isArray(hooksDocument?.hooks) ? hooksDocument.hooks : [])
    .map((hook) => ({
      id: hook.id,
      name: hook.name,
      event: hook.event,
      actionType: hook.action?.type ?? "unknown",
      enabled: hook.enabled !== false,
      conditions: Array.isArray(hook.conditions) ? [...hook.conditions] : [],
      materializedAgents: agentIds.map((agentId) =>
        summarizeEntityProjectionState(hook, agentId, agentRegistryById.get(agentId), buildHookProjection, "hooks")
      )
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

async function buildInstructionsInventory(effectiveInstructions, selectedAgents = null) {
  const osName = detectOsName();
  const integrations = await loadAgentIntegrations();
  const targets = await loadEffectiveTargets(osName).catch(() => ({}));
  const agents = integrations
    .filter((integration) => !selectedAgents || selectedAgents.has(integration.id))
    .map((integration) => {
      const rawTarget = normalizeOptionalText(targets?.[integration.id]?.instructionsFile);
      const supported = integration.instructionsKind && integration.instructionsKind !== "unsupported" && rawTarget;
      let target = null;
      if (supported) {
        try {
          target = expandTargetPath(rawTarget, osName);
        } catch {
          target = rawTarget;
        }
      }
      return {
        id: integration.id,
        status: !supported ? "unsupported" : effectiveInstructions ? "managed" : "inactive",
        target
      };
    });
  return {
    present: Boolean(effectiveInstructions),
    source: effectiveInstructions?.sourcePath ?? null,
    bytes: effectiveInstructions?.bytes ?? 0,
    contentHash: effectiveInstructions?.hash ?? null,
    agents
  };
}

function formatInstructionsAgentStatus(agent) {
  const tone = agent.status === "managed" ? "success" : agent.status === "inactive" ? "warning" : "muted";
  return formatBadge(agent.status, tone, process.stdout);
}

function formatInstructionsBlock(inventory) {
  const instructions = inventory.instructions;
  const lines = [renderSection("Instructions", { count: instructions?.present ? 1 : 0, stream: process.stdout })];
  if (!instructions?.present) {
    lines.push(renderSimpleList([], { empty: "(none: add instructions/AGENTS.md to the pack)" }));
    return lines;
  }
  lines.push(
    renderTable(
      ["Agent", "Target", "Status"],
      instructions.agents.map((agent) => [agent.id, agent.target ?? "-", formatInstructionsAgentStatus(agent)]),
      { stream: process.stdout }
    )
  );
  return lines;
}

function formatCommandState(command) {
  const badges = [];
  badges.push(command.enabled ? success("enabled", process.stdout) : warning("disabled", process.stdout));
  if (command.tags.length > 0) {
    badges.push(muted(command.tags.join(","), process.stdout));
  }
  return badges.join(" ");
}

function formatHookState(hook) {
  const badges = [];
  badges.push(hook.enabled ? success("enabled", process.stdout) : warning("disabled", process.stdout));
  if (hook.conditions.length > 0) {
    badges.push(muted(hook.conditions.join(" | "), process.stdout));
  }
  return badges.join(" ");
}

function formatProjectedAgentState(agent) {
  const tone = agent.compatibilityStatus === "ok" || agent.compatibilityStatus === "managed"
    ? "success"
    : agent.compatibilityStatus === "degraded"
      ? "warning"
      : "muted";
  return [accent(agent.id, process.stdout), formatBadge(agent.status, tone, process.stdout)].join(" ");
}

function formatSkillsBlock(inventory, detail, agentRegistryById) {
  const lines = [];
  lines.push(renderSection("Skills", { count: inventory.skills.total, stream: process.stdout }));
  if (inventory.skills.items.length === 0) {
    lines.push(renderSimpleList([], { empty: "(none)" }));
    return lines;
  }
  const { headers, rows } = formatSkillRows(inventory.skills.items, detail, agentRegistryById);
  lines.push(renderTable(headers, rows, { stream: process.stdout }));
  if (detail === "full") {
    const agentRows = inventory.skills.items
      .filter((item) => (item.materializedAgents ?? []).length > 0)
      .map((item) => ({
        key: item.name,
        value: item.materializedAgents.map((agent) => formatAgentStatus(agent)).join("  ")
      }));
    if (agentRows.length > 0) {
      lines.push("");
      lines.push(renderSection("Agent Materialization", { stream: process.stdout }));
      lines.push(renderKeyValueRows(agentRows, { indent: "  ", stream: process.stdout }));
    }
  }
  return lines;
}

function formatMcpBlock(inventory) {
  const lines = [];
  lines.push(renderSection("MCP Servers", { count: inventory.mcp.total, stream: process.stdout }));
  if (inventory.mcp.servers.length === 0) {
    lines.push(renderSimpleList([], { empty: "(none)" }));
    return lines;
  }
  lines.push(
    renderTable(
      ["Name", "Target"],
      inventory.mcp.servers.map((server) => [formatMcpName(server), formatMcpTarget(server)]),
      { stream: process.stdout }
    )
  );
  return lines;
}

function formatCommandsBlock(inventory, detail) {
  const lines = [];
  lines.push(renderSection("Commands", { count: inventory.commands.total, stream: process.stdout }));
  if (inventory.commands.items.length === 0) {
    lines.push(renderSimpleList([], { empty: "(none)" }));
    return lines;
  }
  const headers = detail === "full" ? ["Name", "Description", "State"] : ["Name", "State"];
  const rows = detail === "full"
    ? inventory.commands.items.map((command) => [
      command.name,
      command.description ?? muted("-", process.stdout),
      formatCommandState(command)
    ])
    : inventory.commands.items.map((command) => [command.name, formatCommandState(command)]);
  lines.push(renderTable(headers, rows, { stream: process.stdout }));
  if (detail === "full") {
    lines.push("");
    lines.push(renderSection("Command Materialization", { stream: process.stdout }));
    lines.push(
      renderKeyValueRows(
        inventory.commands.items.map((command) => ({
          key: command.name,
          value: command.materializedAgents.map((agent) => formatProjectedAgentState(agent)).join("  ")
        })),
        { indent: "  ", stream: process.stdout }
      )
    );
  }
  return lines;
}

function formatHooksBlock(inventory, detail) {
  const lines = [];
  lines.push(renderSection("Hooks", { count: inventory.hooks.total, stream: process.stdout }));
  if (inventory.hooks.items.length === 0) {
    lines.push(renderSimpleList([], { empty: "(none)" }));
    return lines;
  }
  const headers = detail === "full" ? ["Name", "Event", "Action", "State"] : ["Name", "Event", "Action"];
  const rows = detail === "full"
    ? inventory.hooks.items.map((hook) => [hook.name, hook.event, hook.actionType, formatHookState(hook)])
    : inventory.hooks.items.map((hook) => [hook.name, hook.event, hook.actionType]);
  lines.push(renderTable(headers, rows, { stream: process.stdout }));
  if (detail === "full") {
    lines.push("");
    lines.push(renderSection("Hook Materialization", { stream: process.stdout }));
    lines.push(
      renderKeyValueRows(
        inventory.hooks.items.map((hook) => ({
          key: hook.name,
          value: hook.materializedAgents.map((agent) => formatProjectedAgentState(agent)).join("  ")
        })),
        { indent: "  ", stream: process.stdout }
      )
    );
  }
  return lines;
}

function profileText(inventory, detail, agentRegistryById) {
  const lines = [renderSection("Profile", { stream: process.stdout })];
  lines.push(
    renderKeyValueRows(
      [
        { key: "Name", value: accent(inventory.profile.name, process.stdout) },
        { key: "Source", value: inventory.profile.source },
        ...(inventory.profile.extends ? [{ key: "Extends", value: inventory.profile.extends }] : [])
      ],
      { stream: process.stdout }
    )
  );
  lines.push("");
  lines.push(...formatSkillsBlock(inventory, detail, agentRegistryById));
  lines.push("");
  lines.push(...formatCommandsBlock(inventory, detail));
  lines.push("");
  lines.push(...formatHooksBlock(inventory, detail));
  lines.push("");
  lines.push(...formatInstructionsBlock(inventory));
  lines.push("");
  lines.push(...formatMcpBlock(inventory));
  return lines.join("\n");
}

export async function buildProfileInventory(profileName, { detail = "concise", agents = null } = {}) {
  const normalizedProfile = normalizeOptionalText(profileName);
  if (!normalizedProfile) {
    throw new Error("Profile name is required.");
  }

  const effectiveState = await loadEffectiveProfileState(normalizedProfile);
  const activeState = await loadActiveState();
  const activeAgents = mapMaterializedAgents(activeState, normalizedProfile);
  const agentRegistryById = await getAgentRegistryById();
  const selectedAgents = agents ? new Set(await parseAgentFilterOption(agents)) : null;
  const upstreams = await loadUpstreamsConfig();
  const planning = collectSourcePlanning(effectiveState.effectiveSources, upstreams.byId);
  const lockState = await loadImportLock();
  const importRecords = listProfileImportRecords(lockState.lock, normalizedProfile);

  const localItems = await collectLocalSkillInventory(
      effectiveState.packs.map((item) => item.packRoot),
      activeAgents,
      agentRegistryById,
      selectedAgents
    );
  const importedItems = mergeImportRecords(
    importRecords,
    planning.skillImports,
    upstreams.byId,
    activeAgents,
    agentRegistryById,
    selectedAgents
  );
  const items = applySkillSettings(
    applyProjectionPlans(
      [...localItems, ...importedItems].sort((left, right) => left.name.localeCompare(right.name)),
      agentRegistryById,
      selectedAgents
    ),
    effectiveState.effectiveSkillSettings
  );
  const commands = buildCommandInventoryItems(effectiveState.normalizedCommands, agentRegistryById, selectedAgents);
  const hooks = buildHookInventoryItems(effectiveState.normalizedHooks, agentRegistryById, selectedAgents);
  const instructions = await buildInstructionsInventory(effectiveState.effectiveInstructions ?? null, selectedAgents);

  const { profilePath, profile } = await resolveProfile(normalizedProfile);
  const mcpServers = Object.keys(effectiveState.effectiveMcpDocument.servers ?? {})
    .sort((left, right) => left.localeCompare(right))
    .map((name) => {
      const server = effectiveState.effectiveMcpDocument.servers[name] ?? {};
      const usage = {
        enabled: server.enabled !== false,
        targets: Array.isArray(server.targets) ? [...server.targets] : []
      };
      if (typeof server.url === "string" && server.url.trim().length > 0) {
        return {
          name,
          ...usage,
          url: server.url.trim(),
          ...(server.headers ? { headers: server.headers } : {})
        };
      }
      const env = {};
      if (server.env && typeof server.env === "object" && !Array.isArray(server.env)) {
        for (const key of sortStrings(Object.keys(server.env))) {
          env[key] = String(server.env[key]);
        }
      }
      return {
        name,
        ...usage,
        command: server.command,
        args: Array.isArray(server.args) ? [...server.args] : [],
        env
      };
    })
    .map(maskMcpServerSecrets);

  return {
    profile: {
      name: normalizedProfile,
      source: inferProfileSource(profilePath),
      description: profile.description,
      ...(profile.extends ? { extends: profile.extends } : {})
    },
    detail,
    skills: {
      total: items.length,
      items
    },
    commands: {
      total: commands.length,
      items: commands
    },
    hooks: {
      total: hooks.length,
      items: hooks
    },
    instructions,
    mcp: {
      total: mcpServers.length,
      servers: mcpServers
    }
  };
}

export async function cmdShowProfileInventory({ profile, format, detail = "concise", agents = null }) {
  const explicitProfile = normalizeOptionalText(profile);
  const resolvedProfile = explicitProfile ?? await readDefaultProfile();
  if (!resolvedProfile) {
    throw new Error("Profile is required. Set a default first with 'use <name>'.");
  }

  const inventory = await buildProfileInventory(resolvedProfile, { detail, agents });
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`);
    return;
  }
  const agentRegistryById = await getAgentRegistryById();
  process.stdout.write(`${profileText(inventory, detail, agentRegistryById)}\n`);
}

export async function cmdListLocalSkills({ profile, format, detail = "concise", agents = null }) {
  const explicitProfile = normalizeOptionalText(profile);
  const resolvedProfile = explicitProfile ?? await readDefaultProfile();
  if (!resolvedProfile) {
    throw new Error("Profile is required. Set a default first with 'use <name>'.");
  }

  const inventory = await buildProfileInventory(resolvedProfile, { detail, agents });
  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify(
        {
          profile: resolvedProfile,
          detail,
          skills: inventory.skills.items
        },
        null,
        2
      )}\n`
    );
    return;
  }

  if (inventory.skills.items.length === 0) {
    process.stdout.write("(no skills)\n");
    return;
  }
  const headers = detail === "full"
    ? ["Name", "Type", "Source", "State", "Capabilities"]
    : ["Name"];
  const rows = detail === "full"
    ? inventory.skills.items.map((item) => [
      item.name,
      item.sourceType,
      item.upstream ?? item.source,
      formatFlags(item.flags),
      formatCapabilities(item.capabilities)
    ])
    : inventory.skills.items.map((item) => [item.name]);
  process.stdout.write(`${renderTable(headers, rows, { stream: process.stdout })}\n`);
}

export async function cmdListCommands({ profile, format, detail = "concise", agents = null }) {
  const explicitProfile = normalizeOptionalText(profile);
  const resolvedProfile = explicitProfile ?? await readDefaultProfile();
  if (!resolvedProfile) {
    throw new Error("Profile is required. Set a default first with 'use <name>'.");
  }

  const inventory = await buildProfileInventory(resolvedProfile, { detail, agents });
  const commands = inventory.commands.items.map((item) => ({ ...item }));
  if (format === "json") {
    process.stdout.write(`${JSON.stringify({ profile: resolvedProfile, detail, commands }, null, 2)}\n`);
    return;
  }
  if (commands.length === 0) {
    process.stdout.write("(no commands)\n");
    return;
  }
  const headers = detail === "full" ? ["Name", "Description", "State"] : ["Name", "State"];
  const rows = detail === "full"
    ? commands.map((item) => [item.name, item.description ?? "-", formatCommandState(item)])
    : commands.map((item) => [item.name, formatCommandState(item)]);
  process.stdout.write(`${renderTable(headers, rows, { stream: process.stdout })}\n`);
}

export async function cmdListHooks({ profile, format, detail = "concise", agents = null }) {
  const explicitProfile = normalizeOptionalText(profile);
  const resolvedProfile = explicitProfile ?? await readDefaultProfile();
  if (!resolvedProfile) {
    throw new Error("Profile is required. Set a default first with 'use <name>'.");
  }

  const inventory = await buildProfileInventory(resolvedProfile, { detail, agents });
  const hooks = inventory.hooks.items.map((item) => ({ ...item }));
  if (format === "json") {
    process.stdout.write(`${JSON.stringify({ profile: resolvedProfile, detail, hooks }, null, 2)}\n`);
    return;
  }
  if (hooks.length === 0) {
    process.stdout.write("(no hooks)\n");
    return;
  }
  const headers = detail === "full" ? ["Name", "Event", "Action", "State"] : ["Name", "Event", "Action"];
  const rows = detail === "full"
    ? hooks.map((item) => [item.name, item.event, item.actionType, formatHookState(item)])
    : hooks.map((item) => [item.name, item.event, item.actionType]);
  process.stdout.write(`${renderTable(headers, rows, { stream: process.stdout })}\n`);
}

export async function cmdListInstructions({ profile, format, agents = null }) {
  const explicitProfile = normalizeOptionalText(profile);
  const resolvedProfile = explicitProfile ?? await readDefaultProfile();
  if (!resolvedProfile) {
    throw new Error("Profile is required. Set a default first with 'use <name>'.");
  }

  const inventory = await buildProfileInventory(resolvedProfile, { detail: "concise", agents });
  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify({ profile: resolvedProfile, instructions: inventory.instructions }, null, 2)}\n`
    );
    return;
  }
  if (!inventory.instructions.present) {
    process.stdout.write("(no instructions)\n");
    return;
  }
  process.stdout.write(
    `${renderKeyValueRows(
      [
        { key: "Source", value: inventory.instructions.source },
        { key: "Size", value: `${inventory.instructions.bytes} bytes` }
      ],
      { stream: process.stdout }
    )}\n`
  );
  process.stdout.write(
    `${renderTable(
      ["Agent", "Target", "Status"],
      inventory.instructions.agents.map((agent) => [agent.id, agent.target ?? "-", formatInstructionsAgentStatus(agent)]),
      { stream: process.stdout }
    )}\n`
  );
}

export async function cmdListMcps({ profile, format }) {
  const explicitProfile = normalizeOptionalText(profile);
  const resolvedProfile = explicitProfile ?? await readDefaultProfile();
  if (!resolvedProfile) {
    throw new Error("Profile is required. Set a default first with 'use <name>'.");
  }

  const inventory = await buildProfileInventory(resolvedProfile, { detail: "concise" });
  const mcps = inventory.mcp.servers.map((server) => ({ ...server }));

  if (format === "json") {
    process.stdout.write(`${JSON.stringify({ profile: resolvedProfile, mcps }, null, 2)}\n`);
    return;
  }

  if (mcps.length === 0) {
    process.stdout.write("(no mcps)\n");
    return;
  }
  process.stdout.write(
    `${renderTable(
      ["Name", "Target"],
      mcps.map((server) => [
        server.name,
        formatMcpTarget(server)
      ]),
      { stream: process.stdout }
    )}\n`
  );
}

export async function cmdListEverything({ format, detail = "concise" }) {
  const profiles = await listAvailableProfiles();
  if (profiles.length === 0) {
    if (format === "json") {
      process.stdout.write(`${JSON.stringify({ profiles: [] }, null, 2)}\n`);
    } else {
      process.stdout.write("No profiles found.\n");
    }
    return;
  }

  const results = [];
  for (const item of profiles) {
    try {
      const inventory = await buildProfileInventory(item.name, { detail });
      results.push({
        profile: item.name,
        source: item.source,
        inventory
      });
    } catch (error) {
      results.push({
        profile: item.name,
        source: item.source,
        error: error.message
      });
    }
  }

  if (format === "json") {
    process.stdout.write(`${JSON.stringify({ profiles: results }, null, 2)}\n`);
    return;
  }

  for (let index = 0; index < results.length; index += 1) {
    const item = results[index];
    if (item.error) {
      process.stdout.write(`${renderSection("Profile", { stream: process.stdout })}\n`);
      process.stdout.write(
        `${renderKeyValueRows(
          [
            { key: "Name", value: item.profile },
            { key: "Error", value: warning(item.error, process.stdout) }
          ],
          { stream: process.stdout }
        )}\n`
      );
    } else {
      process.stdout.write(profileText(item.inventory, detail));
    }
    if (index < results.length - 1) {
      process.stdout.write("\n\n");
    } else {
      process.stdout.write("\n");
    }
  }
}
