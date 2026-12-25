// Turns the text of a command-line option into the value a command works with, and rejects what cannot be one.
import fs from "node:fs";
import path from "node:path";
import { normalizeOptionalText } from "../../shared/text.js";

export function parseFormatOption(rawFormat) {
  const format = (rawFormat || "text").toLowerCase();
  if (format !== "text" && format !== "json") {
    throw new Error("Invalid --format value. Use text or json.");
  }
  return format;
}

export function parseDetailOption(rawDetail) {
  const detail = (rawDetail || "concise").toLowerCase();
  if (detail !== "concise" && detail !== "full") {
    throw new Error("Invalid --detail value. Use concise or full.");
  }
  return detail;
}

export function collectOptionValues(value, previous) {
  if (Array.isArray(previous)) {
    return [...previous, value];
  }
  return [value];
}

export function resolveMcpArgsOption({ args, arg }) {
  const variadicArgs = Array.isArray(args) ? args : [];
  const repeatedArgs = Array.isArray(arg) ? arg : [];
  if (variadicArgs.length > 0 && repeatedArgs.length > 0) {
    throw new Error("Use either --args or repeated --arg, not both.");
  }
  if (repeatedArgs.length > 0) {
    return repeatedArgs;
  }
  return variadicArgs;
}

export function resolveBodyOption({ body, bodyFile }) {
  const normalizedBody = normalizeOptionalText(body);
  const normalizedBodyFile = normalizeOptionalText(bodyFile);
  if (normalizedBody && normalizedBodyFile) {
    throw new Error("Use either --body or --body-file, not both.");
  }
  if (normalizedBodyFile) {
    return fs.readFileSync(path.resolve(normalizedBodyFile), "utf8");
  }
  if (normalizedBody) {
    return normalizedBody;
  }
  throw new Error("Command body is required. Use --body or --body-file.");
}
