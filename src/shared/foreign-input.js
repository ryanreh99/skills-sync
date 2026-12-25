// Names, paths and text from a file that somebody else may have written, such as an exported profile or a
// cloned workspace. A name or path has to stay inside its own folder on every system, and text shown to
// the user must not be able to rewrite what is already on the screen.
import { UsageError } from "./errors.js";

// Windows opens a device for these names in any folder and with any ending, so `nul.json` is not a file.
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
const OWN_FOLDER_ENDING = /\.(?:next|previous)$/i;
const CONTROL_CHARACTER = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** Text as it may be printed: control and direction characters are spelled out instead of obeyed. */
export function printable(text) {
  return String(text ?? "").replace(CONTROL_CHARACTER, (character) => `\\u{${character.codePointAt(0).toString(16)}}`);
}

/** What stops one path segment from being an ordinary file name on Windows, or null. */
function findWindowsProblem(segment) {
  if (/[<>:"|?*\p{Cc}]/u.test(segment)) {
    return "it has a character that Windows does not allow in a file name";
  }
  if (/[. ]$/.test(segment)) {
    return "it ends with a dot or a space, which Windows drops";
  }
  return WINDOWS_DEVICE.test(segment) ? "Windows keeps that name for a device" : null;
}

function findProfileNameProblem(name) {
  if (name.length === 0) {
    return "it is empty";
  }
  if (/[\\/]/.test(name) || name === "." || name === "..") {
    return "it would lead to another folder";
  }
  return OWN_FOLDER_ENDING.test(name) ? "skills-sync uses that ending for its own folders" : findWindowsProblem(name);
}

/**
 * Returns the trimmed name. It names a file and a folder that may be restored on any system, so one rule holds on all.
 * A name that stands in a file is no mistake in the command, so whoever read it there passes Error.
 */
export function assertProfileName(rawName, ErrorType = UsageError) {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  const problem = findProfileNameProblem(name);
  if (problem) {
    throw new ErrorType(
      `Profile name '${printable(rawName)}' cannot be used: ${problem}. Use letters, digits, '-', '_' and '.', as in 'work'.`
    );
  }
  return name;
}

/** Returns the path, which has to be written with forward slashes and lead to somewhere below its folder. */
export function assertRelativePath(rawPath, label, platform = process.platform) {
  const problem =
    typeof rawPath !== "string" || rawPath.length === 0
      ? "it is empty"
      : rawPath.includes("\\") || rawPath.split("/").some((segment) => ["", ".", ".."].includes(segment))
        ? "it has to lead to a file below its own folder, written like 'folder/file.md'"
        : platform === "win32"
          ? rawPath.split("/").map(findWindowsProblem).find(Boolean)
          : null;
  if (problem) {
    throw new Error(`Path '${printable(rawPath)}' in ${label} cannot be used: ${problem}.`);
  }
  return rawPath;
}
