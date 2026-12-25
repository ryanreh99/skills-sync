// Sets the workspace up from a git repository or a folder that holds one. The setup is fetched beside the
// workspace, checked and shown to the user, and only then put in place, so a refused one leaves nothing behind.
import fs from "fs-extra";
import path from "node:path";
import {
  CONFIG_PATH,
  LOCAL_OVERRIDES_ROOT,
  LOCKFILE_PATH,
  SCHEMAS,
  UPSTREAMS_CONFIG_PATHS,
  assertJsonFileMatchesSchema,
  logInfo,
  logWarn,
  readJsonFile,
  writeJsonFile
} from "./core.js";
import { collectLocalSkillEntries } from "./bundle.js";
import { getPackName, getPackRoot, getProfilePath } from "./config.js";
import { isGitMetadata } from "./digest.js";
import { CLONE_SETTINGS, ensureGitAvailable, runGit } from "./git-runtime.js";
import { MACHINE_ONLY_PATHS, ensureGitFiles } from "./init.js";
import { resolveEffectiveInstructions } from "./instruction-files.js";
import { readPackPart } from "./pack-files.js";
import { warnAboutPlainSecrets } from "./exposed-values.js";
import { normalizeHooksDocument } from "./profile-entities.js";
import { loadEffectiveProfileState } from "./profile-runtime.js";
import { commitStagedDirectory, discardStagedDirectory, prepareStagedDirectory } from "./runtime-swap.js";
import { findLinkLeaving } from "./skill-capabilities.js";
import { normalizeSourceInput } from "./source-normalization.js";
import { loadUpstreamsConfig, parseUpstreamsDocument } from "./upstreams.js";
import { UsageError } from "../../shared/errors.js";
import { assertProfileName, printable } from "../../shared/foreign-input.js";
import { maskMcpServerSecrets, maskUrlCredentials } from "../../shared/mask-mcp-server.js";

/** `{ repo }` for what git clones, `{ folder }` for a folder that is copied, such as one inside a dotfiles repository. */
async function locateSource(from) {
  // An address has a host or a scheme before the colon. A single letter there is a Windows drive.
  if (/^[^\\/]{2,}:/.test(from)) {
    return { repo: from };
  }
  const source = await normalizeSourceInput(from);
  if (source.provider === "git") {
    return { repo: source.repo };
  }
  if (!(await fs.stat(source.path)).isDirectory()) {
    throw new UsageError(`'${source.path}' is a file. To read an exported manifest, run: skills-sync workspace import --input "${source.path}"`);
  }
  const gitFolder = await runGit(["rev-parse", "--git-dir"], { cwd: source.path, allowFailure: true });
  return gitFolder === ".git" || gitFolder === "." ? { repo: source.path } : { folder: source.path };
}

async function assertWorkspaceIsEmpty(source) {
  const root = LOCAL_OVERRIDES_ROOT;
  const entries = (await fs.pathExists(root)) ? await fs.readdir(root) : [];
  if (entries.length === 0) {
    return;
  }
  const origin = entries.includes(".git")
    ? await runGit(["config", "--get", "remote.origin.url"], { cwd: root, allowFailure: true })
    : null;
  if (origin && origin === source.repo) {
    throw new Error(
      `'${root}' was already set up from there. To get its latest version, run:\n  git -C "${root}" pull\n  skills-sync sync`
    );
  }
  throw new Error(
    `'${root}' already holds a setup, and init --from never overwrites one. To replace it, set it aside, then run this command again:\n` +
      `  skills-sync unlink\n  ${process.platform === "win32" ? "move" : "mv"} "${root}" "${root}.old"`
  );
}

async function assertLinksStayInside(root) {
  const realRoot = await fs.realpath(root);
  const link = await findLinkLeaving(realRoot);
  if (link) {
    throw new Error(
      `The setup has a link to a place outside it: '${printable(path.relative(realRoot, link))}' -> ` +
        `'${printable(await fs.readlink(link))}'. Replace the link with the files it leads to.`
    );
  }
}

async function fetchSetup({ repo, folder }, target) {
  if (folder) {
    await assertLinksStayInside(folder);
    const isLeftOut = (entry) =>
      isGitMetadata(entry) || (path.dirname(entry) === folder && MACHINE_ONLY_PATHS.includes(path.basename(entry).toLowerCase()));
    await fs.copy(folder, target, { dereference: true, filter: (entry) => !isLeftOut(entry) });
    return;
  }

  await ensureGitAvailable();
  try {
    await runGit(["clone", "--quiet", "--no-hardlinks", ...CLONE_SETTINGS, "--", repo, target]);
  } catch (error) {
    throw new Error(`Could not read the repository. Check that 'git clone' works for it in this terminal.\n${error.message}`);
  }
  await assertLinksStayInside(target);
  // On Windows and macOS a folder named State is the same one.
  const machineOnly = MACHINE_ONLY_PATHS.map((name) => `:(icase)${name}`);
  if (await runGit(["ls-files", "--", ...machineOnly], { cwd: target })) {
    await runGit(["rm", "-r", "--quiet", "--ignore-unmatch", "--", ...machineOnly], { cwd: target });
    logWarn(
      `Left out ${MACHINE_ONLY_PATHS.map((name) => `${name}/`).join(", ")} of the repository, because they describe the ` +
        `computer that wrote them. To stop tracking them, commit and push from '${LOCAL_OVERRIDES_ROOT}'.`
    );
  }
}

async function readIfExists(filePath, read) {
  return (await fs.pathExists(filePath)) ? read(filePath) : null;
}

/** Checks every file of a fetched setup and returns what the user has to know before it is synced. */
async function readSetup(root) {
  const profileFiles = ((await readIfExists(path.join(root, "profiles"), (folder) => fs.readdir(folder))) ?? [])
    .filter((file) => file.endsWith(".json"));
  if (profileFiles.length === 0) {
    throw new Error(
      "That is not a skills-sync workspace: it has no profiles/ folder with a profile. Push the workspace folder itself " +
        `('${LOCAL_OVERRIDES_ROOT}' on the other computer). ` +
        "If the repository has it in a subfolder, clone it and pass that folder to --from."
    );
  }

  const inSetup = (filePath) => path.join(root, path.relative(LOCAL_OVERRIDES_ROOT, filePath));
  await readIfExists(inSetup(UPSTREAMS_CONFIG_PATHS.local), async (file) => parseUpstreamsDocument(await readJsonFile(file), file));
  await readIfExists(inSetup(LOCKFILE_PATH), (file) => assertJsonFileMatchesSchema(file, SCHEMAS.upstreamsLock));
  const config = (await readIfExists(inSetup(CONFIG_PATH), (file) => assertJsonFileMatchesSchema(file, SCHEMAS.config))) ?? {};

  const profiles = [];
  for (const file of profileFiles) {
    const name = assertProfileName(file.slice(0, -".json".length), Error);
    const document = await assertJsonFileMatchesSchema(getProfilePath(name, root), SCHEMAS.profile);
    const packRoot = getPackRoot(getPackName(document), root);
    if (!(await fs.pathExists(packRoot))) {
      throw new Error(`Profile '${name}' has no pack: '${path.relative(root, packRoot)}' is missing from the setup.`);
    }
    const sources = await readPackPart(packRoot, "sources");
    await readPackPart(packRoot, "manifest");
    await readPackPart(packRoot, "skillSettings");
    const instructions = await resolveEffectiveInstructions(packRoot);
    profiles.push({
      name,
      mcpServers: await readPackPart(packRoot, "mcpServers"),
      hooks: normalizeHooksDocument(await readPackPart(packRoot, "hooks")).hooks,
      commands: (await readPackPart(packRoot, "commands")).commands.length,
      skills: (await collectLocalSkillEntries(packRoot)).length,
      importedSkills: sources.imports.reduce((count, entry) => count + entry.paths.length, 0),
      hasInstructions: instructions !== null,
      outsideFiles: [...new Set((instructions?.includes ?? []).filter((item) => !item.inPack).map((item) => item.path))]
    });
  }
  return { config, profiles };
}

/** A command line or an address as it would run, with secrets masked. */
function describeProgram(program) {
  const { command, args = [], env = {}, url, headers = {} } = maskMcpServerSecrets(
    typeof program === "string" ? { command: program } : program
  );
  if (!command) {
    // A header can send a variable of this computer to that address, so its name has to be seen.
    const sent = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
    return printable(url ? [url, ...(sent.length > 0 ? [`[headers: ${sent.join(", ")}]`] : [])].join(" ") : JSON.stringify(program));
  }
  const quote = (word) => (/\s/.test(word) ? JSON.stringify(word) : word);
  const settings = Object.entries(env).map(([name, value]) => `${name}=${quote(value)}`);
  return printable([...settings, command, ...[args].flat().map(quote)].join(" "));
}

/**
 * What the user has to know about a setup: how much it holds, and in `runs`, `servers` and `reads` what it starts,
 * connects to and reads on this computer.
 */
function describeSetup(profiles) {
  const total = (key) => profiles.reduce((count, profile) => count + Number(profile[key]), 0);
  const isOn = (entry) => entry.enabled !== false;
  return {
    counts: {
      profiles: profiles.length,
      skills: total("skills"),
      importedSkills: total("importedSkills"),
      commands: total("commands"),
      withInstructions: total("hasInstructions")
    },
    runs: profiles.flatMap(({ name, hooks }) =>
      hooks.filter(isOn).map((hook) => ({
        profile: printable(name),
        hook: printable(hook.name),
        event: printable(hook.event),
        program: describeProgram(hook.action.payload)
      }))
    ),
    servers: profiles.flatMap(({ name, mcpServers }) =>
      Object.entries(mcpServers.servers)
        .filter(([, server]) => isOn(server))
        .map(([serverName, server]) => ({ profile: printable(name), server: printable(serverName), program: describeProgram(server) }))
    ),
    reads: profiles.flatMap(({ name, outsideFiles }) => outsideFiles.map((file) => ({ profile: printable(name), file: printable(file) })))
  };
}

function chooseProfile(requested, { config, profiles }) {
  const names = profiles.map((profile) => profile.name);
  const chosen = requested ?? config.defaultProfile?.trim() ?? (names.length === 1 ? names[0] : null);
  if (!names.includes(chosen)) {
    throw new UsageError(
      `${chosen ? `The setup has no profile '${printable(chosen)}'` : "The setup does not say which profile to use"}. ` +
        `Add --profile with one of: ${names.join(", ")}.`
    );
  }
  return chosen;
}

async function assertLocalSourcesExist(profileName) {
  const { byId } = await loadUpstreamsConfig();
  const { effectiveSources } = await loadEffectiveProfileState(profileName);
  const missing = new Set();
  for (const { upstream: id } of effectiveSources.imports) {
    const folder = byId.get(id)?.path;
    if (folder && !(await fs.pathExists(folder))) {
      missing.add(`${printable(id)} (${printable(folder)})`);
    }
  }
  if (missing.size > 0) {
    throw new Error(
      "The setup is in place but not synced, because this computer does not have the folders of these sources: " +
        `${[...missing].join(", ")}. Copy them there, or change the path in '${UPSTREAMS_CONFIG_PATHS.local}'. Then run: skills-sync sync`
    );
  }
}

/**
 * Returns the profile to sync, or null when nothing was installed. `showSetup` prints what describeSetup found, and
 * `confirmInstall` asks about it and throws when the answer is no.
 */
export async function restoreWorkspace({ from, profile = null, yes = false, dryRun = false, showSetup, confirmInstall }) {
  const source = await locateSource(from);
  await assertWorkspaceIsEmpty(source);
  const staged = await prepareStagedDirectory(LOCAL_OVERRIDES_ROOT);
  let chosen;
  let config;
  try {
    const place = `'${maskUrlCredentials(source.repo ?? source.folder)}'`;
    logInfo(`Reading ${place}.`);
    await fetchSetup(source, staged);
    const setup = await readSetup(staged);
    config = setup.config;
    chosen = chooseProfile(profile === null ? null : assertProfileName(profile), setup);
    const description = describeSetup(setup.profiles);
    await showSetup(description, place);
    warnAboutPlainSecrets(Object.fromEntries(setup.profiles.map((item) => [item.name, item.mcpServers])), place);
    if (dryRun) {
      logInfo("Nothing was installed.");
      return null;
    }
    if (!yes && description.runs.length + description.servers.length + description.reads.length > 0) {
      await confirmInstall();
    }
    await commitStagedDirectory(LOCAL_OVERRIDES_ROOT);
  } finally {
    await discardStagedDirectory(LOCAL_OVERRIDES_ROOT);
  }

  await ensureGitFiles();
  if (config.defaultProfile !== chosen) {
    await writeJsonFile(CONFIG_PATH, { ...config, defaultProfile: chosen });
  }
  logInfo(`Installed the setup in '${LOCAL_OVERRIDES_ROOT}'. Default profile: ${chosen}.`);
  await assertLocalSourcesExist(chosen);
  return chosen;
}
