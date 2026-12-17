# Temps Preview

See the [Temps](https://temps.sh) preview for each workspace's branch without leaving Paseo.

- Deploy status, preview URL and commit for the branch, refreshed every 15 seconds
- Deploy the branch, or roll back to the last good deployment
- Open runtime errors on the preview; tap one to put it, with its stack trace, in the agent's prompt
- When a build fails, put the failed step and its log in the agent's prompt

Messages go into the composer, not straight to the agent, so you can review and send them.

Set your Temps server URL and an API token in Settings → Plugins → Temps. The token stays on
the daemon side and is only sent to your Temps server.
