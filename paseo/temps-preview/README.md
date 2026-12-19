# Temps Preview for Paseo

A workspace panel with the [Temps](https://temps.sh) project that deploys the workspace's
repository, at a glance, like its overview page in Temps, and quick actions that start Paseo
agents on what it finds. [OVERVIEW.md](OVERVIEW.md) is the listing text: what it shows, how
auto-fix works, and what it reads and sends.

## Install

```sh
paseo plugin install git:gotempsh/temps-ade-plugins --path paseo/temps-preview
```

Needs Paseo 0.21.6 or later, with plugins turned on. Reinstall the same way to update. Agents
opened before an install or update don't have the Temps tools; open a new one.

## Features

- **This branch:** deploy status and commit, refreshed every 15 seconds, with every domain of
  its environment (custom first). Deploy it, or roll back to the last good deployment.
- **Overview** of the last 24 hours, for the whole project or only this branch: visitors, page
  speed (Core Web Vitals at p75, rated), open errors, traces and recent deployments.
- **Traffic**, like the Temps analytics page: visitors, sessions and pages, a visitors-per-hour
  chart, and top pages, referrers, channels, locations, browsers and devices.
- **Speed**, **Errors** and **Traces** tabs, each linking to the page in Temps.
- **Quick actions** start a new agent on a task built from Temps data: fix open errors, speed up
  the slowest pages, investigate failing traces, fix a failed build. By default the agent works
  in a new worktree branched off this one, with the provider and model of the workspace's most
  recent agent.
- **Fix with agent:** select errors and start one agent on them, with each stack trace.
- **Temps tools** for every new agent: `temps_status`, `temps_errors`, `temps_error_details`,
  `temps_build_failure`, `temps_analytics`, `temps_performance`, `temps_traces` and
  `temps_trace`. They use the instance you signed in to and the project linked to the agent's
  checkout, so the agent needs no Temps CLI or key.
- **Auto-fix new errors** (off until you turn it on, per repository): the daemon checks Temps
  every two minutes and starts an agent in a new worktree off the main branch when new errors
  pass your threshold, then notifies you. Daily cap, never the same error twice.

Text for an agent that is already running goes into its composer, not straight to the agent.

## Setup

Connect Temps from the panel or Settings → Plugins → Temps: enter the server URL and sign in with
your browser, or paste an API token. Connect several instances if you have them; the plugin reads
the workspace's git remote and links the project that deploys that repository on any of them.
When several do (a monorepo), or none, you choose in the panel. Keys are only sent to their own
server, from the daemon side.

## Develop

From the repository root:

```sh
bun install && (cd paseo/temps-preview && bun install)
bun test                                  # includes this plugin's handler tests
(cd paseo/temps-preview && npx tsc -p .)
paseo plugin install "$PWD/paseo/temps-preview"   # a local copy, for trying changes
```

`server/temps-client/` is generated from `packages/temps-client` by `scripts/sync-client.mjs`.

## License

MIT
