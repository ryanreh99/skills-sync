// What may be printed of an MCP server. Terminal output ends up in chats and logs, so secrets stay in the profile.
import { formatReference, replaceReferences } from "./env-references.js";

const SECRET_NAME = /(api[-_]?key|token|secret|passw|credential|auth|cookie|private[-_]?key|access[-_]?key)/i;
const MASK = "***";

// What a value holds itself: without the variables it names (`$TOKEN`, `${TOKEN}`, `%TOKEN%`), and
// without the word before a token.
function plainPart(value) {
  return value
    .replace(/\$\{\w+(?::[^}]*)?\}|^\$\w+$|^%\w+%$/g, "")
    .replace(/^(?:Bearer|Basic|Token)(?:\s+|$)/i, "")
    .trim();
}

function looksLikeKey(value) {
  return (
    /^(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[abprs]|AKIA|AIza)[-_A-Za-z0-9]{8,}/.test(value) ||
    (value.length >= 24 &&
      /^[A-Za-z0-9+/=_-]+$/.test(value) &&
      /\d/.test(value) &&
      /[A-Za-z]/.test(value) &&
      !value.includes("/"))
  );
}

function maskText(value, isSecret) {
  const text = String(value ?? "");
  const own = plainPart(text);
  if (own.length > 0 && isSecret(own)) {
    return MASK;
  }
  return replaceReferences(text, (reference) =>
    reference.fallback && isSecret(reference.fallback) ? formatReference({ ...reference, fallback: MASK }) : reference.text
  );
}

function maskValue(name, value) {
  return maskText(value, (text) => SECRET_NAME.test(name) || looksLikeKey(text));
}

// Header names say little about what they carry, so only a reference is shown.
function maskHeader(value) {
  return maskText(value, () => true);
}

function maskArgs(args) {
  return args.map((arg, index) => {
    const text = String(arg);
    if (/^[a-z][\w+.-]*:\/\//i.test(text)) {
      return maskUrl(text);
    }
    // --token=x, TOKEN=x, and Authorization: x, as header arguments are written.
    const pair = text.match(/^(--?[\w-]+=|[\w-]+(?:=|:\s*))(.*)$/s);
    if (pair) {
      return `${pair[1]}${maskValue(pair[1], pair[2])}`;
    }
    const previous = index > 0 ? String(args[index - 1]) : "";
    return maskValue(/^--?[\w-]+$/.test(previous) ? previous : "", text);
  });
}

/** Text with the user name and password taken out of every address in it. */
export function maskUrlCredentials(text) {
  return String(text).replace(/([a-z][\w+.-]*:\/\/)[^/@\s]+@/gi, `$1${MASK}@`);
}

function maskUrl(url) {
  return maskUrlCredentials(url)
    .replace(/([?&]([^=&#]+)=)([^&#]+)/g, (whole, prefix, name, value) => `${prefix}${maskValue(name, value)}`);
}

const mapValues = (record, map) => Object.fromEntries(Object.entries(record).map(([name, value]) => [name, map(name, value)]));

export function maskMcpServerSecrets(server) {
  return {
    ...server,
    ...(typeof server?.url === "string" ? { url: maskUrl(server.url) } : {}),
    ...(Array.isArray(server?.args) ? { args: maskArgs(server.args) } : {}),
    ...(server?.env && typeof server.env === "object" ? { env: mapValues(server.env, maskValue) } : {}),
    ...(server?.headers && typeof server.headers === "object"
      ? { headers: mapValues(server.headers, (name, value) => maskHeader(value)) }
      : {})
  };
}

/** Where a server holds a secret as plain text, in words for a message. */
export function listPlainSecrets(server) {
  const named = (record) => Object.entries(record ?? {}).filter(([name, value]) => maskValue(name, value) !== value);
  return [
    ...named(server.headers).map(([name]) => `header ${name}`),
    ...named(server.env).map(([name]) => name),
    ...(maskArgs(server.args ?? []).some((arg, index) => arg !== server.args[index]) ? ["its arguments"] : []),
    ...(typeof server.url === "string" && maskUrl(server.url) !== server.url ? ["its address"] : [])
  ];
}

export function holdsPlainSecret(server) {
  return listPlainSecrets(server).length > 0;
}
