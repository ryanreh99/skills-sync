import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCliWithInput } from "../helpers.mjs";

// MCP servers from the profile to each agent's file and back: adoption, headers, references to environment
// variables, and what a sync copies. Every scenario has its own home under os.tmpdir().

async function write(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

const read = (filePath) => fs.readFile(filePath, "utf8");
const readJson = async (filePath) => JSON.parse(await read(filePath));

async function withHome(label, fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `skills-sync-mcp-${label}-`));
  const env = { HOME: home, USERPROFILE: home, SKILLS_SYNC_HOME: path.join(home, ".skills-sync") };
  const cli = (args, expectedStatus = 0) => runCliWithInput(args, { env, expectedStatus });
  const files = {
    claude: path.join(home, ".claude.json"),
    codex: path.join(home, ".codex", "config.toml"),
    cursor: path.join(home, ".cursor", "mcp.json"),
    copilot: path.join(home, ".copilot", "mcp-config.json"),
    gemini: path.join(home, ".gemini", "settings.json")
  };
  try {
    await write(files.claude, '{"mcpServers": {}, "oauthAccount": {"emailAddress": "me@example.com"}}\n');
    await write(files.codex, 'model = "x"\n');
    await write(files.cursor, '{"mcpServers": {}}\n');
    await write(files.copilot, '{"mcpServers": {}}\n');
    await write(files.gemini, '{"ui": {"theme": "own-theme"}}\n');
    // An agent counts as installed when its folder holds a file of its own.
    await write(path.join(home, ".claude", "settings.json"), '{"model": "x"}\n');
    await write(path.join(home, ".copilot", "own.json"), '{"id": 1}\n');
    cli(["init"]);
    cli(["use", "personal"]);
    await fn({
      home,
      cli,
      files,
      profileServers: async () =>
        (await readJson(path.join(home, ".skills-sync", "workspace", "packs", "personal", "mcp", "servers.json"))).servers
    });
  } finally {
    // unlink removes the links into the runtime first, so the recursive delete follows none.
    cli(["unlink"]);
    await fs.rm(home, { recursive: true, force: true });
  }
}

const OWN_CODEX_SERVERS = `model = "x"

[mcp_servers.docs]
command = "npx" # the package runner
args = [
  "-y",
  "docs-server", # pinned below
  "--port=3000",
] # keep in step with the wiki
startup_timeout_sec = 45

[mcp_servers.single]
command = 'node'
args = ['server.js', "--name", 'two words']
env = { 'API_MODE' = 'fast' }
`;

async function runAdoptionChecks() {
  await withHome("adopt", async ({ cli, files, profileServers }) => {
    await fs.writeFile(files.codex, OWN_CODEX_SERVERS, "utf8");
    cli(["sync"]);
    cli(["agents", "drift", "--adopt", "docs", "--adopt", "single"]);
    const servers = await profileServers();
    assert.deepEqual(servers.docs, { command: "npx", args: ["-y", "docs-server", "--port=3000"] });
    assert.deepEqual(servers.single, { command: "node", args: ["server.js", "--name", "two words"], env: { API_MODE: "fast" } });
    const toml = await read(files.codex);
    assert.match(toml, /command = "npx"\nargs = \["-y", "docs-server", "--port=3000"\]/);
    assert.match(toml, /startup_timeout_sec = 45/);

    // A server that a profile cannot describe in full stays with its agent, and the command says so.
    const partly = '\n[mcp_servers.partly]\ncommand = "node" # runner\nargs = ["x.js"]\ncwd = "/srv"\n';
    await fs.appendFile(files.codex, partly, "utf8");
    const claude = await readJson(files.claude);
    claude.mcpServers.partly = { type: "stdio", command: "other", args: ["y.js"] };
    await fs.writeFile(files.claude, JSON.stringify(claude), "utf8");
    const refused = cli(["agents", "drift", "--adopt", "partly"], 1);
    assert.match(refused.stderr, /'partly' was not adopted from codex and stays as it is: it uses cwd/);
    assert.equal("partly" in (await profileServers()), false);
    assert.ok((await read(files.codex)).includes(partly.trim()), "a refused server should stay exactly as written.");
    assert.equal((await readJson(files.claude)).mcpServers.partly.command, "other", "another agent's version should not take the name.");
  });
}

async function runRemoteAdoptionChecks() {
  await withHome("remote", async ({ cli, files, profileServers }) => {
    const own = {
      claude: {
        events: { type: "sse", url: "https://events.example.com/sse" },
        login: { type: "http", url: "https://login.example.com/mcp", headers: { Authorization: "Bearer hunter2" } }
      },
      gemini: { stream: { httpUrl: "https://stream.example.com/mcp", headers: { "X-Key": "$STREAM_KEY" }, trust: true } }
    };
    await fs.writeFile(files.claude, JSON.stringify({ mcpServers: own.claude }), "utf8");
    await fs.writeFile(files.gemini, JSON.stringify({ mcpServers: own.gemini }), "utf8");
    cli(["sync"]);
    const { stdout, stderr } = cli(["agents", "drift", "--adopt", "events", "--adopt", "login", "--adopt", "stream"]);
    assert.deepEqual(await profileServers(), {
      events: { url: "https://events.example.com/sse", transport: "sse" },
      login: { url: "https://login.example.com/mcp", transport: "http", headers: { Authorization: "Bearer hunter2" } },
      stream: { url: "https://stream.example.com/mcp", transport: "http", headers: { "X-Key": "${STREAM_KEY}" } }
    });
    assert.match(
      stderr,
      /'login' holds a plain secret \(header Authorization\)\. The profile stores it as text and every agent gets it/
    );
    assert.doesNotMatch(stdout + stderr, /hunter2/);
    assert.match(stdout, /'stream': trust stays a setting of gemini alone/);
    assert.match(stderr, /'events' was left out of codex: Codex reaches a server by streamable HTTP/);

    const claude = (await readJson(files.claude)).mcpServers;
    assert.deepEqual(
      [claude.events, claude.login],
      [own.claude.events, own.claude.login],
      "the agent's own entries should stay as they were."
    );
    assert.deepEqual(claude.stream.headers, { "X-Key": "${STREAM_KEY}" });
    const gemini = (await readJson(files.gemini)).mcpServers;
    assert.deepEqual(gemini.stream, {
      httpUrl: "https://stream.example.com/mcp",
      headers: { "X-Key": "${STREAM_KEY}" },
      trust: true
    });
    assert.deepEqual(gemini.events, { url: "https://events.example.com/sse", type: "sse" });
    assert.equal((await readJson(files.copilot)).mcpServers.events.type, "sse");
    cli(["agents", "drift", "--dry-run"]);

    // An SSE server that turned into an HTTP one no longer works, so it is drift.
    await fs.writeFile(files.claude, (await read(files.claude)).replace('"sse"', '"http"'), "utf8");
    assert.match(cli(["agents", "drift", "--dry-run"], 1).stdout, /'events' differs/);
  });
}

const GITHUB = "https://api.example.com/mcp/";

async function runReferenceChecks() {
  await withHome("reference", async ({ home, cli, files, profileServers }) => {
    const ownCursor = { github: { url: GITHUB, headers: { "X-Own": "mine" } } };
    await fs.writeFile(files.cursor, JSON.stringify({ mcpServers: ownCursor }), "utf8");
    cli([
      "profile",
      "add-mcp",
      "github",
      "--url",
      GITHUB,
      "--header",
      "Authorization: Bearer ${GH_TOKEN}",
      "--header",
      "X-Region: eu",
      "--no-sync"
    ]);
    const added = cli([
      "profile",
      "add-mcp",
      "local",
      "--command",
      "node",
      "--arg",
      "s.js",
      "--env",
      "TOKEN=${GH_TOKEN}",
      "MODE=fast",
      "--no-sync"
    ]);
    assert.doesNotMatch(added.stdout, /plain text/, "a reference is not a secret.");
    assert.deepEqual((await profileServers()).github, {
      url: GITHUB,
      headers: { Authorization: "Bearer ${GH_TOKEN}", "X-Region": "eu" }
    });

    const synced = cli(["sync"]).stderr;
    assert.match(synced, /'local' was left out of codex: Codex passes a variable on only under its own name/);
    assert.doesNotMatch(synced, /'github' was left out/);
    const servers = Object.fromEntries(
      await Promise.all(
        ["claude", "cursor", "copilot", "gemini"].map(async (agent) => [agent, (await readJson(files[agent])).mcpServers])
      )
    );
    for (const agent of ["claude", "copilot", "gemini"]) {
      assert.deepEqual(servers[agent].github.headers, { Authorization: "Bearer ${GH_TOKEN}", "X-Region": "eu" }, agent);
      assert.deepEqual(servers[agent].local.env, { TOKEN: "${GH_TOKEN}", MODE: "fast" }, agent);
    }
    assert.deepEqual(servers.cursor.github.headers, { Authorization: "Bearer ${env:GH_TOKEN}", "X-Region": "eu" });
    assert.equal(servers.cursor.local.env.TOKEN, "${env:GH_TOKEN}");
    const toml = await read(files.codex);
    assert.match(toml, /bearer_token_env_var = "GH_TOKEN"\nhttp_headers = \{ "X-Region" = "eu" \}/);
    assert.doesNotMatch(toml, /\$\{|mcp_servers\."local"/, "Codex should never get the text of a reference.");

    const drift = JSON.parse(cli(["agents", "drift", "--dry-run", "--format", "json"]).stdout);
    const codex = drift.agents.find((agent) => agent.tool === "codex");
    assert.deepEqual(codex.drift.mcpServers, { missing: [], extra: [], changed: [] });
    assert.deepEqual(
      codex.classes.filter((item) => item.mcpName).map((item) => [item.code, item.severity, item.mcpName]),
      [["unsupported-mcp", "warning", "local"]]
    );
    assert.match(cli(["doctor"]).stderr, /'local' is left out of codex/);

    for (const args of [
      ["list", "mcps"],
      ["profile", "show"],
      ["agents", "inventory", "--format", "json"]
    ]) {
      const { stdout } = cli(args);
      assert.match(stdout, /Bearer \$\{GH_TOKEN\}/, `'${args.join(" ")}' should show which variable a header uses.`);
    }

    // Moving the profile to another machine keeps the headers.
    const exported = path.join(home, "profile.json");
    cli(["profile", "export", "personal", "--output", exported]);
    cli(["new", "copy"]);
    cli(["profile", "import", "copy", "--input", exported, "--replace", "--no-sync"]);
    const copy = await readJson(path.join(home, ".skills-sync", "workspace", "packs", "copy", "mcp", "servers.json"));
    assert.deepEqual(copy.servers, await profileServers());

    // An edit in the agent's file is drift, and so is a missing header.
    const edited = await readJson(files.claude);
    delete edited.mcpServers.github.headers["X-Region"];
    await fs.writeFile(files.claude, JSON.stringify(edited), "utf8");
    assert.match(cli(["agents", "drift", "--dry-run"], 1).stdout, /changed-managed-mcp/);

    cli(["profile", "remove-mcp", "github"]);
    assert.deepEqual(
      (await readJson(files.cursor)).mcpServers.github,
      ownCursor.github,
      "the user's own server should come back."
    );
    assert.equal("github" in (await readJson(files.claude)).mcpServers, false);
    assert.doesNotMatch(await read(files.codex), /GH_TOKEN/);
  });
}

async function runHeaderInputChecks() {
  await withHome("header", async ({ home, cli, profileServers }) => {
    const add = (args, status = 0) => cli(["profile", "add-mcp", "api", ...args, "--no-sync"], status);
    const lost = add(["--url", GITHUB, "--header", "Authorization: Bearer "], 2);
    assert.match(
      lost.stderr,
      /'Authorization' has no value\. .*single quotes/,
      "a reference the shell swallowed should be explained."
    );
    assert.match(add(["--url", GITHUB, "--header", "Bearer abc"], 2).stderr, /in the form 'Name: value'/);
    assert.match(add(["--command", "node", "--header", "A: b"], 2).stderr, /Use --env KEY=VALUE/);
    assert.match(add(["--command", "node", "--env", "TOKEN="]).stderr, /TOKEN was stored empty/);

    const plain = add(["--url", GITHUB, "--header", "Authorization: Bearer hunter2"]);
    assert.match(plain.stdout, /Stored as plain text in the profile: header Authorization\. .*\$\{NAME\}/);
    assert.doesNotMatch(plain.stdout, /hunter2/);
    assert.equal((await profileServers()).api.headers.Authorization, "Bearer hunter2");
    cli(["sync"]);
    for (const args of [
      ["list", "mcps"],
      ["list", "mcps", "--format", "json"],
      ["profile", "show"],
      ["agents", "inventory", "--format", "json"]
    ]) {
      const { stdout } = cli(args);
      assert.doesNotMatch(stdout, /hunter2/, `'${args.join(" ")}' should not print a header's secret.`);
      assert.match(stdout, /Authorization/);
    }

    // Another computer shows what each server is sent before it installs the setup.
    cli(["profile", "add-mcp", "named", "--url", GITHUB, "--header", "Authorization: Bearer ${GH_TOKEN}", "--no-sync"]);
    const other = path.join(home, "other");
    const env = { HOME: other, USERPROFILE: other, SKILLS_SYNC_HOME: path.join(other, ".skills-sync") };
    const shown = runCliWithInput(["init", "--from", path.join(home, ".skills-sync", "workspace"), "--dry-run"], { env });
    assert.match(shown.stdout, /named .*\[headers: Authorization: Bearer \$\{GH_TOKEN\}\]/);
    assert.match(shown.stderr, /plain secret from these MCP servers: api \(personal\)\./, "a reference should not be reported.");
    assert.doesNotMatch(shown.stdout + shown.stderr, /hunter2/);
  });
}

async function runRuntimeContentChecks() {
  await withHome("runtime", async ({ home, cli, files }) => {
    await fs.writeFile(files.codex, 'model = "own-model"\n', "utf8");
    cli(["profile", "add-mcp", "personal", "tool", "--command", "node"]);
    const runtime = path.join(home, ".skills-sync", "internal");
    const generated = {
      claude: await read(path.join(runtime, ".claude", "mcp.json")),
      codex: await read(path.join(runtime, ".codex", "config.toml")),
      gemini: await read(path.join(runtime, ".gemini", "settings.json"))
    };
    for (const [agent, text] of Object.entries(generated)) {
      assert.doesNotMatch(text, /me@example\.com|own-model|own-theme/, `${agent}: the runtime should hold MCP servers only.`);
      assert.match(text, /tool/, `${agent}: the runtime should hold the profile's servers.`);
    }
    assert.equal((await readJson(files.claude)).oauthAccount.emailAddress, "me@example.com");
    cli(["doctor"]);
  });
}

export const scenarios = [
  runAdoptionChecks,
  runRuntimeContentChecks,
  runReferenceChecks,
  runRemoteAdoptionChecks,
  runHeaderInputChecks
];
