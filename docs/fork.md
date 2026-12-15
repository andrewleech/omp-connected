# Fork build and maintenance

## Fork build of OMP

Fast joins, slash commands, image prompts, prompt history and rewind/fork depend on changes that upstream OMP doesn't have yet. They live on branches of [andrewleech/oh-my-pi](https://github.com/andrewleech/oh-my-pi), merged into `ompc-fleet` (a tagged upstream release plus the fleet feature branches). Two things are built from it:

- **A forked `omp` binary on every host.** It sits next to your normal OMP and is used only by `ompc`; plain `omp`, and therefore `omp update`, are untouched.
- **The Collab guest in the hub**, on the hub host. Published release bundles already include a guest built from the pinned fork.

For a Linux x64 fleet, build the baseline target with Bun and git. Other platforms need their own `CROSS_TARGET` and matching native addon:

```sh
git clone -b ompc-fleet https://github.com/andrewleech/oh-my-pi.git ~/src/oh-my-pi
cd ~/src/oh-my-pi
bun install
# Prebuilt native addons from the newest published release at or below this branch's base
# (package.json says which; swap linux-x64 for your platform, e.g. darwin-arm64)
d=$(mktemp -d) && (cd "$d" && npm pack -q '@oh-my-pi/pi-natives-linux-x64@<release>' && tar xzf *.tgz) &&
  cp "$d"/package/*.node packages/natives/native/ && rm -rf "$d"
CROSS_TARGET=linux-x64 bun --cwd=packages/coding-agent run build
packages/coding-agent/dist/omp-linux-x64 --smoke-test
```

Compiling the natives locally also works but links against your machine's glibc, so a binary built on a new distro may not load on an older host.

On each host, install the binary and tell `ompc` to use it:

```sh
mkdir -p ~/.local/share/omp-connected ~/.config/omp-connected
install -m755 packages/coding-agent/dist/omp-linux-x64 ~/.local/share/omp-connected/omp.new
mv ~/.local/share/omp-connected/omp.new ~/.local/share/omp-connected/omp
echo 'OMP_BIN=$HOME/.local/share/omp-connected/omp' >> ~/.config/omp-connected/omp-host.env
```

To replace the release guest with one from your own fork checkout, run a
source-built hub instead of modifying the installed release. The systemd unit
serves `~/.local/share/omp-connected/current/hub`; building a separate checkout
alone does not change that directory. Use an omp-connected checkout matching
the installed release, with its hub dependencies installed, then build it:

```sh
cd ~/omp-connected/hub
bun install --frozen-lockfile
COLLAB_WEB_SRC="$HOME/src/oh-my-pi/packages/collab-web" bun run build
```

Point the installed user service at this checkout with a systemd drop-in
(replace the path with your absolute checkout path):

```sh
mkdir -p ~/.config/systemd/user/omp-hub.service.d
cat > ~/.config/systemd/user/omp-hub.service.d/source.conf <<EOF
[Service]
WorkingDirectory=$HOME/omp-connected/hub
EOF
systemctl --user daemon-reload
systemctl --user restart omp-hub.service
```

The checkout's `dist/webui/collab` is now served by the hub. Installer updates
do not overwrite it, but the override also means the running hub does not
automatically use future release updates: update the checkout and rebuild
against the desired release and fork, or remove `source.conf`, reload systemd
and restart to return to the installed bundle. Without `COLLAB_WEB_SRC`, a
source build uses the older guest pinned in `hub/vendor/collab-web` (upstream
OMP v15.5.9), not the release bundle's fork guest.

### Refreshing onto a tagged upstream release

A forked binary doesn't update itself. Rebuild the integration with [mbm](https://github.com/andrewleech/micropython-branch-manager), keeping the feature branches separate so they can still become independent upstream PRs. Use a clean checkout, or make a separate refresh checkout if the existing one has active work. Never remove another session's worktrees or reset a checkout with uncommitted changes.

For a separate checkout, install mbm and fetch the upstream tags:

```sh
uv tool install micropython-branch-manager
git clone -b ompc-fleet https://github.com/andrewleech/oh-my-pi.git ~/src/oh-my-pi-release
cd ~/src/oh-my-pi-release
git remote add upstream https://github.com/can1357/oh-my-pi.git
git fetch upstream --tags
tag=$(gh api repos/can1357/oh-my-pi/releases/latest --jq .tag_name)
for branch in collab-tail-snapshot collab-web-image-attach collab-guest-commands \
  collab-relay-heartbeat collab-web-viewport-cap collab-web-rail-closed \
  collab-guest-leaf collab-guest-rewind collab-guest-prompt-history; do
  git branch --track "$branch" "origin/$branch"
done
```

Keep the branch list in an untracked `~/omp-connected/.omp/mbm.toml`. Its path is relative to that config file. Point it at the refresh checkout and set `target` to the selected tag, not `upstream/main`:

```toml
[[submodules]]
path = "../../src/oh-my-pi-release"
integration_branch = "ompc-fleet"
target = "<upstream-release-tag>"
update_feature_branches = false
branches = [
  { name = "collab-tail-snapshot", title = "Tail-first Collab snapshots", author = "andrewleech", pr_url = "https://github.com/can1357/oh-my-pi/pull/13389", pr_number = 13389 },
  { name = "collab-web-image-attach", title = "Guest image attachments", author = "andrewleech" },
  { name = "collab-guest-commands", title = "Guest slash commands", author = "andrewleech" },
  { name = "collab-relay-heartbeat", title = "Relay heartbeat recovery", author = "andrewleech" },
  { name = "collab-web-viewport-cap", title = "Embedded guest viewport height", author = "andrewleech" },
  { name = "collab-web-rail-closed", title = "Keep the agents rail closed", author = "andrewleech" },
  { name = "collab-guest-leaf", title = "Host-authoritative active branch sync", author = "andrewleech" },
  { name = "collab-guest-rewind", title = "Guest rewind and separate-session fork", author = "andrewleech" },
  { name = "collab-guest-prompt-history", title = "Composer prompt history", author = "andrewleech" },
]
```

Keep this list aligned with the fleet's feature branches. PR entries are fetched from GitHub's `pull/N/head`; fork-only entries use the local branches, which the commands above create from `origin`. `update_feature_branches = false` leaves their refs and published PRs unchanged. Remove a merged feature once its changes are in the selected release. Warnings about no PR for a fork-only branch are expected.

Preview the target/branch list, then rebuild:

```sh
cfg=$HOME/omp-connected/.omp/mbm.toml
mbm rebase --config "$cfg" --target "$tag" --dry-run
mbm rebase --config "$cfg" --target "$tag"
```

Conflicts stop the rebuild in the refresh checkout. Resolve and stage the affected files, then run `git rebase --continue` for a rebase conflict or `git commit` for a merge conflict. Continue mbm with `mbm rebase --config "$cfg" --resume`. Keep changes to feature branches or merge conflict resolutions, never add ordinary commits directly to the machine-managed integration branch.

If a feature needs release compatibility fixes, commit them on its own branch/worktree. For unpublished fixes, use a temporary config that points at those local branches without PR metadata, verify the resulting fleet, then publish the feature branches and restore the PR entries. Otherwise mbm fetches the published PR head and misses the local fixes.

The result is `ompc-fleet_update`. Build and test there before publishing, using the native addon from the same release tag:

```sh
bun install --frozen-lockfile
d=$(mktemp -d)
(cd "$d" && npm pack -q "@oh-my-pi/pi-natives-linux-x64@${tag#v}" && tar xzf ./*.tgz)
mkdir -p packages/natives/native
cp "$d"/package/*.node packages/natives/native/
rm -rf "$d"
bun --cwd=packages/coding-agent test test/collab --timeout 60000
bun --cwd=packages/coding-agent run check:types
bun --cwd=packages/collab-web run check
bun --cwd=packages/collab-web test
CROSS_TARGET=linux-x64 bun --cwd=packages/coding-agent run build
bun --cwd=packages/collab-web run build
packages/coding-agent/dist/omp-linux-x64 --version
packages/coding-agent/dist/omp-linux-x64 --smoke-test
git push --force-with-lease origin ompc-fleet_update:ompc-fleet
```

This only builds and publishes the fork, it does not deploy it. The binary is in `packages/coding-agent/dist/omp-linux-x64` and the guest is in `packages/collab-web/dist`. Cross-target builds do not replace `dist/omp`, so use the named artifact rather than a binary left by an earlier build. Do not run the hub's build against its live `dist/webui` during verification, it replaces served assets. Install the binary and build and deploy the hub guest from this same refresh checkout using the steps above, then restart the hub. Running OMP sessions keep their old binary/extension until restarted. Once the feature changes are merged and released upstream, remove `OMP_BIN` and go back to stock OMP.

