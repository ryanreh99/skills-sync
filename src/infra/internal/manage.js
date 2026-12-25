import { buildProfileInventory } from "./inventory.js";
import { applyEntrySettings, describeEntrySettings, resolveSkillName, saveSkillSetting } from "./skill-settings.js";
import fs from "fs-extra";
import path from "node:path";
import {
  SCHEMAS,
  assertJsonFileMatchesSchema,
  assertObjectMatchesSchema,
  logInfo,
  logWarn,
  normalizeDestPrefix,
  writeJsonFile
} from "./core.js";
import { parseAgentFilterOption } from "./agent-registry.js";
import { buildProfile } from "./build.js";
import { cmdApply } from "./bindings.js";
import {
  listAvailableProfiles,
  loadPackSources,
  normalizeKnownRemoteMcpUrl,
  normalizeMcpTransport,
  normalizeMcpValueMap,
  resolvePack,
  resolveProfile
} from "./config.js";
import { assertRefExists } from "./git-runtime.js";
import { removeImportRecords } from "./import-lock.js";
import {
  loadCommandsManifest,
  loadHooksManifest,
  normalizeCommandsDocument,
  HOOK_FAILURE_MODES,
  normalizeHooksDocument
} from "./profile-entities.js";
import { getProvider } from "./providers/index.js";
import {
  formatUnknownUpstream,
  collectSourcePlanning,
  createUpstreamFromSourceInput,
  loadLockfile,
  loadUpstreamsConfig,
  saveLockfile,
  writeUpstreamsConfig
} from "./upstreams.js";
import { normalizeSelectionPath, normalizeSourceInput, suggestLongerRef } from "./source-normalization.js";
import { UsageError } from "../../shared/errors.js";
import { listPlainSecrets } from "../../shared/mask-mcp-server.js";
import { cloneStructured, normalizeOptionalText, uniqueSorted } from "../../shared/text.js";

function normalizeRequiredText(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function cloneSourcesDocument(sources) {
  return {
    schemaVersion: 2,
    imports: Array.isArray(sources?.imports)
      ? sources.imports.map((entry) => ({
          ...entry,
          tracking: entry?.tracking === "pinned" ? "pinned" : "floating",
          paths: Array.isArray(entry.paths) ? [...entry.paths] : []
        }))
      : []
  };
}

function normalizedImportPaths(importEntry) {
  return uniqueSorted(
    (Array.isArray(importEntry.paths) ? importEntry.paths : []).map((rawPath) =>
      normalizeSelectionPath(rawPath, "imports[].paths[]")
    )
  );
}

function sortImports(imports) {
  imports.sort((left, right) => {
    const leftRef = typeof left.ref === "string" && left.ref.trim().length > 0 ? left.ref.trim() : "";
    const rightRef = typeof right.ref === "string" && right.ref.trim().length > 0 ? right.ref.trim() : "";
    const leftPrefix = typeof left.destPrefix === "string" ? left.destPrefix : "";
    const rightPrefix = typeof right.destPrefix === "string" ? right.destPrefix : "";
    const leftTracking = left?.tracking === "pinned" ? "pinned" : "floating";
    const rightTracking = right?.tracking === "pinned" ? "pinned" : "floating";
    const leftKey = `${left.upstream}::${leftRef}::${leftTracking}::${leftPrefix}::${(left.paths ?? []).join("|")}`;
    const rightKey = `${right.upstream}::${rightRef}::${rightTracking}::${rightPrefix}::${(right.paths ?? []).join("|")}`;
    return leftKey.localeCompare(rightKey);
  });
}

async function writeValidatedSources(sourcesPath, sourcesDoc, upstreamById) {
  const normalized = cloneSourcesDocument(sourcesDoc);
  await assertObjectMatchesSchema(normalized, SCHEMAS.packSources, "pack sources");
  collectSourcePlanning(normalized, upstreamById);
  await writeJsonFile(sourcesPath, normalized);
}

async function findProfilesUsingUpstream(upstreamId) {
  const profiles = await listAvailableProfiles();
  const consumers = [];
  for (const profile of profiles) {
    try {
      const resolved = await resolveProfile(profile.name);
      const packRoot = await resolvePack(resolved.profile);
      const { sources } = await loadPackSources(packRoot);
      const hasReference = Array.isArray(sources.imports)
        ? sources.imports.some((entry) => entry?.upstream === upstreamId)
        : false;
      if (hasReference) {
        consumers.push(profile.name);
      }
    } catch {
      // Invalid profiles are surfaced elsewhere.
    }
  }
  return consumers.sort((left, right) => left.localeCompare(right));
}

function upstreamsMatch(left, right) {
  return (
    left.provider === right.provider &&
    (left.repo ?? null) === (right.repo ?? null) &&
    (left.path ?? null) === (right.path ?? null) &&
    (left.root ?? null) === (right.root ?? null)
  );
}

async function ensureUpstreamRegistration({ id, source, provider = "auto", root = null, defaultRef = null, purpose = "register" }) {
  const requestedId = normalizeOptionalText(id);
  const normalized = await createUpstreamFromSourceInput({
    id: requestedId,
    source,
    provider,
    root,
    defaultRef
  });

  const editable = await loadUpstreamsConfig();
  const existing = editable.config.upstreams.find((item) => upstreamsMatch(item, normalized));
  if (existing) {
    // Without this, re-adding a known source (including a built-in upstream) exited silently.
    const renameNote = requestedId && requestedId !== existing.id ? `; '${requestedId}' was not created` : "";
    logInfo(
      purpose === "register"
        ? `Source is already registered as upstream '${existing.id}'${renameNote}.`
        : `Using existing upstream '${existing.id}' for this source${renameNote}.`
    );
    return existing;
  }
  if (requestedId && editable.byId.has(requestedId)) {
    throw new Error(`Upstream '${requestedId}' already exists.`);
  }

  let upstreamId = normalized.id;
  if (editable.byId.has(upstreamId)) {
    let suffix = 2;
    while (editable.byId.has(`${upstreamId}_${suffix}`)) {
      suffix += 1;
    }
    upstreamId = `${upstreamId}_${suffix}`;
  }

  const nextUpstream = {
    ...normalized,
    id: upstreamId
  };
  editable.config.upstreams.push(nextUpstream);
  await writeUpstreamsConfig(editable.config);
  logInfo(`Added upstream '${upstreamId}'.`);
  return nextUpstream;
}

/**
 * Returns the ref named by --ref or by the source URL, or null when neither names one. It has to exist,
 * so that a wrong one is refused before the profile or the upstreams record it.
 */
async function resolveRequestedRef({ upstreamDoc, source, provider, root, ref }) {
  const requested = source
    ? await normalizeSourceInput(source, { provider, root, defaultRef: normalizeOptionalText(ref) })
    : { ...upstreamDoc, defaultRef: normalizeOptionalText(ref) };
  if (requested.provider !== "git" || !requested.defaultRef) {
    return null;
  }
  await assertRefExists(requested.repo, requested.defaultRef, {
    missingRefHint: suggestLongerRef(source, requested.defaultRef)
  });
  return requested.defaultRef;
}

async function maybeBuildAndApply(profileName, options = {}) {
  if (options.build === true || options.apply === true) {
    await buildProfile(profileName, { lockMode: "write" });
  }
  if (options.apply === true) {
    await cmdApply(profileName);
  }
}

async function discoverPathsIfRequested({ upstreamDoc, ref, all = false, skillPaths = [] }) {
  const normalizedPaths = uniqueSorted(skillPaths.map((rawPath) => normalizeSelectionPath(rawPath, "Skill path")));
  if (normalizedPaths.length > 0) {
    return normalizedPaths;
  }
  if (all !== true) {
    throw new UsageError("At least one --path is required unless --all is used.");
  }

  const provider = getProvider(upstreamDoc.provider);
  const discovery = await provider.discover(upstreamDoc, {
    ref: ref || upstreamDoc.defaultRef || undefined
  });
  return uniqueSorted(discovery.skills.map((item) => item.path));
}

export async function cmdUpstreamAdd({ id, repo, source, defaultRef, type, provider, root }) {
  const requestedType = normalizeOptionalText(type);
  if (requestedType && requestedType !== "git") {
    throw new Error("Only upstream type 'git' is supported for legacy --type usage.");
  }
  const locator = normalizeOptionalText(source) ?? normalizeOptionalText(repo);
  if (!locator) {
    throw new Error("A source locator is required. Use --source or --repo.");
  }
  const upstream = await ensureUpstreamRegistration({
    id,
    source: locator,
    provider: provider || (requestedType === "git" ? "git" : "auto"),
    root,
    defaultRef
  });
  return upstream;
}

export async function cmdUpstreamRemove({ id }) {
  const upstreamId = normalizeRequiredText(id, "Upstream id");
  const editable = await loadUpstreamsConfig();
  const before = editable.config.upstreams.length;
  editable.config.upstreams = editable.config.upstreams.filter((item) => item.id !== upstreamId);
  if (before === editable.config.upstreams.length) {
    throw new Error(`Upstream '${upstreamId}' not found.`);
  }

  await writeUpstreamsConfig(editable.config);
  logInfo(`Removed upstream '${upstreamId}'.`);

  const lockState = await loadLockfile();
  const initialPins = Array.isArray(lockState.lock.pins) ? lockState.lock.pins.length : 0;
  lockState.lock.pins = (lockState.lock.pins ?? []).filter((pin) => pin.upstream !== upstreamId);
  const initialImports = Array.isArray(lockState.lock.imports) ? lockState.lock.imports.length : 0;
  removeImportRecords(lockState.lock, (entry) => entry.upstream === upstreamId);
  const removedPins = initialPins - lockState.lock.pins.length;
  const removedImports = initialImports - lockState.lock.imports.length;
  if (removedPins > 0 || removedImports > 0) {
    await saveLockfile(lockState);
    if (removedPins > 0) {
      logInfo(`Removed ${removedPins} lock pin(s) for upstream '${upstreamId}'.`);
    }
    if (removedImports > 0) {
      logInfo(`Removed ${removedImports} import lock record(s) for upstream '${upstreamId}'.`);
    }
  }

  const consumers = await findProfilesUsingUpstream(upstreamId);
  if (consumers.length > 0) {
    logWarn(
      `Upstream '${upstreamId}' is still referenced by profile(s): ${consumers.join(", ")}. ` +
        "Update profile imports before the next sync."
    );
  }
}

export async function cmdProfileAddSkill({
  profile,
  upstream,
  source,
  provider = "auto",
  root = null,
  upstreamId = null,
  skillPath,
  skillPaths = [],
  all = false,
  ref,
  pin = false,
  destPrefix,
  build = false,
  apply = false
}) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const requestedPaths = [
    ...skillPaths,
    ...(typeof skillPath === "string" && skillPath.trim().length > 0 ? [skillPath] : [])
  ];

  let upstreamDoc = null;
  let requestedRef = null;
  if (source) {
    requestedRef = await resolveRequestedRef({ source, provider, root, ref });
    upstreamDoc = await ensureUpstreamRegistration({
      id: upstreamId,
      source,
      provider,
      root,
      defaultRef: requestedRef,
      purpose: "attach"
    });
  } else {
    const upstreams = await loadUpstreamsConfig();
    upstreamDoc = upstreams.byId.get(normalizeRequiredText(upstream, "Upstream id"));
    if (!upstreamDoc) {
      throw new Error(formatUnknownUpstream(upstream, upstreams.byId));
    }
    requestedRef = await resolveRequestedRef({ upstreamDoc, ref });
  }
  const effectiveTracking = pin === true ? "pinned" : "floating";

  const paths = await discoverPathsIfRequested({
    upstreamDoc,
    ref: requestedRef,
    all,
    skillPaths: requestedPaths
  });

  const { profile: profileDoc } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profileDoc);
  const sourcesPath = path.join(packRoot, "sources.json");
  const { sources } = await loadPackSources(packRoot);
  const upstreams = await loadUpstreamsConfig();
  const nextSources = cloneSourcesDocument(sources);
  const effectiveRef = upstreamDoc.provider === "git" ? requestedRef || upstreamDoc.defaultRef || "main" : null;
  const effectiveDestPrefix = normalizeDestPrefix(destPrefix, upstreamDoc.id, "Skill import");

  let addedCount = 0;
  for (const selectionPath of paths) {
    let matchedEntry = null;
    for (const importEntry of nextSources.imports) {
      const entryRef = normalizeOptionalText(importEntry.ref) || upstreamDoc.defaultRef || null;
      const entryDestPrefix = normalizeDestPrefix(importEntry.destPrefix, upstreamDoc.id, "imports[]");
      const entryTracking = importEntry?.tracking === "pinned" ? "pinned" : "floating";
      if (
        importEntry.upstream === upstreamDoc.id &&
        entryRef === effectiveRef &&
        entryDestPrefix === effectiveDestPrefix &&
        entryTracking === effectiveTracking
      ) {
        matchedEntry = importEntry;
        break;
      }
    }

    if (!matchedEntry) {
      matchedEntry = {
        upstream: upstreamDoc.id,
        ...(effectiveRef ? { ref: effectiveRef } : {}),
        tracking: effectiveTracking,
        paths: [],
        destPrefix: effectiveDestPrefix
      };
      nextSources.imports.push(matchedEntry);
    }

    const normalizedPaths = normalizedImportPaths(matchedEntry);
    if (normalizedPaths.includes(selectionPath)) {
      continue;
    }
    matchedEntry.paths = uniqueSorted([...normalizedPaths, selectionPath]);
    if (effectiveRef) {
      matchedEntry.ref = effectiveRef;
    }
    matchedEntry.tracking = effectiveTracking;
    matchedEntry.destPrefix = effectiveDestPrefix;
    addedCount += 1;
  }

  for (const importEntry of nextSources.imports) {
    importEntry.paths = normalizedImportPaths(importEntry);
  }
  sortImports(nextSources.imports);
  await writeValidatedSources(sourcesPath, nextSources, upstreams.byId);

  logInfo(
    `Added ${addedCount} skill import entr${addedCount === 1 ? "y" : "ies"} to profile '${profileName}' from '${upstreamDoc.id}'.`
  );
  await maybeBuildAndApply(profileName, { build, apply });
}

export async function cmdProfileRemoveSkill({
  profile,
  upstream,
  skillPath,
  skillPaths = [],
  ref,
  destPrefix,
  pruneUpstream = false,
  build = false,
  apply = false
}) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const upstreamId = normalizeRequiredText(upstream, "Upstream id");
  const paths = uniqueSorted([
    ...skillPaths,
    ...(typeof skillPath === "string" && skillPath.trim().length > 0 ? [skillPath] : [])
  ].map((rawPath) => normalizeSelectionPath(rawPath, "Skill path")));

  if (paths.length === 0) {
    throw new UsageError("At least one --path is required.");
  }

  const { profile: profileDoc } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profileDoc);
  const sourcesPath = path.join(packRoot, "sources.json");
  const upstreams = await loadUpstreamsConfig();
  const upstreamDoc = upstreams.byId.get(upstreamId);
  if (!upstreamDoc) {
    throw new Error(formatUnknownUpstream(upstreamId, upstreams.byId));
  }

  const desiredRef = normalizeOptionalText(ref);
  const desiredDestPrefix = destPrefix ? normalizeDestPrefix(destPrefix, upstreamId, "destPrefix") : null;
  const { sources } = await loadPackSources(packRoot);
  const nextSources = cloneSourcesDocument(sources);

  let removedCount = 0;
  const filteredImports = [];
  for (const importEntry of nextSources.imports) {
    if (importEntry.upstream !== upstreamId) {
      filteredImports.push(importEntry);
      continue;
    }

    const entryRef = normalizeOptionalText(importEntry.ref) || upstreamDoc.defaultRef || null;
    if (desiredRef && entryRef !== desiredRef) {
      filteredImports.push(importEntry);
      continue;
    }

    const entryDestPrefix = normalizeDestPrefix(importEntry.destPrefix, upstreamId, "imports[]");
    if (desiredDestPrefix && entryDestPrefix !== desiredDestPrefix) {
      filteredImports.push(importEntry);
      continue;
    }

    const remainingPaths = [];
    for (const existingPath of normalizedImportPaths(importEntry)) {
      if (paths.includes(existingPath)) {
        removedCount += 1;
      } else {
        remainingPaths.push(existingPath);
      }
    }

    if (remainingPaths.length === 0) {
      continue;
    }

    filteredImports.push({
      ...importEntry,
      ...(entryRef ? { ref: entryRef } : {}),
      destPrefix: entryDestPrefix,
      paths: remainingPaths
    });
  }

  if (removedCount === 0) {
    throw new Error(`No matching imported skill path(s) found for profile '${profileName}' and upstream '${upstreamId}'.`);
  }

  nextSources.imports = filteredImports;
  sortImports(nextSources.imports);
  await writeValidatedSources(sourcesPath, nextSources, upstreams.byId);
  logInfo(`Removed ${removedCount} skill import entr${removedCount === 1 ? "y" : "ies"} from profile '${profileName}'.`);

  if (pruneUpstream === true) {
    const consumers = await findProfilesUsingUpstream(upstreamId);
    if (consumers.length === 0) {
      await cmdUpstreamRemove({ id: upstreamId });
    }
  }

  await maybeBuildAndApply(profileName, { build, apply });
}

function normalizeMcpArgs(rawArgs) {
  if (!rawArgs) {
    return [];
  }
  if (!Array.isArray(rawArgs)) {
    return [String(rawArgs)];
  }
  return rawArgs.map((value) => String(value));
}

function normalizeMcpEnvEntries(rawEntries) {
  if (!rawEntries) {
    return {};
  }
  const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
  const parsed = {};
  for (const rawEntry of entries) {
    const text = String(rawEntry ?? "");
    const equalsAt = text.indexOf("=");
    if (equalsAt <= 0) {
      throw new Error("MCP env values must be in KEY=VALUE format.");
    }
    const key = text.slice(0, equalsAt).trim();
    if (key.length === 0) {
      throw new Error("MCP env variable name cannot be empty.");
    }
    parsed[key] = text.slice(equalsAt + 1);
  }
  return normalizeMcpValueMap(parsed);
}

// Shells replace ${NAME} before this program starts, except inside single quotes.
const QUOTE_HINT = "Put a reference such as ${NAME} in single quotes, so that your shell does not replace it.";

function parseMcpHeaders(rawHeaders) {
  const headers = {};
  for (const text of rawHeaders ?? []) {
    const match = String(text).match(/^\s*([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*:\s*(.*?)\s*$/);
    if (!match) {
      throw new UsageError("A header must be in the form 'Name: value', such as --header 'Authorization: Bearer ${GH_TOKEN}'.");
    }
    const [, name, value] = match;
    if (value.length === 0 || /^(?:Bearer|Basic|Token)$/i.test(value)) {
      throw new UsageError(`Header '${name}' has no value. ${QUOTE_HINT}`);
    }
    headers[name] = value;
  }
  return normalizeMcpValueMap(headers);
}

function reportMcpValues(server) {
  const empty = Object.keys(server.env ?? {}).filter((name) => server.env[name].length === 0);
  if (empty.length > 0) {
    logWarn(`${empty.join(", ")} was stored empty. ${QUOTE_HINT}`);
  }
  const secrets = listPlainSecrets(server);
  if (secrets.length > 0) {
    logInfo(
      `Stored as plain text in the profile: ${secrets.join(", ")}. ` +
        "To keep a secret out of it, put it in an environment variable and write ${NAME} instead."
    );
  }
}

function normalizeCommandArgs(rawArgs) {
  const values = Array.isArray(rawArgs) ? rawArgs : rawArgs ? [rawArgs] : [];
  return values
    .map((value) => normalizeOptionalText(value))
    .filter(Boolean)
    .map((name) => ({ name }));
}

function normalizeTags(rawTags) {
  const values = Array.isArray(rawTags) ? rawTags : rawTags ? [rawTags] : [];
  return uniqueSorted(
    values
      .flatMap((value) => String(value ?? "").split(/[\s,]+/g))
      .map((value) => normalizeOptionalText(value))
      .filter(Boolean)
  );
}

function normalizeConditionValues(rawConditions) {
  const values = Array.isArray(rawConditions) ? rawConditions : rawConditions ? [rawConditions] : [];
  return uniqueSorted(values.map((value) => normalizeOptionalText(value)).filter(Boolean));
}

async function loadCommandsForProfile(profileName) {
  const { profile } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profile);
  const { path: commandsPath, document } = await loadCommandsManifest(packRoot);
  return {
    commandsPath: commandsPath ?? path.join(packRoot, "commands", "commands.json"),
    document: normalizeCommandsDocument(document)
  };
}

async function loadHooksForProfile(profileName) {
  const { profile } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profile);
  const { path: hooksPath, document } = await loadHooksManifest(packRoot);
  return {
    hooksPath: hooksPath ?? path.join(packRoot, "hooks", "hooks.json"),
    document: normalizeHooksDocument(document)
  };
}

export async function cmdProfileAddCommand({
  profile,
  id,
  name,
  description = null,
  body,
  args = [],
  tags = [],
  disabled = false
}) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const commandId = normalizeRequiredText(id ?? name, "Command id");
  const commandName = normalizeOptionalText(name) ?? commandId;
  const commandBody = normalizeRequiredText(body, "Command body");
  const commandDescription = normalizeOptionalText(description);
  const commandArgs = normalizeCommandArgs(args);
  const commandTags = normalizeTags(tags);

  const { commandsPath, document } = await loadCommandsForProfile(profileName);
  const existing = Array.isArray(document.commands) ? [...document.commands] : [];
  const nextCommand = {
    id: commandId,
    name: commandName,
    ...(commandDescription ? { description: commandDescription } : {}),
      body: commandBody,
      ...(commandArgs.length > 0 ? { args: commandArgs } : {}),
      ...(commandTags.length > 0 ? { tags: commandTags } : {}),
      ...(disabled === true ? { enabled: false } : {})
    };

  const existingIndex = existing.findIndex((entry) => entry.id === commandId);
  const existed = existingIndex >= 0;
  if (existingIndex >= 0) {
    existing[existingIndex] = nextCommand;
  } else {
    existing.push(nextCommand);
  }

  const normalized = normalizeCommandsDocument({
    schemaVersion: 1,
    commands: existing
  });
  await assertObjectMatchesSchema(normalized, SCHEMAS.commands, commandsPath);
  await writeJsonFile(commandsPath, normalized);
  logInfo(`${existed ? "Updated" : "Added"} command '${commandName}' for profile '${profileName}'.`);
}

export async function cmdProfileRemoveCommand({ profile, id }) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const commandId = normalizeRequiredText(id, "Command id");
  const { commandsPath, document } = await loadCommandsForProfile(profileName);
  const existing = Array.isArray(document.commands) ? [...document.commands] : [];
  const nextCommands = existing.filter((entry) => entry.id !== commandId && entry.name !== commandId);
  if (nextCommands.length === existing.length) {
    throw new Error(`Command '${commandId}' not found in profile '${profileName}'.`);
  }

  const normalized = normalizeCommandsDocument({
    schemaVersion: 1,
    commands: nextCommands
  });
  await assertObjectMatchesSchema(normalized, SCHEMAS.commands, commandsPath);
  await writeJsonFile(commandsPath, normalized);
  logInfo(`Removed command '${commandId}' from profile '${profileName}'.`);
}

export async function cmdProfileAddHook({
  profile,
  id,
  name,
  event,
  actionType,
  actionPayload,
  conditions = [],
  timeoutMs = null,
  retry = null,
  onFailure = null,
  async: isAsync = false,
  disabled = false,
  agents = []
}) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const hookId = normalizeRequiredText(id ?? name, "Hook id");
  const hookName = normalizeOptionalText(name) ?? hookId;
  const hookEvent = normalizeRequiredText(event, "Hook event");
  const hookActionType = normalizeRequiredText(actionType, "Hook action type").toLowerCase();
  if (!["shell", "prompt", "http", "other"].includes(hookActionType)) {
    throw new Error("Hook action type must be one of: shell, prompt, http, other.");
  }
  if (actionPayload === null || actionPayload === undefined || actionPayload === "") {
    throw new Error("Hook action payload is required.");
  }

  if (onFailure !== null && !HOOK_FAILURE_MODES.includes(onFailure)) {
    throw new Error(`Hook failure mode must be one of: ${HOOK_FAILURE_MODES.join(", ")}.`);
  }

  const hookConditions = normalizeConditionValues(conditions);
  const hookTargets = Array.isArray(agents) && agents.length > 0 ? await parseAgentFilterOption(agents) : [];
  const normalizedRetry = Number.isInteger(retry) && retry >= 0 ? { count: retry } : null;

  const { hooksPath, document } = await loadHooksForProfile(profileName);
  const existing = Array.isArray(document.hooks) ? [...document.hooks] : [];
  const nextHook = {
    id: hookId,
    name: hookName,
    event: hookEvent,
    action: {
      type: hookActionType,
      payload: cloneStructured(actionPayload)
    },
    ...(disabled === true ? { enabled: false } : {}),
      ...(hookConditions.length > 0 ? { conditions: hookConditions } : {}),
      ...(Number.isInteger(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
      ...(normalizedRetry ? { retry: normalizedRetry } : {}),
      ...(isAsync === true ? { async: true } : {}),
      ...(onFailure !== null ? { onFailure } : {}),
      ...(hookTargets.length > 0 ? { targets: hookTargets } : {})
    };

  const existingIndex = existing.findIndex((entry) => entry.id === hookId);
  const existed = existingIndex >= 0;
  if (existingIndex >= 0) {
    existing[existingIndex] = nextHook;
  } else {
    existing.push(nextHook);
  }

  const normalized = normalizeHooksDocument({
    schemaVersion: 1,
    hooks: existing
  });
  await assertObjectMatchesSchema(normalized, SCHEMAS.hooks, hooksPath);
  await writeJsonFile(hooksPath, normalized);
  logInfo(`${existed ? "Updated" : "Added"} hook '${hookName}' for profile '${profileName}'.`);
}

export async function cmdProfileRemoveHook({ profile, id }) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const hookId = normalizeRequiredText(id, "Hook id");
  const { hooksPath, document } = await loadHooksForProfile(profileName);
  const existing = Array.isArray(document.hooks) ? [...document.hooks] : [];
  const nextHooks = existing.filter((entry) => entry.id !== hookId && entry.name !== hookId);
  if (nextHooks.length === existing.length) {
    throw new Error(`Hook '${hookId}' not found in profile '${profileName}'.`);
  }

  const normalized = normalizeHooksDocument({
    schemaVersion: 1,
    hooks: nextHooks
  });
  await assertObjectMatchesSchema(normalized, SCHEMAS.hooks, hooksPath);
  await writeJsonFile(hooksPath, normalized);
  logInfo(`Removed hook '${hookId}' from profile '${profileName}'.`);
}

function normalizeMcpServersDocument(document) {
  const serverNames = Object.keys(document.servers ?? {}).sort((left, right) => left.localeCompare(right));
  const servers = {};
  for (const name of serverNames) {
    const server = document.servers[name] ?? {};
    const usage = {
      ...(server.enabled === false ? { enabled: false } : {}),
      ...(Array.isArray(server.targets) && server.targets.length > 0 ? { targets: [...server.targets].sort() } : {})
    };
    if (typeof server.url === "string" && server.url.trim().length > 0) {
      const transport = normalizeMcpTransport(server.transport);
      servers[name] = {
        url: normalizeKnownRemoteMcpUrl(server.url.trim(), transport)
      };
      if (transport === "http" || transport === "sse") {
        servers[name].transport = transport;
      }
      const headers = normalizeMcpValueMap(server.headers);
      if (Object.keys(headers).length > 0) {
        servers[name].headers = headers;
      }
      Object.assign(servers[name], usage);
      continue;
    }
    const normalizedServer = {
      command: server.command,
      args: Array.isArray(server.args) ? server.args : []
    };
    const transport = normalizeMcpTransport(server.transport);
    if (transport === "stdio") {
      normalizedServer.transport = "stdio";
    }
    const env = normalizeMcpValueMap(server.env);
    if (Object.keys(env).length > 0) {
      normalizedServer.env = env;
    }
    servers[name] = { ...normalizedServer, ...usage };
  }
  return { servers };
}

async function loadMcpServersForProfile(profileName) {
  const { profile } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profile);
  const mcpPath = path.join(packRoot, "mcp", "servers.json");
  let document = { servers: {} };
  if (await fs.pathExists(mcpPath)) {
    document = await assertJsonFileMatchesSchema(mcpPath, SCHEMAS.mcpServers);
  }
  return {
    mcpPath,
    document: normalizeMcpServersDocument(document)
  };
}

export async function cmdProfileAddMcp({ profile, name, command, url, args, env, headers, transport = null }) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const serverName = normalizeRequiredText(name, "MCP server name");
  const serverCommand = normalizeOptionalText(command);
  const serverUrl = normalizeOptionalText(url);
  const serverTransport = normalizeMcpTransport(transport);

  if ((serverCommand ? 1 : 0) + (serverUrl ? 1 : 0) !== 1) {
    throw new UsageError("Provide exactly one of --command or --url for profile add-mcp.");
  }
  if (transport && !serverTransport) {
    throw new UsageError("Invalid MCP transport. Use stdio, http, or sse.");
  }

  const serverArgs = normalizeMcpArgs(args);
  const serverEnv = normalizeMcpEnvEntries(env);
  const serverHeaders = parseMcpHeaders(headers);

  if (serverUrl && serverArgs.length > 0) {
    throw new UsageError("--args cannot be used with --url.");
  }
  if (serverUrl && Object.keys(serverEnv).length > 0) {
    throw new UsageError("--env cannot be used with --url. Use --header 'Name: value' for a server with an address.");
  }
  if (serverCommand && Object.keys(serverHeaders).length > 0) {
    throw new UsageError("--header cannot be used with --command. Use --env KEY=VALUE for a server that is started.");
  }
  if (serverUrl && serverTransport === "stdio") {
    throw new UsageError("--transport stdio cannot be used with --url.");
  }
  if (serverCommand && serverTransport && serverTransport !== "stdio") {
    throw new UsageError("--transport http/sse can only be used with --url.");
  }

  const { mcpPath, document } = await loadMcpServersForProfile(profileName);
  const existed = Object.prototype.hasOwnProperty.call(document.servers, serverName);
  const { enabled, targets } = document.servers[serverName] ?? {};
  document.servers[serverName] = serverUrl
    ? {
        url: normalizeKnownRemoteMcpUrl(serverUrl, serverTransport),
        ...(serverTransport === "http" || serverTransport === "sse" ? { transport: serverTransport } : {}),
        ...(Object.keys(serverHeaders).length > 0 ? { headers: serverHeaders } : {})
      }
    : {
        command: serverCommand,
        args: serverArgs,
        ...(serverTransport === "stdio" ? { transport: "stdio" } : {}),
        ...(Object.keys(serverEnv).length > 0 ? { env: serverEnv } : {})
      };
  Object.assign(document.servers[serverName], enabled === false ? { enabled } : {}, targets ? { targets } : {});

  const normalized = normalizeMcpServersDocument(document);
  await assertObjectMatchesSchema(normalized, SCHEMAS.mcpServers, mcpPath);
  await writeJsonFile(mcpPath, normalized);
  logInfo(`${existed ? "Updated" : "Added"} MCP server '${serverName}' for profile '${profileName}'.`);
  reportMcpValues(normalized.servers[serverName]);
}

export async function cmdProfileSetMcp({ profile, name, changes }) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const serverName = normalizeRequiredText(name, "MCP server name");
  const { mcpPath, document } = await loadMcpServersForProfile(profileName);
  if (!Object.prototype.hasOwnProperty.call(document.servers, serverName)) {
    throw new Error(`MCP server '${serverName}' not found in profile '${profileName}'.`);
  }
  document.servers[serverName] = applyEntrySettings(document.servers[serverName], changes);
  const normalized = normalizeMcpServersDocument(document);
  await assertObjectMatchesSchema(normalized, SCHEMAS.mcpServers, mcpPath);
  await writeJsonFile(mcpPath, normalized);
  logInfo(`MCP server '${serverName}' in profile '${profileName}': ${describeEntrySettings(normalized.servers[serverName])}.`);
}

export async function cmdProfileSetSkill({ profile, name, changes }) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const { profile: profileDoc } = await resolveProfile(profileName);
  const inventory = await buildProfileInventory(profileName);
  await saveSkillSetting({
    packRoot: await resolvePack(profileDoc),
    profileName,
    skillName: resolveSkillName(normalizeRequiredText(name, "Skill name"), inventory.skills.items.map((item) => item.name)),
    changes
  });
}

export async function cmdProfileRemoveMcp({ profile, name }) {
  const profileName = normalizeRequiredText(profile, "Profile name");
  const serverName = normalizeRequiredText(name, "MCP server name");
  const { mcpPath, document } = await loadMcpServersForProfile(profileName);

  if (!Object.prototype.hasOwnProperty.call(document.servers, serverName)) {
    throw new Error(`MCP server '${serverName}' not found in profile '${profileName}'.`);
  }
  delete document.servers[serverName];

  const normalized = normalizeMcpServersDocument(document);
  await assertObjectMatchesSchema(normalized, SCHEMAS.mcpServers, mcpPath);
  await writeJsonFile(mcpPath, normalized);
  logInfo(`Removed MCP server '${serverName}' from profile '${profileName}'.`);
}
