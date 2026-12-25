import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { CACHE_ROOT, isInsidePath, pathsEqual } from "./core.js";
import { maskUrlCredentials } from "../../shared/mask-mcp-server.js";

const execFileAsync = promisify(execFile);

// Files as they are in the repository, so a skill has the same bytes and the same hash on every system,
// and paths over 260 characters on Windows, which a skill deep in a repository reaches easily.
export const CLONE_SETTINGS = ["--config", "core.autocrlf=false", "--config", "core.longpaths=true"];

let checkedGitAvailability = false;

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

function createMissingRefError(ref, repo) {
  return new Error(`Ref '${ref}' was not found in '${maskUrlCredentials(repo)}'. It was renamed or deleted, or it never existed.`);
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

/**
 * Repositories and refs come from files that may be somebody else's. Every command that takes one puts it
 * after `--`, because git would obey a name like `--upload-pack=<command>` as an option.
 */
export async function runGit(args, options = {}) {
  const { cwd = process.cwd(), allowFailure = false } = options;
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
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

export async function ensureGitAvailable() {
  if (checkedGitAvailability) {
    return;
  }
  await runGit(["--version"]);
  checkedGitAvailability = true;
}

// Per-process memo of upstream cache state. Nothing in this process writes to
// an upstream clone's worktree except checkoutCommit, and a commit object never
// disappears once present, so both are safe to reuse until the clone is
// recreated (see ensureUpstreamClone). Without this, a sync re-ran
// `git checkout --force` and `git cat-file -e` once per selected skill.
const checkedOutCommitByRepo = new Map();
const availableCommits = new Set();
const verifiedCloneSources = new Map();

function forgetRepoState(repoPath) {
  checkedOutCommitByRepo.delete(repoPath);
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
  await ensureGitAvailable();
  const repoPath = getUpstreamRepoPath(upstream.id);
  const hasClone = await fs.pathExists(path.join(repoPath, ".git"));
  if (hasClone && verifiedCloneSources.get(repoPath) === upstream.repo) {
    return repoPath;
  }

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

    throw createMissingRefError(requestedRef, repo);
  }
}

/**
 * Throws when the repository has no such ref, so that a wrong one is refused before it is recorded.
 * It fetches one commit into a temporary repository, which accepts exactly the branches, tags and
 * commit ids that a sync does. A repository that cannot be reached is left for the sync to report.
 */
export async function assertRefExists(repo, ref) {
  await ensureGitAvailable();
  const probe = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-ref-"));
  try {
    await runGit(["init", "--bare"], { cwd: probe });
    await runGit(["fetch", "--depth=1", "--filter=tree:0", "--", repo, ref], { cwd: probe });
  } catch (error) {
    if (isMissingRemoteRefError(error)) {
      throw createMissingRefError(ref, repo);
    }
  } finally {
    await fs.rm(probe, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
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

export async function checkoutCommit(repoPath, commit, checkoutTracker = checkedOutCommitByRepo) {
  const existing = checkoutTracker.get(repoPath);
  if (existing && existing === commit) {
    return;
  }
  // A detached HEAD file holds the bare commit id. skills-sync owns the cache
  // worktree and only ever changes it here, so a matching HEAD means a previous
  // command already checked this commit out; skip the git process (and on
  // large upstreams, the index walk).
  const head = await fs.readFile(path.join(repoPath, ".git", "HEAD"), "utf8").catch(() => "");
  if (head.trim() !== commit) {
    await runGit(["checkout", "--force", commit], { cwd: repoPath });
  }
  checkoutTracker.set(repoPath, commit);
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
