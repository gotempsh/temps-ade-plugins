# Changelog

## 0.9.2

- Moved to paseo/temps in gotempsh/temps-ade-plugins. Reinstall from the new path; the plugin id is unchanged.

## 0.9.1

- Renamed to Temps.sh. The plugin id is unchanged, so existing installs update in place.

## 0.9.0

First public release.

- Project overview for the branch's Temps project: deploy status, commit and domains (custom
  first), with deploy and roll back.
- Overview, Traffic, Speed, Errors and Traces tabs over the last 24 hours, for the whole project
  or only this branch. Traffic follows the Temps analytics page: visitors, sessions and pages,
  visitors per hour, and breakdowns by page, referrer, channel, location, browser and device.
- Quick actions that start a new agent, in a new worktree by default, to fix open errors, speed
  up the slowest pages, investigate failing traces or fix a failed build.
- Auto-fix new errors: opt-in per repository, production by default, with a threshold, a daily
  cap and no error handed out twice.
- Several Temps instances, browser sign-in or a pasted API token, and project linking from the
  repository's git remote.
- Temps tools for new agents: status, errors, error details, build failure, analytics,
  performance and traces.
- Fix with agent: select errors and start one agent on all of them.
