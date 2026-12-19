# Temps plugins for agentic dev environments

Plugins that bring [Temps](https://temps.sh) into the workspaces where coding agents run.

| Plugin | Host | What it does |
| --- | --- | --- |
| [`orca/temps-preview`](orca/temps-preview) | [Orca](https://orca.dev) | Right-sidebar panel |
| [`paseo/temps-preview`](paseo/temps-preview) | [Paseo](https://paseo.sh) | Workspace panel + settings screen + command |

Both show the Temps project that deploys the repository you're in, like its overview page in
Temps: the branch's deploy status with deploy and roll back, traffic (laid out like the Temps
analytics page), page speed, errors, traces and deployments. Quick actions start a new agent,
in a new worktree by default, on a task built from that data: fix the open errors with their
stack traces, speed up the slowest pages, investigate failing traces, fix a failed build.
Auto-fix (opt-in per repository) starts an agent by itself when new production errors appear.

## Install

| Host | Command |
| --- | --- |
| Orca | `orca plugin install gotempsh/orca-temps-preview` |
| Paseo | `paseo plugin install git:gotempsh/temps-ade-plugins --path paseo/temps-preview` |

## Layout

```
packages/temps-client/   Shared Temps API client + TempsService (host-agnostic logic).
orca/temps-preview/      Orca plugin. src/temps-client/ is a generated copy of the shared client.
paseo/temps-preview/     Paseo plugin. server/temps-client/ is a generated copy of the shared client.
scripts/sync-client.mjs  Writes those copies: each ADE loads a plugin folder on its own and refuses
                         imports from outside it.
```

## Develop

```sh
bun install && (cd paseo/temps-preview && bun install)
bun run test          # Bun tests (client, OpenAPI contract, Orca core, Paseo handlers) + Orca's own
                      # validate, test and check
bun run typecheck     # all three packages; Orca's needs `orca plugin types orca/temps-preview` first
bun run sync-client   # after changing packages/temps-client (a test fails while a copy is stale)
```

`bun run test:paseo-e2e` drives the Paseo plugin through a running Paseo daemon
(`PASEO_URL`, default `ws://127.0.0.1:6797/ws`): it starts a fake Temps server, writes the plugin's
settings over Paseo's settings RPC and calls every Temps RPC the way the app does. Install the
plugin first with `paseo plugin install <abs path to paseo/temps-preview>`.

Orca's `test`, `check` and `types` need the Orca desktop app's resources; a machine with only
the Orca daemon lacks them.

The OpenAPI contract test reads `../temps/packages/api/openapi.json` (a sibling checkout of the
Temps repo) or `$TEMPS_OPENAPI`, and is skipped when neither exists.

### Against a real Temps server

`scripts/live/` exercises the shared client, the Orca worker core and the Paseo handlers against
a running Temps (for example a local dev server):

```sh
TEMPS_URL=http://127.0.0.1:8080 TEMPS_ADMIN_EMAIL=… TEMPS_ADMIN_PASSWORD_FILE=… \
  bun scripts/live/seed.ts > /tmp/temps-ade-it.json   # API key goes to /tmp/temps-ade-it.api-key (0600)
bun scripts/live/check.ts /tmp/temps-ade-it.json
```

The seed creates project `ade-it-shop` with a preview environment for `feat/login`, two good
image deployments and one failing one, and four Sentry events. Run it on a throwaway instance:
the checks roll back and trigger deploys. Re-run the seed before re-running the checks, since a
rollback replaces the failed latest deployment.

## Releasing

See [RELEASING.md](RELEASING.md). Each plugin has a `CHANGELOG.md`.

## License

MIT
