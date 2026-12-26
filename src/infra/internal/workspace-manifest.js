// The whole workspace as one manifest: exported in a stable form, compared with the live workspace, and
// imported. An import is checked completely before it changes anything.
import fs from "fs-extra";
import path from "node:path";
import {
  CONFIG_PATH,
  LOCKFILE_PATH,
  SCHEMAS,
  UPSTREAMS_CONFIG_PATHS,
  WORKSPACE_MANIFEST_PATH,
  assertObjectMatchesSchema,
  collisionKey,
  logInfo,
  logWarn,
  readJsonFile,
  writeJsonFile
} from "./core.js";
import {
  getPackName,
  getPackRoot,
  getProfilePath,
  listAvailableProfiles,
  readDefaultProfile,
  resolvePack,
  resolveProfile
} from "./config.js";
import { getLockKey, getUpstreamRepoPath, loadUpstreamsConfig, parseUpstreamsDocument } from "./upstreams.js";
import { loadImportLock } from "./import-lock.js";
import { planPackFiles, readPack, writePacks } from "./pack-files.js";
import { warnAboutPlainSecrets } from "./exposed-values.js";
import {
  accent,
  muted,
  renderKeyValueRows,
  renderSection,
  success,
  warning
} from "./terminal-ui.js";
import { assertProfileName } from "../../shared/foreign-input.js";
import { normalizeOptionalText } from "../../shared/text.js";

function resolveWorkspaceManifestInputPath(input) {
  return path.resolve(normalizeOptionalText(input) || WORKSPACE_MANIFEST_PATH);
}

async function collectWorkspaceProfiles() {
  const entries = [];
  for (const { name } of await listAvailableProfiles()) {
    const { profile } = await resolveProfile(name);
    entries.push({ profile, pack: await readPack(await resolvePack(profile)) });
  }
  return entries.sort((left, right) => left.profile.name.localeCompare(right.profile.name));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Recursively sorts object keys so a manifest serializes to the same bytes
// whatever order its source files were written in. Array order is kept:
// hooks, commands and import paths are ordered by meaning.
function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) {
      sorted[key] = canonicalize(value[key]);
    }
  }
  return sorted;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

// The lock subset that reproduces resolution on another machine: one pin per
// upstream ref. Import records, timestamps and materializedAgents are runtime
// state that sync rebuilds, so they are never exported or compared.
function toPortableLock(lock) {
  const pins = (Array.isArray(lock?.pins) ? lock.pins : [])
    .map((pin) => {
      const upstream = normalizeOptionalText(pin?.upstream);
      const ref = normalizeOptionalText(pin?.ref);
      const resolvedRevision = normalizeOptionalText(pin?.resolvedRevision) || normalizeOptionalText(pin?.commit);
      if (!upstream || !ref || !resolvedRevision) {
        return null;
      }
      const sourceIdentity = normalizeOptionalText(pin?.sourceIdentity);
      return {
        upstream,
        ref,
        resolvedRevision,
        ...(sourceIdentity ? { sourceIdentity } : {}),
        sourceDescriptor: isPlainObject(pin?.sourceDescriptor) ? pin.sourceDescriptor : {}
      };
    })
    .filter(Boolean)
    .sort((left, right) => compareText(`${left.upstream}::${left.ref}`, `${right.upstream}::${right.ref}`));
  return canonicalize({ schemaVersion: 3, pins });
}

function sortByKey(items, keyFn) {
  return [...(Array.isArray(items) ? items : [])].sort((left, right) => compareText(keyFn(left) ?? "", keyFn(right) ?? ""));
}

// Config is everything a restore needs: default profile, upstreams and each
// profile with its pack. Identity-keyed lists are sorted so output is stable.
function toPortableConfig(workspace) {
  return canonicalize({
    ...(workspace?.defaultProfile ? { defaultProfile: workspace.defaultProfile } : {}),
    upstreams: sortByKey(workspace?.upstreams, (item) => item?.id),
    profiles: sortByKey(workspace?.profiles, (item) => item?.profile?.name).map((entry) => ({
      ...entry,
      pack: isPlainObject(entry?.pack)
        ? { ...entry.pack, skillFiles: sortByKey(entry.pack.skillFiles, (file) => file?.path) }
        : entry?.pack
    }))
  });
}

async function buildWorkspaceManifest({ includeLock = false } = {}) {
  const upstreams = await loadUpstreamsConfig();
  const config = toPortableConfig({
    defaultProfile: await readDefaultProfile(),
    upstreams: upstreams.config.upstreams,
    profiles: await collectWorkspaceProfiles()
  });
  const workspace = includeLock ? { ...config, lock: toPortableLock((await loadImportLock()).lock) } : config;
  return canonicalize({ schemaVersion: 2, workspace });
}

function resolveUpstreamProvider(upstream) {
  return normalizeOptionalText(upstream?.provider) || normalizeOptionalText(upstream?.type);
}

// A pinned import restores its exact revision only from a lock pin. Without
// one, the next sync resolves the ref's current head and pins that instead.
function findPinnedImportsWithoutPins(manifest, lock) {
  const upstreamById = new Map((manifest.workspace.upstreams ?? []).map((item) => [item?.id, item]));
  const pinKeys = new Set(toPortableLock(lock).pins.map((pin) => `${pin.upstream}::${pin.ref}`));
  const missing = [];
  for (const entry of manifest.workspace.profiles ?? []) {
    for (const importEntry of entry.pack?.sources?.imports ?? []) {
      if (importEntry?.tracking !== "pinned") {
        continue;
      }
      const upstream = upstreamById.get(importEntry.upstream);
      if (resolveUpstreamProvider(upstream) !== "git") {
        continue;
      }
      const ref = normalizeOptionalText(importEntry.ref) || normalizeOptionalText(upstream?.defaultRef) || "main";
      if (!pinKeys.has(`${importEntry.upstream}::${ref}`)) {
        missing.push({ profile: entry.profile?.name ?? "(unnamed)", upstream: importEntry.upstream, ref });
      }
    }
  }
  return missing;
}

async function validateManifest(manifest, label) {
  await assertObjectMatchesSchema(manifest, SCHEMAS.workspaceManifest, label);
}

async function loadWorkspaceManifestInput(input) {
  const normalizedInput = normalizeOptionalText(input);
  const inputPath = resolveWorkspaceManifestInputPath(normalizedInput);

  if (!(await fs.pathExists(inputPath))) {
    if (normalizedInput) {
      throw new Error(`Workspace manifest not found at '${inputPath}'.`);
    }
    throw new Error(
      `Workspace manifest not found at '${inputPath}'. Run 'workspace export' first or pass --input <path>.`
    );
  }

  const manifest = await readJsonFile(inputPath);
  await validateManifest(manifest, `Workspace manifest '${inputPath}'`);
  return { inputPath, manifest };
}

function diffNameSets(left, right) {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return {
    onlyLeft: [...leftSet].filter((item) => !rightSet.has(item)).sort((a, b) => a.localeCompare(b)),
    onlyRight: [...rightSet].filter((item) => !leftSet.has(item)).sort((a, b) => a.localeCompare(b))
  };
}

/** Checks everything a manifest holds and returns each profile with the files to write for it. */
async function planWorkspaceImport({ upstreams, lock, defaultProfile, profiles }) {
  const { config } = await parseUpstreamsDocument({ upstreams }, "workspace manifest, upstreams");
  config.upstreams.filter((upstream) => upstream.provider === "git").forEach((upstream) => getUpstreamRepoPath(upstream.id));
  if (lock) {
    await assertObjectMatchesSchema(lock, SCHEMAS.upstreamsLock, "workspace manifest, lock");
  }
  if (defaultProfile) {
    assertProfileName(defaultProfile, Error);
  }

  const planned = new Map();
  for (const { profile, pack } of profiles) {
    const name = assertProfileName(profile.name, Error);
    const label = `Profile '${name}'`;
    await assertObjectMatchesSchema(profile, SCHEMAS.profile, label);
    if (profile.extends) {
      assertProfileName(profile.extends, Error);
    }
    if (planned.has(collisionKey(name))) {
      throw new Error(`The manifest has two profiles for the file '${name}.json'. Rename one of them.`);
    }
    planned.set(collisionKey(name), {
      name,
      document: profile,
      packRoot: getPackRoot(getPackName(profile)),
      files: await planPackFiles(pack, { profileName: name, label })
    });
  }
  return [...planned.values()];
}

/** What an import without --replace would have to overwrite. */
async function findImportConflicts(profiles, manifestUpstreams, localUpstreams) {
  const conflicts = [];
  for (const { name, packRoot } of profiles) {
    if (await fs.pathExists(getProfilePath(name))) {
      conflicts.push(`profile '${name}'`);
    } else if (await fs.pathExists(packRoot)) {
      conflicts.push(`folder '${packRoot}'`);
    }
  }
  const { byId: incoming } = await parseUpstreamsDocument({ upstreams: manifestUpstreams }, "workspace manifest, upstreams");
  for (const upstream of localUpstreams) {
    const other = incoming.get(upstream.id);
    if (other && other.sourceIdentity !== upstream.sourceIdentity) {
      conflicts.push(`upstream '${upstream.id}'`);
    }
  }
  return conflicts;
}

function addMissing(existing, incoming, keyOf) {
  const known = new Set(existing.map(keyOf));
  return [...existing, ...incoming.filter((item) => !known.has(keyOf(item)))];
}

export async function buildCheckedManifest({ includeLock }) {
  const manifest = await buildWorkspaceManifest({ includeLock });
  await validateManifest(manifest, "The exported workspace");
  return manifest;
}

/** Each profile's name with its MCP servers document. */
export function listManifestServers(manifest) {
  return Object.fromEntries(manifest.workspace.profiles.map(({ profile, pack }) => [profile.name, pack.mcpServers]));
}

export async function cmdWorkspaceExport({ output, includeLock = false } = {}) {
  const manifest = await buildCheckedManifest({ includeLock });
  const outputPath = normalizeOptionalText(output) ? path.resolve(output) : WORKSPACE_MANIFEST_PATH;
  await writeJsonFile(outputPath, manifest);
  logInfo(
    `Exported workspace manifest to '${outputPath}' (${includeLock ? "config and lock pins" : "config only; pass --include-lock to pin revisions"}).`
  );
  warnAboutPlainSecrets(listManifestServers(manifest), `'${outputPath}'`);
}

/** With `replace`, the manifest wins over what is here. Without it, an import only adds. */
export async function cmdWorkspaceImport({ input, replace = false } = {}) {
  const { inputPath, manifest } = await loadWorkspaceManifestInput(input);
  const { upstreams, lock, defaultProfile } = manifest.workspace;
  const profiles = await planWorkspaceImport(manifest.workspace);
  const keepLocal = !replace && (await fs.pathExists(UPSTREAMS_CONFIG_PATHS.local));
  const localUpstreams = keepLocal ? (await loadUpstreamsConfig()).config.upstreams : [];
  const conflicts = replace ? [] : await findImportConflicts(profiles, upstreams, localUpstreams);
  if (conflicts.length > 0) {
    throw new Error(`Nothing was imported, because this workspace already has ${conflicts.join(", ")}. To overwrite, add --replace.`);
  }
  const localLock = replace && lock ? null : await loadImportLock();
  const config = (await fs.pathExists(CONFIG_PATH)) ? await readJsonFile(CONFIG_PATH) : {};

  // Profiles that share a pack bring the same files, and a folder is replaced once.
  await writePacks([...new Map(profiles.map((profile) => [collisionKey(profile.packRoot), profile])).values()]);
  await writeJsonFile(UPSTREAMS_CONFIG_PATHS.local, {
    schemaVersion: 3,
    upstreams: addMissing(localUpstreams, upstreams, (upstream) => upstream.id)
  });
  // A manifest without a lock makes no claim about resolved revisions, so the
  // local lock is left as it is and the next sync fills in what is missing.
  if (lock) {
    const pins = addMissing(localLock?.lock.pins ?? [], lock.pins ?? [], (pin) => getLockKey(pin.upstream, pin.ref));
    await writeJsonFile(LOCKFILE_PATH, localLock?.exists ? { ...localLock.lock, pins } : { ...lock, pins });
  }
  for (const { name, document } of profiles) {
    await writeJsonFile(getProfilePath(name), document);
  }
  if (defaultProfile && (replace || !config.defaultProfile)) {
    await writeJsonFile(CONFIG_PATH, { ...config, defaultProfile });
  }
  logInfo(`Imported workspace manifest from '${inputPath}'.`);

  for (const item of findPinnedImportsWithoutPins(manifest, (await loadImportLock()).lock)) {
    logWarn(
      `Pinned import ${item.upstream}@${item.ref} in profile '${item.profile}' has no lock record, so its exact revision ` +
        `cannot be restored. The next sync pins it to the current head of '${item.ref}'. ` +
        "Export with --include-lock to carry pinned revisions."
    );
  }
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function cmdWorkspaceDiff({ input, format = "text", exitCodeOnConfigChange = true } = {}) {
  const { inputPath, manifest } = await loadWorkspaceManifestInput(input);
  const manifestConfig = toPortableConfig(manifest.workspace);
  const lockCompared = isPlainObject(manifest.workspace.lock);
  const live = await buildWorkspaceManifest({ includeLock: lockCompared });
  const liveConfig = live.workspace;

  const profileDiff = diffNameSets(
    manifestConfig.profiles.map((item) => item.profile?.name).filter(Boolean),
    liveConfig.profiles.map((item) => item.profile?.name).filter(Boolean)
  );
  const upstreamDiff = diffNameSets(
    manifestConfig.upstreams.map((item) => item.id).filter(Boolean),
    liveConfig.upstreams.map((item) => item.id).filter(Boolean)
  );
  const defaultProfileChanged = (manifestConfig.defaultProfile ?? null) !== (liveConfig.defaultProfile ?? null);
  const upstreamContentChanged = !sameJson(manifestConfig.upstreams, liveConfig.upstreams);
  const profileContentChanged = !sameJson(manifestConfig.profiles, liveConfig.profiles);
  const configChanged = defaultProfileChanged || upstreamContentChanged || profileContentChanged;
  const lockChanged = lockCompared && !sameJson(toPortableLock(manifest.workspace.lock), live.workspace.lock);
  const payload = {
    manifestDefaultProfile: manifestConfig.defaultProfile ?? null,
    liveDefaultProfile: liveConfig.defaultProfile ?? null,
    configChanged,
    defaultProfileChanged,
    upstreamContentChanged,
    profileContentChanged,
    lockCompared,
    lockChanged,
    profiles: profileDiff,
    upstreams: upstreamDiff
  };

  // Like diff(1): exit 1 when config differs. Lock pins are resolution state,
  // not config, so a lock-only difference exits 0.
  if (exitCodeOnConfigChange && configChanged) {
    process.exitCode = 1;
  }

  if (format === "json") {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const yesNo = (value) => (value ? warning("yes", process.stdout) : success("no", process.stdout));
  const lockValue = !lockCompared
    ? muted("not compared (manifest has no lock)", process.stdout)
    : lockChanged
      ? warning("yes (pinned revisions only, not config)", process.stdout)
      : success("no", process.stdout);
  process.stdout.write(
    `${[
      renderSection("Workspace Diff", { stream: process.stdout }),
      renderKeyValueRows(
        [
          { key: "Input", value: inputPath },
          { key: "Config Changed", value: yesNo(configChanged) },
          { key: "Lock Changed", value: lockValue },
          {
            key: "Default Profile",
            value: `${accent(payload.manifestDefaultProfile ?? "(none)", process.stdout)} / ${accent(payload.liveDefaultProfile ?? "(none)", process.stdout)}`
          },
          { key: "Profiles In Manifest", value: payload.profiles.onlyLeft.join(", ") || muted("(none)", process.stdout) },
          { key: "Profiles In Live", value: payload.profiles.onlyRight.join(", ") || muted("(none)", process.stdout) },
          { key: "Profile Content Changed", value: yesNo(profileContentChanged) },
          { key: "Upstreams In Manifest", value: payload.upstreams.onlyLeft.join(", ") || muted("(none)", process.stdout) },
          { key: "Upstreams In Live", value: payload.upstreams.onlyRight.join(", ") || muted("(none)", process.stdout) },
          { key: "Upstream Content Changed", value: yesNo(upstreamContentChanged) }
        ],
        { stream: process.stdout }
      )
    ].join("\n")}\n`
  );
}

export async function cmdWorkspaceSync({ input, dryRun = false } = {}) {
  if (dryRun) {
    await cmdWorkspaceDiff({ input, format: "text", exitCodeOnConfigChange: false });
    return;
  }
  await cmdWorkspaceImport({ input, replace: true });
}
