import { runAgentDriftUseCase } from "../../app/use-cases/agents/run-agent-drift-use-case.js";
import { collectAgentInventories } from "../../infra/internal/agent-inventory.js";
import { presentAdoption, presentAgentDrift } from "../presenters/agent-drift-presenter.js";
import { presentAgentInventory, presentDetectedAgents } from "../presenters/agent-inventory-presenter.js";

export async function cmdListAgents({ format }) {
  presentDetectedAgents(await collectAgentInventories(), { format });
}

export async function cmdAgentInventory({ format }) {
  presentAgentInventory(await collectAgentInventories(), { format });
}

export async function cmdAgentDrift({ format, ...request }) {
  const onAdopted = (adoption, profileName) => presentAdoption(adoption, profileName, { format });
  presentAgentDrift(await runAgentDriftUseCase({ ...request, quiet: format === "json", onAdopted }), { format });
}
