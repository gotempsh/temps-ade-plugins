# Releasing

Both plugins share a version line but are released independently when only one changes.

1. Raise the version: `version` in `orca/temps-preview/orca-plugin.json` and
   `orca/temps-preview/package.json` for Orca, `version` in `paseo/temps-preview/package.json`
   for Paseo. Raise Orca's `engines.orca` (or Paseo's `requirements.paseo`) when you use newer
   host APIs.
2. Add a `## <version>` section to the plugin's `CHANGELOG.md`. For Paseo, keep `OVERVIEW.md`
   accurate: it is the registry listing (no installation commands, no em dashes).
3. `node scripts/check-release.mjs` checks versions, changelogs and listing files; CI runs it.
4. Commit and push to `main`, then run `scripts/release.sh` (`--dry-run` first). It runs the
   tests, tags this repository `orca-temps-preview-vX` and `paseo-temps-preview-vY`, and publishes
   the Orca plugin to [gotempsh/orca-temps-preview](https://github.com/gotempsh/orca-temps-preview)
   with tag `vX`.

## Listings (once, then per update)

**Orca directory** ([orca.dev/plugins](https://orca.dev/plugins)): lists public repositories
with the `orca-plugin` topic and a `vX.Y.Z` tag, at the repository root.
`gotempsh/orca-temps-preview` must be public and carry the topic:

```sh
gh repo edit gotempsh/orca-temps-preview --visibility public --accept-visibility-change-consequences
gh repo edit gotempsh/orca-temps-preview --add-topic orca-plugin
```

New tags are picked up by themselves. Users update with
`orca plugin update gotempsh.temps-preview`, or automatically for catalog installs.

**Paseo registry** ([paseo.sh/plugins](https://paseo.sh/plugins)): this repository must be
public. Submit once with the form at [getpaseo/plugins](https://github.com/getpaseo/plugins),
titled "Temps Preview", with source
`https://github.com/gotempsh/temps-ade-plugins/tree/paseo-temps-preview-vX/paseo/temps-preview`.
Git listings are not bumped automatically: for each release, open a new submission with the new
tag. The registry reads `paseo-plugin.json` (name, description, icon) and `OVERVIEW.md` at the
pinned commit.
