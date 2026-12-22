import { getProvider } from "./providers/index.js";
import { findPin } from "./upstreams.js";

function shortRevision(revision) {
  return revision ? revision.slice(0, 7) : "unknown";
}

function groupKey(entry) {
  return entry.provider === "git" ? `${entry.upstreamId}::${entry.ref}` : `${entry.upstreamId}::${entry.selectionPath}`;
}

async function compareWithUpstream(provider, upstream, latest, entry, record) {
  const base = { entry, record, previousRevision: record?.resolvedRevision ?? null, previousHash: record?.contentHash ?? null };
  try {
    const materialized = await provider.materialize(upstream, entry.selectionPath, {
      ref: latest.ref ?? undefined,
      revision: latest.revision ?? undefined
    });
    return {
      ...base,
      status: base.previousHash === materialized.contentHash ? "unchanged" : "changed",
      nextRevision: materialized.resolvedRevision ?? null,
      nextHash: materialized.contentHash,
      materialized
    };
  } catch (error) {
    return { ...base, status: "error", nextRevision: latest.revision, nextHash: null, error: error.message };
  }
}

/**
 * Compares every imported skill with the newest content at its source, without changing the lock.
 *
 * A skill is "changed" when its files differ, not when its repository merely has newer commits. Git
 * imports are grouped by upstream and ref because the lock holds one pin for each: moving it moves
 * every skill in the group, so a group with a skill that is gone upstream, or that the profile pins,
 * stays where it is and its changed skills are "held".
 *
 * @returns {Promise<Array<{ upstream: object, ref: string | null, latestRevision: string | null,
 *   movable: boolean, rows: object[] }>>}
 */
export async function compareImportsWithUpstream({ profileName, skillImports, upstreamById, lock }) {
  const groups = new Map();
  for (const entry of skillImports) {
    const key = groupKey(entry);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }

  const results = [];
  for (const entries of groups.values()) {
    const upstream = upstreamById.get(entries[0].upstreamId);
    const provider = getProvider(upstream.provider);
    const ref = entries[0].ref ?? null;
    const recordFor = (entry) =>
      (lock.imports ?? []).find(
        (item) =>
          item.profile === profileName &&
          item.upstream === entry.upstreamId &&
          item.selectionPath === entry.selectionPath &&
          item.destRelative === entry.destRelative
      ) ?? null;
    const isPinned = (entry) => entry.tracking === "pinned" && upstream.provider === "git";
    const pinnedRows = entries.filter(isPinned).map((entry) => {
      const record = recordFor(entry);
      return { entry, record, status: "pinned", previousRevision: record?.resolvedRevision ?? null };
    });
    const floating = entries.filter((entry) => !isPinned(entry));
    if (floating.length === 0) {
      results.push({ upstream, ref, latestRevision: null, movable: false, rows: pinnedRows });
      continue;
    }

    let latest;
    try {
      latest = await provider.resolveLatest(upstream, { ref: ref ?? undefined });
    } catch (error) {
      const rows = floating.map((entry) => {
        const record = recordFor(entry);
        return { entry, record, status: "error", previousRevision: record?.resolvedRevision ?? null, error: error.message };
      });
      results.push({ upstream, ref, latestRevision: null, movable: false, rows: [...pinnedRows, ...rows] });
      continue;
    }

    const rows = [];
    for (const entry of floating) {
      rows.push(await compareWithUpstream(provider, upstream, latest, entry, recordFor(entry)));
    }
    const failed = rows.find((row) => row.status === "error");
    const movable = !failed && pinnedRows.length === 0;
    if (!movable) {
      const pinRevision = findPin(lock, upstream.id, ref)?.resolvedRevision ?? null;
      const cause = failed
        ? `'${failed.entry.selectionPath}' cannot be read`
        : `'${pinnedRows[0].entry.selectionPath}' is pinned`;
      for (const row of rows.filter((item) => item.status === "changed")) {
        row.status = "held";
        row.reason = `held at ${shortRevision(pinRevision)}: ${cause} at ${shortRevision(latest.revision)}`;
      }
    }
    results.push({ upstream, ref, latestRevision: latest.revision, movable, rows: [...pinnedRows, ...rows] });
  }
  return results;
}
