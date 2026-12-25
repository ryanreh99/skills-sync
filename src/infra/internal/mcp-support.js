// Checks the MCP features that a profile's servers need against what the agent's integration file declares.
import { listReferences } from "../../shared/env-references.js";
import { uniqueSorted } from "../../shared/text.js";

/** What one server needs, named as below `support.mcp` in an integration file. */
function listNeeds({ url, transport, headers = {}, args = [], env = {} }) {
  if (url) {
    return [
      "config.url",
      transport === "sse" ? "transports.sse" : "transports.streamableHttp",
      ...Object.values(headers).map((value) => (listReferences(value).length > 0 ? "auth.envHeaders" : "auth.staticHeaders"))
    ];
  }
  return [
    "config.command",
    "transports.stdio",
    ...(args.length > 0 ? ["config.args"] : []),
    ...(Object.keys(env).length > 0 ? ["config.env"] : [])
  ];
}

export function assertAgentSupportsMcp(agent, { canonicalMcp, configKind }) {
  const support = agent.support.mcp;
  const servers = Object.values(canonicalMcp.mcpServers);
  const needs = [
    ...servers.flatMap((server) => ["capabilities.tools", ...listNeeds(server)]),
    ...(configKind === "toml-managed-block" ? ["config.managedBlock"] : [])
  ];
  const missing = uniqueSorted(needs).filter((need) => {
    const [group, feature] = need.split(".");
    return !support[group][feature];
  });
  if (configKind === "toml-managed-block" && support.config.mergeStrategy !== "managed-block") {
    missing.push("config.mergeStrategy=managed-block");
  }
  if (missing.length > 0) {
    throw new Error(
      `Agent '${agent.id}' does not support the required MCP features: ${missing.map((need) => `support.mcp.${need}`).join(", ")}.`
    );
  }
}
