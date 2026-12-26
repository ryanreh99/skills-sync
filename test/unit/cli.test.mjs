import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COMMAND_HINTS, checkCommandName, findCommand, listCommands, visibleOptions } from "../../src/presentation/cli/command-list.js";
import { createProgram } from "../../src/presentation/cli/program.js";
import { getCompletionSuggestions } from "../../src/presentation/shell/completion.js";
import { createShellExplorerTree, placeRemainingCommands } from "../../src/presentation/shell/explorer.js";
import { shouldHandoffShellCommand } from "../../src/presentation/shell/shell-tui.js";
import { PROFILE_AWARE_COMMANDS, SHELL_SHORTCUTS, findShellExplorerShortcutTargetId } from "../../src/presentation/shell/shell-shared.js";

const srcRoot = fileURLToPath(new URL("../../src/", import.meta.url));

async function readSourceFiles() {
  const names = (await fs.readdir(srcRoot, { recursive: true })).filter((name) => name.endsWith(".js"));
  return Promise.all(
    names.map(async (name) => {
      const filePath = path.join(srcRoot, name);
      return { filePath, text: await fs.readFile(filePath, "utf8") };
    })
  );
}

const longNames = (command) => visibleOptions(command).map((option) => option.long);
const optionsIn = (text) => [...text.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map(([option]) => option);
/** The part of the words that names a command: "list skills" of "list skills --detail full". */
const nameOf = (program, words) => words.slice(0, findCommand(program, words).depth).join(" ");
const flattenNodes = (nodes) => nodes.flatMap((node) => [node, ...flattenNodes(node.children ?? [])]);
const listActions = (nodes) => flattenNodes(nodes).filter((node) => node.kind === "action");
const relative = (filePath) => path.relative(srcRoot, filePath).split(path.sep).join("/");

/**
 * File -> the project files its imports name. Static ones only, which load before the first line of the file runs, unless
 * `withDynamic` says that import() counts for that file too.
 */
async function readImports({ withDynamic = () => false } = {}) {
  const imports = new Map();
  for (const { filePath, text } of await readSourceFiles()) {
    const targets = [
      ...text.matchAll(/^(?:import|export)\s[^;"]*?from "(\.[^"]+)";/gm),
      ...(withDynamic(relative(filePath)) ? text.matchAll(/import\("(\.[^"]+)"\)/g) : [])
    ];
    imports.set(relative(filePath), targets.map((match) => relative(path.resolve(path.dirname(filePath), match[1]))));
  }
  return imports;
}

test("help, --version and a mistyped command load no code that a command needs to run", async () => {
  const imports = await readImports();
  const loaded = new Set();
  const visit = (file) => {
    if (!loaded.has(file)) {
      loaded.add(file);
      imports.get(file).forEach(visit);
    }
  };
  visit("index.js");
  const needed = [...loaded].filter((file) => /^(app|infra|domain|presentation\/shell)\//.test(file));
  assert.deepEqual(needed, ["infra/internal/terminal-ui.js"]);
});

test("no file imports itself through other files", async () => {
  // In presentation the CLI starts the shell with import(), and the shell reads the command list. Elsewhere import() hides a cycle.
  const imports = await readImports({ withDynamic: (file) => !file.startsWith("presentation/") });
  const checked = new Set();
  const visit = (file, trail) => {
    assert.equal(trail.includes(file), false, `import cycle: ${[...trail.slice(trail.indexOf(file)), file].join(" -> ")}`);
    if (!checked.has(file)) {
      imports.get(file).forEach((target) => visit(target, [...trail, file]));
      checked.add(file);
    }
  };
  [...imports.keys()].forEach((file) => visit(file, []));
});

test("every function that loads on demand exists", async () => {
  let checked = 0;
  const files = (await readSourceFiles()).filter(({ filePath }) => !filePath.endsWith("lazy.js"));
  for (const { filePath, text } of files) {
    const uses = [...text.matchAll(/const \{([^}]+)\} = lazyFunctions\(\s*\(\) => import\("([^"]+)"\)\s*\);/g)];
    const written = [...text.matchAll(/ = lazyFunctions\(/g)].length;
    assert.equal(uses.length, written, `${relative(filePath)} uses lazyFunctions in a form this test cannot read.`);
    for (const [, names, target] of uses) {
      const loaded = await import(pathToFileURL(path.resolve(path.dirname(filePath), target)));
      for (const name of names.split(",").map((item) => item.trim())) {
        assert.equal(typeof loaded[name], "function", `${relative(filePath)} loads ${name}, which ${target} does not export.`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 30, "the commands should load their code on demand.");
});

/** The inline code of docs/commands.md, without the program's own name. */
async function readDocumentedCode() {
  const text = await fs.readFile(new URL("../../docs/commands.md", import.meta.url), "utf8");
  return [...text.matchAll(/^(- )?.*$/gm)].flatMap(([line, bullet]) =>
    [...line.matchAll(/`([^`]+)`/g)].map(([, code], index) => ({
      code: code.replace(/^skills-sync /, ""),
      // `- `command [options]`` describes a command in full. Everywhere else a command is only mentioned.
      isUsage: Boolean(bullet) && index === 0 && line.startsWith("- `")
    }))
  );
}

test("docs/commands.md names every command and option that help shows, and nothing else", async () => {
  const program = createProgram();
  const documented = new Map(listCommands(program).map(({ name }) => [name, { options: new Set(), args: null }]));
  const everyOption = new Set([program, ...listCommands(program).map((item) => item.command)].flatMap((command) => longNames(command)));
  const rootOptions = new Set();

  for (const { code, isUsage } of await readDocumentedCode()) {
    const words = code.split(" ");
    const { command, depth } = findCommand(program, words);
    if (depth === 0) {
      for (const option of optionsIn(code).filter((item) => item !== "--help")) {
        assert.ok(everyOption.has(option), `docs/commands.md mentions ${option}, which no command has: ${code}`);
        rootOptions.add(option);
      }
      continue;
    }
    const name = nameOf(program, words);
    if (command.commands.length > 0) {
      assert.doesNotMatch(words[depth] ?? "", /^[a-z]/, `docs/commands.md names an unknown command: ${code}`);
      continue;
    }
    for (const option of optionsIn(code)) {
      assert.ok(longNames(command).includes(option), `docs/commands.md gives ${name} the option ${option}, which it does not have.`);
    }
    if (isUsage && documented.has(name)) {
      const entry = documented.get(name);
      optionsIn(code).forEach((option) => entry.options.add(option));
      entry.args ??= code.slice(name.length).split(/ (?:\[?--)/)[0].trim();
    }
  }

  for (const { name, command } of listCommands(program)) {
    const { options, args } = documented.get(name);
    const expectedArgs = command.registeredArguments.map((item) => (item.required ? `<${item.name()}>` : `[${item.name()}]`)).join(" ");
    assert.equal(args, expectedArgs, `docs/commands.md should have a line for \`${name}\` with its arguments.`);
    assert.deepEqual([...options].sort(), longNames(command).sort(), `the options of \`${name}\` in docs/commands.md`);
  }
  assert.ok(rootOptions.has("--version"), "docs/commands.md should name --version.");
});

test("the shell completes and offers what the commands accept", () => {
  assert.deepEqual(getCompletionSuggestions("sync --a"), ["--agents"]);
  assert.deepEqual(getCompletionSuggestions("workspace export "), ["--output", "--include-lock"]);
  assert.deepEqual(getCompletionSuggestions("doctor --"), ["--profile", "--memory", "--skills", "--format"]);
  assert.deepEqual(getCompletionSuggestions("profile set-s"), ["set-skill"]);
  assert.deepEqual(getCompletionSuggestions("/agents"), ["/agents inventory", "/agents drift"]);
  assert.deepEqual(getCompletionSuggestions("nothing here"), []);
  assert.equal(getCompletionSuggestions("").includes("shell"), false, "the shell cannot start itself.");
  assert.equal(getCompletionSuggestions("list upstream-content --vers").includes("--versbose"), false);
});

test("the Explorer offers every command except those it leaves out on purpose", () => {
  const program = createProgram();
  const actions = listActions(createShellExplorerTree());
  for (const { label } of actions) {
    const { command, depth } = findCommand(program, label.split(" "));
    assert.ok(depth > 0 && command.commands.length === 0, `the Explorer offers '${label}', which is not a command.`);
    const unknown = optionsIn(label).filter((option) => !longNames(command).includes(option));
    assert.deepEqual(unknown, [], `the Explorer offers '${label}' with an option it does not have.`);
  }
  const offered = new Set(actions.map(({ label }) => nameOf(program, label.split(" "))));
  const left = listCommands(program).map(({ name }) => name).filter((name) => !offered.has(name));
  assert.deepEqual(left, ["workspace export", "workspace backup", "workspace import", "workspace diff", "workspace sync", "shell"]);

  const [more] = placeRemainingCommands(listCommands(program), createShellExplorerTree().filter((node) => node.id !== "mcps"));
  assert.equal(more.label, "More commands");
  assert.ok(listActions([more]).some((action) => action.command === "profile set-mcp " && action.mode === "prefill"));
  for (const shortcut of SHELL_SHORTCUTS) {
    const target = findShellExplorerShortcutTargetId(shortcut);
    const nodes = flattenNodes(createShellExplorerTree());
    assert.ok(nodes.some(({ id }) => id === target), `'${shortcut}' opens '${target}', which is not in the Explorer.`);
  }
});

test("the shell hands init --from to the terminal when it is going to ask", () => {
  assert.equal(shouldHandoffShellCommand(["init", "--from", "owner/setup"]), true);
  assert.equal(shouldHandoffShellCommand(["init", "--from", "owner/setup", "--yes"]), false);
  assert.equal(shouldHandoffShellCommand(["init", "--seed"]), false);
});

test("hints and shell defaults name commands that exist", () => {
  const program = createProgram();
  for (const [typed, hint] of Object.entries(COMMAND_HINTS)) {
    assert.throws(() => checkCommandName(program, typed.split(" ")), { code: "unknown-command", message: new RegExp(`'${hint}'`) });
    assert.equal(findCommand(program, hint.split(" ")).command.commands.length, 0, `'${hint}' should be a command.`);
  }
  for (const name of PROFILE_AWARE_COMMANDS) {
    assert.ok(longNames(findCommand(program, [name]).command).includes("--profile"), `${name} should take --profile.`);
  }
});
