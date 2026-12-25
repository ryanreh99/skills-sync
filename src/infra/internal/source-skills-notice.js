import fs from "fs-extra";
import path from "node:path";
import { LOCAL_OVERRIDES_ROOT, logInfo, writeJsonFile } from "./core.js";
import { getProvider } from "./providers/index.js";

const noticePath = () => path.join(LOCAL_OVERRIDES_ROOT, "state", "source-skills.json");

/**
 * A folder used as a skill source keeps growing, but a profile holds a fixed list of its skills. Names
 * the skills that appeared since the profile first used the folder and that it does not have, so a new
 * one is not taken for synced. Skills that were there from the start were left out on purpose.
 */
export async function announceNewSourceSkills({ profileName, skillImports, upstreamById }) {
  const document = await fs.readJson(noticePath()).catch(() => ({ schemaVersion: 1, sources: {} }));
  const before = JSON.stringify(document);
  const upstreamIds = [...new Set(skillImports.map((item) => item.upstreamId))]
    .filter((id) => upstreamById.get(id)?.provider === "local-path")
    .sort((left, right) => left.localeCompare(right));

  for (const upstreamId of upstreamIds) {
    const upstream = upstreamById.get(upstreamId);
    const discovery = await getProvider(upstream.provider).discover(upstream).catch(() => null);
    if (!discovery) {
      continue;
    }
    const imported = new Set(skillImports.filter((item) => item.upstreamId === upstreamId).map((item) => item.selectionPath));
    const available = discovery.skills.map((skill) => skill.path);
    const key = `${profileName}::${upstreamId}`;
    const known = document.sources[key];
    if (!Array.isArray(known)) {
      document.sources[key] = available;
      continue;
    }
    const added = available.filter((skillPath) => !known.includes(skillPath) && !imported.has(skillPath));
    if (added.length > 0) {
      logInfo(
        `New in '${upstreamId}' but not in profile '${profileName}': ${added.join(", ")}. ` +
          `To add: skills-sync profile add-skill ${profileName} --upstream ${upstreamId} ${added.map((skillPath) => `--path ${skillPath}`).join(" ")}`
      );
    }
  }
  if (JSON.stringify(document) !== before) {
    await writeJsonFile(noticePath(), document);
  }
}
