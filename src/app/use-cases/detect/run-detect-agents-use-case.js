import { collectAgentInventories } from "../../../infra/internal/agent-inventory.js";
import { redactPathDetails } from "../../../shared/text.js";

function toPublicParseErrors(parseErrors) {
  return (Array.isArray(parseErrors) ? parseErrors : []).map((issue) => ({
    kind: issue.kind,
    message: redactPathDetails(issue.message)
  }));
}

export async function runDetectAgentsUseCase() {
  const inventory = await collectAgentInventories();
  const tools = inventory.agents.map((agent) => ({
    tool: agent.tool,
    managedSurface: agent.managedSurface,
    hasNonMcpConfig: agent.hasNonMcpConfig,
    hasSkills: agent.exists.skills,
    hasMcp: agent.exists.mcp,
    installed: agent.installed,
    leftOut: agent.leftOut,
    parseErrors: toPublicParseErrors(agent.parseErrors)
  }));

  return {
    os: inventory.os,
    tools
  };
}
