# Hosts, relay and security

## Adding hosts to the fleet

One host runs the hub; every other host runs only the extension and joins
as a client. A client host needs no hub deployment and no TLS certificate.

On each additional host:

1. **Network.** Make sure the host can reach the hub port (default `4816`)
   and the relay port (default `7466`) on the hub host. On Tailscale, join the
   same tailnet and check that your ACLs allow both ports:

   ```sh
   curl -fsS 'https://<hub-host>:4816/health'
   ```

2. **Extension.** Install the prerequisites and release on this host as
   described in the [installation guide](../README.md). To use the
   [forked OMP](fork.md#fork-build-of-omp), install its binary here too.

3. **Hub credentials.** Create `~/.config/omp-connected/omp-host.env` with the
   hub URL and the same `OMP_HUB_HOST_TOKEN` the hub uses. Replace the
   placeholders with your hub's values:

   ```sh
   mkdir -p ~/.config/omp-connected
   cat > ~/.config/omp-connected/omp-host.env << 'EOF'
   OMP_HUB_URL='https://<hub-host>:4816'
   OMP_HUB_HOST_TOKEN='<shared-secret>'
   EOF
   chmod 600 ~/.config/omp-connected/omp-host.env
   ```

   Alternatively copy the file securely from a working host and set its
   permissions to `600`. `ompc` reads this file on every launch; plain `omp`
   needs the same variables exported in its environment instead. The extension
   does nothing when either variable is unset.

4. **Collab.** Point Collab at the hub's relay and turn on auto-start. This
   is required: without it the session never registers.

   ```sh
   omp config set collab.relayUrl 'wss://<hub-host>:7466'
   omp config set collab.autoStart control
   omp config set collab.displayName '<this-host>'
   ```

5. **Launch.** Start a session with `ompc`. On first launch, OMP's setup
   wizard asks you to sign in to a model provider; the session registers with
   the hub even before that.

Configure the hub's browser origins as described under [TLS](#tls). Adding a
client host does not require adding its hostname: the allowed origins are the
dashboard URLs opened in browsers, not the hosts running OMP.

### Identity

Each session registers as `<user>@<hostname>:<collab-instance-id>`, taken from
`os.userInfo()` and `os.hostname()`. Hostnames must therefore be unique across
the fleet. Host IDs starting with `operator@` are reserved for the dashboard
and are rejected.

### Verify

```sh
curl -s 'https://<hub-host>:4816/api/hosts/'
# [{"hostId":"you@hub-host"},{"hostId":"you@new-host"}]
```

Inside a session, `ompc_identity` returns the registered ID. If the host
doesn't appear, check the OMP log:

- `registration attempt failed`: hub unreachable or token mismatch. The
  extension retries with backoff (1–30s).
- `could not load omp's Collab CLI module`: the installed OMP predates
  `omp collab list --json`; run `omp update`.
- `could not discover this session's Collab instanceId`: Collab isn't
  running in the session (the Collab step above).

## Collab relay

The hub process also runs a private Collab relay that routes encrypted
session traffic between hosts and browser/terminal guests. It listens on its
own port, shares the hub's bind address and TLS certificate, and starts when
`OMP_HUB_RELAY_PORT` is set in `omp-hub.env` (the installer sets it to `7466`):

```sh
OMP_HUB_RELAY_PORT=7466
# Browser origins allowed to open relay WebSockets (comma-separated)
OMP_HUB_RELAY_ALLOWED_ORIGINS='https://<hub-host>:4816'
```

Configure OMP to use your TLS relay (use `ws://127.0.0.1:7466` with the
installer's default localhost-only, non-TLS configuration):

```
# In OMP settings
collab.relayUrl = wss://<your-relay-host>:7466
```

## OMP settings

| Setting | Value | Purpose |
|---|---|---|
| `collab.relayUrl` | `wss://<relay-host>:7466` | Your private relay |
| `collab.autoStart` | `control` | Auto-host a Collab room for every session |
| `collab.displayName` | Your name | Shown to Collab guests |

`collab.autoStart: control` creates bearer capability links that permit
prompting and interruption. Enable only after your hub and relay are
access-controlled.

## TLS

The installer binds both listeners to `127.0.0.1` without TLS, so local clients
use `http://127.0.0.1:4816` and `ws://127.0.0.1:7466`. For remote access,
bind to a private network address and configure TLS. On Tailscale, obtain a
certificate for the hub's Tailscale DNS name:
```sh
mkdir -p ~/.config/omp-hub/certs
tailscale cert --cert-file ~/.config/omp-hub/certs/cert.pem \
               --key-file ~/.config/omp-hub/certs/key.pem \
               '<hub-host>.<tailnet>.ts.net'
```

On the hub host, edit `~/.config/omp-hub/omp-hub.env`, retaining the generated
`OMP_HUB_HOST_TOKEN`. For example, replace the address, hostname, home directory
and tailnet below with your own values (use absolute certificate paths):

```sh
OMP_HUB_HOST=100.100.100.100
OMP_HUB_PORT=4816
OMP_HUB_HOSTNAME=hub.example.ts.net
OMP_HUB_TLS_CERT=/home/youruser/.config/omp-hub/certs/cert.pem
OMP_HUB_TLS_KEY=/home/youruser/.config/omp-hub/certs/key.pem
OMP_HUB_RELAY_PORT=7466
OMP_HUB_RELAY_ALLOWED_ORIGINS=https://hub.example.ts.net:4816
```

Use the certificate's hostname in the dashboard URL, client `OMP_HUB_URL`
and Collab relay URL, not the bind IP. List every dashboard browser origin,
including scheme and port, comma-separated if there is more than one. An empty
origin list allows any browser origin on the relay. The hostname also sets the
hub's public HTTPS origin; client hosts need no certificate. Ensure the hub
user can read the key and restrict access to it. Restart after editing:

```sh
systemctl --user restart omp-hub
```

TLS does not authenticate dashboard users: restrict both ports to trusted
networks and users. To automate rotation with the supplied systemd user units,
copy `hub/deploy/omp-hub-cert-renew.service` and `.timer` from a source checkout
to `~/.config/systemd/user/`. Edit the service's `ExecStart` to use your own
Tailscale DNS name and certificate paths, then reload and enable the timer:

```sh
systemctl --user daemon-reload
systemctl --user enable --now omp-hub-cert-renew.timer
```

## Security model

- **Shared-secret registration.** A single fleet-wide token
  (`OMP_HUB_HOST_TOKEN`) gates agent registration. It authenticates "some
  session in the fleet," not a specific identity; the extension's claimed
  `hostId`/`instanceId` is accepted at face value.
- **Capability URLs.** Collab links are short-TTL bearer capabilities. The room
  key lives only in the URL fragment (never sent to a server in an HTTP
  request). The hub never logs the links it brokers.
- **Terminal capabilities.** The hub creates a random terminal capability for each request and sends it to the extension over the existing agent connection. It is not an HMAC signed with `OMP_HUB_HOST_TOKEN`. Same-origin checks and the Collab control check do not authenticate a dashboard user; the hub has no dashboard-user authentication.
- **Send to host.** Any dashboard client with control access to a session can start a transfer to any connected host that has the transfer helper installed; the dashboard does not authenticate a person. The worker holds a short-lived (10 minute) token for one operation and renews it with a private renewal secret until the operation finishes. The hub stores only SHA-256 verifiers of both. The token relays helper requests and file chunks only to the operation's destination host. The destination can be any path the destination user can write. Plan requests use a separate credential that lasts 5 minutes and relays only the read-only `hello` and `inspect` operations.
- **The relay is content-blind.** It forwards encrypted binary frames between
  host and guests. It cannot read session content.

