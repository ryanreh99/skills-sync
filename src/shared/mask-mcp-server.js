const SECRET_NAME = /(api[-_]?key|token|secret|passw|credential|auth|cookie|private[-_]?key|access[-_]?key)/i;
const MASK = "***";

// `$TOKEN`, `${TOKEN}` and `%TOKEN%` name a secret without holding it.
function isReference(value) {
  return /^\$\{?\w+(?::[^}]*)?\}?$|^%\w+%$/.test(value);
}

function looksLikeKey(value) {
  return (
    /^(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[abprs]|AKIA|AIza)[-_A-Za-z0-9]{8,}/.test(value) ||
    (value.length >= 24 && /^[A-Za-z0-9+/=_-]+$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value) && !value.includes("/"))
  );
}

function maskValue(name, value) {
  const text = String(value ?? "");
  return text.length > 0 && !isReference(text) && (SECRET_NAME.test(name) || looksLikeKey(text)) ? MASK : text;
}

function maskArgs(args) {
  return args.map((arg, index) => {
    const text = String(arg);
    const pair = text.match(/^(--?[\w-]+=|[\w-]+=)(.*)$/s);
    if (pair) {
      return `${pair[1]}${maskValue(pair[1], pair[2])}`;
    }
    const previous = index > 0 ? String(args[index - 1]) : "";
    return maskValue(/^--?[\w-]+$/.test(previous) ? previous : "", text);
  });
}

function maskUrl(url) {
  return String(url)
    .replace(/^([a-z][\w+.-]*:\/\/)[^/@\s]+@/i, `$1${MASK}@`)
    .replace(/([?&]([^=&#]+)=)([^&#]+)/g, (whole, prefix, name, value) => `${prefix}${maskValue(name, value)}`);
}

/** An MCP server as it may be printed. Terminal output ends up in chats and logs, so secrets stay in the profile. */
export function maskMcpServerSecrets(server) {
  return {
    ...server,
    ...(typeof server?.url === "string" ? { url: maskUrl(server.url) } : {}),
    ...(Array.isArray(server?.args) ? { args: maskArgs(server.args) } : {}),
    ...(server?.env && typeof server.env === "object"
      ? { env: Object.fromEntries(Object.entries(server.env).map(([name, value]) => [name, maskValue(name, value)])) }
      : {})
  };
}
