// Reads the instructions/ folders of a profile's packs and assembles the text that agents receive.
// A line `@file.md` that names a file in the pack is replaced by the file, because the path would break in
// an agent's own folder. A line that names a file outside the pack stays a line, for the agents that follow
// it, and that file is read only when the user has enabled its path for the agents that do not.
import crypto from "node:crypto";
import os from "node:os";
import fs from "fs-extra";
import path from "node:path";
import {
  SCHEMAS,
  assertJsonFileMatchesSchema,
  assertObjectMatchesSchema,
  isInsidePath,
  pathsEqual,
  writeJsonFile
} from "./core.js";
import { sortStrings, toPosixPath, uniqueSorted } from "../../shared/text.js";

export const INSTRUCTIONS_DIR_NAME = "instructions";
export const INSTRUCTIONS_FILE_NAME = "AGENTS.md";

const MARKDOWN_FILE = /^[^.].*\.md$/i; // Not hidden files: macOS leaves `._AGENTS.md` beside AGENTS.md.
const INCLUDE_LINE = /^ {0,3}@((?:\\ |\S)+\.md)\s*$/i; // `\ ` is a space in a path, as Claude Code writes it.
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/s;
const COMMENT_START = /^ {0,3}<!--/;

/** Every line of a Markdown text with its line break, and the path of a line that is only `@path.md`. */
export function* readMarkdownLines(text) {
  let fence = null;
  let inComment = false;
  for (const line of text.split(/(?<=\n)/)) {
    const [, marker, rest] = line.match(FENCE_LINE) ?? [];
    let include = null;
    if (fence) {
      if (marker?.startsWith(fence) && rest.trim() === "") {
        fence = null;
      }
    } else if (inComment || COMMENT_START.test(line)) {
      inComment = !line.includes("-->");
    } else if (marker && !(marker[0] === "`" && rest.includes("`"))) {
      fence = marker;
    } else {
      include = line.match(INCLUDE_LINE)?.[1] ?? null;
    }
    yield { line, include: include?.includes("://") ? null : include };
  }
}

function isRelativeInclude(include) {
  return !include.startsWith("~/") && !path.win32.isAbsolute(include);
}

/** The file an include names. Relative paths start at the folder of the file that has the line. */
export function resolveIncludePath(include, folder) {
  const plain = include.replaceAll("\\ ", " ");
  if (plain.startsWith("~/")) {
    return path.join(os.homedir(), plain.slice(2));
  }
  // `D:/notes.md` in a profile shared with Windows is a full path on every system, not a file in the pack.
  return isRelativeInclude(plain) || path.isAbsolute(plain) ? path.resolve(folder, plain) : path.resolve("/", plain);
}

/** How a line names this file: Claude Code reads neither backslash folders nor bare spaces. */
export function toIncludePath(filePath) {
  return toPosixPath(filePath).replaceAll(" ", "\\ ");
}

async function nullWhenMissing(operation) {
  try {
    return await operation;
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function getEnabledIncludesPath(packRoot) {
  return path.join(packRoot, INSTRUCTIONS_DIR_NAME, "includes.json");
}

/** Only .md files travel with an exported profile, so one from somebody else enables no path on this machine. */
async function loadEnabledIncludes(packRoot) {
  const settingsPath = getEnabledIncludesPath(packRoot);
  if (!(await fs.pathExists(settingsPath))) {
    return [];
  }
  return (await assertJsonFileMatchesSchema(settingsPath, SCHEMAS.instructionIncludes)).enabled;
}

/** Returns false when the pack already had the include in this state. */
export async function saveEnabledInclude(packRoot, include, enable) {
  const target = resolveIncludePath(include, packRoot);
  const before = await loadEnabledIncludes(packRoot);
  const others = before.filter((item) => !pathsEqual(resolveIncludePath(item, packRoot), target));
  if (enable === others.length < before.length) {
    return false;
  }
  const document = { schemaVersion: 1, enabled: uniqueSorted(enable ? [...others, include] : others) };
  await assertObjectMatchesSchema(document, SCHEMAS.instructionIncludes, getEnabledIncludesPath(packRoot));
  await writeJsonFile(getEnabledIncludesPath(packRoot), document);
  return true;
}

// Windows and macOS treat names that differ only in case as one file.
const nameKey = (name) => (process.platform === "linux" ? name : name.toLowerCase());

/** The .md files of one pack that have text. Subfolders are left for files that are only included. */
async function listInstructionFiles(packRoot) {
  const folder = path.join(packRoot, INSTRUCTIONS_DIR_NAME);
  const names = (await nullWhenMissing(fs.readdir(folder))) ?? [];
  const files = [];
  for (const name of sortStrings(names.filter((item) => MARKDOWN_FILE.test(item)))) {
    const filePath = path.join(folder, name);
    const stats = await nullWhenMissing(fs.stat(filePath));
    if (!stats?.isFile()) {
      continue;
    }
    const buffer = await fs.readFile(filePath);
    const text = buffer.toString("utf8").replace(/^\uFEFF/, "");
    if (text.trim() !== "") {
      files.push({ name, packRoot, path: filePath, realPath: await fs.realpath(filePath), buffer, text });
    }
  }
  return files;
}

async function assemble(files, { packRoots, realRoots, enabled, resolveInherited }) {
  const includes = [];
  const problems = [];
  const placed = [];
  const isInPack = (filePath) => packRoots.some((root) => isInsidePath(root, filePath));

  async function expandText(filePath, text, trail) {
    let output = "";
    let number = 0;
    for (const { line, include } of readMarkdownLines(text)) {
      number += 1;
      output += include === null ? line : await expandLine({ line, include, number, filePath }, trail);
    }
    return output;
  }

  async function expandLine({ line, include, number, filePath }, trail) {
    const target = resolveInherited(resolveIncludePath(include, path.dirname(filePath)), filePath);
    const inPack = isInPack(target);
    const lineBreak = line.slice(line.trimEnd().length);
    const fail = (problem) => {
      problems.push(`${filePath}:${number}: '@${include}' ${problem}`);
      return line;
    };
    const record = (writtenPath, isEnabled) =>
      includes.push({ file: filePath, line: number, path: writtenPath, target, inPack, enabled: isEnabled });

    if (!inPack && !enabled.some((item) => pathsEqual(item, target))) {
      if (!isRelativeInclude(include)) {
        record(include, false);
        return line;
      }
      if (isInPack(filePath)) {
        return fail("leaves the pack. To name a file outside the pack, write its full path, or one that starts with ~/.");
      }
      // A file outside the pack has the line. Its relative path is valid only beside that file.
      const fullPath = toIncludePath(target);
      record(fullPath, false);
      return `@${fullPath}${lineBreak}`;
    }

    const realPath = await nullWhenMissing(fs.realpath(target));
    if (realPath === null) {
      return fail(
        inPack
          ? "does not exist in the pack. Correct the line, or write the full path of a file outside the pack."
          : `does not exist. Correct the line, or run: skills-sync profile set-include "${include}" --disable`
      );
    }
    if (!(await fs.stat(realPath)).isFile()) {
      return fail("is not a file. Name one .md file.");
    }
    if (inPack && !realRoots.some((root) => isInsidePath(root, realPath))) {
      return fail("is a link to a file outside the pack. Write that file's full path, or put a copy in the pack.");
    }
    if (trail.some((item) => pathsEqual(item, realPath))) {
      return fail(`closes a circle: ${[...trail, realPath].map((item) => path.basename(item)).join(" > ")}. Remove one of these lines.`);
    }
    placed.push(realPath);
    record(include, !inPack);
    const text = (await fs.readFile(realPath, "utf8")).replace(/^\uFEFF/, "");
    return `${(await expandText(target, text, [...trail, realPath])).trimEnd()}${lineBreak}`;
  }

  const pieces = [];
  for (const file of files) {
    pieces.push({ file, text: await expandText(file.path, file.text, [file.realPath]) });
  }
  // A file that stands where another one includes it is not added a second time.
  const parts = pieces.filter(({ file }) => !placed.some((item) => pathsEqual(item, file.realPath)));
  const last = parts.length - 1;
  const content = last === 0 && parts[0].text === parts[0].file.text
    ? parts[0].file.buffer
    : Buffer.from(parts.map(({ text }, index) => (index < last ? text.trimEnd() : text)).join("\n\n"));
  return { content, parts: parts.map(({ file }) => file), includes, problems };
}

export function describeContent(content) {
  return { content, bytes: content.length, hash: crypto.createHash("sha256").update(content).digest("hex") };
}

/**
 * The instructions of a profile chain, ordered base-first. A child's file replaces its parent's file of the
 * same name and the parent's other files are inherited, as with skills, commands and hooks. Blank files count
 * as absent. `content` keeps the lines that name files outside the pack; `expanded.content` has the text of
 * the enabled ones instead. Lines that cannot be resolved are listed in `problems`, so that only the commands
 * that need the text stop.
 */
export async function resolveEffectiveInstructions(packRoots) {
  const roots = Array.isArray(packRoots) ? packRoots : [packRoots];
  const packFiles = (await Promise.all(roots.map(listInstructionFiles))).flat();
  if (packFiles.length === 0) {
    return null;
  }
  const byName = new Map(packFiles.map((file) => [nameKey(file.name), file]));
  const files = [...byName.values()].sort((left, right) => {
    const isFirst = (file) => nameKey(file.name) === nameKey(INSTRUCTIONS_FILE_NAME);
    return isFirst(right) - isFirst(left) || left.name.localeCompare(right.name);
  });
  const realRoots = (await Promise.all(roots.map((root) => nullWhenMissing(fs.realpath(root))))).filter(Boolean);
  const enabled = (await Promise.all(roots.map(async (root) =>
    (await loadEnabledIncludes(root)).map((item) => resolveIncludePath(item, root))
  ))).flat();
  // A parent's `@style.md` means the child's style.md when the child has replaced that file.
  const resolveInherited = (target, includedBy) => {
    const sibling = pathsEqual(path.dirname(target), path.dirname(includedBy))
      && packFiles.find((file) => pathsEqual(file.path, target));
    return sibling ? byName.get(nameKey(sibling.name)).path : target;
  };

  const context = { packRoots: [...roots, ...realRoots], realRoots, resolveInherited };
  const kept = await assemble(files, { ...context, enabled: [] });
  const usesEnabled = kept.includes.some((item) => enabled.some((target) => pathsEqual(target, item.target)));
  const full = usesEnabled ? await assemble(files, { ...context, enabled }) : kept;
  if (full.problems.length === 0 && full.content.toString("utf8").trim() === "") {
    return null;
  }
  const keptContent = describeContent(kept.content);
  return {
    sourcePath: files[0].path,
    packRoot: files[0].packRoot,
    ...keptContent,
    expanded: full === kept ? keptContent : describeContent(full.content),
    parts: full.parts.map((file) => ({ name: file.name, path: file.path, bytes: file.buffer.length })),
    includes: full.includes,
    problems: full.problems
  };
}
