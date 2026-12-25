import fs from "fs-extra";
import path from "node:path";
import { getPackInstructionsPath } from "./instructions.js";
import { getSkillSettingsPath, loadSkillSettings } from "./skill-settings.js";
import {
  CONFIG_PATH,
  LOCAL_OVERRIDES_ROOT,
  SCHEMAS,
  WORKSPACE_MANIFEST_PATH,
  assertObjectMatchesSchema,
  logInfo,
  logWarn,
  readJsonFile,
  writeJsonFile
} from "./core.js";
import { listAvailableProfiles, readDefaultProfile, resolvePack, resolveProfile } from "./config.js";
import { loadUpstreamsConfig } from "./upstreams.js";
import { loadImportLock } from "./import-lock.js";
import {
  accent,
  muted,
  renderKeyValueRows,
  renderSection,
  success,
  warning
} from "./terminal-ui.js";

function normalizeOptionalText(value) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function resolveWorkspaceManifestInputPath(input) {
  return path.resolve(normalizeOptionalText(input) || WORKSPACE_MANIFEST_PATH);
}

async function readJsonIfExists(filePath, fallbackValue) {
  if (!(await fs.pathExists(filePath))) {
    return fallbackValue;
  }
  return fs.readJson(filePath);
}

async function collectSkillFiles(rootPath) {
  if (!(await fs.pathExists(rootPath))) {
    return [];
  }
  const files = [];

  async function walk(currentPath) {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolutePath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const relativePath = path.relative(rootPath, absolutePath).split(path.sep).join("/");
      files.push({
        path: relativePath,
        contentBase64: (await fs.readFile(absolutePath)).toString("base64")
      });
    }
  }

  await walk(rootPath);
  return files;
}

// Left out when empty, so a backup of a profile without skill settings compares equal to the profile.
async function readPackSkillSettings(packRoot) {
  const skillSettings = await loadSkillSettings(packRoot);
  return Object.keys(skillSettings.skills).length > 0 ? { skillSettings } : {};
}

async function readPackInstructionsText(packRoot) {
  const instructionsPath = getPackInstructionsPath(packRoot);
  if (!(await fs.pathExists(instructionsPath))) {
    return {};
  }
  return { instructions: await fs.readFile(instructionsPath, "utf8") };
}

async function collectWorkspaceProfiles() {
  const profiles = await listAvailableProfiles();
  const entries = [];
  for (const item of profiles) {
    const { profile } = await resolveProfile(item.name);
    const packRoot = await resolvePack(profile);
    entries.push({
      profile,
      pack: {
        manifest: await readJsonIfExists(path.join(packRoot, "pack.json"), {}),
        sources: await readJsonIfExists(path.join(packRoot, "sources.json"), { imports: [] }),
        mcpServers: await readJsonIfExists(path.join(packRoot, "mcp", "servers.json"), { servers: {} }),
        commands: await readJsonIfExists(path.join(packRoot, "commands", "commands.json"), { schemaVersion: 1, commands: [] }),
        hooks: await readJsonIfExists(path.join(packRoot, "hooks", "hooks.json"), { schemaVersion: 1, hooks: [] }),
        ...(await readPackSkillSettings(packRoot)),
        skillFiles: await collectSkillFiles(path.join(packRoot, "skills")),
        ...(await readPackInstructionsText(packRoot))
      }
    });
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

async function validateManifest(manifest) {
  await assertObjectMatchesSchema(manifest, SCHEMAS.workspaceManifest, "workspace manifest");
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
  await validateManifest(manifest);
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

async function writeProfileFromManifest(entry, replace = false) {
  const profileName = entry.profile?.name;
  if (!profileName) {
    throw new Error("Manifest profile entry is missing profile.name.");
  }
  const profilePath = path.join(LOCAL_OVERRIDES_ROOT, "profiles", `${profileName}.json`);
  const packRoot = path.join(LOCAL_OVERRIDES_ROOT, "packs", profileName);

  if (!replace && (await fs.pathExists(profilePath))) {
    throw new Error(`Profile '${profileName}' already exists. Use workspace import --replace to overwrite.`);
  }

  if (replace) {
    await fs.remove(packRoot);
  }

  await fs.ensureDir(path.dirname(profilePath));
  await fs.ensureDir(path.join(packRoot, "mcp"));
  await fs.ensureDir(path.join(packRoot, "commands"));
  await fs.ensureDir(path.join(packRoot, "hooks"));
  await writeJsonFile(profilePath, entry.profile);
  await writeJsonFile(path.join(packRoot, "pack.json"), entry.pack?.manifest ?? {});
  await writeJsonFile(path.join(packRoot, "sources.json"), entry.pack?.sources ?? { imports: [] });
  await writeJsonFile(path.join(packRoot, "mcp", "servers.json"), entry.pack?.mcpServers ?? { servers: {} });
  await writeJsonFile(path.join(packRoot, "commands", "commands.json"), entry.pack?.commands ?? { schemaVersion: 1, commands: [] });
  await writeJsonFile(path.join(packRoot, "hooks", "hooks.json"), entry.pack?.hooks ?? { schemaVersion: 1, hooks: [] });
  if (isPlainObject(entry.pack?.skillSettings)) {
    await assertObjectMatchesSchema(entry.pack.skillSettings, SCHEMAS.skillSettings, `profile '${profileName}' skill settings`);
    await writeJsonFile(getSkillSettingsPath(packRoot), entry.pack.skillSettings);
  }
  if (typeof entry.pack?.instructions === "string") {
    await fs.ensureDir(path.dirname(getPackInstructionsPath(packRoot)));
    await fs.writeFile(getPackInstructionsPath(packRoot), entry.pack.instructions, "utf8");
  }
  await fs.ensureDir(path.join(packRoot, "skills"));
  for (const skillFile of entry.pack?.skillFiles ?? []) {
    const targetPath = path.join(packRoot, "skills", skillFile.path.split("/").join(path.sep));
    await fs.ensureDir(path.dirname(targetPath));
    await fs.writeFile(targetPath, Buffer.from(skillFile.contentBase64, "base64"));
  }
}

export async function cmdWorkspaceExport({ output, includeLock = false } = {}) {
  const manifest = await buildWorkspaceManifest({ includeLock });
  await validateManifest(manifest);
  const outputPath = normalizeOptionalText(output) ? path.resolve(output) : WORKSPACE_MANIFEST_PATH;
  await writeJsonFile(outputPath, manifest);
  logInfo(
    `Exported workspace manifest to '${outputPath}' (${includeLock ? "config and lock pins" : "config only; pass --include-lock to pin revisions"}).`
  );
}

export async function cmdWorkspaceImport({ input, replace = false } = {}) {
  const { inputPath, manifest } = await loadWorkspaceManifestInput(input);

  await writeJsonFile(path.join(LOCAL_OVERRIDES_ROOT, "upstreams.json"), {
    schemaVersion: 3,
    upstreams: manifest.workspace.upstreams ?? []
  });
  // A manifest without a lock makes no claim about resolved revisions, so the
  // local lock is left as it is and the next sync fills in what is missing.
  if (isPlainObject(manifest.workspace.lock)) {
    await writeJsonFile(path.join(LOCAL_OVERRIDES_ROOT, "skills-sync.lock.json"), manifest.workspace.lock);
  }

  for (const entry of manifest.workspace.profiles ?? []) {
    await writeProfileFromManifest(entry, replace);
  }

  const existingConfig = (await fs.pathExists(CONFIG_PATH)) ? await fs.readJson(CONFIG_PATH) : {};
  const nextConfig = {
    ...existingConfig,
    ...(manifest.workspace.defaultProfile ? { defaultProfile: manifest.workspace.defaultProfile } : {})
  };
  await writeJsonFile(CONFIG_PATH, nextConfig);
  logInfo(`Imported workspace manifest from '${inputPath}'.`);

  const effectiveLock = isPlainObject(manifest.workspace.lock) ? manifest.workspace.lock : (await loadImportLock()).lock;
  for (const item of findPinnedImportsWithoutPins(manifest, effectiveLock)) {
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
