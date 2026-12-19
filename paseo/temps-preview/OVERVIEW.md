# Temps Preview

Brings your [Temps](https://temps.sh) project into Paseo. A workspace panel shows the project that
deploys the workspace's repository, like its overview page in Temps: the branch's deploy status,
traffic, page speed, errors, traces and recent deployments. Quick actions start a Paseo agent on a
task built from that data, such as fixing the open errors with their stack traces.

## Setup

You need a Temps server you can sign in to. Open the Temps panel, or Settings, Plugins, Temps, and
enter the server URL. Sign in with your browser: Temps asks you to approve this computer and
creates an API key for it. Servers without browser sign-in accept a pasted API token. You can
connect several servers.

The plugin reads the workspace's git remote and links the Temps project that deploys that
repository. When several projects deploy it (a monorepo) or none does, you pick one in the panel.

## What it shows

- This branch: deploy status, commit, and every domain of its environment, custom domains first.
  Deploy the branch, or roll back to the last good deployment. Refreshed every 15 seconds.
- Overview of the last 24 hours, for the whole project or only this branch: visitors, Core Web
  Vitals at p75 with their rating, open errors, traces and recent deployments.
- Traffic, laid out like the Temps analytics page: visitors, sessions and pages, visitors per
  hour, and top pages, referrers, channels, locations, browsers and devices.
- Speed (vitals per page), Errors and Traces (failing and slowest) tabs, each linking to the page
  in Temps.

## Agents

- Quick actions start a new agent on fixing the open errors, speeding up the slowest pages,
  investigating failing traces, or fixing a failed build. By default the agent works in a new
  worktree branched off the current one; a switch keeps it in the current checkout. It uses the
  provider and model of the workspace's most recent agent.
- Select errors in the Errors tab and start one agent on all of them.
- New agents get Temps tools: status, errors and error details, build failure log, analytics,
  page performance and traces. They use the server you signed in to and the project linked to the
  agent's checkout, so the agent needs no Temps CLI or key. Agents opened before the plugin was
  installed do not have them.
- Text sent to an agent that is already running goes into its composer, not straight to the
  agent, so you can review it first.

## Auto-fix new errors

Off until you turn it on, per repository, in the Errors tab. Every two minutes the Paseo daemon
asks Temps for unresolved errors first seen after you turned it on (in production by default)
that happened at least 3 times. When there are some, it creates a worktree off the project's main
branch, starts an agent on up to 5 of them with their stack traces, and sends a Paseo
notification. At most 3 agents a day by default. An error is never handed out twice, and a start
that fails waits 15 minutes. The environment, the threshold and the daily limit are settings in
the Errors tab.

Auto-fix runs only after Paseo has opened the Temps panel or an agent once since the daemon
started. A record of what it did is kept in `~/.config/temps-ade/paseo-autofix.json`.

## Data and access

- Network: requests go only to the Temps servers you connect, from the Paseo daemon. Each API key
  is sent only to its own server. Removing a server revokes the key that browser sign-in created.
- Storage: server URLs, keys and project links are kept in the plugin's Paseo settings.
- Commands: the daemon runs `git` read-only in the workspace to find its remote and branch.
- Agents: the plugin creates worktrees and agents only when you press a quick action, or when
  auto-fix is on.
