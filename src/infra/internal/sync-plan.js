// Works out what a sync or an unlink will do to the agents, without writing anything. A dry run prints the
// plan and a real run carries it out, so the two cannot disagree. Files that cannot be read are collected
// as problems, because all of them have to be known before the first change.
import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { readAgentSkillFolders } from "./agent-skill-folders.js";
import { removeManagedEntries } from "./config-copy.js";
import { MANAGED_BY, bindingMatches, normalizePathForCompare, pathsEqual, readLinkTarget, stableJsonStringify } from "./core.js";
import { bindingSurfaceForKind } from "./entity-surfaces.js";
import { applyManagedHookConfigForAgent, readInstalledHooksForAgent } from "./hook-config.js";
import {
  describeUnfollowedIncludes,
  nextBackupPath,
  planInstructionsFile,
  planInstructionsRemoval,
  selectInstructionsForAgent
} from "./instructions.js";
import { applyManagedMcpConfigForAgent, readInstalledMcpServersForAgent } from "./mcp-config.js";
import { mapTogether } from "../../shared/map-together.js";

const sha256 = (content) => crypto.createHash("sha256").update(content).digest("hex");

/**
 * An empty plan: `changes` are steps for runUndoable, `bindings` and `keptOwn` go into the state, `kept`
 * holds earlier bindings that have to stay in it, and `report` has one entry per thing a dry run lists.
 * `warnings` and `notes` tell what was done; `hints` hold for a dry run too. `removed` and `skipped` count
 * the earlier bindings.
 */
export function createPlan() {
  return {
    changes: [],
    links: [],
    bindings: [],
    kept: [],
    keptOwn: [],
    createdDirectories: [],
    report: [],
    warnings: [],
    hints: [],
    notes: [],
    problems: [],
    removed: 0,
    skipped: 0
  };
}

/** The agents' folders as they will be: what is on disk, without what the plan removes, plus what it makes. */
function createFolderView() {
  const removed = new Set();
  const made = new Map();
  const onDisk = new Map();
  /** What is at a path now. A plan changes nothing, so one look at each path is enough for all of its decisions. */
  const readOnce = (filePath) => {
    const key = normalizePathForCompare(filePath);
    if (!onDisk.has(key)) {
      onDisk.set(key, readEntry(filePath));
    }
    return onDisk.get(key);
  };
  const isRemoved = (filePath) => {
    for (let current = path.resolve(filePath); removed.size > 0; current = path.dirname(current)) {
      if (removed.has(normalizePathForCompare(current))) {
        return true;
      }
      if (current === path.dirname(current)) {
        return false;
      }
    }
    return false;
  };
  return {
    isRemoved,
    readOnce,
    remove: (filePath) => removed.add(normalizePathForCompare(filePath)),
    add: (filePath, entry) => made.set(normalizePathForCompare(filePath), entry),
    /** Returns null, or `{ type: "link", target } | { type: "folder" } | { type: "file" }`. */
    async at(filePath) {
      return made.get(normalizePathForCompare(filePath)) ?? (isRemoved(filePath) ? null : readOnce(filePath));
    }
  };
}

async function readEntry(filePath) {
  let stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (error) {
    // ENOTDIR: one of its parents is a file.
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    return { type: "link", target: await readLinkTarget(filePath) };
  }
  return { type: stats.isDirectory() ? "folder" : "file" };
}

const isLinkTo = (entry, sourcePath) => entry?.type === "link" && pathsEqual(entry.target, sourcePath);

/** Whether the installed entry is still the one that the binding describes. */
async function isUntouched(binding, entry) {
  return entry.type === "link" ? isLinkTo(entry, binding.sourcePath) : entry.type === "file" && bindingMatches(binding);
}

/**
 * The skills, or commands, of one agent as `{ name, sourcePath, content }`. Folders are linked and have no
 * content. Files are copied, because Windows needs elevation to link a file.
 */
async function listSurfaceEntries(spec, { runtimeRoot, toContentPath, contentRoot }) {
  const contentPath = toContentPath(spec.sourcePath);
  if (spec.surface === "skills") {
    const folders = await readAgentSkillFolders(contentRoot, contentPath);
    return folders.map((folder) => ({
      name: folder.path,
      sourcePath: path.join(runtimeRoot, path.relative(contentRoot, folder.sourcePath))
    }));
  }
  const entries = (await fs.readdir(contentPath, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() || entry.isFile())
    .sort((left, right) => left.name.localeCompare(right.name));
  return Promise.all(
    entries.map(async (entry) => ({
      name: entry.name,
      sourcePath: path.join(spec.sourcePath, entry.name),
      ...(entry.isFile() ? { content: await fs.readFile(path.join(contentPath, entry.name)) } : {})
    }))
  );
}

/** Compares two folders file by file; used for a dry run only, because it reads both. */
async function haveSameFiles(leftRoot, rightRoot) {
  const list = async (folder) => (await fs.readdir(folder, { withFileTypes: true, recursive: true })).filter((entry) => entry.isFile());
  if (!(await fs.pathExists(leftRoot)) || !(await fs.pathExists(rightRoot))) {
    return false;
  }
  // Node before 20.12 calls it path.
  const relativeTo = (root) => (entry) => path.relative(root, path.join(entry.parentPath ?? entry.path, entry.name));
  const left = (await list(leftRoot)).map(relativeTo(leftRoot)).sort();
  const right = (await list(rightRoot)).map(relativeTo(rightRoot)).sort();
  if (left.join("\n") !== right.join("\n")) {
    return false;
  }
  for (const file of left) {
    const [one, other] = await Promise.all([leftRoot, rightRoot].map((root) => fs.readFile(path.join(root, file))));
    if (!one.equals(other)) {
      return false;
    }
  }
  return true;
}

/** Folders that sync made and that hold nothing but what the plan removes, deepest first. */
async function findEmptiedFolders(directories, view) {
  const emptied = [];
  for (const directory of [...directories].sort((left, right) => right.length - left.length)) {
    if (view.isRemoved(directory) || (await view.readOnce(directory))?.type !== "folder") {
      continue;
    }
    const isGone = (name) => {
      const child = path.join(directory, name);
      return view.isRemoved(child) || emptied.some((folder) => pathsEqual(folder, child));
    };
    if ((await fs.readdir(directory)).every(isGone)) {
      emptied.push(directory);
    }
  }
  return emptied;
}

/**
 * Plans what happens to the entries of earlier syncs: the ones in wantedAt can stay where they are, the
 * others go, and what the user changed or replaced is kept. Returns the paths, as keys of wantedAt, of
 * command files that are still as installed, and of entries that make room for a new version.
 */
async function planPreviousEntries(plan, view, previous, wantedAt) {
  const installedFiles = new Set();
  const replaced = new Set();
  const describePrevious = (binding) => ({
    tool: binding.tool,
    surface: bindingSurfaceForKind(binding.kind),
    name: path.basename(binding.targetPath),
    path: binding.targetPath
  });
  for (const binding of previous) {
    const entry = view.isRemoved(binding.targetPath) ? null : await view.readOnce(binding.targetPath);
    if (!entry) {
      continue;
    }
    const key = normalizePathForCompare(binding.targetPath);
    const next = wantedAt.get(key);
    if (await isUntouched(binding, entry)) {
      const isKept = next && (next.content ? entry.type === "file" : isLinkTo(entry, next.sourcePath));
      plan.removed += 1;
      if (isKept) {
        installedFiles.add(key);
      } else {
        plan.changes.push({ kind: entry.type === "link" ? "removeLink" : "removeFile", path: binding.targetPath });
        view.remove(binding.targetPath);
        replaced.add(key);
        if (!next) {
          plan.report.push({ action: "remove", ...describePrevious(binding) });
        }
      }
    } else if (binding.kind === "command-file" && entry.type === "file") {
      plan.skipped += 1;
      const backupPath = await nextBackupPath(binding.targetPath);
      plan.changes.push({ kind: "move", path: binding.targetPath, to: backupPath });
      view.remove(binding.targetPath);
      replaced.add(key);
      plan.report.push({ action: "save", ...describePrevious(binding), to: backupPath });
      plan.warnings.push(`${binding.targetPath} was edited since the last sync. Saved your version to ${backupPath}.`);
    } else if (!next) {
      plan.skipped += 1;
      plan.report.push({ action: "keep", ...describePrevious(binding) });
      plan.warnings.push(`Leaving ${binding.targetPath} in place: it was replaced since the last sync, so it is yours now.`);
    }
  }
  return { installedFiles, replaced };
}

/**
 * Plans the linked and copied entries. The agent's folder, and any folder that only groups skills, stays a
 * real one that the user and the agent can add to. Anything there under the same name that sync did not
 * put there belongs to the user: it stays, and the agent does not get the profile's.
 */
export async function planFolders(plan, { previous, specs, createdDirectories, source, comparesContent }) {
  if (previous.length === 0 && specs.length === 0) {
    plan.createdDirectories = createdDirectories;
    return;
  }
  const view = createFolderView();
  const wanted = [];
  for (const spec of specs) {
    for (const entry of await listSurfaceEntries(spec, source)) {
      wanted.push({ ...entry, spec, targetPath: path.join(spec.targetPath, ...entry.name.split("/")) });
    }
  }
  // Two agents can share a folder. The first one decides, or each sync would replace the other's entry.
  const wantedAt = new Map([...wanted].reverse().map((entry) => [normalizePathForCompare(entry.targetPath), entry]));
  // Looks at all of them at the same time. One that cannot be read is an error only for a decision that needs it.
  await mapTogether([...previous, ...wanted], ({ targetPath }) => view.readOnce(targetPath).catch(() => null));
  const { installedFiles, replaced } = await planPreviousEntries(plan, view, previous, wantedAt);
  // Agents share the copy of a skill, so it is compared once.
  const comparisons = new Map();
  const isUnchanged = (sourcePath) => {
    if (!comparisons.has(sourcePath)) {
      comparisons.set(sourcePath, haveSameFiles(sourcePath, source.toContentPath(sourcePath)));
    }
    return comparisons.get(sourcePath);
  };

  const emptied = await findEmptiedFolders(createdDirectories, view);
  const inUse = new Set();
  /** Returns the entry at a path, taking an emptied folder there for free space. */
  const lookAt = async (targetPath) => {
    const entry = await view.at(targetPath);
    if (entry?.type === "folder" && emptied.some((folder) => pathsEqual(folder, targetPath))) {
      return null;
    }
    return entry;
  };
  /** Returns the first folder on the way to targetPath that is a link or a file of the user's. */
  const findBlocker = async (rootPath, targetPath) => {
    for (let folder = path.dirname(targetPath); !pathsEqual(folder, rootPath); folder = path.dirname(folder)) {
      const entry = await view.at(folder);
      if (entry && entry.type !== "folder") {
        return entry;
      }
    }
    return null;
  };
  const useFolder = async (folder) => {
    for (let current = folder; !inUse.has(normalizePathForCompare(current)); current = path.dirname(current)) {
      inUse.add(normalizePathForCompare(current));
      const isMissing = (await view.at(current)) === null;
      view.add(current, { type: "folder" });
      if (!isMissing) {
        return;
      }
      plan.createdDirectories.push(current);
    }
  };

  for (const spec of specs) {
    const entries = wanted.filter((entry) => entry.spec === spec);
    if (entries.length === 0) {
      continue;
    }
    let root = await view.at(spec.targetPath);
    if (isLinkTo(root, spec.sourcePath)) {
      // The whole folder is a link into the runtime, and the state does not know about it.
      plan.changes.push({ kind: "removeLink", path: spec.targetPath });
      view.remove(spec.targetPath);
      root = null;
    }
    if (root && root.type !== "folder") {
      const what = root.type === "link" ? `your own link to ${root.target}` : "a file";
      plan.keptOwn.push({ tool: spec.tool, surface: spec.surface, targetPath: spec.targetPath });
      const note = `${what}, so ${spec.tool} gets no ${spec.surface}`;
      plan.report.push({ action: "keep", tool: spec.tool, surface: spec.surface, path: spec.targetPath, note });
      plan.warnings.push(
        `${spec.tool} did not receive the profile's ${spec.surface}: ${spec.targetPath} is ${what}. ` +
          "Replace it with a folder, then run sync."
      );
      continue;
    }

    for (const entry of entries) {
      const { targetPath, content } = entry;
      const key = normalizePathForCompare(targetPath);
      const report = { tool: spec.tool, surface: spec.surface, name: entry.name, path: targetPath };
      const current = (await findBlocker(spec.targetPath, targetPath)) ?? (await lookAt(targetPath));
      const isOurs = current && (content ? installedFiles.delete(key) : isLinkTo(current, entry.sourcePath));
      const binding = {
        tool: spec.tool,
        kind: content ? "command-file" : spec.kind,
        targetPath,
        sourcePath: entry.sourcePath,
        method: content ? "copy" : process.platform === "win32" ? "junction" : "symlink",
        hash: content ? sha256(content) : null,
        managedBy: MANAGED_BY
      };

      if (current && !isOurs) {
        if (content && current.type === "file" && (current.content ?? (await fs.readFile(targetPath))).equals(content)) {
          continue; // The file there says the same, so nobody misses anything.
        }
        plan.keptOwn.push({ tool: spec.tool, surface: spec.surface, targetPath });
        plan.report.push({ action: "keep", ...report, note: `${spec.tool} does not get the profile's` });
        plan.warnings.push(
          `Kept your own ${targetPath}. The profile has a ${spec.surface === "commands" ? "command" : "skill"} with the same name, ` +
            `which ${spec.tool} did not receive.`
        );
        continue;
      }

      await useFolder(path.dirname(targetPath));
      plan.bindings.push(binding);
      if (content) {
        const isSame = isOurs && (await fs.readFile(targetPath)).equals(content);
        if (!isSame) {
          plan.changes.push({ kind: "write", path: targetPath, content });
          plan.report.push({ action: isOurs || replaced.has(key) ? "update" : "create", ...report });
        }
        view.add(targetPath, { type: "file", content });
      } else if (!isOurs) {
        const change = { kind: "link", path: targetPath, target: entry.sourcePath };
        plan.changes.push(change);
        plan.links.push({ change, binding });
        view.add(targetPath, { type: "link", target: entry.sourcePath });
        plan.report.push({ action: replaced.has(key) ? "update" : "create", ...report });
      } else if (comparesContent && !(await isUnchanged(entry.sourcePath))) {
        plan.report.push({ action: "update", ...report });
      }
    }
  }

  const unused = emptied.filter((folder) => !inUse.has(normalizePathForCompare(folder)));
  const firstNew = plan.changes.findIndex((change) => change.kind === "link" || change.kind === "write");
  const removals = unused.map((folder) => ({ kind: "removeFolder", path: folder }));
  plan.changes.splice(firstNew === -1 ? plan.changes.length : firstNew, 0, ...removals);
  plan.createdDirectories = [
    ...createdDirectories.filter((folder) => !unused.includes(folder) && !view.isRemoved(folder)),
    ...plan.createdDirectories
  ];
}

const formatHook = (group) => (group.matcher ? `${group.event} (${group.matcher})` : group.event);

/** Lists the servers or hooks that differ between the installed file and its copy. */
async function reportConfigChange(plan, copy, kind, tools, configKind) {
  const read = async (filePath) => {
    if (!(await fs.pathExists(filePath))) {
      return new Map();
    }
    if (kind === "config") {
      const servers = await readInstalledMcpServersForAgent({ configKind, configPath: filePath });
      return new Map(servers.map((server) => [server.name, stableJsonStringify(server)]));
    }
    return new Map((await readInstalledHooksForAgent({ configPath: filePath })).map((group) => [formatHook(group), group.signature]));
  };
  const before = await read(copy.originalPath);
  const after = await read(copy.path);
  const entry = { surface: bindingSurfaceForKind(kind), path: copy.originalPath };
  const add = (action, name) => tools.forEach((tool) => plan.report.push({ action, tool, name, ...entry }));
  for (const [name, value] of after) {
    if (!before.has(name)) {
      add("create", name);
    } else if (before.get(name) !== value) {
      add("update", name);
    }
  }
  for (const name of before.keys()) {
    if (!after.has(name)) {
      add("remove", name);
    }
  }
}

/** Plans the MCP servers and hooks that are merged into the agents' own settings files. `files` holds what they were. */
export async function planConfigs(plan, open, { previous, specs, canonicalMcp, projectedHooks, isUnlink }) {
  const files = new Map();
  const carriedServers = {};
  /** Collects what goes wrong per file, and stops working on a file that has a problem. */
  const edit = async ({ targetPath, kind, tool, configKind }, work) => {
    let copy;
    try {
      copy = await open(targetPath);
    } catch (error) {
      plan.problems.push({ path: targetPath, reason: error.message });
      return;
    }
    const file = files.get(copy) ?? { failed: false, bindings: [], uses: new Map() };
    files.set(copy, file);
    if (file.failed) {
      return;
    }
    const use = file.uses.get(kind) ?? { tools: new Set(), configKind };
    use.tools.add(tool);
    file.uses.set(kind, use);
    try {
      await work(copy, file);
    } catch (error) {
      file.failed = true;
      plan.problems.push({ path: targetPath, reason: copy.explain(error) });
    }
  };

  for (const binding of previous) {
    await edit(binding, async (copy) => {
      const result = await removeManagedEntries(binding, copy.path, { nextCanonicalMcp: canonicalMcp });
      if (binding.kind === "config") {
        carriedServers[binding.tool] = result.carriedServers ?? {};
      }
      plan.removed += result.removed ? 1 : 0;
      if (!isUnlink && (result.editedServers ?? []).length > 0) {
        plan.hints.push(
          `MCP server ${result.editedServers.map((name) => `'${name}'`).join(", ")} was edited in ${binding.targetPath}. ` +
            "Sync puts the profile's version back. To keep the edit, make it in the profile with 'profile add-mcp'."
        );
      }
    });
  }

  for (const spec of specs) {
    await edit(spec, async (copy, file) => {
      const { leftOut = [], keptOwn = [], ...result } =
        spec.kind === "config"
          ? await applyManagedMcpConfigForAgent({
              agent: spec.agent,
              targetPath: copy.path,
              canonicalMcp,
              configKind: spec.configKind,
              carriedServers: carriedServers[spec.tool] ?? {}
            })
          : await applyManagedHookConfigForAgent({
              agent: spec.agent,
              targetPath: copy.path,
              projectedHooks: projectedHooks.get(spec)
            });
      const isFilled = (value) => value && Object.keys(value).length > 0;
      const binding = {
        tool: spec.tool,
        kind: spec.kind,
        targetPath: spec.targetPath,
        sourcePath: spec.sourcePath,
        method: result.method,
        hash: result.hash,
        ...(spec.kind === "config" ? { configKind: spec.configKind } : {}),
        ...(result.managedNames ? { managedNames: result.managedNames } : {}),
        ...(result.managedHashes ? { managedHashes: result.managedHashes } : {}),
        ...(result.managedFields ? { managedFields: result.managedFields } : {}),
        ...(result.managedKeys ? { managedKeys: result.managedKeys } : {}),
        ...(isFilled(result.shadowedServers) ? { shadowedServers: result.shadowedServers } : {}),
        ...(isFilled(result.shadowedHooks) ? { shadowedHooks: result.shadowedHooks } : {}),
        managedBy: MANAGED_BY
      };
      plan.bindings.push(binding);
      file.bindings.push(binding);
      for (const { name, reason } of leftOut) {
        plan.hints.push(
          `MCP server '${name}' was left out of ${spec.tool}: ${reason}. ` +
            `To hide this, name the agents it is for: skills-sync profile set-mcp ${name} --agents <ids>.`
        );
      }
      for (const { name, reason } of keptOwn) {
        plan.hints.push(
          `Kept your own MCP server '${name}' in ${spec.targetPath}, because not every setting could be read: ${reason}. ` +
            "Correct or rename it, then run sync, to use the profile's."
        );
      }
    });
  }

  const stuck = previous.filter((binding) => plan.problems.some((problem) => pathsEqual(problem.path, binding.targetPath)));
  plan.kept.push(...stuck);
  plan.skipped += stuck.length;
  for (const [copy, { failed, bindings, uses }] of files) {
    if (failed) {
      continue;
    }
    const content = await copy.readChange();
    if (content !== null) {
      plan.changes.push({ kind: "write", path: copy.originalPath, content, bindings });
      for (const [kind, { tools, configKind }] of uses) {
        await reportConfigChange(plan, copy, kind, [...tools], configKind);
      }
    }
  }
  return { ...plan, files: [...files.keys()].map((copy) => ({ path: copy.originalPath, before: copy.before })) };
}

/** Plans the global instructions files. */
export async function planInstructions(plan, { previous, specs, instructions, isUnlink }) {
  const written = [];
  const agentsWithNewText = [];
  for (const spec of instructions ? specs : []) {
    const { content, sourcePath } = selectInstructionsForAgent(instructions, spec.agent);
    const isSameFile = (binding) => binding.tool === spec.tool && pathsEqual(binding.targetPath, spec.targetPath);
    const previousBinding = previous.find(isSameFile) ?? null;
    let result;
    try {
      result = await planInstructionsFile({ sourceContent: content, targetPath: spec.targetPath, previousBinding });
    } catch (error) {
      plan.problems.push({ path: spec.targetPath, reason: error.message });
      continue;
    }
    written.push(spec.targetPath);
    plan.changes.push(...result.changes);
    const report = { tool: spec.tool, surface: "instructions", name: path.basename(spec.targetPath), path: spec.targetPath };
    if (result.createdBackupPath) {
      const reason = result.drifted ? "was edited since the last sync" : "existed and was not managed by skills-sync";
      plan.report.push({ action: "save", ...report, to: result.createdBackupPath });
      plan.warnings.push(`${spec.tool} instructions ${reason}. Backed up the existing file to ${result.createdBackupPath}`);
    }
    if (result.wouldWrite) {
      agentsWithNewText.push(spec.agent);
      plan.report.push({ action: result.action === "create" ? "create" : "update", ...report });
    }
    plan.bindings.push({
      tool: spec.tool,
      kind: spec.kind,
      targetPath: spec.targetPath,
      sourcePath,
      method: result.method,
      hash: result.hash,
      ...(result.backupPath ? { backupPath: result.backupPath } : {}),
      ...(result.adopted ? { adopted: true } : {}),
      managedBy: MANAGED_BY
    });
  }

  const unfollowed = instructions && describeUnfollowedIncludes(instructions, agentsWithNewText);
  if (unfollowed) {
    plan.notes.push(unfollowed);
  }

  // A file that no longer gets instructions is released: sync's copy goes, and the one from before comes back.
  for (const binding of previous.filter((item) => !written.some((targetPath) => pathsEqual(targetPath, item.targetPath)))) {
    const report = { tool: binding.tool, surface: "instructions", name: path.basename(binding.targetPath), path: binding.targetPath };
    try {
      const result = await planInstructionsRemoval(binding);
      plan.changes.push(...result.changes);
      plan.removed += result.removed ? 1 : 0;
      if (result.restoredBackup) {
        plan.report.push({ action: "update", ...report, name: `${report.name} (your version from before)` });
        plan.notes.push(`Restored pre-sync ${binding.tool} instructions from ${result.backupPath}`);
      } else if (result.changes.length > 0) {
        plan.report.push({ action: "remove", ...report });
      }
    } catch (error) {
      plan.kept.push(binding);
      plan.skipped += 1;
      plan.report.push({ action: "keep", ...report });
      plan.warnings.push(`${isUnlink ? "Skipping" : "Keeping"} ${binding.tool} instructions at ${binding.targetPath}: ${error.message}`);
    }
  }
}
