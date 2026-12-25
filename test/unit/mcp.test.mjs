import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadAgentIntegrations } from "../../src/infra/internal/agent-integrations.js";
import { readCodexServers, takeCodexServers } from "../../src/infra/internal/codex-toml.js";
import {
  MCP_FORMATS,
  explainNotAdoptable,
  matchesProfile,
  readAgentServer,
  toProfileServer
} from "../../src/infra/internal/mcp-agent-format.js";
import {
  applyManagedMcpConfigForAgent,
  planAgentMcpServers,
  readInstalledMcpServersForAgent,
  removeManagedMcpConfig,
  validateManagedMcpBindingTargetForAgent
} from "../../src/infra/internal/mcp-config.js";
import { holdsPlainSecret, listPlainSecrets, maskMcpServerSecrets } from "../../src/shared/mask-mcp-server.js";

const integrations = new Map((await loadAgentIntegrations()).map((entry) => [entry.id, entry]));
const AGENTS = ["claude", "codex", "copilot", "cursor", "gemini"];
const plan = (agent, server) => planAgentMcpServers({ mcpServers: { x: server } }, integrations.get(agent));
const urlServer = (headers, url = "https://example.com/mcp") => ({ url, headers });
const program = (env, args = []) => ({ command: "node", args, env });

async function withFile(content, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-mcp-unit-"));
  try {
    const targetPath = path.join(root, "config");
    if (content !== null) {
      await fs.writeFile(targetPath, content, "utf8");
    }
    await fn(targetPath, () => fs.readFile(targetPath, "utf8"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

/** One sync: the previous binding is removed, then the servers are written. Returns the new binding. */
async function sync(agentId, targetPath, mcpServers, previous = null) {
  const canonicalMcp = { mcpServers };
  const removed = previous ? await removeManagedMcpConfig(previous, { nextCanonicalMcp: canonicalMcp }) : {};
  const agent = integrations.get(agentId);
  const applied = await applyManagedMcpConfigForAgent({
    agent,
    targetPath,
    canonicalMcp,
    carriedServers: removed.carriedServers
  });
  // The state is a JSON file, so whatever is kept between two syncs has to survive that.
  return {
    ...JSON.parse(JSON.stringify({ ...applied, tool: agentId, configKind: agent.mcpKind, targetPath })),
    editedServers: removed.editedServers
  };
}

// What each agent receives for one profile server: the fields that matter, or null when it is left out.
const TRANSLATIONS = [
  {
    name: "a bearer token",
    server: urlServer({ Authorization: "Bearer ${GH_TOKEN}" }),
    expected: {
      claude: { type: "http", headers: { Authorization: "Bearer ${GH_TOKEN}" } },
      copilot: { type: "http", headers: { Authorization: "Bearer ${GH_TOKEN}" } },
      gemini: { headers: { Authorization: "Bearer ${GH_TOKEN}" } },
      cursor: { headers: { Authorization: "Bearer ${env:GH_TOKEN}" } },
      codex: { bearer_token_env_var: "GH_TOKEN", http_headers: undefined, env_http_headers: undefined }
    }
  },
  {
    name: "a header that is one variable, next to a plain one",
    server: urlServer({ "X-Api-Key": "${API_KEY}", "X-Region": "eu" }),
    expected: {
      claude: { headers: { "X-Api-Key": "${API_KEY}", "X-Region": "eu" } },
      copilot: { headers: { "X-Api-Key": "${API_KEY}", "X-Region": "eu" } },
      gemini: { headers: { "X-Api-Key": "${API_KEY}", "X-Region": "eu" } },
      cursor: { headers: { "X-Api-Key": "${env:API_KEY}", "X-Region": "eu" } },
      codex: { env_http_headers: { "X-Api-Key": "API_KEY" }, http_headers: { "X-Region": "eu" }, bearer_token_env_var: undefined }
    }
  },
  {
    name: "a variable inside a longer header",
    server: urlServer({ Authorization: "Token ${API_KEY}" }),
    expected: {
      claude: { headers: { Authorization: "Token ${API_KEY}" } },
      cursor: { headers: { Authorization: "Token ${env:API_KEY}" } },
      codex: null
    }
  },
  {
    name: "a default value",
    server: urlServer({ "X-Region": "${REGION:-eu}" }),
    expected: {
      claude: { headers: { "X-Region": "${REGION:-eu}" } },
      copilot: { headers: { "X-Region": "${REGION:-eu}" } },
      gemini: { headers: { "X-Region": "${REGION:-eu}" } },
      cursor: null,
      codex: null
    }
  },
  {
    name: "a variable in the address",
    server: { url: "https://${TENANT}.example.com/mcp" },
    expected: {
      claude: { url: "https://${TENANT}.example.com/mcp" },
      cursor: { url: "https://${env:TENANT}.example.com/mcp" },
      codex: null
    }
  },
  {
    name: "an environment value under its own name",
    server: program({ GH_TOKEN: "${GH_TOKEN}", MODE: "fast" }),
    expected: {
      claude: { env: { GH_TOKEN: "${GH_TOKEN}", MODE: "fast" } },
      cursor: { env: { GH_TOKEN: "${env:GH_TOKEN}", MODE: "fast" } },
      codex: { env: { MODE: "fast" }, env_vars: ["GH_TOKEN"] }
    }
  },
  {
    name: "an environment value under another name",
    server: program({ TOKEN: "${GH_TOKEN}" }),
    expected: {
      claude: { env: { TOKEN: "${GH_TOKEN}" } },
      copilot: { env: { TOKEN: "${GH_TOKEN}" } },
      gemini: { env: { TOKEN: "${GH_TOKEN}" } },
      cursor: { env: { TOKEN: "${env:GH_TOKEN}" } },
      codex: null
    }
  },
  {
    name: "a variable in the arguments",
    server: program({}, ["--key", "${API_KEY}"]),
    expected: { claude: { args: ["--key", "${API_KEY}"] }, cursor: { args: ["--key", "${env:API_KEY}"] }, codex: null }
  },
  {
    name: "arguments that the started program fills from its own environment",
    server: program({ AUTH: "Bearer abc" }, ["--header", "Authorization:${AUTH}"]),
    expected: Object.fromEntries(
      AGENTS.map((agent) => [agent, { args: ["--header", "Authorization:${AUTH}"], env: { AUTH: "Bearer abc" } }])
    )
  },
  {
    name: "an SSE address",
    server: { url: "https://example.com/sse", transport: "sse" },
    expected: {
      claude: { type: "sse", url: "https://example.com/sse" },
      copilot: { type: "sse", url: "https://example.com/sse" },
      gemini: { type: "sse", url: "https://example.com/sse", httpUrl: undefined },
      cursor: { url: "https://example.com/sse" },
      codex: null
    }
  },
  {
    name: "an address that is streamable HTTP for sure",
    server: { url: "https://example.com/mcp", transport: "http" },
    expected: {
      claude: { type: "http", url: "https://example.com/mcp" },
      gemini: { httpUrl: "https://example.com/mcp", url: undefined },
      cursor: { url: "https://example.com/mcp" },
      codex: { url: "https://example.com/mcp" }
    }
  },
  {
    name: "Cursor's spelling of a variable",
    server: urlServer({ Authorization: "Bearer ${env:GH_TOKEN}" }),
    expected: {
      claude: { headers: { Authorization: "Bearer ${GH_TOKEN}" } },
      cursor: { headers: { Authorization: "Bearer ${env:GH_TOKEN}" } },
      codex: { bearer_token_env_var: "GH_TOKEN" }
    }
  }
];

for (const { name, server, expected } of TRANSLATIONS) {
  test(`each agent gets ${name} in its own form, or not at all`, () => {
    for (const [agent, fields] of Object.entries(expected)) {
      const { entries, leftOut } = plan(agent, server);
      if (fields === null) {
        assert.deepEqual(entries, [], `${agent} should not receive the text of a reference.`);
        assert.match(
          leftOut[0].reason,
          new RegExp(MCP_FORMATS[integrations.get(agent).mcpKind].label),
          "the reason should name the agent."
        );
        continue;
      }
      assert.deepEqual(leftOut, [], agent);
      for (const [field, value] of Object.entries(fields)) {
        assert.deepEqual(entries[0].entry[field], value, `${agent}: ${field}`);
      }
    }
  });
}

test("what a sync writes reads back as the same profile server", () => {
  for (const { name, server } of TRANSLATIONS) {
    for (const agent of AGENTS) {
      for (const { entry, server: installed } of plan(agent, server).entries) {
        const kind = integrations.get(agent).mcpKind;
        assert.equal(explainNotAdoptable(kind, installed), null, `${agent}: ${name}`);
        const [again] = plan(agent, toProfileServer(installed)).entries;
        assert.deepEqual(again.entry, entry, `${agent}: ${name}`);
        assert.equal(matchesProfile(again.server, readAgentServer(kind, "x", entry)), true);
      }
    }
  }
});

test("an agent's own spelling of a variable becomes a reference in the profile", () => {
  const adopt = (kind, raw) => toProfileServer(readAgentServer(kind, "x", raw));
  assert.deepEqual(adopt("json-command-url", { httpUrl: "https://e.com", headers: { A: "Bearer $KEY" } }), {
    url: "https://e.com",
    transport: "http",
    headers: { A: "Bearer ${KEY}" }
  });
  assert.deepEqual(adopt("copilot-json-type", { type: "sse", url: "https://e.com" }), { url: "https://e.com", transport: "sse" });
  assert.deepEqual(
    adopt("toml-managed-block", { command: "a", env: { B: "1" }, env_vars: ["KEY", { name: "OTHER", source: "local" }] }).env,
    { B: "1", KEY: "${KEY}", OTHER: "${OTHER}" }
  );
});

test("a server that was not fully understood is refused with the reason", () => {
  const reason = (kind, raw) => explainNotAdoptable(kind, readAgentServer(kind, "x", raw));
  assert.match(reason("json-mcpServers", { command: "a", args: "b c" }), /'args' is not a list of texts/);
  assert.match(reason("json-mcpServers", { command: ["a"] }), /'command' is not text/);
  assert.match(reason("json-mcpServers", { env: {} }), /neither a command nor an address/);
  assert.match(
    reason("json-mcpServers", { url: "https://e.com", headers: { A: "${KEY}" } }),
    /\$\{KEY\}, which Cursor passes on as written/
  );
  assert.match(
    reason("json-mcpServers", { command: "a", args: ["${workspaceFolder}/x"] }),
    /\$\{workspaceFolder\}, which a profile cannot hold/
  );
  assert.match(reason("toml-managed-block", { command: "a", cwd: "/x" }), /it uses cwd, which a profile cannot hold/);
  assert.match(
    reason("claude-json-type", { command: "a", someday: true }),
    /it uses someday, which/,
    "an unknown field should be named."
  );
  assert.match(reason("claude-json-type", { type: "ws", url: "wss://e.com" }), /the transport "ws"/);
  assert.match(reason("toml-managed-block", { command: "a", env_vars: [{ name: "A", source: "remote" }] }), /env_vars/);
  assert.match(reason("claude-json-type", { type: "http", url: "https://e.com", headersHelper: "x" }), /headersHelper/);
  assert.equal(
    reason("json-mcpServers", { command: "a", args: ["-p", 3000], timeout: 5 }),
    null,
    "numbers and preferences are no obstacle."
  );
});

const TRICKY_TOML = [
  "\uFEFF# mine",
  'model = "x"',
  'instructions = """',
  "Write a table like",
  "[mcp_servers.docs]",
  "",
  "",
  "",
  'with four lines above."""',
  "",
  "# how the docs server starts",
  "[mcp_servers.docs] # note",
  "command = 'npx' # runner",
  "args = [",
  "  '-y', # yes",
  '  "docs]",',
  "]",
  "startup_timeout_sec = 45",
  "",
  '[mcp_servers.docs.tools."a.b"]',
  'approval_mode = "approve"',
  "",
  "# colours",
  "[desktop]",
  'theme = "dark"',
  ""
];

test("a Codex config keeps its comments, strings and order around the profile's servers", async () => {
  for (const lineEnd of ["\n", "\r\n"]) {
    const original = TRICKY_TOML.join(lineEnd);
    await withFile(original, async (targetPath, read) => {
      const binding = await sync("codex", targetPath, { docs: { command: "npx", args: ["profile"] } });
      const synced = await read();
      assert.ok(synced.includes(TRICKY_TOML.slice(0, 9).join(lineEnd)), "a table inside a string is text.");
      assert.ok(synced.includes(["# colours", "[desktop]", 'theme = "dark"'].join(lineEnd)), "a comment stays with its table.");
      assert.match(synced, /args = \["profile"\]\nstartup_timeout_sec = 45\r?\n\r?\n\[mcp_servers\.docs\.tools\."a\.b"\]/);
      const again = await sync("codex", targetPath, { docs: { command: "npx", args: ["profile"] } }, binding);
      assert.equal(await read(), synced, "a second sync should change nothing.");
      assert.deepEqual(again.editedServers, []);

      await removeManagedMcpConfig(again);
      const restored = await read();
      assert.ok(
        restored.includes(TRICKY_TOML.slice(10, 21).join(lineEnd)),
        "unlink should put the user's tables back with their comments."
      );
      assert.deepEqual(await readCodexServers(restored, targetPath), await readCodexServers(original, targetPath));
    });
  }
});

test("a Codex server written as one pair is replaced and comes back as a table", async () => {
  for (const original of [
    "model = \"x\"\n\n[mcp_servers]\ndocs = { command = 'own', args = ['a'] }\nother = { command = 'b' }\n",
    "mcp_servers.docs.command = 'own'\nmcp_servers.docs.args = ['a']\nmcp_servers.other.command = 'b'\n"
  ]) {
    await withFile(original, async (targetPath, read) => {
      const binding = await sync("codex", targetPath, { docs: { command: "npx", args: [] } });
      const synced = await readCodexServers(await read(), targetPath);
      assert.deepEqual([synced.docs.command, synced.other.command], ["npx", "b"]);
      await removeManagedMcpConfig(binding);
      assert.deepEqual(await readCodexServers(await read(), targetPath), await readCodexServers(original, targetPath));
    });
  }
  await assert.rejects(
    takeCodexServers("mcp_servers = { a = { command = 'a' }, b = { command = 'b' } }\n", "config.toml", ["a"]),
    /in one line/
  );
  await withFile("mcp_servers = { a = { command = 'a' } }\n", async (targetPath, read) => {
    await assert.rejects(sync("codex", targetPath, { b: { command: "b" } }), /own \[mcp_servers\.<name>\] table/);
    assert.equal(await read(), "mcp_servers = { a = { command = 'a' } }\n");
  });
});

test("a damaged JSON config is reported without its content and left alone", async () => {
  const damaged = '{"mcpServers": {"docs": hunter2}}';
  await withFile(damaged, async (targetPath, read) => {
    await assert.rejects(sync("claude", targetPath, { docs: { command: "a" } }), (error) => {
      assert.match(error.message, /is not valid JSON \(Unexpected token/);
      assert.doesNotMatch(error.message, /hunter2|docs/);
      return true;
    });
    assert.equal(await read(), damaged);
  });
});

test("a damaged Codex config is reported without its content and left alone", async () => {
  const damaged = 'model = "x"\n[mcp_servers.docs\nbearer = "hunter2"\n';
  await withFile(damaged, async (targetPath, read) => {
    await assert.rejects(sync("codex", targetPath, { docs: { command: "a" } }), (error) => {
      assert.match(error.message, /is not valid TOML \(line 2: /);
      assert.doesNotMatch(error.message, /hunter2|docs/);
      return true;
    });
    assert.equal(await read(), damaged);
  });
});

test("a server of the user's that cannot be understood is never replaced", async () => {
  const cases = {
    codex: '[mcp_servers.docs]\ncommand = ["npx", "docs"]\n',
    claude: JSON.stringify({ mcpServers: { docs: { command: ["npx", "docs"] } } })
  };
  for (const [agent, original] of Object.entries(cases)) {
    await withFile(original, async (targetPath) => {
      const servers = { docs: { command: "npx", args: [] }, second: { command: "node", args: [] } };
      const binding = await sync(agent, targetPath, servers);
      assert.deepEqual(binding.managedNames, ["second"]);
      const installed = await readInstalledMcpServersForAgent({ agent: integrations.get(agent), configPath: targetPath });
      assert.match(installed.find((server) => server.name === "docs").malformed, /^'command' is not text$/);
      await sync(agent, targetPath, servers, binding);
      assert.equal(
        await validateManagedMcpBindingTargetForAgent({
          agent: integrations.get(agent),
          targetPath,
          expectedManagedNames: ["docs", "second"]
        }),
        null
      );
    });
  }
});

test("headers follow the profile, and the user's own stay where the profile has none", async () => {
  const url = "https://example.com/mcp";
  const cases = {
    codex: {
      own: `[mcp_servers.docs]\nurl = "${url}"\nbearer_token_env_var = "MINE"\n`,
      field: "bearer_token_env_var",
      mine: "MINE",
      profile: "GH_TOKEN"
    },
    claude: {
      own: JSON.stringify({ mcpServers: { docs: { type: "http", url, headers: { Authorization: "Bearer ${MINE}" } } } }),
      field: "headers",
      mine: { Authorization: "Bearer ${MINE}" },
      profile: { Authorization: "Bearer ${GH_TOKEN}" }
    }
  };
  for (const [agent, { own, field, mine, profile }] of Object.entries(cases)) {
    await withFile(own, async (targetPath, read) => {
      const entryOf = async () =>
        agent === "codex" ? (await readCodexServers(await read(), targetPath)).docs : JSON.parse(await read()).mcpServers.docs;
      const withHeader = { docs: { url, headers: { Authorization: "Bearer ${GH_TOKEN}" } } };
      let binding = await sync(agent, targetPath, { docs: { url } });
      assert.deepEqual((await entryOf())[field], mine, `${agent}: the user's header should stay.`);
      binding = await sync(agent, targetPath, withHeader, binding);
      assert.deepEqual((await entryOf())[field], profile, `${agent}: the profile's header should win.`);
      binding = await sync(agent, targetPath, withHeader, binding);
      assert.deepEqual(binding.editedServers, []);
      await removeManagedMcpConfig(binding);
      assert.deepEqual((await entryOf())[field], mine, `${agent}: unlink should restore the user's header.`);
    });
    await withFile(null, async (targetPath, read) => {
      const binding = await sync(agent, targetPath, { docs: { url, headers: { Authorization: "Bearer ${GH_TOKEN}" } } });
      await sync(agent, targetPath, { docs: { url } }, binding);
      assert.doesNotMatch(await read(), /GH_TOKEN/, `${agent}: a header removed from the profile should not live on.`);
    });
  }
});

test("a header edited in an agent's config is noticed", async () => {
  for (const agent of AGENTS) {
    await withFile(null, async (targetPath, read) => {
      const servers = { docs: { url: "https://example.com/mcp", headers: { "X-Region": "eu" } } };
      const binding = await sync(agent, targetPath, servers);
      await fs.writeFile(targetPath, (await read()).replace("eu", "us"), "utf8");
      const [installed] = await readInstalledMcpServersForAgent({ agent: integrations.get(agent), configPath: targetPath });
      assert.equal(matchesProfile(plan(agent, servers.docs).entries[0].server, { ...installed, name: "x" }), false, agent);
      assert.deepEqual((await sync(agent, targetPath, servers, binding)).editedServers, ["docs"], agent);
    });
  }
});

test("a file whose servers did not change is not written again", async () => {
  await withFile('{"mcpServers":{"docs":{"command":"npx","args":[]}}}', async (targetPath, read) => {
    const before = await read();
    const servers = { docs: { command: "npx", args: [] } };
    const gemini = integrations.get("gemini");
    const { wouldWrite } = await applyManagedMcpConfigForAgent({
      agent: gemini,
      targetPath,
      canonicalMcp: { mcpServers: servers }
    });
    assert.equal(wouldWrite, false);
    assert.equal(await read(), before);
  });
});

test("secrets are masked wherever a server holds them, and references stay readable", () => {
  const masked = maskMcpServerSecrets({
    url: "https://me:pw@example.com/mcp?api_key=abc&page=2",
    headers: {
      Authorization: "Bearer ${GH_TOKEN}",
      "X-Region": "eu",
      "X-Key": "${KEY:-fallback}",
      Cookie: "Bearer ghp_abcdefgh12345"
    }
  });
  assert.equal(masked.url, "https://***@example.com/mcp?api_key=***&page=2");
  assert.deepEqual(masked.headers, {
    Authorization: "Bearer ${GH_TOKEN}",
    "X-Region": "***",
    "X-Key": "${KEY:-***}",
    Cookie: "***"
  });
  const program = {
    command: "npx",
    args: [
      "mcp-remote",
      "https://e.com?token=abc",
      "--header",
      "Authorization: Bearer abc",
      "--header",
      "Authorization:${AUTH}",
      "--port=80"
    ],
    env: { AUTH: "Bearer abc", OTHER_TOKEN: "${GH_TOKEN}", MODE: "fast" }
  };
  assert.deepEqual(maskMcpServerSecrets(program).args, [
    "mcp-remote",
    "https://e.com?token=***",
    "--header",
    "Authorization: ***",
    "--header",
    "Authorization:${AUTH}",
    "--port=80"
  ]);
  assert.deepEqual(maskMcpServerSecrets(program).env, { AUTH: "***", OTHER_TOKEN: "${GH_TOKEN}", MODE: "fast" });
  assert.deepEqual(listPlainSecrets(program), ["AUTH", "its arguments"]);
  assert.deepEqual(listPlainSecrets({ url: "https://e.com", headers: { Authorization: "Bearer ${X}", "X-Region": "eu" } }), []);
  assert.equal(holdsPlainSecret({ url: "https://e.com", headers: { Authorization: "Bearer ${X}", "X-Region": "eu" } }), false);
  assert.equal(holdsPlainSecret({ url: "https://e.com", headers: { Authorization: "Bearer abc" } }), true);
  assert.equal(holdsPlainSecret({ url: "https://e.com", headers: { Authorization: "Bearer ${X:-abc}" } }), true, "a default is plain text.");
});
