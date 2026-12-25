import { loadActiveStateDocument } from "../../../infra/repositories/runtime-repository.js";
import { loadDoctorDependencies } from "../../../infra/repositories/workspace-repository.js";
import { hasUnfinishedSync } from "../../../infra/internal/undo-log.js";
import { createDoctorReport, addDoctorError } from "../../../domain/doctor/report.js";
import { runBundleMcpCheck } from "./checks/bundle-mcp-check.js";
import { runProfileRuntimeCheck } from "./checks/profile-runtime-check.js";
import { runRequiredFilesCheck } from "./checks/required-files-check.js";
import { runStateBindingsCheck } from "./checks/state-bindings-check.js";

export async function runDoctorUseCase({ profileOverride } = {}) {
  const report = createDoctorReport();

  await runRequiredFilesCheck(report);

  let upstreams = null;
  let lockState = null;
  try {
    const loaded = await loadDoctorDependencies();
    upstreams = loaded.upstreams;
    lockState = loaded.lockState;
  } catch (error) {
    addDoctorError(report, error.message);
  }

  if (await hasUnfinishedSync()) {
    addDoctorError(report, "A sync is running right now, or one was stopped halfway. Run sync: it puts back what that one had changed first.");
  }
  const activeState = await loadActiveStateDocument();
  if (activeState.error) {
    addDoctorError(report, activeState.error.message);
  } else {
    await runStateBindingsCheck(report, activeState.state);
  }

  const profileName = profileOverride || activeState.state?.profile || null;
  await runProfileRuntimeCheck({
    report,
    profileName,
    upstreams,
    lockState
  });

  await runBundleMcpCheck(report);
  return report;
}
