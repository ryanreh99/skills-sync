// Codex skips a hook until the user has trusted it, and skips it again after it changed, without a word in the
// chat. This finds the managed hooks that Codex skips, from the same two files and by the same rule as Codex
// (codex-rs/hooks/src/engine/discovery.rs): config.toml keeps the hash of each hook that was trusted.
import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { readCodexHookStates } from "./codex-toml.js";
import { readJsonFile } from "./core.js";

const EVENTS_WITHOUT_MATCHER = new Set(["PreModelRequest", "PostModelRequest", "UserPromptSubmit", "Stop", "Interrupt"]);

const REASONS = Object.freeze({
  untrusted: "you have not trusted it yet",
  changed: "it changed after you trusted it",
  off: "it is turned off in Codex"
});

/** PreToolUse -> pre_tool_use */
const toEventLabel = (event) => event.replace(/(?!^)([A-Z])/g, "_$1").toLowerCase();

function toTimeout(event, timeout) {
  return event === "SessionEnd" ? Math.min(Math.max(timeout ?? 1, 1), 3) : Math.max(timeout ?? 600, 1);
}

/** The hash of a hook as skills-sync writes it: a command with a timeout and `async`. The keys are in sorted order. */
export function hashCodexHook(event, matcher, hook) {
  const identity = {
    event_name: toEventLabel(event),
    hooks: [{ async: hook.async === true, command: hook.command, timeout: toTimeout(event, hook.timeout), type: "command" }],
    ...(matcher && !EVENTS_WITHOUT_MATCHER.has(event) ? { matcher } : {})
  };
  return `sha256:${crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

// Codex and skills-sync can spell the same Windows path in different ways.
const toComparableKey = (key) => (process.platform === "win32" ? key.replaceAll("\\", "/").toLowerCase() : key);

/** @returns {Promise<{ event: string, matcher: string | null, reason: string }[]>} the managed hooks that Codex skips. */
export async function listSkippedCodexHooks(binding) {
  const managedKeys = new Set(binding.managedKeys ?? []);
  if (managedKeys.size === 0 || !(await fs.pathExists(binding.targetPath))) {
    return [];
  }
  const configPath = path.join(path.dirname(binding.targetPath), "config.toml");
  const config = (await fs.pathExists(configPath)) ? await fs.readFile(configPath, "utf8") : "";
  const states = new Map(
    Object.entries(await readCodexHookStates(config, configPath)).map(([key, state]) => [toComparableKey(key.trim()), state])
  );
  const skipped = [];
  for (const [event, groups] of Object.entries((await readJsonFile(binding.targetPath)).hooks ?? {})) {
    for (const [groupIndex, group] of (Array.isArray(groups) ? groups : []).entries()) {
      const matcher = typeof group?.matcher === "string" && group.matcher.trim() ? group.matcher.trim() : null;
      if (!managedKeys.has(`${event}::${matcher ?? ""}`)) {
        continue;
      }
      for (const [index, hook] of (group.hooks ?? []).entries()) {
        const state = states.get(toComparableKey(`${binding.targetPath}:${toEventLabel(event)}:${groupIndex}:${index}`));
        const isTrusted = state?.trusted_hash === hashCodexHook(event, matcher, hook);
        if (isTrusted && state.enabled !== false) {
          continue;
        }
        const reason = isTrusted ? REASONS.off : state?.trusted_hash ? REASONS.changed : REASONS.untrusted;
        skipped.push({ event, matcher, reason });
      }
    }
  }
  return skipped;
}

/** The warning for `sync` and `doctor`, or null. A file that cannot be read is reported by other checks. */
export async function describeSkippedCodexHooks(bindings) {
  const binding = (bindings ?? []).find((item) => item.tool === "codex" && item.kind === "hook-config");
  const skipped = binding ? await listSkippedCodexHooks(binding).catch(() => []) : [];
  if (skipped.length === 0) {
    return null;
  }
  const lines = skipped.map(({ event, matcher, reason }) => `${event}${matcher ? ` (${matcher})` : ""}, because ${reason}`);
  return `Codex does not run ${skipped.length > 1 ? "these hooks" : "this hook"}: ${lines.join("; ")}. In the Codex CLI, type /hooks to review and trust ${skipped.length > 1 ? "them" : "it"}.`;
}
