import os from "node:os";
import { logInfo } from "../../infra/internal/core.js";
import { renderSection, renderSimpleList } from "../../infra/internal/terminal-ui.js";
import { memoryParityHasErrors } from "../../infra/internal/memory-parity.js";
import { EXIT_FINDINGS } from "../../shared/errors.js";

const SEVERITY_ORDER = ["error", "warn", "info"];
const SEVERITY_TITLES = { error: "Memory Errors", warn: "Memory Warnings", info: "Memory Notes" };

function shortenHome(value) {
  if (typeof value !== "string") {
    return value;
  }
  const home = os.homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return value.replace(new RegExp(home, "gi"), "~");
}

function formatLocation(location) {
  if (!location?.filePath) {
    return "";
  }
  return ` (${shortenHome(location.filePath)}${location.line ? `:${location.line}` : ""})`;
}

export function presentMemoryDoctorResult(result, { format = "text", stream = process.stdout } = {}) {
  if (format === "json") {
    stream.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const { summary, codexStore } = result;
    stream.write(`${renderSection("Memory Parity", { stream })}\n`);
    stream.write(
      `${renderSimpleList(
        [
          `Claude projects with memory: ${summary.claudeProjects}; memories: ${summary.claudeMemories}${summary.sharedMemoryDir ? ` (shared folder: ${summary.sharedMemoryDir})` : ""}`,
          `Rule memories (feedback/project): ${summary.ruleMemories}; in a shared file: ${summary.present}, partial: ${summary.partial}, missing: ${summary.missing}`,
          `Codex memory store: ${codexStore.active ?? "none"} (${codexStore.reason})`,
          summary.mirror?.active
            ? `Claude-to-Codex mirror: ${summary.mirror.fresh} fresh, ${summary.mirror.missing} missing, ${summary.mirror.stale} stale, ${summary.mirror.orphaned} orphaned note(s) across ${summary.mirror.stores} store(s)`
            : "Claude-to-Codex mirror: not detected (no claude-mirror notes in Codex memory)"
        ],
        { indent: "" }
      )}\n\n`
    );
    for (const severity of SEVERITY_ORDER) {
      const findings = result.findings.filter((finding) => finding.severity === severity);
      if (findings.length === 0) {
        continue;
      }
      stream.write(`${renderSection(SEVERITY_TITLES[severity], { count: findings.length, stream })}\n`);
      stream.write(
        `${renderSimpleList(
          findings.map((finding) => `- [${finding.id}] ${shortenHome(finding.subject)}: ${shortenHome(finding.message)}${formatLocation(finding.location)}`),
          { indent: "" }
        )}\n\n`
      );
    }
    if (result.findings.every((finding) => finding.severity === "info")) {
      logInfo("Memory parity checks passed.");
    }
  }
  if (memoryParityHasErrors(result)) {
    process.exitCode = EXIT_FINDINGS;
  }
}
