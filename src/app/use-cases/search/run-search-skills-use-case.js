// Finds skills by words: among the skills of a profile, in the upstreams, or in both. Returns the matches, best first.
import { readDefaultProfile } from "../../../infra/internal/config.js";
import { buildProfileInventory } from "../../../infra/internal/inventory.js";
import { discoverSkillsForUpstream, resolveInspectableUpstreams } from "../../../infra/internal/upstreams.js";
import { UsageError } from "../../../shared/errors.js";
import { normalizeOptionalText } from "../../../shared/text.js";

const SCOPES = ["installed", "discoverable", "all"];
const WORST_SCORE = Number.POSITIVE_INFINITY;

function createStableKey(item) {
  return `${item.sourceScope}::${item.upstream ?? "local"}::${item.path}::${item.title ?? ""}`;
}

function buildFuseOptions(verbose) {
  return {
    includeScore: true,
    shouldSort: true,
    ignoreLocation: true,
    threshold: 0.45,
    keys: [
      { name: "path", weight: 0.6 },
      { name: "basename", weight: 0.2 },
      { name: "summary", weight: 0.2 },
      ...(verbose ? [{ name: "title", weight: 0.3 }] : [])
    ]
  };
}

async function collectInstalledRows(profileName) {
  const resolvedProfile = normalizeOptionalText(profileName) || await readDefaultProfile();
  if (!resolvedProfile) {
    return [];
  }
  const inventory = await buildProfileInventory(resolvedProfile, { detail: "full" });
  return inventory.skills.items.map((item) => ({
    sourceScope: "installed",
    upstream: item.upstream ?? null,
    provider: item.provider ?? item.sourceType,
    path: item.name,
    basename: item.basename,
    title: item.title ?? item.basename,
    summary: item.summary ?? "",
    source: item.source,
    revision: item.resolvedRevision ?? null
  }));
}

async function collectDiscoverableRows({ upstream, ref, profile, verbose, source, provider, root }) {
  const inspectable = await resolveInspectableUpstreams({
    upstreamId: upstream,
    ref,
    profileName: profile,
    source,
    provider,
    root
  });

  const rows = [];
  for (const item of inspectable) {
    const discovered = await discoverSkillsForUpstream(item.upstream, { ref: item.ref, commit: item.commit });
    for (const skill of discovered.skills) {
      rows.push({
        sourceScope: "discoverable",
        upstream: item.upstream.id,
        provider: item.upstream.provider,
        path: skill.path,
        basename: skill.basename,
        title: verbose ? skill.title : undefined,
        summary: verbose ? skill.summary : "",
        source: item.upstream.provider === "local-path" ? item.upstream.path : item.upstream.repo,
        revision: discovered.revision
      });
    }
  }
  return rows;
}

export async function runSearchSkillsUseCase({
  query,
  scope = "discoverable",
  upstream,
  ref,
  profile,
  verbose = false,
  source = null,
  provider = "auto",
  root = null
}) {
  const wanted = normalizeOptionalText(query);
  if (!wanted) {
    throw new UsageError("--query <text> is required.");
  }
  const normalizedScope = String(scope || "discoverable").trim().toLowerCase();
  if (!SCOPES.includes(normalizedScope)) {
    throw new UsageError("Invalid --scope value. Use installed, discoverable, or all.");
  }

  const rows = [
    ...(normalizedScope === "discoverable" ? [] : await collectInstalledRows(profile)),
    ...(normalizedScope === "installed"
      ? []
      : await collectDiscoverableRows({ upstream, ref, profile, verbose, source, provider, root }))
  ];

  const { default: Fuse } = await import("fuse.js");
  return new Fuse(rows, buildFuseOptions(verbose))
    .search(wanted)
    .sort((left, right) => {
      const leftScore = left.score ?? WORST_SCORE;
      const rightScore = right.score ?? WORST_SCORE;
      return leftScore === rightScore ? createStableKey(left.item).localeCompare(createStableKey(right.item)) : leftScore - rightScore;
    })
    .map((row) => row.item);
}
