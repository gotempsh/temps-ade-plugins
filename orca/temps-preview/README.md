# Temps Preview for Orca

A right-sidebar panel with the [Temps](https://temps.sh) project that deploys your repository, at
a glance, like its overview page in Temps, and quick actions that start agents on what it finds.

- **This branch:** deploy status, commit and every domain (custom first). Deploy it or roll back
  to the last good deployment.
- **Overview** of the last 24 hours, for the whole project or only this branch: visitors, page
  speed (Core Web Vitals at p75, rated), open errors, traces and recent deployments.
- **Traffic**, like the Temps analytics page: visitors, sessions and pages, visitors per hour,
  and top pages, referrers, channels, locations, browsers and devices.
- **Speed** (vitals per page), **Errors** and **Traces** (failing and slowest) tabs, each linking
  to the page in Temps.
- **Quick actions** start a new agent with a task built from Temps data: fix open errors (with
  their stack traces), speed up the slowest pages, investigate failing traces, or fix a failed
  build. The agent works in a new worktree branched off this one, unless you switch that off, and
  is the kind already used in the workspace (else Claude). If Orca cannot start one, the task is
  pasted into the agent already running, without pressing Enter, so you review it first.
- **Auto-fix new errors** (off until you turn it on, per repository): every two minutes the
  plugin checks Temps; when errors appear that were first seen after you turned it on (in
  production by default) and happened at least 3 times, it starts an agent on them in a new
  worktree off the project's main branch and notifies you. At most 3 agents a day by default, up
  to 5 errors each; an error is never handed out twice; a failed start waits 15 minutes.

Orca caps an agent's first prompt at 4096 characters, so long tasks keep the first errors with
trimmed stack traces and list the rest by name.

## Install

```sh
orca plugin install gotempsh/orca-temps-preview
orca plugin update gotempsh.temps-preview   # later, for new versions
```

Needs Orca 1.4.274 or later.

## Setup

Open the Temps panel and enter your Temps server URL, then **Sign in with browser**: Temps asks
you to approve this computer and creates an API key for it. Servers without browser sign-in can
take a pasted API token instead. Keys go to Orca's encrypted secrets; only the worker reads them,
and it sends each only to its own server.

Several instances (personal, staging, a client's server) can be connected from the gear in the
panel header. The plugin reads the workspace's git remote and links the Temps project that deploys
that repository (its owner/repo, on any connected instance). When several projects deploy it (a
monorepo), it lists just those; when none does, it shows every project, with logos and search, to
link by hand. Change the link any time from the gear. Removing an instance revokes the key that
sign-in created.

## Access it asks for

| Capability | Used for |
| --- | --- |
| `storage:own`, `secrets:own` | Instances, project links and auto-fix state; API keys (encrypted) |
| `workspace:read` | The workspace's checkout and branch, to find its project |
| `agent:read` | Which agent the workspace uses, and which one is idle |
| `agent:launch`, `workspace:create` | Quick actions and auto-fix: start an agent, in a new worktree |
| `terminal:send` | Paste a task into a running agent when a new one cannot start |

Network requests go only to the Temps servers you connect. The worker runs `git` read-only to
read a checkout's remote and branch.

## Develop

```sh
orca plugin types .           # typings into .orca/types (needs the Orca desktop app's resources)
npx tsc -p .
orca plugin test .            # src/*.test.ts(x): the real worker and panel on Orca's runtime
orca plugin check .           # renders the panel in each src/panel.check.ts scenario
orca plugin dev watch .       # load into Orca, stream logs
```

Orca loads `src/worker.ts` and `src/panel.tsx` as they are (no build). `src/temps-client/` is
generated from `packages/temps-client` by `scripts/sync-client.mjs` in
[gotempsh/temps-ade-plugins](https://github.com/gotempsh/temps-ade-plugins). Worker logic in
`src/core.ts` also has Bun tests (`test/core.spec.ts`) using a fake Orca host.

## License

MIT
