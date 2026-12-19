#!/usr/bin/env bash
# Releases the version in the manifests, from a clean, pushed main:
#   1. checks release readiness and runs the tests (Orca's harness too, when the CLI can run it)
#   2. tags this repository: orca-temps-preview-vX and paseo-temps-preview-vY
#   3. publishes orca/temps-preview to gotempsh/orca-temps-preview, commits it and tags vX there
# Usage: scripts/release.sh [--dry-run]
# The Paseo plugin installs from this repository; its registry listing pins the tagged commit.
set -euo pipefail

DRY=0
[[ "${1:-}" == "--dry-run" ]] && DRY=1
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ORCA_REPO="${ORCA_REPO:-https://github.com/gotempsh/orca-temps-preview.git}"
cd "$ROOT"

run() { if ((DRY)); then echo "dry-run: $*"; else "$@"; fi; }

node scripts/check-release.mjs
ORCA_V="$(node -p "require('./orca/temps-preview/orca-plugin.json').version")"
PASEO_V="$(node -p "require('./paseo/temps-preview/package.json').version")"

[[ -z "$(git status --porcelain)" ]] || { echo "Commit or stash your changes first." >&2; exit 1; }
[[ "$(git rev-parse --abbrev-ref HEAD)" == "main" ]] || { echo "Release from main." >&2; exit 1; }
git fetch -q origin main
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] || { echo "main is not the same as origin/main; push or pull first." >&2; exit 1; }

bun test
(cd packages/temps-client && npx tsc -p . --noEmit)
(cd orca/temps-preview && npx tsc -p . --noEmit)
(cd paseo/temps-preview && npx tsc -p . --noEmit)
if command -v orca >/dev/null && (cd orca/temps-preview && orca plugin validate . >/dev/null 2>&1); then
  (cd orca/temps-preview && orca plugin test . && orca plugin check . >/dev/null)
else
  echo "warning: the orca CLI cannot validate here; Orca's harness tests were skipped" >&2
fi

HEAD_SHORT="$(git rev-parse --short HEAD)"
tag_here() {
  if git rev-parse -q --verify "refs/tags/$1" >/dev/null; then
    [[ "$(git rev-list -n1 "$1")" == "$(git rev-parse HEAD)" ]] || { echo "Tag $1 exists on another commit; raise the version." >&2; exit 1; }
  else
    run git tag -a "$1" -m "$1"
  fi
}
tag_here "orca-temps-preview-v$ORCA_V"
tag_here "paseo-temps-preview-v$PASEO_V"
run git push -q origin "orca-temps-preview-v$ORCA_V" "paseo-temps-preview-v$PASEO_V"

# Publish the Orca plugin at the root of its own repository (Orca's directory lists repositories).
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git clone -q "$ORCA_REPO" "$TMP/orca"
if git -C "$TMP/orca" rev-parse -q --verify "refs/tags/v$ORCA_V" >/dev/null; then
  echo "gotempsh/orca-temps-preview already has v$ORCA_V; nothing to publish."
  exit 0
fi
git -C "$TMP/orca" ls-files -z | (cd "$TMP/orca" && xargs -0 rm -f)
(cd orca/temps-preview && git ls-files | grep -v '^test/') | while read -r f; do
  mkdir -p "$TMP/orca/$(dirname "$f")"
  cp "orca/temps-preview/$f" "$TMP/orca/$f"
done
# The published copy has no monorepo node_modules to point at.
sed -i.bak 's#, "../../node_modules/@types"##' "$TMP/orca/tsconfig.json" && rm -f "$TMP/orca/tsconfig.json.bak"
cat >> "$TMP/orca/README.md" <<EOF

---
Published from \`orca/temps-preview\` in
[gotempsh/temps-ade-plugins](https://github.com/gotempsh/temps-ade-plugins) at $HEAD_SHORT, where
development and the full test suite live.
EOF
git -C "$TMP/orca" add -A
git -C "$TMP/orca" commit -q -m "Temps Preview for Orca $ORCA_V (from gotempsh/temps-ade-plugins@$HEAD_SHORT)"
git -C "$TMP/orca" tag -a "v$ORCA_V" -m "v$ORCA_V"
run git -C "$TMP/orca" push -q origin HEAD:main "v$ORCA_V"
if ((DRY)); then echo "Dry run: would release Orca $ORCA_V and Paseo $PASEO_V from $HEAD_SHORT."; else echo "Released Orca $ORCA_V and Paseo $PASEO_V from $HEAD_SHORT."; fi
