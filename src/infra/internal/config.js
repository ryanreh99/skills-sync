import fs from "fs-extra";
import merge from "deepmerge";
import path from "node:path";
import {
  ASSETS_ROOT,
  CONFIG_PATH,
  LOCAL_OVERRIDES_ROOT,
  SCHEMAS,
  SKILLS_SYNC_HOME,
  assertJsonFileMatchesSchema,
  logInfo,
  logWarn,
  writeJsonFile,
  writeJsonFileIfMissing
} from "./core.js";
import { buildTargetsDocument, loadAgentIntegrations } from "./agent-integrations.js";
import { getPackPartPath, listPackScaffold, readPackPart } from "./pack-files.js";
import { accent, muted, renderTable, success } from "./terminal-ui.js";
import { assertProfileName, printable } from "../../shared/foreign-input.js";

const SEED_ROOT = path.join(ASSETS_ROOT, "seed");
const LEGACY_WORKSPACE_ROOT = path.join(SKILLS_SYNC_HOME, "local-overrides");

export function getProfilePath(profileName, workspaceRoot = LOCAL_OVERRIDES_ROOT) {
  return path.join(workspaceRoot, "profiles", `${assertProfileName(profileName)}.json`);
}

export function getPackRoot(packName, workspaceRoot = LOCAL_OVERRIDES_ROOT) {
  return path.join(workspaceRoot, "packs", assertProfileName(packName));
}

/**
 * The name of the pack folder that a profile's packPath leads to. Imports replace that folder and agents
 * read it, so it has to be a pack of the workspace and not just any folder.
 */
export function getPackName(profile) {
  const packPath = String(profile?.packPath ?? "");
  const relative = path.isAbsolute(packPath) ? path.relative(SKILLS_SYNC_HOME, packPath) : packPath;
  const match = relative.replace(/\\/g, "/").match(/^(?:\.\/)?(?:workspace|local-overrides)\/packs\/([^/]+)\/?$/);
  if (!match) {
    throw new Error(
      `Profile '${printable(profile?.name)}' has packPath '${printable(packPath)}', which is not a pack of this workspace. ` +
        `Move the pack to workspace/packs/<name> and set packPath to that in the profile's file.`
    );
  }
  return assertProfileName(match[1], Error);
}

/** The files of a new profile as `{ path, value }`. */
export function listProfileScaffold(profileName, workspaceRoot = LOCAL_OVERRIDES_ROOT) {
  const name = assertProfileName(profileName);
  return [
    { path: getProfilePath(name, workspaceRoot), value: migrateProfileDocument(name, {}) },
    ...listPackScaffold(getPackRoot(name, workspaceRoot), name)
  ];
}

function migrateProfileDocument(profileName, document) {
  const normalizedName = assertProfileName(profileName);
  return {
    schemaVersion: 2,
    name: normalizedName,
    packPath: document?.packPath || `workspace/packs/${normalizedName}`,
    description: typeof document?.description === "string" ? document.description : "",
    ...(typeof document?.extends === "string" && document.extends.trim().length > 0
      ? { extends: document.extends.trim() }
      : {}),
    ...(document?.agentOverrides && typeof document.agentOverrides === "object" && !Array.isArray(document.agentOverrides)
      ? { agentOverrides: document.agentOverrides }
      : {})
  };
}

function migrateSourcesDocument(document) {
  return {
    schemaVersion: 2,
    imports: Array.isArray(document?.imports)
      ? document.imports.map((entry) => ({
          upstream: entry.upstream,
          ...(typeof entry.ref === "string" && entry.ref.trim().length > 0 ? { ref: entry.ref.trim() } : {}),
          tracking: entry?.tracking === "pinned" ? "pinned" : "floating",
          paths: Array.isArray(entry.paths) ? [...entry.paths] : [],
          ...(typeof entry.destPrefix === "string" && entry.destPrefix.trim().length > 0
            ? { destPrefix: entry.destPrefix.trim() }
            : {}),
          ...(entry?.allowWholeSkillsTree === true ? { allowWholeSkillsTree: true } : {})
        }))
      : []
  };
}

async function scaffoldProfileFiles(profileName) {
  const normalizedName = assertProfileName(profileName);
  await fs.ensureDir(path.dirname(getPackPartPath(getPackRoot(normalizedName), "instructions")));
  let created = 0;
  for (const file of listProfileScaffold(normalizedName)) {
    if (await writeJsonFileIfMissing(file.path, file.value)) {
      created += 1;
    }
  }
  return { created, normalizedName };
}

export async function resolveProfile(profileName) {
  const localPath = getProfilePath(profileName);
  const seedPath = getProfilePath(profileName, SEED_ROOT);

  let profilePath = null;
  if (await fs.pathExists(localPath)) {
    profilePath = localPath;
  } else if (await fs.pathExists(seedPath)) {
    profilePath = seedPath;
  }
  if (!profilePath) {
    throw new Error(`Profile '${profileName}' not found. Run 'ls' to see available profiles.`);
  }

  const profile = migrateProfileDocument(
    profileName,
    await assertJsonFileMatchesSchema(profilePath, SCHEMAS.profile)
  );
  return { profilePath, profile };
}

export async function resolveProfileChain(profileName, seen = new Set()) {
  const normalizedName = assertProfileName(profileName);
  if (seen.has(normalizedName)) {
    throw new Error(`Profile inheritance cycle detected at '${normalizedName}'.`);
  }
  seen.add(normalizedName);

  const resolved = await resolveProfile(normalizedName);
  if (!resolved.profile.extends) {
    return [resolved];
  }
  return [...(await resolveProfileChain(resolved.profile.extends, seen)), resolved];
}

export async function resolvePack(profile) {
  const packName = getPackName(profile);
  const roots = [LOCAL_OVERRIDES_ROOT, LEGACY_WORKSPACE_ROOT];
  if (profile.packPath.startsWith("local-overrides/")) {
    roots.reverse();
  }
  for (const root of [...roots, SEED_ROOT]) {
    const packRoot = getPackRoot(packName, root);
    if (await fs.pathExists(packRoot)) {
      return packRoot;
    }
  }
  throw new Error(`Pack for profile '${profile.name ?? "unknown"}' was not found.`);
}

export async function loadPackSources(packRoot) {
  const sourcesPath = getPackPartPath(packRoot, "sources");
  return {
    path: (await fs.pathExists(sourcesPath)) ? sourcesPath : null,
    sources: migrateSourcesDocument(await readPackPart(packRoot, "sources"))
  };
}

/** Sorted copy of a server's `env` or `headers`, with every value as text. */
export function normalizeMcpValueMap(rawEnv) {
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
    return {};
  }
  const normalized = {};
  const keys = Object.keys(rawEnv).sort((left, right) => left.localeCompare(right));
  for (const key of keys) {
    if (key.length === 0) {
      continue;
    }
    normalized[key] = String(rawEnv[key]);
  }
  return normalized;
}

export function normalizeMcpTransport(value) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "stdio" || normalized === "http" || normalized === "sse") {
    return normalized;
  }
  return null;
}

export function normalizeKnownRemoteMcpUrl(url, transport = null) {
  const normalizedUrl = typeof url === "string" ? url.trim() : "";
  if (normalizedUrl.length === 0) {
    return normalizedUrl;
  }
  if (transport === "sse") {
    return normalizedUrl;
  }

  let parsed;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    return normalizedUrl;
  }

  if (parsed.hostname === "mcp.atlassian.com" && /^\/v1\/sse\/?$/.test(parsed.pathname)) {
    parsed.pathname = "/v1/mcp";
    return parsed.toString();
  }

  return normalizedUrl;
}

export function normalizeMcpManifest(serversManifest) {
  const servers = serversManifest.servers ?? {};
  const sortedNames = Object.keys(servers).sort((left, right) => left.localeCompare(right));
  const normalizedServers = {};
  for (const name of sortedNames) {
    const server = servers[name] ?? {};
    if (server.enabled === false) {
      continue;
    }
    const targets = Array.isArray(server.targets) && server.targets.length > 0 ? { targets: [...server.targets].sort() } : {};
    if (typeof server.url === "string" && server.url.trim().length > 0) {
      const transport = normalizeMcpTransport(server.transport);
      const normalizedServer = {
        url: normalizeKnownRemoteMcpUrl(server.url.trim(), transport),
        ...targets
      };
      if (transport === "http" || transport === "sse") {
        normalizedServer.transport = transport;
      }
      const headers = normalizeMcpValueMap(server.headers);
      if (Object.keys(headers).length > 0) {
        normalizedServer.headers = headers;
      }
      normalizedServers[name] = normalizedServer;
      continue;
    }
    const normalizedServer = {
      transport: "stdio",
      command: server.command,
      args: Array.isArray(server.args) ? server.args : [],
      ...targets
    };
    const env = normalizeMcpValueMap(server.env);
    if (Object.keys(env).length > 0) {
      normalizedServer.env = env;
    }
    normalizedServers[name] = normalizedServer;
  }
  return { mcpServers: normalizedServers };
}

export async function readDefaultProfile() {
  if (!(await fs.pathExists(CONFIG_PATH))) {
    return null;
  }
  const { defaultProfile } = await assertJsonFileMatchesSchema(CONFIG_PATH, SCHEMAS.config);
  if (typeof defaultProfile !== "string" || defaultProfile.trim().length === 0) {
    return null;
  }
  try {
    return assertProfileName(defaultProfile);
  } catch (error) {
    throw new Error(`${error.message} It is the default profile in ${CONFIG_PATH}. Set another with: use <name>`);
  }
}

async function collectProfilesFromDir(dirPath, source, seen, profiles) {
  if (!(await fs.pathExists(dirPath))) {
    return;
  }
  const entries = await fs.readdir(dirPath);
  for (const entry of entries) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    const name = entry.slice(0, -5);
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    profiles.push({
      name,
      source,
      path: path.join(dirPath, entry)
    });
  }
}

export async function listAvailableProfiles() {
  const localDir = path.join(LOCAL_OVERRIDES_ROOT, "profiles");
  const seedDir = path.join(SEED_ROOT, "profiles");
  const seen = new Set();
  const profiles = [];

  await collectProfilesFromDir(localDir, "local", seen, profiles);
  await collectProfilesFromDir(seedDir, "seed", seen, profiles);

  return profiles.sort((left, right) => left.name.localeCompare(right.name));
}

export async function writeDefaultProfile(profileName) {
  const normalizedName = assertProfileName(profileName);
  const hasLocalProfile = await fs.pathExists(getProfilePath(normalizedName));
  const hasSeedProfile = await fs.pathExists(getProfilePath(normalizedName, SEED_ROOT));

  if (!hasLocalProfile && !hasSeedProfile) {
    const { created } = await scaffoldProfileFiles(normalizedName);
    if (created > 0) {
      logInfo(`Profile '${normalizedName}' did not exist. Created empty scaffold.`);
    }
  }

  let existing = {};
  if (await fs.pathExists(CONFIG_PATH)) {
    existing = await fs.readJson(CONFIG_PATH);
  }
  await writeJsonFile(CONFIG_PATH, { ...existing, defaultProfile: normalizedName });
  logInfo(`Default profile set to '${normalizedName}'.`);
}

export async function cmdCurrentProfile() {
  const current = await readDefaultProfile();
  if (!current) {
    process.stdout.write("No default profile set. Run: use <name>\n");
    return;
  }
  process.stdout.write(`${current}\n`);
}

export async function cmdListProfiles({ format = "text" } = {}) {
  const current = await readDefaultProfile();
  const profiles = await listAvailableProfiles();

  if (profiles.length === 0) {
    if (format === "json") {
      process.stdout.write(`${JSON.stringify({ current, profiles: [] }, null, 2)}\n`);
    } else {
      process.stdout.write("No profiles found.\n");
    }
    return;
  }

  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify(
        {
          current,
          profiles: profiles.map((item) => ({
            name: item.name,
            source: item.source
          }))
        },
        null,
        2
      )}\n`
    );
    return;
  }

  process.stdout.write(
    `${renderTable(
      ["Profile", "Source", "Status"],
      profiles.map(({ name, source }) => [
        name === current ? accent(name, process.stdout) : name,
        source,
        name === current ? success("current", process.stdout) : muted("-", process.stdout)
      ]),
      { stream: process.stdout }
    )}\n`
  );
}

export async function cmdNewProfile(name) {
  const { created, normalizedName } = await scaffoldProfileFiles(name);

  if (created === 0) {
    logInfo(`Profile '${normalizedName}' already exists (no files overwritten).`);
    return;
  }
  logInfo(`Created profile '${normalizedName}'.`);
  process.stdout.write(`\nNext: use ${normalizedName}\n`);
}

export async function cmdRemoveProfile(name) {
  const profilePath = getProfilePath(name);
  if (!(await fs.pathExists(profilePath))) {
    throw new Error(`Profile '${name}' not found.`);
  }

  await fs.rm(profilePath);
  logInfo(`Removed profile '${name}'.`);

  if (await fs.pathExists(CONFIG_PATH)) {
    const config = await fs.readJson(CONFIG_PATH);
    if (config.defaultProfile === name) {
      delete config.defaultProfile;
      await writeJsonFile(CONFIG_PATH, config);
      logWarn(`Default profile '${name}' was cleared.`);
    }
  }

  if (await fs.pathExists(getPackRoot(name))) {
    logWarn(`Pack for '${name}' still exists. Remove it manually if you no longer need it.`);
  }
}

export async function loadEffectiveTargets(osName) {
  const integrations = await loadAgentIntegrations();
  const baseTargets = buildTargetsDocument(integrations, osName);

  const overridePath = path.join(LOCAL_OVERRIDES_ROOT, "manifests", "targets.override.json");
  let effectiveTargets = baseTargets;
  if (await fs.pathExists(overridePath)) {
    const overrideTargets = await fs.readJson(overridePath);
    effectiveTargets = merge(baseTargets, overrideTargets, {
      arrayMerge: (_destinationArray, sourceArray) => sourceArray
    });
  }
  return effectiveTargets;
}
