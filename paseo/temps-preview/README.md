# Temps Preview

See the [Temps](https://temps.sh) preview for each workspace's branch without leaving Paseo.

- Deploy status, preview URL and commit for the branch, refreshed every 15 seconds
- Deploy the branch, or roll back to the last good deployment
- Open runtime errors on the preview; tap one to put it, with its stack trace, in the agent's prompt
- When a build fails, put the failed step and its log in the agent's prompt

Messages go into the composer, not straight to the agent, so you can review and send them.

Connect Temps from the panel or Settings → Plugins → Temps: enter the server URL and sign in
with your browser, or paste an API token. Connect several instances if you have them; the
plugin reads the workspace's git remote and links the project that deploys that repository on any of
them. When several do (a monorepo), or none, you choose in the panel. Keys are only
sent to their own server, from the daemon side.
