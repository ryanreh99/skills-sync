import fs from "fs-extra";
import path from "node:path";
import { readAgentSkillFolders } from "./agent-skill-folders.js";
import { detectInstalledAgents } from "./agent-detection.js";
import { describeAgentEdits, findAgentEdits, restoreOwnAgentFiles, setAsideEditedFile } from "./agent-edits.js";
import {
  LOCAL_OVERRIDES_ROOT,
  MANAGED_BY,
  RUNTIME_INTERNAL_ROOT,
  bindingMatches,
  createDirectoryBinding,
  detectOsName,
  existsOrLink,
  expandTargetPath,
  fileSha256,
  isInsidePath,
  logInfo,
  logWarn,
  pathsEqual,
  readJsonFile,
  resolveLinkTarget,
  writeJsonFile
} from "./core.js";
import { loadAgentIntegrations, resolveAgentRuntimePath } from "./agent-integrations.js";
import { parseEntityFilterOption, entitySelectionIncludes, bindingMatchesSelectedEntities } from "./entity-surfaces.js";
import { parseAgentFilterOption } from "./agent-registry.js";
import { applyManagedHookConfigForAgent, removeManagedHookConfig } from "./hook-config.js";
import { loadEffectiveTargets } from "./config.js";
import {
  INSTRUCTIONS_BINDING_KIND,
  applyManagedInstructionsFile,
  describeOversizedInstructions,
  describeUnfollowedIncludes,
  readBundleInstructions,
  readInstructionsLimit,
  removeManagedInstructionsFile,
  selectInstructionsForAgent
} from "./instructions.js";
import { loadImportLock, saveImportLock } from "./import-lock.js";
import {
  applyManagedMcpConfigForAgent,
  removeManagedMcpConfig,
  resolveAgentMcpConfigKind
} from "./mcp-config.js";

export async function getStatePath() {
  return path.join(LOCAL_OVERRIDES_ROOT, "state", "active-profile.json");
}

/** Left behind by a full unlink, so doctor can tell that from links that went missing. */
export function getUnlinkedMarkerPath() {
  return path.join(LOCAL_OVERRIDES_ROOT, "state", "unlinked");
}

function getDirectoryBindingSpecs(
  integrations,
  effectiveTargets,
  runtimeInternalRoot,
  selectedAgents = null,
  selectedEntities = null
) {
  const specs = [];
  for (const integration of integrations) {
    if (selectedAgents && !selectedAgents.has(integration.id)) {
      continue;
    }
    const target = effectiveTargets[integration.id] ?? {};
    if (entitySelectionIncludes(selectedEntities, "skills") && normalizeTargetValue(target.skillsDir)) {
      specs.push({
        tool: integration.id,
        kind: "dir",
        surface: "skills",
        sourcePath: resolveAgentRuntimePath(runtimeInternalRoot, integration, "skills"),
        targetRawPath: target.skillsDir
      });
    }
    if (
      entitySelectionIncludes(selectedEntities, "commands") &&
      integration.commandKind !== "unsupported" &&
      normalizeTargetValue(target.commandsDir)
    ) {
      specs.push({
        tool: integration.id,
        kind: "command-dir",
        surface: "commands",
        sourcePath: resolveAgentRuntimePath(runtimeInternalRoot, integration, "commands"),
        targetRawPath: target.commandsDir
      });
    }
  }
  return specs;
}

function normalizeTargetValue(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function getConfigSpecs(
  integrations,
  effectiveTargets,
  runtimeInternalRoot,
  selectedAgents = null,
  selectedEntities = null
) {
  const specs = [];
  for (const integration of integrations) {
    if (selectedAgents && !selectedAgents.has(integration.id)) {
      continue;
    }
    const target = effectiveTargets[integration.id] ?? {};
    if (entitySelectionIncludes(selectedEntities, "mcp")) {
      specs.push({
        tool: integration.id,
        kind: "config",
        surface: "mcp",
        agent: integration,
        sourcePath: resolveAgentRuntimePath(runtimeInternalRoot, integration, "config"),
        targetRawPath: target.mcpConfig,
        configKind: resolveAgentMcpConfigKind(integration)
      });
    }
    if (
      entitySelectionIncludes(selectedEntities, "hooks") &&
      integration.hookKind !== "unsupported" &&
      normalizeTargetValue(target.hooksConfig)
    ) {
      specs.push({
        tool: integration.id,
        kind: "hook-config",
        surface: "hooks",
        agent: integration,
        sourcePath: resolveAgentRuntimePath(runtimeInternalRoot, integration, "hooks"),
        targetRawPath: target.hooksConfig
      });
    }
  }
  return specs;
}

function getInstructionsSpecs(integrations, effectiveTargets, selectedAgents = null, selectedEntities = null) {
  const specs = [];
  if (!entitySelectionIncludes(selectedEntities, "instructions")) {
    return specs;
  }
  for (const integration of integrations) {
    if (selectedAgents && !selectedAgents.has(integration.id)) {
      continue;
    }
    const target = effectiveTargets[integration.id] ?? {};
    const targetRawPath = normalizeTargetValue(target.instructionsFile);
    if (integration.instructionsKind === "unsupported" || !integration.instructionsKind || !targetRawPath) {
      continue;
    }
    specs.push({
      tool: integration.id,
      kind: INSTRUCTIONS_BINDING_KIND,
      surface: "instructions",
      agent: integration,
      targetRawPath
    });
  }
  return specs;
}

function filterBindings(bindings, selectedAgents, selectedEntities) {
  if ((!selectedAgents || selectedAgents.size === 0) && (!selectedEntities || selectedEntities.size === 0)) {
    return {
      targeted: [...bindings],
      untouched: []
    };
  }
  const targeted = [];
  const untouched = [];
  for (const binding of bindings) {
    const matchesAgent = !selectedAgents || selectedAgents.size === 0 || selectedAgents.has(binding.tool);
    const matchesEntity = bindingMatchesSelectedEntities(binding, selectedEntities);
    if (matchesAgent && matchesEntity) {
      targeted.push(binding);
    } else {
      untouched.push(binding);
    }
  }
  return {
    targeted,
    untouched
  };
}

async function updateImportMaterialization(profileName, selectedAgents, modeByAgent, remove = false) {
  const lockState = await loadImportLock();
  const targetAgents = selectedAgents ? [...selectedAgents] : [];
  let changed = false;

  for (const entry of lockState.lock.imports) {
    if (entry.profile !== profileName) {
      continue;
    }
    const existing = new Map(
      (Array.isArray(entry.materializedAgents) ? entry.materializedAgents : []).map((item) => [item.id, item])
    );
    for (const agentId of targetAgents) {
      if (remove) {
        if (existing.delete(agentId)) {
          changed = true;
        }
        continue;
      }
      const nextValue = {
        id: agentId,
        mode: modeByAgent.get(agentId) ?? "unknown",
        appliedAt: new Date().toISOString()
      };
      const previous = existing.get(agentId);
      if (!previous || previous.mode !== nextValue.mode) {
        changed = true;
      }
      existing.set(agentId, nextValue);
    }
    entry.materializedAgents = Array.from(existing.values()).sort((left, right) => left.id.localeCompare(right.id));
  }

  if (changed) {
    await saveImportLock(lockState);
  }
}

async function pointsTo(targetPath, sourcePath) {
  const linkTarget = await resolveLinkTarget(targetPath);
  return Boolean(linkTarget) && pathsEqual(linkTarget, sourcePath);
}

/** What a generated folder gives the agent, as `{ path, sourcePath, isFile }`. */
async function listDirectoryEntries(spec, sourcePath, runtimeRoot, contentRoot) {
  const contentPath = path.join(contentRoot, path.relative(runtimeRoot, sourcePath));
  if (spec.surface === "skills") {
    const folders = await readAgentSkillFolders(contentRoot, contentPath);
    return folders.map((folder) => ({
      path: folder.path,
      sourcePath: path.join(runtimeRoot, path.relative(contentRoot, folder.sourcePath)),
      isFile: false
    }));
  }
  return (await fs.readdir(contentPath, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() || entry.isFile())
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => ({ path: entry.name, sourcePath: path.join(sourcePath, entry.name), isFile: entry.isFile() }));
}

/**
 * Installs a generated skills or commands folder entry by entry, so the agent's folder, and any folder
 * that only groups skills, stays a real one that the user and the agent can add to. Folders are linked. Files are copied, because Windows needs
 * elevation to link a file. Anything already there under the same name belongs to the user: it stays,
 * and is reported in keptOwn.
 */
async function bindDirectoryEntries({
  spec,
  entries,
  sourcePath,
  toContentPath,
  targetPath,
  osName,
  dryRun,
  bindings,
  createdTargets,
  createdDirectories,
  keptOwn,
  plannedActions
}) {
  if (entries.length === 0) {
    return;
  }

  let targetExists = await existsOrLink(targetPath);
  if (targetExists) {
    const linkTarget = await resolveLinkTarget(targetPath);
    if (linkTarget && pathsEqual(linkTarget, sourcePath)) {
      if (!dryRun) {
        await fs.remove(targetPath);
      }
      targetExists = false;
    } else if (linkTarget || !(await fs.stat(targetPath)).isDirectory()) {
      logWarn(
        `${spec.tool} did not receive the profile's ${spec.surface}: ${targetPath} is ` +
          `${linkTarget ? `your own link to ${linkTarget}` : "a file"}. Replace it with a folder, then run sync.`
      );
      keptOwn.push({ tool: spec.tool, surface: spec.surface, targetPath });
      return;
    }
  }
  if (!targetExists && !dryRun) {
    await fs.ensureDir(targetPath);
    createdDirectories.push(targetPath);
  }

  for (const entry of entries) {
    const { sourcePath: sourceEntryPath, isFile } = entry;
    const targetEntryPath = path.join(targetPath, entry.path.split("/").join(path.sep));
    const kind = isFile ? "command-file" : spec.kind;
    let action = "create-binding";
    let method = null;

    if (targetExists && (await existsOrLink(targetEntryPath))) {
      if (isFile || !(await pointsTo(targetEntryPath, sourceEntryPath))) {
        const identical =
          isFile &&
          (await fs.stat(targetEntryPath)).isFile() &&
          (await fileSha256(targetEntryPath)) === (await fileSha256(toContentPath(sourceEntryPath)));
        if (!identical) {
          logWarn(
            `${dryRun ? "Would keep" : "Kept"} your own ${targetEntryPath}. The profile has a ` +
              `${spec.surface === "commands" ? "command" : "skill"} with the same name, which ${spec.tool} did not receive.`
          );
          keptOwn.push({ tool: spec.tool, surface: spec.surface, targetPath: targetEntryPath });
        }
        plannedActions.push({ tool: spec.tool, kind, sourcePath: sourceEntryPath, targetPath: targetEntryPath, action: "keep-existing" });
        continue;
      }
      action = "adopt-existing";
      method = osName === "windows" ? "junction" : "symlink";
    }

    if (!dryRun) {
      const groupPath = path.dirname(targetEntryPath);
      if (!pathsEqual(groupPath, targetPath) && !(await fs.pathExists(groupPath))) {
        await fs.ensureDir(groupPath);
        createdDirectories.push(groupPath);
      }
      if (!method && isFile) {
        await fs.copy(toContentPath(sourceEntryPath), targetEntryPath);
        method = "copy";
        createdTargets.push(targetEntryPath);
      } else if (!method) {
        method = await createDirectoryBinding(sourceEntryPath, targetEntryPath, osName);
        createdTargets.push(targetEntryPath);
      }
      bindings.push({
        tool: spec.tool,
        kind,
        targetPath: targetEntryPath,
        sourcePath: sourceEntryPath,
        method,
        hash: isFile ? await fileSha256(targetEntryPath) : null,
        managedBy: MANAGED_BY
      });
    }
    plannedActions.push({ tool: spec.tool, kind, sourcePath: sourceEntryPath, targetPath: targetEntryPath, action });
  }
}

async function removeEmptyDirectories(directories) {
  // Deepest first, so a nested folder does not keep its parent.
  for (const directory of [...directories].sort((left, right) => right.length - left.length)) {
    await fs.rmdir(directory).catch(() => {});
  }
}

/**
 * An agent's commands directory can sit inside its skills directory (Codex: vendor_imports/commands).
 * When the skills binding is one link to the generated runtime, the nested binding lives in that
 * runtime and disappears whenever it is rebuilt. A partial sync rebuilds every agent's runtime but
 * rebinds only the selected surfaces, so nested bindings outside the selection are recreated here.
 * Any other missing target is left for doctor to report.
 */
async function restoreNestedDirectoryBindings(untouchedBindings, allBindings, osName) {
  const isDirectoryKind = (binding) => binding.kind === "dir" || binding.kind === "command-dir";
  const linkedRoots = allBindings.filter(isDirectoryKind);
  for (const binding of untouchedBindings) {
    if (!isDirectoryKind(binding) || (await existsOrLink(binding.targetPath)) || !(await fs.pathExists(binding.sourcePath))) {
      continue;
    }
    for (const root of linkedRoots) {
      if (root !== binding && isInsidePath(root.targetPath, binding.targetPath) && (await bindingMatches(root))) {
        binding.method = await createDirectoryBinding(binding.sourcePath, binding.targetPath, osName);
        break;
      }
    }
  }
}

export async function unlinkInternal(options = {}) {
  const {
    suppressNoStateMessage = false,
    dryRun = false,
    agents = null,
    entities = null,
    deferKinds = null,
    quiet = false,
    nextCanonicalMcp = null,
    removeCreatedDirectories = false
  } = options;
  const statePath = await getStatePath();
  if (!(await fs.pathExists(statePath))) {
    if (!suppressNoStateMessage) {
      logInfo("No active bindings to unlink.");
    }
    return { removed: 0, skipped: 0, remainingBindings: [], deferredBindings: [] };
  }

  const state = await fs.readJson(statePath);
  const bindings = Array.isArray(state.bindings) ? state.bindings : [];
  const selectedAgents = agents ? new Set(await parseAgentFilterOption(agents)) : null;
  const selectedEntities = entities ? new Set(parseEntityFilterOption(entities)) : null;
  const filtered = filterBindings(bindings, selectedAgents, selectedEntities);
  let removed = 0;
  let skipped = 0;
  const remainingBindings = [...filtered.untouched];
  const deferredBindings = [];
  const carriedServers = {};

  for (const binding of filtered.targeted) {
    if (deferKinds && deferKinds.has(binding.kind)) {
      // The caller (sync) reconciles these in place instead of remove-then-recreate.
      deferredBindings.push(binding);
      continue;
    }
    if (binding.kind === INSTRUCTIONS_BINDING_KIND) {
      try {
        const result = await removeManagedInstructionsFile(binding, { dryRun });
        if (result.removed) {
          removed += 1;
        }
        if (result.restoredBackup && !quiet) {
          logInfo(`${dryRun ? "Would restore" : "Restored"} pre-sync ${binding.tool} instructions from ${result.backupPath}`);
        }
      } catch (error) {
        skipped += 1;
        logWarn(`Skipping ${binding.tool} instructions at ${binding.targetPath}: ${error.message}`);
        remainingBindings.push(binding);
      }
      continue;
    }
    if (binding.kind === "config") {
      try {
        const result = await removeManagedMcpConfig(binding, { dryRun, nextCanonicalMcp });
        if (result.removed) {
          removed += 1;
        }
        carriedServers[binding.tool] = result.carriedServers ?? {};
        if (nextCanonicalMcp && (result.editedServers ?? []).length > 0) {
          logWarn(
            `MCP server ${result.editedServers.map((name) => `'${name}'`).join(", ")} was edited in ${binding.targetPath}. ` +
              "Sync puts the profile's version back. To keep the edit, make it in the profile with 'profile add-mcp'."
          );
        }
      } catch (error) {
        skipped += 1;
        logWarn(`Skipping a config binding because managed MCP removal failed: ${error.message}`);
        remainingBindings.push(binding);
      }
      continue;
    }
    if (binding.kind === "hook-config") {
      try {
        const result = await removeManagedHookConfig(binding, { dryRun });
        if (result.removed) {
          removed += 1;
        }
      } catch (error) {
        skipped += 1;
        logWarn(`Skipping a hook config binding because managed hook removal failed: ${error.message}`);
        remainingBindings.push(binding);
      }
      continue;
    }

    if (!(await existsOrLink(binding.targetPath))) {
      continue;
    }
    if (!(await bindingMatches(binding))) {
      skipped += 1;
      if (binding.kind === "command-file") {
        const backupPath = dryRun ? null : await setAsideEditedFile(binding.targetPath);
        logWarn(`${binding.targetPath} was edited since the last sync. ${backupPath ? `Saved your version to ${backupPath}` : "Sync would save your version beside it"}.`);
      } else {
        logWarn(`Leaving ${binding.targetPath} in place: it was replaced since the last sync, so it is yours now.`);
      }
      continue;
    }
    if (!dryRun) {
      await fs.remove(binding.targetPath);
    }
    removed += 1;
  }

  if (dryRun) {
    return { removed, skipped, remainingBindings, deferredBindings, carriedServers };
  }
  if (removeCreatedDirectories) {
    await removeEmptyDirectories(Array.isArray(state.createdDirectories) ? state.createdDirectories : []);
  }

  const removedSkillAgents = new Set(
    filtered.targeted.filter((binding) => binding.kind === "dir").map((binding) => binding.tool)
  );
  if (state.profile && removedSkillAgents.size > 0) {
    await updateImportMaterialization(state.profile, removedSkillAgents, new Map(), true);
  }

  // Deferred bindings stay recorded in state until the caller replaces them, so a failed sync
  // never loses track of a managed file or its backup.
  const persistedBindings = [...remainingBindings, ...deferredBindings];
  if (persistedBindings.length > 0) {
    await writeJsonFile(statePath, {
      ...state,
      updatedAt: new Date().toISOString(),
      bindings: persistedBindings
    });
  } else {
    await fs.remove(statePath);
  }
  return { removed, skipped, remainingBindings, deferredBindings, carriedServers };
}

/**
 * Remembers every installed link and managed file, and returns a function that puts them back. Sync
 * removes the old bindings before it writes the new ones, so a failure in between would otherwise
 * leave agents without skills, commands and MCP servers.
 */
async function rememberInstalledBindings() {
  const statePath = await getStatePath();
  const stateText = await fs.readFile(statePath, "utf8").catch(() => null);
  if (stateText === null) {
    return async () => {};
  }
  let bindings;
  try {
    bindings = JSON.parse(stateText).bindings ?? [];
  } catch {
    return async () => {};
  }
  const files = new Map();
  for (const binding of bindings) {
    if (["config", "hook-config", "command-file"].includes(binding.kind)) {
      files.set(binding.targetPath, await fs.readFile(binding.targetPath).catch(() => null));
    }
  }
  return async () => {
    let restored = 0;
    for (const binding of bindings) {
      const isLink = binding.kind === "dir" || binding.kind === "command-dir";
      if (isLink && !(await existsOrLink(binding.targetPath)) && (await fs.pathExists(binding.sourcePath))) {
        binding.method = await createDirectoryBinding(binding.sourcePath, binding.targetPath, detectOsName());
        restored += 1;
      }
    }
    for (const [filePath, content] of files) {
      const current = await fs.readFile(filePath).catch(() => null);
      if (content !== null && (current === null || !current.equals(content))) {
        await fs.outputFile(filePath, content);
        restored += 1;
      }
    }
    await fs.outputFile(statePath, stateText);
    if (restored > 0) {
      logWarn(`Sync did not finish, so ${restored} link(s) and file(s) it had already removed or changed were put back.`);
    }
  };
}

export async function applyBindings(profileName, options = {}) {
  if (options.dryRun === true) {
    return installBindings(profileName, options);
  }
  const putBack = await rememberInstalledBindings();
  try {
    return await installBindings(profileName, options);
  } catch (error) {
    await putBack().catch((restoreError) => logWarn(`Could not put the previous links back: ${restoreError.message}`));
    throw error;
  }
}

async function installBindings(profileName, options) {
  const { dryRun = false, previewRoot = null, quiet = false, agents = null, entities = null } = options;
  const info = (message) => {
    if (!quiet) {
      logInfo(message);
    }
  };
  const osName = detectOsName();
  const runtimeInternalRoot = RUNTIME_INTERNAL_ROOT;
  // A dry run reads a runtime built outside the live one, but plans the links that sync would make,
  // which point into the live one.
  const contentRoot = previewRoot ?? runtimeInternalRoot;
  const toContentPath = (sourcePath) => path.join(contentRoot, path.relative(runtimeInternalRoot, sourcePath));
  const bundlePath = path.join(contentRoot, "common", "bundle.json");
  const bundleMcpPath = path.join(contentRoot, "common", "mcp.json");
  const requestedProfile = typeof profileName === "string" && profileName.trim().length > 0 ? profileName.trim() : null;
  const profileHint = requestedProfile ?? "<name>";
  const syncGuidance = `Set active profile: use ${profileHint}\nRun sync: sync`;

  if (!(await fs.pathExists(bundlePath))) {
    throw new Error(`Missing runtime bundle metadata.\n${syncGuidance}`);
  }
  if (!(await fs.pathExists(bundleMcpPath))) {
    throw new Error(`Missing runtime bundle MCP manifest.\n${syncGuidance}`);
  }

  let bundle;
  try {
    bundle = await fs.readJson(bundlePath);
  } catch (error) {
    throw new Error(`Failed to read runtime bundle metadata: ${error.message}`);
  }
  const bundleProfile = typeof bundle.profile === "string" && bundle.profile.trim().length > 0 ? bundle.profile.trim() : null;
  const effectiveProfile = requestedProfile ?? bundleProfile;
  if (!effectiveProfile) {
    throw new Error("Could not determine profile for runtime sync. Set one first with 'use <name>', then run sync.");
  }
  if (requestedProfile && bundleProfile && bundleProfile !== requestedProfile) {
    throw new Error(
      `Runtime artifacts are stale for requested profile '${requestedProfile}'. Found bundle profile '${bundleProfile}'.\n` +
        `Set active profile: use ${requestedProfile}\n` +
        "Run sync: sync"
    );
  }
  const canonicalMcp = await fs.readJson(bundleMcpPath);
  const selectedAgents = agents ? new Set(await parseAgentFilterOption(agents)) : null;
  const selectedEntities = entities ? new Set(parseEntityFilterOption(entities)) : null;
  const integrations = await loadAgentIntegrations();

  const effectiveTargets = await loadEffectiveTargets(osName);
  const statePath = await getStatePath();
  // Without an explicit --agents selection, only agents that are installed (or already managed)
  // receive bindings. Managed agents always count, so skipping never removes existing bindings.
  // This must read the state before the previous bindings are unlinked below.
  let specAgents = selectedAgents;
  if (!selectedAgents) {
    const stateForDetection = (await fs.pathExists(statePath)) ? await fs.readJson(statePath).catch(() => null) : null;
    const detection = await detectInstalledAgents({
      integrations,
      targets: effectiveTargets,
      osName,
      stateBindings: Array.isArray(stateForDetection?.bindings) ? stateForDetection.bindings : []
    });
    specAgents = new Set();
    for (const integration of integrations) {
      const result = detection.get(integration.id);
      if (result?.installed !== false) {
        specAgents.add(integration.id);
      } else {
        info(`Skipped ${integration.id}: not installed (${result.reason}). Run 'sync --agents ${integration.id}' to sync it anyway.`);
      }
    }
  }

  let previousInstructionBindings = [];
  let previousCreatedDirectories = [];
  let previousKeptOwn = [];
  let carriedServers = {};
  if (await fs.pathExists(statePath)) {
    const existingState = await fs.readJson(statePath).catch(() => null);
    previousCreatedDirectories = Array.isArray(existingState?.createdDirectories) ? existingState.createdDirectories : [];
    previousKeptOwn = Array.isArray(existingState?.keptOwn) ? existingState.keptOwn : [];
    previousInstructionBindings = filterBindings(
      Array.isArray(existingState?.bindings) ? existingState.bindings : [],
      selectedAgents,
      selectedEntities
    ).targeted.filter((binding) => binding.kind === INSTRUCTIONS_BINDING_KIND);
    if (
      existingState?.profile &&
      existingState.profile !== effectiveProfile &&
      ((selectedAgents && selectedAgents.size > 0) || (selectedEntities && selectedEntities.size > 0))
    ) {
      throw new Error(
        `Cannot partially sync profile '${effectiveProfile}' while active state belongs to '${existingState.profile}'. Run unlink first.`
      );
    }
    if (dryRun) {
      info("Dry-run: existing state file detected. Sync would unlink previous managed bindings first.");
      } else {
        const unlinkResult = await unlinkInternal({
          suppressNoStateMessage: true,
          agents,
          entities,
          deferKinds: new Set([INSTRUCTIONS_BINDING_KIND]),
          quiet,
          nextCanonicalMcp: canonicalMcp
        });
        carriedServers = unlinkResult.carriedServers ?? {};
      if (unlinkResult.remainingBindings.length > 0) {
        const remainingOutsideSelection = unlinkResult.remainingBindings.every(
          (binding) => {
            const matchesAgent = !selectedAgents || selectedAgents.size === 0 || selectedAgents.has(binding.tool);
            const matchesEntity = bindingMatchesSelectedEntities(binding, selectedEntities);
            return !(matchesAgent && matchesEntity);
          }
        );
        if (!remainingOutsideSelection) {
          throw new Error(
            "Cannot continue sync because some previous bindings could not be safely unlinked.\n" +
              "Run unlink/doctor, resolve reported paths manually, then retry sync."
          );
        }
      }
    }
  }

  const directorySpecs = getDirectoryBindingSpecs(
    integrations,
    effectiveTargets,
    runtimeInternalRoot,
    specAgents,
    selectedEntities
  );
  const configSpecs = getConfigSpecs(
    integrations,
    effectiveTargets,
    runtimeInternalRoot,
    specAgents,
    selectedEntities
  );
  const instructionsSpecs = getInstructionsSpecs(integrations, effectiveTargets, specAgents, selectedEntities);
  const bundleInstructions = instructionsSpecs.length > 0 ? await readBundleInstructions(contentRoot) : null;
  const bindings = [];
  const createdTargets = [];
  const createdDirectories = [];
  const keptOwn = [];
  const plannedActions = [];

  if (dryRun) {
    const edits = describeAgentEdits(await findAgentEdits(runtimeInternalRoot));
    if (edits.length > 0) {
      logWarn(`Sync would save these files, changed or added inside synced agent folders, before replacing them:\n${edits.map((line) => `  ${line}`).join("\n")}`);
    }
  }

  try {
    for (const spec of directorySpecs) {
      const sourcePath = path.resolve(spec.sourcePath);
      if (!(await fs.pathExists(toContentPath(sourcePath)))) {
        throw new Error(
          "Source directory missing for runtime sync.\n" +
            `Set active profile: use ${effectiveProfile}\n` +
            "Run sync: sync"
        );
      }

      await bindDirectoryEntries({
        spec,
        entries: await listDirectoryEntries(spec, sourcePath, runtimeInternalRoot, contentRoot),
        sourcePath,
        toContentPath,
        targetPath: expandTargetPath(spec.targetRawPath, osName),
        osName,
        dryRun,
        bindings,
        createdTargets,
        createdDirectories,
        keptOwn,
        plannedActions
      });
    }

    for (const spec of configSpecs) {
      const sourcePath = path.resolve(spec.sourcePath);
      if (!(await fs.pathExists(toContentPath(sourcePath)))) {
        throw new Error(
          "Source config missing for runtime sync.\n" +
            `Set active profile: use ${effectiveProfile}\n` +
            "Run sync: sync"
        );
      }

      const targetPath = expandTargetPath(spec.targetRawPath, osName);
      const result = spec.kind === "config"
        ? await applyManagedMcpConfigForAgent({
            agent: spec.agent,
            targetPath,
            canonicalMcp,
            dryRun,
            configKind: spec.configKind,
            carriedServers: carriedServers[spec.tool] ?? {}
          })
        : await applyManagedHookConfigForAgent({
            agent: spec.agent,
            targetPath,
            projectedHooks: await readJsonFile(toContentPath(sourcePath)),
            dryRun
          });

      plannedActions.push({
        tool: spec.tool,
        kind: spec.kind,
        sourcePath,
        targetPath,
        action: result.wouldWrite ? "update-config" : "no-change"
      });

      if (!dryRun) {
        bindings.push({
          tool: spec.tool,
          kind: spec.kind,
          targetPath,
          sourcePath,
          method: result.method,
          hash: result.hash,
          ...(spec.kind === "config" ? { configKind: spec.configKind } : {}),
          ...(result.managedNames ? { managedNames: result.managedNames } : {}),
          ...(result.managedHashes ? { managedHashes: result.managedHashes } : {}),
          ...(result.managedKeys ? { managedKeys: result.managedKeys } : {}),
          ...(result.shadowedServers && Object.keys(result.shadowedServers).length > 0
            ? { shadowedServers: result.shadowedServers }
            : {}),
          ...(result.shadowedHooks && Object.keys(result.shadowedHooks).length > 0
            ? { shadowedHooks: result.shadowedHooks }
            : {}),
          managedBy: MANAGED_BY
        });
      }
    }

    const reboundInstructionTargets = [];
    if (bundleInstructions) {
      const agentsWithNewText = [];
      for (const spec of instructionsSpecs) {
        const instructions = selectInstructionsForAgent(bundleInstructions, spec.agent);
        const targetPath = expandTargetPath(spec.targetRawPath, osName);
        const previousBinding =
          previousInstructionBindings.find((binding) => binding.tool === spec.tool && pathsEqual(binding.targetPath, targetPath)) ??
          null;
        const result = await applyManagedInstructionsFile({
          sourceContent: instructions.content,
          targetPath,
          previousBinding,
          dryRun
        });
        const agentConfigPath = expandTargetPath(effectiveTargets[spec.tool].mcpConfig, osName);
        const oversized = describeOversizedInstructions(
          spec.agent,
          instructions.bytes,
          await readInstructionsLimit(spec.agent, agentConfigPath)
        );
        if (oversized) {
          logWarn(oversized);
        }
        if (result.wouldWrite) {
          agentsWithNewText.push(spec.agent);
        }
        reboundInstructionTargets.push(targetPath);
        if (result.createdBackupPath) {
          const reason = result.drifted
            ? "was edited since the last sync"
            : "existed and was not managed by skills-sync";
          const verb = dryRun ? "Would back up" : "Backed up";
          logWarn(`${spec.tool} instructions ${reason}. ${verb} the existing file to ${result.createdBackupPath}`);
        }
        plannedActions.push({
          tool: spec.tool,
          kind: spec.kind,
          sourcePath: instructions.sourcePath,
          targetPath,
          action: result.action,
          ...(result.createdBackupPath ? { backupPath: result.createdBackupPath } : {})
        });
        if (!dryRun) {
          bindings.push({
            tool: spec.tool,
            kind: spec.kind,
            targetPath,
            sourcePath: instructions.sourcePath,
            method: result.method,
            hash: result.hash,
            ...(result.backupPath ? { backupPath: result.backupPath } : {}),
            ...(result.adopted ? { adopted: true } : {}),
            managedBy: MANAGED_BY
          });
        }
      }
      const unfollowed = describeUnfollowedIncludes(bundleInstructions, agentsWithNewText);
      if (unfollowed) {
        info(unfollowed);
      }
    }

    // Previously managed instruction files that are no longer projected (pack file removed, agent
    // dropped) are released: remove our copy and restore any pre-sync backup.
    for (const previousBinding of previousInstructionBindings) {
      if (reboundInstructionTargets.some((targetPath) => pathsEqual(targetPath, previousBinding.targetPath))) {
        continue;
      }
      plannedActions.push({
        tool: previousBinding.tool,
        kind: previousBinding.kind,
        sourcePath: previousBinding.sourcePath,
        targetPath: previousBinding.targetPath,
        action: "release"
      });
      try {
        const result = await removeManagedInstructionsFile(previousBinding, { dryRun });
        if (result.restoredBackup) {
          info(`${dryRun ? "Would restore" : "Restored"} pre-sync ${previousBinding.tool} instructions from ${result.backupPath}`);
        }
      } catch (error) {
        logWarn(`Keeping ${previousBinding.tool} instructions at ${previousBinding.targetPath}: ${error.message}`);
        if (!dryRun) {
          bindings.push(previousBinding);
        }
      }
    }
  } catch (error) {
    if (!dryRun) {
      for (const createdTarget of createdTargets) {
        if (await existsOrLink(createdTarget)) {
          await fs.remove(createdTarget);
        }
      }
      await removeEmptyDirectories(createdDirectories);
    }
    throw error;
  }

  if (dryRun) {
    const byTool = new Map();
    for (const action of plannedActions) {
      byTool.set(action.tool, (byTool.get(action.tool) ?? 0) + 1);
    }
    info(`Dry-run sync preview for profile '${effectiveProfile}' complete. No files were modified.`);
    for (const tool of Array.from(byTool.keys()).sort((left, right) => left.localeCompare(right))) {
      info(`  ${tool}: ${byTool.get(tool)} planned action(s)`);
    }
    return {
      dryRun: true,
      profile: effectiveProfile,
      os: osName,
      plannedActions
    };
  }

  const stateDocument = {
    managedBy: MANAGED_BY,
    profile: effectiveProfile,
    os: osName,
    appliedAt: new Date().toISOString(),
    createdDirectories: [...new Set([...previousCreatedDirectories, ...createdDirectories])],
    keptOwn: [
      ...previousKeptOwn.filter(
        (item) =>
          (selectedAgents && selectedAgents.size > 0 && !selectedAgents.has(item.tool)) ||
          !entitySelectionIncludes(selectedEntities, item.surface)
      ),
      ...keptOwn
    ],
    bindings
  };
  await restoreOwnAgentFiles(effectiveTargets);
  let existingState = null;
  if (await fs.pathExists(statePath)) {
    existingState = await fs.readJson(statePath).catch(() => null);
  }
  if (
    existingState &&
    ((selectedAgents && selectedAgents.size > 0) || (selectedEntities && selectedEntities.size > 0))
  ) {
    const existingBindings = Array.isArray(existingState.bindings) ? existingState.bindings : [];
    const untouched = filterBindings(existingBindings, selectedAgents, selectedEntities).untouched;
    stateDocument.bindings = [...untouched, ...bindings];
    await restoreNestedDirectoryBindings(untouched, stateDocument.bindings, osName);
  }
  await writeJsonFile(statePath, stateDocument);
  await fs.remove(getUnlinkedMarkerPath());

  const modeByAgent = new Map();
  for (const binding of bindings) {
    if (binding.kind === "dir") {
      modeByAgent.set(binding.tool, binding.method);
    }
  }
  await updateImportMaterialization(
    effectiveProfile,
    selectedAgents ?? new Set(bindings.map((binding) => binding.tool)),
    modeByAgent,
    false
  );

  info(`Synced profile '${effectiveProfile}'.`);
  info(`Target OS: ${osName}`);
}

export async function unlinkBindings(options = {}) {
  const { dryRun = false, agents = null, entities = null } = options;
  const { removed, skipped, remainingBindings } = await unlinkInternal({ dryRun, agents, entities, removeCreatedDirectories: true });
  if (dryRun) {
    logInfo(`Dry-run unlink complete. Would remove ${removed} binding(s), skip ${skipped} binding(s).`);
    return { dryRun: true, removed, skipped, remainingBindings };
  }
  logInfo(`Unlink complete. Removed ${removed} binding(s), skipped ${skipped} binding(s).`);
  if (remainingBindings.length === 0) {
    await fs.outputFile(getUnlinkedMarkerPath(), `${new Date().toISOString()}\n`);
  } else {
    logWarn("State file still contains unresolved bindings. Run doctor for remediation steps.");
  }
  return { dryRun: false, removed, skipped, remainingBindings };
}

export async function cmdApply(profileName, options = {}) {
  return applyBindings(profileName, options);
}

export async function cmdUnlink(options = {}) {
  return unlinkBindings(options);
}
