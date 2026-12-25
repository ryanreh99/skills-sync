// Builds the runtime agents link into, beside the live one. Nothing the agents see changes until the
// finished build is installed, which is a step that can be undone.
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import {
  CACHE_ROOT,
  RUNTIME_INTERNAL_ROOT,
  SCHEMAS,
  logInfo,
  logWarn,
  writeJsonFile
} from "./core.js";
import { resolvePack, resolveProfile } from "./config.js";
import {
  collectSourcePlanning,
  loadLockfile,
  loadUpstreamsConfig,
  resolveReferences,
  setPin
} from "./upstreams.js";
import { formatImportLock, removeImportRecords, upsertImportRecord } from "./import-lock.js";
import { assertJsonFileMatchesSchema } from "./core.js";
import { buildBundle } from "./bundle.js";
import { materializeBundleInstructions } from "./instructions.js";
import { loadEffectiveProfileState } from "./profile-runtime.js";
import { importAgentProjector, loadAgentIntegrations } from "./agent-integrations.js";
import { getAgentRegistryById } from "./agent-registry.js";
import { getNormalizedSourceDescriptor } from "./source-normalization.js";
import { announceNewSourceSkills } from "./source-skills-notice.js";
import { planAgentEditsBackup, warnAboutSavedEdits, writeAgentFilesManifest } from "./agent-edits.js";
import { discardStagedDirectory, prepareStagedDirectory } from "./runtime-swap.js";
import { withSyncLock } from "./sync-lock.js";
import { recoverUnfinishedSync, runUndoable } from "./undo-log.js";

export { collectImportedSkillEntries, collectLocalSkillEntries } from "./bundle.js";

/** Builds and installs the runtime. A missing source or an invalid manifest leaves every agent as it was. */
export async function buildProfile(profileName, options = {}) {
  return withSyncLock(async () => {
    await recoverUnfinishedSync();
    const stage = await stageProfile(profileName, options);
    try {
      await runUndoable(async (make) => {
        await stage.install(make);
        await stage.saveLock(make);
      });
      await stage.announce();
      return stage.result;
    } finally {
      await stage.discard();
    }
  });
}

/**
 * Builds the runtime beside the live one. The caller holds the sync lock, calls install and saveLock
 * inside runUndoable, and discard in the end.
 */
export async function stageProfile(profileName, options = {}) {
  try {
    return await buildStagedProfile(profileName, options);
  } catch (error) {
    await discardStagedDirectory(RUNTIME_INTERNAL_ROOT);
    throw error;
  }
}

/**
 * Builds the runtime into a temporary folder, passes that folder and the edits that a sync would save to
 * preview, and deletes the folder. The live runtime and the lock file stay as they are; only the upstream git cache can change, when a ref
 * without a lock pin has to be fetched.
 */
export async function previewProfile(profileName, preview) {
  const previewRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-preview-"));
  try {
    await buildStagedProfile(profileName, { previewRoot });
    return await preview(previewRoot, await planAgentEditsBackup(RUNTIME_INTERNAL_ROOT, previewRoot));
  } finally {
    await fs.rm(previewRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function buildStagedProfile(profileName, options) {
  const { quiet = false, lockMode = "write", suggestNextStep = true, previewRoot = null } = options;

  const { profile } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profile);

  const packManifestPath = path.join(packRoot, "pack.json");
  await assertJsonFileMatchesSchema(packManifestPath, SCHEMAS.packManifest);

  const effectiveState = await loadEffectiveProfileState(profileName);
  const normalizedMcp = effectiveState.normalizedMcp;
  const normalizedCommands = effectiveState.normalizedCommands;
  const normalizedHooks = effectiveState.normalizedHooks;
  const sources = effectiveState.effectiveSources;
  const upstreams = await loadUpstreamsConfig();
  const lockState = await loadLockfile();
  const agentRegistryById = await getAgentRegistryById();
  const cacheExistsBeforeBuild = await fs.pathExists(CACHE_ROOT);

  const { references, skillImports } = collectSourcePlanning(sources, upstreams.byId);
  if (!quiet && !cacheExistsBeforeBuild && references.length > 0) {
    logInfo("First sync may take longer while upstream cache is initialized.");
  }
  const lockConfigByMode = {
    read: {
      preferPinned: true,
      requirePinned: true,
      updatePins: false,
      allowLockUpdate: false
    },
    write: {
      preferPinned: true,
      requirePinned: false,
      updatePins: false,
      allowLockUpdate: true
    },
    refresh: {
      preferPinned: false,
      requirePinned: false,
      updatePins: true,
      allowLockUpdate: true
    }
  };
  const lockConfig = lockConfigByMode[lockMode];
  if (!lockConfig) {
    throw new Error(`Invalid lock mode '${lockMode}'. Use read, write, or refresh.`);
  }

  const resolvedReferences =
    references.length > 0
      ? await resolveReferences({
          references,
          upstreamById: upstreams.byId,
          lockState,
          ...lockConfig
        })
      : new Map();

  const runtimeInternalRoot = previewRoot ?? await prepareStagedDirectory(RUNTIME_INTERNAL_ROOT);

  const bundle = await buildBundle({
    profile,
    packRoots: effectiveState.packs.map((item) => item.packRoot),
    packRoot,
    skillImports,
    upstreamById: upstreams.byId,
    resolvedReferences,
    normalizedMcp,
    normalizedCommands,
    normalizedHooks,
    skillSettings: effectiveState.effectiveSkillSettings,
    runtimeInternalRoot
  });
  const bundledNames = new Set(bundle.skillEntries.map((entry) => entry.destRelative));
  const unknownSettings = Object.keys(effectiveState.effectiveSkillSettings.skills).filter((name) => !bundledNames.has(name));
  if (!quiet && unknownSettings.length > 0) {
    logWarn(`skills.json has settings for skills this profile does not have: ${unknownSettings.join(", ")}.`);
  }

  await materializeBundleInstructions(
    effectiveState.effectiveInstructions ?? null,
    runtimeInternalRoot
  );

  const buildTimestamp = new Date().toISOString();
  const previousImports = new Map(
    (Array.isArray(lockState.lock.imports) ? lockState.lock.imports : [])
      .filter((entry) => entry.profile === profile.name)
      .map((entry) => [
        [entry.profile, entry.upstream, entry.selectionPath, entry.destRelative].join("::"),
        entry
      ])
  );

  const integrations = await loadAgentIntegrations();
  const projectionContracts = {};
  for (const integration of integrations) {
    const tool = integration.id;
    const projector = await importAgentProjector(integration);
    const projectionResult = await projector({
      agent: integration,
      runtimeInternalRoot,
      bundleSkillsPath: bundle.bundleSkillsPath,
      bundleMcpPath: bundle.bundleMcpPath,
      packRoot,
      bundleCommandsPath: bundle.bundleCommandsPath,
      bundleHooksPath: bundle.bundleHooksPath
    });
    projectionContracts[tool] = {
      contractVersion: agentRegistryById.get(tool)?.projectionVersion ?? 1,
      ...(projectionResult?.skillsMethod ? { skillsMethod: projectionResult.skillsMethod } : {}),
      ...(projectionResult?.commandsMethod ? { commandsMethod: projectionResult.commandsMethod } : {}),
      ...(projectionResult?.mcpMethod ? { mcpMethod: projectionResult.mcpMethod } : {})
      ,
      ...(projectionResult?.hooksMethod ? { hooksMethod: projectionResult.hooksMethod } : {})
    };
  }

  const bundleDoc = await fs.readJson(bundle.bundleMetadataPath);
  bundleDoc.projectionContracts = projectionContracts;
  await writeJsonFile(bundle.bundleMetadataPath, bundleDoc);

  if (previewRoot) {
    return null;
  }

  for (const reference of references) {
    const resolved = resolvedReferences.get(`${reference.upstreamId}::${reference.ref}`);
    const upstream = upstreams.byId.get(reference.upstreamId);
    if (!resolved || !upstream) {
      continue;
    }
    setPin(lockState.lock, upstream, reference.ref, resolved.commit);
  }

  removeImportRecords(lockState.lock, (entry) => entry.profile === profile.name);
  const updatedSkills = [];
  for (const entry of bundle.importedSkillEntries) {
    const previous = previousImports.get([profile.name, entry.upstreamId, entry.selectionPath, entry.destRelative].join("::"));
    const upstream = upstreams.byId.get(entry.upstreamId);
    if ((previous?.contentHash ?? null) !== entry.contentHash) {
      updatedSkills.push(entry.destRelative);
    }
    upsertImportRecord(lockState.lock, {
      profile: profile.name,
      upstream: entry.upstreamId,
      provider: entry.provider,
      originalInput: entry.originalInput,
      selectionPath: entry.selectionPath,
      destRelative: entry.destRelative,
      ...(entry.ref ? { ref: entry.ref } : {}),
      tracking: entry.tracking,
      ...(entry.commit ? { resolvedRevision: entry.commit, latestRevision: entry.commit } : {}),
      contentHash: entry.contentHash,
      installedAt: previous?.installedAt ?? buildTimestamp,
      capabilities: entry.capabilities,
      sourceIdentity: upstream?.sourceIdentity,
      source: {
        provider: entry.provider,
        originalInput: entry.originalInput,
        identity: upstream?.sourceIdentity,
        descriptor: upstream ? getNormalizedSourceDescriptor(upstream) : {}
      },
      resolution: {
        tracking: entry.tracking,
        ...(entry.ref ? { ref: entry.ref } : {}),
        ...(entry.commit ? { resolvedRevision: entry.commit, latestRevision: entry.commit } : {})
      },
      digests: {
        contentSha256: entry.contentHash
      },
      projection: {
        adapters: projectionContracts
      },
      eval: {
        status: previous?.eval?.status ?? "pending",
        updatedAt: previous?.eval?.updatedAt ?? null
      }
    });
  }
  await writeAgentFilesManifest(runtimeInternalRoot);

  let backup = null;
  const install = async (make) => {
    backup = await planAgentEditsBackup(RUNTIME_INTERNAL_ROOT, runtimeInternalRoot);
    await make([...(backup?.changes ?? []), { kind: "swapFolder", path: RUNTIME_INTERNAL_ROOT }]);
  };
  const saveLock = async (make) => {
    if (lockConfig.allowLockUpdate) {
      await make([{ kind: "write", path: lockState.path, content: formatImportLock(lockState.lock) }]);
    }
  };
  const announce = async () => {
    warnAboutSavedEdits(backup);
    if (quiet) {
      return;
    }
    logInfo(`Prepared runtime artifacts for profile '${profileName}'.`);
    logInfo(`Lock mode: ${lockMode} | Resolved upstream refs: ${references.length}`);
    if (bundle.importedSkillEntries.length > 0) {
      logInfo(updatedSkills.length > 0 ? `New or changed skills: ${updatedSkills.join(", ")}.` : "No imported skill changed.");
    }
    // What it notes only decides which skills are mentioned next time, so a sync that is done does not fail over it.
    await announceNewSourceSkills({ profileName: profile.name, skillImports, upstreamById: upstreams.byId }).catch((error) =>
      logWarn(`Could not look for new skills in the profile's source folders: ${error.message}`)
    );
    if (suggestNextStep) {
      logInfo("Next step: run sync.");
    }
    if (lockMode === "read" && references.length > 0) {
      logWarn("Artifact generation ran with --lock=read. No upstream pins were written.");
    }
  };

  const result = {
    profile,
    packRoot,
    runtimeInternalRoot: RUNTIME_INTERNAL_ROOT,
    normalizedMcp,
    normalizedCommands,
    normalizedHooks,
    effectiveInstructions: effectiveState.effectiveInstructions ?? null,
    sources,
    skillEntries: bundle.skillEntries,
    importedSkillEntries: bundle.importedSkillEntries,
    projectionContracts,
    references,
    resolvedReferences
  };
  const discard = () => discardStagedDirectory(RUNTIME_INTERNAL_ROOT);
  return { root: runtimeInternalRoot, lock: lockState.lock, install, saveLock, announce, discard, result };
}
