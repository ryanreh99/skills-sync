// What several commands do in the same way: build, sync, the sync after a profile change, and upstream changes.
import { runPostMutationSyncUseCase, runSyncProfileUseCase } from "../../app/use-cases/runtime/sync-profile-use-case.js";
import { UsageError } from "../../shared/errors.js";
import { normalizeOptionalText } from "../../shared/text.js";
import { lazyFunctions } from "./lazy.js";
import { resolveProfileForBuild, resolveRequiredTextOption } from "./prompts.js";

const { buildProfile } = lazyFunctions(() => import("../../infra/internal/build.js"));
const { cmdUpstreamAdd, cmdUpstreamRemove } = lazyFunctions(() => import("../../infra/internal/manage.js"));

const VALID_BUILD_LOCK_MODES = new Set(["read", "write", "refresh"]);

export async function cmdBuild(profileName, lockModeRaw) {
  const lockMode = (lockModeRaw || "write").toLowerCase();
  if (!VALID_BUILD_LOCK_MODES.has(lockMode)) {
    throw new UsageError("Invalid --lock value. Use read, write, or refresh.");
  }
  const resolvedProfile = await resolveProfileForBuild(profileName);
  await buildProfile(resolvedProfile, { lockMode });
}

export async function cmdSync(profileName, options = {}) {
  const resolvedProfile = await resolveProfileForBuild(profileName);
  return runSyncProfileUseCase({
    profileName: resolvedProfile,
    shouldBuild: true,
    dryRun: options.dryRun === true,
    entities: options.entities,
    agents: options.agents ?? null,
    resolveMissingProfile: () =>
      resolveRequiredTextOption({
        value: null,
        label: "Profile name",
        placeholder: "personal",
        missingMessage: "An active profile is required. Set one with 'use <name>'."
      })
  });
}

export async function cmdApplyWithOptionalBuild(profileName, shouldBuild, options = {}) {
  await runSyncProfileUseCase({
    profileName,
    shouldBuild,
    dryRun: options.dryRun === true,
    entities: options.entities,
    resolveMissingProfile: () =>
      resolveRequiredTextOption({
        value: null,
        label: "Profile name",
        placeholder: "personal",
        missingMessage: "An active profile is required. Set one with 'use <name>'."
      })
  });
}

export async function runPostMutationSync(profileName, options = {}) {
  await runPostMutationSyncUseCase({
    profileName,
    noSync: options.noSync === true,
    build: options.build === true,
    apply: options.apply === true,
    resolveMissingProfile: () =>
      resolveRequiredTextOption({
        value: null,
        label: "Profile name",
        placeholder: "personal",
        missingMessage: "An active profile is required. Set one with 'use <name>'."
      })
  });
}

export async function runUpstreamAddAction(id, options) {
  const source = normalizeOptionalText(options.source) ?? normalizeOptionalText(options.repo);
  return cmdUpstreamAdd({
    id: normalizeOptionalText(id),
    repo: normalizeOptionalText(options.repo),
    source: await resolveRequiredTextOption({
      value: source,
      label: "Source locator",
      placeholder: "owner/repo or https://github.com/org/repo.git",
      missingMessage: "--source <locator> or --repo <url> is required."
    }),
    defaultRef: options.defaultRef,
    type: options.type,
    provider: options.provider,
    root: options.root
  });
}

export async function runUpstreamRemoveAction(id) {
  return cmdUpstreamRemove({
    id: await resolveRequiredTextOption({
      value: id,
      label: "Upstream id",
      placeholder: "my-upstream",
      missingMessage: "Upstream id is required. Usage: upstream remove <id>."
    })
  });
}
