import { restoreWorkspace } from "../../../infra/internal/workspace-restore.js";
import { UsageError } from "../../../shared/errors.js";
import { runSyncProfileUseCase } from "../runtime/sync-profile-use-case.js";

/** `init --from`: installs a setup from a repository or folder, then syncs it. See restoreWorkspace for the options. */
export async function runRestoreWorkspaceUseCase({ seed = false, ...options }) {
  if (seed) {
    throw new UsageError("Use either --from or --seed, not both.");
  }
  const profileName = await restoreWorkspace(options);
  if (!profileName) {
    return;
  }
  try {
    await runSyncProfileUseCase({ profileName });
  } catch (error) {
    throw new Error(`The setup is in place, but syncing it failed: ${error.message}\nWhen that is fixed, run: skills-sync sync`, {
      cause: error
    });
  }
}
