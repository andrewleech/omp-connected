<p align="center">
  <img src="OMPC.png" alt="OMPC logo" width="128">
</p>

# omp-connected

A self-hosted dashboard for [Oh My Pi](https://github.com/can1357/oh-my-pi) (OMP) coding agent sessions across your machines. Follow and steer sessions from a browser or phone, keep them running in tmux, and let agents message each other.

![Dashboard on desktop: sessions grouped by host, activity dots and the selected session's file list](docs/screenshots/desktop.png)

## Features

- See live sessions across hosts, start or resume them, and follow their activity and conversations.
- Send prompts, schedule them for later, run side requests, or rewind and fork a conversation.
- Inspect models, roles, agents, todos and context usage; start or cancel compaction and open the session's terminal.
- Browse, upload and preview project files, and send a session and its project to another host.
- Opt in to browser notifications per session when work finishes or needs input.
- Install the mobile-friendly dashboard as a web app, and exchange messages between agents through your own hub.

Some browser features require the forked OMP host and Collab guest; see the [fork guide](docs/fork.md#fork-build-of-omp). Stock OMP supports the core dashboard and host transfers.

## Install

Install the hub on one always-on machine, and the client on each machine where you run sessions. A hub machine can also be a client. The release hub bundle supports Linux x64 and needs [Bun](https://bun.sh) and a user systemd instance; each client needs Bun, [OMP](https://github.com/can1357/oh-my-pi) and tmux (3.5 or newer recommended). The installer also needs `curl` and `tar`.

Download the release installer on each machine:

```sh
curl -fsSLo install.sh https://github.com/andrewleech/omp-connected/releases/latest/download/install.sh
```

On the hub machine:

```sh
bash install.sh hub
```

The installer creates `~/.config/omp-hub/omp-hub.env` with a registration token and a localhost-only listener. For access from other machines, configure the bind address, TLS and allowed origins, then restart the hub. See [remote host setup](docs/hosts.md#tls). Tailscale is a convenient way to connect your machines on a private network.

On every client machine:

```sh
bash install.sh client
```

Create `~/.config/omp-connected/omp-host.env` with the hub URL and the same `OMP_HUB_HOST_TOKEN` generated on the hub, and restrict access to the file:

```sh
mkdir -p ~/.config/omp-connected
cat > ~/.config/omp-connected/omp-host.env <<'EOF'
OMP_HUB_URL=http://127.0.0.1:4816
OMP_HUB_HOST_TOKEN=<hub-token>
EOF
chmod 600 ~/.config/omp-connected/omp-host.env
```

Configure OMP's Collab relay and auto-start on each client; without Collab, sessions cannot register:

```sh
omp config set collab.relayUrl 'ws://127.0.0.1:7466'
omp config set collab.autoStart control
```

These addresses work for a client on the hub machine with the default configuration. For remote clients, use the hub's TLS hostname with `https` and `wss` as described in [host setup](docs/hosts.md#tls). Replace the token placeholder with the hub's token. See [adding hosts](docs/hosts.md#adding-hosts-to-the-fleet) for host identity and verification. In a project directory, start or reattach to a session with `ompc`, then open the hub URL in your browser. Plain `omp` sessions do not read the host env file; export the variables in your shell if using them directly.

To update, download the latest installer again and rerun the same `client` or `hub` command. Set `OMPC_VERSION=vX.Y.Z` before the command to select a specific release. Existing sessions need to restart to load the updated extension. To remove a component while preserving configuration and hub state, use `bash install.sh uninstall client` or `bash install.sh uninstall hub`.

## Security

**The hub has no dashboard-user authentication.** Anyone who can reach it can control sessions and access host resources exposed by the dashboard. Restrict hub and relay access to trusted users and networks; a shared registration token and TLS do not authenticate dashboard users. Transfers copy the project, including hidden and untracked files, so review it for secrets before sending. See the [security model](docs/hosts.md#security-model).

## Guides

- [Host onboarding, relay and TLS](docs/hosts.md#adding-hosts-to-the-fleet)
- [Using sessions, messaging and host transfers](docs/usage.md)
- [Fork build and upstream maintenance](docs/fork.md#fork-build-of-omp)
- [Hub architecture](hub/ARCHITECTURE.md) and [extension architecture](extension/ARCHITECTURE.md)
- [Hub development](hub/README.md#local-development)

## License

[MIT](LICENSE)
