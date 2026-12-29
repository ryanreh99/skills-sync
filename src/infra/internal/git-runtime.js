import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { CACHE_ROOT, isInsidePath, pathsEqual } from "./core.js";
import { maskUrlCredentials } from "../../shared/mask-mcp-server.js";

const execFileAsync = promisify(execFile);

// Files as they are in the repository, so a skill has the same bytes and the same hash on every system.
export const CLONE_SETTINGS = ["--config", "core.autocrlf=false"];

let gitCheck = null;

function normalizeGitRef(value) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function isMissingRemoteRefError(error) {
  const message = String(error?.message ?? "").toLowerCase();
  return (
    message.includes("couldn't find remote ref") ||
    message.includes("could not find remote ref") ||
    // The answer to a commit id the repository does not have.
    message.includes("not our ref")
  );
}

function createMissingRefError(ref, repo, hint = "") {
  const place = maskUrlCredentials(repo);
  return new Error(`Ref '${ref}' was not found in '${place}'. It was renamed or deleted, or it never existed. ${hint}`.trimEnd());
}

/**
 * True for the "main" recorded when nobody named a ref and the repository's default branch could not
 * be read. Only that guess may give way to the real default branch. Every other ref is one somebody
 * chose, and installing a different one in its place would go unnoticed.
 */
export function isAssumedDefaultRef(upstream, ref) {
  return ref === "main" && (normalizeGitRef(upstream.defaultRef) ?? "main") === "main";
}

function buildFallbackRefCandidates(requestedRef, detectedDefaultRef) {
  const candidates = [];
  const seen = new Set();

  const push = (value) => {
    const normalized = normalizeGitRef(value);
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    candidates.push(normalized);
  };

  push(detectedDefaultRef);
  if (requestedRef === "main") {
    push("master");
  }

  return candidates;
}

async function fetchSingleRefAndResolveCommit(repoPath, ref) {
  try {
    await runGit(["fetch", "--prune", "--", "origin", ref], { cwd: repoPath });
  } catch {
    await runGit(["fetch", "--prune", "--force", "--", "origin", ref], { cwd: repoPath });
  }

  return {
    ref,
    commit: await runGit(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], { cwd: repoPath })
  };
}

// Windows limits a path to 260 characters unless git is told otherwise, and stops a checkout halfway.
const GIT_OPTIONS = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];

// Git tells its hooks which repository they run for, through variables such as GIT_DIR. They would point every
// command here at that repository too, when a git hook runs skills-sync.
const REPOSITORY_VARIABLES = new Set(
  (
    "GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_DIR GIT_GRAFT_FILE GIT_IMPLICIT_WORK_TREE GIT_INDEX_FILE " +
    "GIT_NO_REPLACE_OBJECTS GIT_OBJECT_DIRECTORY GIT_PREFIX GIT_REPLACE_REF_BASE GIT_SHALLOW_FILE GIT_WORK_TREE"
  ).split(" ")
);

const listOwnEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !REPOSITORY_VARIABLES.has(name)));

/**
 * Repositories and refs come from files that may be somebody else's. Every command that takes one puts it
 * after `--`, because git would obey a name like `--upload-pack=<command>` as an option.
 */
export async function runGit(args, options = {}) {
  const { cwd = process.cwd(), allowFailure = false, env = {}, timeout = 0 } = options;
  try {
    const { stdout } = await execFileAsync("git", [...GIT_OPTIONS, ...args], {
      cwd,
      env: { ...listOwnEnvironment(), ...env },
      timeout,
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 16
    });
    return stdout.trim();
  } catch (error) {
    if (allowFailure) {
      return null;
    }
    const details = [error.message, error.stdout, error.stderr].filter(Boolean).join("\n").trim();
    throw new Error(maskUrlCredentials(`git ${args.join(" ")} failed: ${details}`));
  }
}

/** Throws when git does not run. It is asked once, and callers can start this early and wait for the answer later. */
export function ensureGitAvailable() {
  if (!gitCheck) {
    gitCheck = runGit(["--version"]);
    gitCheck.catch(() => {
      gitCheck = null; // A shell session can go on until git is installed.
    });
  }
  return gitCheck;
}

// Per-process memo of upstream cache state. Nothing in this process writes to
// an upstream clone's worktree except checkoutCommit, and a commit object never
// disappears once present, so both are safe to reuse until the clone is
// recreated (see ensureUpstreamClone). Without this, a sync re-ran
// `git checkout --force` and `git cat-file -e` once per selected skill.
const checkouts = new Map(); // The path of a clone -> the commit asked for last, and the promise of its files.
const availableCommits = new Set();
const verifiedCloneSources = new Map();

function forgetRepoState(repoPath) {
  checkouts.delete(repoPath);
  for (const key of availableCommits) {
    if (key.startsWith(`${repoPath}\0`)) {
      availableCommits.delete(key);
    }
  }
}

/** Ids are free text, so one like "../name" leads out of the cache, to a folder that is not ours. */
export function getUpstreamRepoPath(upstreamId) {
  const repoPath = path.join(CACHE_ROOT, upstreamId);
  if (!isInsidePath(CACHE_ROOT, repoPath) || pathsEqual(CACHE_ROOT, repoPath)) {
    throw new Error(`Upstream id '${upstreamId}' leads outside the upstream cache. Register it under another id.`);
  }
  return repoPath;
}

/**
 * Returns the cached clone of an upstream. Its folder is named after the upstream id, and an id can be
 * given to another repository, so a clone made from a different one is replaced.
 */
export async function ensureUpstreamClone(upstream) {
  const repoPath = getUpstreamRepoPath(upstream.id);
  const hasClone = await fs.pathExists(path.join(repoPath, ".git"));
  if (hasClone && verifiedCloneSources.get(repoPath) === upstream.repo) {
    return repoPath;
  }

  await ensureGitAvailable();
  const clonedFrom = hasClone
    ? await runGit(["config", "--local", "--get", "remote.origin.url"], { cwd: repoPath, allowFailure: true })
    : null;
  if (clonedFrom !== upstream.repo) {
    if (hasClone) {
      await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    forgetRepoState(repoPath);
    await fs.ensureDir(path.dirname(repoPath));
    await runGit(["clone", "--filter=blob:none", "--no-checkout", ...CLONE_SETTINGS, "--", upstream.repo, repoPath]);
  }
  verifiedCloneSources.set(repoPath, upstream.repo);
  return repoPath;
}

/** Whether a clone's own config names this address, once and in the plain form that git writes. Anything else is a no. */
function namesOrigin(config, repo) {
  const sections = (config ?? "").split(/^\s*(?=\[)/m).filter((section) => /^\[\s*(?:remote\b.*\borigin\b|include)/i.test(section));
  const addresses = sections.length === 1 ? [...sections[0].matchAll(/^\s*url\s*=\s*(.*?)\s*$/gim)] : [];
  return addresses.length === 1 && !/["#;]/.test(repo) && addresses[0][1] === repo.replaceAll("\\", "\\\\");
}

/**
 * Whether the cache holds a clone of this upstream with the files of `commit` checked out. It reads two small files, where
 * git would need a process for each question. Whatever it does not recognize is a no, and then git is asked.
 */
export async function hasCheckedOutClone(upstream, commit) {
  const repoPath = getUpstreamRepoPath(upstream.id);
  const [config, checkedOut] = await Promise.all(
    [path.join(repoPath, ".git", "config"), getCheckoutNotePath(repoPath)].map((file) => fs.readFile(file, "utf8").catch(() => null))
  );
  if (checkedOut !== commit || !namesOrigin(config, upstream.repo)) {
    return false;
  }
  verifiedCloneSources.set(repoPath, upstream.repo);
  availableCommits.add(`${repoPath}\0${commit}`);
  return true;
}

export async function fetchRefAndResolveCommit(repoPath, ref, options = {}) {
  const requestedRef = normalizeGitRef(ref);
  if (!requestedRef) {
    throw new Error("Git ref is required.");
  }

  try {
    return await fetchSingleRefAndResolveCommit(repoPath, requestedRef);
  } catch (error) {
    if (!isMissingRemoteRefError(error)) {
      throw error;
    }

    const repo = options.repo || "origin";
    const fallbackRefs = options.fallbackToDefault
      ? buildFallbackRefCandidates(requestedRef, await detectDefaultRefFromRepo(repo, { cwd: repoPath }))
      : [];

    for (const fallbackRef of fallbackRefs) {
      try {
        return await fetchSingleRefAndResolveCommit(repoPath, fallbackRef);
      } catch (fallbackError) {
        if (!isMissingRemoteRefError(fallbackError)) {
          throw fallbackError;
        }
      }
    }

    throw createMissingRefError(requestedRef, repo, options.missingRefHint);
  }
}

/**
 * Throws when the repository has no such ref, so that a wrong one is refused before it is recorded.
 * It fetches one commit into a temporary repository, which accepts exactly the branches, tags and
 * commit ids that a sync does. A repository that cannot be reached is left for the sync to report.
 */
export async function assertRefExists(repo, ref, { missingRefHint = "" } = {}) {
  await ensureGitAvailable();
  const probe = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-ref-"));
  try {
    await runGit(["init", "--bare"], { cwd: probe });
    await runGit(["fetch", "--depth=1", "--filter=tree:0", "--", repo, ref], { cwd: probe });
  } catch (error) {
    if (isMissingRemoteRefError(error)) {
      throw createMissingRefError(ref, repo, missingRefHint);
    }
  } finally {
    await fs.rm(probe, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const leadingRefLookups = new Map();

/**
 * Finds the longest branch or tag that a path such as `feature/x/skills/foo` starts with. One command
 * reads the same address more than once, so the repository is asked once and the answer is kept.
 */
export function findLeadingRef(repo, segments) {
  const key = `${repo}\0${segments.join("/")}`;
  if (!leadingRefLookups.has(key)) {
    leadingRefLookups.set(key, readLeadingRef(repo, segments));
  }
  return leadingRefLookups.get(key);
}

async function readLeadingRef(repo, segments) {
  const candidates = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  // Naming the refs keeps the answer small for repositories with many thousands of them.
  const patterns = candidates.flatMap((name) => [`refs/heads/${name}`, `refs/tags/${name}`]);
  const output = await runGit(["ls-remote", "--", repo, ...patterns], { allowFailure: true });
  const found = new Set((output ?? "").split(/\r?\n/).map((line) => line.split("\t")[1]?.replace(/^refs\/(?:heads|tags)\//, "")));
  return { isReadable: output !== null, ref: candidates.findLast((name) => found.has(name)) ?? null };
}

export async function ensureCommitAvailable(repoPath, commit) {
  const memoKey = `${repoPath}\0${commit}`;
  if (availableCommits.has(memoKey)) {
    return;
  }
  let available = await runGit(["cat-file", "-e", `${commit}^{commit}`], {
    cwd: repoPath,
    allowFailure: true
  });
  if (available !== null) {
    availableCommits.add(memoKey);
    return;
  }

  await runGit(["fetch", "--prune", "--", "origin", commit], { cwd: repoPath, allowFailure: true });
  available = await runGit(["cat-file", "-e", `${commit}^{commit}`], {
    cwd: repoPath,
    allowFailure: true
  });
  if (available === null) {
    throw new Error(`Commit '${commit}' is not available in upstream cache '${repoPath}'.`);
  }
  availableCommits.add(memoKey);
}

export async function getCommitObjectType(repoPath, commit, repoRelativePath) {
  // Git names the root tree `<commit>:`; `<commit>:.` is not a valid path.
  const gitPath = `${commit}:${repoRelativePath === "." ? "" : repoRelativePath}`;
  const exists = await runGit(["cat-file", "-e", gitPath], { cwd: repoPath, allowFailure: true });
  if (exists === null) {
    return null;
  }
  const type = await runGit(["cat-file", "-t", gitPath], { cwd: repoPath });
  return type;
}

async function readTextIfExists(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

const getCheckoutNotePath = (repoPath) => path.join(repoPath, ".git", "skills-sync-checkout");

/** Callers that want the same commit share one checkout, and one for another commit waits, as git allows one at a time. */
export function checkoutCommit(repoPath, commit, checkoutTracker = checkouts) {
  const latest = checkoutTracker.get(repoPath);
  if (latest?.commit === commit) {
    return latest.done;
  }
  const checkout = { commit, done: (latest?.done ?? Promise.resolve()).catch(() => {}).then(() => writeCheckout(repoPath, commit)) };
  checkoutTracker.set(repoPath, checkout);
  checkout.done.catch(() => {
    if (checkoutTracker.get(repoPath) === checkout) {
      checkoutTracker.delete(repoPath);
    }
  });
  return checkout.done;
}

async function writeCheckout(repoPath, commit) {
  // git can move HEAD and still fail to write every file, so HEAD does not prove that they are there.
  // Only this note does: it is removed before a checkout and written after one that succeeded. With it, a
  // command needs no git process, nor the index walk of a large upstream.
  const notePath = getCheckoutNotePath(repoPath);
  if ((await readTextIfExists(notePath)) !== commit) {
    await fs.rm(notePath, { force: true });
    await runGit(["checkout", "--force", commit], { cwd: repoPath });
    await fs.writeFile(notePath, commit, "utf8");
  }
}

export async function detectDefaultRefFromRepo(repo, options = {}) {
  const output = await runGit(["ls-remote", "--symref", "--", repo, "HEAD"], {
    cwd: options.cwd,
    allowFailure: true
  });
  if (typeof output !== "string" || output.trim().length === 0) {
    return null;
  }

  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    const branchMatch = line.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/);
    if (branchMatch?.[1]) {
      return branchMatch[1].trim();
    }

    const genericRefMatch = line.match(/^ref:\s+refs\/([^\s]+)\s+HEAD$/);
    if (genericRefMatch?.[1]) {
      return genericRefMatch[1].trim();
    }
  }

  return null;
}
