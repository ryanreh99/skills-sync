import assert from "node:assert/strict";
import { test } from "node:test";
import { hashCodexHook } from "../../src/infra/internal/codex-hook-trust.js";

test("a hook has the hash that Codex 0.179 gives it", () => {
  // From `hooks/list` of codex app-server, for a hooks.json with these hooks.
  const hash = (event, matcher, hook) => hashCodexHook(event, matcher, { type: "command", command: "python guard.py", ...hook });
  assert.equal(
    hash("PreToolUse", "Bash|PowerShell", { timeout: 10 }),
    "sha256:b4058f2fcac226b43fc7d06c3438fbfa7f3dae4e05bf1b9289612eb746d9fb1b"
  );
  assert.equal(hash("PostToolUse", null, { async: true }), "sha256:8e2c5921ec173bf02a3b78bf0de07547d06685e7b7d53eebdf352cbd522e1605");
  assert.equal(hash("SessionEnd", null, { timeout: 30 }), "sha256:396d57187c4868e111a380f52d02523b160f6346da6ae10fe0019cfd8ec1d9c1");
  assert.equal(hash("Stop", "Bash"), "sha256:1f8a41913609814e82e6ade68ec142dec40a94d3df58d66937678417bf7c02e2");
});

test("only what Codex uses of a hook changes its hash", () => {
  const hash = (event, matcher, hook) => hashCodexHook(event, matcher, { command: "x", ...hook });
  assert.equal(hash("Stop", "Bash"), hash("Stop", null), "Stop has no matcher.");
  assert.equal(hash("PreToolUse", null, { timeout: 600 }), hash("PreToolUse", null), "600 seconds is the default.");
  assert.equal(hash("SessionEnd", null, { timeout: 30 }), hash("SessionEnd", null, { timeout: 3 }), "Codex allows three seconds there.");
  assert.notEqual(hash("PreToolUse", "Bash"), hash("PreToolUse", null));
  assert.notEqual(hash("PreToolUse", null, { async: true }), hash("PreToolUse", null));
});
