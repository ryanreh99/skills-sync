import { applyBindings, syncProfile } from "../../../infra/internal/bindings.js";
import { buildProfile } from "../../../infra/internal/build.js";
import { readDefaultProfile } from "../../../infra/internal/config.js";
import { warnAboutUncommittedSecrets } from "../../../infra/internal/exposed-values.js";
import { warnAboutSkillHealth } from "../../../infra/internal/skill-health-report.js";
import { normalizeOptionalText } from "../../../shared/text.js";

export async function runSyncProfileUseCase({
  profileName,
  shouldBuild = true,
  dryRun = false,
  entities = null,
  agents = null,
  resolveMissingProfile = null
} = {}) {
  let resolvedProfile = normalizeOptionalText(profileName) ?? await readDefaultProfile();
  if (shouldBuild && !resolvedProfile) {
    if (typeof resolveMissingProfile !== "function") {
      throw new Error("An active profile is required. Set one with 'use <name>'.");
    }
    resolvedProfile = await resolveMissingProfile();
  }
  const run = shouldBuild ? syncProfile : applyBindings;
  const result = await run(resolvedProfile, { dryRun, entities, agents });
  if (!dryRun) {
    await warnAboutSkillHealth();
    await warnAboutUncommittedSecrets();
  }
  return result;
}

export async function runPostMutationSyncUseCase({
  profileName,
  noSync = false,
  build = false,
  apply = false,
  resolveMissingProfile = null
} = {}) {
  if (noSync === true) {
    if (apply === true) {
      await runSyncProfileUseCase({
        profileName,
        shouldBuild: true,
        resolveMissingProfile
      });
      return;
    }
    if (build === true) {
      await buildProfile(profileName, { lockMode: "write", suggestNextStep: false });
    }
    return;
  }

  await runSyncProfileUseCase({
    profileName,
    shouldBuild: true,
    resolveMissingProfile
  });
}
