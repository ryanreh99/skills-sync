// Says which MCP servers hold what looks like a plain secret, when the file they are in is about to leave
// this computer. The servers are named, and a value is never shown.
import fs from "fs-extra";
import path from "node:path";
import { LOCAL_OVERRIDES_ROOT, logWarn } from "./core.js";
import { listAvailableProfiles, resolvePack, resolveProfile } from "./config.js";
import { runGit } from "./git-runtime.js";
import { getPackPartPath, readPackPart } from "./pack-files.js";
import { printable } from "../../shared/foreign-input.js";
import { holdsPlainSecret } from "../../shared/mask-mcp-server.js";
import { toPosixPath } from "../../shared/text.js";

function listServersWithSecrets(mcpServers) {
  return Object.entries(mcpServers?.servers ?? {})
    .filter(([, server]) => holdsPlainSecret(server))
    .map(([name]) => name);
}

/** Names the servers with a plain secret. `packs` maps a profile's name to its MCP servers document. */
export function listPlainSecrets(packs) {
  return Object.entries(packs).flatMap(([profileName, mcpServers]) =>
    listServersWithSecrets(mcpServers).map((server) => `${printable(server)} (${printable(profileName)})`)
  );
}

/** `place` names the file or folder that holds the packs. */
export function warnAboutPlainSecrets(packs, place) {
  const found = listPlainSecrets(packs);
  if (found.length > 0) {
    logWarn(
      `${place} has what looks like a plain secret from these MCP servers: ${found.join(", ")}. ` +
        "Keep it private, or write ${NAME} for the value in mcp/servers.json and set that environment variable on each computer."
    );
  }
}

/** For a workspace that is a git repository: warns while a secret is in a file that is not committed yet. */
export async function warnAboutUncommittedSecrets() {
  if (!(await fs.pathExists(path.join(LOCAL_OVERRIDES_ROOT, ".git")))) {
    return;
  }
  const packs = {};
  for (const { name, source } of await listAvailableProfiles()) {
    if (source !== "local") {
      continue;
    }
    try {
      const packRoot = await resolvePack((await resolveProfile(name)).profile);
      const document = await readPackPart(packRoot, "mcpServers");
      if (listServersWithSecrets(document).length > 0) {
        packs[name] = { document, file: toPosixPath(path.relative(LOCAL_OVERRIDES_ROOT, getPackPartPath(packRoot, "mcpServers"))) };
      }
    } catch {
      // A profile that cannot be read is reported by the command that uses it.
    }
  }
  if (Object.keys(packs).length === 0) {
    return;
  }
  // Without git on this computer nothing gets committed from it.
  const status = await runGit(["status", "--porcelain", "-z", "--untracked-files=all"], { cwd: LOCAL_OVERRIDES_ROOT, allowFailure: true });
  const pending = Object.entries(packs).filter(([, { file }]) => status?.includes(file));
  warnAboutPlainSecrets(
    Object.fromEntries(pending.map(([name, { document }]) => [name, document])),
    `The next commit in '${LOCAL_OVERRIDES_ROOT}'`
  );
}
