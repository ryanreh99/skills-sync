// Works out which skills an import or a removal is about: the named ones, all of them, or the ones picked from a list.
import { buildProfileInventory } from "../../infra/internal/inventory.js";
import { getProvider } from "../../infra/internal/providers/index.js";
import { renderSection, renderTable } from "../../infra/internal/terminal-ui.js";
import { createUpstreamFromSourceInput, loadUpstreamsConfig } from "../../infra/internal/upstreams.js";
import { UsageError } from "../../shared/errors.js";
import { normalizeOptionalText, sortStrings } from "../../shared/text.js";
import { parseCommaOrWhitespaceList, promptForText } from "../prompt-adapter.js";
import { normalizeRequiredText } from "./prompts.js";

export async function resolveSelectedSkillPaths({
  upstream,
  source,
  provider,
  root,
  ref,
  providedPaths,
  all,
  interactive
}) {
  const normalizedProvided = uniqueValues(providedPaths.map((item) => normalizeOptionalText(item)).filter(Boolean));
  if (normalizedProvided.length > 0 || all !== true && interactive !== true) {
    return normalizedProvided;
  }

  let upstreamDoc = null;
  if (source) {
    upstreamDoc = await createUpstreamFromSourceInput({
      source,
      provider,
      root,
      defaultRef: ref
    });
  } else {
    const loaded = await loadUpstreamsConfig();
    upstreamDoc = loaded.byId.get(upstream);
  }
  if (!upstreamDoc) {
    throw new Error("Could not resolve source for skill selection.");
  }

  const providerImpl = getProvider(upstreamDoc.provider);
  const discovery = await providerImpl.discover(upstreamDoc, {
    ref: ref || upstreamDoc.defaultRef || undefined
  });
  const skillPaths = discovery.skills.map((item) => item.path).sort((left, right) => left.localeCompare(right));
  if (skillPaths.length === 0) {
    throw new Error("No discoverable skills found in the selected source.");
  }
  if (all === true) {
    return skillPaths;
  }
  if (!interactive) {
    return [];
  }

  process.stdout.write(`${renderSection("Discovered Skills", { stream: process.stdout })}\n`);
  process.stdout.write(`${renderTable(["Path"], skillPaths.map((skillPath) => [skillPath]), { stream: process.stdout })}\n`);
  const rawSelection = await promptForText({
    message: "Skill path(s) (comma or space separated, or 'all')",
    placeholder: "frontend-design, spreadsheet",
    validate: (inputValue) => {
      const normalized = normalizeOptionalText(inputValue);
      return normalized ? undefined : "Select at least one skill path.";
    }
  });
  if (rawSelection.trim().toLowerCase() === "all") {
    return skillPaths;
  }
  return uniqueValues(parseCommaOrWhitespaceList(rawSelection).map((item) => normalizeRequiredText(item, "Skill path")));
}

function uniqueValues(values) {
  return [...new Set(values)];
}

function groupImportedSelectionItems(items) {
  const grouped = new Map();
  for (const item of items) {
    const existing = grouped.get(item.upstream) ?? [];
    existing.push(item.selectionPath);
    grouped.set(item.upstream, existing);
  }
  return Array.from(grouped.entries())
    .map(([upstream, skillPaths]) => ({
      upstream,
      skillPaths: sortStrings(uniqueValues(skillPaths))
    }))
    .sort((left, right) => left.upstream.localeCompare(right.upstream));
}

export async function resolveImportedRemovalGroups({
  profile,
  upstream,
  providedPaths,
  all = false,
  interactive = false
}) {
  const normalizedUpstream = normalizeOptionalText(upstream);
  const normalizedProvided = uniqueValues(
    providedPaths.map((item) => normalizeOptionalText(item)).filter(Boolean)
  );
  if (normalizedUpstream && normalizedProvided.length > 0 && all !== true && interactive !== true) {
    return [
      {
        upstream: normalizedUpstream,
        skillPaths: sortStrings(normalizedProvided)
      }
    ];
  }

  const inventory = await buildProfileInventory(profile, { detail: "full" });
  const importedItems = inventory.skills.items.filter(
    (item) => item.sourceType === "imported" && (!normalizedUpstream || item.upstream === normalizedUpstream)
  );
  if (importedItems.length === 0) {
    throw new Error(
      normalizedUpstream
        ? `No imported skills found for profile '${profile}' and upstream '${normalizedUpstream}'.`
        : `No imported skills found for profile '${profile}'.`
    );
  }

  if (all === true) {
    return groupImportedSelectionItems(importedItems);
  }

  let selectors = normalizedProvided;
  if (selectors.length === 0) {
    if (interactive !== true) {
      throw new UsageError("Provide --upstream with at least one --path, or use --interactive/--all.");
    }
    process.stdout.write(`${renderSection("Imported Skills", { stream: process.stdout })}\n`);
    process.stdout.write(
      `${renderTable(
        ["Selection", "Installed As"],
        importedItems.map((item) => [`${item.upstream}:${item.selectionPath}`, item.name]),
        { stream: process.stdout }
      )}\n`
    );
    const rawSelection = await promptForText({
      message: "Skill path selector(s)",
      placeholder: normalizedUpstream ? "skills/my-skill, prompts/review" : "my-upstream:skills/my-skill",
      validate: (inputValue) =>
        normalizeOptionalText(inputValue) ? undefined : "Select at least one imported skill."
    });
    if (rawSelection.trim().toLowerCase() === "all") {
      return groupImportedSelectionItems(importedItems);
    }
    selectors = uniqueValues(
      parseCommaOrWhitespaceList(rawSelection).map((item) => normalizeRequiredText(item, "Skill path selector"))
    );
  }

  const matchedItems = [];
  for (const selector of selectors) {
    let matches = [];
    if (selector.includes(":")) {
      const [selectorUpstream, ...rest] = selector.split(":");
      const selectorPath = rest.join(":");
      matches = importedItems.filter(
        (item) => item.upstream === selectorUpstream && (item.selectionPath === selectorPath || item.name === selectorPath)
      );
    } else {
      matches = importedItems.filter((item) => item.selectionPath === selector || item.name === selector);
      if (!normalizedUpstream && matches.length > 1) {
        const upstreams = sortStrings(matches.map((item) => item.upstream));
        throw new UsageError(
          `Ambiguous selector '${selector}'. Use '<upstream>:<path>'. Matches: ${upstreams.join(", ")}.`
        );
      }
    }

    if (matches.length === 0) {
      throw new Error(`No imported skill matched '${selector}'.`);
    }
    matchedItems.push(...matches);
  }

  return groupImportedSelectionItems(matchedItems);
}
