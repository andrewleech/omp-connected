#!/usr/bin/env bash
# Download a published bundle; no source checkout or build tools required.
set -euo pipefail

usage() {
  echo 'Usage: bash install.sh {client|hub|uninstall client|uninstall hub}' >&2
  exit 2
}
die() { printf 'omp-connected: %s\n' "$*" >&2; exit 1; }
component=${1:-}
remove=false
if [[ $component == uninstall ]]; then remove=true; component=${2:-}; [[ $# == 2 ]] || usage
else [[ $# == 1 ]] || usage; fi
[[ $component == client || $component == hub ]] || usage
base="$HOME/.local/share/omp-connected"
bin_dir=${OMPC_BIN_DIR:-$HOME/.local/bin}
unit_dir="$HOME/.config/systemd/user"
hub_env="$HOME/.config/omp-hub/omp-hub.env"
host_env=${OMP_HOST_ENV:-${XDG_CONFIG_HOME:-$HOME/.config}/omp-connected/omp-host.env}

find_omp() {
  omp=$(command -v omp || true)
  for candidate in "$HOME/.bun/bin/omp" "$HOME/.local/bin/omp"; do
    [[ -n $omp ]] && break
    [[ -x $candidate ]] && omp=$candidate
  done
}

if "$remove"; then
  if [[ $component == client ]]; then
    [[ -d $HOME/.bun/bin ]] && export PATH="$PATH:$HOME/.bun/bin"
    find_omp
    if [[ -n $omp && -e $base/client-installed ]]; then
      "$omp" plugin uninstall omp-connected || die 'Could not unlink the plugin; installation was not removed.'
    fi
    for tool in ompc ompc-send ompc-transfer-helper; do
      if [[ -L $bin_dir/$tool && $(readlink "$bin_dir/$tool") == "$base/current/extension/bin/$tool" ]]; then rm "$bin_dir/$tool"; fi
    done
    rm -f "$base/client-installed"
  else
    if [[ -e $base/hub-installed ]]; then
      systemctl --user disable --now omp-hub.service
      rm -f "$unit_dir/omp-hub.service"
      systemctl --user daemon-reload
    fi
    rm -f "$base/hub-installed"
  fi
  if [[ ! -e $base/client-installed && ! -e $base/hub-installed ]]; then
    if [[ -L $base/current && $(readlink "$base/current") == "$base/releases/"* ]]; then rm "$base/current"; fi
    rm -rf "$base/releases"
  fi
  echo "Removed $component; configuration and state were preserved."
  exit 0
fi

command -v curl >/dev/null || die 'curl is required'
command -v tar >/dev/null || die 'tar is required'
command -v sha256sum >/dev/null || die 'sha256sum is required'
if [[ $component == client ]]; then
  [[ -d $HOME/.bun/bin ]] && export PATH="$PATH:$HOME/.bun/bin"
  find_omp
  [[ -n $omp ]] || die 'omp is required: https://omp.sh/install'
  command -v bun >/dev/null || die 'Bun is required on PATH for client transfers: https://bun.sh/'
  command -v tmux >/dev/null || die 'tmux is required'
else
  bun=$(type -P bun || true)
  if [[ -z $bun && -x $HOME/.bun/bin/bun ]]; then bun=$HOME/.bun/bin/bun; fi
  [[ -n $bun ]] || die 'Bun is required: https://bun.sh/'
  bun="$(cd -- "$(dirname -- "$bun")" && pwd -P)/$(basename -- "$bun")"
  command -v systemctl >/dev/null || die 'systemd user services are required'
fi

version=${OMPC_VERSION:-latest}
[[ $version =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || die 'Invalid OMPC_VERSION'
release_url=https://github.com/andrewleech/omp-connected/releases
if [[ $version == latest ]]; then release_url+=/latest/download
else release_url+=/download/$version; fi
mkdir -p "$base/releases"
tmp=$(mktemp -d "$base/.install.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
for file in omp-connected.tar.gz SHA256SUMS; do curl -fsSL "$release_url/$file" -o "$tmp/$file"; done
(cd "$tmp" && grep '  omp-connected.tar.gz$' SHA256SUMS | sha256sum -c -)
tar -xzf "$tmp/omp-connected.tar.gz" -C "$tmp"
bundle_version=$(<"$tmp/omp-connected/VERSION")
[[ $bundle_version =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || die 'Invalid bundle version'
[[ $version == latest || $version == "$bundle_version" ]] || die 'Bundle version does not match requested version'
if [[ ! -d $base/releases/$bundle_version ]]; then mv "$tmp/omp-connected" "$base/releases/$bundle_version"; fi
ln -s "$base/releases/$bundle_version" "$tmp/current"
mv -Tf "$tmp/current" "$base/current"

if [[ $component == client ]]; then
  "$omp" plugin link "$base/current/extension" >/dev/null
  mkdir -p "$bin_dir"
  for tool in ompc ompc-send ompc-transfer-helper; do
    ln -sfn "$base/current/extension/bin/$tool" "$bin_dir/$tool"
  done
  touch "$base/client-installed"
  echo "Client $bundle_version installed. Configure $host_env with OMP_HUB_URL and OMP_HUB_HOST_TOKEN."
  echo 'Configure collab.relayUrl and collab.autoStart in omp; use a compatible fork for fork-only Collab features.'
else
  mkdir -p "$(dirname "$hub_env")" "$unit_dir"
  if [[ ! -e $hub_env ]]; then
    token=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    (umask 077; printf 'OMP_HUB_HOST=127.0.0.1\nOMP_HUB_PORT=4816\nOMP_HUB_HOST_TOKEN=%s\nOMP_HUB_RELAY_PORT=7466\n' "$token" > "$hub_env")
  fi
  # Quote the executable for systemd, including its specifier and variable expansion.
  bun=${bun//\\/\\\\}
  bun=${bun//\"/\\\"}
  bun=${bun//%/%%}
  bun=${bun//\$/\$\$}
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line == 'ExecStart=/usr/bin/env bun run src/server/index.ts' ]]; then
      printf 'ExecStart="%s" run src/server/index.ts\n' "$bun"
    else
      printf '%s\n' "$line"
    fi
  done < "$base/current/hub/deploy/omp-hub.service" > "$unit_dir/omp-hub.service"
  touch "$base/hub-installed"
  systemctl --user daemon-reload
  systemctl --user enable omp-hub.service
  systemctl --user restart omp-hub.service
  echo "Hub $bundle_version installed. Configuration: $hub_env"
  echo 'Initially bound to localhost; configure network access, TLS, and relay origins before connecting remote hosts.'
fi
# A client upgrade also updates the shared hub bundle.
if [[ $component == client && -e $base/hub-installed ]]; then systemctl --user restart omp-hub.service; fi
