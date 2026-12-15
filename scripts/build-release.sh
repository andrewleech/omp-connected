#!/usr/bin/env bash
# Build a self-contained application bundle (Bun remains a runtime prerequisite).
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
version=${1:?usage: build-release.sh VERSION OUTPUT_DIRECTORY}
out=${2:?usage: build-release.sh VERSION OUTPUT_DIRECTORY}
: "${COLLAB_WEB_SRC:?Set COLLAB_WEB_SRC to the pinned fork's packages/collab-web directory}"
mkdir -p "$out"
out=$(cd -- "$out" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
(cd "$root/hub" && bun install --frozen-lockfile && bun run build)
mkdir -p "$stage/omp-connected/hub" "$stage/omp-connected/extension"
cp -R "$root/extension/src" "$root/extension/bin" "$root/extension/package.json" "$stage/omp-connected/extension/"
cp -R "$root/hub/src" "$root/hub/dist" "$root/hub/deploy" "$root/hub/package.json" "$root/hub/bun.lock" "$stage/omp-connected/hub/"
# Install only runtime dependencies into the staged bundle, not the source tree.
(cd "$stage/omp-connected/hub" && bun install --frozen-lockfile --production)
printf '%s\n' "$version" > "$stage/omp-connected/VERSION"
tar -C "$stage" -czf "$out/omp-connected.tar.gz" omp-connected
cp "$root/install.sh" "$out/install.sh"
(cd "$out" && sha256sum omp-connected.tar.gz install.sh > SHA256SUMS)
