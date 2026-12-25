// The kinds of things a profile sends to agents. ENTITIES is the only list of them.
import { UsageError } from "../../shared/errors.js";
import { uniqueSorted } from "../../shared/text.js";

/**
 * - `name` is the kind as in `--entities`.
 * - `target` names the agent's path for it in the targets, and `runtime` its place in the generated runtime.
 * - `format` names the field of the agent's integration that says how the agent keeps it, or "unsupported".
 * - `bindingKinds` is what the record of a sync calls it: first the whole, then a single file of it.
 */
export const ENTITIES = [
  { name: "skills", target: "skillsDir", runtime: "skills", format: null, bindingKinds: ["dir"] },
  { name: "mcp", target: "mcpConfig", runtime: "config", format: "mcpKind", bindingKinds: ["config"] },
  { name: "commands", target: "commandsDir", runtime: "commands", format: "commandKind", bindingKinds: ["command-dir", "command-file"] },
  { name: "hooks", target: "hooksConfig", runtime: "hooks", format: "hookKind", bindingKinds: ["hook-config"] },
  { name: "instructions", target: "instructionsFile", runtime: null, format: "instructionsKind", bindingKinds: ["instructions-file"] }
];

export const ENTITY_NAMES = ENTITIES.map((entity) => entity.name);

export function isTakenByAgent({ format }, integration) {
  return !format || integration[format] !== "unsupported";
}

/** The kinds in text like "skills, mcp". None means all of them. */
export function parseEntityFilterOption(rawEntities) {
  const selected = uniqueSorted((rawEntities ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean));
  const invalid = selected.filter((name) => !ENTITY_NAMES.includes(name));
  if (invalid.length > 0) {
    throw new UsageError(`Invalid --entities value. Supported entities: ${ENTITY_NAMES.join(", ")}. Received: ${invalid.join(", ")}.`);
  }
  return selected;
}

export function entitySelectionIncludes(selectedEntities, entityName) {
  return !selectedEntities || selectedEntities.size === 0 || selectedEntities.has(entityName);
}

export function bindingSurfaceForKind(kind) {
  return ENTITIES.find((entity) => entity.bindingKinds.includes(kind))?.name ?? null;
}

export function bindingMatchesSelectedEntities(binding, selectedEntities) {
  return entitySelectionIncludes(selectedEntities, bindingSurfaceForKind(binding.kind));
}
