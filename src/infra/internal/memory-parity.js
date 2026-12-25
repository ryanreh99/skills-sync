import crypto from "node:crypto";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { parseSimpleFrontmatter } from "./core.js";

/**
 * Read-only cross-agent memory parity scan.
 *
 * Claude Code auto memory (`<claudeHome>/projects/<key>/memory/*.md`) is never read by Codex, and
 * Codex memory is generated state that Claude only sees through an imported summary. Rules that
 * must apply in every agent therefore belong in a file both agents load: the owning repository's
 * AGENTS.md or the global instructions file. This scan reports where that is not yet true.
 *
 * It never writes, and findings carry memory names and match locations, never memory bodies.
 */

export const CLAUDE_MEMORY_INDEX_MAX_LINES = 200;
export const CLAUDE_MIRROR_NOTE_PREFIX = "claude-mirror--";
const MIRROR_RETRACTED_MARKER = "RETRACTED:";
const SHARED_MEMORY_PROJECT = "shared";
// Files the mirror script copies from Codex into Claude memory; it never mirrors them back.
const CODEX_MIRROR_FILE_PREFIX = "codex-mirror--";
const CODEX_STORE_NAMES = ["memories", "memories_v2"];
export const CLAUDE_MEMORY_INDEX_MAX_BYTES = 25 * 1024;
export const RULE_MEMORY_TYPES = Object.freeze(new Set(["feedback", "project"]));
const PRESENT_THRESHOLD = 0.5;
const PARTIAL_THRESHOLD = 0.35;
const TRANSCRIPT_HEAD_BYTES = 64 * 1024;
const TRANSCRIPTS_TO_PROBE = 5;

const STOPWORDS = new Set(
  (
    "a an and are as at be been before but by can do does for from has have he her his if in into is it its " +
    "itself may must no not of on once only or our out over same she should so such than that the their them " +
    "then there these they this those to too under until up use used uses using via was were what when where " +
    "which while who why will with without would you your all any each every other also just more most own " +
    "ryan ryans user users wants want rule rules change changes work repo repository repositories " +
    "get gets got even first rather straight immediately always instead already still"
  ).split(/\s+/)
);

export function resolveClaudeHome(env = process.env) {
  const configured = env.CLAUDE_CONFIG_DIR;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return path.resolve(configured.trim());
  }
  return path.join(env.USERPROFILE || env.HOME || os.homedir(), ".claude");
}

export function resolveCodexHome(env = process.env) {
  const configured = env.CODEX_HOME;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return path.resolve(configured.trim());
  }
  return path.join(env.USERPROFILE || env.HOME || os.homedir(), ".codex");
}

/** Claude Code names a project folder by replacing every non-alphanumeric path character with `-`. */
export function encodeClaudeProjectKey(projectPath) {
  return String(projectPath ?? "").replace(/[^A-Za-z0-9]/g, "-");
}

export function tokenize(text) {
  const tokens = String(text ?? "")
    .toLowerCase()
    .replace(/[`*_>#[\]()"']/g, " ")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token) && !/^\d+$/.test(token));
  return [...new Set(tokens.map(stem))];
}

function stem(token) {
  let base = token;
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (base.length > suffix.length + 2 && base.endsWith(suffix) && !base.endsWith("ss")) {
      base = base.slice(0, -suffix.length);
      break;
    }
  }
  return base.length > 3 && base.endsWith("e") ? base.slice(0, -1) : base;
}

/** Split a Markdown file into paragraph / list-item blocks with their 1-based start lines. */
export function splitIntoBlocks(content) {
  const lines = String(content ?? "").split(/\r?\n/);
  const blocks = [];
  let current = null;
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    const startsItem = /^([-*+]|\d+\.)\s+/.test(trimmed) || /^#{1,6}\s/.test(trimmed);
    if (trimmed.length === 0 || startsItem) {
      if (current) {
        blocks.push(current);
      }
      current = trimmed.length === 0 ? null : { line: index + 1, text: trimmed };
      return;
    }
    if (current) {
      current.text += ` ${trimmed}`;
    } else {
      current = { line: index + 1, text: trimmed };
    }
  });
  if (current) {
    blocks.push(current);
  }
  return blocks;
}

/**
 * Score how much of a memory's rule vocabulary appears in one place of an owner file. A window of a
 * block and its neighbours tolerates a rule that spans adjacent bullets.
 *
 * @param {string[]} memoryTokens
 * @param {{ filePath: string, blocks: { line: number, text: string }[] }[]} owners
 */
export function scoreRuleCoverage(memoryTokens, owners) {
  if (memoryTokens.length === 0) {
    return { status: "unknown", score: 0, location: null };
  }
  let best = { score: 0, location: null };
  for (const owner of owners) {
    const blockTokens = owner.blocks.map((block) => new Set(tokenize(block.text)));
    owner.blocks.forEach((block, index) => {
      const window = new Set([
        ...(blockTokens[index - 1] ?? []),
        ...blockTokens[index],
        ...(blockTokens[index + 1] ?? [])
      ]);
      const matched = memoryTokens.filter((token) => window.has(token)).length;
      const score = matched / memoryTokens.length;
      if (score > best.score) {
        best = { score, location: { filePath: owner.filePath, line: block.line } };
      }
    });
  }
  const status =
    best.score >= PRESENT_THRESHOLD ? "present" : best.score >= PARTIAL_THRESHOLD ? "partial" : "missing";
  return { status, score: Math.round(best.score * 100) / 100, location: best.location };
}

async function readTextIfFile(filePath) {
  try {
    const stats = await fs.stat(filePath);
    return stats.isFile() ? await fs.readFile(filePath, "utf8") : null;
  } catch {
    return null;
  }
}

async function readHead(filePath, maxBytes) {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await fs.read(handle, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fs.close(handle);
  }
}

/** Recover a project's real path from the `cwd` recorded in its session transcripts. */
export async function resolveClaudeProjectPath(projectDir) {
  const key = path.basename(projectDir);
  let entries = [];
  try {
    entries = await fs.readdir(projectDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const transcripts = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const fullPath = path.join(projectDir, entry.name);
      const stats = await fs.stat(fullPath);
      transcripts.push({ fullPath, mtimeMs: stats.mtimeMs });
    }
  }
  transcripts.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const transcript of transcripts.slice(0, TRANSCRIPTS_TO_PROBE)) {
    const head = await readHead(transcript.fullPath, TRANSCRIPT_HEAD_BYTES);
    for (const line of head.split(/\r?\n/)) {
      if (!line.includes('"cwd"')) {
        continue;
      }
      try {
        const cwd = JSON.parse(line).cwd;
        if (typeof cwd === "string" && encodeClaudeProjectKey(cwd) === key) {
          return cwd;
        }
      } catch {
        // A truncated last line of the head buffer is expected; keep scanning.
      }
    }
  }
  return null;
}

async function findGitRoot(startPath) {
  let current = path.resolve(startPath);
  for (;;) {
    if (await fs.pathExists(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function parseMemoryIndexLinks(indexContent) {
  const links = [];
  for (const match of String(indexContent ?? "").matchAll(/\]\(([^)\s]+\.md)\)/g)) {
    links.push(match[1]);
  }
  return links;
}

// `/close` is a command and `/api/users` a route, so only paths below a usual top folder count. On Windows
// they name a file of another computer.
const POSIX_PATH = /`(\/(?:Users|home|root|opt|etc|usr|var|tmp|private|srv|mnt|media|Volumes)\/[^`]+)`/g;

/** Absolute paths written in a memory (drive paths, `~/` paths and, outside Windows, `/home/...`), minus placeholders. */
export function extractReferencedPaths(body, { platform = process.platform } = {}) {
  const found = new Set();
  const patterns = [
    /`([A-Za-z]:[\\/][^`]+)`/g,
    /`(~[\\/][^`]+)`/g,
    /(?<![\w`])([A-Za-z]:\\[^\s`'",;)]+)/g,
    ...(platform === "win32" ? [] : [POSIX_PATH])
  ];
  for (const pattern of patterns) {
    for (const match of String(body ?? "").matchAll(pattern)) {
      const candidate = match[1].trim().replace(/[.:]+$/, "");
      if (/[<>*{}$%]|\s-{1,2}\w/.test(candidate) || candidate.includes(" ")) {
        continue;
      }
      found.add(candidate);
    }
  }
  return [...found];
}

function expandHome(rawPath, homeDir) {
  return rawPath.startsWith("~") ? path.join(homeDir, rawPath.slice(2)) : rawPath;
}

function mirrorSlug(text, limit = 60) {
  const cleaned = String(text).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "");
  return cleaned.slice(0, limit).replace(/[-._]+$/, "") || "x";
}

/**
 * Name of the Codex ad-hoc note that a Claude-to-Codex memory mirror hook writes for one source.
 * Must stay byte-identical to the mirror script's note_name().
 */
export function claudeMirrorNoteName(key, label) {
  const digest = crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 10);
  return `${CLAUDE_MIRROR_NOTE_PREFIX}${mirrorSlug(label)}--${digest}.md`;
}

function normalizeMemoryBody(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").trim();
}

/** Notes folders of the Codex memory stores that exist, and whether any mirrored note is present. */
async function loadMirrorState(codexHome) {
  const stores = [];
  for (const name of CODEX_STORE_NAMES) {
    if (!(await fs.pathExists(path.join(codexHome, name)))) {
      continue;
    }
    const notesDir = path.join(codexHome, name, "extensions", "ad_hoc", "notes");
    let notes = [];
    try {
      notes = (await fs.readdir(notesDir)).filter((file) => file.startsWith(CLAUDE_MIRROR_NOTE_PREFIX) && file.endsWith(".md"));
    } catch {
      notes = [];
    }
    stores.push({ name, notesDir, notes: new Set(notes) });
  }
  return { stores, active: stores.some((store) => store.notes.size > 0) };
}

/** Compare one source with its mirrored note in every store: returns per-store "fresh" | "missing" | "stale". */
async function mirrorStatusFor(mirror, noteName, body) {
  const expected = normalizeMemoryBody(body);
  const statuses = [];
  for (const store of mirror.stores) {
    if (!store.notes.has(noteName)) {
      statuses.push({ store: store.name, status: "missing" });
      continue;
    }
    const note = normalizeMemoryBody(await readTextIfFile(path.join(store.notesDir, noteName)));
    const fresh = note.includes(expected) && !note.includes(MIRROR_RETRACTED_MARKER);
    statuses.push({ store: store.name, status: fresh ? "fresh" : "stale", notePath: path.join(store.notesDir, noteName) });
  }
  return statuses;
}

/** Files a global instructions file imports with `@path` lines, excluding Codex memory summaries. */
export function parseInstructionImports(content, instructionsPath, homeDir = os.homedir()) {
  const imports = [];
  for (const line of String(content ?? "").split(/\r?\n/)) {
    const match = line.trim().match(/^@(\S+)$/);
    if (!match || /memory_summary\.md$/i.test(match[1])) {
      continue;
    }
    const raw = match[1];
    const expanded = raw.startsWith("~") ? path.join(homeDir, raw.slice(2)) : raw;
    imports.push(path.isAbsolute(expanded) ? expanded : path.resolve(path.dirname(instructionsPath), expanded));
  }
  return imports;
}

/** Determine Codex's active memory store from config.toml and the directories present. */
export async function detectCodexMemoryStore(codexHome) {
  const config = (await readTextIfFile(path.join(codexHome, "config.toml"))) ?? "";
  const section = config.match(/^\[memories\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1] ?? "";
  const featureEnabled = /^\s*memories\s*=\s*true\b/m.test(
    config.match(/^\[features\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1] ?? ""
  );
  const versionRaw = section.match(/^\s*version\s*=\s*"?([^"\s#]+)"?/m)?.[1] ?? null;
  const dualWrite = /^\s*dual_write\s*=\s*true\b/m.test(section);
  const v1Dir = path.join(codexHome, "memories");
  const v2Dir = path.join(codexHome, "memories_v2");
  const v1Exists = await fs.pathExists(v1Dir);
  const v2Exists = await fs.pathExists(v2Dir);

  let active = null;
  let reason;
  if (versionRaw) {
    active = versionRaw.includes("2") ? "memories_v2" : "memories";
    reason = `memories.version = ${versionRaw}`;
  } else if (v1Exists) {
    active = "memories";
    reason = "no memories.version and memories/ exists, so Codex keeps the v1 store";
  } else if (v2Exists) {
    active = "memories_v2";
    reason = "no memories.version and only memories_v2/ exists";
  } else {
    reason = "no Codex memory store found";
  }

  const summaryStats = async (dir) => {
    try {
      return (await fs.stat(path.join(dir, "memory_summary.md"))).mtimeMs;
    } catch {
      return null;
    }
  };
  return {
    featureEnabled,
    version: versionRaw,
    dualWrite,
    active,
    reason,
    stores: {
      memories: { exists: v1Exists, summaryMtimeMs: await summaryStats(v1Dir) },
      memories_v2: { exists: v2Exists, summaryMtimeMs: await summaryStats(v2Dir) }
    }
  };
}

/** Which Codex memory summaries a global instructions file imports or names. */
export function findCodexSummaryReferences(instructionsContent) {
  const stores = new Set();
  for (const match of String(instructionsContent ?? "").matchAll(/\.codex[\\/](memories(?:_v2)?)[\\/]memory_summary\.md/g)) {
    stores.add(match[1]);
  }
  return [...stores];
}

function pushFinding(findings, finding) {
  findings.push({ location: null, ...finding });
}

function memoryRuleTokens(frontmatter, projectPath) {
  const projectTokens = new Set(tokenize(path.basename(projectPath ?? "")));
  const text = `${String(frontmatter.name ?? "").replace(/-/g, " ")} ${frontmatter.description ?? ""}`
    .replace(/[A-Za-z]:[\\/][^\s`'",;)]*/g, " ")
    .replace(/~[\\/][^\s`'",;)]*/g, " ");
  return tokenize(text).filter((token) => !projectTokens.has(token));
}

async function loadOwner(filePath) {
  const content = await readTextIfFile(filePath);
  return content === null ? null : { filePath, blocks: splitIntoBlocks(content) };
}

/**
 * The one folder every Claude project shares when user settings set `autoMemoryDirectory`, or null.
 * The mirror script keys its notes for this folder as `shared/<file>`; keep SHARED_MEMORY_PROJECT in step.
 */
async function readSharedMemoryDir(claudeHome, homeDir) {
  const raw = await readTextIfFile(path.join(claudeHome, "settings.json"));
  if (raw === null) {
    return null;
  }
  try {
    const value = JSON.parse(raw)?.autoMemoryDirectory;
    return typeof value === "string" && value.trim() ? path.resolve(expandHome(value.trim(), homeDir)) : null;
  } catch {
    return null;
  }
}

function isSamePath(left, right) {
  const normalize = (value) => (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value));
  return normalize(left) === normalize(right);
}

/**
 * @param {{ claudeHome: string, codexHome: string, globalInstructionsPath?: string | null, homeDir?: string }} options
 */
export async function runMemoryParityScan({ claudeHome, codexHome, globalInstructionsPath = null, homeDir = os.homedir() }) {
  const findings = [];
  const summary = { claudeProjects: 0, claudeMemories: 0, ruleMemories: 0, present: 0, partial: 0, missing: 0 };

  const globalInstructions = globalInstructionsPath ? await readTextIfFile(globalInstructionsPath) : null;
  const globalOwner = globalInstructions === null ? null : { filePath: globalInstructionsPath, blocks: splitIntoBlocks(globalInstructions) };
  const importedOwners = [];
  if (globalInstructions !== null) {
    for (const importedPath of parseInstructionImports(globalInstructions, globalInstructionsPath, homeDir)) {
      const owner = await loadOwner(importedPath);
      if (owner) {
        importedOwners.push(owner);
      }
    }
  }
  const mirror = await loadMirrorState(codexHome);
  const expectedMirrorNotes = new Set();
  summary.mirror = { active: mirror.active, stores: mirror.stores.length, fresh: 0, missing: 0, stale: 0, orphaned: 0 };
  const recordMirror = async ({ key, label, body, subject, sourcePath }) => {
    const noteName = claudeMirrorNoteName(key, label);
    expectedMirrorNotes.add(noteName);
    const statuses = await mirrorStatusFor(mirror, noteName, body);
    for (const entry of statuses) {
      summary.mirror[entry.status] += 1;
      if (entry.status === "fresh") {
        continue;
      }
      pushFinding(findings, {
        id: "M7",
        severity: "warn",
        subject,
        message:
          entry.status === "missing"
            ? `Claude memory is not mirrored to Codex ${entry.store}/ (${noteName}); run mirror_memory.py and check its hook log.`
            : `Mirrored note in Codex ${entry.store}/ is out of date or retracted; run mirror_memory.py.`,
        location: { filePath: entry.notePath ?? sourcePath, line: null }
      });
    }
    return statuses.length > 0 && statuses.every((entry) => entry.status === "fresh");
  };
  if (!globalOwner) {
    pushFinding(findings, {
      id: "M0",
      severity: "info",
      subject: "global instructions",
      message: "No global instructions file found; rules are checked against repository AGENTS.md files only."
    });
  }

  const projectsRoot = path.join(claudeHome, "projects");
  let projectEntries = [];
  try {
    projectEntries = await fs.readdir(projectsRoot, { withFileTypes: true });
  } catch {
    pushFinding(findings, {
      id: "M0",
      severity: "info",
      subject: "claude",
      message: `No Claude projects directory at ${projectsRoot}.`
    });
  }

  const sharedMemoryDir = await readSharedMemoryDir(claudeHome, homeDir);
  summary.sharedMemoryDir = sharedMemoryDir;
  const memoryFolders = projectEntries
    .filter((item) => item.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((item) => ({ name: item.name, projectDir: path.join(projectsRoot, item.name), shared: false }))
    .map((folder) => ({ ...folder, memoryDir: path.join(folder.projectDir, "memory") }))
    .filter((folder) => !sharedMemoryDir || !isSamePath(folder.memoryDir, sharedMemoryDir));
  if (sharedMemoryDir) {
    memoryFolders.push({ name: SHARED_MEMORY_PROJECT, projectDir: null, memoryDir: sharedMemoryDir, shared: true });
  }

  for (const entry of memoryFolders) {
    const { projectDir, memoryDir } = entry;
    let memoryFiles = [];
    try {
      memoryFiles = (await fs.readdir(memoryDir)).filter((name) => name.toLowerCase().endsWith(".md")).sort();
    } catch {
      continue;
    }
    if (memoryFiles.length === 0) {
      continue;
    }
    if (!entry.shared) {
      summary.claudeProjects += 1;
    }

    const projectPath = entry.shared ? null : await resolveClaudeProjectPath(projectDir);
    const repoRoot = projectPath && (await fs.pathExists(projectPath)) ? await findGitRoot(projectPath) : null;
    const subject = entry.shared ? "shared memory folder" : projectPath ?? entry.name;
    if (!repoRoot && !entry.shared) {
      pushFinding(findings, {
        id: "M2",
        severity: "warn",
        subject,
        message: projectPath
          ? `Memory is stored under a project that is no longer a repository on disk (${memoryFiles.length} file(s)); Claude only loads it there. Move durable facts to a real owner and delete the folder's memory.`
          : `Cannot resolve the project path for memory folder '${entry.name}' (${memoryFiles.length} file(s)); no session transcript records its directory.`,
        location: { filePath: memoryDir, line: null }
      });
    }

    const indexContent = memoryFiles.includes("MEMORY.md") ? await readTextIfFile(path.join(memoryDir, "MEMORY.md")) : null;
    if (indexContent !== null) {
      const lineCount = indexContent.split(/\r?\n/).length;
      const byteCount = Buffer.byteLength(indexContent, "utf8");
      if (lineCount > CLAUDE_MEMORY_INDEX_MAX_LINES || byteCount > CLAUDE_MEMORY_INDEX_MAX_BYTES) {
        pushFinding(findings, {
          id: "M6",
          severity: "warn",
          subject,
          message: `MEMORY.md is ${lineCount} lines / ${byteCount} bytes; Claude loads only the first ${CLAUDE_MEMORY_INDEX_MAX_LINES} lines or 25KB at startup.`,
          location: { filePath: path.join(memoryDir, "MEMORY.md"), line: null }
        });
      }
      const indexed = new Set(parseMemoryIndexLinks(indexContent).map((link) => path.basename(link)));
      for (const link of indexed) {
        if (!memoryFiles.includes(link)) {
          pushFinding(findings, {
            id: "M6",
            severity: "warn",
            subject,
            message: `MEMORY.md links '${link}', which does not exist.`,
            location: { filePath: path.join(memoryDir, "MEMORY.md"), line: null }
          });
        }
      }
      for (const name of memoryFiles.filter((file) => file !== "MEMORY.md" && !indexed.has(file))) {
        pushFinding(findings, {
          id: "M6",
          severity: "warn",
          subject,
          message: `Memory '${name}' is not listed in MEMORY.md, so Claude will not find it at startup.`,
          location: { filePath: path.join(memoryDir, name), line: null }
        });
      }
    }

    const repoOwner = repoRoot ? await loadOwner(path.join(repoRoot, "AGENTS.md")) : null;
    const owners = [repoOwner, globalOwner, ...importedOwners].filter(Boolean);

    for (const name of memoryFiles.filter((file) => file !== "MEMORY.md")) {
      summary.claudeMemories += 1;
      const filePath = path.join(memoryDir, name);
      const content = (await readTextIfFile(filePath)) ?? "";
      const { frontmatter, bodyLines } = parseSimpleFrontmatter(content);
      const memoryName = frontmatter.name || name.replace(/\.md$/i, "");

      for (const referenced of extractReferencedPaths(bodyLines.join("\n"))) {
        if (!(await fs.pathExists(expandHome(referenced, homeDir)))) {
          pushFinding(findings, {
            id: "M3",
            severity: "warn",
            subject: memoryName,
            message: `References a path that no longer exists: ${referenced}`,
            location: { filePath, line: null }
          });
        }
      }

      const mirrored = mirror.active && !name.startsWith(CODEX_MIRROR_FILE_PREFIX)
        ? await recordMirror({
            key: `${entry.name}/${name}`,
            label: `${entry.name.slice(-30)}--${name.replace(/\.md$/i, "")}`,
            body: content,
            subject: memoryName,
            sourcePath: filePath
          })
        : false;

      const type = String(frontmatter.type ?? "").toLowerCase();
      if (!repoRoot || !RULE_MEMORY_TYPES.has(type)) {
        continue;
      }
      summary.ruleMemories += 1;
      const coverage = scoreRuleCoverage(memoryRuleTokens(frontmatter, repoRoot), owners);
      if (coverage.status === "present") {
        summary.present += 1;
        continue;
      }
      if (coverage.status === "partial") {
        summary.partial += 1;
      } else {
        summary.missing += 1;
      }
      const ownerHint = repoOwner ? `${path.join(repoRoot, "AGENTS.md")}` : `${repoRoot} (it has no AGENTS.md)`;
      const closest = coverage.location ? ` Closest match: ${coverage.location.filePath}:${coverage.location.line}.` : "";
      pushFinding(findings, {
        id: "M1",
        severity: coverage.status === "missing" && !mirrored ? "warn" : "info",
        subject: memoryName,
        message: mirrored
          ? `Claude ${type} memory reaches Codex only as a mirrored note, which Codex treats as advisory and consolidates later. If it must always apply, promote it to ${ownerHint} or the shared memory file; ignore if it is Claude-specific.${closest}`
          : coverage.status === "missing"
            ? `Claude-only ${type} memory: no matching rule in ${ownerHint} or the global instructions, so Codex never sees it. Ignore if it is Claude-specific.`
            : `Claude ${type} memory is only partly reflected (score ${coverage.score}); complete the closest match, or ignore if it is Claude-specific.${closest}`,
        location: { filePath, line: null }
      });
    }
  }

  if (mirror.active) {
    for (const store of mirror.stores) {
      for (const noteName of store.notes) {
        if (!noteName.startsWith(`${CLAUDE_MIRROR_NOTE_PREFIX}global--`)) {
          continue;
        }
        const note = (await readTextIfFile(path.join(store.notesDir, noteName))) ?? "";
        const source = note.match(/^Source: (.+)$/m)?.[1]?.trim();
        const content = source ? await readTextIfFile(source) : null;
        if (content !== null && !expectedMirrorNotes.has(noteName)) {
          await recordMirror({ key: "global", label: "global", body: content, subject: "shared global memory", sourcePath: source });
        }
      }
    }
    for (const store of mirror.stores) {
      for (const noteName of [...store.notes].sort()) {
        if (expectedMirrorNotes.has(noteName)) {
          continue;
        }
        const note = (await readTextIfFile(path.join(store.notesDir, noteName))) ?? "";
        if (note.includes(MIRROR_RETRACTED_MARKER)) {
          continue;
        }
        summary.mirror.orphaned += 1;
        pushFinding(findings, {
          id: "M7",
          severity: "warn",
          subject: noteName,
          message: `Mirrored note in Codex ${store.name}/ has no source Claude memory and is not retracted; run mirror_memory.py.`,
          location: { filePath: path.join(store.notesDir, noteName), line: null }
        });
      }
    }
  }

  const codexStore = await detectCodexMemoryStore(codexHome);
  summary.codexStore = codexStore.active;
  if (codexStore.active) {
    const referenced = findCodexSummaryReferences(globalInstructions);
    const inactive = referenced.filter((store) => store !== codexStore.active);
    if (inactive.length > 0) {
      pushFinding(findings, {
        id: "M4",
        severity: "error",
        subject: "codex memory store",
        message: `Global instructions import ${inactive.map((store) => `${store}/memory_summary.md`).join(", ")}, but Codex's active store is ${codexStore.active}/ (${codexStore.reason}).`,
        location: globalInstructionsPath ? { filePath: globalInstructionsPath, line: null } : null
      });
    } else if (globalOwner && referenced.length === 0) {
      pushFinding(findings, {
        id: "M4",
        severity: "info",
        subject: "codex memory store",
        message: `Global instructions do not import Codex's ${codexStore.active}/memory_summary.md, so Claude does not see Codex memory.`
      });
    }
    const other = codexStore.active === "memories" ? "memories_v2" : "memories";
    const activeMtime = codexStore.stores[codexStore.active].summaryMtimeMs;
    const otherMtime = codexStore.stores[other].summaryMtimeMs;
    if (activeMtime !== null && otherMtime !== null && otherMtime - activeMtime > 3 * 24 * 60 * 60 * 1000) {
      pushFinding(findings, {
        id: "M4",
        severity: "warn",
        subject: "codex memory store",
        message: `${other}/memory_summary.md is more than 3 days newer than the active ${codexStore.active}/ summary; Codex may have migrated stores.`
      });
    }

    const preferences = await readTextIfFile(path.join(codexHome, codexStore.active, "user-preferences.md"));
    if (preferences !== null) {
      for (const block of splitIntoBlocks(preferences).filter((item) => /^[-*+]\s/.test(item.text))) {
        const tokens = tokenize(block.text);
        const coverage = scoreRuleCoverage(tokens, globalOwner ? [globalOwner] : []);
        if (coverage.status === "missing") {
          pushFinding(findings, {
            id: "M5",
            severity: "info",
            subject: "codex user preference",
            message: "A Codex user preference has no match in the global instructions, so Claude only sees it if the imported summary carries it.",
            location: { filePath: path.join(codexHome, codexStore.active, "user-preferences.md"), line: block.line }
          });
        }
      }
    }
  }

  return { findings, summary, codexStore };
}

export function memoryParityHasErrors(result) {
  return result.findings.some((finding) => finding.severity === "error");
}
