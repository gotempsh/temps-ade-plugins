# Temps Preview

See the [Temps](https://temps.sh) preview for each workspace's branch without leaving Paseo.

- Deploy status and commit for the branch, refreshed every 15 seconds, with every domain of its
  environment: custom domains first (active, then pending), then the Temps URLs
- Deploy the branch, or roll back to the last good deployment
- Open runtime errors on the preview; tap one to put it, with its stack trace, in the agent's prompt
- When a build fails, put the failed step and its log in the agent's prompt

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
