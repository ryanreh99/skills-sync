import assert from "node:assert/strict";
import { runCli } from "../helpers.mjs";

/**
 * Tests that unknown or removed commands are rejected with exit code 2.
 */
export async function run() {
  const removedOrInvalid = [
    ["update-upstreams", "--profile", "personal"],
    ["list-upstream-skills", "--upstream", "anthropic"],
    ["use-examples"],
    ["build", "--profile", "personal", "--no-lock-update"],
    ["upstream", "add", "demo", "--source", "example/example", "--trust-state", "trusted"],
    ["profile", "add-upstream", "demo", "--source", "example/example", "--trust-state", "trusted"],
    ["profile", "add-skill", "personal", "--source", "example/example", "--path", "skills/demo", "--trust-state", "trusted"],
    ["trust"],
    ["frobnicate"],
    ["list", "packs"],
    ["search", "packs"]
  ];

  for (const args of removedOrInvalid) {
    const result = runCli(args, 2);
    const option = args.find((arg) => arg === "--trust-state" || arg === "--no-lock-update");
    assert.equal(
      (result.stderr || "").trim(),
      `${option ? `Unknown option '${option}'.` : "Unknown command."} See: help`,
      `Expected rejection message for: ${args.join(" ")}`
    );
  }

  for (const [args, hint] of [
    [["upstream", "list"], "list upstreams"],
    [["profile", "list"], "ls"],
    [["export"], "workspace export"],
    [["doctr"], "doctor"],
    [["profile", "add-skil"], "profile add-skill"]
  ]) {
    assert.equal(runCli(args, 2).stderr.trim(), `Unknown command. Did you mean '${hint}'? See: help`);
  }
}
