import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsExtra from "fs-extra";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { buildTargetsDocument, loadAgentIntegrations, normalizeAgentIntegrationEntry } from "../../src/infra/internal/agent-integrations.js";
import {
  getMcpMergeStrategy,
  loadAgentRegistry,
  supportsMcpAuth,
  supportsMcpCapability,
  supportsMcpConfigField,
  supportsMcpTransport,
  supportsToolFiltering
} from "../../src/infra/internal/agent-registry.js";
import { createEmptyImportLock } from "../../src/infra/internal/import-lock.js";
import { normalizeMcpManifest } from "../../src/infra/internal/config.js";
import { createSourceIdentity, normalizeSourceInput, inferUpstreamIdFromSourceDescriptor } from "../../src/infra/internal/source-normalization.js";
import { buildCommandProjection } from "../../src/infra/internal/commands.js";
import {
  commitStagedDirectory,
  prepareStagedDirectory,
  restorePreviousDirectory,
  swapStagedDirectory
} from "../../src/infra/internal/runtime-swap.js";
import { applyManagedHookConfigForAgent, buildHookProjection, removeManagedHookConfig } from "../../src/infra/internal/hook-config.js";
import { detectAgentInstall } from "../../src/infra/internal/agent-detection.js";
import {
  mergeCommandsDocuments,
  mergeHooksDocuments,
  normalizeCommandsDocument,
  normalizeHooksDocument
} from "../../src/infra/internal/profile-entities.js";
import { scanSkillDirectory } from "../../src/infra/internal/skill-capabilities.js";
import { summarizeSkillFeatureSupport } from "../../src/infra/internal/agent-registry.js";
import { movePathWithFallback } from "../../src/infra/internal/init.js";
import { planAgentMcpServers, renderRuntimeMcpConfig } from "../../src/infra/internal/mcp-config.js";
import { assessAgentMcpSupport, summarizeRequiredMcpSupport } from "../../src/infra/internal/mcp-support.js";
import {
  advanceGuidedFlowSession,
  buildShellTranscriptLineMap,
  clearShellEntryState,
  createGuidedFlowSession,
  createInitialShellTuiState,
  createShellOutputRecord,
  createShellExplorerTree,
  createShellTuiViewModel,
  extractShellTranscriptSelectionText,
  findShellTranscriptMatches,
  flattenShellExplorerTree,
  getShellExplorerDefaultExpandedIds,
  getShellLayoutMode,
  getCompletionSuggestions,
  handleShellAlias,
  injectProfileIfNeeded,
  setCommandInput,
  shouldHandoffShellCommand,
  tokenizeCommandLine
} from "../../src/presentation/shell/index.js";
import { hashPathContent } from "../../src/infra/internal/digest.js";
import { fetchRefAndResolveCommit, getCommitObjectType } from "../../src/infra/internal/git-runtime.js";
import {
  materializeProjectedSkillDirectory,
  projectSkillsForAgent,
  renderProjectedSkillMarkdown
} from "../../src/infra/internal/adapters/common.js";
import { createDoctorReport } from "../../src/domain/doctor/report.js";
import { renderDetectText } from "../../src/presentation/presenters/detect-presenter.js";
import { presentDoctorReport } from "../../src/presentation/presenters/doctor-presenter.js";
import { redactPathDetails } from "../../src/shared/text.js";
import { maskMcpServerSecrets } from "../../src/shared/mask-mcp-server.js";
import { closestMatch } from "../../src/shared/suggestions.js";
import { checkSkill } from "../../src/domain/doctor/skill-health.js";
import { isManualOnlyMarkdown, setCodexInvocation, setMarkdownInvocation } from "../../src/infra/internal/skill-invocation.js";
import { mergeSkillSettings, resolveSkillName, selectMcpServersForAgent } from "../../src/infra/internal/skill-settings.js";

function createAgentIntegrationFixture(overrides = {}) {
  const {
    config: configOverrides = null,
    skills: skillsOverrides = null,
    commands: commandsOverrides = null,
    mcp: mcpOverrides = null,
    hooks: hooksOverrides = null,
    ...entryOverrides
  } = overrides;
  return {
    id: "fixture",
    name: "Fixture",
    config: {
      order: 99,
      adapter: "fixture",
      projectionVersion: 1,
      ...(configOverrides ?? {})
    },
    skills: {
      internalDir: ".fixture/skills",
      targets: {
        windows: {
          dir: "%USERPROFILE%\\\\.fixture\\\\skills"
        },
        macos: {
          dir: "$HOME/.fixture/skills"
        },
        linux: {
          dir: "$HOME/.fixture/skills"
        }
      },
      support: {
        nestedDiscovery: true,
        instructions: true,
        frontmatter: false,
        scripts: false,
        assets: false,
        references: false,
        helpers: false,
        ...((skillsOverrides?.support ?? null) ?? {})
      },
      ...Object.fromEntries(
        Object.entries(skillsOverrides ?? {}).filter(([key]) => key !== "support")
      )
    },
    commands: {
      internalDir: ".fixture/commands",
      kind: "markdown-files",
      supportVersion: 1,
      targets: {
        windows: {
          dir: "%USERPROFILE%\\\\.fixture\\\\commands"
        },
        macos: {
          dir: "$HOME/.fixture/commands"
        },
        linux: {
          dir: "$HOME/.fixture/commands"
        }
      },
      support: {
        description: true,
        args: true,
        tags: false,
        frontmatter: true,
        ...((commandsOverrides?.support ?? null) ?? {})
      },
      ...Object.fromEntries(
        Object.entries(commandsOverrides ?? {}).filter(([key]) => key !== "support")
      )
    },
    mcp: {
      internalConfig: ".fixture/mcp.json",
      kind: "json-mcpServers",
      supportVersion: 1,
      hasNonMcpConfig: false,
      targets: {
        windows: {
          config: "%USERPROFILE%\\\\.fixture\\\\mcp.json"
        },
        macos: {
          config: "$HOME/.fixture/mcp.json"
        },
        linux: {
          config: "$HOME/.fixture/mcp.json"
        }
      },
      support: {
        ...((mcpOverrides?.support ?? null) ?? {})
      },
      ...Object.fromEntries(
        Object.entries(mcpOverrides ?? {}).filter(([key]) => key !== "support")
      )
    },
    hooks: {
      internalConfig: ".fixture/hooks.json",
      kind: "json-hooks",
      supportVersion: 1,
      hasNonHookConfig: false,
      targets: {
        windows: {
          config: "%USERPROFILE%\\\\.fixture\\\\hooks.json"
        },
        macos: {
          config: "$HOME/.fixture/hooks.json"
        },
        linux: {
          config: "$HOME/.fixture/hooks.json"
        }
      },
      support: {
        actions: {
          shell: true,
          prompt: true,
          http: false,
          other: false
        },
        events: {
          sessionStart: true,
          beforeAgent: true,
          afterAgent: true,
          beforeTool: true,
          afterTool: true,
          notification: true
        },
        config: {
          conditions: true,
          timeoutMs: true,
          retry: false,
          async: true
        },
        ...((hooksOverrides?.support ?? null) ?? {})
      },
      ...Object.fromEntries(
        Object.entries(hooksOverrides ?? {}).filter(([key]) => key !== "support")
      )
    },
    ...entryOverrides
  };
}

function createLegacyAgentIntegrationFixture(overrides = {}) {
  const normalized = normalizeAgentIntegrationEntry(createAgentIntegrationFixture(overrides));
  return {
    id: normalized.id,
    name: normalized.name,
    order: normalized.order,
    adapter: normalized.adapter,
    internal: { ...normalized.internal },
    targets: Object.fromEntries(
      Object.entries(normalized.targets).map(([osName, target]) => [osName, {
        ...(target.skillsDir ? { skillsDir: target.skillsDir } : {}),
        mcpConfig: target.mcpConfig
      }])
    ),
    hasNonMcpConfig: normalized.hasNonMcpConfig,
    projectionVersion: normalized.projectionVersion,
    mcpSupportVersion: normalized.mcpSupportVersion,
    mcpKind: normalized.mcpKind,
    support: {
      skills: { ...normalized.support.skills },
      mcp: { ...normalized.support.mcp }
    },
    notes: [...normalized.notes]
  };
}

test("normalizeSourceInput handles GitHub shorthand", async () => {
  const descriptor = await normalizeSourceInput("openai/skills");
  assert.equal(descriptor.provider, "git");
  assert.equal(descriptor.repo, "https://github.com/openai/skills.git");
  assert.equal(descriptor.repoPath, "openai/skills");
  assert.equal(inferUpstreamIdFromSourceDescriptor(descriptor), "openai_skills");
});

test("normalizeSourceInput handles GitHub subdirectory URLs", async () => {
  const descriptor = await normalizeSourceInput(
    "https://github.com/openai/skills/tree/main/skills/.system/skill-creator"
  );
  assert.equal(descriptor.provider, "git");
  assert.equal(descriptor.repo, "https://github.com/openai/skills.git");
  assert.equal(descriptor.defaultRef, "main");
  assert.equal(descriptor.root, "skills/.system/skill-creator");
});

test("normalizeSourceInput handles GitLab tree URLs", async () => {
  const descriptor = await normalizeSourceInput(
    "https://gitlab.com/example/group/project/-/tree/main/skills/demo"
  );
  assert.equal(descriptor.provider, "git");
  assert.equal(descriptor.repo, "https://gitlab.com/example/group/project.git");
  assert.equal(descriptor.defaultRef, "main");
  assert.equal(descriptor.root, "skills/demo");
});

test("normalizeSourceInput handles local filesystem paths", async () => {
  const localRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-local-source-"));
  try {
    const descriptor = await normalizeSourceInput(localRoot);
    assert.equal(descriptor.provider, "local-path");
    assert.equal(descriptor.path, localRoot);
    assert.equal(descriptor.displayName, path.basename(localRoot));
  } finally {
    await fs.rm(localRoot, { recursive: true, force: true });
  }
});

test("createSourceIdentity is stable for equivalent git descriptors", async () => {
  const shorthand = await normalizeSourceInput("openai/skills");
  const canonical = await normalizeSourceInput("https://github.com/openai/skills.git");
  assert.equal(createSourceIdentity(shorthand), createSourceIdentity(canonical));
  assert.equal(shorthand.sourceIdentity, canonical.sourceIdentity);
});

test("scanSkillDirectory records optional capabilities without dropping instructions", async () => {
  const skillRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-skill-scan-"));
  try {
    await fs.mkdir(path.join(skillRoot, "scripts"), { recursive: true });
    await fs.mkdir(path.join(skillRoot, "references"), { recursive: true });
    await fs.mkdir(path.join(skillRoot, "assets"), { recursive: true });
    await fs.mkdir(path.join(skillRoot, "helpers"), { recursive: true });
    await fs.writeFile(
      path.join(skillRoot, "SKILL.md"),
      [
        "---",
        "title: capability-demo",
        "summary: Demonstrates optional capability scanning.",
        "---",
        "",
        "# capability-demo",
        "",
        "Capability scan fixture."
      ].join("\n"),
      "utf8"
    );

    const scan = await scanSkillDirectory(skillRoot);
    assert.equal(scan.title, "capability-demo");
    assert.equal(scan.summary.length > 0, true);
    assert.deepEqual(
      scan.capabilities,
      ["assets", "frontmatter", "helpers", "instructions", "references", "scripts"],
      "Optional capability metadata should be preserved alongside instructions."
    );
  } finally {
    await fs.rm(skillRoot, { recursive: true, force: true });
  }
});

test("renderProjectedSkillMarkdown strips YAML frontmatter when unsupported", () => {
  const rendered = renderProjectedSkillMarkdown(
    [
      "---",
      "title: projection-demo",
      "summary: Projection test",
      "---",
      "",
      "# projection-demo",
      "",
      "Body text."
    ].join("\n"),
    {
      frontmatter: false
    }
  );

  assert.equal(rendered.startsWith("---"), false);
  assert.equal(rendered.includes("# projection-demo"), true);
  assert.equal(rendered.includes("Body text."), true);
});

test("materializeProjectedSkillDirectory removes unsupported optional skill entries", async () => {
  const skillRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-projected-skill-source-"));
  const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-projected-skill-target-"));
  const sourceSkillPath = path.join(skillRoot, "demo-skill");
  const targetSkillPath = path.join(targetRoot, "demo-skill");

  try {
    await fs.mkdir(path.join(sourceSkillPath, "scripts"), { recursive: true });
    await fs.mkdir(path.join(sourceSkillPath, "references"), { recursive: true });
    await fs.mkdir(path.join(sourceSkillPath, "assets"), { recursive: true });
    await fs.mkdir(path.join(sourceSkillPath, "helpers"), { recursive: true });
    await fs.writeFile(
      path.join(sourceSkillPath, "SKILL.md"),
      [
        "---",
        "title: demo-skill",
        "---",
        "",
        "# demo-skill",
        "",
        "Projected skill fixture."
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(path.join(sourceSkillPath, "scripts", "run.txt"), "echo hi\n", "utf8");
    await fs.writeFile(path.join(sourceSkillPath, "references", "note.txt"), "ref\n", "utf8");
    await fs.writeFile(path.join(sourceSkillPath, "assets", "note.txt"), "asset\n", "utf8");
    await fs.writeFile(path.join(sourceSkillPath, "helpers", "note.txt"), "helper\n", "utf8");
    await fs.writeFile(path.join(sourceSkillPath, "README.txt"), "keep\n", "utf8");

    await materializeProjectedSkillDirectory(sourceSkillPath, targetSkillPath, {
      frontmatter: false,
      scripts: false,
      references: false,
      assets: false,
      helpers: false
    });

    const projectedMarkdown = await fs.readFile(path.join(targetSkillPath, "SKILL.md"), "utf8");
    assert.equal(projectedMarkdown.startsWith("---"), false);
    assert.equal(await fsExtra.pathExists(path.join(targetSkillPath, "scripts")), false);
    assert.equal(await fsExtra.pathExists(path.join(targetSkillPath, "references")), false);
    assert.equal(await fsExtra.pathExists(path.join(targetSkillPath, "assets")), false);
    assert.equal(await fsExtra.pathExists(path.join(targetSkillPath, "helpers")), false);
    assert.equal(await fsExtra.pathExists(path.join(targetSkillPath, "README.txt")), true);
  } finally {
    await fs.rm(skillRoot, { recursive: true, force: true });
    await fs.rm(targetRoot, { recursive: true, force: true });
  }
});

test("projectSkillsForAgent creates flattened aliases and filtered skill trees when nested discovery is unsupported", async () => {
  const bundleRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-bundle-skills-"));
  const runtimeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-runtime-skills-"));
  const sourceSkillPath = path.join(bundleRoot, "anthropic", "demo-skill");

  try {
    await fs.mkdir(path.join(sourceSkillPath, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(sourceSkillPath, "SKILL.md"),
      [
        "---",
        "title: demo-skill",
        "---",
        "",
        "# demo-skill",
        "",
        "Projection fixture."
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(path.join(sourceSkillPath, "scripts", "run.txt"), "echo hi\n", "utf8");

    const projection = await projectSkillsForAgent(bundleRoot, path.join(runtimeRoot, "skills"), {
      id: "fixture",
      support: {
        skills: {
          nestedDiscovery: false,
          frontmatter: false,
          scripts: false,
          assets: true,
          references: true,
          helpers: false
        }
      }
    });

    assert.deepEqual(
      projection.projectionPlan.get("anthropic/demo-skill"),
      ["vendor__anthropic__demo-skill"]
    );
    assert.equal(await fsExtra.pathExists(path.join(runtimeRoot, "skills", "anthropic")), false, "a folder the agent never looks into should not be copied.");
    assert.equal(await fsExtra.pathExists(path.join(runtimeRoot, "skills", "vendor__anthropic__demo-skill", "scripts")), false);
    const aliasMarkdown = await fs.readFile(
      path.join(runtimeRoot, "skills", "vendor__anthropic__demo-skill", "SKILL.md"),
      "utf8"
    );
    assert.equal(aliasMarkdown.startsWith("---"), false);
  } finally {
    await fs.rm(bundleRoot, { recursive: true, force: true });
    await fs.rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("summarizeSkillFeatureSupport only flags unsupported optional features as advisory mismatches", () => {
  const summary = summarizeSkillFeatureSupport(["instructions", "scripts", "references"], {
    support: {
      skills: {
        instructions: true,
        scripts: false,
        references: true
      }
    }
  });

  assert.deepEqual(summary.checks, [
    { feature: "scripts", supported: false },
    { feature: "references", supported: true }
  ]);
  assert.deepEqual(summary.unsupported, [
    { feature: "scripts", supported: false }
  ]);
});

test("createEmptyImportLock returns the current v3 lockfile shape", () => {
  const lock = createEmptyImportLock();
  assert.equal(lock.schemaVersion, 3);
  assert.deepEqual(lock.pins, []);
  assert.deepEqual(lock.imports, []);
});

test("loadImportLock initializes the canonical v3 lockfile when none exists", async () => {
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-lock-migration-"));
  const workspaceRoot = path.join(tempHome, "workspace");
  await fs.mkdir(workspaceRoot, { recursive: true });

  const importLockUrl = pathToFileURL(
    path.join(process.cwd(), "src", "infra", "internal", "import-lock.js")
  ).href;
  const script = `
    import { loadImportLock } from ${JSON.stringify(importLockUrl)};
    const state = await loadImportLock();
    console.log(JSON.stringify({
      path: state.path,
      exists: state.exists,
      changed: state.changed,
      keys: Object.keys(state).sort(),
      lock: state.lock
    }));
  `;

  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      SKILLS_SYNC_HOME: tempHome
    }
  });

  try {
    assert.equal(result.status, 0, result.stderr || "Lock initialization subprocess should succeed.");
    const payload = JSON.parse(result.stdout.trim());
    assert.equal(payload.path, path.join(workspaceRoot, "skills-sync.lock.json"));
    assert.equal(payload.exists, false);
    assert.equal(payload.changed, false);
    assert.deepEqual(payload.keys, ["changed", "exists", "lock", "path"]);
    assert.equal(payload.lock.schemaVersion, 3);
    assert.deepEqual(payload.lock.pins, []);
    assert.deepEqual(payload.lock.imports, []);
  } finally {
    await fs.rm(tempHome, { recursive: true, force: true });
  }
});

test("loadAgentRegistry exposes formal compatibility matrix metadata", async () => {
  const registry = await loadAgentRegistry();
  const cursor = registry.find((entry) => entry.id === "cursor");
  assert.equal(typeof cursor?.projectionVersion, "number");
  assert.equal(typeof cursor?.mcpSupportVersion, "number");
  assert.equal(typeof cursor?.support?.skills?.nestedDiscovery, "boolean");
  assert.equal(typeof cursor?.support?.mcp?.transports?.stdio, "boolean");
  assert.equal(typeof cursor?.support?.mcp?.config?.mergeStrategy, "string");
  assert.equal(typeof cursor?.mcpKind, "string");
  assert.equal(Array.isArray(cursor?.notes), true);
});

test("loadAgentIntegrations derives registry and targets from per-agent integration files", async () => {
  const integrations = await loadAgentIntegrations();
  const ids = integrations.map((entry) => entry.id);
  assert.deepEqual(ids, ["codex", "claude", "cursor", "copilot", "gemini"]);
  const claude = integrations.find((entry) => entry.id === "claude");

  const windowsTargets = buildTargetsDocument(integrations, "windows");
  assert.equal(typeof windowsTargets.codex?.mcpConfig, "string");
  assert.equal(typeof windowsTargets.codex?.commandsDir, "string");
  assert.equal(typeof windowsTargets.cursor?.skillsDir, "string");
  assert.equal(typeof windowsTargets.gemini?.hooksConfig, "string");
  assert.equal(typeof integrations[0]?.hasNonMcpConfig, "boolean");
  assert.equal(typeof windowsTargets.codex?.hasNonMcpConfig, "boolean");
  assert.equal(typeof integrations[0]?.internal?.skillsDir, "string");
  assert.equal(typeof integrations[0]?.internal?.commandsDir, "string");
  assert.equal(typeof integrations[0]?.internal?.hooksConfig, "string");
  assert.equal(typeof integrations[0]?.adapter, "string");
  assert.equal(typeof claude?.commandKind, "string");
  assert.equal(typeof claude?.hookKind, "string");
  assert.equal(claude?.mcpKind, "claude-json-type");
  assert.equal(claude?.commandKind, "markdown-files");
  assert.equal(claude?.hookKind, "json-hooks");
  assert.equal(claude?.hasNonMcpConfig, true);
  assert.equal(claude?.hasNonHookConfig, true);
  assert.equal(windowsTargets.claude?.mcpConfig, "%USERPROFILE%\\\\.claude.json");
});

test("normalizeAgentIntegrationEntry defaults missing MCP support and version conservatively", () => {
  const normalized = normalizeAgentIntegrationEntry(createAgentIntegrationFixture({
    mcp: {
      supportVersion: undefined,
      support: undefined
    }
  }));

  assert.equal(normalized.mcpSupportVersion, 1);
  assert.equal(normalized.support.mcp.transports.stdio, false);
  assert.equal(normalized.support.mcp.auth.oauth, false);
  assert.equal(normalized.support.mcp.capabilities.tools, false);
  assert.equal(normalized.support.mcp.config.mergeStrategy, "replace");
});

test("normalizeAgentIntegrationEntry preserves authored mcp.hasNonMcpConfig and emits it into derived targets", () => {
  const normalized = normalizeAgentIntegrationEntry(createAgentIntegrationFixture({
    mcp: {
      hasNonMcpConfig: true
    }
  }));
  const windowsTargets = buildTargetsDocument([normalized], "windows");

  assert.equal(normalized.hasNonMcpConfig, true);
  assert.equal(windowsTargets.fixture.hasNonMcpConfig, true);
});

test("normalizeAgentIntegrationEntry migrates legacy nested hasNonMcpConfig values", () => {
  const fixture = createLegacyAgentIntegrationFixture();
  delete fixture.hasNonMcpConfig;
  fixture.targets.windows.hasNonMcpConfig = true;
  fixture.targets.macos.hasNonMcpConfig = true;
  fixture.targets.linux.hasNonMcpConfig = true;

  const normalized = normalizeAgentIntegrationEntry(fixture);

  assert.equal(normalized.hasNonMcpConfig, true);
  assert.equal("hasNonMcpConfig" in normalized.targets.windows, false);
});

test("normalizeAgentIntegrationEntry deep-merges partial MCP support overrides", () => {
  const normalized = normalizeAgentIntegrationEntry(createAgentIntegrationFixture({
    mcp: {
      support: {
        transports: {
          stdio: true
        },
        config: {
          url: true,
          mergeStrategy: "managed-block"
        }
      }
    }
  }));

  assert.equal(normalized.support.mcp.transports.stdio, true);
  assert.equal(normalized.support.mcp.transports.sse, false);
  assert.equal(normalized.support.mcp.config.url, true);
  assert.equal(normalized.support.mcp.config.command, false);
  assert.equal(normalized.support.mcp.config.mergeStrategy, "managed-block");
});

test("normalizeCommandsDocument and normalizeHooksDocument keep deterministic profile entity state", () => {
  const commands = normalizeCommandsDocument({
    commands: [
      {
        name: "review-pr",
        prompt: "Review the current pull request.",
        tags: ["beta", "alpha", "alpha"],
        targets: ["Cursor", "claude", "cursor"]
      }
    ]
  });
  assert.deepEqual(commands, {
    schemaVersion: 1,
    commands: [
      {
        id: "review-pr",
        name: "review-pr",
        body: "Review the current pull request.",
        tags: ["alpha", "beta"]
      }
    ]
  });

  const hooks = normalizeHooksDocument({
    hooks: [
      {
        name: "pre-tool",
        event: "beforeTool",
        conditions: ["Write", "Edit", "Write"],
        action: {
          type: "shell",
          payload: "echo ok"
        }
      }
    ]
  });
  assert.deepEqual(hooks, {
    schemaVersion: 1,
    hooks: [
      {
        id: "pre-tool",
        name: "pre-tool",
        event: "beforeTool",
        conditions: ["Edit", "Write"],
        action: {
          type: "shell",
          payload: "echo ok"
        }
      }
    ]
  });

  const mergedCommands = mergeCommandsDocuments([
    normalizeCommandsDocument({
      commands: [{ id: "review-pr", name: "Review PR", body: "First version." }]
    }),
    normalizeCommandsDocument({
      commands: [{ id: "review-pr", name: "Review PR", body: "Second version.", enabled: false }]
    })
  ]);
  assert.deepEqual(mergedCommands.commands, [
    {
      id: "review-pr",
      name: "Review PR",
      body: "Second version.",
      enabled: false
    }
  ]);

  const mergedHooks = mergeHooksDocuments([
    normalizeHooksDocument({
      hooks: [{
        id: "pre-tool",
        name: "pre-tool",
        event: "beforeTool",
        action: { type: "shell", payload: "echo first" }
      }]
    }),
    normalizeHooksDocument({
      hooks: [{
        id: "pre-tool",
        name: "pre-tool",
        event: "beforeTool",
        action: { type: "shell", payload: "echo second" },
        enabled: false
      }]
    })
  ]);
  assert.deepEqual(mergedHooks.hooks, [
    {
      id: "pre-tool",
      name: "pre-tool",
      event: "beforeTool",
      action: { type: "shell", payload: "echo second" },
      enabled: false
    }
  ]);
});

test("buildCommandProjection renders command artifacts and lossy diagnostics per agent", () => {
  const commands = normalizeCommandsDocument({
    commands: [
      {
        id: "review-pr",
        name: "review-pr",
        description: "Review the current pull request.",
        body: "Inspect the active branch and summarize the risky changes.",
        args: [{ name: "scope" }],
        tags: ["triage"]
      }
    ]
  });

  const claudeAgent = normalizeAgentIntegrationEntry(createAgentIntegrationFixture({
    id: "claude",
    commands: {
      kind: "markdown-files",
      support: {
        description: true,
        args: true,
        tags: false,
        frontmatter: true
      }
    }
  }));
  const claudeProjection = buildCommandProjection(commands, claudeAgent);
  assert.equal(claudeProjection.commands.length, 1);
  assert.equal(claudeProjection.commands[0].relativePath, "review-pr.md");
  assert.equal(claudeProjection.commands[0].content.includes('argument-hint: "[scope]"'), true);
  assert.equal(claudeProjection.commands[0].content.includes("User arguments: $ARGUMENTS"), true);
  assert.deepEqual(
    claudeProjection.diagnostics.map((entry) => ({ code: entry.code, fields: entry.fields })),
    [{ code: "lossy-command-translation", fields: ["tags"] }]
  );

  const codexAgent = normalizeAgentIntegrationEntry(createAgentIntegrationFixture({
    id: "codex",
    commands: {
      kind: "skills-backed",
      support: {
        description: true,
        args: false,
        tags: false,
        frontmatter: true
      }
    }
  }));
  const codexProjection = buildCommandProjection(commands, codexAgent);
  assert.equal(codexProjection.commands.length, 1);
  assert.equal(codexProjection.commands[0].type, "dir");
  assert.equal(codexProjection.commands[0].relativePath, "review-pr");
  assert.equal(codexProjection.commands[0].files[0].relativePath, "SKILL.md");
  assert.equal(codexProjection.commands[0].files[0].content.includes("# /review-pr"), true);
  assert.deepEqual(
    codexProjection.diagnostics.map((entry) => ({ code: entry.code, fields: entry.fields })),
    [{ code: "lossy-command-translation", fields: ["args", "tags"] }]
  );
});

test("buildHookProjection maps supported hook events and reports unsupported translations honestly", () => {
  const hooks = normalizeHooksDocument({
    hooks: [
      {
        id: "pre-tool-shell",
        name: "pre-tool-shell",
        event: "beforeTool",
        conditions: ["Write"],
        timeoutMs: 1500,
        action: {
          type: "shell",
          payload: "echo ok"
        }
      },
      {
        id: "prompt-only",
        name: "prompt-only",
        event: "beforeTool",
        action: {
          type: "prompt",
          payload: "Reflect before tool use."
        }
      }
    ]
  });

  const claudeAgent = normalizeAgentIntegrationEntry(createAgentIntegrationFixture({
    id: "claude",
    hooks: {
      kind: "json-hooks",
      support: {
        actions: {
          shell: true,
          prompt: true,
          http: true,
          other: false
        },
        events: {
          sessionStart: true,
          beforeAgent: true,
          afterAgent: true,
          beforeTool: true,
          afterTool: true,
          notification: true
        },
        config: {
          conditions: true,
          timeoutMs: true,
          retry: false,
          async: true
        }
      }
    }
  }));
  const claudeProjection = buildHookProjection(hooks, claudeAgent);
  assert.deepEqual(claudeProjection.projectedDocument, {
    hooks: {
      PreToolUse: [
        {
          hooks: [
            {
              type: "prompt",
              prompt: "Reflect before tool use."
            }
          ]
        },
        {
          matcher: "Write",
          hooks: [
            {
              type: "command",
              command: "echo ok",
              timeout: 2
            }
          ]
        }
      ]
    }
  });
  assert.equal(
    claudeProjection.diagnostics.some((entry) => entry.code === "lossy-hook-translation"),
    false,
    "beforeTool maps one-to-one to PreToolUse, so it is not a lossy translation."
  );

  const geminiAgent = normalizeAgentIntegrationEntry(createAgentIntegrationFixture({
    id: "gemini",
    hooks: {
      kind: "json-hooks",
      support: {
        actions: {
          shell: true,
          prompt: false,
          http: false,
          other: false
        },
        events: {
          sessionStart: true,
          beforeAgent: true,
          afterAgent: true,
          beforeTool: true,
          afterTool: true,
          notification: true
        },
        config: {
          conditions: true,
          timeoutMs: true,
          retry: false,
          async: false
        }
      }
    }
  }));
  const geminiProjection = buildHookProjection(hooks, geminiAgent);
  assert.deepEqual(geminiProjection.skipped, [
    {
      id: "prompt-only",
      name: "prompt-only",
      reason: "action type 'prompt' is not supported by Gemini hooks"
    }
  ]);
  assert.equal(
    geminiProjection.diagnostics.some((entry) => entry.code === "unsupported-hook"),
    true
  );
  assert.deepEqual(geminiProjection.projectedDocument, {
    hooks: {
      BeforeTool: [
        {
          matcher: "Write",
          hooks: [
            {
              type: "command",
              command: "echo ok",
              name: "pre-tool-shell",
              timeout: 1500
            }
          ]
        }
      ]
    }
  });
});

test("MCP support selectors read normalized agent matrices", async () => {
  const registry = await loadAgentRegistry();
  const byId = new Map(registry.map((entry) => [entry.id, entry]));

  assert.equal(supportsMcpTransport(byId.get("codex"), "stdio"), true);
  assert.equal(supportsMcpTransport(byId.get("codex"), "sse"), false, "Codex documents stdio and streamable HTTP only.");
  assert.equal(supportsMcpTransport(byId.get("claude"), "sse"), true);
  assert.equal(supportsMcpAuth(byId.get("gemini"), "providerAuth"), true);
  assert.equal(supportsMcpAuth(byId.get("copilot"), "oauth"), false);
  assert.equal(supportsMcpCapability(byId.get("claude"), "resources"), true);
  assert.equal(supportsMcpCapability(byId.get("cursor"), "resources"), false);
  assert.equal(supportsMcpConfigField(byId.get("cursor"), "envFile"), true);
  assert.equal(supportsMcpConfigField(byId.get("claude"), "enabledTools"), false);
  assert.equal(getMcpMergeStrategy(byId.get("codex")), "managed-block");
  assert.equal(getMcpMergeStrategy(byId.get("cursor")), "replace");
  assert.equal(supportsToolFiltering(byId.get("codex")), true);
  assert.equal(supportsToolFiltering(byId.get("claude")), false);
});

const buildToolJsonMcpServers = (canonicalMcp, tool) =>
  Object.fromEntries(planAgentMcpServers(canonicalMcp, { id: tool }).entries.map(({ managedName, entry }) => [managedName, entry]));

test("summarizeRequiredMcpSupport derives runtime MCP requirements from canonical servers and config kind", () => {
  const requirements = summarizeRequiredMcpSupport(
    {
      mcpServers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem"],
          env: {
            ROOT: "$HOME"
          }
        },
        notion: {
          url: "https://mcp.notion.com/mcp"
        },
        events: {
          url: "https://example.com/sse",
          transport: "sse"
        }
      }
    },
    {
      configKind: "toml-managed-block"
    }
  );

  assert.equal(requirements.capabilities.tools, true);
  assert.equal(requirements.transports.stdio, true);
  assert.equal(requirements.transports.streamableHttp, true);
  assert.equal(requirements.transports.sse, true);
  assert.equal(requirements.config.command, true);
  assert.equal(requirements.config.args, true);
  assert.equal(requirements.config.env, true);
  assert.equal(requirements.config.url, true);
  assert.equal(requirements.config.managedBlock, true);
  assert.equal(requirements.config.mergeStrategy, "managed-block");
});

test("assessAgentMcpSupport reports unsupported requirement groups from the normalized support matrix", async () => {
  const registry = await loadAgentRegistry();
  const byId = new Map(registry.map((entry) => [entry.id, entry]));
  const assessment = assessAgentMcpSupport(byId.get("copilot"), {
    requirements: {
      auth: {
        oauth: true
      },
      capabilities: {
        resources: true
      },
      advanced: {
        roots: true
      },
      config: {
        cwd: true,
        managedBlock: true,
        mergeStrategy: "managed-block"
      }
    }
  });

  assert.deepEqual(
    assessment.issues.map((issue) => issue.message),
    [
      "support.mcp.auth.oauth",
      "support.mcp.capabilities.resources",
      "support.mcp.advanced.roots",
      "support.mcp.config.cwd",
      "support.mcp.config.managedBlock",
      "support.mcp.config.mergeStrategy=managed-block"
    ]
  );
});

test("renderRuntimeMcpConfig rejects agent MCP projections that require unsupported transports", async () => {
  const unsupportedAgent = normalizeAgentIntegrationEntry(createAgentIntegrationFixture({
    mcp: {
      support: {
        transports: {
          stdio: true,
          streamableHttp: true,
          sse: false
        }
      }
    }
  }));

  assert.throws(
    () =>
      renderRuntimeMcpConfig(
        {
          mcpServers: {
            events: {
              url: "https://example.com/sse",
              transport: "sse"
            }
          }
        },
        unsupportedAgent
      ),
    /support\.mcp\.transports\.sse/
  );
});

test("buildToolJsonMcpServers renders Copilot-compatible stdio and remote server shapes", () => {
  const projected = buildToolJsonMcpServers(
    {
      mcpServers: {
        filesystem: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem"]
        },
        notion: {
          url: "https://mcp.notion.com/mcp"
        },
        events: {
          url: "https://example.com/sse",
          transport: "sse"
        }
      }
    },
    "copilot"
  );

  assert.deepEqual(projected.filesystem, {
    type: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem"],
    tools: ["*"]
  });
  assert.deepEqual(projected.notion, {
    type: "http",
    url: "https://mcp.notion.com/mcp",
    tools: ["*"]
  });
  assert.deepEqual(projected.events, {
    type: "sse",
    url: "https://example.com/sse",
    tools: ["*"]
  });
});

test("buildToolJsonMcpServers renders Gemini-compatible command/url server shapes", () => {
  const projected = buildToolJsonMcpServers(
    {
      mcpServers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem"]
        },
        notion: {
          url: "https://mcp.notion.com/mcp"
        }
      }
    },
    "gemini"
  );

  assert.deepEqual(projected.filesystem, {
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem"]
  });
  assert.deepEqual(projected.notion, {
    url: "https://mcp.notion.com/mcp"
  });
});

test("buildToolJsonMcpServers renders Claude-compatible type-based server shapes", () => {
  const projected = buildToolJsonMcpServers(
    {
      mcpServers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem"]
        },
        notion: {
          url: "https://mcp.notion.com/mcp"
        },
        events: {
          url: "https://example.com/sse",
          transport: "sse"
        }
      }
    },
    "claude"
  );

  assert.deepEqual(projected.filesystem, {
    type: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem"]
  });
  assert.deepEqual(projected.notion, {
    type: "http",
    url: "https://mcp.notion.com/mcp"
  });
  assert.deepEqual(projected.events, {
    type: "sse",
    url: "https://example.com/sse"
  });
});

test("buildToolJsonMcpServers sanitizes Claude-incompatible MCP server names", () => {
  const projected = buildToolJsonMcpServers(
    {
      mcpServers: {
        "io.github.github/github-mcp-server": {
          url: "https://api.githubcopilot.com/mcp/"
        },
        "atlassian/atlassian-mcp-server": {
          url: "https://mcp.atlassian.com/v1/mcp"
        }
      }
    },
    "claude"
  );

  assert.deepEqual(
    Object.keys(projected).sort((left, right) => left.localeCompare(right)),
    ["atlassian_atlassian-mcp-server", "io_github_github_github-mcp-server"]
  );
});

test("normalizeMcpManifest preserves remote transport metadata and upgrades Atlassian legacy SSE URLs", () => {
  const normalized = normalizeMcpManifest({
    servers: {
      atlassian: {
        url: "https://mcp.atlassian.com/v1/sse"
      },
      events: {
        url: "https://example.com/sse",
        transport: "sse"
      }
    }
  });

  assert.deepEqual(normalized.mcpServers.atlassian, {
    url: "https://mcp.atlassian.com/v1/mcp"
  });
  assert.deepEqual(normalized.mcpServers.events, {
    url: "https://example.com/sse",
    transport: "sse"
  });
});

test("movePathWithFallback copies and removes source when rename is blocked", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-init-move-fallback-"));
  const sourcePath = path.join(tempRoot, "workspace");
  const targetPath = path.join(tempRoot, "workspace.backup");
  const markerPath = path.join(sourcePath, "profiles", "personal.json");

  await fs.mkdir(path.dirname(markerPath), { recursive: true });
  await fs.writeFile(markerPath, '{"name":"personal"}\n', "utf8");

  const originalRename = fsExtra.rename;
  fsExtra.rename = async () => {
    const error = new Error("rename blocked");
    error.code = "EPERM";
    throw error;
  };

  try {
    const moved = await movePathWithFallback(sourcePath, targetPath);
    assert.equal(moved, true);
    assert.equal(await fs.stat(targetPath).then(() => true).catch(() => false), true);
    assert.equal(await fs.stat(sourcePath).then(() => true).catch(() => false), false);
    assert.equal(
      await fs.readFile(path.join(targetPath, "profiles", "personal.json"), "utf8"),
      '{"name":"personal"}\n'
    );
  } finally {
    fsExtra.rename = originalRename;
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("getCommitObjectType resolves the repository root and nested paths", async () => {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-commit-object-type-"));
  const runGitChecked = (args) => {
    const result = spawnSync("git", ["-c", "user.name=skills-sync-tests", "-c", "user.email=skills-sync-tests@example.com", ...args], {
      cwd: repoPath,
      encoding: "utf8"
    });
    assert.equal(result.status, 0, `git ${args.join(" ")} should succeed.\n${result.stderr ?? ""}`);
    return result.stdout.trim();
  };
  try {
    await fs.mkdir(path.join(repoPath, "nested"));
    await fs.writeFile(path.join(repoPath, "nested", "SKILL.md"), "fixture\n", "utf8");
    runGitChecked(["init"]);
    runGitChecked(["add", "."]);
    runGitChecked(["commit", "-m", "init"]);
    const commit = runGitChecked(["rev-parse", "HEAD"]);

    assert.equal(await getCommitObjectType(repoPath, commit, "."), "tree");
    assert.equal(await getCommitObjectType(repoPath, commit, "nested"), "tree");
    assert.equal(await getCommitObjectType(repoPath, commit, "nested/SKILL.md"), "blob");
    assert.equal(await getCommitObjectType(repoPath, commit, "absent"), null);
  } finally {
    await fs.rm(repoPath, { recursive: true, force: true });
  }
});

test("hashPathContent ignores git metadata", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-hash-git-"));
  try {
    await fs.writeFile(path.join(root, "SKILL.md"), "fixture\n", "utf8");
    const before = await hashPathContent(root);
    await fs.mkdir(path.join(root, ".git"));
    await fs.writeFile(path.join(root, ".git", "FETCH_HEAD"), "changes on every fetch\n", "utf8");
    assert.equal(await hashPathContent(root), before);
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules\n", "utf8");
    assert.notEqual(await hashPathContent(root), before, "tracked dotfiles are skill content");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("fetchRefAndResolveCommit falls back from missing main to master only when allowed", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-main-master-fallback-"));
  const originPath = path.join(tempRoot, "origin");
  const clonePath = path.join(tempRoot, "clone");

  const runGitChecked = (args, cwd) => {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "skills-sync-tests",
        GIT_AUTHOR_EMAIL: "skills-sync-tests@example.com",
        GIT_COMMITTER_NAME: "skills-sync-tests",
        GIT_COMMITTER_EMAIL: "skills-sync-tests@example.com"
      }
    });

    assert.equal(
      result.status,
      0,
      `git ${args.join(" ")} should succeed.\nSTDOUT:\n${result.stdout ?? ""}\nSTDERR:\n${result.stderr ?? ""}`
    );
    return result.stdout.trim();
  };

  try {
    await fs.mkdir(originPath, { recursive: true });
    runGitChecked(["init"], originPath);
    runGitChecked(["branch", "-M", "master"], originPath);
    await fs.writeFile(path.join(originPath, "README.md"), "fixture\n", "utf8");
    runGitChecked(["add", "README.md"], originPath);
    runGitChecked(["commit", "-m", "init"], originPath);
    const expectedCommit = runGitChecked(["rev-parse", "--verify", "master^{commit}"], originPath);

    runGitChecked(["clone", "--filter=blob:none", "--no-checkout", originPath, clonePath], tempRoot);

    await assert.rejects(
      fetchRefAndResolveCommit(clonePath, "main", { repo: originPath }),
      (error) => error.message.includes("'main'") && error.message.includes(originPath),
      "A missing ref should be an error that names the ref and the repository."
    );

    const resolved = await fetchRefAndResolveCommit(clonePath, "main", { repo: originPath, fallbackToDefault: true });
    assert.equal(
      resolved.ref,
      "master",
      "Missing main should fall back to the repository default/master branch."
    );
    assert.equal(
      resolved.commit,
      expectedCommit,
      "Fallback resolution should return the master branch commit."
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("the shell explorer routes skill mutations through interactive selection", () => {
  const { rows } = flattenShellExplorerTree(createShellExplorerTree(), { filter: "-skill" });

  assert.equal(
    rows.some((row) => row.command === "profile add-skill --interactive"),
    true,
    "profile add-skill should opt into interactive skill selection."
  );
  assert.equal(
    rows.some((row) => row.command === "profile remove-skill "),
    true,
    "profile remove-skill should offer the prefilled removal flow."
  );
});

test("tokenizeCommandLine preserves quoted arguments for shell input", () => {
  const tokens = tokenizeCommandLine(`profile new-skill "demo skill" --path "skills/demo skill"`);
  assert.deepEqual(tokens, [
    "profile",
    "new-skill",
    "demo skill",
    "--path",
    "skills/demo skill"
  ]);
});

test("handleShellAlias updates shell profile context aliases", () => {
  const alias = handleShellAlias(":profile work", "personal");
  assert.deepEqual(alias, {
    type: "set-profile",
    nextProfile: "work"
  });

  const clearProfileAlias = handleShellAlias(":profile none", "personal");
  assert.deepEqual(clearProfileAlias, {
    type: "set-profile",
    nextProfile: null
  });
});

test("injectProfileIfNeeded only decorates profile-aware commands", () => {
  assert.deepEqual(
    injectProfileIfNeeded(["sync", "--dry-run"], "personal"),
    ["sync", "--dry-run", "--profile", "personal"]
  );
  assert.deepEqual(
    injectProfileIfNeeded(["list", "skills"], "personal"),
    ["list", "skills"]
  );
});

test("getCompletionSuggestions includes subcommand expansions and option completions", () => {
  assert.deepEqual(
    getCompletionSuggestions("profile").slice(0, 3),
    ["profile show", "profile inspect", "profile refresh"]
  );
  assert.deepEqual(getCompletionSuggestions("list skills --f"), ["--format"]);
});

test("shouldHandoffShellCommand isolates prompt-heavy shell flows", () => {
  assert.equal(shouldHandoffShellCommand(["profile", "add-skill", "--interactive"]), true);
  assert.equal(shouldHandoffShellCommand(["profile", "remove-skill", "--upstream", "demo"]), true);
  assert.equal(shouldHandoffShellCommand(["profile", "remove-skill", "--upstream", "demo", "--yes"]), false);
  assert.equal(shouldHandoffShellCommand(["sync", "--dry-run"]), false);
});

test("getShellLayoutMode selects wide, compact, and fallback breakpoints", () => {
  assert.equal(getShellLayoutMode(120, 40), "wide");
  assert.equal(getShellLayoutMode(90, 22), "compact");
  assert.equal(getShellLayoutMode(70, 17), "fallback");
});

test("flattenShellExplorerTree auto-expands ancestor paths for filtered matches", () => {
  const tree = createShellExplorerTree();
  const flattened = flattenShellExplorerTree(tree, {
    expandedIds: new Set(getShellExplorerDefaultExpandedIds(tree)),
    filter: "agents drift"
  });

  const rowIds = flattened.rows.map((row) => row.id);
  assert.equal(rowIds.includes("agents"), true);
  assert.equal(rowIds.includes("agents-drift"), true);
  assert.equal(rowIds.includes("explore-agents-drift"), true);
  assert.equal(rowIds.includes("explore-agents-drift-apply"), true);
  assert.equal(flattened.expandedIds.has("agents"), true);
  assert.equal(flattened.expandedIds.has("agents-drift"), true);
});

test("createShellExplorerTree exposes the interactive shell catalog", () => {
  const tree = createShellExplorerTree();
  const flattened = flattenShellExplorerTree(tree, {
    expandedIds: new Set([
      "setup",
      "profiles",
      "skills",
      "mcps",
      "upstreams",
      "agents",
      "setup-init",
      "setup-sync",
      "setup-health",
      "profiles-current",
      "profiles-manage",
      "profiles-inspect",
      "skills-list",
      "skills-search",
      "skills-manage",
      "skills-refresh",
      "mcps-list",
      "mcps-manage",
      "upstreams-list",
      "upstreams-manage",
      "agents-list",
      "agents-drift"
    ])
  });
  const commands = flattened.rows
    .filter((row) => row.kind === "action")
    .map((row) => row.command);

  assert.equal(commands.includes("detect"), true, "explorer should expose agent detection.");
  assert.equal(commands.includes("use "), true, "explorer should expose profile switching.");
  assert.equal(commands.includes("new "), true, "explorer should expose profile creation.");
  assert.equal(commands.includes("list mcps"), true, "explorer should expose MCP inventory.");
  assert.equal(commands.includes("list everything"), true, "explorer should expose combined inventory.");
  assert.equal(commands.includes("list upstreams"), true, "explorer should expose upstream inventory.");
  assert.equal(commands.includes("list upstream-content --upstream "), true, "explorer should expose upstream content browsing.");
  assert.equal(commands.includes("upstream add --source "), true, "explorer should expose upstream registration.");
  assert.equal(commands.includes("profile refresh"), true, "explorer should expose profile refresh.");
  assert.equal(commands.includes("profile add-mcp"), true, "explorer should expose MCP mutation.");
  assert.equal(commands.includes("profile add-skill --interactive"), true, "explorer should expose skill import.");
  assert.equal(commands.includes("profile diff "), true, "explorer should prefill profile comparison.");
  assert.equal(commands.includes("workspace sync"), false, "workspace commands should stay out of the interactive explorer.");
});

test("guided explorer actions expose flow metadata", () => {
  const tree = createShellExplorerTree();
  const flattened = flattenShellExplorerTree(tree, {
    expandedIds: new Set([
      "skills",
      "skills-manage",
      "mcps",
      "mcps-manage",
      "upstreams",
      "upstreams-manage"
    ])
  });

  const upstreamAdd = flattened.rows.find((row) => row.id === "profile-upstream-add");
  const skillAdd = flattened.rows.find((row) => row.id === "profile-skills-add");
  const mcpAdd = flattened.rows.find((row) => row.id === "profile-mcp-add");

  assert.equal(upstreamAdd?.mode, "guided");
  assert.equal(upstreamAdd?.flowId, "upstream-add");
  assert.equal(skillAdd?.mode, "guided");
  assert.equal(skillAdd?.flowId, "skill-add");
  assert.equal(mcpAdd?.mode, "guided");
  assert.equal(mcpAdd?.flowId, "mcp-add");
});

test("createShellTuiViewModel exposes explorer-first shell state", () => {
  const state = createInitialShellTuiState("personal");
  const viewModel = createShellTuiViewModel(state);

  assert.equal(viewModel.profileLabel, "personal");
  assert.equal(viewModel.activePane, "explorer");
  assert.equal(viewModel.layoutMode, "wide");
  assert.equal(viewModel.explorerRows[0]?.label, "Setup");
  assert.equal(viewModel.footerHints.some((hint) => hint.key === ":" && hint.label === "command"), true);
  assert.equal(viewModel.transcriptBlockCount, 1);
});

test("clearShellEntryState resets transient command-bar state", () => {
  const state = createInitialShellTuiState("personal");
  setCommandInput(state, "sync --dry-run");
  state.promptMode = "command";
  state.guided = { currentStep: { id: "source" } };
  state.historyDraft = "sync --dry-run";
  state.historyIndex = 0;

  clearShellEntryState(state);

  assert.equal(state.commandInput, "");
  assert.equal(state.cursorOffset, 0);
  assert.equal(state.promptMode, null);
  assert.equal(state.guided, null);
  assert.equal(state.historyDraft, "");
  assert.equal(state.historyIndex, null);
});

test("guided upstream add flow assembles canonical CLI args", async () => {
  const session = await createGuidedFlowSession({
    flowId: "upstream-add",
    context: {
      flowDefaults: {
        variant: "profile"
      }
    }
  });

  assert.equal(session.currentStep.id, "source");
  session.ui.textValue = "matlab/skills";
  await advanceGuidedFlowSession(session);
  assert.equal(session.currentStep.id, "upstreamAliasId");

  session.ui.textValue = "matlab_skills";
  await advanceGuidedFlowSession(session);
  assert.equal(session.currentStep.id, "advancedFlags");

  session.ui.textValue = "--default-ref main";
  await advanceGuidedFlowSession(session);
  assert.equal(session.currentStep.id, "review");
  assert.equal(session.currentStep.commandText.includes("profile add-upstream"), true);

  const result = await advanceGuidedFlowSession(session);
  assert.equal(result.type, "completed");
  assert.deepEqual(result.commandArgs, [
    "profile",
    "add-upstream",
    "matlab_skills",
    "--source",
    "matlab/skills",
    "--default-ref",
    "main"
  ]);
});

test("guided mcp add flow branches to the correct transport fields", async () => {
  const stdioSession = await createGuidedFlowSession({
    flowId: "mcp-add",
    activeProfile: "personal"
  });

  assert.equal(stdioSession.currentStep.id, "serverName");
  stdioSession.ui.textValue = "filesystem";
  await advanceGuidedFlowSession(stdioSession);
  assert.equal(stdioSession.currentStep.id, "transport");

  await advanceGuidedFlowSession(stdioSession);
  assert.equal(stdioSession.currentStep.id, "command");

  const httpSession = await createGuidedFlowSession({
    flowId: "mcp-add",
    activeProfile: "personal"
  });

  httpSession.ui.textValue = "remote";
  await advanceGuidedFlowSession(httpSession);
  httpSession.ui.selectedIndex = 1;
  await advanceGuidedFlowSession(httpSession);
  assert.equal(httpSession.currentStep.id, "url");
});

test("guided mcp add flow emits --transport sse for legacy SSE endpoints", async () => {
  const sseSession = await createGuidedFlowSession({
    flowId: "mcp-add",
    activeProfile: "personal"
  });

  sseSession.ui.textValue = "remote-sse";
  await advanceGuidedFlowSession(sseSession);
  sseSession.ui.selectedIndex = 2;
  await advanceGuidedFlowSession(sseSession);
  assert.equal(sseSession.currentStep.id, "url");

  sseSession.ui.textValue = "https://example.com/sse";
  await advanceGuidedFlowSession(sseSession);
  assert.equal(sseSession.currentStep.id, "advancedFlags");

  await advanceGuidedFlowSession(sseSession);
  assert.equal(sseSession.currentStep.id, "review");
  assert.equal(sseSession.currentStep.commandText.includes("--transport sse"), true);
});

test("createShellOutputRecord returns normalized transcript blocks", () => {
  const output = createShellOutputRecord({
    title: "Command output",
    command: "help",
    text: "line 1\nline 2"
  });

  assert.equal(output.title, "Command output");
  assert.equal(output.command, "help");
  assert.equal(output.text, "line 1\nline 2");
  assert.equal(output.kind, "stdout");
});

test("buildShellTranscriptLineMap renders command blocks and shell messages", () => {
  const lineMap = buildShellTranscriptLineMap([
    createShellOutputRecord({
      command: "sync --dry-run",
      text: "preview line 1\npreview line 2"
    }),
    createShellOutputRecord({
      kind: "status",
      tone: "muted",
      text: "[shell] Shell profile context: personal"
    })
  ]);

  assert.deepEqual(
    lineMap.lines.map((line) => line.text),
    [
      "$ sync --dry-run",
      "preview line 1",
      "preview line 2",
      "",
      "[shell] Shell profile context: personal"
    ]
  );
});

test("findShellTranscriptMatches returns line and column matches", () => {
  const lineMap = buildShellTranscriptLineMap([
    createShellOutputRecord({
      command: "profile inspect",
      text: "Profile context: personal\nworkspace diff preview\nProfile import warnings"
    })
  ]);

  const matches = findShellTranscriptMatches(lineMap, "profile");

  assert.deepEqual(matches, [
    { line: 0, start: 2, end: 9 },
    { line: 1, start: 0, end: 7 },
    { line: 3, start: 0, end: 7 }
  ]);
});

test("extractShellTranscriptSelectionText returns multi-line selections", () => {
  const lineMap = buildShellTranscriptLineMap([
    createShellOutputRecord({
      command: "workspace diff",
      text: "alpha beta gamma\nsecond line"
    })
  ]);

  const selection = extractShellTranscriptSelectionText(
    lineMap,
    { line: 1, column: 6 },
    { line: 2, column: 6 }
  );

  assert.equal(selection, "beta gamma\nsecond");
});

test("redactPathDetails hides concrete filesystem paths", () => {
  const message = 'Failed to read C:\\Users\\example-user\\.codex\\config.toml and /home/example-user/.gemini/settings.json';
  const redacted = redactPathDetails(message);

  assert.equal(redacted.includes("C:\\Users"), false);
  assert.equal(redacted.includes("/home/example-user"), false);
  assert.equal(redacted.includes("<path>"), true);
});

test("renderDetectText formats use-case-shaped agent results", () => {
  const text = renderDetectText({
    os: "windows",
    tools: [
      {
        tool: "codex",
        managedSurface: "skills+commands+mcp",
        hasNonMcpConfig: true,
        hasSkills: true,
        hasMcp: true,
        installed: true,
        parseErrors: [{ kind: "json-parse", message: "invalid <file>" }]
      }
    ]
  });

  assert.equal(text.includes("Detected Agents"), true);
  assert.equal(text.includes("Parse Issues"), true);
  assert.equal(text.includes("codex"), true);
});

test("presentDoctorReport renders issues and remediation without throwing", () => {
  const chunks = [];
  const fakeStream = {
    write(value) {
      chunks.push(String(value));
    }
  };
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;

  try {
    const report = createDoctorReport();
    report.errors.push("Missing canonical bundle artifact: <path>");
    presentDoctorReport(report, { stream: fakeStream });
  } finally {
    process.exitCode = previousExitCode;
  }

  const rendered = chunks.join("");
  assert.equal(rendered.includes("Doctor Issues"), true);
  assert.equal(rendered.includes("Remediation"), true);
});

test("legacy compatibility source trees are removed", async () => {
  const libRoot = path.resolve("src/lib");
  const legacyRoot = path.resolve("src/infra/legacy");

  try {
    async function collectFiles(root) {
      const entries = await fs.readdir(root, { withFileTypes: true });
      const files = [];
      for (const entry of entries) {
        const fullPath = path.join(root, entry.name);
        if (entry.isDirectory()) {
          files.push(...await collectFiles(fullPath));
          continue;
        }
        files.push(fullPath);
      }
      return files;
    }

    const libFiles = await collectFiles(libRoot);
    assert.deepEqual(libFiles, []);
  } catch (error) {
    assert.equal(error.code, "ENOENT");
  }
  await assert.rejects(() => fs.access(legacyRoot));
});

test("instructions surface: agent integrations expose global instruction targets and claude hooks target settings.json", async () => {
  const integrations = await loadAgentIntegrations();
  const byId = new Map(integrations.map((entry) => [entry.id, entry]));
  assert.equal(byId.get("codex")?.instructionsKind, "markdown-file");
  assert.equal(byId.get("claude")?.instructionsKind, "markdown-file");
  assert.equal(byId.get("gemini")?.instructionsKind, "markdown-file");
  assert.equal(byId.get("copilot")?.instructionsKind, "markdown-file");
  assert.equal(byId.get("cursor")?.instructionsKind, "unsupported");

  const linuxTargets = buildTargetsDocument(integrations, "linux");
  assert.equal(linuxTargets.codex.instructionsFile, "$HOME/.codex/AGENTS.md");
  assert.equal(linuxTargets.claude.instructionsFile, "$HOME/.claude/CLAUDE.md");
  assert.equal(linuxTargets.gemini.instructionsFile, "$HOME/.gemini/GEMINI.md");
  assert.equal(linuxTargets.copilot.instructionsFile, "$HOME/.copilot/copilot-instructions.md");
  assert.equal("instructionsFile" in linuxTargets.cursor, false);
  assert.equal(linuxTargets.claude.hooksConfig, "$HOME/.claude/settings.json");
  assert.equal(linuxTargets.claude.mcpConfig, "$HOME/.claude.json");
  const windowsTargets = buildTargetsDocument(integrations, "windows");
  assert.match(windowsTargets.claude.hooksConfig, /\.claude\\+settings\.json$/);

  const registry = await loadAgentRegistry();
  assert.equal(registry.find((entry) => entry.id === "claude")?.instructionsKind, "markdown-file");
});

test("instructions surface: entity filter accepts instructions and maps the binding kind", async () => {
  const { parseEntityFilterOption, bindingSurfaceForKind, bindingMatchesSelectedEntities } = await import(
    "../../src/infra/internal/entity-surfaces.js"
  );
  assert.deepEqual(parseEntityFilterOption("instructions,hooks"), ["hooks", "instructions"]);
  assert.equal(bindingSurfaceForKind("instructions-file"), "instructions");
  assert.equal(bindingMatchesSelectedEntities({ kind: "instructions-file" }, new Set(["instructions"])), true);
  assert.equal(bindingMatchesSelectedEntities({ kind: "instructions-file" }, new Set(["hooks"])), false);
});

test("instructions surface: resolveEffectiveInstructions treats absent or blank files as no-op and lets child packs win", async () => {
  const { resolveEffectiveInstructions } = await import("../../src/infra/internal/instructions.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-instructions-resolve-"));
  try {
    const base = path.join(root, "base");
    const child = path.join(root, "child");
    await fs.mkdir(path.join(base, "instructions"), { recursive: true });
    await fs.mkdir(path.join(child, "instructions"), { recursive: true });

    assert.equal(await resolveEffectiveInstructions([base, child]), null);

    await fs.writeFile(path.join(child, "instructions", "AGENTS.md"), "  \n\n", "utf8");
    assert.equal(await resolveEffectiveInstructions([base, child]), null);

    await fs.writeFile(path.join(base, "instructions", "AGENTS.md"), "# base\n", "utf8");
    const fromBase = await resolveEffectiveInstructions([base, child]);
    assert.equal(fromBase.packRoot, base);

    await fs.writeFile(path.join(child, "instructions", "AGENTS.md"), "# child\n", "utf8");
    const fromChild = await resolveEffectiveInstructions([base, child]);
    assert.equal(fromChild.packRoot, child);
    assert.equal(typeof fromChild.hash, "string");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("instructions surface: apply copies, backs up unmanaged files, detects drift, and unlink restores backups", async () => {
  const { planInstructionsFile, planInstructionsRemoval, inspectInstructionsBinding } = await import(
    "../../src/infra/internal/instructions.js"
  );
  const { performChanges } = await import("../../src/infra/internal/undo-log.js");
  const carryOut = async (plan) => {
    await performChanges(plan.changes);
    return plan;
  };
  const applyManagedInstructionsFile = async (options) => carryOut(await planInstructionsFile(options));
  const removeManagedInstructionsFile = async (binding) => carryOut(await planInstructionsRemoval(binding));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-instructions-apply-"));
  const bindingFrom = (targetPath, result) => ({
    tool: "claude",
    kind: "instructions-file",
    targetPath,
    method: result.method,
    hash: result.hash,
    ...(result.backupPath ? { backupPath: result.backupPath } : {}),
    ...(result.adopted ? { adopted: true } : {})
  });
  try {
    // 1. Fresh target: created, unlink removes it.
    const freshTarget = path.join(root, "fresh", "AGENTS.md");
    const created = await applyManagedInstructionsFile({ sourceContent: "# v1\n", targetPath: freshTarget });
    assert.equal(created.action, "create");
    assert.equal(await fs.readFile(freshTarget, "utf8"), "# v1\n");
    assert.equal((await fs.lstat(freshTarget)).isSymbolicLink(), false);
    const freshBinding = bindingFrom(freshTarget, created);
    assert.equal(await inspectInstructionsBinding(freshBinding), "in-sync");

    // 2. Managed + unchanged on disk: updated in place, no backup.
    const updated = await applyManagedInstructionsFile({
      sourceContent: "# v2\n",
      targetPath: freshTarget,
      previousBinding: freshBinding
    });
    assert.equal(updated.action, "update");
    assert.equal(updated.createdBackupPath, null);
    const updatedBinding = bindingFrom(freshTarget, updated);
    const removedFresh = await removeManagedInstructionsFile(updatedBinding);
    assert.equal(removedFresh.removed, true);
    assert.equal(await fsExtra.pathExists(freshTarget), false);

    // 3. Unmanaged differing file: backed up, replaced, restored on unlink.
    const userTarget = path.join(root, "user", "CLAUDE.md");
    await fs.mkdir(path.dirname(userTarget), { recursive: true });
    await fs.writeFile(userTarget, "my own notes\n", "utf8");
    const dryRun = await planInstructionsFile({ sourceContent: "# managed\n", targetPath: userTarget });
    assert.equal(dryRun.action, "backup-replace");
    assert.equal(await fs.readFile(userTarget, "utf8"), "my own notes\n");
    const replaced = await applyManagedInstructionsFile({ sourceContent: "# managed\n", targetPath: userTarget });
    assert.equal(replaced.action, "backup-replace");
    assert.match(path.basename(replaced.backupPath), /^CLAUDE\.md\.skills-sync-backup-\d{8}T\d{6}Z/);
    assert.equal(await fs.readFile(replaced.backupPath, "utf8"), "my own notes\n");
    assert.equal(await fs.readFile(userTarget, "utf8"), "# managed\n");
    const userBinding = bindingFrom(userTarget, replaced);

    // 4. Drift: hand edits block unlink (binding is kept), and the next apply backs them up.
    await fs.writeFile(userTarget, "# managed\nhand edit\n", "utf8");
    assert.equal(await inspectInstructionsBinding(userBinding), "drifted");
    await assert.rejects(() => removeManagedInstructionsFile(userBinding), /edited after sync/);
    const reapplied = await applyManagedInstructionsFile({
      sourceContent: "# managed\n",
      targetPath: userTarget,
      previousBinding: userBinding
    });
    assert.equal(reapplied.action, "backup-replace");
    assert.equal(reapplied.drifted, true);
    assert.equal(reapplied.backupPath, replaced.backupPath, "original pre-sync backup is retained for unlink");
    assert.notEqual(reapplied.createdBackupPath, replaced.backupPath);
    assert.equal(await fs.readFile(reapplied.createdBackupPath, "utf8"), "# managed\nhand edit\n");

    const restored = await removeManagedInstructionsFile(bindingFrom(userTarget, reapplied));
    assert.equal(restored.restoredBackup, true);
    assert.equal(await fs.readFile(userTarget, "utf8"), "my own notes\n");
    assert.equal(await fsExtra.pathExists(replaced.backupPath), false);

    // 5. Identical unmanaged file is adopted and left in place on unlink.
    const sameTarget = path.join(root, "same", "GEMINI.md");
    await fs.mkdir(path.dirname(sameTarget), { recursive: true });
    await fs.writeFile(sameTarget, "# same\n", "utf8");
    const adopted = await applyManagedInstructionsFile({ sourceContent: "# same\n", targetPath: sameTarget });
    assert.equal(adopted.action, "no-change");
    assert.equal(adopted.adopted, true);
    await removeManagedInstructionsFile(bindingFrom(sameTarget, adopted));
    assert.equal(await fs.readFile(sameTarget, "utf8"), "# same\n");

    // 6. A directory at the target path is refused.
    const dirTarget = path.join(root, "dir", "AGENTS.md");
    await fs.mkdir(dirTarget, { recursive: true });
    await assert.rejects(
      () => applyManagedInstructionsFile({ sourceContent: "# x\n", targetPath: dirTarget }),
      /Refusing to replace an unmanaged existing target/
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("removeManagedMcpConfig drops identical shadows only for servers removed from the profile", async () => {
  const { applyManagedMcpConfigForAgent, removeManagedMcpConfig } = await import("../../src/infra/internal/mcp-config.js");
  const integrations = await loadAgentIntegrations();
  const cursor = integrations.find((entry) => entry.id === "cursor");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-mcp-shadow-"));
  try {
    const canonicalMcp = {
      mcpServers: {
        "sample-user": { url: "https://example.com/mcp" },
        tweaked: { transport: "stdio", command: "npx", args: ["tweaked"] }
      }
    };
    const targetPath = path.join(root, "mcp.json");
    const projected = buildToolJsonMcpServers(canonicalMcp, "cursor");
    const seed = { mcpServers: { "sample-user": projected["sample-user"], tweaked: { command: "custom" } } };
    const applyAndBind = async () => {
      await fs.writeFile(targetPath, `${JSON.stringify(seed, null, 2)}
`, "utf8");
      const applied = await applyManagedMcpConfigForAgent({ agent: cursor, targetPath, canonicalMcp });
      return {
        tool: "cursor",
        kind: "config",
        targetPath,
        method: applied.method,
        configKind: cursor.mcpKind,
        managedNames: applied.managedNames,
        shadowedServers: applied.shadowedServers
      };
    };

    // Plain unlink: every pre-existing entry comes back, including the identical one.
    const binding = await applyAndBind();
    assert.deepEqual(Object.keys(binding.shadowedServers).sort(), ["sample-user", "tweaked"]);
    await removeManagedMcpConfig(binding);
    assert.deepEqual(JSON.parse(await fs.readFile(targetPath, "utf8")), seed);

    // Re-sync after `profile remove-mcp sample-user`: the identical shadow is not resurrected.
    const rebinding = await applyAndBind();
    const nextCanonicalMcp = { mcpServers: { tweaked: canonicalMcp.mcpServers.tweaked } };
    await removeManagedMcpConfig(rebinding, { nextCanonicalMcp });
    let after = JSON.parse(await fs.readFile(targetPath, "utf8"));
    assert.equal("sample-user" in after.mcpServers, false, "identical shadow of a removed server must not be restored");
    assert.deepEqual(after.mcpServers.tweaked, { command: "custom" }, "customized shadow is still restored");

    // Re-sync that keeps the server: the identical shadow is restored so a later unlink can return it.
    const keepBinding = await applyAndBind();
    await removeManagedMcpConfig(keepBinding, { nextCanonicalMcp: canonicalMcp });
    after = JSON.parse(await fs.readFile(targetPath, "utf8"));
    assert.deepEqual(after.mcpServers["sample-user"], projected["sample-user"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("applyManagedMcpConfigForAgent sweeps orphaned skills-sync__ entries but keeps unprefixed user servers", async () => {
  const { applyManagedMcpConfigForAgent } = await import("../../src/infra/internal/mcp-config.js");
  const integrations = await loadAgentIntegrations();
  const cursor = integrations.find((entry) => entry.id === "cursor");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-mcp-orphans-"));
  try {
    const targetPath = path.join(root, "mcp.json");
    await fs.writeFile(
      targetPath,
      `${JSON.stringify({
        mcpServers: {
          "skills-sync__old_http": { url: "https://example.com/old" },
          "skills-sync__old_sse": { url: "https://example.com/sse" },
          mine: { command: "echo", args: ["mine"] }
        }
      }, null, 2)}\n`,
      "utf8"
    );
    const canonicalMcp = { mcpServers: { current: { transport: "stdio", command: "node", args: ["x"] } } };
    await applyManagedMcpConfigForAgent({ agent: cursor, targetPath, canonicalMcp });
    const after = JSON.parse(await fs.readFile(targetPath, "utf8"));
    assert.deepEqual(Object.keys(after.mcpServers).sort(), ["current", "mine"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function buildMemoryParityFixture(root) {
  const claudeHome = path.join(root, "claude");
  const codexHome = path.join(root, "codex");
  const repoPath = path.join(root, "work", "demo-repo");
  const gonePath = path.join(root, "work", "deleted-scratch");
  const { encodeClaudeProjectKey } = await import("../../src/infra/internal/memory-parity.js");

  await fs.mkdir(path.join(repoPath, ".git"), { recursive: true });
  await fs.writeFile(
    path.join(repoPath, "AGENTS.md"),
    "# Demo\n\n## Git Workflow\n\n- This repository is private: every change lands on `main`. Merge worktree branches into main and push origin.\n",
    "utf8"
  );

  const writeProject = async (projectPath, memories, index) => {
    const projectDir = path.join(claudeHome, "projects", encodeClaudeProjectKey(projectPath));
    await fs.mkdir(path.join(projectDir, "memory"), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, "session.jsonl"),
      `${JSON.stringify({ type: "user", cwd: projectPath })}\n`,
      "utf8"
    );
    for (const [name, body] of Object.entries(memories)) {
      await fs.writeFile(path.join(projectDir, "memory", name), body, "utf8");
    }
    await fs.writeFile(path.join(projectDir, "memory", "MEMORY.md"), index, "utf8");
  };
  const memory = (name, type, description, body = "Body.") =>
    `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;

  await writeProject(
    repoPath,
    {
      "commit-to-main.md": memory("commit-to-main", "feedback", "All changes land on main; merge worktree branches and push origin"),
      "release-checklist.md": memory(
        "release-checklist",
        "feedback",
        "Before tagging a release run the changelog generator and attach the signed checksum file",
        `See \`${path.join(root, "missing", "file.txt")}\` for details.`
      ),
      "about-user.md": memory("about-user", "user", "Prefers concise answers"),
      "unindexed.md": memory("unindexed", "reference", "Dashboard lives elsewhere")
    },
    "- [Commit](commit-to-main.md) — main\n- [Release](release-checklist.md) — release\n- [User](about-user.md) — user\n- [Ghost](ghost.md) — gone\n"
  );
  await writeProject(gonePath, { "orphan.md": memory("orphan", "project", "Scratch fact") }, "- [Orphan](orphan.md) — x\n");

  await fs.mkdir(path.join(codexHome, "memories"), { recursive: true });
  await fs.mkdir(path.join(codexHome, "memories_v2"), { recursive: true });
  await fs.writeFile(path.join(codexHome, "memories", "memory_summary.md"), "v1\n", "utf8");
  await fs.writeFile(path.join(codexHome, "memories", "user-preferences.md"), "## Prefs\n\n- Prefer plain text file paths in responses.\n", "utf8");
  await fs.writeFile(path.join(codexHome, "config.toml"), "[features]\nmemories = true\n\n[memories]\ngenerate_memories = true\n", "utf8");

  const instructionsPath = path.join(root, "pack-AGENTS.md");
  await fs.writeFile(instructionsPath, "# Router\n\n@~/.codex/memories_v2/memory_summary.md\n", "utf8");
  return { claudeHome, codexHome, instructionsPath };
}

test("memory parity scan reports Claude-only rules, stranded projects, stale paths and a wrong Codex import", async () => {
  const { runMemoryParityScan, memoryParityHasErrors } = await import("../../src/infra/internal/memory-parity.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-memory-parity-"));
  try {
    const fixture = await buildMemoryParityFixture(root);
    const result = await runMemoryParityScan({
      claudeHome: fixture.claudeHome,
      codexHome: fixture.codexHome,
      globalInstructionsPath: fixture.instructionsPath,
      homeDir: root
    });
    const byId = (id) => result.findings.filter((finding) => finding.id === id);

    assert.equal(result.summary.ruleMemories, 2);
    assert.equal(result.summary.present, 1);
    assert.deepEqual(byId("M1").map((finding) => [finding.subject, finding.severity]), [["release-checklist", "warn"]]);
    assert.equal(byId("M2").length, 1);
    assert.match(byId("M2")[0].message, /no longer a repository/);
    assert.deepEqual(byId("M3").map((finding) => finding.subject), ["release-checklist"]);
    const m6 = byId("M6").map((finding) => finding.message).join("\n");
    assert.match(m6, /ghost\.md/);
    assert.match(m6, /unindexed\.md/);
    assert.equal(result.codexStore.active, "memories");
    assert.equal(byId("M4")[0].severity, "error");
    assert.equal(byId("M5").length, 1);
    assert.equal(memoryParityHasErrors(result), true);
    assert.equal(JSON.stringify(result).includes("Body."), false, "findings must not carry memory bodies");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a memory's own paths are found, and commands and routes are not taken for one", async () => {
  const { extractReferencedPaths } = await import("../../src/infra/internal/memory-parity.js");
  const body = "Run `/close`, call `/api/users`, see `/home/me/notes.md`, `~/x.md` and `D:/y.md`, not `/home/<you>/z`.";
  assert.deepEqual(extractReferencedPaths(body, { platform: "linux" }).sort(), ["/home/me/notes.md", "D:/y.md", "~/x.md"]);
  assert.deepEqual(extractReferencedPaths(body, { platform: "win32" }).sort(), ["D:/y.md", "~/x.md"]);
});

test("memory parity scan passes once rules are promoted and the import matches the active store", async () => {
  const { runMemoryParityScan, memoryParityHasErrors } = await import("../../src/infra/internal/memory-parity.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-memory-parity-ok-"));
  try {
    const fixture = await buildMemoryParityFixture(root);
    await fs.writeFile(
      fixture.instructionsPath,
      "# Router\n\n@~/.codex/memories/memory_summary.md\n\n- Before tagging a release, run the changelog generator and attach the signed checksum file.\n- Prefer plain text file paths in responses.\n",
      "utf8"
    );
    const result = await runMemoryParityScan({
      claudeHome: fixture.claudeHome,
      codexHome: fixture.codexHome,
      globalInstructionsPath: fixture.instructionsPath,
      homeDir: root
    });
    assert.equal(result.summary.present, 2);
    assert.equal(result.findings.filter((finding) => ["M1", "M4", "M5"].includes(finding.id)).length, 0);
    assert.equal(memoryParityHasErrors(result), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("memory parity reads the shared autoMemoryDirectory folder and verifies its mirror notes", async () => {
  const { runMemoryParityScan, claudeMirrorNoteName } = await import("../../src/infra/internal/memory-parity.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-memory-shared-"));
  try {
    const claudeHome = path.join(root, "claude");
    const codexHome = path.join(root, "codex");
    const sharedDir = path.join(claudeHome, "memory");
    const notesDir = path.join(codexHome, "memories", "extensions", "ad_hoc", "notes");
    await fs.mkdir(sharedDir, { recursive: true });
    await fs.mkdir(path.join(claudeHome, "projects"), { recursive: true });
    await fs.mkdir(notesDir, { recursive: true });
    await fs.writeFile(path.join(claudeHome, "settings.json"), JSON.stringify({ autoMemoryDirectory: sharedDir }), "utf8");
    await fs.writeFile(
      path.join(sharedDir, "MEMORY.md"),
      "- [Everywhere](everywhere.md) - applies in all projects\n- [Codex](codex-mirror--preferences.md) - from Codex\n",
      "utf8"
    );
    await fs.writeFile(path.join(sharedDir, "codex-mirror--preferences.md"), "Mirrored from Codex.\n", "utf8");
    const body = "---\nname: everywhere\nmetadata:\n  type: feedback\n---\n\nApplies in all projects.\n";
    await fs.writeFile(path.join(sharedDir, "everywhere.md"), body, "utf8");
    const noteName = claudeMirrorNoteName("shared/everywhere.md", "shared--everywhere");
    await fs.writeFile(path.join(notesDir, noteName), `# Mirrored Claude memory\n\nSource: x\n\n${body}`, "utf8");

    const result = await runMemoryParityScan({ claudeHome, codexHome, homeDir: root });
    assert.equal(result.summary.sharedMemoryDir, path.resolve(sharedDir));
    assert.equal(result.summary.claudeProjects, 0);
    assert.equal(result.summary.claudeMemories, 2);
    assert.deepEqual(
      [result.summary.mirror.fresh, result.summary.mirror.missing, result.summary.mirror.orphaned],
      [1, 0, 0]
    );
    assert.equal(result.findings.filter((finding) => ["M2", "M6", "M7"].includes(finding.id)).length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("memory parity detects the Codex store from config and flags an oversized Claude index", async () => {
  const { detectCodexMemoryStore, runMemoryParityScan, encodeClaudeProjectKey } = await import("../../src/infra/internal/memory-parity.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-memory-store-"));
  try {
    const codexHome = path.join(root, "codex");
    await fs.mkdir(path.join(codexHome, "memories_v2"), { recursive: true });
    assert.equal((await detectCodexMemoryStore(codexHome)).active, "memories_v2");
    await fs.mkdir(path.join(codexHome, "memories"), { recursive: true });
    assert.equal((await detectCodexMemoryStore(codexHome)).active, "memories");
    await fs.writeFile(path.join(codexHome, "config.toml"), '[memories]\nversion = "v2"\ndual_write = true\n', "utf8");
    const explicit = await detectCodexMemoryStore(codexHome);
    assert.equal(explicit.active, "memories_v2");
    assert.equal(explicit.dualWrite, true);

    assert.equal(encodeClaudeProjectKey("D:\\github\\skills-sync"), "D--github-skills-sync");

    const repoPath = path.join(root, "repo");
    await fs.mkdir(path.join(repoPath, ".git"), { recursive: true });
    const projectDir = path.join(root, "claude", "projects", encodeClaudeProjectKey(repoPath));
    await fs.mkdir(path.join(projectDir, "memory"), { recursive: true });
    await fs.writeFile(path.join(projectDir, "s.jsonl"), `${JSON.stringify({ cwd: repoPath })}\n`, "utf8");
    await fs.writeFile(path.join(projectDir, "memory", "MEMORY.md"), Array.from({ length: 205 }, (_, i) => `- line ${i}`).join("\n"), "utf8");
    const result = await runMemoryParityScan({ claudeHome: path.join(root, "claude"), codexHome, homeDir: root });
    assert.ok(result.findings.some((finding) => finding.id === "M6" && /205 lines/.test(finding.message)));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("claudeMirrorNoteName matches the agent-memory mirror's naming contract", async () => {
  const { claudeMirrorNoteName } = await import("../../src/infra/internal/memory-parity.js");
  assert.equal(
    claudeMirrorNoteName("D--github-skills/skills-repo-commit-to-main.md", "D--github-skills--skills-repo-commit-to-main"),
    "claude-mirror--D--github-skills--skills-repo-commit-to-main--a0e94abb46.md"
  );
  assert.equal(claudeMirrorNoteName("global", "global"), "claude-mirror--global--8001c27439.md");
});

test("memory parity checks mirror health and treats imported shared memory as a rule owner", async () => {
  const { runMemoryParityScan, claudeMirrorNoteName, encodeClaudeProjectKey } = await import("../../src/infra/internal/memory-parity.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-memory-mirror-"));
  try {
    const claudeHome = path.join(root, "claude");
    const codexHome = path.join(root, "codex");
    const repoPath = path.join(root, "work", "demo");
    await fs.mkdir(path.join(repoPath, ".git"), { recursive: true });
    await fs.writeFile(path.join(repoPath, "AGENTS.md"), "# Demo\n\n- Unrelated build note.\n", "utf8");

    const key = encodeClaudeProjectKey(repoPath);
    const memoryDir = path.join(claudeHome, "projects", key, "memory");
    await fs.mkdir(memoryDir, { recursive: true });
    await fs.writeFile(path.join(claudeHome, "projects", key, "s.jsonl"), `${JSON.stringify({ cwd: repoPath })}\n`, "utf8");
    const memory = (name, description) => `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: feedback\n---\n\nBody of ${name}.\n`;
    const sources = {
      "fresh.md": memory("fresh", "Tag releases only after the signed checksum file is attached"),
      "stale.md": memory("stale", "Rotate the deploy keys every quarter and record the rotation"),
      "unmirrored.md": memory("unmirrored", "Shared rule about weekly dependency audits and lockfile review")
    };
    for (const [name, body] of Object.entries(sources)) {
      await fs.writeFile(path.join(memoryDir, name), body, "utf8");
    }
    await fs.writeFile(
      path.join(memoryDir, "MEMORY.md"),
      Object.keys(sources).map((name) => `- [${name}](${name}) — x`).join("\n"),
      "utf8"
    );

    const globalMemory = path.join(root, "global.md");
    await fs.writeFile(globalMemory, "# Shared\n\n- Run weekly dependency audits and review the lockfile.\n", "utf8");
    const instructionsPath = path.join(root, "pack-AGENTS.md");
    await fs.writeFile(instructionsPath, `# Router\n\n@${globalMemory.split(path.sep).join("/")}\n\n@~/.codex/memories/memory_summary.md\n`, "utf8");

    const label = (stem) => `${key.slice(-30)}--${stem}`;
    const noteText = (sourcePath, body) => `# Mirrored Claude memory\n\nSource: ${sourcePath}\nProject: x\n\n${body.trim()}\n`;
    for (const store of ["memories", "memories_v2"]) {
      const notes = path.join(codexHome, store, "extensions", "ad_hoc", "notes");
      await fs.mkdir(notes, { recursive: true });
      await fs.writeFile(path.join(notes, claudeMirrorNoteName(`${key}/fresh.md`, label("fresh"))), noteText("fresh", sources["fresh.md"]), "utf8");
      await fs.writeFile(path.join(notes, claudeMirrorNoteName(`${key}/stale.md`, label("stale"))), noteText("stale", "old body"), "utf8");
      await fs.writeFile(path.join(notes, claudeMirrorNoteName("global", "global")), noteText(globalMemory.split(path.sep).join("/"), await fs.readFile(globalMemory, "utf8")), "utf8");
      await fs.writeFile(path.join(notes, "claude-mirror--gone--0000000000.md"), noteText("gone", "deleted memory"), "utf8");
      await fs.writeFile(path.join(notes, "claude-mirror--retracted--1111111111.md"), "# Mirrored Claude memory\n\nRETRACTED: deleted.\n", "utf8");
    }

    const result = await runMemoryParityScan({ claudeHome, codexHome, globalInstructionsPath: instructionsPath, homeDir: root });
    const m7 = result.findings.filter((finding) => finding.id === "M7");
    const describe = (finding) => `${finding.subject}:${/not mirrored/.test(finding.message) ? "missing" : /out of date/.test(finding.message) ? "stale" : /no source/.test(finding.message) ? "orphan" : "other"}`;
    assert.deepEqual(
      [...new Set(m7.map(describe))].sort(),
      ["claude-mirror--gone--0000000000.md:orphan", "stale:stale", "unmirrored:missing"]
    );
    assert.equal(m7.every((finding) => finding.severity === "warn"), true);
    assert.equal(result.summary.mirror.active, true);

    const m1 = result.findings.filter((finding) => finding.id === "M1");
    assert.equal(m1.some((finding) => finding.subject === "unmirrored"), false, "a rule held in imported shared memory counts as present");
    const fresh = m1.find((finding) => finding.subject === "fresh");
    assert.equal(fresh.severity, "info");
    assert.match(fresh.message, /mirrored note/);
    assert.equal(JSON.stringify(result).includes("Body of"), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("buildHookProjection projects Claude-shaped command hooks for Codex", () => {
  const hooks = normalizeHooksDocument({
    hooks: [
      {
        id: "guard",
        name: "guard",
        event: "beforeTool",
        conditions: ["Bash|PowerShell"],
        timeoutMs: 10000,
        action: { type: "shell", payload: { command: "python guard.py", cwd: "/tmp", env: { A: "1" } } }
      },
      { id: "on-start", name: "on-start", event: "SessionStart", async: true, action: { type: "shell", payload: "echo hi" } },
      { id: "bell", name: "bell", event: "notification", action: { type: "shell", payload: "echo ding" } },
      { id: "ask", name: "ask", event: "beforeTool", action: { type: "prompt", payload: "Is this safe?" } }
    ]
  });
  const projection = buildHookProjection(hooks, { id: "codex", hookKind: "json-hooks" });
  assert.deepEqual(projection.projectedDocument, {
    hooks: {
      PreToolUse: [
        { matcher: "Bash|PowerShell", hooks: [{ type: "command", command: "python guard.py", timeout: 10 }] }
      ],
      SessionStart: [{ hooks: [{ type: "command", command: "echo hi", async: true }] }]
    }
  });
  assert.deepEqual(
    projection.skipped.map((entry) => [entry.id, entry.reason]).sort(),
    [
      ["ask", "action type 'prompt' is not supported by Codex hooks"],
      ["bell", "event 'notification' is not supported by Codex hooks"]
    ]
  );
  assert.equal(
    projection.diagnostics.some((entry) => entry.code === "lossy-hook-translation" && /drops cwd\/env/.test(entry.message)),
    true,
    "Codex projection should report dropped cwd/env."
  );
});

test("hook targets limit projection to the listed agents without warnings", () => {
  const hooks = normalizeHooksDocument({
    hooks: [
      { id: "claude-only", name: "claude-only", event: "SessionStart", targets: ["Claude", "claude"], action: { type: "shell", payload: "a" } },
      { id: "everyone", name: "everyone", event: "SessionStart", action: { type: "shell", payload: "b" } }
    ]
  });
  assert.deepEqual(hooks.hooks.find((hook) => hook.id === "claude-only").targets, ["claude"]);
  assert.equal(Object.prototype.hasOwnProperty.call(hooks.hooks.find((hook) => hook.id === "everyone"), "targets"), false);

  const codex = buildHookProjection(hooks, { id: "codex", hookKind: "json-hooks" });
  assert.deepEqual(codex.projectedDocument.hooks.SessionStart[0].hooks.map((hook) => hook.command), ["b"]);
  assert.deepEqual(codex.skipped, []);
  assert.equal(codex.diagnostics.some((entry) => entry.hookId === "claude-only"), false);

  const claude = buildHookProjection(hooks, { id: "claude", hookKind: "json-hooks" });
  assert.deepEqual(claude.projectedDocument.hooks.SessionStart[0].hooks.map((hook) => hook.command).sort(), ["a", "b"]);

  const cursor = buildHookProjection(hooks, { id: "cursor", hookKind: "unsupported" });
  assert.deepEqual(cursor.skipped.map((entry) => entry.id), ["everyone"], "untargeted hooks still report unsupported agents");
});

test("only approximate hook event mappings are reported as lossy", () => {
  const hooks = normalizeHooksDocument({
    hooks: [
      { id: "exact", name: "exact", event: "afterTool", action: { type: "shell", payload: "a" } },
      { id: "approx", name: "approx", event: "beforeAgent", action: { type: "shell", payload: "b" } }
    ]
  });
  for (const agentId of ["claude", "codex"]) {
    const projection = buildHookProjection(hooks, { id: agentId, hookKind: "json-hooks" });
    const lossyIds = projection.diagnostics
      .filter((entry) => entry.code === "lossy-hook-translation")
      .map((entry) => entry.hookId);
    assert.deepEqual(lossyIds, ["approx"], `${agentId}: only beforeAgent -> UserPromptSubmit is an approximation.`);
    assert.equal(Boolean(projection.projectedDocument.hooks.UserPromptSubmit), true);
  }
});

test("detectAgentInstall ignores what skills-sync leaves behind and finds agent-written files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-detect-unit-"));
  try {
    const osName = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
    const missing = await detectAgentInstall({ homeDirRaw: path.join(root, ".absent"), osName });
    assert.equal(missing.installed, false);
    assert.match(missing.reason, /does not exist/);

    const shells = path.join(root, ".shells");
    await fs.mkdir(path.join(shells, "skills", "vendor_imports"), { recursive: true });
    await fs.writeFile(path.join(shells, "config.toml"), "", "utf8");
    await fs.writeFile(path.join(shells, "mcp.json"), "{\n  \"mcpServers\": {}\n}\n", "utf8");
    await fs.writeFile(path.join(shells, "hooks.json"), "{ \"hooks\": {}, \"list\": [] }", "utf8");
    await fs.writeFile(path.join(shells, "AGENTS.md.skills-sync-backup-20260101T000000Z"), "old notes", "utf8");
    const onlyShells = await detectAgentInstall({ homeDirRaw: shells, osName });
    assert.equal(onlyShells.installed, false, "empty shells, backups and empty folders are not evidence");
    assert.match(onlyShells.reason, /no files written by the agent/);

    const nested = path.join(root, ".nested");
    await fs.mkdir(path.join(nested, "sessions", "2026"), { recursive: true });
    await fs.writeFile(path.join(nested, "sessions", "2026", "rollout.jsonl"), "{}\n", "utf8");
    await fs.writeFile(path.join(nested, "mcp.json"), "{ \"mcpServers\": {} }", "utf8");
    assert.equal((await detectAgentInstall({ homeDirRaw: nested, osName })).installed, true);

    const settings = path.join(root, ".settings");
    await fs.mkdir(settings, { recursive: true });
    await fs.writeFile(path.join(settings, "settings.json"), "{ \"theme\": \"dark\" }", "utf8");
    assert.equal((await detectAgentInstall({ homeDirRaw: settings, osName })).installed, true, "a non-empty config is evidence");

    assert.equal((await detectAgentInstall({ homeDirRaw: path.join(root, ".absent"), osName, managed: true })).installed, true);
    assert.equal((await detectAgentInstall({ homeDirRaw: null, osName })).installed, true, "no detection path keeps syncing");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("managed hook merges keep hand-written hooks exactly as written through sync and unlink", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-hook-merge-"));
  try {
    const targetPath = path.join(root, "settings.json");
    const guard = {
      matcher: "Bash|PowerShell",
      hooks: [{ type: "command", command: "python guard.py", timeout: 10, onFailure: "block", statusMessage: "Checking" }]
    };
    const mcpToolGroup = { hooks: [{ type: "mcp_tool", server: "audit", tool: "log_prompt" }] };
    const shadowed = { hooks: [{ type: "command", command: "echo mine", onFailure: "block" }] };
    const original = {
      permissions: { allow: ["Bash(echo:*)"] },
      hooks: { PreToolUse: [guard], UserPromptSubmit: [mcpToolGroup], SessionStart: [shadowed] }
    };
    await fs.writeFile(targetPath, `${JSON.stringify(original, null, 2)}\n`, "utf8");

    const projectedHooks = {
      hooks: {
        PostToolUse: [{ matcher: "Write|Edit", hooks: [{ type: "command", command: "python mirror.py", timeout: 15 }] }],
        SessionStart: [{ hooks: [{ type: "command", command: "echo managed" }] }]
      }
    };
    const applied = await applyManagedHookConfigForAgent({ targetPath, projectedHooks });
    const afterSync = JSON.parse(await fs.readFile(targetPath, "utf8"));
    assert.deepEqual(afterSync.permissions, original.permissions, "non-hook settings survive");
    assert.deepEqual(afterSync.hooks.PreToolUse, [guard], "onFailure and statusMessage survive a sync");
    assert.deepEqual(afterSync.hooks.UserPromptSubmit, [mcpToolGroup], "groups with unmodelled handler types are kept");
    assert.deepEqual(afterSync.hooks.SessionStart, projectedHooks.hooks.SessionStart, "managed group replaces the shadowed one");
    assert.deepEqual(applied.shadowedHooks["SessionStart::"], shadowed, "the shadowed group is recorded verbatim");

    await removeManagedHookConfig({ targetPath, managedKeys: applied.managedKeys, shadowedHooks: applied.shadowedHooks });
    const afterUnlink = JSON.parse(await fs.readFile(targetPath, "utf8"));
    assert.deepEqual(afterUnlink.hooks.PreToolUse, [guard]);
    assert.deepEqual(afterUnlink.hooks.UserPromptSubmit, [mcpToolGroup]);
    assert.deepEqual(afterUnlink.hooks.SessionStart, [shadowed], "unlink restores the shadowed group with its onFailure");
    assert.equal(afterUnlink.hooks.PostToolUse, undefined, "unlink removes the managed group");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a staged directory replaces its target even when Windows refuses to rename the live one", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-swap-"));
  const target = path.join(root, "internal");
  try {
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "old.txt"), "old", "utf8");
    await fs.writeFile(path.join(await prepareStagedDirectory(target), "new.txt"), "new", "utf8");
    const refuseLiveRename = async (from, to) => {
      if (from === target) {
        throw Object.assign(new Error("in use"), { code: "EPERM" });
      }
      await fs.rename(from, to);
    };
    const { mtimeMs } = await fs.stat(path.join(target, "old.txt"));
    await swapStagedDirectory(target, { rename: refuseLiveRename });
    assert.deepEqual(await fs.readdir(target), ["new.txt"]);
    await restorePreviousDirectory(target);
    assert.deepEqual(await fs.readdir(target), ["old.txt"], "the earlier folder should be there to go back to.");
    if (process.platform === "win32") {
      assert.equal((await fs.stat(path.join(target, "old.txt"))).mtimeMs, mtimeMs, "file times tell the user's edits apart, so a copy keeps them.");
    }
    await fs.writeFile(path.join(await prepareStagedDirectory(target), "new.txt"), "new", "utf8");
    await commitStagedDirectory(target, { rename: refuseLiveRename });
    assert.deepEqual(await fs.readdir(target), ["new.txt"]);
    assert.deepEqual(await fs.readdir(root), ["internal"]);

    // A replacement that cannot be moved in puts the live copy back.
    await prepareStagedDirectory(target);
    const refuseStagedRename = async (from, to) => {
      if (from !== target) {
        throw Object.assign(new Error("disk error"), { code: "EIO" });
      }
      await fs.rename(from, to);
    };
    await assert.rejects(commitStagedDirectory(target, { rename: refuseStagedRename }), /disk error/);
    assert.deepEqual(await fs.readdir(target), ["new.txt"]);

    // A run stopped between the two renames is recovered by the next one.
    await fs.rename(target, `${target}.previous`);
    await prepareStagedDirectory(target);
    assert.deepEqual(await fs.readdir(target), ["new.txt"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Codex MCP sync replaces only the tables of managed servers and unlink restores them", async () => {
  const { applyManagedMcpConfigForAgent, readInstalledMcpServersForAgent, removeManagedMcpConfig } = await import(
    "../../src/infra/internal/mcp-config.js"
  );
  const agent = (await loadAgentIntegrations()).find((entry) => entry.id === "codex");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-sync-codex-toml-"));
  const targetPath = path.join(root, "config.toml");
  const original = [
    "model = \"x\"",
    "",
    "[mcp_servers.\"dotted.name\"] # quoted",
    "command = \"a\"",
    "",
    "[mcp_servers.\"dotted.name\".env]",
    "TOKEN = \"t\"",
    "",
    "[mcp_servers.other]",
    "command = \"b\"",
    "",
    "[features]",
    "memories = true",
    ""
  ].join("\n");
  try {
    await fs.writeFile(targetPath, original, "utf8");
    const installed = await readInstalledMcpServersForAgent({ agent, configPath: targetPath });
    assert.deepEqual(installed.map((server) => [server.name, server.env]), [["dotted.name", { TOKEN: "t" }], ["other", {}]]);

    const applied = await applyManagedMcpConfigForAgent({
      agent,
      targetPath,
      canonicalMcp: { mcpServers: { "dotted.name": { command: "managed", args: [] } } }
    });
    const synced = await fs.readFile(targetPath, "utf8");
    assert.equal(synced.match(/dotted\.name/g).length, 1);
    assert.equal(synced.includes("[mcp_servers.other]"), true);
    assert.equal(synced.includes("[features]\nmemories = true"), true);

    await removeManagedMcpConfig({ ...applied, configKind: "toml-managed-block", targetPath });
    const restored = await fs.readFile(targetPath, "utf8");
    const tables = (text) => text.split(/\n(?=\[)/).map((table) => table.trim()).sort();
    assert.deepEqual(tables(restored), tables(original));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("onFailure reaches Claude command and http hooks and is reported where it is dropped", () => {
  const hook = (id, type, payload) => ({ id, name: id, event: "beforeTool", action: { type, payload }, onFailure: "block" });
  const hooks = normalizeHooksDocument({
    hooks: [hook("cmd", "shell", "guard"), hook("web", "http", "https://example.com"), hook("ask", "prompt", "ok?")]
  });
  const claude = buildHookProjection(hooks, { id: "claude", hookKind: "json-hooks" });
  const actions = claude.items.flatMap((item) => item.hooks);
  assert.deepEqual(
    Object.fromEntries(actions.map((action) => [action.type, action.onFailure ?? null])),
    { command: "block", http: "block", prompt: null }
  );
  assert.deepEqual(claude.diagnostics.map((entry) => entry.hookId), ["ask"]);
  const codex = buildHookProjection({ hooks: hooks.hooks.filter((entry) => entry.id === "cmd") }, { id: "codex", hookKind: "json-hooks" });
  assert.equal("onFailure" in codex.items[0].hooks[0], false);
  assert.match(codex.diagnostics[0].message, /onFailure 'block'/);
});

test("checkSkill finds headers that agents reject or misread", () => {
  const codes = (markdown, options = {}) =>
    checkSkill({ name: "x", markdown, agents: ["claude", "codex"], isManualOnly: false, agentsWithoutManualOnly: ["gemini"], ...options }).issues.map((issue) => issue.code);
  const withHeader = (header, body = "Body.") => `---\n${header}\n---\n\n${body}\n`;
  assert.deepEqual(codes(withHeader("name: x\ndescription: Reviews code. Use before committing.")), []);
  assert.deepEqual(codes(withHeader("name: x\ndescription: >\n  Folded: with a colon,\n  over two lines.")), []);
  assert.deepEqual(codes(withHeader("name: x\ndescription: \"Quoted: fine # too.\"")), []);
  assert.deepEqual(codes("# No header\n"), ["missing-header"]);
  assert.deepEqual(codes(withHeader("name: x")), ["missing-description"]);
  assert.deepEqual(codes(withHeader("description: No name.")), ["missing-name"]);
  assert.deepEqual(codes(withHeader("name: x\ndescription: Use for AWS: ECS.")), ["ambiguous-yaml"]);
  assert.deepEqual(codes(withHeader("name: x\ndescription: Issue tracker #1 helper.")), ["ambiguous-yaml"]);
  assert.deepEqual(codes(withHeader("name: x\ndescription: \"Never closed.")), ["ambiguous-yaml"]);
  assert.deepEqual(codes(withHeader(`name: ${"n".repeat(65)}\ndescription: Fine.`)), ["long-name"]);
  assert.deepEqual(codes(withHeader(`name: x\ndescription: ${"d".repeat(1100)}`)), ["long-description"]);
  assert.deepEqual(codes(withHeader("name: x\ndescription: Fine.", "Run $ARGUMENTS.")), ["claude-only"]);
  assert.deepEqual(codes(withHeader("name: x\ndescription: Fine."), { agents: ["gemini"], isManualOnly: true }), ["manual-only-ignored"]);

  const long = withHeader("name: x\ndescription: Fine.", `# Kept\n\n${"word ".repeat(4500)}\n\n\`\`\`\n# not a heading\n\`\`\`\n\n## Lost`);
  const [issue] = checkSkill({ name: "x", markdown: long, agents: ["claude"], isManualOnly: false, agentsWithoutManualOnly: [] }).issues;
  assert.equal(issue.code, "long-body");
  assert.match(issue.message, /can be lost: Lost\./);
  assert.deepEqual(codes(long, { agents: ["codex"] }), [], "the limit is Claude Code's alone.");
});

test("skill invocation is written the way each agent reads it", () => {
  const manual = "---\nname: x\ndisable-model-invocation: true\n---\nBody\n";
  assert.equal(isManualOnlyMarkdown(manual), true);
  assert.equal(isManualOnlyMarkdown("---\nmetadata:\n  disable-model-invocation: true\n---\n"), false, "a nested key is not the setting.");
  assert.equal(isManualOnlyMarkdown("Body\ndisable-model-invocation: true\n"), false);
  assert.equal(setMarkdownInvocation(manual, "auto"), "---\nname: x\n---\nBody\n");
  assert.equal(setMarkdownInvocation("---\r\nname: x\r\n---\r\nBody", "manual"), "---\r\nname: x\r\ndisable-model-invocation: true\r\n---\r\nBody");

  assert.equal(setCodexInvocation("", "manual"), "policy:\n  allow_implicit_invocation: false\n");
  assert.equal(setCodexInvocation("policy:\n    products: [a]\n", "manual"), "policy:\n    allow_implicit_invocation: false\n    products: [a]\n");
  assert.equal(setCodexInvocation("policy: { products: [a] }\n", "manual"), "policy: { allow_implicit_invocation: false, products: [a] }\n");
  const explicit = "policy:\n  allow_implicit_invocation: true\n";
  assert.equal(setCodexInvocation(explicit, "manual"), explicit, "the author's explicit choice stays.");
  assert.equal(setCodexInvocation(explicit, "manual", { override: true }), "policy:\n  allow_implicit_invocation: false\n");
});

test("skill settings merge by skill and select servers per agent", () => {
  assert.deepEqual(
    mergeSkillSettings([
      { skills: { a: { enabled: false }, b: { targets: ["codex", "claude", "codex"] } } },
      { skills: { a: { invocation: "manual" }, c: {} } }
    ]).skills,
    { a: { invocation: "manual" }, b: { targets: ["claude", "codex"] } }
  );
  const names = ["custom/close", "other/close", "custom/review"];
  assert.equal(resolveSkillName("review", names), "custom/review");
  assert.equal(resolveSkillName("vendor__custom__close", names), "custom/close");
  assert.throws(() => resolveSkillName("close", names), /ambiguous/);
  assert.deepEqual(
    selectMcpServersForAgent({ mcpServers: { a: { command: "a", targets: ["codex"] }, b: { command: "b" } } }, "claude"),
    { mcpServers: { b: { command: "b" } } }
  );
});

test("maskMcpServerSecrets hides secrets and leaves the rest readable", () => {
  assert.deepEqual(
    maskMcpServerSecrets({
      name: "s",
      command: "npx",
      args: ["-y", "pkg", "--api-key", "abc", "--token=abc", "--port", "8080", "ghp_abcdefghijklmnop"],
      env: { API_TOKEN: "abc", GITHUB_TOKEN: "${GITHUB_TOKEN}", MODE: "fast", ROOT: "C:/Users/someone/projects/with/a/long/path1" }
    }),
    {
      name: "s",
      command: "npx",
      args: ["-y", "pkg", "--api-key", "***", "--token=***", "--port", "8080", "***"],
      env: { API_TOKEN: "***", GITHUB_TOKEN: "${GITHUB_TOKEN}", MODE: "fast", ROOT: "C:/Users/someone/projects/with/a/long/path1" }
    }
  );
  assert.equal(maskMcpServerSecrets({ url: "https://user:pw@example.com/mcp?token=abc&mode=fast" }).url, "https://***@example.com/mcp?token=***&mode=fast");
});

test("closestMatch suggests near misses only", () => {
  assert.equal(closestMatch("doctr", ["doctor", "detect"]), "doctor");
  assert.equal(closestMatch("frobnicate", ["doctor", "detect"]), null);
});
