import fs from "fs-extra";
import path from "node:path";
import { expandUserPath, logWarn, sha256Text, stableJsonStringify } from "./core.js";
import { findLeadingRef } from "./git-runtime.js";

// Turns what a user types or pastes as a source (a folder, owner/repo, a git or web address) into one
// descriptor. A pasted folder address does not say where its branch ends, so this module finds out.

// Git cannot hold a branch `main` next to one named `main/x`, so these never need asking about.
const WHOLE_BRANCH_NAMES = new Set(["main", "master", "HEAD"]);
const COMMIT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function sanitizeIdFragment(value) {
  const normalized = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return normalized || "source";
}

export function normalizeSelectionPath(rawPath, label = "path") {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  const normalized = rawPath.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (normalized === ".") {
    return ".";
  }
  if (normalized.length === 0) {
    throw new Error(`${label} must not be empty.`);
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === "..") {
      throw new Error(`Invalid ${label} '${rawPath}'.`);
    }
  }
  return parts.join("/");
}

export function normalizeOptionalRoot(rawRoot) {
  if (typeof rawRoot !== "string" || rawRoot.trim().length === 0) {
    return null;
  }
  return normalizeSelectionPath(rawRoot, "root");
}

function looksLikeFilesystemPath(source) {
  if (typeof source !== "string") {
    return false;
  }
  return (
    source.startsWith(".") ||
    source.startsWith("~") ||
    source.startsWith("/") ||
    source.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(source)
  );
}

function looksLikeGitHubShorthand(source) {
  if (typeof source !== "string") {
    return false;
  }
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source.trim());
}

function parseScpLikeGitSource(source) {
  const match = String(source ?? "").match(/^[^@]+@([^:]+):(.+)$/);
  if (!match) {
    return null;
  }
  return {
    host: match[1].toLowerCase(),
    repoPath: match[2].replace(/\.git$/i, ""),
    repo: source.trim()
  };
}

// An address spells `#` in a branch name, or a space in a folder name, as %23 and %20.
function decodeTreePath(segments) {
  const text = segments.join("/");
  try {
    return decodeURIComponent(text).split("/").filter(Boolean);
  } catch {
    return segments; // A stray % is not an escape, so the text already is the name.
  }
}

function parseGitHostUrl(source) {
  const text = String(source ?? "").trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return null;
  }

  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }

  const host = (url.hostname || "").toLowerCase();
  const pathname = url.pathname.replace(/^\/+/, "");
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length < 2) {
    return {
      host,
      repo: text,
      repoPath: pathname.replace(/\.git$/i, "")
    };
  }

  if (host === "github.com") {
    const [owner, repoName, marker, ...treePath] = segments;
    if (marker === "tree" || marker === "blob") {
      return {
        host,
        repo: `${url.protocol}//${host}/${owner}/${repoName.replace(/\.git$/i, "")}.git`,
        repoPath: `${owner}/${repoName.replace(/\.git$/i, "")}`,
        treePath: decodeTreePath(treePath)
      };
    }
    return {
      host,
      repo: `${url.protocol}//${host}/${owner}/${repoName.replace(/\.git$/i, "")}.git`,
      repoPath: `${owner}/${repoName.replace(/\.git$/i, "")}`
    };
  }

  if (host === "gitlab.com") {
    const treeIndex = segments.findIndex((item) => item === "-");
    if (treeIndex >= 2 && segments[treeIndex + 1] === "tree") {
      const repoSegments = segments.slice(0, treeIndex);
      return {
        host,
        repo: `${url.protocol}//${host}/${repoSegments.join("/")}.git`,
        repoPath: repoSegments.join("/"),
        treePath: decodeTreePath(segments.slice(treeIndex + 2))
      };
    }
  }

  return {
    host,
    repo: text,
    repoPath: pathname.replace(/\.git$/i, "")
  };
}

function parseGitSource(source) {
  if (looksLikeGitHubShorthand(source)) {
    const [owner, repo] = source.trim().split("/");
    return {
      host: "github.com",
      repo: `https://github.com/${owner}/${repo}.git`,
      repoPath: `${owner}/${repo}`
    };
  }

  return parseGitHostUrl(source) ?? parseScpLikeGitSource(source) ?? null;
}

/** Splits `<ref>/<folder>`, the end of a pasted folder address, after `refLength` segments. */
function splitTreePath(treePath, refLength = 1) {
  const folder = treePath.slice(refLength);
  return {
    root: folder.length > 0 ? normalizeSelectionPath(folder.join("/"), "root") : null,
    defaultRef: treePath.slice(0, refLength).join("/") || null
  };
}

function hasUnclearRef(treePath) {
  return treePath.length > 1 && !WHOLE_BRANCH_NAMES.has(treePath[0]) && !COMMIT_ID_PATTERN.test(treePath[0]);
}

/** Finds where the ref in a pasted folder address ends. The first segment is the ref when nothing says more. */
async function resolveTreePath({ repo, treePath = [] }, requestedRef) {
  if (requestedRef && `${treePath.join("/")}/`.startsWith(`${requestedRef}/`)) {
    return splitTreePath(treePath, requestedRef.split("/").length);
  }
  if (!hasUnclearRef(treePath)) {
    return splitTreePath(treePath);
  }
  const { isReadable, ref } = await findLeadingRef(repo, treePath);
  const split = splitTreePath(treePath, ref ? ref.split("/").length : 1);
  if (!isReadable) {
    logWarn(
      `Could not read the branches of ${repo}, so '${split.defaultRef}' is taken as the branch and '${split.root}' as the folder. ` +
        "If the branch name has slashes, name both with --ref (--default-ref for 'upstream add') and --root."
    );
  }
  return split;
}

/** What to try when `ref` does not exist and was only the first segment of a pasted folder address, else "". */
export function suggestLongerRef(originalInput, ref) {
  const treePath = parseGitSource(String(originalInput ?? ""))?.treePath ?? [];
  return treePath.length > 1 && treePath[0] === ref
    ? "If the branch name in the address has slashes, pass the branch with --ref and the folder with --root or --path."
    : "";
}

export function inferUpstreamIdFromSourceDescriptor(descriptor) {
  if (descriptor.provider === "local-path") {
    return sanitizeIdFragment(path.basename(descriptor.path || "local-skill"));
  }

  const repoPath = String(descriptor.repoPath || "").replace(/\.git$/i, "");
  const segments = repoPath.split("/").filter(Boolean);
  if (descriptor.host === "github.com" && segments.length >= 2) {
    return `${sanitizeIdFragment(segments[segments.length - 2])}_${sanitizeIdFragment(segments[segments.length - 1])}`;
  }
  return sanitizeIdFragment(segments[segments.length - 1] || "upstream");
}

export function getNormalizedSourceDescriptor(descriptor) {
  const provider = descriptor?.provider === "local-path" ? "local-path" : "git";
  const normalized = {
    provider,
    ...(provider === "git"
      ? {
          repo: String(descriptor?.repo ?? "").trim(),
          host: descriptor?.host ? String(descriptor.host).trim() : null,
          repoPath: descriptor?.repoPath ? String(descriptor.repoPath).trim() : null
        }
      : {
          path: String(descriptor?.path ?? "").trim()
        }),
    root: descriptor?.root ? normalizeSelectionPath(descriptor.root, "root") : null
  };

  if (provider === "git" && descriptor?.defaultRef) {
    normalized.defaultRef = String(descriptor.defaultRef).trim();
  }
  return normalized;
}

export function createSourceIdentity(descriptor) {
  return `sha256:${sha256Text(stableJsonStringify(getNormalizedSourceDescriptor(descriptor)))}`;
}

export async function normalizeSourceInput(source, options = {}) {
  const originalInput = String(source ?? "").trim();
  if (originalInput.length === 0) {
    throw new Error("Source locator is required.");
  }

  const requestedProvider = String(options.provider || "auto").trim().toLowerCase();
  const requestedRoot = normalizeOptionalRoot(options.root);

  if (!["auto", "git", "local-path"].includes(requestedProvider)) {
    throw new Error(`Unsupported provider '${requestedProvider}'.`);
  }

  const absolutePath = path.resolve(expandUserPath(originalInput));
  const pathExists = await fs.pathExists(absolutePath);
  if (requestedProvider === "git" && pathExists) {
    const descriptor = {
      provider: "git",
      type: "git",
      originalInput,
      repo: absolutePath,
      repoPath: path.basename(absolutePath),
      root: requestedRoot,
      defaultRef: options.defaultRef ?? null,
      displayName: path.basename(absolutePath),
      host: "local"
    };
    return {
      ...descriptor,
      sourceIdentity: createSourceIdentity(descriptor)
    };
  }
  if (requestedProvider === "local-path" || (requestedProvider === "auto" && (looksLikeFilesystemPath(originalInput) || pathExists))) {
    if (!pathExists) {
      throw new Error(`Local source path '${originalInput}' was not found.`);
    }
    const descriptor = {
      provider: "local-path",
      type: "local-path",
      originalInput,
      path: absolutePath,
      root: requestedRoot,
      defaultRef: null,
      displayName: path.basename(absolutePath),
      host: null,
      repoPath: null
    };
    return {
      ...descriptor,
      sourceIdentity: createSourceIdentity(descriptor)
    };
  }

  const parsedGit = parseGitSource(originalInput);
  if (!parsedGit) {
    throw new Error(`Could not normalize source '${originalInput}'.`);
  }

  const { root, defaultRef } = await resolveTreePath(parsedGit, options.defaultRef);
  const descriptor = {
    provider: "git",
    type: "git",
    originalInput,
    repo: parsedGit.repo,
    repoPath: parsedGit.repoPath,
    root: requestedRoot ?? root,
    defaultRef: options.defaultRef ?? defaultRef,
    displayName: parsedGit.repoPath?.split("/").filter(Boolean).at(-1) ?? originalInput,
    host: parsedGit.host
  };
  return {
    ...descriptor,
    sourceIdentity: createSourceIdentity(descriptor)
  };
}
