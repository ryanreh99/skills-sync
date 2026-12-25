import fs from "fs-extra";
import path from "node:path";
import { describeImportableItems } from "./agent-import.js";
import {
  ASSETS_ROOT,
  LOCAL_OVERRIDES_ROOT,
  SKILLS_SYNC_HOME,
  logInfo,
  logWarn,
  writeJsonFile,
  writeJsonFileIfMissing
} from "./core.js";
import { writeFileAtomic } from "./atomic-file.js";
import { getPackRoot, listProfileScaffold, readDefaultProfile } from "./config.js";
import { warnAboutUncommittedSecrets } from "./exposed-values.js";
import { assertProfileName } from "../../shared/foreign-input.js";

const DEFAULT_PROFILE_NAME = "personal";

/** Ends `init` with what the agents already have, because nothing else says that it can be shared. */
async function printImportHint(profileName) {
  try {
    const hint = await describeImportableItems(profileName);
    if (hint) {
      process.stdout.write(`\n${hint}\n`);
    }
  } catch (error) {
    // The workspace is complete at this point, so an agent file that cannot be read is no reason to fail.
    logWarn(`Could not look for skills and MCP servers in your agents: ${error.message}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function resolveProfileName(rawProfile) {
  return typeof rawProfile === "string" && rawProfile.trim().length > 0 ? assertProfileName(rawProfile) : DEFAULT_PROFILE_NAME;
}

const README = `# workspace

Your skills-sync setup. Synced agents are generated from it.

Edit these files:
- \`packs/<name>/sources.json\`
- \`packs/<name>/mcp/servers.json\`
- \`packs/<name>/commands/commands.json\`
- \`packs/<name>/hooks/hooks.json\`
- optional \`packs/<name>/instructions/*.md\` (global agent instructions, AGENTS.md first; absent = untouched)
- optional \`profiles/<name>.json\`

Workflow:
1. Run \`use <name>\`
2. Run \`sync\`

This folder can be a git repository. Push it, and set another computer up with \`init --from <repository>\`.
`;

// What describes one computer and not the setup. A restored workspace must not contain any of it: the
// state lists files that unlink and sync remove, and the target override says where they are written.
export const MACHINE_ONLY_PATHS = Object.freeze(["state", "backups", "manifests"]);

const GITIGNORE = `# These belong to this computer. Everything else here is your setup and can be committed.
${MACHINE_ONLY_PATHS.map((name) => `/${name}/`).join("\n")}
# A second copy of the setup, made by \`workspace export\`.
/skills-sync.manifest.json
# What a command that was stopped halfway can leave behind.
*.[0-9]*-????????.tmp
/packs/*.next/
/packs/*.previous/
`;

const GIT_FILES = {
  ".gitignore": GITIGNORE,
  ".gitattributes": "# Skills and their scripts reach every computer byte for byte as they were pushed.\n* -text\n"
};

/** What makes the workspace safe to push. Files the user already has stay as they are. */
export async function ensureGitFiles() {
  for (const [name, text] of Object.entries(GIT_FILES)) {
    await writeTextFileIfMissing(path.join(LOCAL_OVERRIDES_ROOT, name), text);
  }
}

async function writeTextFileIfMissing(filePath, content) {
  if (await fs.pathExists(filePath)) {
    return false;
  }
  await writeFileAtomic(filePath, content);
  return true;
}

function getScaffoldFiles(localRoot, profileName) {
  const packRoot = getPackRoot(profileName, localRoot);
  const textFiles = {
    [path.join(localRoot, "README.md")]: README,
    // Git keeps no empty folder, and these show where things go.
    [path.join(packRoot, "instructions", ".keep")]: "",
    [path.join(packRoot, "skills", ".keep")]: "",
    [path.join(localRoot, "manifests", ".keep")]: "",
    [path.join(localRoot, "state", ".keep")]: ""
  };
  return [
    ...listProfileScaffold(profileName, localRoot),
    ...Object.entries(GIT_FILES).map(([name, text]) => ({ path: path.join(localRoot, name), text })),
    ...Object.entries(textFiles).map(([filePath, text]) => ({ path: filePath, text }))
  ];
}

async function ensureWorkspaceScaffold(localRoot, profileName) {
  const files = getScaffoldFiles(localRoot, profileName);
  let created = 0;
  let skipped = 0;
  for (const file of files) {
    const wrote = await (file.text === undefined
      ? writeJsonFileIfMissing(file.path, file.value)
      : writeTextFileIfMissing(file.path, file.text));
    if (wrote) {
      created += 1;
    } else {
      skipped += 1;
    }
  }
  return { created, skipped };
}

async function previewWorkspaceScaffold(localRoot, profileName) {
  const files = getScaffoldFiles(localRoot, profileName);
  let created = 0;
  let skipped = 0;
  for (const file of files) {
    if (await fs.pathExists(file.path)) {
      skipped += 1;
    } else {
      created += 1;
    }
  }
  return { created, skipped };
}

async function inspectDefaultProfileUpdate({ force }) {
  const configPath = path.join(LOCAL_OVERRIDES_ROOT, "config.json");
  let existing = {};
  let currentDefault = null;
  if (await fs.pathExists(configPath)) {
    existing = await fs.readJson(configPath);
    if (typeof existing.defaultProfile === "string" && existing.defaultProfile.trim().length > 0) {
      currentDefault = existing.defaultProfile.trim();
    }
  }

  if (!force && currentDefault) {
    return { shouldUpdate: false, currentDefault, existing, configPath };
  }

  return { shouldUpdate: true, currentDefault, existing, configPath };
}

async function ensureDefaultProfile({ profileName, force }) {
  const inspection = await inspectDefaultProfileUpdate({ profileName, force });
  if (!inspection.shouldUpdate) {
    return { updated: false, defaultProfile: inspection.currentDefault };
  }

  await writeJsonFile(inspection.configPath, { ...inspection.existing, defaultProfile: profileName });
  return { updated: true, defaultProfile: profileName, previousDefault: inspection.currentDefault };
}

async function previewDefaultProfile({ profileName, force }) {
  const inspection = await inspectDefaultProfileUpdate({ profileName, force });
  if (!inspection.shouldUpdate) {
    return { updated: false, defaultProfile: inspection.currentDefault };
  }
  return {
    updated: true,
    defaultProfile: profileName,
    previousDefault: inspection.currentDefault
  };
}

async function removePathRobust(targetPath) {
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.rm(targetPath, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100
      });
      return;
    } catch (error) {
      const code = error?.code;
      const retryable = code === "EPERM" || code === "ENOTEMPTY" || code === "EBUSY";
      if (!retryable || attempt === maxAttempts) {
        throw error;
      }
      await sleep(150 * attempt);
    }
  }
}

export async function movePathWithFallback(fromPath, toPath) {
  if (!(await fs.pathExists(fromPath))) {
    return false;
  }
  if (await fs.pathExists(toPath)) {
    await removePathRobust(toPath);
  }
  try {
    await fs.rename(fromPath, toPath);
    return true;
  } catch (error) {
    const code = error?.code;
    if (code !== "EPERM" && code !== "EXDEV" && code !== "EBUSY") {
      throw error;
    }
  }

  await fs.cp(fromPath, toPath, {
    recursive: true,
    dereference: true,
    force: true,
    errorOnExist: false
  });
  await removePathRobust(fromPath);
  return true;
}

export async function cmdInit({ seed = false, dryRun = false, profile = null } = {}) {
  // Run again in a workspace that has another default profile, init completes that one.
  const selectedProfile = resolveProfileName(profile ?? (seed ? null : await readDefaultProfile()));
  const profileWasExplicit = typeof profile === "string" && profile.trim().length > 0;

  if (seed) {
    const seedRoot = path.join(ASSETS_ROOT, "seed");
    const localRoot = LOCAL_OVERRIDES_ROOT;
    const backupPath = path.join(SKILLS_SYNC_HOME, "workspace.backup");
    if (!(await fs.pathExists(seedRoot))) {
      throw new Error("Seed content was not found.");
    }

    if (dryRun) {
      const hasWorkspace = await fs.pathExists(localRoot);
      const existingEntries = hasWorkspace ? await fs.readdir(localRoot) : [];
      const defaultProfileResult = await previewDefaultProfile({
        profileName: selectedProfile,
        force: profileWasExplicit
      });

      logInfo(`Dry-run init --seed for profile '${selectedProfile}' complete. No files were modified.`);
      if (existingEntries.length > 0) {
        logInfo("Existing workspace would be backed up.");
      } else {
        logInfo("Seed content would be copied to workspace.");
      }
      if (defaultProfileResult.updated) {
        logInfo(`Would set default profile to '${defaultProfileResult.defaultProfile}'.`);
      } else {
        logInfo(`Default profile would remain '${defaultProfileResult.defaultProfile}'.`);
      }
      return {
        dryRun: true,
        seed: true,
        profile: selectedProfile
      };
    }

    if (await fs.pathExists(localRoot)) {
      const entries = await fs.readdir(localRoot);
      if (entries.length > 0) {
        await movePathWithFallback(localRoot, backupPath);
        logWarn("Backed up existing workspace.");
      } else {
        await removePathRobust(localRoot);
      }
    }
    await fs.copy(seedRoot, localRoot, { overwrite: true, errorOnExist: false });
    const scaffold = await ensureWorkspaceScaffold(localRoot, selectedProfile);
    const defaultProfileResult = await ensureDefaultProfile({
      profileName: selectedProfile,
      force: profileWasExplicit
    });
    logInfo(`Initialized workspace from seed for profile '${selectedProfile}'.`);
    if (scaffold.created > 0) {
      logInfo(
        `Created ${scaffold.created} additional workspace files for profile '${selectedProfile}', skipped ${scaffold.skipped}.`
      );
    }
    if (defaultProfileResult.updated) {
      logInfo(`Default profile set to '${defaultProfileResult.defaultProfile}'.`);
    }
    process.stdout.write("\n");
    process.stdout.write("Next steps:\n");
    process.stdout.write("  1) Run: sync\n");
    await printImportHint(selectedProfile);
    return;
  }

  const localRoot = LOCAL_OVERRIDES_ROOT;
  if (dryRun) {
    const scaffold = await previewWorkspaceScaffold(localRoot, selectedProfile);
    const defaultProfileResult = await previewDefaultProfile({
      profileName: selectedProfile,
      force: profileWasExplicit
    });

    logInfo(`Dry-run init for profile '${selectedProfile}' complete. No files were modified.`);
    logInfo(`Would create ${scaffold.created} files, skip ${scaffold.skipped} existing files.`);
    if (defaultProfileResult.updated) {
      logInfo(`Would set default profile to '${defaultProfileResult.defaultProfile}'.`);
    } else {
      logInfo(`Default profile would remain '${defaultProfileResult.defaultProfile}'.`);
    }
    return {
      dryRun: true,
      seed: false,
      profile: selectedProfile,
      created: scaffold.created,
      skipped: scaffold.skipped
    };
  }

  const { created, skipped } = await ensureWorkspaceScaffold(localRoot, selectedProfile);
  const defaultProfileResult = await ensureDefaultProfile({
    profileName: selectedProfile,
    force: profileWasExplicit
  });

  logInfo(`Initialized workspace for profile '${selectedProfile}'.`);
  logInfo(`Created ${created} files for profile '${selectedProfile}', skipped ${skipped} existing files.`);
  if (defaultProfileResult.updated) {
    logInfo(`Default profile set to '${defaultProfileResult.defaultProfile}'.`);
  } else {
    logInfo(`Default profile remains '${defaultProfileResult.defaultProfile}'.`);
  }
  process.stdout.write("\n");
  // Only suggest `use` when the initialized profile did not become the default.
  const nextSteps = [
    ...(defaultProfileResult.defaultProfile === selectedProfile ? [] : [`use ${selectedProfile}`]),
    "sync",
    "doctor"
  ];
  process.stdout.write("Next steps:\n");
  nextSteps.forEach((step, index) => process.stdout.write(`  ${index + 1}) Run: ${step}\n`));
  await printImportHint(selectedProfile);
  await warnAboutUncommittedSecrets();
}
