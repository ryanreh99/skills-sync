// What a pack folder holds. PACK_PARTS is the only list of its parts: scaffolding, loading, exports and
// imports are driven from it, so a part added here is read, checked and written everywhere.
import fs from "fs-extra";
import path from "node:path";
import { SCHEMAS, assertJsonFileMatchesSchema, assertObjectMatchesSchema, collisionKey, toFileSystemRelativePath } from "./core.js";
import { commitStagedDirectory, discardStagedDirectory, prepareStagedDirectory } from "./runtime-swap.js";
import { emptySkillSettings, mergeSkillSettings } from "./skill-settings.js";
import { assertRelativePath, printable } from "../../shared/foreign-input.js";
import { toPosixPath } from "../../shared/text.js";

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isEmptyObject = (value) => isPlainObject(value) && Object.keys(value).length === 0;

/**
 * One JSON document. `empty` stands for a missing file and `scaffold` is what a new pack gets. With
 * `omitWhen`, a value it accepts is left out of an export, like a file that does not exist.
 */
function jsonPart(file, schema, empty, { scaffold = empty, omitWhen = () => false, normalize = (value) => value } = {}) {
  return {
    file,
    empty,
    scaffold,
    omitWhen,
    read: async (packRoot) => {
      const filePath = path.join(packRoot, toFileSystemRelativePath(file));
      return (await fs.pathExists(filePath)) ? normalize(await assertJsonFileMatchesSchema(filePath, schema)) : undefined;
    },
    plan: async (value, label) => {
      await assertObjectMatchesSchema(value, schema, label);
      return [{ path: file, content: `${JSON.stringify(value, null, 2)}\n` }];
    }
  };
}

function textPart(file) {
  return {
    file,
    read: async (packRoot) => {
      const filePath = path.join(packRoot, toFileSystemRelativePath(file));
      return (await fs.pathExists(filePath)) ? fs.readFile(filePath, "utf8") : undefined;
    },
    plan: async (value, label) => {
      if (typeof value !== "string") {
        throw new Error(`${label} has to be text.`);
      }
      return [{ path: file, content: value }];
    }
  };
}

async function listFiles(rootPath, folder = "") {
  const entries = await fs.readdir(path.join(rootPath, folder), { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const found = await Promise.all(
    entries.map((entry) => {
      const relative = path.join(folder, entry.name);
      return entry.isDirectory() ? listFiles(rootPath, relative) : entry.isFile() ? [relative] : [];
    })
  );
  return found.flat();
}

/** The files of a folder as `{ path, contentBase64 }`, or only those that `accepts` picks. */
function filesPart(folder, { empty, accepts = () => true } = {}) {
  return {
    file: folder,
    empty,
    read: async (packRoot) => {
      const rootPath = path.join(packRoot, folder);
      const files = (await fs.pathExists(rootPath)) ? (await listFiles(rootPath)).filter((file) => accepts(toPosixPath(file))) : [];
      const contents = [];
      for (const file of files) {
        contents.push({ path: toPosixPath(file), contentBase64: (await fs.readFile(path.join(rootPath, file))).toString("base64") });
      }
      return contents.length > 0 ? contents : undefined;
    },
    plan: async (value, label) => {
      if (!Array.isArray(value)) {
        throw new Error(`${label} has to be a list of files.`);
      }
      return value.map((file) => {
        const relativePath = assertRelativePath(file?.path, label);
        if (typeof file.contentBase64 !== "string" || !accepts(relativePath)) {
          const problem = accepts(relativePath) ? "has no content" : "does not belong there";
          throw new Error(`File '${printable(relativePath)}' in ${label} ${problem}.`);
        }
        return { path: `${folder}/${relativePath}`, content: Buffer.from(file.contentBase64, "base64") };
      });
    }
  };
}

const INSTRUCTIONS_FILE = "instructions/AGENTS.md";

// The order is the order of the keys in a profile export.
const PACK_PARTS = {
  manifest: jsonPart("pack.json", SCHEMAS.packManifest, {}),
  sources: jsonPart("sources.json", SCHEMAS.packSources, { imports: [] }, { scaffold: { schemaVersion: 2, imports: [] } }),
  mcpServers: jsonPart("mcp/servers.json", SCHEMAS.mcpServers, { servers: {} }),
  commands: jsonPart("commands/commands.json", SCHEMAS.commands, { schemaVersion: 1, commands: [] }),
  hooks: jsonPart("hooks/hooks.json", SCHEMAS.hooks, { schemaVersion: 1, hooks: [] }),
  skillSettings: jsonPart("skills.json", SCHEMAS.skillSettings, emptySkillSettings(), {
    scaffold: null,
    omitWhen: (value) => isEmptyObject(value.skills),
    normalize: (value) => mergeSkillSettings([value])
  }),
  skillFiles: filesPart("skills", { empty: [] }),
  instructions: textPart(INSTRUCTIONS_FILE),
  instructionFiles: filesPart("instructions", {
    // Not includes.json: it says which files of this computer are sent to agents.
    accepts: (file) => /\.md$/i.test(file) && `instructions/${file}` !== INSTRUCTIONS_FILE
  })
};

export function createPackManifest(profileName) {
  return { name: profileName, version: "0.0.0", description: "", maintainer: "", tags: [] };
}

/** The files of a new pack as `{ path, value }`. */
export function listPackScaffold(packRoot, profileName) {
  return Object.entries(PACK_PARTS)
    .filter(([, part]) => part.scaffold)
    .map(([name, part]) => ({
      path: path.join(packRoot, toFileSystemRelativePath(part.file)),
      value: name === "manifest" ? createPackManifest(profileName) : part.scaffold
    }));
}

export function getPackPartPath(packRoot, name) {
  return path.join(packRoot, toFileSystemRelativePath(PACK_PARTS[name].file));
}

/** One part, checked, or its empty value when the pack does not have the file. */
export async function readPackPart(packRoot, name) {
  const part = PACK_PARTS[name];
  return (await part.read(packRoot)) ?? structuredClone(part.empty);
}

/** The whole pack as exports carry it. `keepEmpty` keeps the parts that are otherwise left out when empty. */
export async function readPack(packRoot, { keepEmpty = false } = {}) {
  const pack = {};
  for (const [name, part] of Object.entries(PACK_PARTS)) {
    const value = await readPackPart(packRoot, name);
    if (value !== undefined && (keepEmpty || !part.omitWhen?.(value))) {
      pack[name] = value;
    }
  }
  return pack;
}

/**
 * Checks a pack from an export and returns the files it consists of, without writing any. Everything that
 * can be wrong with it is found here, so a caller can check a whole import before it changes the workspace.
 */
export async function planPackFiles(pack, { profileName, label }) {
  if (!isPlainObject(pack)) {
    throw new Error(`${label} has no pack.`);
  }
  const unknown = Object.keys(pack).filter((name) => !Object.hasOwn(PACK_PARTS, name));
  if (unknown.length > 0) {
    throw new Error(
      `${label} has parts this version does not know: ${unknown.map(printable).join(", ")}. Upgrade skills-sync, or remove them.`
    );
  }

  const files = [];
  for (const [name, part] of Object.entries(PACK_PARTS)) {
    let value = pack[name] ?? part.empty;
    if (name === "manifest" && isEmptyObject(value)) {
      value = createPackManifest(profileName);
    }
    if (value !== undefined && !part.omitWhen?.(value)) {
      files.push(...(await part.plan(value, `${label}, ${name}`)));
    }
  }

  const seen = new Set();
  for (const file of files) {
    const key = collisionKey(file.path);
    if (seen.has(key)) {
      throw new Error(`${label} names the file '${printable(file.path)}' twice.`);
    }
    seen.add(key);
  }
  return files;
}

async function stagePack({ packRoot, files }) {
  const staged = await prepareStagedDirectory(packRoot);
  await fs.ensureDir(path.join(staged, "skills"));
  for (const file of files) {
    await fs.outputFile(path.join(staged, toFileSystemRelativePath(file.path)), file.content);
  }
}

/** Puts planned packs in place, each as a whole. When one cannot be written, every pack stays as it was. */
export async function writePacks(packs) {
  try {
    for (const pack of packs) {
      await stagePack(pack);
    }
  } catch (error) {
    await Promise.all(packs.map((pack) => discardStagedDirectory(pack.packRoot)));
    throw error;
  }
  for (const pack of packs) {
    await commitStagedDirectory(pack.packRoot);
  }
}
