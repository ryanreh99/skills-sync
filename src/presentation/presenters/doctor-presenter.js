import { logInfo, logWarn } from "../../infra/internal/core.js";
import { renderSection, renderSimpleList } from "../../infra/internal/terminal-ui.js";
import { hasDoctorErrors } from "../../domain/doctor/report.js";
import { EXIT_FINDINGS } from "../../shared/errors.js";

export function presentDoctorReport(report, { format = "text", stream = process.stdout } = {}) {
  const failed = hasDoctorErrors(report);
  if (failed) {
    process.exitCode = EXIT_FINDINGS;
  }
  if (format === "json") {
    const { errors, warnings, remediation } = report;
    const summary = { errors: errors.length, warnings: warnings.length };
    stream.write(`${JSON.stringify({ summary, errors, warnings, remediation: failed ? remediation : [] }, null, 2)}\n`);
    return;
  }

  for (const warning of report.warnings) {
    logWarn(warning);
  }

  if (failed) {
    stream.write(`${renderSection("Doctor Issues", { count: report.errors.length, stream })}\n`);
    stream.write(
      `${renderSimpleList(report.errors.map((error) => `- ${error}`), { indent: "" })}\n\n`
    );
    stream.write(`${renderSection("Remediation", { stream })}\n`);
    stream.write(`${renderSimpleList(report.remediation)}\n`);
    return;
  }

  logInfo("Doctor checks passed.");
}
