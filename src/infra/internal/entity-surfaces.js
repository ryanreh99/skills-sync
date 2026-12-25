// The kinds of things a profile sends to agents, as `--entities` names them, and what the record of a sync calls each.
import { UsageError } from "../../shared/errors.js";
import { uniqueSorted } from "../../shared/text.js";

const BINDING_KINDS = {
  skills: ["dir"],
  mcp: ["config"],
  commands: ["command-dir", "command-file"],
  hooks: ["hook-config"],
  instructions: ["instructions-file"]
};

export const ENTITY_NAMES = Object.keys(BINDING_KINDS);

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

export function bindingMatchesSelectedEntities(binding, selectedEntities) {
  return entitySelectionIncludes(selectedEntities, ENTITY_NAMES.find((name) => BINDING_KINDS[name].includes(binding.kind)));
}
