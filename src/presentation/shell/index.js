import { readDefaultProfile } from "../../infra/internal/config.js";
import { UsageError } from "../../shared/errors.js";
import { cmdShellTui, supportsShellTui } from "./shell-tui.js";

export const SHELL_TUI_REQUIREMENTS_MESSAGE =
  "Interactive shell requires a TTY terminal of at least 80x18. Use normal CLI commands in non-interactive mode.";

export { getCompletionSuggestions } from "./completion.js";
export { createShellExplorerTree, flattenShellExplorerTree, getShellExplorerDefaultExpandedIds } from "./explorer.js";
export { handleShellAlias, injectProfileIfNeeded, tokenizeCommandLine } from "./shell-shared.js";
export {
  buildShellTranscriptLineMap,
  clearShellEntryState,
  createInitialShellTuiState,
  createShellOutputRecord,
  createShellTranscriptBlock,
  createShellTuiViewModel,
  extractShellTranscriptSelectionText,
  findShellTranscriptMatches,
  getShellLayoutMode,
  setCommandInput,
  shouldHandoffShellCommand,
  supportsShellTui
} from "./shell-tui.js";
export {
  advanceGuidedFlowSession,
  createGuidedFlowSession,
  formatShellCommandArgs,
  refreshGuidedFlowStep,
  retreatGuidedFlowSession
} from "./shell-guided.js";

export async function cmdShell({ profile } = {}) {
  const activeProfile = profile ?? await readDefaultProfile();
  if (!supportsShellTui()) {
    throw new UsageError(SHELL_TUI_REQUIREMENTS_MESSAGE);
  }

  return cmdShellTui({ profile: activeProfile });
}
