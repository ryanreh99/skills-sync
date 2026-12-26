# Security Policy

## Your setup

- skills-sync does not check what an imported skill, command or hook does. Read it before you import it. An import from git stays at the commit you imported until you refresh it.
- `init --from` lists the commands that a setup's hooks and MCP servers run, and asks before it installs them.
- A workspace that is pushed to git should be a private repository. `init`, `sync` and `workspace export` name MCP servers that hold what looks like a plain secret, but they only recognize common names and formats.
- Store authentication material in environment variables, and name them in the profile as `${NAME}`: in an MCP server's headers, `env`, arguments or address.
- The generated runtime in `~/.skills-sync/internal` holds only the profile's own content. Nothing from an agent's settings file is copied into it.

## This repository

`dist/`, `workspace/` and `upstreams_cache/` are generated or local, and ignored by git. Do not commit any of the following:

- API keys or bearer tokens
- OAuth client secrets
- username/password credentials
- personal/private internal endpoints
- `.env` files containing sensitive data

If a secret was committed:

1. Revoke or rotate it at once.
2. Remove it from the history.
