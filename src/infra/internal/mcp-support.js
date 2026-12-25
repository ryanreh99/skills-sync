// Which MCP features a profile's servers need, checked against what each agent's integration file declares.
import {
  getMcpMergeStrategy,
  supportsMcpAdvanced,
  supportsMcpAuth,
  supportsMcpCapability,
  supportsMcpConfigField,
  supportsMcpTransport
} from "./agent-registry.js";
import { listReferences } from "../../shared/env-references.js";

const MERGE_STRATEGIES = new Set(["replace", "merge", "managed-block", "cli-managed"]);

/** Every feature group of `support.mcp` in an integration file, with the check that reads it. */
const SUPPORT_GROUPS = Object.freeze({
  transports: { isSupported: supportsMcpTransport, keys: ["stdio", "streamableHttp", "sse"] },
  auth: { isSupported: supportsMcpAuth, keys: ["oauth", "bearerToken", "staticHeaders", "envHeaders", "providerAuth"] },
  capabilities: { isSupported: supportsMcpCapability, keys: ["tools", "resources", "prompts"] },
  advanced: { isSupported: supportsMcpAdvanced, keys: ["sampling", "roots", "elicitation"] },
  config: {
    isSupported: supportsMcpConfigField,
    keys: [
      "command",
      "args",
      "env",
      "cwd",
      "url",
      "envFile",
      "enabled",
      "required",
      "startupTimeout",
      "toolTimeout",
      "enabledTools",
      "disabledTools",
      "scopes",
      "managedBlock"
    ]
  }
});

function normalizeRequirements(requirements) {
  const normalized = Object.fromEntries(
    Object.entries(SUPPORT_GROUPS).map(([group, { keys }]) => [
      group,
      Object.fromEntries(keys.map((key) => [key, requirements?.[group]?.[key] === true]))
    ])
  );
  const mergeStrategy = requirements?.config?.mergeStrategy;
  normalized.config.mergeStrategy = MERGE_STRATEGIES.has(mergeStrategy) ? mergeStrategy : null;
  return normalized;
}

export function summarizeRequiredMcpSupport(canonicalMcp, { configKind = null } = {}) {
  const requirements = normalizeRequirements({});
  const { transports, auth, capabilities, config } = requirements;
  for (const server of Object.values(canonicalMcp?.mcpServers ?? {})) {
    capabilities.tools = true;
    if (typeof server?.url === "string" && server.url.trim().length > 0) {
      config.url = true;
      transports[
        String(server.transport ?? "")
          .trim()
          .toLowerCase() === "sse"
          ? "sse"
          : "streamableHttp"
      ] = true;
      for (const value of Object.values(server.headers ?? {})) {
        auth[listReferences(value).length > 0 ? "envHeaders" : "staticHeaders"] = true;
      }
      continue;
    }
    transports.stdio = true;
    config.command = true;
    config.args ||= (server?.args ?? []).length > 0;
    config.env ||= Object.keys(server?.env ?? {}).length > 0;
  }
  if (configKind === "toml-managed-block") {
    config.managedBlock = true;
    config.mergeStrategy = "managed-block";
  }
  return requirements;
}

export function assessAgentMcpSupport(agent, { requirements, canonicalMcp, configKind = null }) {
  const required = requirements
    ? normalizeRequirements(requirements)
    : summarizeRequiredMcpSupport(canonicalMcp, { configKind: configKind ?? agent?.mcpKind });
  const issues = Object.entries(SUPPORT_GROUPS).flatMap(([group, { isSupported, keys }]) =>
    keys
      .filter((key) => required[group][key] && !isSupported(agent, key))
      .map((key) => ({ group, key, message: `support.mcp.${group}.${key}` }))
  );
  const { mergeStrategy } = required.config;
  if (mergeStrategy && getMcpMergeStrategy(agent) !== mergeStrategy) {
    issues.push({ group: "config", key: "mergeStrategy", message: `support.mcp.config.mergeStrategy=${mergeStrategy}` });
  }
  return { requirements: required, issues };
}

export function assertAgentSupportsMcp(agent, options) {
  const assessment = assessAgentMcpSupport(agent, options);
  if (assessment.issues.length > 0) {
    throw new Error(
      `Agent '${agent?.id ?? agent?.tool ?? "unknown"}' does not support the required MCP features: ` +
        `${assessment.issues.map((issue) => issue.message).join(", ")}.`
    );
  }
  return assessment;
}
