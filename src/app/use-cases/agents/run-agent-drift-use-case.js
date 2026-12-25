import { applyBindings } from "../../../infra/internal/bindings.js";
import { buildAgentDrift } from "../../../infra/internal/agent-drift.js";
import { collectAgentInventories } from "../../../infra/internal/agent-inventory.js";
import { buildProfile } from "../../../infra/internal/build.js";
import { entitySelectionIncludes, parseEntityFilterOption } from "../../../infra/internal/entity-surfaces.js";
import { adoptMcpServersIntoProfile } from "../../../infra/internal/mcp-adoption.js";

/**
 * `agents drift`: compares the agents with the profile and, unless it is a dry run, syncs and compares again. The servers
 * named in `adopt` go into the profile first, and `onAdopted` hears about them before the sync reports its own steps.
 */
export async function runAgentDriftUseCase({ profile, dryRun = false, adopt = [], entities, quiet = false, onAdopted }) {
  const names = [...new Set(adopt.map((name) => String(name).trim()).filter(Boolean))];
  if (dryRun && names.length > 0) {
    throw new Error("--adopt changes the profile and cannot be combined with --dry-run.");
  }
  const drift = await buildAgentDrift({ profile, entities });
  if (dryRun) {
    return drift;
  }
  if (names.length > 0 && entitySelectionIncludes(new Set(parseEntityFilterOption(entities)), "mcp")) {
    const agents = await collectAgentInventories();
    onAdopted(await adoptMcpServersIntoProfile({ profile: drift.profile, drift, agents, names }), drift.profile);
  }
  await buildProfile(drift.profile, { lockMode: "write", quiet });
  await applyBindings(drift.profile, { dryRun: false, quiet, entities });
  return buildAgentDrift({ profile: drift.profile, entities });
}
