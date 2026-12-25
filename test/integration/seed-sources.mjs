// Local repositories in place of the public ones that the seed profile imports from, so the tests need no network. Git
// reads the addresses from the test home's .gitconfig and finds a folder there.
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const seedRoot = fileURLToPath(new URL("../../src/assets/seed/", import.meta.url));
const readJson = async (...parts) => JSON.parse(await fs.readFile(path.join(seedRoot, ...parts), "utf8"));

// Beside the skills that the seed imports: one that a search for "git" finds, and enough to fill more than one page.
const OTHER_SKILLS = ["skills/git-helper", ...Array.from({ length: 21 }, (_, index) => `skills/other-${index + 1}`)];

const listGitUpstreams = async () => (await readJson("upstreams.json")).upstreams.filter((upstream) => upstream.type === "git");

/** Every skill of the seed profile as `{ upstream, path, name }`, where `name` is what the profile calls it. */
export async function listSeedSkills() {
  const { imports } = await readJson("packs", "personal", "sources.json");
  return imports.flatMap(({ upstream, paths, destPrefix }) =>
    paths.map((skillPath) => ({ upstream, path: skillPath, name: `${destPrefix}/${path.posix.basename(skillPath)}` }))
  );
}

function git(cwd, ...args) {
  const identity = ["-c", "user.name=skills-sync-tests", "-c", "user.email=skills-sync-tests@example.com", "-c", "commit.gpgsign=false"];
  const result = spawnSync("git", [...identity, ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}:\n${result.stderr}`);
  }
}

/** Builds one repository for each upstream of the seed, in a folder of the upstream's name below root. */
export async function createSeedSources(root) {
  const skills = await listSeedSkills();
  for (const { id } of await listGitUpstreams()) {
    const repoPath = path.join(root, id);
    const skillPaths = [...skills.filter((skill) => skill.upstream === id).map((skill) => skill.path), ...OTHER_SKILLS];
    for (const skillPath of skillPaths) {
      const name = path.posix.basename(skillPath);
      await fs.mkdir(path.join(repoPath, skillPath, "scripts"), { recursive: true });
      const text = `---\nname: ${name}\ndescription: Fixture for the skill ${name} of ${id}.\n---\n\n# ${name}\n`;
      await fs.writeFile(path.join(repoPath, skillPath, "SKILL.md"), text, "utf8");
      await fs.writeFile(path.join(repoPath, skillPath, "scripts", "run.sh"), "echo fixture\n", "utf8");
    }
    git(repoPath, "init", "--quiet", "--initial-branch=main");
    // GitHub serves clones that leave out file contents, and single commits by their id.
    git(repoPath, "config", "uploadpack.allowFilter", "true");
    git(repoPath, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(repoPath, "add", "--all");
    git(repoPath, "commit", "--quiet", "--message=fixture");
  }
}

/** Makes git, run with this home, read the seed's upstreams from the repositories below root. */
export async function useSeedSources(homePath, root) {
  const addressOf = (id) => pathToFileURL(path.join(root, id)).href;
  const rules = (await listGitUpstreams()).map(({ id, repo }) => `[url "${addressOf(id)}"]\n\tinsteadOf = ${repo}\n`);
  await fs.writeFile(path.join(homePath, ".gitconfig"), rules.join(""), "utf8");
}
