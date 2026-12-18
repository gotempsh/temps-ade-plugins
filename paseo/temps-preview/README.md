# Temps Preview

The linked [Temps](https://temps.sh) project at a glance, like its overview page in Temps, without
leaving Paseo.

- This branch: deploy status and commit, refreshed every 15 seconds, with every domain of its
  environment (custom first); deploy it, or roll back to the last good deployment
- Last 24 hours, for the whole project or only this branch: visitors, page speed (Core Web
  Vitals at p75, rated), open errors, traces and recent deployments
- Quick actions that start a new agent on a task built from Temps data: **Fix open errors**,
  **Speed up the slowest pages**, **Investigate failing traces**, and **Fix the build** when a
  deploy failed. By default the agent works in a new worktree branched off this one
- **Auto-fix new errors** (off until you turn it on, per repository): every two minutes the plugin
  checks Temps, and when errors appear that were first seen after you turned it on (in production
  by default) and have happened at least 3 times, it starts an agent on them in a new worktree off
  the project's main branch, with their stack traces, and notifies you. At most 3 agents a day by
  default, up to 5 errors per agent; an error is never handed out twice; a failed start waits 15
  minutes. Change the environment, the threshold and the daily limit in the Errors tab.
  Auto-fix runs in the Paseo daemon; it needs Paseo to have opened the Temps panel or an agent once
  since the daemon started. What it did is kept in `~/.config/temps-ade/paseo-autofix.json`.
- Tabs for Traffic (top pages), Speed (vitals per page), Errors and Traces (failing and slowest),
  each linking to the page in Temps
- Select errors and **Fix with agent**: starts a new agent (in a new worktree branched off this
  one by default, or in this checkout) with a task listing each error and its stack trace. It
  uses the provider and model of the workspace's most recent agent.
- Temps tools for every new agent: `temps_status`, `temps_errors`, `temps_error_details`,
  `temps_build_failure`, `temps_analytics` (visitors, top pages, events), `temps_performance`
  (Core Web Vitals per page), `temps_traces` and `temps_trace` (OpenTelemetry). They use the
  instance you signed in to here and the project linked to the agent's checkout, so the agent
  needs no Temps CLI or key. Agents opened before the plugin was installed or updated don't
  have them; open a new one.

Messages go into the composer, not straight to the agent, so you can review and send them.

Connect Temps from the panel or Settings → Plugins → Temps: enter the server URL and sign in
with your browser, or paste an API token. Connect several instances if you have them; the
plugin reads the workspace's git remote and links the project that deploys that repository on any of
them. When several do (a monorepo), or none, you choose in the panel. Keys are only
sent to their own server, from the daemon side.
