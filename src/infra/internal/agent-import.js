// `profile import-agent`: copies what one agent holds into the profile, so every agent gets it. An original
// leaves the agent's folder only after its copy was compared, and only for workspace/backups, where it stays.
// If a step or the sync fails, everything is put back.

import fs from "fs-extra";
import path from "node:path";
import { checkSkill } from "../../domain/doctor/skill-health.js";
import { normalizeOptionalText } from "../../shared/text.js";
import { adoptMcpServersIntoProfile } from "./agents.js";
import { detectInstalledAgents } from "./agent-detection.js";
import { loadAgentIntegrations } from "./agent-integrations.js";
import { ITEM_KINDS, findOwnItems, loadManagedBindings } from "./agent-own-items.js";
import { parseAgentFilterOption } from "./agent-registry.js";
import { writeFileAtomic } from "./atomic-file.js";
import { findAgentSyntax } from "./command-files.js";
import { loadEffectiveTargets, resolvePack, resolveProfile } from "./config.js";
import {
  ASSETS_ROOT,
  LOCAL_OVERRIDES_ROOT,
  SCHEMAS,
  assertObjectMatchesSchema,
  detectOsName,
  existsOrLink,
  isInsidePath,
  logInfo,
  logWarn,
  writeJsonFile
} from "./core.js";
import { hashPathContent, isGitMetadata } from "./digest.js";
import { loadCommandsManifest, normalizeCommandsDocument } from "./profile-entities.js";
import { canPrompt, promptForText } from "./prompt-adapter.js";
import { isBusyError, withRetries } from "./runtime-swap.js";
import { SYNC_WARNING_CODES } from "./skill-health-report.js";
import { isManualOnlyMarkdown } from "./skill-invocation.js";
import { renderSection, renderSimpleList } from "./terminal-ui.js";

const MOVE_ATTEMPTS = 4; // Windows refuses to move a folder for a moment while an agent reads it.

const listNames = (items) => items.map((item) => item.name).join(", ");

function countOf(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Each kind that occurs among the items, with its share of them. */
function groupByKind(items) {
  return ITEM_KINDS.map((kind) => ({ ...kind, items: items.filter((item) => item.kind === kind.id) })).filter(
    (kind) => kind.items.length > 0
  );
}

function describeByKind(items) {
  return groupByKind(items).map((kind) => `${countOf(kind.items.length, kind.noun)}: ${listNames(kind.items)}`);
}

function describeSecrets(item) {
  return item.secrets?.length > 0 ? ` (holds a plain secret: ${item.secrets.join(", ")})` : "";
}

function printFound(found, profileName) {
  const sections = groupByKind(found.items).map((kind) => [kind.title, kind.items.map((item) => `${item.name}${describeSecrets(item)}`)]);
  if (found.left.length > 0) {
    const lines = groupByKind(found.left).flatMap((kind) => kind.items.map((item) => `${kind.noun} '${item.name}': ${item.reason}.`));
    sections.push(["Left alone", lines]);
  }
  process.stdout.write(`In ${found.agent.name}, outside profile '${profileName}':\n`);
  for (const [title, lines] of sections) {
    process.stdout.write(`\n${renderSection(title, { count: lines.length, stream: process.stdout })}\n${renderSimpleList(lines)}\n`);
  }
  process.stdout.write("\n");
}

// Folder and file names can hold spaces, so only a comma separates them.
function splitNames(text) {
  return [...new Set(String(text ?? "").split(",").map((name) => normalizeOptionalText(name)).filter(Boolean))];
}

/** Returns the named items of one kind, or throws an error that says what can be named instead. */
function pickNamed(found, kind, names) {
  const available = found.items.filter((item) => item.kind === kind.id);
  return names.map((name) => {
    const wanted = kind.id === "command" ? name.replaceAll("/", ":") : name;
    const item = available.find((candidate) => candidate.name === wanted);
    if (item) {
      return item;
    }
    const reason = found.left.find((left) => left.kind === kind.id && left.name === wanted)?.reason;
    throw new Error(
      `Cannot import ${kind.noun} '${name}' from ${found.agent.id}: ${reason ?? "it has none with that name"}. ` +
        `It can import: ${available.length > 0 ? listNames(available) : "none"}.`
    );
  });
}

async function promptForItems(found) {
  const chosen = [];
  for (const kind of groupByKind(found.items)) {
    const wantsAll = (answer) => String(answer ?? "").trim().toLowerCase() === "all";
    const read = (answer) => (wantsAll(answer) ? kind.items : pickNamed(found, kind, splitNames(answer)));
    const answer = await promptForText({
      message: `${kind.title} to import (comma separated, 'all', or empty for none)`,
      placeholder: listNames(kind.items),
      validate: (value) => {
        try {
          read(value);
          return undefined;
        } catch (error) {
          return error.message; // The prompt shows it and asks again.
        }
      }
    });
    chosen.push(...read(answer));
  }
  return chosen;
}

async function selectItems(found, { names, all, dryRun }) {
  const requested = ITEM_KINDS.filter((kind) => names[kind.option]);
  if (all && requested.length > 0) {
    throw new Error("Use either --all or names, not both.");
  }
  if (requested.length > 0) {
    return requested.flatMap((kind) => pickNamed(found, kind, splitNames(names[kind.option])));
  }
  if (all || dryRun || found.items.length === 0) {
    return found.items;
  }
  if (canPrompt()) {
    return promptForItems(found);
  }
  const flags = groupByKind(found.items).map((kind) => `--${kind.option} "${listNames(kind.items).replaceAll(", ", ",")}"`);
  throw new Error(`Say what to import, with ${flags.join(" ")}, or with --all for everything.`);
}

/**
 * Runs the checks of `doctor --skills` on skills that are about to reach every agent. A sync that follows
 * prints the load problems itself, so only a dry run shows those here.
 */
async function warnAboutSkills(skills, dryRun) {
  const integrations = await loadAgentIntegrations();
  const agentsWithoutManualOnly = integrations
    .filter((agent) => agent.support.skills.manualOnly === "none")
    .map((agent) => agent.id);
  for (const skill of skills) {
    const markdown = await fs.readFile(path.join(skill.path, "SKILL.md"), "utf8");
    const { issues } = checkSkill({
      name: skill.name,
      markdown,
      agents: integrations.map((agent) => agent.id),
      isManualOnly: isManualOnlyMarkdown(markdown),
      agentsWithoutManualOnly
    });
    for (const issue of issues.filter((item) => item.severity !== "info" && (dryRun || !SYNC_WARNING_CODES.has(item.code)))) {
      logWarn(`Skill '${skill.name}': ${issue.message}`);
    }
  }
}

function warnAboutCommands(commands, agent) {
  for (const { name, command } of commands) {
    const syntax = findAgentSyntax(command.body, agent.id);
    if (syntax.length > 0) {
      logWarn(`Command '${name}' uses ${syntax.join(", ")}, which only ${agent.name} acts on. Other agents read it as plain text.`);
    }
  }
}

function warnAboutSecrets(servers) {
  for (const server of servers.filter((item) => item.secrets.length > 0)) {
    logWarn(
      `MCP server '${server.name}' holds a plain secret (${server.secrets.join(", ")}). ` +
        `The profile stores it as text and every agent gets it. To limit it, run: profile set-mcp ${server.name} --agents <ids>`
    );
  }
}

/** Remembers a file of the pack, and returns a function that puts it back. */
async function rememberFile(filePath) {
  const content = (await fs.pathExists(filePath)) ? await fs.readFile(filePath) : null;
  return () => (content === null ? fs.rm(filePath, { force: true }) : writeFileAtomic(filePath, content));
}

async function copySkillIntoPack(skill, packRoot, undo) {
  const targetPath = path.join(packRoot, "skills", ...skill.name.split("/"));
  if (await existsOrLink(targetPath)) {
    throw new Error(`${targetPath} already exists but is not a skill of this profile. Move it away, then import again.`);
  }
  const createdGroup = await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  undo.push(() => fs.rm(createdGroup ?? targetPath, { recursive: true, force: true }));
  await fs.copy(skill.path, targetPath, { filter: (entryPath) => !isGitMetadata(entryPath) });
  if ((await hashPathContent(targetPath)) !== (await hashPathContent(skill.path))) {
    throw new Error(
      `The copy of skill '${skill.name}' differs from ${skill.path}. A program may be writing there. Close it, then import again.`
    );
  }
}

async function addCommandsToPack(commands, packRoot, undo) {
  const commandsPath = path.join(packRoot, "commands", "commands.json");
  undo.push(await rememberFile(commandsPath));
  const { document } = await loadCommandsManifest(packRoot);
  const next = normalizeCommandsDocument({ commands: [...document.commands, ...commands.map((item) => item.command)] });
  await assertObjectMatchesSchema(next, SCHEMAS.commands, commandsPath);
  await writeJsonFile(commandsPath, next);
}

/** The one place that calls the adoption shared with `agents drift --adopt`. */
async function adoptServers({ profileName, agentId, servers }) {
  const names = servers.map((item) => item.name);
  return adoptMcpServersIntoProfile({
    profile: profileName,
    names,
    drift: { agents: [{ tool: agentId, drift: { mcpServers: { extra: names } } }] },
    agents: { agents: [{ tool: agentId, inventory: { mcpServers: servers.map((item) => item.server) } }] }
  });
}

async function addServersToPack({ profileName, agentId, servers, packRoot, undo }) {
  undo.push(await rememberFile(path.join(packRoot, "mcp", "servers.json")));
  const { added, conflicts, unresolved } = await adoptServers({ profileName, agentId, servers });
  for (const issue of unresolved) {
    logWarn(`MCP server '${issue.name}' was not imported: ${issue.reason}.`);
  }
  for (const issue of conflicts) {
    logWarn(`MCP server '${issue.name}' was not imported: the profile has a different one with that name.`);
  }
  return servers.filter((item) => added.includes(item.name));
}

/** Moves a file or folder. Between two drives it copies, and removes the first one only once the copy is complete. */
async function moveWithoutLoss(fromPath, toPath) {
  await fs.ensureDir(path.dirname(toPath));
  try {
    await withRetries(MOVE_ATTEMPTS, () => fs.rename(fromPath, toPath));
    return;
  } catch (error) {
    if (error.code !== "EXDEV") {
      throw error;
    }
  }
  await fs.copy(fromPath, toPath, { preserveTimestamps: true });
  if ((await hashPathContent(fromPath)) !== (await hashPathContent(toPath))) {
    throw new Error(`The copy of ${fromPath} at ${toPath} is not complete, so the original stays.`);
  }
  try {
    await fs.rm(fromPath, { recursive: true });
  } catch (error) {
    await fs.copy(toPath, fromPath, { overwrite: false }); // Part of it may be gone already.
    throw error;
  }
}

async function removeIfEmpty(folder) {
  try {
    await fs.rmdir(folder);
    return true;
  } catch (error) {
    if (!isBusyError(error) && error.code !== "EEXIST") {
      throw error;
    }
    return false; // It holds something, or a program holds it. Sync names a folder that is in its way.
  }
}

async function removeEmptyFolders(folder) {
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await removeEmptyFolders(path.join(folder, entry.name));
    }
  }
  await removeIfEmpty(folder);
}

/** Where an original lies below the agent's skills or commands folder. */
const relativePathOf = (item) => item.relativePath ?? item.name;

/** Removes the folders above an original that held nothing else. */
async function removeEmptyGroups(item) {
  let folder = path.dirname(item.path);
  let depth = relativePathOf(item).split("/").length - 1;
  while (depth > 0 && (await removeIfEmpty(folder))) {
    folder = path.dirname(folder);
    depth -= 1;
  }
}

async function listFiles(folder) {
  const entries = await fs.readdir(folder, { withFileTypes: true });
  const files = entries.map((entry) => {
    const entryPath = path.join(folder, entry.name);
    return entry.isDirectory() ? listFiles(entryPath) : [entryPath];
  });
  return (await Promise.all(files)).flat();
}

/**
 * Splits the originals into those that can leave and those that have to stay. Sync gives an agent a command
 * folder as a whole, and only where the user has none, so a folder that keeps another file keeps them all.
 */
async function planOriginals(originals) {
  const paths = new Set(originals.map((item) => item.path));
  const plan = { leaving: [], staying: [] };
  for (const item of originals) {
    const [group, ...rest] = relativePathOf(item).split("/");
    const groupPath = item.path.slice(0, item.path.length - rest.join("/").length);
    const isShared =
      item.kind === "command" && rest.length > 0 && (await listFiles(groupPath)).some((filePath) => !paths.has(filePath));
    if (isShared) {
      plan.staying.push({ ...item, group });
    } else {
      plan.leaving.push(item);
    }
  }
  return plan;
}

function warnAboutStaying(staying, agentId) {
  for (const item of staying) {
    logWarn(
      `Command '${item.name}': ${agentId} goes on using your own file, because its folder '${item.group}' also holds ` +
        "files that are not imported, and sync only gives an agent a whole command folder."
    );
  }
}

async function putOriginalsBack(moved, backupRoot) {
  const stranded = [];
  for (const { item, backupPath } of moved) {
    try {
      if (await existsOrLink(item.path)) {
        throw new Error("something else took its place");
      }
      await moveWithoutLoss(backupPath, item.path);
    } catch (error) {
      stranded.push(`${backupPath} (${error.message})`);
    }
  }
  await removeEmptyFolders(backupRoot);
  if (stranded.length > 0) {
    throw new Error(`these originals are still in the backups: ${stranded.join(", ")}`);
  }
}

/**
 * Moves the originals into the backups folder. Sync leaves a user's own file alone, so an original that
 * stays would keep the profile's version, and every later change to it, away from this agent.
 */
async function setOriginalsAside({ originals, agentId, undo }) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const backups = path.join(LOCAL_OVERRIDES_ROOT, "backups");
  await fs.ensureDir(backups);
  const backupRoot = await fs.mkdtemp(path.join(backups, `agent-import-${stamp}-`));
  const moved = [];
  undo.push(() => putOriginalsBack(moved, backupRoot));
  for (const item of originals) {
    const backupPath = path.join(backupRoot, agentId, `${item.kind}s`, ...relativePathOf(item).split("/"));
    try {
      await moveWithoutLoss(item.path, backupPath);
      moved.push({ item, backupPath });
    } catch (error) {
      if (!isBusyError(error)) {
        throw error;
      }
      logWarn(
        `${item.path} is in use, so it stays and ${agentId} goes on using it instead of the profile's copy. ` +
          `To switch, close ${agentId}, move that ${item.kind} away and run sync.`
      );
    }
  }
  for (const { item } of moved) {
    await removeEmptyGroups(item);
  }
  if (moved.length > 0) {
    const places = renderSimpleList(moved.map(({ backupPath }) => backupPath));
    logInfo(`Moved the originals out of ${agentId}'s folder. They are kept at:\n${places}`);
  } else {
    await removeEmptyFolders(backupRoot);
  }
}

async function undoAll(undo) {
  const failures = [];
  for (const step of [...undo].reverse()) {
    try {
      await step();
    } catch (error) {
      failures.push(error.message);
    }
  }
  logWarn(
    failures.length === 0
      ? "The import was undone: the agent's files and the profile are as they were."
      : `The import was undone, except for this: ${failures.join("; ")}.`
  );
}

/** Sync skips an agent whose folder looks unused, which moving its last own file away can cause. */
async function listInstalledAgents() {
  const osName = detectOsName();
  const integrations = await loadAgentIntegrations();
  const targets = await loadEffectiveTargets(osName);
  const detected = await detectInstalledAgents({ integrations, targets, osName, stateBindings: await loadManagedBindings() });
  return integrations.map((agent) => agent.id).filter((id) => detected.get(id).installed);
}

async function resolveImportTarget(profileName) {
  const { profile } = await resolveProfile(profileName);
  const packRoot = await resolvePack(profile);
  if (isInsidePath(ASSETS_ROOT, packRoot)) {
    throw new Error(`Profile '${profileName}' is not in your workspace yet. Run 'init --profile ${profileName}' first.`);
  }
  return packRoot;
}

/**
 * `names` holds the text of --skills, --commands and --mcp. `sync` sends the profile to every installed agent,
 * or to the ones it is given.
 */
export async function cmdProfileImportAgent({ profile, agent, names = {}, all = false, dryRun = false, sync }) {
  const agentIds = await parseAgentFilterOption(agent);
  if (agentIds.length !== 1) {
    throw new Error(`Name one agent to import from. Valid values: ${agentIds.join(", ")}.`);
  }
  const [agentId] = agentIds;
  const packRoot = await resolveImportTarget(profile);
  const [found] = await findOwnItems({ profileName: profile, agentIds });
  found.problems.forEach((problem) => logWarn(problem));
  const isNamed = Object.values(names).some(Boolean);
  if (!isNamed && found.items.length + found.left.length > 0) {
    printFound(found, profile);
  }

  const items = await selectItems(found, { names, all, dryRun });
  if (items.length === 0) {
    logInfo(
      found.items.length === 0
        ? `${found.agent.name} has nothing to import into profile '${profile}'.`
        : "Nothing was chosen, so nothing was changed."
    );
    return;
  }
  const ofKind = (kind) => items.filter((item) => item.kind === kind);
  await warnAboutSkills(ofKind("skill"), dryRun);
  warnAboutCommands(ofKind("command"), found.agent);
  warnAboutSecrets(ofKind("mcp"));
  const copied = items.filter((item) => item.path);
  const { leaving, staying } = await planOriginals(copied);
  warnAboutStaying(staying, agentId);
  if (dryRun) {
    const plan = renderSimpleList(describeByKind(items));
    logInfo(`Dry run, nothing was changed. An import would copy into profile '${profile}' and sync:\n${plan}`);
    if (leaving.length > 0) {
      const places = renderSimpleList(leaving.map((item) => item.path));
      logInfo(`It would move the originals to ${path.join(LOCAL_OVERRIDES_ROOT, "backups")}:\n${places}`);
    }
    return;
  }

  const undo = [];
  try {
    for (const skill of ofKind("skill")) {
      await copySkillIntoPack(skill, packRoot, undo);
    }
    if (ofKind("command").length > 0) {
      await addCommandsToPack(ofKind("command"), packRoot, undo);
    }
    const imported = [...copied];
    if (ofKind("mcp").length > 0) {
      imported.push(...(await addServersToPack({ profileName: profile, agentId, servers: ofKind("mcp"), packRoot, undo })));
    }
    if (imported.length === 0) {
      logInfo("Nothing was imported.");
      return;
    }
    logInfo(`Copied into profile '${profile}':\n${renderSimpleList(describeByKind(imported))}`);
    const installed = await listInstalledAgents();
    if (leaving.length > 0) {
      await setOriginalsAside({ originals: leaving, agentId, undo });
    }
    const looksUnused = installed.includes(agentId) && !(await listInstalledAgents()).includes(agentId);
    await sync(looksUnused ? installed.join(",") : null);
  } catch (error) {
    await undoAll(undo);
    throw error;
  }
}

/** One line for the end of `init`, or null when no agent holds anything the profile lacks. */
export async function describeImportableItems(profileName) {
  const agentIds = await parseAgentFilterOption(null);
  const found = (await findOwnItems({ profileName, agentIds, isQuick: true })).filter((agent) => agent.items.length > 0);
  if (found.length === 0) {
    return null;
  }
  const counts = found.map(
    ({ agent, items }) => `${agent.id} (${groupByKind(items).map((kind) => countOf(kind.items.length, kind.noun)).join(", ")})`
  );
  const name = found.length === 1 ? found[0].agent.id : "<agent>";
  return `Already in your agents but not in this profile: ${counts.join(", ")}. To share it with every agent: profile import-agent ${name}`;
}
