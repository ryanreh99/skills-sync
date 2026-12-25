import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ASSETS_ROOT, SCHEMAS, assertJsonFileMatchesSchema } from "../../src/infra/internal/core.js";

test("every agent's integration file is complete, because nothing fills in what it leaves out", async () => {
  const root = path.join(ASSETS_ROOT, "integrations", "agents");
  for (const file of await fs.readdir(root)) {
    const document = await assertJsonFileMatchesSchema(path.join(root, file), SCHEMAS.agentIntegration);
    assert.equal(`${document.id}.json`, file);
  }

  const schema = JSON.parse(await fs.readFile(SCHEMAS.agentIntegration, "utf8"));
  const supportGroups = Object.entries(schema.definitions).filter(([name]) => name.endsWith("Support"));
  assert.equal(supportGroups.length > 0, true);
  for (const [name, { properties, required }] of supportGroups) {
    assert.deepEqual([...required].sort(), Object.keys(properties).sort(), `${name} should require every feature.`);
  }
});
