# Releasing

Both plugins share a version line but are released independently when only one changes.

1. Raise the version: `version` in `orca/temps/orca-plugin.json` and
   `orca/temps/package.json` for Orca, `version` in `paseo/temps/package.json`
   for Paseo. Raise Orca's `engines.orca` (or Paseo's `requirements.paseo`) when you use newer
   host APIs.
2. Add a `## <version>` section to the plugin's `CHANGELOG.md`. For Paseo, keep `OVERVIEW.md`
   accurate: it is the registry listing (no installation commands, no em dashes).
3. `node scripts/check-release.mjs` checks versions, changelogs and listing files; CI runs it.
4. Commit and push to `main`, then run `scripts/release.sh` (`--dry-run` first). It runs the
   tests, tags this repository `orca-temps-vX` and `paseo-temps-vY`, and publishes
   the Orca plugin to [gotempsh/orca-temps](https://github.com/gotempsh/orca-temps)
   with tag `vX`.

## Listings (once, then per update)

**Orca directory** ([orca.dev/plugins](https://orca.dev/plugins)): lists public repositories
with the `orca-plugin` topic and a `vX.Y.Z` tag, at the repository root.
`gotempsh/orca-temps` must be public and carry the topic:

```sh
gh repo edit gotempsh/orca-temps --visibility public --accept-visibility-change-consequences
gh repo edit gotempsh/orca-temps --add-topic orca-plugin
```

New tags are picked up by themselves. Users update with
`orca plugin update gotempsh.temps-preview`, or automatically for catalog installs.

**Paseo registry** ([paseo.sh/plugins](https://paseo.sh/plugins)): this repository must be
public. Submit once with the form at [getpaseo/plugins](https://github.com/getpaseo/plugins),
titled "Temps.sh", with source
`https://github.com/gotempsh/temps-ade-plugins/tree/paseo-temps-vX/paseo/temps`.
Git listings are not bumped automatically: for each release, open a new submission with the new
tag. The registry reads `paseo-plugin.json` (name, description, icon) and `OVERVIEW.md` at the
pinned commit.
