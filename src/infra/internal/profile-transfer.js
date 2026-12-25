// One profile as a JSON file. An import is checked completely before it changes anything, and it replaces
// a profile as a whole, so nothing of the old one stays behind.
import fs from "fs-extra";
import path from "node:path";
import { SCHEMAS, assertObjectMatchesSchema, createNewerVersionError, logInfo, readJsonFile, writeJsonFile } from "./core.js";
import { getPackRoot, getProfilePath, readDefaultProfile, resolvePack, resolveProfile } from "./config.js";
import { createPackManifest, planPackFiles, readPack, writePacks } from "./pack-files.js";
import { warnAboutPlainSecrets } from "./exposed-values.js";
import { assertProfileName } from "../../shared/foreign-input.js";
import { normalizeOptionalText } from "../../shared/text.js";

const EXPORT_VERSION = 1;

export async function cmdProfileExport({ profile, output } = {}) {
  const profileName = normalizeOptionalText(profile) ?? (await readDefaultProfile());
  if (!profileName) {
    throw new Error("Profile is required. Provide profile name or set a default with 'use <name>'.");
  }

  const { profile: document } = await resolveProfile(profileName);
  const pack = await readPack(await resolvePack(document), { keepEmpty: true });
  if (Object.keys(pack.manifest).length === 0) {
    pack.manifest = createPackManifest(profileName);
  }
  const payload = {
    schemaVersion: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    profile: { document, name: profileName, pack }
  };

  const outputPath = normalizeOptionalText(output);
  if (outputPath) {
    await writeJsonFile(path.resolve(outputPath), payload);
    logInfo(`Exported profile '${profileName}'.`);
  } else {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  }
  warnAboutPlainSecrets({ [profileName]: pack.mcpServers }, outputPath ? `'${path.resolve(outputPath)}'` : "The export");
}

export async function cmdProfileImport({ profile, input, replace = false } = {}) {
  const profileName = assertProfileName(profile);
  const inputPath = path.resolve(normalizeOptionalText(input) ?? "");
  if (!normalizeOptionalText(input) || !(await fs.pathExists(inputPath))) {
    throw new Error("Input file not found.");
  }

  const payload = await readJsonFile(inputPath);
  if (Number.isInteger(payload?.schemaVersion) && payload.schemaVersion > EXPORT_VERSION) {
    throw createNewerVersionError(inputPath);
  }
  if (payload?.schemaVersion !== EXPORT_VERSION) {
    throw new Error(`'${inputPath}' is not a profile export. Make one with: profile export <name> --output <path>`);
  }

  const packRoot = getPackRoot(profileName);
  const document = { schemaVersion: 2, ...payload.profile?.document, name: profileName, packPath: `workspace/packs/${profileName}` };
  await assertObjectMatchesSchema(document, SCHEMAS.profile, "import.profile");
  const files = await planPackFiles(payload.profile?.pack, { profileName, label: "import" });

  const profilePath = getProfilePath(profileName);
  if (!replace && (await fs.pathExists(profilePath))) {
    throw new Error(`Profile '${profileName}' already exists. Use --replace to overwrite local files.`);
  }
  if (!replace && (await fs.pathExists(packRoot))) {
    throw new Error(`A pack of an earlier profile is still at '${packRoot}'. Use --replace to overwrite it.`);
  }

  await writePacks([{ packRoot, files }]);
  await writeJsonFile(profilePath, document);
  logInfo(`Imported profile '${profileName}'.`);
}
