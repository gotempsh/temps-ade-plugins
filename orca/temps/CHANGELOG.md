# Changelog

## 0.9.3

- Moved to github.com/gotempsh/orca-temps. The old address redirects, and the plugin id is unchanged.

## 0.9.2

- Renamed to Temps.sh. The plugin id is unchanged, so existing installs update in place.

## 0.9.1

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
- Agent prompts fit Orca's 4096-character limit: the first errors keep trimmed stack traces and
  the rest are listed by name.

Versions 0.5.0 to 0.9.0 were private previews.
