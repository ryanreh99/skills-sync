// Runs one sync over and over in this process, each time with a later write failing, and compares the
// home before and after. It is a program of its own, because skills-sync reads its home folder from the
// environment once, and because the file functions have to be replaced before anything loads them.
// Usage: node failing-writes.mjs <home> once|stopped|busy. It prints a JSON report.
import crypto from "node:crypto";
import nodeFs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

const [home, mode] = process.argv.slice(2);
const skillsSyncHome = path.join(home, ".skills-sync");
const pack = path.join(skillsSyncHome, "workspace", "packs", "personal");
Object.assign(process.env, { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: skillsSyncHome });

const fsp = { ...nodeFs.promises };
const writes = { count: 0, failAt: Infinity, failed: null, isUnseen: [] };

// Most writes go to the build beside the live runtime, to temporary copies of settings, and to the old
// runtime that a finished sync deletes. No agent sees those, so one in ten stands for the rest.
const UNSEEN_FOLDERS = [
  path.join(skillsSyncHome, "internal.next"),
  path.join(skillsSyncHome, "internal.previous"),
  path.join(skillsSyncHome, "settings-copies")
];
const UNSEEN_WRITE_STEP = 15;

// "once" is a disk that refuses one write and then works again, so the running sync can put things back.
// "stopped" is a process that ends there: nothing after it reaches the disk, and the next command cleans up.
function refuse(name, args) {
  // Making a folder that exists, or deleting something that does not, writes nothing.
  const exists = Boolean(nodeFs.lstatSync(args[0], { throwIfNoEntry: false }));
  if ((name === "mkdir" && exists) || (["rm", "rmdir", "unlink"].includes(name) && !exists)) {
    return null;
  }
  writes.count += 1;
  writes.isUnseen[writes.count] = UNSEEN_FOLDERS.some((folder) => String(args[0]).startsWith(folder) && args[0] !== folder);
  if (writes.count === writes.failAt || (mode === "stopped" && writes.count > writes.failAt)) {
    writes.failed ??= `${writes.count}: ${name} ${path.relative(home, String(args[0]))}`;
    return Object.assign(new Error(`EIO: refused by the test, ${name}`), { code: "EIO" });
  }
  return null;
}

// Not appendFile and open: appendFile calls writeFile, and that calls open.
const WRITERS = ["chmod", "copyFile", "link", "mkdir", "rename", "rm", "rmdir", "symlink", "unlink", "writeFile"];
for (const name of WRITERS) {
  const callbackVersion = nodeFs[name];
  nodeFs[name] = (...args) => {
    const error = refuse(name, args);
    return error ? process.nextTick(args.at(-1), error) : callbackVersion(...args);
  };
  const promiseVersion = nodeFs.promises[name];
  nodeFs.promises[name] = async (...args) => {
    const error = refuse(name, args);
    if (error) {
      throw error;
    }
    return promiseVersion(...args);
  };
}
syncBuiltinESMExports();

const print = process.stdout.write.bind(process.stdout);
let output = "";
process.stdout.write = (text) => Boolean((output += text));
process.stderr.write = (text) => Boolean((output += text));

const { cmdInit } = await import("../../src/infra/internal/init.js");
const { unlinkBindings } = await import("../../src/infra/internal/bindings.js");
const { runSyncProfileUseCase } = await import("../../src/app/use-cases/runtime/sync-profile-use-case.js");

async function write(relativePath, content, root = home) {
  const filePath = path.join(root, relativePath);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, "utf8");
}

async function snapshot() {
  const found = {};
  const visit = async (relative) => {
    for (const entry of await fsp.readdir(path.join(home, relative), { withFileTypes: true })) {
      const next = path.join(relative, entry.name);
      if (entry.isSymbolicLink()) {
        found[next] = `link to ${await fsp.readlink(path.join(home, next))}`;
      } else if (entry.isDirectory()) {
        found[next] = "folder";
        await visit(next);
      } else {
        const content = await fsp.readFile(path.join(home, next));
        found[next] = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
      }
    }
  };
  await visit("");
  return found;
}

const differences = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => before[key] !== after[key])
    .sort()
    .map((key) => `${key}: ${before[key] ?? "missing"} -> ${after[key] ?? "missing"}`);

const skill = (name, body) => `---\nname: ${name}\ndescription: Fixture skill ${name}.\n---\n\n${body}\n`;

/** The two versions drop, add and change something of every kind, so going from one to the other makes every sort of write. */
async function writeProfile(version) {
  const [here, gone] = version === "a" ? ["first", "second"] : ["second", "first"];
  await fsp.rm(path.join(pack, "skills", gone), { recursive: true, force: true });
  await write(path.join("skills", here, "SKILL.md"), skill(here, "Only in one version."), pack);
  await write(path.join("skills", "team", "both", "SKILL.md"), skill("both", `In both, version ${version}.`), pack);
  const commands = [{ id: here, name: here, body: "Hello." }, { id: "both", name: "both", body: `Version ${version}.` }];
  await write(path.join("commands", "commands.json"), { schemaVersion: 1, commands }, pack);
  const action = { type: "shell", payload: `echo ${version}` };
  await write(path.join("hooks", "hooks.json"), { schemaVersion: 1, hooks: [{ id: here, name: here, event: "beforeTool", action }] }, pack);
  const servers = { [here]: { command: "node", args: [] }, own: { command: "node", args: [version] } };
  await write(path.join("mcp", "servers.json"), { servers }, pack);
  await write(path.join("instructions", "AGENTS.md"), `Rules, version ${version}.\n`, pack);
}

async function writeAgentHomes() {
  await write(".claude/settings.json", { model: "x" });
  await write(".claude/CLAUDE.md", "My own notes.\n");
  await write(".claude/commands/mine.md", "My command.\n");
  await write(".claude.json", { mcpServers: { own: { command: "node", args: ["mine"], timeout: 5 } }, projects: { a: 1 } });
  await write(".codex/config.toml", "model = \"x\"\n\n[mcp_servers.own]\ncommand = \"node\"\n");
  await write(".gemini/settings.json", { theme: "x" });
  await write(".gemini/skills/first/SKILL.md", skill("first", "My own, with the profile's name."));
}

const errorsFound = [];
const cleanup = [];

/** An agent that saves its settings while a sync runs, after the sync has read them. */
async function runWithBusyAgent() {
  const claude = path.join(home, ".claude.json");
  const { rename } = nodeFs.promises;
  nodeFs.promises.rename = async (from, to) => {
    if (to === path.join(skillsSyncHome, "internal")) {
      const document = JSON.parse(await fsp.readFile(claude, "utf8"));
      await fsp.writeFile(claude, JSON.stringify({ ...document, savedMeanwhile: true }), "utf8");
    }
    return rename(from, to);
  };
  await runSyncProfileUseCase({ profileName: "personal" });
  nodeFs.promises.rename = rename;
  const { savedMeanwhile, mcpServers } = JSON.parse(await fsp.readFile(claude, "utf8"));
  await unlinkBindings();
  const { mcpServers: afterUnlink } = JSON.parse(await fsp.readFile(claude, "utf8"));
  return { savedMeanwhile, servers: Object.keys(mcpServers), own: afterUnlink };
}

/** What the dry run said and what the sync then did to the agents' files, where the two differ. */
function comparePreview(report, before, after) {
  // The two run some seconds apart, and the names of backups hold the time.
  const withoutTime = (name) => name.replace(/\d{8}T\d{6}Z(-\d+)?/, "<time>");
  const isAgentFile = (name) => !name.startsWith(".skills-sync");
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const changed = names.filter((name) => isAgentFile(name) && before[name] !== after[name]);
  const named = report
    .flatMap((entry) => [entry.path, entry.to])
    .filter((item) => item && path.isAbsolute(item))
    .map((item) => withoutTime(path.relative(home, item)));
  const isParent = (name) => after[name] === "folder" && named.some((item) => item.startsWith(name + path.sep));
  const isNamed = (name) => named.includes(withoutTime(name)) || isParent(name);
  const expected = {
    create: (name) => !before[name] || !isAgentFile(name),
    remove: (name) => !after[name],
    keep: (name) => before[name] === after[name]
  };
  return [
    ...changed.filter((name) => !isNamed(name)).map((name) => `the dry run did not mention ${name}`),
    ...report
      // Servers and hooks are entries in a file that is there before and after.
      .filter((entry) => expected[entry.action] && !["mcp", "hooks"].includes(entry.surface))
      .filter((entry) => !expected[entry.action](path.relative(home, entry.path)))
      .map((entry) => `the dry run said ${entry.action} ${entry.path}, and the sync did not`)
  ];
}

/** Runs the sync that is due with each write failing in turn. nextRound prepares the home again after one that went through. */
async function failEveryWrite(label, nextRound) {
  await nextRound();
  let before = await snapshot();
  let failures = 0;
  // A sync that nothing stops shows which writes there are. The one after it then has the same ones again.
  const { report } = await runSyncProfileUseCase({ profileName: "personal", dryRun: true });
  errorsFound.push(...differences(before, await snapshot()).map((change) => ({ label, message: "the dry run changed a file", change })));
  Object.assign(writes, { count: 0, isUnseen: [] });
  await runSyncProfileUseCase({ profileName: "personal" });
  errorsFound.push(...comparePreview(report, before, await snapshot()).map((message) => ({ label, message })));
  const { count, isUnseen } = structuredClone({ ...writes });
  await nextRound();
  before = await snapshot();
  for (let failAt = 1; ; failAt += 1) {
    if (failAt <= count && isUnseen[failAt] && failAt % UNSEEN_WRITE_STEP !== 0) {
      continue;
    }
    output = "";
    Object.assign(writes, { count: 0, failAt, failed: null, isUnseen: [] });
    const error = await runSyncProfileUseCase({ profileName: "personal" }).then(() => null, (thrown) => thrown);
    const { failed } = writes;
    writes.failAt = Infinity;
    if (!failed) {
      if (error) {
        throw error;
      }
      return { label, writes: writes.count, failures };
    }
    if (mode === "stopped" || !error) {
      // The next command clears what a stopped one, or a finished one that could not clean up, left behind.
      await recover();
    }
    if (error) {
      failures += 1;
      const changed = differences(before, await snapshot());
      if (changed.length > 0) {
        errorsFound.push({ label, failed, message: error.message, changed });
        return { label, writes: writes.count, failures };
      }
      continue;
    }
    cleanup.push(failed);
    await nextRound();
    before = await snapshot();
  }
}

async function recover() {
  const { withSyncLock } = await import("../../src/infra/internal/sync-lock.js");
  const { recoverUnfinishedSync } = await import("../../src/infra/internal/undo-log.js");
  await withSyncLock(() => recoverUnfinishedSync());
}

await writeAgentHomes();
await cmdInit({ profile: "personal" });
await writeProfile("a");
if (mode === "busy") {
  print(`${JSON.stringify(await runWithBusyAgent())}\n`);
  process.exit(0);
}
const untouched = path.join(home, "..", `${path.basename(home)}-untouched`);
await fsp.cp(home, untouched, { recursive: true });

const summary = [];
let isFirst = true;
summary.push(
  await failEveryWrite("first sync", async () => {
    if (!isFirst) {
      await unlinkBindings();
      for (const name of await fsp.readdir(home)) {
        await fsp.rm(path.join(home, name), { recursive: true, force: true });
      }
      await fsp.cp(untouched, home, { recursive: true });
    }
    isFirst = false;
  })
);

let version = "a";
summary.push(
  await failEveryWrite("later sync", async () => {
    version = version === "a" ? "b" : "a";
    await writeProfile(version);
    // Edits made in the agents' folders, which a sync saves before it replaces them.
    await write(".claude/commands/both.md", "Edited by hand.\n");
    await write(".claude/CLAUDE.md", "Edited by hand.\n");
    await write(".claude/skills/vendor__team__both/SKILL.md", skill("both", "Edited in the agent's folder."));
  })
);

await unlinkBindings();
await fsp.rm(untouched, { recursive: true, force: true });
print(`${JSON.stringify({ summary, cleanup, errorsFound }, null, 2)}\n`);
