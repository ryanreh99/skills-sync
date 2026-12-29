// The backup file that `workspace backup` turns on: the workspace as one manifest, written again after a sync
// when something in it changed. With `push`, the file is in a git repository, and is committed and pushed there.
// The sync is complete by then, so a backup that fails is a warning.
import fs from "fs-extra";
import path from "node:path";
import { planComputerSettings, readComputerSettings } from "./computer-settings.js";
import { LOCAL_OVERRIDES_ROOT, isInsidePath, logInfo, logWarn } from "./core.js";
import { listPlainSecrets, warnAboutPlainSecrets } from "./exposed-values.js";
import { writeFileAtomic } from "./atomic-file.js";
import { runGit } from "./git-runtime.js";
import { runUndoable } from "./undo-log.js";
import { withSyncLock } from "./sync-lock.js";
import { buildCheckedManifest, listManifestServers } from "./workspace-manifest.js";
import { UsageError } from "../../shared/errors.js";

const COMMIT_MESSAGE = "skills-sync: update the backup";
const PUSH_TIMEOUT_MS = 30_000;

/** Set while the backup is committed, so that a git hook which runs `sync` can tell it from other commits. */
const HOOK_ENV = Object.freeze({ SKILLS_SYNC_BACKUP: "1", GIT_TERMINAL_PROMPT: "0" });

/** Git can check the file out with Windows line endings, which are no change. */
const hasContent = async (filePath, content) =>
  (await fs.pathExists(filePath)) && (await fs.readFile(filePath, "utf8")).replaceAll("\r\n", "\n") === content;

/** Returns whether the file changed. */
async function writeBackup({ path: filePath, push }) {
  const manifest = await buildCheckedManifest({ includeLock: true });
  const content = `${JSON.stringify(manifest, null, 2)}\n`;
  const servers = listManifestServers(manifest);
  const secrets = listPlainSecrets(servers);
  if (push && secrets.length > 0) {
    throw new Error(
      `these MCP servers have what looks like a plain secret, which would be pushed: ${secrets.join(", ")}. ` +
        "Write ${NAME} for the value, and set that environment variable"
    );
  }
  if (await hasContent(filePath, content)) {
    return false;
  }
  await writeFileAtomic(filePath, content);
  warnAboutPlainSecrets(servers, `'${filePath}'`);
  return true;
}

/**
 * Whether git has the file as it is and has pushed it: on a branch with a remote one, with nothing ahead and nothing to say
 * about the file. That takes one process. Every other answer is a no, and pushBackup then finds out what is the matter.
 */
async function isPushed(git, file) {
  const status = await git(["status", "--porcelain=v2", "--branch", "--ignored", "--", file], { allowFailure: true });
  const lines = (status ?? "").split(/\r?\n/);
  return lines.every((line) => line.startsWith("# ")) && lines.some((line) => /^# branch\.ab \+0 -\d+$/.test(line));
}

/** Commits only the backup file, whatever else is changed or staged there, and pushes the branch when that commit is not pushed yet. */
async function pushBackup(filePath) {
  const cwd = path.dirname(filePath);
  const file = path.basename(filePath);
  const git = (args, options = {}) => runGit(args, { cwd, env: HOOK_ENV, ...options });
  if (await isPushed(git, file)) {
    return false;
  }
  if ((await git(["symbolic-ref", "-q", "HEAD"], { allowFailure: true })) === null) {
    throw new Error("its repository is not on a branch right now, for example because of a rebase. The next sync tries again");
  }
  if ((await git(["check-ignore", "--", file], { allowFailure: true })) !== null) {
    throw new Error("git ignores the file there, so it cannot be committed");
  }
  if ((await git(["status", "--porcelain", "--", file])) !== "") {
    await git(["add", "--", file]);
    await git(["commit", "--quiet", "-m", COMMIT_MESSAGE, "--", file]);
  }
  const upstream = await git(["rev-parse", "--abbrev-ref", "@{upstream}"], { allowFailure: true });
  if (upstream === null) {
    throw new Error("it is committed, but its branch has no remote branch to push to. Run 'git push -u origin <branch>' there once");
  }
  if ((await git(["rev-list", "--max-count=1", "@{upstream}..HEAD", "--", file])) === "") {
    return false;
  }
  await git(["push", "--quiet"], { timeout: PUSH_TIMEOUT_MS });
  return true;
}

async function backUp(backup) {
  const written = await writeBackup(backup);
  const pushed = backup.push && (await pushBackup(backup.path));
  if (written || pushed) {
    logInfo(`Backup updated${pushed ? " and pushed" : ""}: ${backup.path}`);
  }
}

/** Runs after a sync. */
export async function updateBackup() {
  try {
    const { backup } = await readComputerSettings();
    if (backup) {
      await backUp(backup);
    }
  } catch (error) {
    logWarn(`The backup is not up to date: ${error.message}.`);
  }
}

const saveBackupSetting = (backup) =>
  withSyncLock(() => runUndoable(async (make) => make([planComputerSettings({ ...(await readComputerSettings()), backup })])));

/** `workspace backup`: turns the backup on or off, or says what it is. */
export async function cmdWorkspaceBackup({ output = null, push = false, off = false } = {}) {
  if (off && (output || push)) {
    throw new UsageError("--off turns the backup off, so it cannot be combined with --output or --push.");
  }
  const { backup: current } = await readComputerSettings();
  if (off) {
    await saveBackupSetting(null);
    logInfo(current ? `Backup turned off. The file stays: ${current.path}` : "There is no backup to turn off.");
    return;
  }
  if (!output && !push) {
    logInfo(
      current
        ? `Every sync updates the backup ${current.path}${current.push ? ", and commits and pushes it" : ""}.`
        : "No backup is kept. Turn one on with 'workspace backup --output <file>'."
    );
    return;
  }
  const filePath = output ? path.resolve(output) : current?.path;
  if (!filePath) {
    throw new UsageError("Name the backup file with --output <file>.");
  }
  if (await fs.stat(filePath).then((stats) => stats.isDirectory(), () => false)) {
    throw new UsageError(`${filePath} is a folder. Name a file in it, such as ${path.join(filePath, "skills-sync.manifest.json")}.`);
  }
  if (isInsidePath(LOCAL_OVERRIDES_ROOT, filePath)) {
    throw new UsageError("The backup has to be outside the workspace, or it would be lost together with it.");
  }
  const backup = { path: filePath, push };
  if (push && (await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: path.dirname(filePath), allowFailure: true })) !== "true") {
    throw new UsageError(`${path.dirname(filePath)} is not in a git repository, so --push cannot work there.`);
  }
  await backUp(backup); // Before it is saved, so a backup that cannot work is not turned on.
  await saveBackupSetting(backup);
  logInfo(`From now on, every sync updates ${filePath}${push ? ", and commits and pushes it" : ""}. Turn that off with 'workspace backup --off'.`);
}
