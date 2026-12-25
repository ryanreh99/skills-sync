// Finds the profile, ids and settings a command needs: from its arguments, from the default profile, or by asking.
// Without a terminal nothing is asked, and the error says which argument is missing.
import { listAvailableProfiles, readDefaultProfile } from "../../infra/internal/config.js";
import { CancelledError, UsageError } from "../../shared/errors.js";
import { normalizeOptionalText } from "../../shared/text.js";
import { canPrompt, parseCommaOrWhitespaceList, parseEnvEntries, promptForSelect, promptForText } from "../prompt-adapter.js";
import { lazyFunctions } from "./lazy.js";

const { loadUpstreamsConfig } = lazyFunctions(() => import("../../infra/internal/upstreams.js"));

export function normalizeRequiredText(value, label) {
  const normalized = normalizeOptionalText(value);
  if (!normalized) {
    throw new UsageError(`${label} is required.`);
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

  throw new UsageError(missingMessage || `${label} is required.`);
}

export async function resolveUpstreamIdOption({ value, missingMessage }) {
  const normalized = normalizeOptionalText(value);
  if (normalized) {
    return normalized;
  }

  if (!canPrompt()) {
    throw new UsageError(missingMessage || "--upstream <id> is required.");
  }

  const { config } = await loadUpstreamsConfig();
  const upstreams = [...config.upstreams].sort((left, right) => left.id.localeCompare(right.id));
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
    throw new UsageError(`${message} Re-run with --yes to confirm.`);
  }
  const selection = await promptForSelect({
    message,
    options: [
      { value: "yes", label: "continue", hint: "perform the requested change" },
      { value: "no", label: "cancel", hint: "abort without changes" }
    ]
  });
  if (selection !== "yes") {
    throw new CancelledError("Cancelled. Nothing was changed.");
  }
}

/** Asks before `init --from` installs a setup that runs programs or reads files of this computer. */
export async function confirmSetupInstall() {
  if (!canPrompt()) {
    throw new UsageError("Nothing was installed. If you trust what is listed above, run the same command with --yes.");
  }
  const isAllowed = await promptForSelect({
    message: "Install this setup and sync it to your agents?",
    options: [
      { value: false, label: "No, change nothing" },
      { value: true, label: "Yes, allow what is listed" }
    ]
  });
  if (!isAllowed) {
    throw new CancelledError("Cancelled. Nothing was installed.");
  }
}

/** The question `profile import-agent` asks for each kind of item, or null when there is nobody to ask. */
export async function getImportQuestion() {
  if (!canPrompt()) {
    return null;
  }
  return ({ title, names, validate }) =>
    promptForText({ message: `${title} to import (comma separated, 'all', or empty for none)`, placeholder: names, validate });
}

/** The named profile, or else the default one, or else the answer to a question. Null when there is nobody to ask. */
async function findProfile(profileName) {
  const known = normalizeOptionalText(profileName) ?? await readDefaultProfile();
  return known || !canPrompt() ? known : resolveRequiredTextOption({ value: null, label: "Profile name", placeholder: "personal" });
}

export async function resolveProfileForBuild(profileName) {
  const profile = await findProfile(profileName);
  if (!profile) {
    throw new UsageError("Profile is required. Set a default profile with 'use <name>'.");
  }
  return profile;
}

/** Drift is also reported without a profile, so none is an answer here. */
export async function resolveProfileForAgentDrift(profileName) {
  return findProfile(profileName);
}

export async function resolveProfileForProfileMutation(profileName, usageHint) {
  const profile = await findProfile(profileName);
  if (!profile) {
    throw new UsageError(`Profile name is required. Set one with 'use <name>' or pass it explicitly. Usage: ${usageHint}.`);
  }
  return profile;
}

async function profileExists(profileName) {
  return (await listAvailableProfiles()).some((profile) => profile.name === profileName);
}

/**
 * The profile and the entry of a command like `profile add-hook [name] [hook]`. A single argument is the profile when a
 * profile has that name, and otherwise the entry, in the default profile.
 */
export async function resolveProfileAndEntityArgs({ profileArg, entityArg, commandName, entityLabel, placeholder, argumentName = "id" }) {
  const usage = `${commandName} [name] <${argumentName}>`;
  const askForEntity = (usageHint) =>
    resolveRequiredTextOption({
      value: null,
      label: entityLabel,
      placeholder,
      missingMessage: `${entityLabel} is required. Usage: ${usageHint}.`
    });
  const first = normalizeOptionalText(profileArg);
  const second = normalizeOptionalText(entityArg);

  if (!second && first && await profileExists(first)) {
    return { profile: first, id: await askForEntity(`${commandName} <name> <${argumentName}>`) };
  }
  const profile = await resolveProfileForProfileMutation(second ? first : null, usage);
  return { profile, id: second ?? first ?? await askForEntity(usage) };
}

export async function resolveMcpProfileAndServerArgs({ profileArg, serverArg, commandName }) {
  const { profile, id } = await resolveProfileAndEntityArgs({
    profileArg,
    entityArg: serverArg,
    commandName,
    entityLabel: "MCP server name",
    placeholder: "my_server",
    argumentName: "server"
  });
  return { profile, server: id };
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
