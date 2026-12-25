// Compares what a profile asks for with what each agent really holds. ENTITIES says how for each kind of thing, and one
// comparison serves them all. What an agent does not get by design is a warning, never drift.
import path from "node:path";
import { normalizeOptionalText, sortStrings } from "../../shared/text.js";
import { hashProjectedSkill, isUnchangedProjection } from "./adapters/common.js";
import { collectAgentInventories, formatHookName, hashSkillContent, loadInstalledState } from "./agent-inventory.js";
import { summarizeSkillFeatureSupport } from "./agent-registry.js";
import { collectImportedSkillEntries, collectLocalSkillEntries } from "./bundle.js";
import { buildCommandProjection } from "./commands.js";
import { readDefaultProfile } from "./config.js";
import { pathsEqual } from "./core.js";
import { entitySelectionIncludes, parseEntityFilterOption } from "./entity-surfaces.js";
import { buildHookProjection } from "./hook-config.js";
import { assertInstructionsResolved, selectInstructionsForAgent } from "./instructions.js";
import { buildProfileInventory } from "./inventory.js";
import { matchesProfile } from "./mcp-agent-format.js";
import { planAgentMcpServers, toCanonicalManagedName } from "./mcp-config.js";
import { loadEffectiveProfileState } from "./profile-runtime.js";
import { getSkillSetting, isSkillSentToAgent } from "./skill-settings.js";
import { collectSourcePlanning, loadLockfile, loadUpstreamsConfig, resolveReferences } from "./upstreams.js";

const namesOf = (items) => sortStrings(items.filter((item) => item.enabled !== false).map((item) => item.name));
/** Content that could not be read has no hash, and there is nothing to say about it. */
const hasSameHash = (expected, installed) => !expected.hash || !installed.hash || expected.hash === installed.hash;

/**
 * What a profile holds, one entry for each kind. A new kind needs an entry here and one, with its reader, in
 * agent-inventory.js.
 *
 * - `name` is the kind as in `--entities`, `key` its place in the report, `label` its title in the text.
 * - `listNames` gives what the profile holds, whichever agents get it.
 * - `expected` and `installed` give a Map of identifier to item for one agent, and `isSame` compares two items.
 * - `issues` describes a `missing`, `extra` or `changed` item by its identifier and item, and with `keptOwn` one of the
 *   user's that stands in its place. Without a description, or with null, it is counted but not described.
 * - `remarks` gives the warnings about what this agent does not get.
 * - `sortBy` names the fields of an issue that hold its identifier and name.
 */
export const DRIFT_ENTITIES = [
  {
    name: "skills",
    key: "skills",
    label: "Skills",
    sortBy: ["skillPath", "skillName"],
    listNames: ({ inventory }) => namesOf(inventory.skills.items),
    expected: listExpectedSkills,
    installed: ({ agent }) => new Map(agent.inventory.skillDetails.map((skill) => [skill.path, { hash: skill.contentHash }])),
    isSame: hasSameHash,
    issues: {
      missing: (skillPath, { name }, agentId) => ({
        code: "missing-skill",
        skillName: name,
        skillPath,
        message: `Expected skill '${skillPath}' is missing from agent '${agentId}'.`
      }),
      extra: (skillPath, item, agentId) => ({
        code: "extra-skill",
        skillPath,
        message: `Agent '${agentId}' has unexpected skill '${skillPath}'.`
      }),
      changed: (skillPath, { name }) => ({
        code: "content-mismatch",
        skillName: name,
        skillPath,
        message: `Installed skill '${skillPath}' does not match expected content for '${name}'.`
      }),
      keptOwn: (skillPath, item, agentId) => ({
        code: "kept-own-skill",
        skillPath,
        message: `Agent '${agentId}' uses your own skill instead of the profile's '${skillPath}'.`
      })
    },
    remarks: listSkillRemarks
  },
  {
    name: "commands",
    key: "commands",
    label: "Commands",
    sortBy: ["commandPath", "commandName"],
    listNames: ({ inventory }) => namesOf(inventory.commands.items),
    expected: ({ state, integration }) => toCommandMap(buildCommandProjection(state.normalizedCommands, integration).commands),
    installed: ({ agent }) => toCommandMap(agent.inventory.commands),
    isSame: hasSameHash,
    issues: {
      missing: (commandPath, { name }, agentId) => ({
        code: "missing-command",
        commandName: name,
        commandPath,
        message: `Expected command '${name}' is missing from agent '${agentId}'.`
      }),
      extra: (commandPath, { name }, agentId) => ({
        code: "extra-command",
        commandName: name,
        commandPath,
        message: `Agent '${agentId}' has unexpected command '${name}'.`
      }),
      changed: (commandPath, { name }) => ({
        code: "changed-command",
        commandName: name,
        commandPath,
        message: `Installed command '${name}' does not match the expected rendered content.`
      }),
      keptOwn: (commandPath, item, agentId) => ({
        code: "kept-own-command",
        commandPath,
        message: `Agent '${agentId}' uses your own command instead of the profile's '${commandPath}'.`
      })
    },
    remarks: ({ state, integration }) => toRemarks(buildCommandProjection(state.normalizedCommands, integration), "commandName")
  },
  {
    name: "hooks",
    key: "hooks",
    label: "Hooks",
    sortBy: ["hookKey", "hookName"],
    listNames: ({ inventory }) => namesOf(inventory.hooks.items),
    expected: ({ state, integration }) =>
      toHookMap(buildHookProjection(state.normalizedHooks, integration).items, ({ names }) => names.join(", ")),
    installed: ({ agent }) => toHookMap(agent.inventory.hooks, formatHookName),
    isSame: (expected, installed) => expected.signature === installed.signature,
    issues: {
      missing: (hookKey, { name }, agentId) => ({
        code: "missing-hook",
        hookKey,
        hookName: name,
        message: `Expected hook '${name}' is missing from agent '${agentId}'.`
      }),
      extra: (hookKey, { name }, agentId) => ({
        code: "extra-hook",
        hookKey,
        hookName: name,
        message: `Agent '${agentId}' has unexpected hook '${name}'.`
      }),
      changed: (hookKey, { name }) => ({
        code: "changed-hook",
        hookKey,
        hookName: name,
        message: `Installed hook '${name}' differs from the expected rendered configuration.`
      })
    },
    remarks: ({ state, integration }) => toRemarks(buildHookProjection(state.normalizedHooks, integration), "hookName")
  },
  {
    name: "instructions",
    key: "instructions",
    label: "Instructions",
    sortBy: ["instructionsName"],
    listNames: ({ state }) => (state.effectiveInstructions?.parts ?? []).map((part) => part.name),
    expected: ({ state, integration, agent }) =>
      state.effectiveInstructions && agent.supported.has("instructions")
        ? new Map([[path.basename(agent.paths.instructions), selectInstructionsForAgent(state.effectiveInstructions, integration)]])
        : new Map(),
    // Without instructions in the profile, the file in the agent's folder is the user's and nobody's business.
    installed: ({ state, agent }) =>
      new Map(state.effectiveInstructions ? agent.inventory.instructions.map((file) => [file.name, { hash: file.contentHash }]) : []),
    isSame: hasSameHash,
    issues: {
      missing: (instructionsName, item, agentId) => ({
        code: "missing-instructions",
        instructionsName,
        message: `Global instructions '${instructionsName}' are missing from agent '${agentId}'.`
      }),
      changed: (instructionsName, item, agentId) => ({
        code: "changed-instructions",
        instructionsName,
        message: `Global instructions '${instructionsName}' on agent '${agentId}' differ from the pack's instructions.`
      })
    }
  },
  {
    name: "mcp",
    key: "mcpServers",
    label: "MCP Servers",
    sortBy: ["mcpName"],
    listNames: ({ inventory }) => namesOf(inventory.mcp.servers),
    expected: ({ state, integration }) =>
      new Map(planAgentMcpServers(state.normalizedMcp, integration).entries.map((entry) => [entry.managedName, entry.server])),
    installed: ({ agent }) => new Map(agent.inventory.mcpServers.map((server) => [toCanonicalManagedName(server.name), server])),
    // Sync leaves a server of the user's alone when it cannot be understood, so there is nothing to compare.
    isSame: (expected, installed) => isKeptOwnServer(installed) || matchesProfile(expected, installed),
    issues: {
      missing: (mcpName, item, agentId) => ({
        code: "missing-managed-mcp",
        mcpName,
        message: `Managed MCP '${mcpName}' is missing from agent '${agentId}'.`
      }),
      extra: (mcpName, server, agentId) =>
        server.managed
          ? { code: "extra-managed-mcp", mcpName, message: `Agent '${agentId}' has extra managed MCP '${mcpName}'.` }
          : null,
      changed: (mcpName, item, agentId) => ({
        code: "changed-managed-mcp",
        mcpName,
        message: `Managed MCP '${mcpName}' differs from profile expectation on agent '${agentId}'.`
      })
    },
    remarks: listMcpRemarks
  }
];

const SEVERITIES = { missing: "error", changed: "error", extra: "warning", keptOwn: "warning" };
const SORT_FIELDS = ["severity", "code", ...DRIFT_ENTITIES.flatMap((entity) => entity.sortBy), "agentId"];

/* Skills */

async function listExpectedSkills(context) {
  const { inventory, state, integration } = context;
  const expected = new Map();
  for (const item of inventory.skills.items.filter(({ name }) => isSkillSentToAgent(state.effectiveSkillSettings, name, integration.id))) {
    const hash = await hashExpectedSkill(item.name, context);
    for (const skillPath of item.projectedPathsByAgent?.[integration.id] ?? [item.name]) {
      expected.set(skillPath, { name: item.name, hash });
    }
  }
  return expected;
}

async function hashExpectedSkill(name, { state, integration, sourcePaths, sourceHashes }) {
  const sourcePath = sourcePaths.get(name);
  if (!sourcePath) {
    return null;
  }
  const options = { invocation: getSkillSetting(state.effectiveSkillSettings, name).invocation ?? null };
  const support = integration.support.skills;
  // Most agents take a skill as it is, so one hash of the source answers for all of them.
  const [key, computeHash] = (await isUnchangedProjection(sourcePath, support, options))
    ? [sourcePath, () => hashSkillContent(sourcePath)]
    : [`${integration.id}::${sourcePath}`, () => hashProjectedSkill(sourcePath, support, options)];
  if (!sourceHashes.has(key)) {
    sourceHashes.set(key, await computeHash());
  }
  return sourceHashes.get(key);
}

function listDegradedSkills({ inventory, state, integration }) {
  return inventory.skills.items
    .filter((item) => isSkillSentToAgent(state.effectiveSkillSettings, item.name, integration.id))
    .map((item) => ({ name: item.name, count: summarizeSkillFeatureSupport(item.capabilities, integration).unsupported.length }))
    .filter((item) => item.count > 0);
}

function listSkillRemarks(context) {
  const { inventory, state, integration } = context;
  const isStale = (item) => {
    const version = item.projectionAdapters?.[integration.id]?.contractVersion ?? null;
    return item.sourceType === "imported" && version !== null && version !== integration.projectionVersion;
  };
  return [
    ...listDegradedSkills(context).map(({ name, count }) => ({
      code: "compatibility-degraded",
      skillName: name,
      message: `Skill '${name}' has ${count} unsupported feature warning(s) for agent '${integration.id}'.`
    })),
    ...inventory.skills.items
      .filter((item) => isSkillSentToAgent(state.effectiveSkillSettings, item.name, integration.id) && isStale(item))
      .map(({ name }) => ({
        code: "projection-mismatch",
        severity: "error",
        skillName: name,
        message: `Projection metadata for '${name}' is stale for agent '${integration.id}'.`
      }))
  ];
}

/* Commands, hooks and MCP servers */

const toCommandMap = (commands) =>
  new Map(commands.map(({ relativePath, name, contentHash }) => [relativePath, { name, hash: contentHash }]));

const toHookMap = (groups, describe) => new Map(groups.map((group) => [group.key, { name: describe(group), signature: group.signature }]));

/** What the agent's format cannot carry, as found while rendering for it. */
const toRemarks = ({ diagnostics }, nameField) =>
  diagnostics.map(({ code, severity, message, [nameField]: name }) => ({ code, severity, [nameField]: name, message }));

const isKeptOwnServer = (server) => Boolean(server?.malformed) && !server.managed;

function listMcpRemarks({ state, integration, agent }) {
  const { entries, leftOut } = planAgentMcpServers(state.normalizedMcp, integration);
  const installed = new Map(agent.inventory.mcpServers.map((server) => [toCanonicalManagedName(server.name), server]));
  return [
    ...leftOut.map(({ name, reason }) => ({
      code: "unsupported-mcp",
      mcpName: name,
      message: `MCP server '${name}' is left out of agent '${agent.tool}': ${reason}.`
    })),
    ...entries
      .filter(({ managedName }) => isKeptOwnServer(installed.get(managedName)))
      .map(({ managedName }) => ({
        code: "kept-own-mcp",
        mcpName: managedName,
        message: `Agent '${agent.tool}' keeps its own MCP server '${managedName}', because not every setting of it could be read.`
      }))
  ];
}

/* The comparison */

async function compareEntity(entity, context) {
  const { agent, isKeptOwn } = context;
  const expected = await entity.expected(context);
  const installed = entity.installed(context);
  const expectedIds = sortStrings(expected.keys());
  const keptOwn = entity.issues.keptOwn ? expectedIds.filter((id) => isKeptOwn(agent.tool, agent.paths[entity.name], id)) : [];
  const ours = expectedIds.filter((id) => !keptOwn.includes(id));
  const found = {
    missing: ours.filter((id) => !installed.has(id)),
    extra: sortStrings(installed.keys()).filter((id) => !expected.has(id)),
    changed: ours.filter((id) => installed.has(id) && !entity.isSame(expected.get(id), installed.get(id)))
  };

  const described = Object.entries({ ...found, keptOwn }).flatMap(([kind, ids]) =>
    ids.map((id) => {
      const issue = entity.issues[kind]?.(id, expected.get(id) ?? installed.get(id), agent.tool);
      return issue ? { severity: SEVERITIES[kind], ...issue } : null;
    })
  );
  const issues = [...described.filter(Boolean), ...(entity.remarks?.(context) ?? [])].map(({ code, severity = "warning", ...details }) => ({
    code,
    severity,
    agentId: agent.tool,
    ...details
  }));
  return { found, issues };
}

function sortIssues(issues) {
  const keyOf = (issue) => SORT_FIELDS.map((field) => issue[field] ?? "").join("::");
  return [...issues].sort((left, right) => keyOf(left).localeCompare(keyOf(right)));
}

function countByCode(issues) {
  const codes = sortStrings(new Set(issues.map((issue) => issue.code)));
  return Object.fromEntries(codes.map((code) => [code, issues.filter((issue) => issue.code === code).length]));
}

async function compareAgent(context, entities) {
  const { agent } = context;
  const drift = Object.fromEntries(DRIFT_ENTITIES.map(({ key }) => [key, { missing: [], extra: [], changed: [] }]));
  const issues = [];
  let featureWarnings = 0;
  // Sync skips an agent that is not installed, so nothing is expected of it.
  for (const entity of agent.installed ? entities : []) {
    const compared = await compareEntity(entity, context);
    drift[entity.key] = compared.found;
    issues.push(...compared.issues);
    if (entity.name === "skills") {
      featureWarnings = listDegradedSkills(context).reduce((total, { count }) => total + count, 0);
    }
  }
  const total = (kind) => Object.values(drift).reduce((count, found) => count + found[kind].length, 0);
  return {
    tool: agent.tool,
    name: agent.name,
    managedSurface: agent.managedSurface,
    installed: agent.installed,
    parseErrors: agent.parseErrors,
    featureWarnings,
    classes: sortIssues(issues),
    drift,
    summary: {
      missingTotal: total("missing"),
      extraTotal: total("extra"),
      changedTotal: total("changed"),
      parseErrors: agent.parseErrors.length,
      featureWarnings,
      byClass: countByCode(issues)
    }
  };
}

/** Skill name -> the folder it comes from. Sources from git are read at the revision in the lock, so nothing is fetched. */
async function locateSkillSources(state) {
  const upstreams = await loadUpstreamsConfig();
  const { references, skillImports } = collectSourcePlanning(state.effectiveSources, upstreams.byId);
  const resolved =
    references.length > 0
      ? await resolveReferences({
          references,
          upstreamById: upstreams.byId,
          lockState: await loadLockfile(),
          preferPinned: true,
          requirePinned: true,
          updatePins: false,
          allowLockUpdate: false
        })
      : new Map();
  const entries = [
    ...(await collectLocalSkillEntries(state.packs.map((item) => item.packRoot))),
    ...(await collectImportedSkillEntries(skillImports, upstreams.byId, resolved))
  ];
  return new Map(entries.map((entry) => [entry.destRelative, entry.sourcePath]));
}

/** Tells whether the user's own file or folder stands where the profile's entry would go. */
async function loadKeptOwnMatcher() {
  const { keptOwn = [] } = await loadInstalledState();
  return (tool, rootPath, relativePath) =>
    Boolean(rootPath) &&
    keptOwn.some(
      (item) =>
        item.tool === tool &&
        [rootPath, path.join(rootPath, relativePath.split("/")[0])].some((ownPath) => pathsEqual(item.targetPath, ownPath))
    );
}

/** `entities` limits the comparison to some kinds, as in `--entities`. */
export async function buildAgentDrift({ profile, entities } = {}) {
  const profileName = normalizeOptionalText(profile) ?? (await readDefaultProfile());
  if (!profileName) {
    throw new Error("Profile is required. Set a default first with 'use <name>'.");
  }

  const inventory = await buildProfileInventory(profileName, { detail: "full" });
  const state = await loadEffectiveProfileState(profileName);
  const wanted = new Set(parseEntityFilterOption(entities));
  const selected = DRIFT_ENTITIES.filter((entity) => entitySelectionIncludes(wanted, entity.name));
  if (entitySelectionIncludes(wanted, "instructions")) {
    assertInstructionsResolved(state.effectiveInstructions);
  }
  const shared = {
    inventory,
    state,
    sourcePaths: await locateSkillSources(state),
    sourceHashes: new Map(),
    isKeptOwn: await loadKeptOwnMatcher()
  };

  const detected = await collectAgentInventories();
  const agents = [];
  for (const agent of detected.agents) {
    agents.push(await compareAgent({ ...shared, agent, integration: agent.metadata }, selected));
  }
  const total = (field) => agents.reduce((count, agent) => count + agent.summary[field], 0);
  return {
    os: detected.os,
    profile: profileName,
    expected: Object.fromEntries(DRIFT_ENTITIES.map((entity) => [entity.key, selected.includes(entity) ? entity.listNames(shared) : []])),
    summary: {
      missingTotal: total("missingTotal"),
      extraTotal: total("extraTotal"),
      changedTotal: total("changedTotal"),
      parseErrors: total("parseErrors"),
      featureWarnings: total("featureWarnings"),
      byClass: countByCode(agents.flatMap((agent) => agent.classes))
    },
    agents
  };
}

/** Whether something is missing, changed or unreadable. A warning about what an agent does not support never goes away. */
export function hasErrorDrift(agent) {
  return agent.parseErrors.length > 0 || agent.classes.some((issue) => issue.severity === "error");
}
