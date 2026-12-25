import fs from "fs-extra";
import path from "node:path";
import { buildProfile } from "./build.js";
import { cmdApply } from "./bindings.js";
import { loadImportLock, saveImportLock, upsertImportRecord } from "./import-lock.js";
import { getAgentIntegrationsById } from "./agent-integrations.js";
import { buildProfileInventory } from "./inventory.js";
import { loadEffectiveProfileState } from "./profile-runtime.js";
import { collectSourcePlanning, loadUpstreamsConfig, setPin } from "./upstreams.js";
import { compareImportsWithUpstream } from "./upstream-status.js";
import { logInfo, writeJsonFile } from "./core.js";
import { getPackRoot, getProfilePath, resolvePack, resolveProfile } from "./config.js";
import { getNormalizedSourceDescriptor } from "./source-normalization.js";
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
import { assertProfileName } from "../../shared/foreign-input.js";

function normalizeRequiredText(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function asPathSet(values) {
  return new Set(
    (Array.isArray(values) ? values : []).map((item) => String(item ?? "").trim()).filter((item) => item.length > 0)
  );
}

function summarizeRefreshRows(rows) {
  return {
    changed: rows.filter((row) => row.status === "changed").length,
    unchanged: rows.filter((row) => row.status === "unchanged").length,
    pinned: rows.filter((row) => row.status === "pinned").length,
    held: rows.filter((row) => row.status === "held").length,
    errors: rows.filter((row) => row.status === "error").length
  };
}

function toneForImportFlag(flag) {
  switch (flag) {
    case "imported":
      return "success";
    case "imported-local":
      return "accent";
    case "stale":
    case "unavailable":
      return "warning";
    case "pinned":
      return "accent";
    case "floating":
      return "muted";
    default:
      return "muted";
  }
}

function formatImportState(flags, staleProjectionAgents) {
  const badges = (Array.isArray(flags) ? flags : []).map((flag) =>
    formatBadge(flag, toneForImportFlag(flag), process.stdout)
  );
  if (Array.isArray(staleProjectionAgents) && staleProjectionAgents.length > 0) {
    badges.push(formatBadge(`projection:${staleProjectionAgents.join(",")}`, "warning", process.stdout));
  }
  return badges.length > 0 ? badges.join(" ") : muted("(none)", process.stdout);
}

function formatRefreshStatus(status) {
  switch (status) {
    case "changed":
    case "held":
      return warning(status, process.stdout);
    case "unchanged":
      return success(status, process.stdout);
    case "pinned":
      return accent(status, process.stdout);
    case "error":
      return warning(status, process.stdout);
    default:
      return status;
  }
}

function toRefreshRow(row) {
  return {
    upstream: row.entry.upstreamId,
    path: row.entry.selectionPath,
    status: row.status,
    ...(row.status === "pinned"
      ? { resolvedRevision: row.previousRevision }
      : {
          previousRevision: row.previousRevision,
          nextRevision: row.nextRevision ?? null,
          previousHash: row.previousHash ?? null,
          nextHash: row.nextHash ?? null
        }),
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.error ? { error: row.error } : {})
  };
}

function upsertRefreshedImport(lock, profileName, upstream, { entry, record, status, nextRevision, nextHash, materialized }) {
  const now = new Date().toISOString();
  const installedAt = record?.installedAt ?? now;
  upsertImportRecord(lock, {
    profile: profileName,
    upstream: entry.upstreamId,
    selectionPath: entry.selectionPath,
    destRelative: entry.destRelative,
    capabilities: materialized.capabilities,
    materializedAgents: record?.materializedAgents ?? [],
    source: {
      provider: upstream.provider,
      originalInput: upstream.originalInput ?? (upstream.provider === "local-path" ? upstream.path : upstream.repo),
      identity: upstream.sourceIdentity,
      descriptor: getNormalizedSourceDescriptor(upstream)
    },
    resolution: {
      tracking: entry.tracking,
      ...(entry.ref ? { ref: entry.ref } : {}),
      resolvedRevision: nextRevision,
      latestRevision: nextRevision
    },
    digests: { contentSha256: nextHash },
    projection: {
      adapters: record?.projection?.adapters ?? {},
      materializedAgents: record?.materializedAgents ?? []
    },
    refresh: { installedAt, lastRefreshedAt: now, lastOutcome: status, changed: status === "changed" },
    eval: { status: record?.eval?.status ?? "pending", updatedAt: record?.eval?.updatedAt ?? null }
  });
}

function formatRefreshDetail(row) {
  if (row.error) {
    return warning(row.error, process.stdout);
  }
  if (row.reason) {
    return row.reason;
  }
  const revision = row.nextRevision ?? row.resolvedRevision ?? null;
  if (row.status === "changed" && row.previousRevision && revision) {
    return `${row.previousRevision.slice(0, 7)} -> ${revision.slice(0, 7)}`;
  }
  return revision ?? muted("-", process.stdout);
}

async function markStaleImports(profileName, imported) {
  const effectiveState = await loadEffectiveProfileState(profileName);
  const upstreams = await loadUpstreamsConfig();
  const { skillImports } = collectSourcePlanning(effectiveState.effectiveSources, upstreams.byId);
  const { lock } = await loadImportLock();
  const groups = await compareImportsWithUpstream({ profileName, skillImports, upstreamById: upstreams.byId, lock });
  const rowsByName = new Map(groups.flatMap((group) => group.rows).map((row) => [row.entry.destRelative, row]));
  for (const item of imported) {
    const row = rowsByName.get(item.name);
    if (!row || row.status === "pinned") {
      continue;
    }
    item.latestRevision = row.nextRevision ?? null;
    if (row.status === "error") {
      item.flags.push("unavailable");
      item.upstreamError = row.error;
    } else if (row.status !== "unchanged") {
      item.flags.push("stale");
    }
  }
}

export async function cmdProfileInspect({ profile, check = false, format = "text" }) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const inventory = await buildProfileInventory(profileName, { detail: "full" });
  const agentRegistryById = await getAgentIntegrationsById();
  const imported = inventory.skills.items.filter((item) => item.sourceType === "imported");
  if (check) {
    await markStaleImports(profileName, imported);
  }
  const summary = {
    imports: imported.length,
    commands: inventory.commands.total,
    hooks: inventory.hooks.total,
    // null means the sources were not asked, which is not the same as nothing being stale.
    stale: check ? imported.filter((item) => item.flags.includes("stale")).length : null,
    missingUpstream: check ? imported.filter((item) => item.flags.includes("unavailable")).length : null,
    pinned: imported.filter((item) => item.flags.includes("pinned")).length,
    floating: imported.filter((item) => item.flags.includes("floating")).length,
    projectionStale: imported.filter((item) =>
      Object.entries(item.projectionAdapters ?? {}).some(
        ([agentId, adapter]) => (agentRegistryById.get(agentId)?.projectionVersion ?? 1) !== adapter.contractVersion
      )
    ).length,
    featureWarnings: imported.reduce(
      (count, item) => count + item.materializedAgents.reduce((inner, agent) => inner + agent.unsupportedFeatures.length, 0),
      0
    )
  };

  const payload = {
    profile: inventory.profile,
    summary,
    imports: imported
  };

  if (format === "json") {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  const lines = [renderSection("Profile", { stream: process.stdout })];
  lines.push(
    renderKeyValueRows(
      [
        { key: "Name", value: accent(inventory.profile.name, process.stdout) },
        { key: "Imported Skills", value: String(summary.imports) },
        { key: "Commands", value: String(summary.commands) },
        { key: "Hooks", value: String(summary.hooks) },
        {
          key: "Stale Imports",
          value: summary.stale === null
            ? muted("not checked (add --check)", process.stdout)
            : summary.stale > 0
              ? warning(String(summary.stale), process.stdout)
              : success("0", process.stdout)
        },
        ...(summary.missingUpstream > 0
          ? [{ key: "Unavailable Upstream", value: warning(String(summary.missingUpstream), process.stdout) }]
          : []),
        { key: "Pinned", value: String(summary.pinned) },
        { key: "Floating", value: String(summary.floating) },
        {
          key: "Projection Stale",
          value: summary.projectionStale > 0 ? warning(String(summary.projectionStale), process.stdout) : success("0", process.stdout)
        },
        {
          key: "Feature Warnings",
          value: summary.featureWarnings > 0
            ? warning(String(summary.featureWarnings), process.stdout)
            : success("0", process.stdout)
        }
      ],
      { stream: process.stdout }
    )
  );
  lines.push("");
  lines.push(renderSection("Imports", { count: imported.length, stream: process.stdout }));
  if (imported.length === 0) {
    lines.push(renderSimpleList([], { empty: "(none)" }));
  } else {
    lines.push(
      renderTable(
        ["Name", "Source", "State"],
        imported.map((item) => {
          const staleProjectionAgents = Object.entries(item.projectionAdapters ?? {})
            .filter(([agentId, adapter]) => (agentRegistryById.get(agentId)?.projectionVersion ?? 1) !== adapter.contractVersion)
            .map(([agentId]) => agentId)
            .sort((left, right) => left.localeCompare(right));
          return [
            item.name,
            `${item.upstream}:${item.selectionPath}`,
            formatImportState(item.flags, staleProjectionAgents)
          ];
        }),
        { stream: process.stdout }
      )
    );
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

export async function cmdProfileRefresh({
  profile,
  upstream = null,
  skillPaths = [],
  all = false,
  dryRun = false,
  build = false,
  apply = false,
  format = "text"
}) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const effectiveState = await loadEffectiveProfileState(profileName);
  const upstreams = await loadUpstreamsConfig();
  const planning = collectSourcePlanning(effectiveState.effectiveSources, upstreams.byId);
  const pathFilter = asPathSet(skillPaths);
  const lockState = await loadImportLock();
  const isSelected = (entry) =>
    (!upstream || entry.upstreamId === upstream) &&
    (all || pathFilter.size === 0 || pathFilter.has(entry.selectionPath));
  // A pin covers every skill of its upstream, so a selected skill brings its siblings into the check.
  const selectedUpstreams = new Set(planning.skillImports.filter(isSelected).map((entry) => entry.upstreamId));
  const groups = await compareImportsWithUpstream({
    profileName,
    skillImports: planning.skillImports.filter((entry) => selectedUpstreams.has(entry.upstreamId)),
    upstreamById: upstreams.byId,
    lock: lockState.lock
  });

  const rows = [];
  let changed = false;
  for (const group of groups) {
    if (!group.rows.some((row) => isSelected(row.entry))) {
      continue;
    }
    for (const row of group.rows) {
      if (isSelected(row.entry) || row.status === "changed" || row.status === "error") {
        rows.push(toRefreshRow(row));
      }
    }
    if (dryRun || !group.movable) {
      continue;
    }
    if (group.latestRevision && setPin(lockState.lock, group.upstream, group.ref, group.latestRevision)) {
      changed = true;
    }
    for (const row of group.rows) {
      upsertRefreshedImport(lockState.lock, profileName, group.upstream, row);
      changed = changed || row.status === "changed";
    }
  }

  if (!dryRun && changed) {
    await saveImportLock(lockState);
  }
  if (!dryRun && changed && (build === true || apply === true)) {
    await buildProfile(profileName, { lockMode: "write" });
    if (apply === true) {
      await cmdApply(profileName);
    }
  }

  const summary = summarizeRefreshRows(rows);
  if (summary.errors > 0) {
    process.exitCode = 1;
  }
  if (format === "json") {
    process.stdout.write(`${JSON.stringify({ profile: profileName, dryRun, summary, results: rows }, null, 2)}\n`);
    return;
  }

  const lines = [renderSection("Profile Refresh", { stream: process.stdout })];
  lines.push(
    renderKeyValueRows(
      [
        { key: "Profile", value: accent(profileName, process.stdout) },
        { key: "Mode", value: dryRun ? warning("dry-run", process.stdout) : success("apply", process.stdout) },
        { key: "Changed", value: String(summary.changed) },
        { key: "Unchanged", value: String(summary.unchanged) },
        { key: "Pinned", value: String(summary.pinned) },
        { key: "Held", value: summary.held > 0 ? warning(String(summary.held), process.stdout) : success("0", process.stdout) },
        { key: "Errors", value: summary.errors > 0 ? warning(String(summary.errors), process.stdout) : success("0", process.stdout) }
      ],
      { stream: process.stdout }
    )
  );
  lines.push("");
  lines.push(renderSection("Results", { count: rows.length, stream: process.stdout }));
  if (rows.length === 0) {
    lines.push(renderSimpleList([], { empty: "(none)" }));
  } else {
    lines.push(
      renderTable(
        ["Target", "Status", "Detail"],
        rows.map((row) => [
          `${row.upstream}:${row.path}`,
          formatRefreshStatus(row.status),
          formatRefreshDetail(row)
        ]),
        { stream: process.stdout }
      )
    );
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

const NEW_SKILL_DESCRIPTION = "TODO: say what this skill does and when to use it.";

export async function cmdProfileNewSkill({
  profile,
  name,
  description = null,
  skillPath = null,
  includeScripts = false,
  includeReferences = false
}) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const skillName = normalizeRequiredText(name, "Skill name");
  const skillDescription = typeof description === "string" && description.trim().length > 0 ? description.trim() : NEW_SKILL_DESCRIPTION;
  const { profile: profileDoc } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profileDoc);
  const targetRoot = skillPath
    ? path.resolve(skillPath)
    : path.join(packRoot, "skills", skillName);

  if (await fs.pathExists(targetRoot)) {
    throw new Error(`Skill path '${targetRoot}' already exists.`);
  }

  await fs.ensureDir(targetRoot);
  if (includeScripts) {
    await fs.ensureDir(path.join(targetRoot, "scripts"));
    await fs.writeFile(path.join(targetRoot, "scripts", ".keep"), "", "utf8");
  }
  if (includeReferences) {
    await fs.ensureDir(path.join(targetRoot, "references"));
    await fs.writeFile(path.join(targetRoot, "references", ".keep"), "", "utf8");
  }

  await fs.writeFile(
    path.join(targetRoot, "SKILL.md"),
    [
      "---",
      `name: ${path.basename(targetRoot)}`,
      `description: ${JSON.stringify(skillDescription)}`,
      "---",
      "",
      `# ${skillName}`,
      "",
      "## Workflow",
      "",
      "1. Define the task this skill solves.",
      "2. Add any implementation guidance, scripts, references, or assets needed by the skill.",
      ""
    ].join("\n"),
    "utf8"
  );

  logInfo(`Created skill scaffold at '${targetRoot}'.`);
  if (skillDescription === NEW_SKILL_DESCRIPTION) {
    logInfo("Next: write its description. Agents read it to decide when to use the skill.");
  }
}

function diffSets(left, right) {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return {
    onlyLeft: [...leftSet].filter((item) => !rightSet.has(item)).sort((a, b) => a.localeCompare(b)),
    onlyRight: [...rightSet].filter((item) => !leftSet.has(item)).sort((a, b) => a.localeCompare(b))
  };
}

export async function cmdProfileDiff({ left, right, format = "text" }) {
  const leftProfile = normalizeRequiredText(left, "Left profile");
  const rightProfile = normalizeRequiredText(right, "Right profile");
  const leftInventory = await buildProfileInventory(leftProfile, { detail: "full" });
  const rightInventory = await buildProfileInventory(rightProfile, { detail: "full" });
  const skillDiff = diffSets(
    leftInventory.skills.items.map((item) => item.name),
    rightInventory.skills.items.map((item) => item.name)
  );
  const commandDiff = diffSets(
    leftInventory.commands.items.map((item) => item.name),
    rightInventory.commands.items.map((item) => item.name)
  );
  const hookDiff = diffSets(
    leftInventory.hooks.items.map((item) => item.name),
    rightInventory.hooks.items.map((item) => item.name)
  );
  const mcpDiff = diffSets(
    leftInventory.mcp.servers.map((item) => item.name),
    rightInventory.mcp.servers.map((item) => item.name)
  );

  const payload = {
    left: leftProfile,
    right: rightProfile,
    skills: skillDiff,
    commands: commandDiff,
    hooks: hookDiff,
    mcps: mcpDiff
  };
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  const lines = [renderSection("Profile Diff", { stream: process.stdout })];
  lines.push(
    renderKeyValueRows(
      [
        { key: "Left", value: accent(leftProfile, process.stdout) },
        { key: "Right", value: accent(rightProfile, process.stdout) }
      ],
      { stream: process.stdout }
    )
  );
  lines.push("");
  lines.push(renderSection("Skills", { stream: process.stdout }));
  lines.push(
    renderKeyValueRows(
      [
        { key: `Only In ${leftProfile}`, value: skillDiff.onlyLeft.join(", ") || muted("(none)", process.stdout) },
        { key: `Only In ${rightProfile}`, value: skillDiff.onlyRight.join(", ") || muted("(none)", process.stdout) }
      ],
      { stream: process.stdout }
    )
  );
  lines.push("");
  lines.push(renderSection("Commands", { stream: process.stdout }));
  lines.push(
    renderKeyValueRows(
      [
        { key: `Only In ${leftProfile}`, value: commandDiff.onlyLeft.join(", ") || muted("(none)", process.stdout) },
        { key: `Only In ${rightProfile}`, value: commandDiff.onlyRight.join(", ") || muted("(none)", process.stdout) }
      ],
      { stream: process.stdout }
    )
  );
  lines.push("");
  lines.push(renderSection("Hooks", { stream: process.stdout }));
  lines.push(
    renderKeyValueRows(
      [
        { key: `Only In ${leftProfile}`, value: hookDiff.onlyLeft.join(", ") || muted("(none)", process.stdout) },
        { key: `Only In ${rightProfile}`, value: hookDiff.onlyRight.join(", ") || muted("(none)", process.stdout) }
      ],
      { stream: process.stdout }
    )
  );
  lines.push("");
  lines.push(renderSection("MCP Servers", { stream: process.stdout }));
  lines.push(
    renderKeyValueRows(
      [
        { key: `Only In ${leftProfile}`, value: mcpDiff.onlyLeft.join(", ") || muted("(none)", process.stdout) },
        { key: `Only In ${rightProfile}`, value: mcpDiff.onlyRight.join(", ") || muted("(none)", process.stdout) }
      ],
      { stream: process.stdout }
    )
  );
  process.stdout.write(`${lines.join("\n")}\n`);
}

export async function cmdProfileClone({ source, target }) {
  const sourceName = normalizeRequiredText(source, "Source profile");
  const targetName = assertProfileName(target);
  const sourceResolved = await resolveProfile(sourceName);
  const sourcePackRoot = await resolvePack(sourceResolved.profile);
  const targetProfilePath = getProfilePath(targetName);
  const targetPackRoot = getPackRoot(targetName);

  if (await fs.pathExists(targetProfilePath)) {
    throw new Error(`Profile '${targetName}' already exists.`);
  }
  if (await fs.pathExists(targetPackRoot)) {
    throw new Error(`A pack of an earlier profile is still at '${targetPackRoot}'. Move or delete that folder, or use another name.`);
  }

  await fs.ensureDir(path.dirname(targetProfilePath));
  await fs.copy(sourcePackRoot, targetPackRoot);
  await writeJsonFile(targetProfilePath, {
    schemaVersion: 2,
    name: targetName,
    packPath: `workspace/packs/${targetName}`,
    description: sourceResolved.profile.description ?? "",
    ...(sourceResolved.profile.extends ? { extends: sourceResolved.profile.extends } : {}),
    ...(sourceResolved.profile.agentOverrides ? { agentOverrides: sourceResolved.profile.agentOverrides } : {})
  });
  logInfo(`Cloned profile '${sourceName}' to '${targetName}'.`);
}
