# Documentation

## Using skills-sync

| Page | Read it to |
| --- | --- |
| [Quick start](../README.md#quick-start) | Install it and sync for the first time |
| [User guide](user-guide.md) | Do something: import, share, protect, move or back up a setup |
| [Commands](commands.md) | Look up a command, an option or an exit code |
| [Changelog](changelog.md) | See what a version changed |
| [Where agents keep their files](agent-storage-map.md) | Find an agent's own settings, skills and instructions, with sources |

## Working on skills-sync

| Page | Read it to |
| --- | --- |
| [Architecture](architecture.md) | Learn how a sync runs, where the code is and which rules keep it reliable |
| [Agent integrations](agent-integrations.md) | Change what an agent gets, or add an agent |
| [Contracts](contracts.md) | Look up the format of a profile's files |
| [Security](security.md) | Keep secrets out of the repository and out of your setup |

```bash
git clone --filter=blob:none https://github.com/ryanreh99/skills-sync   # skips old recordings
cd skills-sync
npm install
npm run dev -- detect      # run a command from the source
npm test                   # build, then run every test
npm run demos              # record the README demos again
```

The tests use temporary folders and never touch the agents on your computer. `node test/run-all.mjs unit cli` runs only the parts you name.

The plugin for Claude Code and Codex is the `skills/` folder, with the one skill in it. `.claude-plugin/marketplace.json` offers it to Claude Code, and `.agents/plugins/marketplace.json` and `skills/.codex-plugin/plugin.json` to Codex. It is not the repository's root, because both agents copy the plugin's whole folder and Claude Code installs the npm packages of a `package.json` it finds there. The version in `plugin.json` has to be the package's, and a unit test checks that.
