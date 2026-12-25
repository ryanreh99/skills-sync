// Copies MCP servers that an agent has of its own into the profile, for `agents drift --adopt` and `profile import-agent`.
// A server that the profile cannot hold in full is not copied, because the next sync would replace the complete one.
import fs from "fs-extra";
import path from "node:path";
import { listPlainSecrets } from "../../shared/mask-mcp-server.js";
import { sortObjectDeep, sortStrings } from "../../shared/text.js";
import { resolvePack, resolveProfile } from "./config.js";
import { SCHEMAS, assertJsonFileMatchesSchema, assertObjectMatchesSchema, writeJsonFile } from "./core.js";
import { explainNotAdoptable, resolveProfileServer, toProfileServer } from "./mcp-agent-format.js";
import { resolveAgentMcpConfigKind, toCanonicalManagedName } from "./mcp-config.js";

const signatureOf = (server) =>
  JSON.stringify(sortObjectDeep({ ...server, transport: server.transport ?? (server.url ? "http" : "stdio") }));

/** The servers that agents have and the profile does not, as `{ name, tool }`. */
export function listExtraMcpServers(drift) {
  return drift.agents.flatMap((agent) => agent.drift.mcpServers.extra.map((name) => ({ name, tool: agent.tool })));
}

/** Every agent's definition of the wanted servers, by server name, and those that cannot be copied in full. */
function collectCandidates({ drift, agents, names }) {
  const byName = new Map();
  const unresolved = [];
  for (const { name, tool } of listExtraMcpServers(drift).filter((extra) => names.includes(extra.name))) {
    const agent = agents.agents.find((item) => item.tool === tool);
    const server = agent?.inventory.mcpServers.find((item) => toCanonicalManagedName(item.name) === name);
    const reason = server
      ? explainNotAdoptable(resolveAgentMcpConfigKind({ id: tool }, agent.mcpConfigKind), server)
      : "server definition not found in detected inventory";
    if (reason) {
      unresolved.push({ name, tool, reason });
    } else {
      byName.set(name, [...(byName.get(name) ?? []), { tool, server: toProfileServer(server), preferences: server.preferences ?? [] }]);
    }
  }
  // Every agent gets what the profile has, so taking the name would replace the server that could not be copied.
  unresolved.forEach(({ name }) => byName.delete(name));
  return { byName, unresolved };
}

function chooseCandidate(name, candidates) {
  // Not every agent's config says how an address is reached, so the entry that does comes first.
  const [selected, ...others] = [...candidates].sort(
    (left, right) => Boolean(right.server.transport) - Boolean(left.server.transport) || left.tool.localeCompare(right.tool)
  );
  const signature = signatureOf(selected.server);
  const conflicts = others
    .filter((other) => signatureOf({ transport: selected.server.transport, ...other.server }) !== signature)
    .map((other) => ({ name, keptTool: selected.tool, ignoredTool: other.tool }));
  return { selected, conflicts };
}

/**
 * Copies the named MCP servers from the agents that have them into the profile. Servers are adopted
 * only by name: agents register servers of their own, and adopting one spreads it, and any secret in
 * it, to every other agent. `unresolved` names those that could not be copied in full and stay as they
 * are, `plainSecrets` where an added server holds a secret as text, and `leftInAgent` its settings that
 * only the agent it came from keeps.
 */
export async function adoptMcpServersIntoProfile({ profile, drift, agents, names }) {
  const extraNames = sortStrings(new Set(listExtraMcpServers(drift).map((extra) => extra.name)));
  const unknown = names.filter((name) => !extraNames.includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `No agent has an MCP server outside the profile named: ${unknown.join(", ")}. ` +
        `Available: ${extraNames.length > 0 ? extraNames.join(", ") : "none"}.`
    );
  }
  const { byName, unresolved } = collectCandidates({ drift, agents, names });
  const conflicts = [];
  const selectedByName = new Map();
  for (const [name, candidates] of byName) {
    const choice = chooseCandidate(name, candidates);
    selectedByName.set(name, choice.selected);
    conflicts.push(...choice.conflicts);
  }

  const added = [];
  const unchanged = [];
  if (selectedByName.size > 0) {
    const packRoot = await resolvePack((await resolveProfile(profile)).profile);
    const mcpPath = path.join(packRoot, "mcp", "servers.json");
    const document = (await fs.pathExists(mcpPath)) ? await assertJsonFileMatchesSchema(mcpPath, SCHEMAS.mcpServers) : { servers: {} };
    for (const name of sortStrings(selectedByName.keys())) {
      const { server } = selectedByName.get(name);
      if (!Object.hasOwn(document.servers, name)) {
        document.servers[name] = server;
        added.push(name);
      } else if (signatureOf(resolveProfileServer(document.servers[name])) === signatureOf(server)) {
        unchanged.push(name);
      } else {
        conflicts.push({ name, keptTool: "profile", ignoredTool: "detected-agents" });
      }
    }
    await assertObjectMatchesSchema(document, SCHEMAS.mcpServers, mcpPath);
    await writeJsonFile(mcpPath, document);
  }

  const describeAdded = (key, list) =>
    added
      .map((name) => ({ name, tool: selectedByName.get(name).tool, [key]: list(selectedByName.get(name)) }))
      .filter((item) => item[key].length > 0);
  return {
    added,
    unchanged,
    conflicts,
    unresolved,
    plainSecrets: describeAdded("places", ({ server }) => listPlainSecrets(server)),
    leftInAgent: describeAdded("fields", ({ preferences }) => preferences)
  };
}
