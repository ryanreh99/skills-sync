# Security Policy

## Credential Handling

- Never commit tokens, secrets, credentials, or private endpoints to this repository.
- Keep real profile packs and machine-specific overrides in `workspace/` only.
- Keep upstream clone cache data in `upstreams_cache/` only.
- A workspace that is pushed to git should be a private repository. `init`, `sync` and `workspace export` name MCP servers that hold what looks like a plain secret, but they only recognize common names and formats.
- Store authentication material in environment variables, and name them in the profile as `${NAME}`: in an MCP server's headers, `env`, arguments or address.
- The generated runtime in `~/.skills-sync/internal` holds only the profile's own content. Nothing from an agent's settings file is copied into it.

## Repository Safety Expectations

- `examples/` must remain secret-free.
- `manifests/` and `schemas/` must remain secret-free.
- `dist/`, `workspace/`, and `upstreams_cache/` are generated/local and ignored by git.

## Prohibited Content

Do not commit any of the following:

- API keys or bearer tokens
- OAuth client secrets
- username/password credentials
- personal/private internal endpoints
- `.env` files containing sensitive data

## Reporting

If a secret is committed accidentally:

1. Revoke or rotate the secret immediately.
2. Remove it from repository history.
3. Re-run `doctor` and verify all examples/manifests remain clean.
