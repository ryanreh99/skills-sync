// Puts a profile's MCP servers into each agent's config file and takes them out again. Everything in the
// file that is not the profile's stays, and a server of the user's that is replaced comes back on unlink.
import fs from "fs-extra";
import { MCP_MANAGED_PREFIX, fileSha256, logWarn, sha256Text } from "./core.js";
import { sortObjectDeep } from "../../shared/text.js";
import { writeFileAtomic } from "./atomic-file.js";
import {
  assertCodexConfig,
  joinCodexConfig,
  pickCodexSettings,
  readCodexServers,
  renderCodexManagedBlock,
  renderCodexServers,
  splitManagedBlock,
  takeCodexServers
} from "./codex-toml.js";
import {
  MCP_FORMATS,
  SHARED_FIELDS,
  createServerNamer,
  isOwnField,
  isSameEndpoint,
  readAgentServer,
  resolveProfileServer
} from "./mcp-agent-format.js";
import { assertAgentSupportsMcp } from "./mcp-support.js";
import { selectMcpServersForAgent } from "./skill-settings.js";

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isSameJson = (left, right) =>
  JSON.stringify(sortObjectDeep(left ?? null)) === JSON.stringify(sortObjectDeep(right ?? null));

/* Names. Older versions wrote every managed server with a prefix, which is still recognized. */

export function toCanonicalManagedName(name) {
  const text = String(name ?? "").trim();
  return text.startsWith(MCP_MANAGED_PREFIX) && text.length > MCP_MANAGED_PREFIX.length
    ? text.slice(MCP_MANAGED_PREFIX.length)
    : text;
}

function listNameCandidates(names) {
  const canonical = (Array.isArray(names) ? names : []).map(toCanonicalManagedName).filter((name) => name.length > 0);
  return new Set(canonical.flatMap((name) => [name, `${MCP_MANAGED_PREFIX}${name}`]));
}

/* What one agent gets */

const DEFAULT_KIND_BY_AGENT = Object.freeze({
  codex: "toml-managed-block",
  claude: "claude-json-type",
  copilot: "copilot-json-type",
  gemini: "json-command-url"
});

export function resolveAgentMcpConfigKind(agent, configKind = null) {
  const kind = configKind || agent?.mcpKind || DEFAULT_KIND_BY_AGENT[agent?.id ?? agent?.tool] || "json-mcpServers";
  if (!(kind in MCP_FORMATS)) {
    throw new Error(`Unsupported MCP config kind '${kind}'. Supported kinds: ${Object.keys(MCP_FORMATS).sort().join(", ")}.`);
  }
  return kind;
}

/**
 * The servers one agent gets, and those it cannot get with the reason. A server is left out when the
 * agent has no way to fill in a variable it refers to: the agent would take the reference for the value.
 */
export function planAgentMcpServers(profileMcp, agent, configKind = null) {
  const kind = resolveAgentMcpConfigKind(agent, configKind);
  const { mcpServers } = selectMcpServersForAgent(profileMcp, agent?.id ?? agent?.tool);
  const nameServer = createServerNamer(kind);
  const entries = [];
  const leftOut = [];
  for (const rawName of Object.keys(mcpServers).sort((left, right) => left.localeCompare(right))) {
    const managedName = nameServer(rawName);
    const { entry, unsupported } = MCP_FORMATS[kind].write(resolveProfileServer(mcpServers[rawName]));
    if (unsupported.length > 0) {
      leftOut.push({ name: rawName, reason: unsupported.join("; ") });
    } else {
      // `server` is the entry read back, so it can be compared with what is installed.
      entries.push({ rawName, managedName, entry, server: readAgentServer(kind, managedName, entry) });
    }
  }
  return { kind, entries, leftOut };
}

/** Throws when the agent's integration file does not declare a feature its servers need. */
function assertPlanSupported(profileMcp, agent, { kind, entries }) {
  const mcpServers = Object.fromEntries(entries.map(({ rawName }) => [rawName, profileMcp.mcpServers[rawName]]));
  assertAgentSupportsMcp(agent, { canonicalMcp: { mcpServers }, configKind: kind });
}

const toEntryMap = (entries) => Object.fromEntries(entries.map(({ managedName, entry }) => [managedName, entry]));

/**
 * Entries whose name the user gave to a server that could not be understood stay the user's: replacing it
 * would drop settings nobody could name.
 */
function separateKeptOwn(kind, entries, ownServers) {
  const keptOwn = [];
  const managed = entries.filter(({ managedName }) => {
    const isTaken = Object.hasOwn(ownServers, managedName);
    const { malformed } = isTaken ? readAgentServer(kind, managedName, ownServers[managedName]) : {};
    if (malformed) {
      keptOwn.push({ name: managedName, reason: malformed });
    }
    return !malformed;
  });
  return { managed, keptOwn };
}

/** The shared fields each entry holds from the profile, for the servers that have any. */
function listManagedFields(entries) {
  const fields = entries.map(({ managedName, entry }) => [managedName, SHARED_FIELDS.filter((field) => field in entry)]);
  return Object.fromEntries(fields.filter(([, names]) => names.length > 0));
}

/* JSON files */

/** The settings of the user's own entry that the profile has no say in. */
function pickOwnSettings(own, entry, writtenBefore) {
  return Object.fromEntries(
    Object.entries(isRecord(own) ? own : {}).filter(
      // `["*"]` for tools is what a sync writes itself.
      ([field, value]) => isOwnField(field, entry, writtenBefore) && !(field === "tools" && isSameJson(value, ["*"]))
    )
  );
}

async function readJsonConfig(targetPath) {
  const text = (await fs.readFile(targetPath, "utf8")).replace(/^\uFEFF/, "");
  let document;
  try {
    document = JSON.parse(text);
  } catch (error) {
    // Some messages go on to quote the file, which may hold secrets.
    const reason = error.message.replace(/, (?:\.{3})?".*$/s, "");
    throw new Error(`${targetPath} is not valid JSON (${reason}). Correct it, then run the command again.`);
  }
  if (!isRecord(document)) {
    throw new Error(`${targetPath} must hold a JSON object. Correct it, then run the command again.`);
  }
  if (document.mcpServers && !isRecord(document.mcpServers)) {
    throw new Error(`'mcpServers' in ${targetPath} must be an object of servers. Correct it, then run the command again.`);
  }
  return document;
}

const toJsonText = (document) => `${JSON.stringify(document, null, 2)}\n`;

const jsonFile = {
  method: "json-namespace",

  readServers: async (targetPath) => (await readJsonConfig(targetPath)).mcpServers ?? {},

  render: (entries) => toJsonText({ mcpServers: toEntryMap(entries) }),

  async apply({ kind, targetPath, entries, dryRun, carriedServers }) {
    const exists = await fs.pathExists(targetPath);
    const document = exists ? await readJsonConfig(targetPath) : {};
    const before = JSON.stringify(document);
    const servers = (document.mcpServers ||= {});
    const { managed, keptOwn } = separateKeptOwn(kind, entries, servers);
    const names = new Set(managed.map(({ managedName }) => managedName));
    const shadowedServers = {};
    for (const name of listNameCandidates([...names])) {
      if (names.has(name) && Object.hasOwn(servers, name)) {
        shadowedServers[name] = sortObjectDeep(servers[name]);
      }
      delete servers[name];
    }
    // The prefix is reserved for skills-sync. An entry that still has it is left from an older version or lost state.
    for (const name of Object.keys(servers).filter((item) => item.startsWith(MCP_MANAGED_PREFIX) && !names.has(item))) {
      delete servers[name];
    }
    for (const { managedName, entry } of managed) {
      const { own, written } = carriedServers[managedName] ?? { own: shadowedServers[managedName], written: [] };
      servers[managedName] = isSameEndpoint(own, entry) ? { ...entry, ...pickOwnSettings(own, entry, written) } : entry;
    }

    const wouldWrite = !exists || before !== JSON.stringify(document);
    if (wouldWrite && !dryRun) {
      await writeFileAtomic(targetPath, toJsonText(document));
    }
    return { managed, keptOwn, shadowedServers, wouldWrite };
  },

  async remove({ targetPath, dryRun, managedNames, managedFields, shadowedServers, retainedNames }) {
    const document = await readJsonConfig(targetPath);
    const servers = document.mcpServers;
    if (!servers) {
      return { removed: false, carriedServers: {} };
    }
    const candidates = listNameCandidates(managedNames);
    if (candidates.size === 0) {
      Object.keys(servers)
        .filter((name) => name.startsWith(MCP_MANAGED_PREFIX))
        .forEach((name) => candidates.add(name));
    }
    const carriedServers = {};
    for (const name of [...candidates].filter((item) => Object.hasOwn(servers, item))) {
      carriedServers[name] = { own: servers[name], written: managedFields[name] ?? [] };
      delete servers[name];
    }
    let removed = Object.keys(carriedServers).length > 0;
    for (const [name, server] of Object.entries(shadowedServers)) {
      // A server the profile no longer has comes back only if it differed from the profile's version.
      // Otherwise `profile remove-mcp` would leave the server it was asked to remove. A plain unlink
      // has no retainedNames and restores everything.
      const carried = carriedServers[name];
      const isDropped = retainedNames && !retainedNames.has(name) && carried;
      if (
        isDropped &&
        isSameJson(server, carried.own) &&
        Object.keys(pickOwnSettings(server, {}, carried.written)).length === 0
      ) {
        continue;
      }
      if (!Object.hasOwn(servers, name)) {
        servers[name] = server;
        removed = true;
      }
    }
    if (removed && !dryRun) {
      await writeFileAtomic(targetPath, toJsonText(document));
    }
    return { removed, carriedServers };
  },

  async checkInstalled({ targetPath, names }) {
    const document = await readJsonConfig(targetPath);
    if (!document.mcpServers) {
      return `JSON config missing mcpServers object: ${targetPath}`;
    }
    const missing = names.find(
      (name) => ![...listNameCandidates([name])].some((item) => Object.hasOwn(document.mcpServers, item))
    );
    return missing === undefined ? null : `Missing managed MCP entry '${missing}' in ${targetPath}`;
  }
};

/* Codex's TOML file */

const tomlFile = {
  method: "toml-namespace",

  readServers: async (targetPath) => readCodexServers(await fs.readFile(targetPath, "utf8"), targetPath),

  render: (entries) =>
    joinCodexConfig([
      "# Generated by skills-sync: the MCP servers Codex gets from the profile.",
      renderCodexServers(entries.map(({ managedName, entry }) => ({ name: managedName, entry })))
    ]),

  async apply({ kind, targetPath, entries, dryRun, carriedServers }) {
    const existing = (await fs.pathExists(targetPath)) ? await fs.readFile(targetPath, "utf8") : "";
    const block = await splitManagedBlock(existing, targetPath);
    const { managed, keptOwn } = separateKeptOwn(kind, entries, await readCodexServers(block.own, targetPath));
    const { rest, taken } = await takeCodexServers(
      block.own,
      targetPath,
      managed.map(({ managedName }) => managedName)
    );

    const servers = [];
    for (const { managedName, entry } of managed) {
      const { own, written } =
        carriedServers[managedName] ??
        (taken[managedName]
          ? { own: taken[managedName], written: [] }
          : { own: block.managed[managedName] ?? "", written: SHARED_FIELDS });
      const isSame = isSameEndpoint((await readCodexServers(own, targetPath))[managedName], entry);
      const ownSettings = isSame ? await pickCodexSettings(own, (field) => isOwnField(field, entry, written)) : "";
      servers.push({ name: managedName, entry, ownSettings });
    }
    const next = joinCodexConfig([rest, renderCodexManagedBlock(servers)]);
    if (rest.trim().length > 0) {
      await assertCodexConfig(next, targetPath);
    }
    if (next !== existing && !dryRun) {
      await writeFileAtomic(targetPath, next);
    }
    return { managed, keptOwn, shadowedServers: taken, wouldWrite: next !== existing };
  },

  async remove({ targetPath, dryRun, managedNames, managedFields, shadowedServers }) {
    const existing = await fs.readFile(targetPath, "utf8");
    const block = await splitManagedBlock(existing, targetPath, managedNames);
    const present = await readCodexServers(block.own, targetPath);
    const restored = Object.entries(shadowedServers)
      .filter(([name, tables]) => typeof tables === "string" && !Object.hasOwn(present, name))
      .map(([, tables]) => tables);
    const carriedServers = Object.fromEntries(
      Object.entries(block.managed).map(([name, tables]) => [name, { own: tables, written: managedFields[name] ?? [] }])
    );
    if (!block.found && restored.length === 0) {
      return { removed: false, carriedServers };
    }
    const next = joinCodexConfig([block.own, ...restored]);
    await assertCodexConfig(next, targetPath);
    if (next !== existing && !dryRun) {
      await writeFileAtomic(targetPath, next);
    }
    return { removed: next !== existing, carriedServers };
  },

  async checkInstalled({ targetPath, names }) {
    const content = await fs.readFile(targetPath, "utf8");
    if (!(await splitManagedBlock(content, targetPath)).found) {
      return `Managed TOML MCP block missing in ${targetPath}`;
    }
    const servers = await readCodexServers(content, targetPath);
    const missing = names.find((name) => !Object.hasOwn(servers, name));
    return missing === undefined ? null : `Missing managed MCP entry '${missing}' in ${targetPath}`;
  }
};

const fileOf = (kind) => (kind === "toml-managed-block" ? tomlFile : jsonFile);

/* Operations */

export async function readInstalledMcpServersForAgent({ agent = null, configPath, configKind = null }) {
  const kind = resolveAgentMcpConfigKind(agent, configKind);
  const servers = await fileOf(kind).readServers(configPath);
  return Object.keys(servers)
    .sort((left, right) => left.localeCompare(right))
    .map((name) => readAgentServer(kind, name, servers[name]));
}

/** The MCP part of an agent's config on its own, as kept in the generated runtime. */
export function renderRuntimeMcpConfig(profileMcp, agent) {
  const plan = planAgentMcpServers(profileMcp, agent);
  assertPlanSupported(profileMcp, agent, plan);
  return fileOf(plan.kind).render(plan.entries);
}

export async function validateProjectedMcpConfigForAgent({ agent, projectionPath, canonicalMcp }) {
  const plan = planAgentMcpServers(canonicalMcp, agent);
  const { kind, entries } = plan;
  try {
    assertPlanSupported(canonicalMcp, agent, plan);
    const projected = await fileOf(kind).readServers(projectionPath);
    return isSameJson(projected, toEntryMap(entries))
      ? null
      : `The generated MCP servers for ${agent.id} differ from the profile: ${projectionPath}. Run sync.`;
  } catch (error) {
    return `The generated MCP servers for ${agent.id} at ${projectionPath} are not usable: ${error.message}`;
  }
}

/** Compares an agent's config with the servers it should have. Returns a message, or null when all are there. */
export async function validateManagedMcpBindingTargetForAgent({ agent, configKind = null, targetPath, expectedManagedNames }) {
  try {
    return await fileOf(resolveAgentMcpConfigKind(agent, configKind)).checkInstalled({
      targetPath,
      names: expectedManagedNames ?? []
    });
  } catch (error) {
    return error.message;
  }
}

/** Fingerprints of what the profile defines for each server, to notice later edits by hand. */
async function hashInstalledServers(kind, targetPath, names, managedFields) {
  if (names.length === 0) {
    return {};
  }
  const installed = await readInstalledMcpServersForAgent({ configKind: kind, configPath: targetPath });
  const hash = ({ name, command, url, transport, args, env, headers, envVars }) => {
    const fields = managedFields[name] ?? [];
    return sha256Text(
      JSON.stringify(
        sortObjectDeep({
          name,
          command,
          url,
          transport,
          args,
          env,
          ...(headers && fields.some((field) => field !== "env_vars") ? { headers } : {}),
          ...(envVars && fields.includes("env_vars") ? { envVars } : {})
        })
      )
    );
  };
  return Object.fromEntries(installed.filter(({ name }) => names.includes(name)).map((server) => [server.name, hash(server)]));
}

export async function applyManagedMcpConfigForAgent({
  agent,
  targetPath,
  canonicalMcp,
  dryRun = false,
  configKind = null,
  carriedServers = {}
}) {
  const plan = planAgentMcpServers(canonicalMcp, agent, configKind);
  const { kind, entries, leftOut } = plan;
  assertPlanSupported(canonicalMcp, agent, plan);
  const file = fileOf(kind);
  const { managed, keptOwn, shadowedServers, wouldWrite } = await file.apply({
    kind,
    targetPath,
    entries,
    dryRun,
    carriedServers
  });

  for (const { name, reason } of leftOut) {
    logWarn(
      `MCP server '${name}' was left out of ${agent.id}: ${reason}. ` +
        `To hide this, name the agents it is for: skills-sync profile set-mcp ${name} --agents <ids>.`
    );
  }
  for (const { name, reason } of keptOwn) {
    logWarn(
      `Kept your own MCP server '${name}' in ${targetPath}, because not every setting could be read: ${reason}. ` +
        "Correct or rename it, then run sync, to use the profile's."
    );
  }
  const managedNames = managed.map(({ managedName }) => managedName);
  const managedFields = listManagedFields(managed);
  return {
    method: file.method,
    hash: dryRun ? null : await fileSha256(targetPath),
    managedNames,
    shadowedServers,
    wouldWrite,
    ...(Object.keys(managedFields).length > 0 ? { managedFields } : {}),
    ...(dryRun ? {} : { managedHashes: await hashInstalledServers(kind, targetPath, managedNames, managedFields) })
  };
}

/**
 * @param {object} binding
 * @param {{ dryRun?: boolean, nextCanonicalMcp?: object | null }} [options]
 *   nextCanonicalMcp: the canonical MCP document about to be applied (sync). Servers absent from it are
 *   treated as removed from the profile, so identical shadows of them are not restored.
 */
export async function removeManagedMcpConfig(binding, options = {}) {
  const { dryRun = false, nextCanonicalMcp = null } = options;
  const { targetPath } = binding;
  if (!(await fs.pathExists(targetPath))) {
    return { removed: false };
  }
  const agent = { id: binding.tool };
  const kind = binding.configKind ?? (binding.method === tomlFile.method ? "toml-managed-block" : "json-mcpServers");
  const recorded = binding.managedHashes ?? {};
  const managedFields = binding.managedFields ?? {};
  const current = await hashInstalledServers(kind, targetPath, Object.keys(recorded), managedFields);
  const retainedNames = nextCanonicalMcp
    ? listNameCandidates(planAgentMcpServers(nextCanonicalMcp, agent, kind).entries.map(({ managedName }) => managedName))
    : null;
  const result = await fileOf(kind).remove({
    targetPath,
    dryRun,
    managedNames: binding.managedNames ?? null,
    managedFields,
    shadowedServers: isRecord(binding.shadowedServers) ? binding.shadowedServers : {},
    retainedNames
  });
  return { ...result, editedServers: Object.keys(current).filter((name) => current[name] !== recorded[name]) };
}
