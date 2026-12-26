import fs from "fs-extra";
import {
  bindingMatches,
  existsOrLink,
  expandTargetPath,
  isInsidePath,
  pathsEqual
} from "../../../../infra/internal/core.js";
import { getAgentIntegrationsById } from "../../../../infra/internal/agent-integrations.js";
import { UNLINKED_MARKER_PATH } from "../../../../infra/internal/applied-state.js";
import { describeSkippedCodexHooks } from "../../../../infra/internal/codex-hook-trust.js";
import { loadEffectiveTargets } from "../../../../infra/internal/config.js";
import { validateManagedHookBindingTargetForAgent } from "../../../../infra/internal/hook-config.js";
import { planAgentMcpServers, validateManagedMcpBindingTargetForAgent } from "../../../../infra/internal/mcp-config.js";
import { INSTRUCTIONS_BINDING_KIND, inspectInstructionsBinding } from "../../../../infra/internal/instructions.js";
import {
  addDoctorError,
  addDoctorWarning
} from "../../../../domain/doctor/report.js";
import {
  getRuntimeBundlePath,
  runtimePathExists
} from "../../../../infra/repositories/runtime-repository.js";

function getExpectedTargetRaw(binding, targets) {
  const target = targets?.[binding.tool];
  if (!target) {
    return null;
  }
  if (binding.kind === "dir") {
    return target.skillsDir ?? null;
  }
  if (binding.kind === "command-dir" || binding.kind === "command-file") {
    return target.commandsDir ?? null;
  }
  if (binding.kind === "config") {
    return target.mcpConfig ?? null;
  }
  if (binding.kind === "hook-config") {
    return target.hooksConfig ?? null;
  }
  if (binding.kind === INSTRUCTIONS_BINDING_KIND) {
    return target.instructionsFile ?? null;
  }
  return null;
}

export async function runStateBindingsCheck(report, state) {
  if (!state) {
    if ((await runtimePathExists("common", "bundle.json")) && !(await fs.pathExists(UNLINKED_MARKER_PATH))) {
      addDoctorError(report, "A profile was built, but no record of installed links exists, so agents may be missing their skills. Run sync.");
    } else {
      addDoctorWarning(report, "No active profile state found.");
    }
    return;
  }

  for (const key of ["profile", "os", "bindings"]) {
    if (!(key in state)) {
      addDoctorError(report, `State file is missing '${key}'.`);
    }
  }
  if (state.os !== "windows" && state.os !== "macos" && state.os !== "linux") {
    addDoctorError(report, `State os must be 'windows', 'macos', or 'linux'; found '${state.os}'.`);
    return;
  }

  const targets = await loadEffectiveTargets(state.os).catch((error) => {
    addDoctorError(report, error.message);
    return null;
  });
  if (!targets) {
    return;
  }

  const integrationsById = await getAgentIntegrationsById().catch((error) => {
    addDoctorError(report, error.message);
    return null;
  });
  if (!integrationsById) {
    return;
  }

  const bundleMcpPath = getRuntimeBundlePath("common", "mcp.json");
  const canonicalMcp = (await runtimePathExists("common", "mcp.json")) ? await fs.readJson(bundleMcpPath) : null;

  const skippedHooks = await describeSkippedCodexHooks(state.bindings);
  if (skippedHooks) {
    addDoctorWarning(report, skippedHooks);
  }

  for (const item of Array.isArray(state.keptOwn) ? state.keptOwn : []) {
    if (await existsOrLink(item.targetPath)) {
      addDoctorWarning(
        report,
        `${item.tool} uses your own ${item.targetPath} instead of the profile's version. Rename or remove it, then run sync, to use the profile's.`
      );
    }
  }

  for (const binding of Array.isArray(state.bindings) ? state.bindings : []) {
    const expectedRaw = getExpectedTargetRaw(binding, targets);
    if (!expectedRaw) {
      addDoctorError(report, `Unknown state binding type: ${binding.tool}:${binding.kind}`);
      continue;
    }

    const expectedTargetPath = expandTargetPath(expectedRaw, state.os);
    const integration = integrationsById.get(binding.tool);
    const nestedBinding =
      ["dir", "command-dir", "command-file"].includes(binding.kind) && isInsidePath(expectedTargetPath, binding.targetPath);
    if (!pathsEqual(binding.targetPath, expectedTargetPath) && !nestedBinding) {
      addDoctorError(
        report,
        `Binding target mismatch for ${binding.tool}:${binding.kind}. Expected '${expectedTargetPath}', found '${binding.targetPath}'. Re-run sync to migrate the binding.`
      );
    }

    if (binding.kind === INSTRUCTIONS_BINDING_KIND) {
      const status = await inspectInstructionsBinding(binding);
      if (status === "missing") {
        addDoctorError(report, `Missing managed instructions target: ${binding.targetPath}. Re-run sync to restore it.`);
      } else if (status === "drifted") {
        addDoctorWarning(
          report,
          `Managed instructions file drifted (edited since last sync): ${binding.targetPath}. ` +
            "Move your edits into the pack's instructions/ folder; the next sync backs up the edited file before replacing it."
        );
      }
      if (binding.backupPath && !(await existsOrLink(binding.backupPath))) {
        addDoctorWarning(report, `Pre-sync instructions backup is missing: ${binding.backupPath}. Unlink cannot restore it.`);
      }
      continue;
    }

    if (binding.kind === "config") {
      if (!(await fs.pathExists(binding.targetPath))) {
        addDoctorError(report, `Missing managed config target: ${binding.targetPath}`);
        continue;
      }

      const plan = canonicalMcp && integration ? planAgentMcpServers(canonicalMcp, integration) : { entries: [], leftOut: [] };
      for (const { name, reason } of plan.leftOut) {
        addDoctorWarning(report, `MCP server '${name}' is left out of ${binding.tool}: ${reason}.`);
      }
      const validationError = await validateManagedMcpBindingTargetForAgent({
        agent: integration ?? { id: binding.tool },
        configKind: binding.configKind ?? null,
        targetPath: binding.targetPath,
        // Agents can rename a server (Claude Code allows no slash in a name), so the names written count.
        expectedManagedNames: plan.entries.map((entry) => entry.managedName)
      });
      if (validationError) {
        addDoctorError(report, validationError);
      }
      continue;
    }

    if (binding.kind === "hook-config") {
      if (!(await fs.pathExists(binding.targetPath))) {
        // Sync does not create a hooks file for an agent that receives no hooks.
        if (Array.isArray(binding.managedKeys) && binding.managedKeys.length === 0) {
          continue;
        }
        addDoctorError(report, `Missing managed hooks target: ${binding.targetPath}`);
        continue;
      }

      const validationError = await validateManagedHookBindingTargetForAgent({
        targetPath: binding.targetPath,
        expectedManagedKeys: binding.managedKeys
      });
      if (validationError) {
        addDoctorError(report, validationError);
      }
      continue;
    }

    if (!(await fs.pathExists(binding.sourcePath))) {
      addDoctorError(report, `Missing binding source: ${binding.sourcePath}`);
      continue;
    }
    if (!isInsidePath(getRuntimeBundlePath(), binding.sourcePath)) {
      addDoctorError(report, `Binding source is outside runtime artifact root: ${binding.sourcePath}`);
    }
    if (!(await existsOrLink(binding.targetPath))) {
      addDoctorError(report, `Missing binding target: ${binding.targetPath}`);
      continue;
    }
    if (!(await bindingMatches(binding))) {
      if (binding.kind === "command-file") {
        addDoctorWarning(report, `Managed command was edited since the last sync: ${binding.targetPath}. The next sync saves your version beside it.`);
      } else {
        addDoctorError(report, `Binding mismatch: ${binding.targetPath} no longer matches ${binding.sourcePath}.`);
      }
    }
  }
}
