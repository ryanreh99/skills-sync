// Finds the profile, ids and settings a command needs: from its arguments, from the default profile, or by asking.
// Without a terminal nothing is asked, and the error says which argument is missing.
import { listAvailableProfiles, readDefaultProfile } from "../../infra/internal/config.js";
import { normalizeOptionalText } from "../../shared/text.js";
import { canPrompt, parseCommaOrWhitespaceList, parseEnvEntries, promptForSelect, promptForText } from "../prompt-adapter.js";
import { lazyFunctions } from "./lazy.js";

const { loadUpstreamsConfig } = lazyFunctions(() => import("../../infra/internal/upstreams.js"));

export function normalizeRequiredText(value, label) {
  const normalized = normalizeOptionalText(value);
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }
  return normalized;
}

export async function resolveRequiredTextOption({
  value,
  label,
  placeholder,
  missingMessage
}) {
  const normalized = normalizeOptionalText(value);
  if (normalized) {
    return normalized;
  }

  if (canPrompt()) {
    const prompted = await promptForText({
      message: label,
      placeholder,
      validate: (inputValue) =>
        normalizeOptionalText(inputValue) ? undefined : `${label} is required.`
    });
    return normalizeRequiredText(prompted, label);
  }

  throw new Error(missingMessage || `${label} is required.`);
}

export async function resolveUpstreamIdOption({ value, missingMessage }) {
  const normalized = normalizeOptionalText(value);
  if (normalized) {
    return normalized;
  }

  if (!canPrompt()) {
    throw new Error(missingMessage || "--upstream <id> is required.");
  }

  let upstreams = [];
  try {
    const loaded = await loadUpstreamsConfig();
    upstreams = loaded.config.upstreams
      .map((item) => ({
        id: item.id,
        repo: item.repo
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  } catch {
    upstreams = [];
  }

  if (upstreams.length === 0) {
    throw new Error(
      "No upstreams configured. Add one with 'profile add-upstream --source <locator>' or 'upstream add --source <locator>'."
    );
  }

  const selectedId = await promptForSelect({
    message: "Upstream id",
    options: upstreams.map((item) => ({
      value: item.id,
      label: item.id,
      hint: item.repo
    }))
  });
  return normalizeRequiredText(selectedId, "Upstream id");
}

export async function confirmProfileMutation({
  message,
  yes = false
}) {
  if (yes === true) {
    return;
  }
  if (!canPrompt()) {
    throw new Error(`${message} Re-run with --yes to confirm.`);
  }
  const selection = await promptForSelect({
    message,
    options: [
      { value: "yes", label: "continue", hint: "perform the requested change" },
      { value: "no", label: "cancel", hint: "abort without changes" }
    ]
  });
  if (selection !== "yes") {
    throw new Error("Operation cancelled.");
  }
}

export async function resolveProfileForBuild(profileName) {
  const normalizedProfile = normalizeOptionalText(profileName);
  if (normalizedProfile) {
    return normalizedProfile;
  }

  const defaultProfile = await readDefaultProfile();
  if (defaultProfile) {
    return defaultProfile;
  }

  if (canPrompt()) {
    return resolveRequiredTextOption({
      value: null,
      label: "Profile name",
      placeholder: "personal",
      missingMessage: "--profile is required."
    });
  }

  throw new Error("Profile is required. Set a default profile with 'use <name>'.");
}

export async function resolveProfileForAgentDrift(profileName) {
  const normalizedProfile = normalizeOptionalText(profileName);
  if (normalizedProfile) {
    return normalizedProfile;
  }

  const defaultProfile = await readDefaultProfile();
  if (defaultProfile) {
    return defaultProfile;
  }

  if (canPrompt()) {
    return resolveRequiredTextOption({
      value: null,
      label: "Profile name",
      placeholder: "personal",
      missingMessage: "--profile is required."
    });
  }

  return null;
}

export async function resolveProfileForProfileMutation(profileName, usageHint) {
  const normalizedProfile = normalizeOptionalText(profileName);
  if (normalizedProfile) {
    return normalizedProfile;
  }

  const defaultProfile = await readDefaultProfile();
  if (defaultProfile) {
    return defaultProfile;
  }

  if (canPrompt()) {
    return resolveRequiredTextOption({
      value: null,
      label: "Profile name",
      placeholder: "personal",
      missingMessage: `Profile name is required. Usage: ${usageHint}.`
    });
  }

  throw new Error(`Profile name is required. Set one with 'use <name>' or pass it explicitly. Usage: ${usageHint}.`);
}

async function profileExists(profileName) {
  const normalizedProfile = normalizeOptionalText(profileName);
  if (!normalizedProfile) {
    return false;
  }
  const profiles = await listAvailableProfiles();
  return profiles.some((profile) => profile.name === normalizedProfile);
}

export async function resolveMcpProfileAndServerArgs({
  profileArg,
  serverArg,
  commandName
}) {
  const normalizedProfileArg = normalizeOptionalText(profileArg);
  const normalizedServerArg = normalizeOptionalText(serverArg);
  const usageWithExplicitProfile = `${commandName} <name> <server>`;
  const usageWithOptionalProfile = `${commandName} [name] <server>`;

  if (normalizedServerArg) {
    return {
      profile: await resolveProfileForProfileMutation(normalizedProfileArg, usageWithOptionalProfile),
      server: normalizedServerArg
    };
  }

  if (normalizedProfileArg) {
    if (await profileExists(normalizedProfileArg)) {
      return {
        profile: normalizedProfileArg,
        server: await resolveRequiredTextOption({
          value: null,
          label: "MCP server name",
          placeholder: "my_server",
          missingMessage: `MCP server name is required. Usage: ${usageWithExplicitProfile}.`
        })
      };
    }

    return {
      profile: await resolveProfileForProfileMutation(null, usageWithOptionalProfile),
      server: normalizedProfileArg
    };
  }

  return {
    profile: await resolveProfileForProfileMutation(null, usageWithOptionalProfile),
    server: await resolveRequiredTextOption({
      value: null,
      label: "MCP server name",
      placeholder: "my_server",
      missingMessage: `MCP server name is required. Usage: ${usageWithOptionalProfile}.`
    })
  };
}

export async function resolveProfileAndEntityArgs({
  profileArg,
  entityArg,
  commandName,
  entityLabel,
  placeholder
}) {
  const normalizedProfileArg = normalizeOptionalText(profileArg);
  const normalizedEntityArg = normalizeOptionalText(entityArg);
  const usageWithExplicitProfile = `${commandName} <name> <id>`;
  const usageWithOptionalProfile = `${commandName} [name] <id>`;

  if (normalizedEntityArg) {
    return {
      profile: await resolveProfileForProfileMutation(normalizedProfileArg, usageWithOptionalProfile),
      id: normalizedEntityArg
    };
  }

  if (normalizedProfileArg) {
    if (await profileExists(normalizedProfileArg)) {
      return {
        profile: normalizedProfileArg,
        id: await resolveRequiredTextOption({
          value: null,
          label: entityLabel,
          placeholder,
          missingMessage: `${entityLabel} is required. Usage: ${usageWithExplicitProfile}.`
        })
      };
    }
    return {
      profile: await resolveProfileForProfileMutation(null, usageWithOptionalProfile),
      id: normalizedProfileArg
    };
  }

  return {
    profile: await resolveProfileForProfileMutation(null, usageWithOptionalProfile),
    id: await resolveRequiredTextOption({
      value: null,
      label: entityLabel,
      placeholder,
      missingMessage: `${entityLabel} is required. Usage: ${usageWithOptionalProfile}.`
    })
  };
}

export async function promptForMissingMcpTransportSettings({
  command,
  url,
  transport,
  args,
  env
}) {
  const normalizedCommand = normalizeOptionalText(command);
  const normalizedUrl = normalizeOptionalText(url);
  const normalizedTransport = normalizeOptionalText(transport);
  if (normalizedCommand || normalizedUrl || normalizedTransport) {
    return {
      command: normalizedCommand,
      url: normalizedUrl,
      transport: normalizedTransport,
      args,
      env
    };
  }

  if (!canPrompt()) {
    return {
      command: normalizedCommand,
      url: normalizedUrl,
      transport: normalizedTransport,
      args,
      env
    };
  }

  const selectedTransport = await promptForSelect({
    message: "MCP transport",
    options: [
      {
        value: "stdio",
        label: "stdio command",
        hint: "command + optional args/env"
      },
      {
        value: "http",
        label: "http endpoint",
        hint: "URL only"
      },
      {
        value: "sse",
        label: "sse endpoint",
        hint: "legacy SSE URL"
      }
    ]
  });

  if (selectedTransport === "http" || selectedTransport === "sse") {
    const promptedUrl = await promptForText({
      message: "MCP server URL",
      placeholder: "https://example.com/mcp",
      validate: (inputValue) =>
        normalizeOptionalText(inputValue) ? undefined : "MCP server URL is required."
    });
    return {
      command: null,
      url: normalizeRequiredText(promptedUrl, "MCP server URL"),
      transport: selectedTransport,
      args: [],
      env: []
    };
  }

  const promptedCommand = await promptForText({
    message: "MCP server command",
    placeholder: "node",
    validate: (inputValue) =>
      normalizeOptionalText(inputValue) ? undefined : "MCP server command is required."
  });
  const argsInput = await promptForText({
    message: "Command args (optional)",
    placeholder: "--flag value, --another"
  });
  const envInput = await promptForText({
    message: "Env entries KEY=VALUE (optional)",
    placeholder: "API_KEY=abc, MODE=dev"
  });

  return {
    command: normalizeRequiredText(promptedCommand, "MCP server command"),
    url: null,
    transport: "stdio",
    args: parseCommaOrWhitespaceList(argsInput),
    env: parseEnvEntries(envInput)
  };
}
