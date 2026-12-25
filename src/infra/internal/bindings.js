// The commands that change the agents' files: sync, apply and unlink. Each one plans first, stops when a
// file cannot be read, and then makes all of its changes or none.
import fs from "fs-extra";
import path from "node:path";
import { describeAgentEdits, restoreOwnAgentFiles } from "./agent-edits.js";
import { detectInstalledAgents } from "./agent-detection.js";
import { loadAgentIntegrations, resolveAgentRuntimePath } from "./agent-integrations.js";
import { parseAgentFilterOption } from "./agent-registry.js";
import { STATE_PATH, UNLINKED_MARKER_PATH, formatStateDocument, readAppliedState } from "./applied-state.js";
import { previewProfile, stageProfile } from "./build.js";
import { readIfPresent, withConfigCopies } from "./config-copy.js";
import { loadEffectiveTargets } from "./config.js";
import {
  MANAGED_BY,
  RUNTIME_INTERNAL_ROOT,
  detectOsName,
  expandTargetPath,
  logInfo,
  logWarn,
  pathsEqual,
  readJsonFile
} from "./core.js";
import {
  BINDING_KIND_BY_SURFACE,
  bindingMatchesSelectedEntities,
  bindingSurfaceForKind,
  entitySelectionIncludes,
  parseEntityFilterOption
} from "./entity-surfaces.js";
import { readBundleInstructions } from "./instructions.js";
import { resolveAgentMcpConfigKind } from "./mcp-config.js";
import { withSyncLock } from "./sync-lock.js";
import { createPlan, planConfigs, planFolders, planInstructions } from "./sync-plan.js";
import { printReport } from "./sync-report.js";
import { hasUnfinishedSync, recoverUnfinishedSync, runUndoable } from "./undo-log.js";

/** For each surface: which agents have it, and where their target and their part of the runtime are. */
const SURFACES = [
  { id: "skills", target: "skillsDir", runtime: "skills" },
  { id: "commands", target: "commandsDir", runtime: "commands", kindField: "commandKind" },
  { id: "mcp", target: "mcpConfig", runtime: "config" },
  { id: "hooks", target: "hooksConfig", runtime: "hooks", kindField: "hookKind" },
  { id: "instructions", target: "instructionsFile", kindField: "instructionsKind" }
];

function listSpecs(integrations, targets, osName) {
  return integrations.flatMap((integration) =>
    SURFACES.flatMap(({ id, target, runtime, kindField }) => {
      const rawPath = targets[integration.id]?.[target];
      const isSupported = !kindField || (integration[kindField] && integration[kindField] !== "unsupported");
      if (!isSupported || typeof rawPath !== "string" || rawPath.trim().length === 0) {
        return [];
      }
      return [
        {
          tool: integration.id,
          agent: integration,
          surface: id,
          kind: BINDING_KIND_BY_SURFACE[id],
          targetPath: expandTargetPath(rawPath.trim(), osName),
          ...(runtime ? { sourcePath: path.resolve(resolveAgentRuntimePath(RUNTIME_INTERNAL_ROOT, integration, runtime)) } : {}),
          ...(id === "mcp" ? { configKind: resolveAgentMcpConfigKind(integration) } : {})
        }
      ];
    })
  );
}

const isFolderBinding = (binding) => !isConfigBinding(binding) && !isInstructionsBinding(binding);
const isConfigBinding = (binding) => ["mcp", "hooks"].includes(bindingSurfaceForKind(binding.kind));
const isInstructionsBinding = (binding) => bindingSurfaceForKind(binding.kind) === "instructions";

/** Reads --agents and --entities into a test for bindings and specs. */
async function parseSelection({ agents = null, entities = null }) {
  const selectedAgents = agents ? new Set(await parseAgentFilterOption(agents)) : null;
  const selectedEntities = entities ? new Set(parseEntityFilterOption(entities)) : null;
  return {
    agents: selectedAgents,
    isPartial: (selectedAgents?.size ?? 0) > 0 || (selectedEntities?.size ?? 0) > 0,
    includes: (item) => (!selectedAgents?.size || selectedAgents.has(item.tool)) && bindingMatchesSelectedEntities(item, selectedEntities),
    includesSurface: (item) =>
      (!selectedAgents?.size || selectedAgents.has(item.tool)) && entitySelectionIncludes(selectedEntities, item.surface)
  };
}

const formatProblem = ({ path: filePath, reason }) => (!filePath || reason.includes(filePath) ? reason : `${filePath}: ${reason}`);

function throwProblems(problems) {
  if (problems.length === 0) {
    return;
  }
  // The same file can hold MCP servers and hooks, and more than one agent can use it.
  const lines = new Set(problems.map(formatProblem));
  throw new Error(`Nothing was changed, because these files stop the sync:\n${[...lines].map((line) => `  ${line}`).join("\n")}`);
}

/** Reads the profile a runtime was built for, and stops when it is not the one that was asked for. */
async function readRuntimeBundle(contentRoot, profileName) {
  const requested = typeof profileName === "string" && profileName.trim().length > 0 ? profileName.trim() : null;
  const guidance = `Set active profile: use ${requested ?? "<name>"}\nRun sync: sync`;
  const read = async (file, what) => {
    const filePath = path.join(contentRoot, "common", file);
    if (!(await fs.pathExists(filePath))) {
      throw new Error(`Missing runtime bundle ${what}.\n${guidance}`);
    }
    return readJsonFile(filePath);
  };
  const bundle = await read("bundle.json", "metadata");
  const canonicalMcp = await read("mcp.json", "MCP manifest");
  const built = typeof bundle.profile === "string" && bundle.profile.trim().length > 0 ? bundle.profile.trim() : null;
  if (!requested && !built) {
    throw new Error("Could not determine profile for runtime sync. Set one first with 'use <name>', then run sync.");
  }
  if (requested && built && built !== requested) {
    throw new Error(`Runtime artifacts are stale for requested profile '${requested}'. Found bundle profile '${built}'.\n${guidance}`);
  }
  return { profile: requested ?? built, canonicalMcp };
}

/**
 * The plan for the settings files stays apart from the rest, as `settings`, because agents write to those
 * files while they run. planSettings makes it anew when one did since.
 */
async function addSettingsPlan(plan, options, { isPreview }) {
  const planSettings = () => withConfigCopies((open) => planConfigs(createPlan(), open, options), { isPreview });
  return { ...plan, planSettings, settings: await planSettings() };
}

/**
 * Plans a sync of the runtime in contentRoot. That is the live runtime for `apply`, and one that is not in
 * place yet for `sync` and for a dry run. Links always point into the live one.
 */
async function planSync(profileName, options) {
  const { contentRoot = RUNTIME_INTERNAL_ROOT, dryRun = false, quiet = false, agents = null, entities = null } = options;
  const osName = detectOsName();
  const runtimeRoot = RUNTIME_INTERNAL_ROOT;
  const toContentPath = (sourcePath) => path.join(contentRoot, path.relative(runtimeRoot, sourcePath));
  const { profile, canonicalMcp } = await readRuntimeBundle(contentRoot, profileName);
  const integrations = await loadAgentIntegrations();
  const targets = await loadEffectiveTargets(osName);
  const allSpecs = listSpecs(integrations, targets, osName);
  const plan = createPlan();
  const state = await readAppliedState().catch((error) => {
    plan.problems.push({ reason: error.message });
    return null;
  });
  const stateBindings = state?.bindings ?? [];

  let selection = await parseSelection({ agents, entities });
  if (selection.isPartial && state?.profile && state.profile !== profile) {
    throw new Error(`Cannot partially sync profile '${profile}' while active state belongs to '${state.profile}'. Run unlink first.`);
  }
  // Up to 1.4 a whole skills folder was one link into the runtime, whose layout is different now.
  const isWholeFolderLink = (binding) =>
    isFolderBinding(binding) && allSpecs.some((spec) => spec.kind === binding.kind && pathsEqual(spec.sourcePath, binding.sourcePath));
  if (selection.isPartial && stateBindings.some(isWholeFolderLink)) {
    logWarn(
      "Syncing everything, not only what you selected, because an earlier version linked whole folders. " +
        "The next sync can be partial again."
    );
    selection = await parseSelection({});
  }

  // Without --agents, only agents that are installed or were synced before get anything.
  let isReceiving = () => true;
  if (!selection.agents?.size) {
    const detection = await detectInstalledAgents({ integrations, targets, osName, stateBindings });
    isReceiving = (spec) => detection.get(spec.tool)?.installed !== false;
    for (const [tool, result] of quiet ? [] : detection) {
      if (result.installed === false) {
        logInfo(`Skipped ${tool}: not installed (${result.reason}). Run 'sync --agents ${tool}' to sync it anyway.`);
      }
    }
  }
  const specs = allSpecs.filter((spec) => isReceiving(spec) && selection.includesSurface(spec));
  const previous = stateBindings.filter((binding) => selection.includes(binding));
  const specsOf = (...surfaces) => specs.filter((spec) => surfaces.includes(spec.surface));

  await planFolders(plan, {
    previous: previous.filter(isFolderBinding),
    specs: specsOf("skills", "commands"),
    createdDirectories: state?.createdDirectories ?? [],
    source: { runtimeRoot, contentRoot, toContentPath },
    comparesContent: dryRun
  });
  const toLiveInstructions = (item) => ({ ...item, sourcePath: path.join(runtimeRoot, path.relative(contentRoot, item.sourcePath)) });
  const instructions = await readBundleInstructions(contentRoot);
  await planInstructions(plan, {
    previous: previous.filter(isInstructionsBinding),
    specs: specsOf("instructions"),
    instructions: instructions && { ...toLiveInstructions(instructions), expanded: toLiveInstructions(instructions.expanded) }
  });
  // Read now, because a runtime that is not in place yet moves before a second plan needs them.
  const projectedHooks = new Map(
    await Promise.all(specsOf("hooks").map(async (spec) => [spec, await readJsonFile(toContentPath(spec.sourcePath))]))
  );
  const settingsOptions = { previous: previous.filter(isConfigBinding), specs: specsOf("mcp", "hooks"), canonicalMcp, projectedHooks };
  const complete = await addSettingsPlan(plan, settingsOptions, { isPreview: dryRun });
  throwProblems([...plan.problems, ...complete.settings.problems]);

  return {
    ...complete,
    profile,
    targets,
    otherBindings: stateBindings.filter((binding) => !previous.includes(binding)),
    state: {
      managedBy: MANAGED_BY,
      profile,
      os: osName,
      createdDirectories: [...new Set(plan.createdDirectories)],
      keptOwn: [...(state?.keptOwn ?? []).filter((item) => !selection.includesSurface(item)), ...plan.keptOwn]
    }
  };
}

/** Changes the agents' files as planned, and returns the bindings that the state has to hold from then on. */
async function changeAgents(plan, make) {
  await make(plan.changes);
  for (const { change, binding } of plan.links) {
    binding.method = change.method;
  }
  let { settings } = plan;
  const contents = await Promise.all(settings.files.map((file) => readIfPresent(file.path)));
  const isSame = (before, now) => (before && now ? before.equals(now) : before === now);
  if (!settings.files.every((file, index) => isSame(file.before, contents[index]))) {
    settings = await plan.planSettings();
    throwProblems(settings.problems.filter((problem) => !plan.settings.problems.some((item) => item.path === problem.path)));
  }
  await make(settings.changes);
  return [...plan.otherBindings, ...plan.bindings, ...settings.bindings, ...plan.kept, ...settings.kept];
}

async function installPlan(plan, make) {
  const bindings = await changeAgents(plan, make);
  await restoreOwnAgentFiles(plan.targets, make);
  const content = formatStateDocument({ ...plan.state, appliedAt: new Date().toISOString(), bindings });
  await make([{ kind: "write", path: STATE_PATH, content }]);
  if (await fs.pathExists(UNLINKED_MARKER_PATH)) {
    await make([{ kind: "removeFile", path: UNLINKED_MARKER_PATH }]);
  }
}

/** The list of a dry run says what the warnings say, so a dry run prints the hints only. */
const printHints = (plan) => [...plan.hints, ...plan.settings.hints].forEach((message) => logWarn(message));

function printMessages(plan, quiet = false) {
  plan.warnings.forEach((message) => logWarn(message));
  printHints(plan);
  (quiet ? [] : plan.notes).forEach((message) => logInfo(message));
}

function printSynced(plan, quiet) {
  printMessages(plan, quiet);
  if (!quiet) {
    logInfo(`Synced profile '${plan.profile}'.`);
    logInfo(`Target OS: ${plan.state.os}`);
  }
}

async function previewSync(profileName, options, contentRoot, backup = null) {
  if (await hasUnfinishedSync()) {
    logWarn(
      "An earlier command was stopped halfway. The next sync puts back what it had changed first, " +
        "so it can do more than this preview says."
    );
  }
  const plan = await planSync(profileName, { ...options, contentRoot, dryRun: true });
  printHints(plan);
  const report = [
    ...plan.report,
    ...plan.settings.report,
    ...describeAgentEdits(backup?.edits ?? []).map((line) => ({ action: "save", path: line, to: backup.backupRoot }))
  ];
  if (!options.quiet) {
    logInfo(`Dry-run sync preview for profile '${plan.profile}' complete. No files were modified.`);
    printReport(report);
  }
  return { dryRun: true, profile: plan.profile, os: plan.state.os, report };
}

/** Builds the profile and installs it. When any step fails, the runtime, the lock file and every agent are as before. */
export async function syncProfile(profileName, options = {}) {
  const { dryRun = false, quiet = false } = options;
  if (dryRun) {
    return previewProfile(profileName, (contentRoot, backup) => previewSync(profileName, options, contentRoot, backup));
  }
  return withSyncLock(async () => {
    await recoverUnfinishedSync();
    const stage = await stageProfile(profileName, { quiet, suggestNextStep: false });
    try {
      const plan = await planSync(profileName, { ...options, contentRoot: stage.root });
      await runUndoable(async (make) => {
        await stage.install(make);
        await installPlan(plan, make);
        await stage.saveLock(make);
      });
      await stage.announce();
      printSynced(plan, quiet);
      return { dryRun: false, profile: plan.profile };
    } finally {
      await stage.discard();
    }
  });
}

/** Installs the runtime that is already built. */
export async function applyBindings(profileName, options = {}) {
  if (options.dryRun === true) {
    return previewSync(profileName, options, RUNTIME_INTERNAL_ROOT);
  }
  return withSyncLock(async () => {
    await recoverUnfinishedSync();
    const plan = await planSync(profileName, options);
    await runUndoable((make) => installPlan(plan, make));
    printSynced(plan, options.quiet);
    return { dryRun: false, profile: plan.profile };
  });
}

async function planUnlink(options) {
  const state = await readAppliedState();
  if (!state) {
    return null;
  }
  const selection = await parseSelection(options);
  const previous = state.bindings.filter((binding) => selection.includes(binding));
  const plan = createPlan();
  await planFolders(plan, {
    previous: previous.filter(isFolderBinding),
    specs: [],
    createdDirectories: state.createdDirectories ?? [],
    source: null
  });
  await planInstructions(plan, { previous: previous.filter(isInstructionsBinding), specs: [], instructions: null, isUnlink: true });
  const settingsOptions = { previous: previous.filter(isConfigBinding), specs: [], canonicalMcp: null, isUnlink: true };
  const complete = await addSettingsPlan(plan, settingsOptions, { isPreview: options.dryRun === true });
  const { settings } = complete;
  plan.hints.push(...settings.problems.map((problem) => `Skipped the profile's entries in a file: ${formatProblem(problem)}`));
  return {
    ...complete,
    removed: plan.removed + settings.removed,
    skipped: plan.skipped + settings.skipped,
    otherBindings: state.bindings.filter((binding) => !previous.includes(binding)),
    state: { ...state, createdDirectories: plan.createdDirectories }
  };
}

async function removePlanned(plan, make) {
  const bindings = await changeAgents(plan, make);
  const now = new Date().toISOString();
  await make(
    bindings.length > 0
      ? [{ kind: "write", path: STATE_PATH, content: formatStateDocument({ ...plan.state, updatedAt: now, bindings }) }]
      : [
          { kind: "removeFile", path: STATE_PATH },
          { kind: "write", path: UNLINKED_MARKER_PATH, content: `${now}\n` }
        ]
  );
  return bindings;
}

export async function unlinkBindings(options = {}) {
  const { dryRun = false } = options;
  const work = async () => {
    const plan = await planUnlink(options);
    if (!plan) {
      logInfo("No active bindings to unlink.");
      return;
    }
    const { removed, skipped } = plan;
    if (dryRun) {
      printHints(plan);
      logInfo(`Dry-run unlink complete. Would remove ${removed} binding(s), skip ${skipped} binding(s).`);
      printReport([...plan.report, ...plan.settings.report]);
      return;
    }
    const remaining = await runUndoable((make) => removePlanned(plan, make));
    printMessages(plan);
    logInfo(`Unlink complete. Removed ${removed} binding(s), skipped ${skipped} binding(s).`);
    if (remaining.length > 0) {
      logWarn("State file still contains unresolved bindings. Run doctor for remediation steps.");
    }
  };
  // Without anything to unlink or to put back, there is no reason to make a lock in a home that may not have one.
  const hasWork = (await fs.pathExists(STATE_PATH)) || (await hasUnfinishedSync());
  if (dryRun || !hasWork) {
    return work();
  }
  return withSyncLock(async () => {
    await recoverUnfinishedSync();
    await work();
  });
}
